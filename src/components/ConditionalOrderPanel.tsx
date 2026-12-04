'use client'

import { fmtToken, fmtUsd, fmtPct } from '@/lib/format'
import { useState, useEffect, useMemo } from 'react'
import { useAccount, useChainId } from 'wagmi'
import { parseUnits, formatUnits } from 'viem'
import { ConnectButton } from '@rainbow-me/rainbowkit'
import { useOrderEngine } from '@/hooks/useOrderEngine'
import OrderReviewModal from './OrderReviewModal'
import OrderCancelReviewModal from './OrderCancelReviewModal'
import { getTokenPriceUSD } from '@/lib/price-monitor'
import { DEFAULT_TOKENS, type Token } from '@/lib/tokens'
// [fix/native-out-signs-weth-limit-sltp] THE single native->wrapped resolution point for the BUY
// leg. This is the SAME function the merged DCA fix uses — called here, never re-implemented,
// never wrapped in a local helper with its own failure behaviour.
import { resolveSignableToken } from '@/lib/chains/tokens'
import { getChainName } from '@/lib/chains/registry'
import { resolveOrderPriceFeed } from '@/lib/order-engine/price-feed'
import {
  OrderType,
  PriceCondition,
  EXPIRY_PRESETS,
  getDefaultRouter,
  NO_ROUTER_FOR_CHAIN_REASON,
  // [SPRINT-P1B / ADR-014 (a)] v3 pinned-route signing for Take-Profit.
  getOrderExecutorV3,
  getCanonicalRouteRouter,
  buildCanonicalRoute,
  isLimitLive,
  STOP_LOSS_DEFERRED_REASON,
  DEFAULT_MAX_SLIPPAGE_BPS,
  checkMinOutEconomicFloor,
  pickCanonicalFeeTier,
} from '@/lib/order-engine'
import { alreadyFinishedToast } from '@/lib/order-engine/finished-copy'
import type { CreateOrderConfig, AutonomousOrder } from '@/lib/order-engine'
import { playClick, playTouchMP3, playSwapConfirmMP3, playCancelOrderMP3, startWaitingSound, stopWaitingSound } from '@/lib/sounds'
import { trackTrade } from '@/lib/analytics-tracker'
import { useToast } from '@/components/ToastProvider'
import { useOrderNotifications } from '@/hooks/useOrderNotifications'
import { DEPEG_CONSENT_TOLERANCE } from '@/lib/constants'
import { explorerTxUrl } from '@/lib/chains/tokens'
import TokenSelector from './TokenSelector'
// [FEAT-DEPEG-GATE-ORDER-CREATION] The same, twice-audited cbETH depeg circuit-breaker SwapBox
// uses — wired here so a Take-Profit (or, once live, Stop-Loss) order cannot be created against a
// depegged/unverifiable pair with zero signal. Read-only reuse: neither the hook nor its
// thresholds are modified.
import { useDepegCheck } from '@/hooks/useDepegCheck'

// ── Stablecoin detection ─────────────────────────────────
const STABLECOIN_SYMBOLS = new Set([
  'USDC', 'USDT', 'DAI', 'FRAX', 'LUSD', 'PYUSD', 'USDe', 'USDS', 'BOLD',
])
function isStablecoin(token: Token): boolean {
  return STABLECOIN_SYMBOLS.has(token.symbol)
}

// ── Map token to Chainlink feed ──────────────────────────
/**
 * [fix/limit-sltp-chain-aware-price-feed — Auditor H2 on merge 227a7f2] `order.priceFeed` resolved
 * through the ONE shared, chain-aware resolver (order-engine/price-feed.ts) — not re-implemented,
 * copied or wrapped in a second look-up here; a second copy of a feed map is what bred this bug.
 *
 * WHAT WAS WRONG: this read `getChainlinkFeeds(chainId)`, which took the chainId and DISCARDED it,
 * always returning the MAINNET symbol-keyed map. Limit/TP are Base-only (limit-launch.ts:45), so
 * every Base order signed a mainnet aggregator — no code at that address on Base, so
 * `_checkPriceCondition` reverts on the extcodesize guard (TeraSwapOrderExecutorV3.sol:1117, from
 * the call site at :504) and every fill reverts. The orders would be permanently unfillable.
 *
 * WHAT THE RESOLVER DOES: mainnet keeps EXACTLY the origin/main behaviour (symbol table + the #490
 * wrapped-native fallback — the mainnet signable set is pinned by price-feed.test.ts, 0 gained /
 * 0 lost / 0 changed); every other chain resolves through the per-chain, ADDRESS-keyed registry
 * `getChainlinkFeed(token, chainId)`, fail-closed on a chain or token it does not cover.
 *
 * Returns '' when there is no feed — the caller refuses on that BEFORE approve/sign. '' never
 * degrades to address(0): the contract reads address(0) as "no price condition, execute
 * unconditionally" (V3:1105-1108), so a zero feed on a Limit/TP order would strip its trigger.
 */
function findPriceFeed(token: Token, chainId: number): string {
  return resolveOrderPriceFeed(token, chainId)
}

/**
 * [fix/native-out-signs-weth-limit-sltp] Shown when the BUY leg cannot be resolved into a form this
 * order can be signed in — `resolveSignableToken` returns null when the connected chain's catalog
 * carries no wrapped-native entry. Refusing IS the fix: falling back to the native sentinel would
 * re-create the order that reverts on TeraSwapOrderExecutorV3.sol:567 on every fill.
 */
const UNRESOLVABLE_BUY_TOKEN_REASON =
  'This network has no wrapped-ETH entry, so an order that buys native ETH cannot be signed here. Pick a different receive token.'

type ConditionalOrderType = 'stop_loss' | 'take_profit'

// ══════════════════════════════════════════════════════════
//  MAIN PANEL
// ══════════════════════════════════════════════════════════
export default function ConditionalOrderPanel() {
  const [tab, setTab] = useState<'create' | 'orders'>('create')
  const { stopLossOrders, latestEvent, isSubmitting, createOrder, pendingOrder, confirmOrder, clearPendingOrder, cancelOrder, cancelChecking, removeOrder, pendingCancel, confirmCancel, clearPendingCancel } = useOrderEngine()
  const { address } = useAccount()
  const _chainId = useChainId()

  const { toast } = useToast()

  // Browser push notifications (fires when tab is in background)
  useOrderNotifications(latestEvent)

  // Sound effects + toasts
  useEffect(() => {
    if (!latestEvent) return
    // [fix/dca-finished-order-shown-incomplete] Cancel found the order already finished on the server: nothing was asked or sent.
    const finishedToast = alreadyFinishedToast(latestEvent)
    if (finishedToast) toast(finishedToast)
    if (latestEvent.type === 'order_created') {
      stopWaitingSound()
      playSwapConfirmMP3()
      toast({ type: 'success', title: 'Order placed', description: 'Chainlink oracles are monitoring your trigger price. Your order will execute automatically.' })
    }
    if (latestEvent.type === 'order_filled') {
      playSwapConfirmMP3()
      toast({ type: 'success', title: 'Order filled!', description: 'Your conditional order executed successfully.', txHash: latestEvent.txHash, chainId: latestEvent.chainId, duration: 10000 })
      if (address) {
        trackTrade({
          type: 'sltp_trigger',
          wallet: address,
          tokenIn: '', tokenInAddress: '',
          tokenOut: '', tokenOutAddress: '',
          amountIn: '0', amountOut: '0',
          volumeUsd: 0,
          source: 'teraswap_order_engine', txHash: latestEvent.txHash || '',
        })
      }
    }
    if (latestEvent.type === 'order_error') {
      stopWaitingSound()
      playCancelOrderMP3()
      toast({ type: 'error', title: 'Order failed', description: latestEvent.error || 'The conditional order could not execute.' })
    }
  }, [latestEvent, address])

  const activeSLTP = stopLossOrders.filter(o =>
    o.status === 'active' || o.status === 'executing' || o.status === 'signing'
  )
  const historySLTP = stopLossOrders.filter(o =>
    o.status === 'filled' || o.status === 'expired' || o.status === 'cancelled' || o.status === 'error'
  )

  return (
    <div className="w-full max-w-[calc(100vw-2rem)] sm:max-w-[460px]">
      {/* [SPRINT-9U U2] EIP-712 review — no SL/TP order is signed until the user confirms this frozen struct. */}
      {pendingOrder && <OrderReviewModal order={pendingOrder} onConfirm={confirmOrder} onCancel={clearPendingOrder} />}
      {/* [CANCEL-REVIEW] No cancel/invalidate executes until the user confirms this frozen plan. */}
      {pendingCancel && <OrderCancelReviewModal review={pendingCancel} onConfirm={confirmCancel} onCancel={clearPendingCancel} />}
      {/* Sub-tabs */}
      <div className="mb-3 flex gap-1 rounded-xl border border-cream-08 bg-surface-secondary/60 p-1">
        <button
          onClick={() => { setTab('create'); playClick() }}
          className={`flex-1 rounded-lg py-2 text-[13px] font-semibold transition-all ${
            tab === 'create'
              ? 'bg-cream-gold text-[#080B10]'
              : 'text-cream-50 hover:text-cream'
          }`}
        >
          New SL / TP
        </button>
        <button
          onClick={() => { setTab('orders'); playClick() }}
          className={`flex-1 rounded-lg py-2 text-[13px] font-semibold transition-all ${
            tab === 'orders'
              ? 'bg-cream-gold text-[#080B10]'
              : 'text-cream-50 hover:text-cream'
          }`}
        >
          Orders{activeSLTP.length > 0 && ` (${activeSLTP.length})`}
        </button>
      </div>

      {tab === 'create' ? (
        <CreateConditionalForm onSubmit={createOrder} isSubmitting={isSubmitting} />
      ) : (
        <ConditionalOrdersList
          active={activeSLTP}
          history={historySLTP}
          onCancel={cancelOrder}
          cancelChecking={cancelChecking}
          onRemove={removeOrder}
        />
      )}

    </div>
  )
}

// ══════════════════════════════════════════════════════════
//  CREATE FORM
// ══════════════════════════════════════════════════════════
function CreateConditionalForm({
  onSubmit,
  isSubmitting,
}: {
  onSubmit: (config: CreateOrderConfig) => Promise<void>
  isSubmitting: boolean
}) {
  const { isConnected } = useAccount()
  const chainId = useChainId()

  // [SPRINT-P1B / ADR-014] Take-Profit is the ONLY creatable conditional type. Stop-Loss is
  // deferred to the v4 executor (owner decision 2026-07-22): under ADR-014 option (a) a pinned
  // route can revert at trigger on a dislocated pool, and for an SL "did not fill during a crash"
  // IS the loss — an inverted failure mode Limit/TP tolerate but SL does not. The default flips to
  // take_profit so the form is usable; handleSubmit ALSO hard-blocks SL (defence in depth), and
  // /api/orders rejects it server-side with the same reason.
  const [orderType, setOrderType] = useState<ConditionalOrderType>('take_profit')
  // [SPRINT-P1B] Blocking reason surfaced before approve/sign (SL deferral, dust floor, route
  // build failure) — never a thrown error, which would leave the panel in a waiting state.
  const [submitError, setSubmitError] = useState<string | null>(null)
  // [SPRINT-P1B / ADR-014 (a)] v3 pinned-route signing is live only behind the full launch gate
  // (flag + Base + v3 executor + canonical router). Fail-closed everywhere else.
  const v3Live = isLimitLive(chainId)
  const [maxSlippageBps] = useState(DEFAULT_MAX_SLIPPAGE_BPS)
  const [tokenIn, setTokenIn] = useState<Token>(DEFAULT_TOKENS[0])   // ETH
  // [fix/native-out-signs-weth-limit-sltp] What the user PICKED in the Receive selector. Nothing
  // downstream reads this — every consumer reads `tokenOut` below, which is the same choice
  // resolved into the form it can actually be signed in.
  const [buySelection, setBuySelection] = useState<Token>(DEFAULT_TOKENS[2])  // USDC
  // ── [fix/native-out-signs-weth-limit-sltp] THE single native->wrapped resolution point ──
  // Applied here, once, BEFORE the value reaches ANY consumer — the Receive selector's own label,
  // the ≈-output preview, the min-output derivation, the $1 economic floor, the signed
  // CreateOrderConfig, the order hash and the review modal all read this one value and therefore
  // cannot disagree about which token this order buys. It also sits ahead of the v2/v3 fork below,
  // so BOTH signing paths commit the resolved address.
  //
  // Identical defect to the one the merged DCA fix removed, and flagged by its author as out of
  // scope there: `useOrderEngine.createOrder` resolves the native sentinel for tokenIn ONLY, so a
  // Take-Profit buying native ETH signed 0xEeee…EEeE as `order.tokenOut` — an address with no code
  // on any chain. TeraSwapOrderExecutorV3 snapshots `IERC20(order.tokenOut).balanceOf(address(this))`
  // unconditionally at sol:567 and re-reads it at :579, both ahead of every delivery branch, so
  // Solidity's extcodesize guard reverts EVERY fill. Its "forward raw ETH to the owner" branch
  // (:593) is keyed on `order.tokenOut == WETH`, so signing the WRAPPED address is what BUYS the
  // user native-ETH delivery; signing the sentinel forfeits it and reverts first regardless.
  //
  // Fails closed to null (never back to the sentinel) when a chain has no wrapped-native entry;
  // handleSubmit refuses on that below rather than signing something unfillable.
  const tokenOut = useMemo(
    () => resolveSignableToken(buySelection, chainId),
    [buySelection, chainId],
  )
  const [amount, setAmount] = useState('')
  const [triggerPrice, setTriggerPrice] = useState('')
  const [expiryIdx, setExpiryIdx] = useState(3) // 30d default

  // [FEAT-DEPEG-GATE-ORDER-CREATION] Same hook, same semantics as SwapBox — see DCAPanel.tsx for
  // the full mode-by-mode rationale. Consent resets on a chain switch (a new chain is a new trade).
  const depegCheck = useDepegCheck(tokenIn?.address, tokenOut?.address)
  const [acceptedDepeg, setAcceptedDepeg] = useState<number | null>(null)
  useEffect(() => { setAcceptedDepeg(null) }, [chainId])
  const depegConsentNeeded = depegCheck.mode === 'consent'
  const depegAccepted = acceptedDepeg != null && depegCheck.divergence <= acceptedDepeg + DEPEG_CONSENT_TOLERANCE
  const depegConsentBlocking = depegConsentNeeded && !depegAccepted
  const depegHardBlocked = depegCheck.mode === 'block'
  const depegUnverified = depegCheck.mode === 'unverified'
  const depegBlocking = depegHardBlocked || depegConsentBlocking || depegUnverified

  // Live USD price of tokenIn
  const [currentUsdPrice, setCurrentUsdPrice] = useState<number>(0)
  const [loadingPrice, setLoadingPrice] = useState(false)

  // Fetch current USD price of tokenIn
  useEffect(() => {
    if (!tokenIn) return
    setLoadingPrice(true)
    getTokenPriceUSD(tokenIn.address).then(p => {
      setCurrentUsdPrice(p)
      setLoadingPrice(false)
    }).catch(() => {
      setCurrentUsdPrice(0)
      setLoadingPrice(false)
    })
  }, [tokenIn?.address])

  // Auto-fill trigger price based on type
  const DEFAULT_SL_FACTOR = 0.9  // 10% below current
  const DEFAULT_TP_FACTOR = 1.2  // 20% above current
  useEffect(() => {
    if (currentUsdPrice > 0 && !triggerPrice) {
      const factor = orderType === 'stop_loss' ? DEFAULT_SL_FACTOR : DEFAULT_TP_FACTOR
      // numeric-format-allow: input-field state (triggerPrice) parsed back into the signed order — not display
      setTriggerPrice((currentUsdPrice * factor).toFixed(2))
    }
  }, [currentUsdPrice, orderType])

  // Price diff from current
  const priceDiffPercent = useMemo(() => {
    const trigger = parseFloat(triggerPrice)
    if (!trigger || !currentUsdPrice) return null
    return ((trigger - currentUsdPrice) / currentUsdPrice) * 100
  }, [triggerPrice, currentUsdPrice])

  const handleSubmit = async () => {
    if (!amount || !triggerPrice || !isConnected) return

    // ── [SPRINT-P1B / ADR-014] Stop-Loss hard block (defence in depth) ──
    // The toggle is already disabled, but a stale state or a future refactor must never be able to
    // create an SL. The API rejects it too, with this same reason.
    if (orderType === 'stop_loss') {
      setSubmitError(STOP_LOSS_DEFERRED_REASON)
      return
    }

    // [fix/native-out-signs-weth-limit-sltp] Fail closed on a BUY leg that cannot be signed. The
    // only way here is a chain whose catalog carries no wrapped-native entry while the user has
    // picked native ETH; `resolveSignableToken` returns null rather than handing back the sentinel,
    // and refusing is the correct end state — the alternative is an EIP-712 signature over an order
    // that reverts on every fill. Placed BEFORE startWaitingSound() so the panel never waits on it.
    if (!tokenOut) {
      setSubmitError(UNRESOLVABLE_BUY_TOKEN_REASON)
      return
    }

    // [FEAT-DEPEG-GATE-ORDER-CREATION] Hard guard (defense-in-depth): never sign a Take-Profit
    // order against a depegged or unverifiable pair. The submit button is already disabled on this
    // same condition; this also blocks any programmatic call. Message is sourced straight from the
    // depeg gate, so the reason a user sees on submit matches the live banner above verbatim.
    if (depegBlocking) {
      setSubmitError(depegCheck.message ?? 'This pair could not be verified against its exchange rate.')
      return
    }

    // [ADR-020] Fail closed on a chain with no order-engine router set. getDefaultRouter returns
    // null there — never a sibling chain's router — so there is nothing to commit. An order signed
    // against a router the chain's own executor does not whitelist reverts RouterNotWhitelisted on
    // every fill: it can never execute, only be cancelled. Refuse BEFORE approve/sign, not after.
    const defaultRouter = getDefaultRouter(chainId)
    if (!defaultRouter) {
      setSubmitError(NO_ROUTER_FOR_CHAIN_REASON)
      return
    }

    startWaitingSound()

    let amountIn: string
    try {
      amountIn = parseUnits(amount, tokenIn.decimals).toString()
    } catch {
      stopWaitingSound()
      return // Invalid input (e.g. too many decimals)
    }
    const triggerPriceFloat = parseFloat(triggerPrice)

    // Target price in Chainlink 8-decimal format
    const targetPrice8dec = Math.round(triggerPriceFloat * 1e8).toString()

    // Take-Profit triggers when the price rises ABOVE the target.
    const condition = PriceCondition.ABOVE

    // ── Expected output at the user's TARGET price ──
    // [BUGFIX] Use BigInt arithmetic to avoid precision loss beyond 2^53
    const amountInBn = BigInt(amountIn)
    const priceBn = BigInt(Math.round(triggerPriceFloat * 1e18))
    const expectedOutRaw = amountInBn * priceBn / BigInt(1e18)
    // Adjust for decimal difference between tokenIn and tokenOut
    const decDiff = tokenOut.decimals - tokenIn.decimals
    const expectedOutAdjusted = decDiff > 0
      ? expectedOutRaw * BigInt(10 ** decDiff)
      : decDiff < 0
        ? expectedOutRaw / BigInt(10 ** Math.abs(decDiff))
        : expectedOutRaw

    // [SPRINT-P1B / ADR-013 §1] On v3 the signed floor is derived from the user's target price and
    // the signed slippage bound: minAmountOut = expectedAtTarget × (1 − maxSlippageBps/10_000).
    // The BINDING on-chain floor stays max(oracleFloor, minAmountOut) (V3:532-554) — this value is
    // the user's own absolute lower bound, not the whole protection.
    const minAmountOutBn = v3Live
      ? (expectedOutAdjusted * BigInt(10_000 - maxSlippageBps)) / 10_000n
      : (expectedOutAdjusted * 98n) / 100n // v2 legacy path, unchanged
    const minAmountOut = minAmountOutBn.toString()

    const priceFeed = findPriceFeed(tokenIn, chainId)
    if (!priceFeed) {
      stopWaitingSound()
      setSubmitError(`No Chainlink price feed available for ${tokenIn.symbol}. Select a supported token.`)
      return
    }

    // ── [SPRINT-P1B] $1 economic-floor pre-flight, BEFORE approve ──
    // The approve button only exists inside the review modal that createOrder mounts, so "before
    // approve" means before onSubmit. Without this the user approves + signs and then eats a 400
    // from the server's authoritative dust gate.
    const floorCheck = checkMinOutEconomicFloor({
      minAmountOut: minAmountOutBn,
      tokenOutDecimals: tokenOut.decimals,
      tokenOutUsdPrice: isStablecoin(tokenOut) ? 1 : null,
    })
    if (floorCheck.blocked) {
      stopWaitingSound()
      setSubmitError(floorCheck.reason)
      return
    }

    let config: CreateOrderConfig = {
      tokenIn: { address: tokenIn.address, symbol: tokenIn.symbol, decimals: tokenIn.decimals },
      tokenOut: { address: tokenOut.address, symbol: tokenOut.symbol, decimals: tokenOut.decimals },
      amountIn,
      minAmountOut,
      orderType: OrderType.STOP_LOSS, // Contract uses STOP_LOSS for both SL and TP
      condition,
      targetPrice: targetPrice8dec,
      priceFeed, // Monitor the sell token price
      expirySeconds: EXPIRY_PRESETS[expiryIdx].seconds,
      router: defaultRouter.address,
    }

    // ── [SPRINT-P1B / ADR-014 (a)] v3 pinned canonical route ──
    // Non-DCA on v3 REQUIRES a real routerDataHash (V3:463-465), so the route is pinned here at
    // signing and replayed verbatim by the keeper. Only taken when the launch gate is fully open;
    // otherwise the order stays on the v2 shape (which the executor cannot fill — hence the gate).
    if (v3Live) {
      const canonicalRouter = getCanonicalRouteRouter(chainId)
      const executorV3 = getOrderExecutorV3(chainId)
      if (!canonicalRouter || !executorV3) {
        stopWaitingSound()
        setSubmitError('Conditional orders are unavailable on this network right now.')
        return
      }
      try {
        const route = buildCanonicalRoute({
          tokenIn: tokenIn.address as `0x${string}`,
          tokenOut: tokenOut.address as `0x${string}`,
          amountIn: amountInBn,
          minAmountOut: minAmountOutBn,
          feeTier: pickCanonicalFeeTier({
            tokenInIsStable: isStablecoin(tokenIn),
            tokenOutIsStable: isStablecoin(tokenOut),
          }),
          router: canonicalRouter.address,
          recipient: executorV3,
        })
        config = {
          ...config,
          router: route.router,
          routerDataHash: route.routerDataHash,
          routerData: route.routerData,
          maxSlippageBps,
        }
      } catch (err) {
        stopWaitingSound()
        setSubmitError(err instanceof Error ? err.message : 'Could not build the swap route for this pair.')
        return
      }
    }

    setSubmitError(null)
    await onSubmit(config)
    setAmount('')
    setTriggerPrice('')
  }

  const handleTokenInSelect = (token: Token) => {
    if (token.address === tokenOut?.address) setBuySelection(tokenIn)
    setTokenIn(token)
    setTriggerPrice('')
    setCurrentUsdPrice(0)
  }

  const handleTokenOutSelect = (token: Token) => {
    // [fix/native-out-signs-weth-limit-sltp] `tokenOut` is the RESOLVED leg; with none resolved
    // there is nothing to move into the sell slot, so only the selection changes.
    if (token.address === tokenIn.address && tokenOut) setTokenIn(tokenOut)
    setBuySelection(token)
  }

  const handleSwapTokens = () => {
    // [fix/native-out-signs-weth-limit-sltp] A swap needs a resolved buy leg to move into the sell
    // slot; with none there is nothing to swap, so this is a no-op rather than half a swap.
    if (!tokenOut) return
    playClick()
    const prevIn = tokenIn
    const prevOut = tokenOut
    setTokenIn(prevOut)
    setBuySelection(prevIn)
    setTriggerPrice('')
    setCurrentUsdPrice(0)
  }

  const applyPercentToTrigger = (percent: number) => {
    if (currentUsdPrice <= 0) return
    playClick()
    // numeric-format-allow: input-field state (triggerPrice) parsed back into the signed order — not display
    setTriggerPrice((currentUsdPrice * (1 + percent / 100)).toFixed(2))
  }

  const slPresets = [
    { label: '-5%', value: -5 },
    { label: '-10%', value: -10 },
    { label: '-15%', value: -15 },
    { label: '-20%', value: -20 },
  ]
  const tpPresets = [
    { label: '+10%', value: 10 },
    { label: '+25%', value: 25 },
    { label: '+50%', value: 50 },
    { label: '+100%', value: 100 },
  ]
  const presets = orderType === 'stop_loss' ? slPresets : tpPresets

  return (
    <div className="rounded-2xl border border-cream-08 bg-surface-secondary p-4">
      {/* SL / TP toggle */}
      <div className="mb-4 flex gap-1 rounded-lg border border-cream-08 bg-surface-tertiary p-0.5">
        {/* [SPRINT-P1B / ADR-014] Stop-Loss is deferred to the v4 executor — disabled, never
            selectable. Kept visible (not deleted) so the deferral is explicit to the user rather
            than silently missing. */}
        <button
          type="button"
          disabled
          data-testid="sltp-stop-loss-disabled"
          title={`${STOP_LOSS_DEFERRED_REASON}. A pinned route can fail to fill in a fast market, and for a stop-loss that is the loss.`}
          className="flex-1 cursor-not-allowed rounded-md border border-transparent py-2 text-[12px] font-semibold text-cream-35 opacity-50"
        >
          Stop Loss · Soon
        </button>
        <button
          onClick={() => { setOrderType('take_profit'); setTriggerPrice(''); playClick() }}
          className={`flex-1 rounded-md py-2 text-[12px] font-semibold transition ${
            orderType === 'take_profit'
              ? 'bg-green-500/20 text-green-400 border border-green-500/30'
              : 'text-cream-50 hover:text-cream border border-transparent'
          }`}
        >
          Take Profit
        </button>
      </div>

      {/* Intent explanation */}
      <div className="mb-3 rounded-lg border border-cream-08 bg-surface-tertiary px-3 py-2">
        <span className={`text-[11px] font-semibold ${orderType === 'stop_loss' ? 'text-red-400' : 'text-green-400'}`}>
          {orderType === 'stop_loss' ? 'Stop Loss' : 'Take Profit'}
        </span>
        <span className="ml-1.5 text-[10px] text-cream-50">
          {orderType === 'stop_loss'
            ? `Sell ${tokenIn.symbol} automatically if price drops to your target`
            : `Sell ${tokenIn.symbol} automatically when price rises to your target`}
        </span>
      </div>

      {/* Sell token + amount */}
      <div className="mb-3">
        <label className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-cream-35">
          {orderType === 'stop_loss' ? 'Protect' : 'Take profit on'}
        </label>
        <div className="flex items-center gap-2 rounded-xl border border-cream-08 bg-surface-primary px-3 py-2.5">
          <TokenSelector selected={tokenIn} onSelect={handleTokenInSelect} disabledAddress={tokenOut?.address} />
          <input
            type="text"
            inputMode="decimal"
            placeholder="0.00"
            value={amount}
            // [BUGFIX] Prevent multiple decimal points (old regex /[^0-9.]/g allowed "1.2.3")
            onChange={e => {
              const v = e.target.value.replace(/[^0-9.]/g, '')
              const parts = v.split('.')
              setAmount(parts.length > 2 ? parts[0] + '.' + parts.slice(1).join('') : v)
            }}
            className="flex-1 bg-transparent text-right text-lg font-semibold text-cream outline-none placeholder:text-cream-20"
          />
        </div>
      </div>

      {/* Swap direction */}
      <div className="my-2 flex justify-center">
        <button
          onClick={handleSwapTokens}
          className="rounded-full border border-cream-08 bg-surface-primary p-1.5 text-cream-50 transition-all hover:border-cream-35 hover:text-cream active:scale-90"
          title="Swap tokens"
        >
          ⇅
        </button>
      </div>

      {/* Receive token */}
      <div className="mb-4">
        <label className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-cream-35">Receive</label>
        <div className="flex items-center gap-2 rounded-xl border border-cream-08 bg-surface-primary px-3 py-2.5">
          <TokenSelector selected={tokenOut} onSelect={handleTokenOutSelect} disabledAddress={tokenIn?.address} />
          <span className="flex-1 text-right text-sm text-cream-35">
            {currentUsdPrice > 0 && amount
              ? `≈ ${fmtToken(parseFloat(amount) * parseFloat(triggerPrice || '0'))}`
              : 'Set trigger price below'}
          </span>
        </div>
      </div>

      {/* [FEAT-DEPEG-GATE-ORDER-CREATION] cbETH depeg HARD block — mirrors SwapBox's copy so the
          same event reads identically wherever a user encounters it. No click-through. */}
      {depegHardBlocked && (
        <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger" data-testid="sltp-depeg-block">
          <span className="font-semibold">&#9888; Order blocked: {depegCheck.symbol} depeg.</span>{' '}
          {depegCheck.message}
          <span className="mt-1 block text-xs text-danger/80">
            The market price has diverged sharply from the protocol exchange rate, likely a depeg or oracle manipulation. This cannot be overridden. Try again once the prices reconverge.
          </span>
        </div>
      )}
      {/* [FEAT-DEPEG-GATE-ORDER-CREATION] The depeg check applies but could NOT be run — same
          posture and copy as SwapBox: blocks, but never claims a depeg when the truth is we could
          not check. */}
      {depegUnverified && (
        <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger" data-testid="sltp-depeg-unverified">
          <span className="font-semibold">&#9888; Order paused: price not verified.</span>{' '}
          {depegCheck.message}
          <span className="mt-1 block text-xs text-danger/80">
            We could not get usable price-feed data to check this asset against its exchange rate, so we are not letting the order be created on a price we have not verified. This is not itself a depeg finding. We have not been able to make one either way. It clears once the feeds return good data.
          </span>
        </div>
      )}
      {/* [FEAT-DEPEG-GATE-ORDER-CREATION] Informed consent — 2–10% off the exchange rate, same
          checkbox shape as SwapBox. */}
      {depegConsentNeeded && (
        <div className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning" data-testid="sltp-depeg-consent">
          <span className="font-semibold">&#9888; Possible depeg:</span> {depegCheck.message}
          <label className="mt-2 flex min-h-[44px] items-center gap-2 text-xs text-warning/90 sm:min-h-0">
            <input
              type="checkbox"
              checked={depegAccepted}
              onChange={(e) => setAcceptedDepeg(e.target.checked ? depegCheck.divergence : null)}
              className="h-5 w-5 accent-warning"
            />
            I understand {depegCheck.symbol} may be depegged and want to proceed.
          </label>
        </div>
      )}

      {/* Current price display */}
      {currentUsdPrice > 0 && (
        <div className="mb-2 flex items-center justify-between rounded-lg border border-cream-08 bg-surface-tertiary px-3 py-2">
          <span className="text-[11px] text-cream-50">Current {tokenIn.symbol} price</span>
          <span className="text-[12px] font-semibold text-cream">{fmtUsd(currentUsdPrice)}</span>
        </div>
      )}

      {/* Trigger price */}
      <div className="mb-3">
        <div className="mb-1 flex items-center justify-between">
          <label className="text-xs text-cream-50">
            Trigger at (USD)
          </label>
          {currentUsdPrice > 0 && (
            <span className="text-[10px] text-cream-35">
              Current: {fmtUsd(currentUsdPrice)}
            </span>
          )}
        </div>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-cream-35">$</span>
          <input
            type="number"
            step="any"
            placeholder={loadingPrice ? 'Loading...' : '0.00'}
            value={triggerPrice}
            onChange={(e) => setTriggerPrice(e.target.value)}
            className="w-full rounded-lg border border-cream-08 bg-surface-tertiary py-2.5 pl-7 pr-3 text-sm text-cream outline-none focus:border-cream-35"
          />
        </div>

        {/* Percentage presets */}
        {currentUsdPrice > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {presets.map((p) => (
              <button
                key={p.value}
                onClick={() => applyPercentToTrigger(p.value)}
                className={`flex-1 rounded-md border py-1 text-[10px] font-medium transition ${
                  p.value < 0
                    ? 'border-cream-08 bg-surface-tertiary text-red-400 hover:border-red-400/30'
                    : 'border-cream-08 bg-surface-tertiary text-green-400 hover:border-green-400/30'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        )}

        {priceDiffPercent !== null && (
          <p className={`mt-1 text-[11px] ${
            priceDiffPercent > 0
              ? 'text-green-400'
              : priceDiffPercent < 0
                ? 'text-red-400'
                : 'text-cream-50'
          }`}>
            {fmtPct(priceDiffPercent, 2, { sign: true })} from current price
          </p>
        )}
      </div>

      {/* Expiry */}
      <div className="mb-3">
        <label className="mb-1 block text-xs text-cream-50">Order expires</label>
        <div className="flex gap-1.5">
          {EXPIRY_PRESETS.slice(1, 5).map((preset, i) => (
            <button
              key={preset.seconds}
              onClick={() => { setExpiryIdx(i + 1); playClick() }}
              className={`flex-1 rounded-lg py-2 text-[11px] font-medium transition ${
                expiryIdx === i + 1
                  ? 'border border-cream bg-cream text-black'
                  : 'border border-cream-08 bg-surface-tertiary text-cream-65 hover:border-cream-35'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      {/* Submit */}
      {!isConnected ? (
        <div className="flex justify-center">
          <ConnectButton />
        </div>
      ) : (
        <button
          // [BUGFIX] await async handleSubmit to catch errors properly
          onClick={async () => { playTouchMP3(); await handleSubmit() }}
          disabled={isSubmitting || !amount || !triggerPrice || depegBlocking || !tokenOut}
          className={`w-full rounded-xl py-3 text-sm font-bold transition-all ${
            isSubmitting || !amount || !triggerPrice || depegBlocking || !tokenOut
              ? 'cursor-not-allowed bg-cream-08 text-cream-35'
              : orderType === 'stop_loss'
                ? 'bg-red-500/80 text-white hover:bg-red-500 active:scale-[0.98]'
                : 'bg-green-500/80 text-white hover:bg-green-500 active:scale-[0.98]'
          }`}
        >
          {isSubmitting
            ? 'Signing order...'
            : orderType === 'stop_loss'
              ? `Set Stop Loss at $${triggerPrice || 'n/a'}`
              : `Set Take Profit at $${triggerPrice || 'n/a'}`}
        </button>
      )}

      {/* [SPRINT-P1B] Pre-approve blocking reason (SL deferral / dust floor / route build). */}
      {submitError && (
        <div
          data-testid="conditional-submit-error"
          className="mt-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-300"
        >
          {submitError}
        </div>
      )}

      {/* [SPRINT-P1B / ADR-014 (a)] Honest liveness copy — a pinned route is not a fill guarantee. */}
      {v3Live && (
        <div
          data-testid="pinned-route-liveness-note"
          className="mt-2 rounded-lg border border-cream-08 bg-surface-tertiary px-3 py-2 text-[10px] text-cream-50"
        >
          This order executes when your price is met <strong className="text-cream-65">if the pinned
          route is viable</strong> at that moment; otherwise it stays open until it expires. The
          route is fixed when you sign, so it cannot be front-run by a changed quote, but it also
          cannot re-route around a pool that has dried up.
        </div>
      )}

      {/* Info badge */}
      <div className="mt-3 flex items-center gap-2 rounded-lg border border-cream-gold/20 bg-cream-gold/5 px-3 py-2">
        <span className="text-[10px] text-cream-50">
          <span className="font-semibold text-cream-gold">Autonomous execution</span>: Chainlink oracles monitor price on-chain. Your order executes automatically when target is hit. Approve once, then sign: no infinite approvals, no browser needed.
        </span>
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════
//  ORDERS LIST
// ══════════════════════════════════════════════════════════
function ConditionalOrdersList({
  active,
  history,
  onCancel,
  cancelChecking = null,
  onRemove,
}: {
  active: AutonomousOrder[]
  history: AutonomousOrder[]
  onCancel: (id: string) => void
  /** [R5] The pre-cancel check in flight (an order id, 'all', or null): that control shows itself busy. */
  cancelChecking?: string | null
  onRemove: (id: string) => void
}) {
  if (active.length === 0 && history.length === 0) {
    return (
      <div className="rounded-2xl border border-cream-08 bg-surface-secondary p-6 text-center text-sm text-cream-50">
        No stop loss or take profit orders yet.
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {active.length > 0 && (
        <>
          <h4 className="text-xs font-semibold text-cream-50">Active</h4>
          {active.map(order => (
            <ConditionalOrderCard key={order.id} order={order} onCancel={onCancel} cancelBusy={cancelChecking === order.id} />
          ))}
        </>
      )}

      {history.length > 0 && (
        <>
          <h4 className="mt-3 text-xs font-semibold text-cream-50">History</h4>
          {history.map(order => (
            <ConditionalOrderCard key={order.id} order={order} onRemove={onRemove} />
          ))}
        </>
      )}
    </div>
  )
}

// ══════════════════════════════════════════════════════════
//  ORDER CARD
// ══════════════════════════════════════════════════════════
function ConditionalOrderCard({
  order,
  onCancel,
  cancelBusy = false,
  onRemove,
}: {
  order: AutonomousOrder
  onCancel?: (id: string) => void
  /** [R5] This order's pre-cancel check is in flight: the Cancel button shows itself busy. */
  cancelBusy?: boolean
  onRemove?: (id: string) => void
}) {
  // Determine if SL or TP based on condition
  const isSL = order.order?.condition === PriceCondition.BELOW
  const typeColor = isSL ? 'text-red-400' : 'text-green-400'
  const typeLabel = isSL ? 'Stop Loss' : 'Take Profit'
  // [fix/cross-chain-order-cancel] The order's own chain, always visible; flagged if it doesn't
  // match the connected wallet before the Cancel click. SL/TP creation is Base-pinned
  // (LIMIT_TP_CHAIN_ID), so this is defense/consistency, not the common case.
  const chainId = useChainId()
  const orderChainId = order.chainId ?? 1
  const chainMismatch = orderChainId !== chainId
  const orderChainName = getChainName(orderChainId)

  const statusColors: Record<string, string> = {
    signing: 'text-yellow-400',
    active: 'text-blue-400',
    executing: 'text-cyan-400',
    filled: 'text-green-400',
    expired: 'text-cream-35',
    cancelled: 'text-cream-35',
    error: 'text-red-400',
  }

  const statusLabels: Record<string, string> = {
    signing: 'Signing...',
    active: 'Watching...',
    executing: 'Executing...',
    filled: 'Filled',
    expired: 'Expired',
    cancelled: 'Cancelled',
    error: 'Failed',
  }

  const amountIn = order.order?.amountIn
    ? formatUnits(BigInt(order.order.amountIn.toString()), order.tokenInDecimals)
    : 'n/a'

  // Target price from 8-decimal Chainlink format
  const targetPriceUsd = order.order?.targetPrice
    ? Number(BigInt(order.order.targetPrice.toString())) / 1e8
    : 0

  const isActive = order.status === 'active' || order.status === 'executing' || order.status === 'signing'

  const timeLeft = order.expiresAt - Date.now()
  const daysLeft = Math.max(0, Math.floor(timeLeft / (1000 * 60 * 60 * 24)))
  const hoursLeft = Math.max(0, Math.floor((timeLeft % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)))

  return (
    <div className="rounded-xl border border-cream-08 bg-surface-secondary p-3">
      {/* Header */}
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className={`text-[11px] font-bold ${typeColor}`}>{typeLabel}</span>
          <span className="text-sm font-medium text-cream">
            {fmtToken(amountIn)} {order.tokenInSymbol}
          </span>
          <span className="text-cream-35">→</span>
          <span className="text-sm text-cream-50">{order.tokenOutSymbol}</span>
          {/* [fix/cross-chain-order-cancel] The order's own chain — flagged if it doesn't match
              the connected wallet, before the Cancel click. */}
          <span
            data-testid="order-chain-badge"
            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
              chainMismatch ? 'bg-amber-400/15 text-amber-300' : 'bg-cream-08 text-cream-50'
            }`}
          >
            {orderChainName}
          </span>
        </div>
        <span className={`text-[11px] font-semibold ${statusColors[order.status] || 'text-cream-50'}`}>
          {statusLabels[order.status] || order.status}
        </span>
      </div>

      {/* Trigger price + expiry */}
      <div className="mb-2 flex items-center justify-between text-[11px] text-cream-50">
        <span>Trigger: {fmtUsd(targetPriceUsd)}</span>
        {isActive && timeLeft > 0 && (
          <span>{daysLeft > 0 ? `${daysLeft}d ${hoursLeft}h` : `${hoursLeft}h`} left</span>
        )}
      </div>

      {/* Error */}
      {order.error && (
        <p className="mb-2 text-[11px] text-red-400">{order.error}</p>
      )}

      {/* Tx hash — chain-aware explorer link, the order's own chain (orderChainId above), not the connected wallet's */}
      {order.txHash && (
        <a
          href={explorerTxUrl(order.txHash, orderChainId)}
          target="_blank"
          rel="noopener noreferrer"
          className="mb-2 block text-[11px] text-cream-gold hover:underline"
        >
          View on explorer ↗
        </a>
      )}

      {/* Actions */}
      <div className="flex gap-2">
        {onCancel && isActive && (
          <button
            onClick={() => { onCancel(order.id); playClick() }}
            disabled={cancelBusy}
            aria-busy={cancelBusy || undefined}
            title={chainMismatch ? `This order is on ${orderChainName}: switching your wallet is required to cancel it` : undefined}
            className="rounded-lg border border-cream-08 px-3 py-1.5 text-[11px] text-cream-50 transition hover:border-red-400 hover:text-red-400 disabled:opacity-50"
          >
            {chainMismatch ? `Switch to ${orderChainName}` : 'Cancel'}
          </button>
        )}
        {onRemove && !isActive && (
          <button
            onClick={() => { onRemove(order.id); playClick() }}
            className="rounded-lg border border-cream-08 px-3 py-1.5 text-[11px] text-cream-50 transition hover:border-cream-35 hover:text-cream"
          >
            Remove
          </button>
        )}
      </div>
    </div>
  )
}
