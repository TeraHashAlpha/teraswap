'use client'

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useAccount, useBalance } from 'wagmi'
import { formatUnits, parseUnits } from 'viem'
import TokenSelector from './TokenSelector'
import QuoteBreakdown from './QuoteBreakdown'
import SwapButton from './SwapButton'
import TransactionPreview from './TransactionPreview'
import SplitReviewModal from './SplitReviewModal'
import CowOrderReviewModal from './CowOrderReviewModal'
import SlippageModal, { calculateAutoSlippage } from './SlippageModal'
import SourceToggle from './SourceToggle'
import { shouldShowSourceToggle } from '@/lib/ui/source-toggle-visibility'
import ActiveApprovals from './ActiveApprovals'
import { useQuote } from '@/hooks/useQuote'
import { quoteMatchesSelection } from '@/lib/quote-identity'
import { useSwap, type SwapStatus, type QuoteToAmountBySource } from '@/hooks/useSwap'
import { orderExecutableFallbacks, scopeToExecutable } from '@/lib/executable-sources'
import { useApproval } from '@/hooks/useApproval'
import TokenAddressBadge from '@/components/TokenAddressBadge'
import DigitRoller from '@/components/DigitRoller'
import ChainIcon from './icons/ChainIcon'
import { useChainlinkPrice } from '@/hooks/useChainlinkPrice'
import { useSwapPriceTier } from '@/hooks/useSwapPriceTier'
import SwapUnpricedConsentDialog from './SwapUnpricedConsentDialog'
import NewRouteDialog from './NewRouteDialog'
import { useRouteSwitch } from '@/hooks/useRouteSwitch'
import { PRICE_NOT_CHECKED_TEXT } from '@/lib/swap-stop-texts'
import { newRoutePairCheck } from '@/lib/new-route-price'
import { NEW_ROUTE_TITLE, newRouteBody, NO_OTHER_ROUTE_MESSAGE } from '@/lib/swap-fallback'
import { useFailedSources } from '@/hooks/useFailedSources'
import { useCowChoice, useEndCowChoice } from '@/hooks/useCowChoice'
import { useOpenCowOrders } from '@/hooks/useOpenCowOrders'
import { cowEndToast, cowHold } from '@/lib/cow-hold'
import { allButCow, cowRouteBody, cowRouteLeft, USE_COW_LABEL } from '@/lib/cow-route'
import { scopeToAvailable } from '@/lib/failed-sources'
import { deriveMinimumOutput } from '@/lib/minimum-output'
import type { SwapPriceLeg } from '@/lib/swap-price-tier'
import { useDepegCheck } from '@/hooks/useDepegCheck'
import { evaluatePriceGate } from '@/lib/price-gate'
import { evaluatePairOracle } from '@/lib/chainlink'
import { useSwapHistory } from '@/hooks/useSwapHistory'
import { setParticleTurbo } from './ParticleNetwork'
// analytics-tracker removed (dead code — server-side /api/analytics is the source of truth)
// Security tracking moved server-side — events are recorded by /api/log-swap
import { useActiveApprovals } from '@/hooks/useActiveApprovals'
import { useSplitRoute } from '@/hooks/useSplitRoute'
import { isSplitQuoteStale } from '@/lib/split-routing-types'
import { useSplitSwap } from '@/hooks/useSplitSwap'
import SplitRouteVisualizer from './SplitRouteVisualizer'
import { findToken, isNativeETH, type Token } from '@/lib/tokens'
import { DEFAULT_SLIPPAGE, COW_VAULT_RELAYER, AGGREGATOR_META, UNVERIFIED_SWAP_WARN_USD, UNVERIFIED_SWAP_BLOCK_USD, MEV_PREFERENCE_THRESHOLD, PRICE_IMPACT_CONSENT_TOLERANCE, DEPEG_CONSENT_TOLERANCE } from '@/lib/constants'
import { isTrustedSpender } from '@/lib/trusted-addresses'
import { useQuoteChainId } from '@/hooks/useChainId'
import { isChainActive, getChainConfig, remapPairToChain } from '@/lib/chains'
import { isUsdStablecoin } from '@/lib/chains/stablecoins'
import { explorerTxUrl } from '@/lib/chains/tokens'
import { estimateSwapUsd } from '@/lib/swap-usd-estimate'
import { estimateMevSavings } from '@/lib/mev-savings'
import { selectBestWithMevPreference } from '@/lib/mev-preference'
import { updateSwapStatus } from '@/lib/analytics'
import { formatWithSeparator, stripSeparator, fmtToken, fmtTokenDown, fmtUsd, fmtPct, fmtInt } from '@/lib/format'
import { safeBigInt } from '@/lib/utils'
import { INTEGRATED_DEX_SOURCE_COUNT } from '@/config/product-claims'
import { playSwapConfirmMP3, playCancelOrderMP3, playQuoteReceived, startWaitingSound, stopWaitingSound } from '@/lib/sounds'
import { useToast } from '@/components/ToastProvider'
import { QuoteBreakdownSkeleton } from '@/components/Skeleton'
import { useEthGasCost } from '@/hooks/useEthGasCost'
import { trackWalletActivity } from '@/lib/wallet-activity-tracker'

/**
 * [feat/swap-price-tiers D2] A leg's USD reference from the server tier: a `priced` or `single-source`
 * leg has one (the quorum's conservative price, or the single source's); `unpriced` / unknown has none.
 */
function legReferenceUsd(leg: SwapPriceLeg | undefined): number | null {
  if (!leg || leg.tier === 'unpriced' || typeof leg.usd !== 'number') return null
  return leg.usd
}

export default function SwapBox() {
  const [tokenIn, setTokenIn] = useState<Token | null>(findToken('ETH') ?? null)
  const [tokenOut, setTokenOut] = useState<Token | null>(findToken('USDC') ?? null)
  const [displayAmountIn, setDisplayAmountIn] = useState('')
  const [slippage, setSlippage] = useState(DEFAULT_SLIPPAGE)
  const [isAutoSlippage, setIsAutoSlippage] = useState(true)
  const [showSlippage, setShowSlippage] = useState(false)
  const [spender, setSpender] = useState<`0x${string}` | undefined>()
  // [feat/retire-force-mev, owner 2026-11-06] The Force MEV Protection toggle, its "No MEV-protected quote" notice and the
  // "CoW Protocol available… Enable" strip (with its localStorage dismissal) are retired. CoW stays an ordinary source.
  const [excludedSources, setExcludedSources] = useState<Set<string>>(new Set())
  // Tracks whether priceCheck data is stale relative to the current sell amount.
  // Set true when the amount changes; cleared once a fresh `meta` (quote) resolves.
  // Used to suppress the price-deviation banner from flashing on stale data.
  const [priceCheckStale, setPriceCheckStale] = useState(false)
  // [SPRINT-9J J1] Informed consent for a price-impact deviation. A healthy-oracle
  // deviation is the trade's OWN price impact (slippage the user accepts), not an
  // oracle-safety event — so it is acceptable via this checkbox rather than an
  // indefinite block. [review F1] We store the ACCEPTED deviation (not a bare
  // boolean) so consent auto-arms again if a quote refresh escalates the impact
  // beyond what the user accepted. Reset to null on every trade-parameter change.
  const [acceptedDeviation, setAcceptedDeviation] = useState<number | null>(null)

  // [SPRINT-9W-oracle] Informed consent for a cbETH depeg (market-vs-exchange-rate divergence) — a
  // SECOND, independent verdict alongside acceptedDeviation. Same shape (store the ACCEPTED
  // divergence so consent auto-arms again if it worsens) and same reset-on-trade-param-change rule.
  const [acceptedDepeg, setAcceptedDepeg] = useState<number | null>(null)

  // [feat/swap-price-tiers D3] Informed consent for a pair with NO reference price on either leg.
  // Requested by the Swap click when the server's tier is `unpriced`; the dialog is ALSO open while
  // /api/swap's 409 `unpriced_ack_required` stands (useSwap.unpricedAckRequired or, for a split,
  // useSplitSwap.unpricedAckRequired — the server is the authority, D1; derived below, no effect).
  // Per attempt, never remembered: Continue re-runs execute(…, { unpricedAck: true }) on whichever
  // hook owns the attempt, which clears that hook's flag; Cancel resets it. [fix/unpriced-ack-paths]
  const [unpricedConsentRequested, setUnpricedConsentRequested] = useState(false)

  const handleSourceToggle = useCallback((source: string) => {
    setExcludedSources(prev => {
      const next = new Set(prev)
      if (next.has(source)) next.delete(source)
      else next.add(source)
      return next
    })
  }, [])

  // Raw amount without separators — used for all calculations
  const amountIn = stripSeparator(displayAmountIn)

  const { address, isConnected, chain } = useAccount()
  // [Sprint 45] "Correct chain" = the wallet is on a SUPPORTED + ACTIVE chain
  // (one whose FeeCollector is deployed), not strictly mainnet. This lets Base —
  // and any future activated L2 — drive quotes/balances instead of forcing
  // "Switch to Ethereum". On a coming-soon chain isChainActive is false, so the
  // existing coming-soon UX (banner + disabled swap) is preserved unchanged.
  // Only meaningful once CONNECTED — there is no "wrong chain" for a browsing
  // visitor with no wallet at all. [feat/quote-before-wallet]
  const isCorrectChain = !!chain && isChainActive(chain.id)
  // [feat/quote-before-wallet] Quoting is a READ — it needs inputs, not an
  // account. Chain-correctness is a wallet-action concern (can this address
  // actually execute here?), so it only gates once a wallet is connected.
  const isChainOkForQuote = !isConnected || isCorrectChain

  // [SPRINT-9F bug4] Active chain id — also feeds the chain-aware spender
  // allowlist + token remap below. Declared here so the balance query targets
  // the chain the user is actually on; switching networks now re-reads the
  // correct balance instead of the stale connected-by-default (mainnet) one.
  // [feat/quote-before-wallet] useQuoteChainId (not useActiveChainId): while
  // disconnected this follows ChainSelector's pick instead of assuming
  // mainnet, so the quote/remap/banner below all agree with what the visitor
  // is actually browsing.
  const activeChainId = useQuoteChainId()

  // Recalculate auto-slippage when the token pair or chain changes.
  // [CHORE-STABLECOIN-CONSTANT] Membership is chain-keyed now, so the active chain is an
  // input (declared after activeChainId for that reason).
  useEffect(() => {
    if (isAutoSlippage && tokenIn && tokenOut) {
      setSlippage(calculateAutoSlippage(tokenIn.symbol, tokenOut.symbol, activeChainId))
    }
  }, [isAutoSlippage, tokenIn?.symbol, tokenOut?.symbol, activeChainId])

  const { data: balanceIn } = useBalance({
    address,
    chainId: activeChainId,
    token: tokenIn && !isNativeETH(tokenIn) ? tokenIn.address : undefined,
    query: { enabled: isConnected && isCorrectChain && !!tokenIn },
  })

  const excludeArray = useMemo(() => excludedSources.size > 0 ? Array.from(excludedSources) : undefined, [excludedSources])
  const { meta: rawMeta, loading: quoteLoading, error: quoteError, retryIn: quoteRetryIn, splitPoll, countdown, refresh: refreshQuote } =
    useQuote(tokenIn, tokenOut, amountIn, isChainOkForQuote, excludeArray, { logQuote: true })

  // [LP-04 / P140] Smart MEV routing — logic extracted to
  // src/lib/mev-preference.ts for direct unit testing.
  // [CHORE-SUSHI-V7] Executable scoping runs FIRST: the winner offered for
  // execution must be settleable on this chain (quote-only sources — e.g.
  // Sushi v7/RedSnwapper — stay visible in the list but never win the
  // button), and the MEV threshold then compares against a settleable best.
  // [fix/stale-quote-pair-flip] Single choke point: only a quote whose identity
  // matches the CURRENT chain/pair/decimals feeds the display, the oracle gates
  // and quoteToAmountBySource. A quote with no (or a mismatching) identity is
  // treated as no quote — fail closed. useQuote already filters; this is the
  // belt for the render right after a ⇅ flip or a token change.
  const matchedRawMeta = useMemo(
    () => (rawMeta && quoteMatchesSelection(rawMeta.identity, { chainId: activeChainId, tokenIn, tokenOut }) ? rawMeta : null),
    [rawMeta, activeChainId, tokenIn, tokenOut],
  )
  // Decimals come from the quote itself, never from the (possibly already
  // flipped) selected token — raw `toAmount` is only meaningful at its own scale.
  const quoteDecimalsOut = matchedRawMeta?.identity.decimalsOut ?? null
  // The 2nd argument (the retired force toggle) is deprecated and ignored; `false` was its default.
  // [goal 199 R2] A route that just failed for this pair is not selected again for 5 minutes; it stays in the Compare list, flagged.
  const failedSources = useFailedSources(activeChainId, tokenIn, tokenOut, amountIn, slippage)
  // [goal 199 R2-5] CoW, once chosen on the last screen, is the selected route until the trade changes or the swap ends.
  const cow = useCowChoice({ account: address, chainId: activeChainId, tokenIn, tokenOut, amountIn, slippage })
  const passedOver = useMemo(() => (cow.chosen ? allButCow(matchedRawMeta, failedSources) : failedSources), [cow.chosen, matchedRawMeta, failedSources])
  const { meta, smartMevApplied } = useMemo(
    () => selectBestWithMevPreference(scopeToAvailable(scopeToExecutable(matchedRawMeta, activeChainId), passedOver, activeChainId), false, AGGREGATOR_META, MEV_PREFERENCE_THRESHOLD, passedOver),
    [matchedRawMeta, activeChainId, passedOver],
  )

  // [SPRINT-9E] Re-resolve the selected tokens to the ACTIVE chain's addresses
  // whenever the chain changes. The defaults (findToken) are mainnet addresses;
  // without this, Base would quote e.g. MAINNET USDC (0xA0b8…) on chainId 8453 →
  // every source rejects it ("1inch 400: not valid token") → "No valid quotes".
  // remapPairToChain is a no-op on mainnet (same address) so mainnet is unchanged.
  // [fix/chain-switch-token-fallback] A leg with no home on the new chain (mainnet SNX → Arbitrum) used to be
  // KEPT, address and all; now the pair falls back to the chain's default pair — never a foreign address.
  const pairRef = useRef({ tokenIn, tokenOut })
  pairRef.current = { tokenIn, tokenOut }
  useEffect(() => {
    const next = remapPairToChain(pairRef.current.tokenIn, pairRef.current.tokenOut, activeChainId)
    setTokenIn(next.tokenIn)
    setTokenOut(next.tokenOut)
    // [review F1] A chain switch is a new trade — drop any prior price-impact consent.
    setAcceptedDeviation(null)
    setAcceptedDepeg(null) // [SPRINT-9W-oracle] drop depeg consent too
  }, [activeChainId])
  // [P223] Swap activation guard. A chain is "coming soon" until its
  // FeeCollector is deployed (config.contracts.feeCollector !== null). Mainnet
  // is active, so chainActive is always true there and nothing below changes.
  const chainActive = isChainActive(activeChainId)
  const chainName = (() => {
    try { return getChainConfig(activeChainId).name } catch { return 'this network' }
  })()

  // Play subtle sound when a new quote arrives
  // [BUGFIX] Use AbortController to cancel stale spender fetch on rapid source changes
  useEffect(() => {
    if (meta?.best.source) {
      playQuoteReceived()
      const controller = new AbortController()
      fetch(`/api/spender?source=${meta.best.source}${activeChainId !== 1 ? `&chainId=${activeChainId}` : ''}`, { signal: controller.signal })
        .then(r => r.json())
        .then(data => {
          if (data.spender) {
            // [FULL-H-02] Validate the spender against the client-side
            // allowlist before trusting it. A compromised /api/spender
            // response must never let the user approve an attacker address.
            if (!isTrustedSpender(data.spender, activeChainId)) {
              console.error('[Security] Untrusted spender address from /api/spender:', data.spender)
              setSpender(undefined)
              toast({ type: 'error', title: 'Swap unavailable', description: 'Spender validation failed. Please try again or choose another route.' })
              return // Do NOT set the spender state
            }
            setSpender(data.spender as `0x${string}`)
          }
        }).catch(() => {})
      return () => controller.abort()
    } else {
      // [BUGFIX] Clear spender when MEV filter nullifies meta
      setSpender(undefined)
    }
  }, [meta?.best.source, activeChainId])

  const { plan: approvalPlan, status: approvalStatus, error: approvalError, approve, isReady: approvalReady } =
    useApproval(tokenIn, amountIn, spender)

  // [P104] We pass the raw adapter gasUsd from the best non-CoW quote
  // rather than the engine-computed gasSavingsUsd — the server clamps it
  // (max $500) and computes the persisted gas_savings_usd from there.
  const bestNonCowGasUsd = meta?.all.find((q) => q.source !== 'cowswap')?.gasUsd
  // [Architect ruling R3-2] Every source's accepted quote, not just the best
  // one's. useSwap floors (and fee-checks) whichever source executes against
  // ITS OWN quote — the 9O fallback walk picks its candidates from this same
  // `meta.all` (orderExecutableFallbacks → swap-fallback.ts:35), so a
  // legitimately worse next-best route is no longer measured against the best
  // quote and refused. `meta.best` is `meta.all[0]`, so the primary path reads
  // exactly the figure the UI rendered at :485-487.
  const quoteToAmountBySource = useMemo<QuoteToAmountBySource>(
    () => Object.fromEntries((meta?.all ?? []).map((q) => [q.source, q.toAmount])),
    [meta],
  )
  // [203b R4] The hold of an open CoW order (computed below, from this hook's own status) as the hook reads it at its last step.
  const cowHeldRef = useRef(false)
  const singleSwap = useSwap(tokenIn, tokenOut, amountIn, slippage, quoteToAmountBySource, bestNonCowGasUsd, () => cowHeldRef.current)
  const { status: swapStatus, txHash, txChainId, errorMessage: swapReason, priceGuardBlocked, priceGuardDeviation, unpricedAckRequired, simulationPassed, simulationSkipped, cowOrderUid, fallbackNotice, routeSwitch, noOtherRoute, accepted: acceptedAmount, pendingSwap, pendingCowOrder, mevSurplusActualWei, execute: executeSwap, confirmSwap, confirmCowOrder, reset: resetSwap } = singleSwap
  useEndCowChoice(swapStatus, singleSwap.cowFailed, cow.clear)
  const swapError = noOtherRoute ? NO_OTHER_ROUTE_MESSAGE : swapReason // [goal 199 R4]

  // [SPRINT-9S S2] Direction-agnostic execution price. Derive the USD price of the NON-stable
  // side from the stable side (≈$1): tokenOut stable → price of tokenIn (out/in); tokenIn stable
  // → price of tokenOut (in/out). The latter is NEW — it makes SELLING a stablecoin run the same
  // oracle deviation check as BUYING it (previously only the stablecoin-OUT direction was checked).
  const { execIn, execOut } = meta?.best && tokenIn && tokenOut && quoteDecimalsOut !== null
    ? (() => {
        // [11-L-01] safeBigInt: malformed toAmount → skip price computation.
        const outBig = safeBigInt(meta.best.toAmount)
        if (outBig === null) return { execIn: null, execOut: null }
        const outAmount = Number(formatUnits(outBig, quoteDecimalsOut))
        const inAmount = Number(amountIn)
        if (inAmount <= 0 || outAmount <= 0) return { execIn: null, execOut: null }
        // [CHORE-STABLECOIN-CONSTANT] ~$1 membership is chain-keyed (single source of truth).
        return {
          execIn: isUsdStablecoin(tokenOut.symbol, activeChainId) ? outAmount / inAmount : null,
          execOut: isUsdStablecoin(tokenIn.symbol, activeChainId) ? inAmount / outAmount : null,
        }
      })()
    : { execIn: null, execOut: null }

  const priceCheck = useChainlinkPrice(tokenIn?.address, execIn)
  // [LP-05] Output-token USD price for converting MEV surplus to a $ figure in the success toast.
  // [SPRINT-9S S2] Now also carries execOut so a stablecoin-IN swap gets a real deviation check.
  const tokenOutPriceCheck = useChainlinkPrice(tokenOut?.address, execOut)
  // [SPRINT-9S S2] Direction-agnostic oracle verdict over BOTH tokens' feeds — symmetric, and
  // warns naming whichever side lacks a feed. Drives the price gate + the QuoteBreakdown notice.
  const pairCheck = evaluatePairOracle(priceCheck, tokenOutPriceCheck, tokenIn?.symbol ?? '', tokenOut?.symbol ?? '')
  // [feat/swap-price-tiers D1] The SERVER's price tier for the pair (GET /api/swap-price-tier — the ADR-024
  // quorum per leg). null = unknown → show nothing and let /api/swap decide; never a stricter client rule.
  const { data: priceTier } = useSwapPriceTier(activeChainId, tokenIn?.address, tokenOut?.address)
  // [SPRINT-9W-oracle] cbETH depeg circuit-breaker verdict (market-vs-ER divergence). mode 'ok'
  // when neither token has an exchange-rate pair (the check does not apply — the common case).
  // [FIX-ORACLE-FAIL-CLOSED] A stale/failed feed is NO LONGER 'ok': it is 'unverified' and blocks.
  const depegCheck = useDepegCheck(tokenIn?.address, tokenOut?.address)
  const { addRecord } = useSwapHistory()
  const { addApproval } = useActiveApprovals()
  const { splitResult, analyzing: splitAnalyzing, useSplit, toggleSplit, fallBackToSingle } =
    useSplitRoute(meta, tokenIn, tokenOut, amountIn, isChainOkForQuote, activeChainId, splitPoll, failedSources)

  const {
    status: splitSwapStatus,
    legs: splitLegs,
    completedLegs: splitCompleted,
    totalLegs: splitTotal,
    errorMessage: splitSwapError,
    plannedLegs: splitPlannedLegs,
    unpricedAckRequired: splitUnpricedAckRequired, // [fix/unpriced-ack-paths L-3]
    execute: executeSplitSwap,
    confirmPlan: confirmSplitPlan,
    reset: resetSplitSwap,
  } = useSplitSwap(tokenIn, tokenOut, amountIn, slippage)

  // Unified status: use split swap status when split is active, else single swap
  const isSplitActive = useSplit && splitResult?.bestSplit.isSplit
  // Map SplitSwapStatus → SwapStatus for unified UI handling
  const splitStatusMap: Record<string, SwapStatus> = {
    idle: 'idle', executing: 'swapping', success: 'success',
    error: 'error', partial: 'error',
    // [SPRINT-9R R1] Phase A (building the plan) reads as 'swapping' (busy);
    // 'awaiting-review' maps to 'confirming' so the button reflects the open review modal.
    planning: 'swapping', 'awaiting-review': 'confirming',
  }
  const effectiveSwapStatus: SwapStatus = isSplitActive
    ? (splitStatusMap[splitSwapStatus] ?? 'idle')
    : swapStatus
  const effectiveError = isSplitActive ? splitSwapError : swapError

  const { estimate: gasEstimateFn } = useEthGasCost()
  const { toast, dismiss } = useToast()
  const swapToastId = useRef<string | null>(null)
  // [hotfix] Track the last quote-error string we toasted. The
  // useQuote → setError(null) → setError(msg) churn on every poll cycle
  // would otherwise drive a new identical toast every 15 seconds; this
  // ref short-circuits the duplicate before it reaches the toast layer
  // (the dedupKey on the toast itself is the second line of defence).
  const lastQuoteErrorRef = useRef<string | null>(null)

  // ── Particle turbo mode during active swap ──
  useEffect(() => {
    const isSwapping = effectiveSwapStatus === 'swapping' || effectiveSwapStatus === 'cow_signing' || effectiveSwapStatus === 'cow_pending'
    setParticleTurbo(isSwapping)
    return () => setParticleTurbo(false)
  }, [effectiveSwapStatus])

  // [goal 203 R1] CoW orders this wallet signed that may still fill, for as long as they may: across a new amount, a reload, a tab change.
  const openOrders = useOpenCowOrders({
    account: address, chainId: activeChainId, status: swapStatus, shownUid: cowOrderUid,
    onEnded: (order, end, others) => toast({ ...cowEndToast(order, end, others), txHash: end.txHash, chainId: order.chainId, duration: 10000 }),
  })

  // ── Toast: swap initiated (loading) ──
  useEffect(() => {
    // [goal 203 R1] The person moved on to another trade: the order's notice on the card takes over from the toast.
    if (swapStatus === 'idle' && swapToastId.current) {
      dismiss(swapToastId.current)
      swapToastId.current = null
    }
    if (swapStatus === 'swapping' || swapStatus === 'cow_signing' || swapStatus === 'cow_pending') {
      const msg = swapStatus === 'cow_signing' ? 'Signing CoW order...'
        : swapStatus === 'cow_pending' ? 'CoW order submitted: waiting for settlement...'
        : 'Transaction pending...'
      swapToastId.current = toast({ type: 'loading', title: msg, description: `${tokenIn?.symbol} → ${tokenOut?.symbol}` })
    }
  }, [swapStatus])

  // ── Track swap success: history + approvals ──
  useEffect(() => {
    const signedCow = cowOrderUid && pendingCowOrder ? { source: 'cowswap' as const, toAmount: pendingCowOrder.toAmount } : null
    if (swapStatus === 'success' && txHash && tokenIn && tokenOut && meta?.best) {
      stopWaitingSound()
      playSwapConfirmMP3()
      // Dismiss loading toast → fire fresh success with Etherscan link
      if (swapToastId.current) {
        dismiss(swapToastId.current)
      }

      // [LP-05] MEV-savings — both pre-swap estimate (CoW vs non-CoW median)
      // and post-swap realised surplus (CoW solver delivered > quoted).
      // The toast appends a "you saved ~$X" line only when there is positive
      // realised surplus AND the source was CoW; we don't display the
      // estimate alone post-swap to avoid implying we measured what we
      // didn't. Both values are still logged to analytics regardless.
      // [goal 199 R4] After a switch, what was signed is the new route at its own amount.
      // [goal 203 R4] An order at CoW is what was signed, whatever route an edited slippage has selected since.
      const signed = signedCow ? signedCow : routeSwitch ? { source: routeSwitch.to, toAmount: routeSwitch.toAmount } : meta.best
      const mevEstimate = estimateMevSavings(meta)
      const isCowSuccess = signed.source === 'cowswap'
      const realisedSurplusWei = isCowSuccess && mevSurplusActualWei && mevSurplusActualWei > 0n
        ? mevSurplusActualWei
        : null

      let savingsLine = ''
      if (realisedSurplusWei) {
        const surplusTok = Number(formatUnits(realisedSurplusWei, tokenOut.decimals))
        const tokenPriceUsd = tokenOutPriceCheck.chainlinkPrice
        if (tokenPriceUsd != null && surplusTok * tokenPriceUsd >= 0.01) {
          savingsLine = ` · You saved ~${fmtUsd(surplusTok * tokenPriceUsd)} vs public-mempool execution`
        } else if (surplusTok > 0) {
          savingsLine = ` · You saved ~${fmtToken(surplusTok)} ${tokenOut.symbol} vs public-mempool execution`
        }
      }

      // [11-L-01] safeBigInt: malformed toAmount → fall back to "—" in toast / "0" in history.
      const successOutBig = safeBigInt(signed.toAmount)
      const successOutNum = successOutBig !== null
        ? Number(formatUnits(successOutBig, tokenOut.decimals))
        : null
      const successOutDisplay = successOutNum !== null ? fmtToken(successOutNum) : 'n/a'
      toast({ type: 'success', title: 'Swap confirmed!', description: `${amountIn} ${tokenIn.symbol} → ${successOutDisplay} ${tokenOut.symbol}${savingsLine}`, txHash, chainId: txChainId, duration: 10000 })
      swapToastId.current = null

      // numeric-format-allow: stored in swap history (addRecord), not display
      const outAmount = successOutNum !== null ? successOutNum.toFixed(4) : '0'
      addRecord({
        id: txHash,
        date: new Date().toLocaleDateString('en-GB'),
        tokenIn: tokenIn.symbol, tokenOut: tokenOut.symbol, amountIn,
        amountOut: outAmount,
        txHash, status: 'confirmed',
        chainId: activeChainId, // [SPRINT-9S S3] chain-aware explorer link in history
      })

      // [LP-05] Patch the swap row with MEV-savings telemetry. Fire-and-forget;
      // the swap-status update from useSwap already fired with the basic
      // confirmed status, so this is additive — only sets the two new
      // numeric columns when we have data for them.
      if (address && (mevEstimate || realisedSurplusWei)) {
        updateSwapStatus({
          txHash,
          status: 'confirmed',
          wallet: address,
          chainId: txChainId, // [ADR-029 133b I.1] the chain the tx was SENT on
          mevSavingsEstimate: mevEstimate ? mevEstimate.amountWei.toString() : undefined,
          mevSavingsActual: realisedSurplusWei ? realisedSurplusWei.toString() : undefined,
        })
      }

      // Analytics: server-side /api/log-swap handles tracking (Q2 — removed client-side analytics-tracker)

      // Security tracking is handled server-side by /api/log-swap

      // Track approval for revoke — only if it leaves a residual allowance
      const source = signed.source
      const isCow = source === 'cowswap'

      if (isCow && tokenIn && !isNativeETH(tokenIn)) {
        // [FULL-L-04] CoW approvals are exact: useApproval forces an exact
        // approve to the VaultRelayer and the solver pulls exactly the sell
        // amount, leaving no residual allowance. Record it accurately and do
        // NOT show the old (misleading) "infinite allowance" revoke warning.
        addApproval({
          tokenAddress: tokenIn.address,
          tokenSymbol: tokenIn.symbol,
          spenderAddress: COW_VAULT_RELAYER,
          spenderLabel: 'CoW VaultRelayer',
          source: 'cowswap',
          method: 'exact',
          timestamp: Date.now(),
          needsRevoke: false,
          // [fix/revoke-chain] the wallet's chain for this swap (wagmi `useAccount().chain`, no fallback) — the chain the
          // approve was sent on; undefined = unknown, never a guessed default. Revoke is bound to it.
          chainId: chain?.id,
        })
      }
    }
  }, [swapStatus, txHash])

  // Play error sound + toast on swap failure
  useEffect(() => {
    if (swapStatus === 'error') {
      stopWaitingSound()
      playCancelOrderMP3()
      if (swapToastId.current) { dismiss(swapToastId.current) }
      if (!noOtherRoute) toast({ type: 'error', title: 'Swap failed', description: swapError || 'Transaction was rejected or failed.' })
      swapToastId.current = null
    }
  }, [swapStatus])

  // Split swap toasts
  useEffect(() => {
    if (splitSwapStatus === 'success') {
      stopWaitingSound()
      playSwapConfirmMP3()
      toast({ type: 'success', title: 'Split swap complete!', description: `All ${splitTotal} legs executed successfully.`, duration: 10000 })
    } else if (splitSwapStatus === 'partial') {
      stopWaitingSound()
      playCancelOrderMP3()
      toast({ type: 'warning', title: 'Split swap partially complete', description: splitSwapError || `${splitCompleted}/${splitTotal} legs succeeded.`, duration: 10000 })
    } else if (splitSwapStatus === 'error') {
      stopWaitingSound()
      playCancelOrderMP3()
      toast({ type: 'error', title: 'Split swap failed', description: splitSwapError || 'Transaction was rejected or failed.' })
    }
  }, [splitSwapStatus])

  // ── Toast: approval error ──
  useEffect(() => {
    if (approvalError) {
      toast({ type: 'error', title: 'Approval failed', description: approvalError })
    }
  }, [approvalError])

  // ── Toast: quote error (warning, less intrusive) ──
  //
  // [hotfix] Two layers of dedup so a 429 storm can't flood the tray:
  //   1. lastQuoteErrorRef short-circuits identical strings before we
  //      even hit the toast layer (the common case during rate-limit
  //      backoff is the same "Rate limit exceeded…" message every poll).
  //   2. dedupKey: 'quote-error' on the toast call asks the provider to
  //      replace any prior toast carrying the same key, so a *changed*
  //      error message still updates in place instead of stacking.
  // When the error clears, we reset the ref so the next genuine error
  // re-surfaces normally.
  useEffect(() => {
    if (!quoteError) {
      lastQuoteErrorRef.current = null
      return
    }
    if (quoteError === lastQuoteErrorRef.current) return
    lastQuoteErrorRef.current = quoteError
    toast({
      type: 'warning',
      title: 'Quote unavailable',
      description: quoteError,
      duration: 6000,
      dedupKey: 'quote-error',
    })
  }, [quoteError, toast])

  const hasAmount = !!amountIn && Number(amountIn) > 0
  // [BUGFIX] Wrap parseUnits in try/catch — malformed input (e.g. "1.2.3") would crash
  const hasSufficientBalance = !hasAmount || !balanceIn || !tokenIn || (() => {
    try { return parseUnits(amountIn, tokenIn.decimals) <= balanceIn.value } catch { return false }
  })()
  // [goal 203 R1] What an open CoW order covers is not sold a second time; what it does not cover stays free to swap.
  const openCow = cowHold({
    orders: openOrders,
    sellToken: tokenIn?.address,
    amount: (() => { try { return hasAmount && tokenIn ? parseUnits(amountIn, tokenIn.decimals) : null } catch { return null } })(),
    balance: balanceIn?.value ?? null,
    status: swapStatus,
    split: !!isSplitActive,
  })
  useEffect(() => { cowHeldRef.current = openCow.blocked })
  // [11-L-01] safeBigInt: malformed toAmount → display "—" instead of crashing.
  const outputDisplay = meta?.best && tokenOut && quoteDecimalsOut !== null
    ? (() => {
        const v = safeBigInt(meta.best.toAmount)
        return v !== null ? fmtToken(v, quoteDecimalsOut) : 'n/a'
      })()
    : '0.0'

  // Format balance with separators
  const balanceDisplay = balanceIn
    ? fmtToken(balanceIn.value, balanceIn.decimals)
    : null

  function handleAmountChange(raw: string) {
    // Strip existing separators, allow only digits and one decimal
    const clean = raw.replace(/\s/g, '')
    if (clean === '' || /^\d*\.?\d*$/.test(clean)) {
      setDisplayAmountIn(formatWithSeparator(clean))
      setPriceCheckStale(true)
      setAcceptedDeviation(null)
      setAcceptedDepeg(null) // [SPRINT-9W-oracle]
      if (swapStatus !== 'idle') resetSwap()
      if (splitSwapStatus !== 'idle') resetSplitSwap()
    }
  }

  function handleInvert() {
    setTokenIn(tokenOut)
    setTokenOut(tokenIn)
    setDisplayAmountIn('')
    setPriceCheckStale(true)
    setAcceptedDeviation(null)
    setAcceptedDepeg(null) // [SPRINT-9W-oracle]
    resetSwap()
    resetSplitSwap()
  }

  function handleSetAmount(value: string) {
    setDisplayAmountIn(formatWithSeparator(value))
    setPriceCheckStale(true)
    setAcceptedDeviation(null)
    setAcceptedDepeg(null) // [SPRINT-9W-oracle]
    // [BUG-SWAP-APPROVE-STALE-SUCCESS] Same reset as handleAmountChange (typed
    // input) — without it a stale swapStatus/splitSwapStatus 'success' from a
    // PRIOR (smaller) amount survives into the new approve→swap cycle, and
    // once the new amount's approval confirms the button flips straight to
    // "Swap complete" without a swap tx ever being sent.
    if (swapStatus !== 'idle') resetSwap()
    if (splitSwapStatus !== 'idle') resetSplitSwap()
  }

  // Clear the stale flag whenever a fresh quote (`meta`) resolves — at that
  // point `priceCheck` reflects the current sell amount and any deviation
  // banner is safe to display.
  useEffect(() => {
    if (meta?.best?.toAmount) setPriceCheckStale(false)
  }, [meta?.best?.toAmount])

  // ── Security: Chainlink price gate [SPRINT-9J J1] ──
  // Separate a genuine ORACLE-INTEGRITY failure (stale / invalid round → hard
  // block, cannot be overridden) from a healthy-oracle DEVIATION, which is the
  // trade's OWN price impact (slippage the user already accepts → informed
  // consent). The deviation no longer indefinitely pauses legit illiquid swaps.
  // Genuine cross-source manipulation is still hard-blocked by the SERVER-side
  // DefiLlama guard (priceGuardBlocked, cannot be overridden) and the on-chain
  // minimumOutput caps realised loss. oracleUnavailable → tiered USD gate below.
  const priceGate = evaluatePriceGate(pairCheck)
  // [review F2] mode 'block' = oracle-integrity failure OR an extreme deviation
  // (beyond plausible price impact). Both are HARD blocks (no click-through).
  const oracleIntegrityBlocked = priceGate.mode === 'block'
  const isExtremeBlock = oracleIntegrityBlocked && priceGate.reason === 'extreme-deviation'
  const priceImpactConsentNeeded = priceGate.mode === 'consent'
  // [review F1] Consent stays valid only while the live deviation hasn't worsened
  // past the accepted level (+tolerance). A quote refresh that escalates the impact
  // re-arms the checkbox so the user re-accepts the worse price.
  const priceImpactAccepted =
    acceptedDeviation != null && pairCheck.deviation <= acceptedDeviation + PRICE_IMPACT_CONSENT_TOLERANCE
  const priceImpactBlocking = priceImpactConsentNeeded && !priceImpactAccepted
  // Security-class block (Chainlink gate), as opposed to the oracle-unavailable gate.
  const priceGateBlocked = oracleIntegrityBlocked || priceImpactBlocking

  // [SPRINT-9W-oracle] cbETH depeg circuit-breaker — a SECOND, independent verdict. Mirrors the 9J
  // consent state machine: WARN..BLOCK band → informed consent (auto-revokes if divergence worsens
  // past accepted+tolerance); ≥BLOCK → hard block (no click-through). 'ok' adds no friction. The
  // swap-price reference is unchanged.
  //
  // [FIX-ORACLE-FAIL-CLOSED] 'unverified' — we tried to check the peg and could not (read error,
  // revert, stale feed, unresolved chain) — is now a HARD block too. It used to arrive here as 'ok'
  // and add no friction, which meant a feed outage silently disabled this safety gate. It is kept
  // separate from depegHardBlocked because the two must never share copy: telling a user their asset
  // is depegged when the truth is "we couldn't check" is its own kind of lie.
  const depegConsentNeeded = depegCheck.mode === 'consent'
  const depegAccepted = acceptedDepeg != null && depegCheck.divergence <= acceptedDepeg + DEPEG_CONSENT_TOLERANCE
  const depegConsentBlocking = depegConsentNeeded && !depegAccepted
  const depegHardBlocked = depegCheck.mode === 'block'
  const depegUnverified = depegCheck.mode === 'unverified'
  const depegBlocking = depegHardBlocked || depegConsentBlocking || depegUnverified

  // ── Security: block large swaps on tokens without Chainlink oracle ──
  // [CHORE-ORACLE-VALUE-FAILCLOSED / TM-P2] Trade value = max(inputUsd, outputUsd) via
  // the pure helper (chain-keyed stable ≈$1, Chainlink, the server tier's reference
  // price, conservative ETH≈$2k — per side). The old input-only estimate let an
  // unpriceable INPUT hide a measurable trade ($0 → the >$10k gate never fired).
  // [feat/swap-price-tiers D2] A `priced` or `single-source` leg's quorum price feeds
  // the estimate, so the $1k / $10k thresholds apply from the priced value even with no
  // Chainlink feed ("Value-based limits use that price"). Server /api/swap is the
  // binding gate; this mirror is UX.
  const estimatedSwap = useMemo(() => {
    if (!tokenIn || !amountIn || Number(amountIn) <= 0) return { usd: 0, priced: false }
    const outBig = meta?.best ? safeBigInt(meta.best.toAmount) : null
    const amountOut = outBig !== null && tokenOut && quoteDecimalsOut !== null ? Number(formatUnits(outBig, quoteDecimalsOut)) : null
    return estimateSwapUsd({
      tokenIn,
      tokenOut,
      amountIn: Number(amountIn),
      amountOut,
      chainlinkPriceIn: priceCheck.chainlinkPrice,
      chainlinkPriceOut: tokenOutPriceCheck.chainlinkPrice,
      referencePriceIn: legReferenceUsd(priceTier?.legs.in),
      referencePriceOut: legReferenceUsd(priceTier?.legs.out),
      chainId: activeChainId,
    })
  }, [tokenIn, tokenOut, amountIn, meta, quoteDecimalsOut, priceCheck.chainlinkPrice, tokenOutPriceCheck.chainlinkPrice, priceTier, activeChainId])
  const estimatedSwapUsd = estimatedSwap.usd

  const oracleUnavailable = pairCheck.oracleUnavailable
  // [feat/swap-price-tiers D1/D3] The CHORE-ORACLE-VALUE-FAILCLOSED client block on "neither side
  // priceable" (`valueUnverifiable`) is gone: it mirrored a Chainlink/stable/WETH-only rule that was
  // STRICTER than the server's (DefiLlama or Chainlink) and refused e.g. AERO→ETHFI on Base at any size
  // although both legs price off-chain. An unpriced pair is now informed CONSENT (the dialog below,
  // and /api/swap's 409 `unpriced_ack_required`), never a client block; a priced leg's reference
  // price keeps the $1k / $10k thresholds live (D2).
  const oracleWarnThreshold = oracleUnavailable && estimatedSwapUsd > UNVERIFIED_SWAP_WARN_USD
  const oracleBlocked = oracleUnavailable && estimatedSwapUsd > UNVERIFIED_SWAP_BLOCK_USD
  const anyBlocked = priceGateBlocked || oracleBlocked || depegBlocking

  // [goal 199 R4 / R6] The walk ended on another route: straight to the wallet, or one question first (the same rule as v2).
  const priceRefuses = (toAmount: string) => {
    if (!tokenIn || !tokenOut) return true
    const check = newRoutePairCheck({ inCheck: priceCheck, outCheck: tokenOutPriceCheck, tokenIn, tokenOut, amountIn, toAmount, chainId: activeChainId })
    const gate = evaluatePriceGate(check)
    const accepted = acceptedDeviation != null && check.deviation <= acceptedDeviation + PRICE_IMPACT_CONSENT_TOLERANCE
    // Every hard block of `anyBlocked`, with the price gate judged at the new amount: a verdict can change while the route is built.
    return gate.mode === 'block' || (gate.mode === 'consent' && !accepted) || depegBlocking || oracleBlocked
  }
  const newRoute = useRouteSwitch(singleSwap, priceRefuses)
  /** Cancel on a review or a question: the best route is selected again (R3-3). */
  const { clear: clearCow, choose: chooseCowRoute } = cow
  const cancelReview = useCallback(() => { clearCow(); resetSwap() }, [clearCow, resetSwap])
  const cancelNewRoute = useCallback(() => { stopWaitingSound(); cancelReview() }, [cancelReview])
  // [203b R4] The hold is asked again at every press that leads to a wallet request or a CoW signature: the first press asked, and
  // the balance can arrive or drop while a question or a review is open. Held: the dialog closes, and the notice above the button
  // (the same one) says which order holds the tokens and until when.
  const continueNewRoute = () => { if (openCow.blocked) cancelNewRoute(); else newRoute.accept() }
  const signCowOrder = () => { if (openCow.blocked) cancelReview(); else void confirmCowOrder() }
  const confirmPreview = () => { if (openCow.blocked) cancelReview(); else confirmSwap() }
  const confirmSplit = () => { if (openCow.blocked) resetSplitSwap(); else void confirmSplitPlan() }
  // [goal 199 R2-5] No route is left to walk to, but CoW still has a quote the price check lets through: the last screen offers it.
  const noRouteOpen = swapStatus === 'error' && noOtherRoute && !isSplitActive
  const cowLeft = noRouteOpen && tokenIn ? cowRouteLeft({ meta, failed: failedSources, tokenIn, chainId: activeChainId, accepted: acceptedAmount }) : null
  const cowRoute = cowLeft && !priceRefuses(cowLeft.toAmount) ? cowLeft : null

  const unpricedPair = priceTier?.tier === 'unpriced'
  // [feat/swap-price-tiers D1] The server asked for consent (409) → the dialog is open even when the
  // client believed the pair was priced; the server's tier wins.
  // [fix/unpriced-ack-paths L-3] …and the split hook's 409 opens the same dialog.
  const unpricedConsentOpen = unpricedConsentRequested || unpricedAckRequired || splitUnpricedAckRequired

  // [fix/quote-rate-limit-normal-use, owner 2026-11-27] The split Swap may execute, asked at the moment of execution.
  // Sub-quotes older than one poll (the split bucket was spent, or polls are failing) are not executed: the same press
  // goes down the single best route, which has its own review, and the toast says so.
  const splitToExecute = useCallback(() => {
    if (!isSplitActive || !splitResult?.bestSplit) return null
    // [goal 199 R2] A leg's source has just failed for this pair: the single best route, never that split again.
    if (splitResult.bestSplit.legs.some((l) => failedSources.has(l.source))) {
      fallBackToSingle()
      return null
    }
    if (!isSplitQuoteStale(splitResult)) return splitResult.bestSplit
    fallBackToSingle()
    toast({ type: 'warning', title: 'Split quotes out of date', description: 'Using the single best route for this swap.', duration: 8000, dedupKey: 'split-stale' })
    return null
  }, [isSplitActive, splitResult, fallBackToSingle, toast, failedSources])

  const handleApproveAndSwap = useCallback(async () => {
    if (!chainActive || openCow.blocked) return // [P223] swaps disabled on coming-soon chains
    if (anyBlocked) {
      // [Wallet Activity] Track security block
      if (address) {
        trackWalletActivity(address, {
          category: 'ui',
          action: priceGateBlocked ? 'swap_blocked_security' : 'swap_blocked_oracle',
          token_in: tokenIn?.symbol, token_out: tokenOut?.symbol,
          metadata: {
            reason: priceGateBlocked ? `price_gate_${priceGate.reason}` : 'oracle_unavailable_large_swap',
            deviation: pairCheck.deviation,
            estimatedUsd: estimatedSwapUsd,
          },
        })
      }
      return // hard block — never execute above deviation threshold or unverified large swap
    }
    startWaitingSound()
    if (!approvalReady) { await approve(); return }

    // [feat/swap-price-tiers D3] No reference price on either leg → informed consent before executing.
    if (unpricedPair) { stopWaitingSound(); setUnpricedConsentRequested(true); return }

    const split = splitToExecute()
    if (split) {
      executeSplitSwap(split)
    } else if (meta?.best.source) {
      // [SPRINT-9O Part B] Pass ranked fallbacks so a best route that reverts
      // pre-swap simulation auto-switches to the next working source.
      executeSwap(meta.best.source, orderExecutableFallbacks(meta, meta.best.source, activeChainId), undefined, { source: meta.best.source, receive: outputDisplay })
    }
  }, [approvalReady, approve, meta, executeSwap, anyBlocked, openCow.blocked, splitToExecute, executeSplitSwap, chainActive, activeChainId, unpricedPair, outputDisplay])

  const handleSwap = useCallback(() => {
    if (!chainActive || openCow.blocked) return // [P223] swaps disabled on coming-soon chains
    if (anyBlocked) {
      if (address) {
        trackWalletActivity(address, {
          category: 'ui',
          action: priceGateBlocked ? 'swap_blocked_security' : 'swap_blocked_oracle',
          token_in: tokenIn?.symbol, token_out: tokenOut?.symbol,
          metadata: {
            reason: priceGateBlocked ? `price_gate_${priceGate.reason}` : 'oracle_unavailable_large_swap',
            deviation: pairCheck.deviation,
            estimatedUsd: estimatedSwapUsd,
          },
        })
      }
      return // hard block
    }
    // [feat/swap-price-tiers D3] No reference price on either leg → informed consent before executing.
    if (unpricedPair) { setUnpricedConsentRequested(true); return }
    startWaitingSound()
    const split = splitToExecute()
    if (split) {
      executeSplitSwap(split)
    } else if (meta?.best.source) {
      // [SPRINT-9O Part B] Pass ranked fallbacks so a best route that reverts
      // pre-swap simulation auto-switches to the next working source.
      executeSwap(meta.best.source, orderExecutableFallbacks(meta, meta.best.source, activeChainId), undefined, { source: meta.best.source, receive: outputDisplay })
    }
  }, [meta, executeSwap, anyBlocked, openCow.blocked, splitToExecute, executeSplitSwap, chainActive, activeChainId, unpricedPair, outputDisplay])

  const cowPressed = useRef(false) // [R3-5] one press per last screen: a second click in the same instant would build the order twice
  useEffect(() => { if (noRouteOpen) cowPressed.current = false }, [noRouteOpen])
  /**
   * [goal 199 R2-5] "Use CoW Swap": CoW becomes the selected route and its ordinary review opens, exactly as its Swap press does. When
   * CoW still needs an approval, or was not the selected route yet, the card shows it with its own button: nothing is asked of the wallet here.
   */
  const chooseCow = useCallback(() => {
    if (cowPressed.current) return
    cowPressed.current = true
    cancelNewRoute()
    chooseCowRoute()
    if (meta?.best.source === 'cowswap' && approvalReady) handleSwap()
  }, [cancelNewRoute, chooseCowRoute, meta, approvalReady, handleSwap])

  // [feat/swap-price-tiers D3] Consent given → the same execution path, with the ack.
  // [fix/unpriced-ack-paths] The ack is decided HERE, once, and rides every /api/swap call — the
  // standard path and the CoW path (useSwap, M-1) and every split leg (useSplitSwap, L-3).
  const confirmUnpricedSwap = useCallback(() => {
    setUnpricedConsentRequested(false)
    startWaitingSound()
    const split = splitToExecute()
    if (split) {
      executeSplitSwap(split, { unpricedAck: true })
    } else if (meta?.best.source) {
      executeSwap(meta.best.source, orderExecutableFallbacks(meta, meta.best.source, activeChainId), { unpricedAck: true }, { source: meta.best.source, receive: outputDisplay })
    }
  }, [meta, executeSwap, splitToExecute, executeSplitSwap, activeChainId, outputDisplay])
  const cancelUnpricedSwap = useCallback(() => {
    setUnpricedConsentRequested(false)
    clearCow()
    stopWaitingSound()
    if (unpricedAckRequired) resetSwap() // clears the hook's ack-required state → closes the dialog
    if (splitUnpricedAckRequired) resetSplitSwap() // [fix/unpriced-ack-paths L-3] same for a split 409
  }, [clearCow, unpricedAckRequired, resetSwap, splitUnpricedAckRequired, resetSplitSwap])

  // [feat/swap-price-tiers D3] The dialog's placeholders are REAL values from the live quote: {N} =
  // aggregator quotes that answered, {d} = their spread (max − min) / min, {minOut} = the on-chain
  // minimum output derived exactly as useSwap derives the FeeCollector floor (deriveMinimumOutput).
  const unpricedDialogValues = useMemo(() => {
    const amounts = (meta?.all ?? []).map(q => safeBigInt(q.toAmount)).filter((v): v is bigint => v !== null && v > 0n)
    let quoteSpreadPct = 0
    if (amounts.length >= 2) {
      const lo = amounts.reduce((a, b) => (b < a ? b : a))
      const hi = amounts.reduce((a, b) => (b > a ? b : a))
      quoteSpreadPct = Number(((hi - lo) * 1_000_000n) / lo) / 10_000
    }
    let minOut = 'n/a'
    if (meta?.best && quoteDecimalsOut !== null) {
      try { minOut = fmtToken(deriveMinimumOutput(meta.best.toAmount, slippage), quoteDecimalsOut) } catch { /* unusable quote → no number */ }
    }
    return { quoteSourceCount: amounts.length, quoteSpreadPct, minOut }
  }, [meta, quoteDecimalsOut, slippage])

  return (
    <>
      <div className="mx-auto w-full max-w-[calc(100vw-2rem)] rounded-2xl border border-cream-08 bg-surface-secondary/85 px-3 py-4 shadow-xl shadow-black/20 backdrop-blur-lg sm:max-w-[460px] sm:p-5">
        {/* [CHORE-POLISH P6] Active-chain indicator — bundled SVG logo (Ethereum/Base/Arbitrum),
            never an external fetch. Mirrors the chain selector; decorative icon, the
            adjacent name carries the label. Icon + name both key off activeChainId via the
            single chain registry (chainName, see getChainConfig above) — no divergent lookup. */}
        <div className="mb-3 flex items-center gap-1.5">
          <ChainIcon chainId={activeChainId} className="h-4 w-4 shrink-0" />
          <span className="text-[11px] font-semibold uppercase tracking-[1px] text-cream-35">
            {chainName}
          </span>
        </div>
        {/* Sell */}
        <div className="mb-1">
          <label className="mb-1 block text-[11px] font-semibold uppercase tracking-[1.5px] text-cream-35">Sell</label>
          <div className="flex items-center gap-2 rounded-xl border border-cream-08 bg-surface-tertiary p-3 transition-colors focus-within:border-cream-35">
            <input
              type="text" inputMode="decimal" placeholder="0.0" value={displayAmountIn}
              onChange={(e) => handleAmountChange(e.target.value)}
              className="min-w-0 flex-1 bg-transparent text-lg font-semibold text-cream outline-none placeholder:text-cream-35 sm:text-2xl"
            />
            <TokenSelector selected={tokenIn} onSelect={(t) => { setTokenIn(t); setAcceptedDeviation(null); setAcceptedDepeg(null); resetSwap(); resetSplitSwap() }} disabledAddress={tokenOut?.address} />
          </div>
          {tokenIn && (
            <div className="mt-1 flex items-center justify-between px-1 text-xs text-cream-35">
              {balanceIn ? (
                <span>Balance: {balanceDisplay} {tokenIn.symbol}</span>
              ) : (
                <TokenAddressBadge address={tokenIn.address} size="sm" showExplorerLink={false} />
              )}
              {balanceIn && (
                <div className="-my-2 flex gap-2 sm:my-0">
                  <button onClick={() => handleSetAmount(formatUnits(balanceIn.value / 2n, balanceIn.decimals))} className="inline-flex min-h-[44px] items-center px-1 text-[11px] font-semibold uppercase text-cream-65 transition hover:text-cream sm:min-h-0 sm:px-0">50%</button>
                  <button onClick={() => handleSetAmount(formatUnits(balanceIn.value, balanceIn.decimals))} className="inline-flex min-h-[44px] items-center px-1 text-[11px] font-semibold uppercase text-cream-65 transition hover:text-cream sm:min-h-0 sm:px-0">MAX</button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Invert */}
        <div className="relative z-10 -my-2 flex justify-center">
          <button onClick={handleInvert} className="flex h-11 w-11 items-center justify-center rounded-xl border border-cream-15 bg-surface-secondary text-cream-65 transition-all hover:border-cream-50 hover:text-cream hover:rotate-180">&#8645;</button>
        </div>

        {/* Receive */}
        <div className="mb-4 mt-1">
          <div className="mb-1 flex items-center justify-between">
            <label className="block text-[11px] font-semibold uppercase tracking-[1.5px] text-cream-35">Receive</label>
          </div>
          <div className="flex items-center gap-2 rounded-xl border border-cream-08 bg-surface-tertiary p-3">
            <span className="min-w-0 flex-1 text-2xl font-semibold text-cream-65">
              {meta?.best
                ? <DigitRoller value={outputDisplay} prefix="~" />
                : quoteLoading
                  ? <span className="inline-block animate-pulse text-cream-35">...</span>
                  : null}
            </span>
            <TokenSelector selected={tokenOut} onSelect={(t) => { setTokenOut(t); setAcceptedDeviation(null); setAcceptedDepeg(null); resetSwap(); resetSplitSwap() }} disabledAddress={tokenIn?.address} />
          </div>
          {shouldShowSourceToggle(meta?.all.length ?? null, excludedSources.size) && (
            <div className="mt-1 flex items-center justify-between px-1">
              <SourceToggle excludedSources={excludedSources} onToggle={handleSourceToggle} />
              {meta && <span className="text-[10px] text-cream-35">{meta.all.length} sources queried</span>}
            </div>
          )}
        </div>

        {/* Quote Breakdown */}
        {meta && tokenIn && tokenOut && hasAmount && (
          <div id="quote-breakdown" className="mb-4">
            {smartMevApplied && (
              <p className="mb-2 text-[11px] text-cream-50">
                ✦ Smart-routed via CoW{' '}
                {meta.gasless && meta.gasless.gasSavingsUsd >= 0.5
                  ? `(gasless, ~${fmtUsd(meta.gasless.gasSavingsUsd)} saved)`
                  : '(gasless)'}
              </p>
            )}
            <QuoteBreakdown meta={meta} chainId={activeChainId} tokenIn={tokenIn} tokenOut={tokenOut} amountIn={amountIn} slippage={slippage} countdown={countdown} priceCheck={pairCheck} priceTier={priceTier} tokenInUsdPrice={priceCheck.chainlinkPrice} tokenOutUsdPrice={tokenOutPriceCheck.chainlinkPrice} approvalPlan={approvalPlan} onEditSlippage={() => setShowSlippage(true)} gasEstimate={gasEstimateFn} smartMevApplied={smartMevApplied} failedSources={failedSources} onRefresh={refreshQuote} refreshing={quoteLoading} />
          </div>
        )}
        {/* Quote loading skeleton */}
        {!meta && quoteLoading && hasAmount && (
          <div className="mb-4">
            <QuoteBreakdownSkeleton />
          </div>
        )}

        {/* Split Route Visualizer */}
        {splitResult && splitResult.bestSplit.isSplit && tokenOut && (
          <div className="mb-4">
            <SplitRouteVisualizer
              splitResult={splitResult}
              tokenOut={tokenOut}
              useSplit={useSplit}
              onToggle={toggleSplit}
              analyzing={splitAnalyzing}
            />
          </div>
        )}

        {/* Split Swap Progress */}
        {isSplitActive && splitSwapStatus !== 'idle' && (
          <div className="mb-4 rounded-xl border border-cream-08 bg-surface-tertiary p-3">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-semibold text-cream-65">Split Execution</span>
              <span className="font-mono text-cream-50">{splitCompleted}/{splitTotal} legs</span>
            </div>
            {/* Progress bar */}
            <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-cream-08">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{
                  width: `${splitTotal > 0 ? (splitCompleted / splitTotal) * 100 : 0}%`,
                  background: 'linear-gradient(90deg, #C8B89A, #4ADE80)',
                }}
              />
            </div>
            {/* Per-leg status */}
            <div className="space-y-1">
              {splitLegs.map((leg, i) => (
                <div key={i} className="flex items-center justify-between text-[11px]">
                  <span className="flex items-center gap-1.5">
                    <span className={`inline-block h-1.5 w-1.5 rounded-full ${
                      leg.status === 'success' ? 'bg-success' :
                      leg.status === 'error' ? 'bg-danger' :
                      leg.status === 'pending' ? 'bg-cream-20' :
                      'bg-cream-gold animate-pulse'
                    }`} />
                    <span className="text-cream-50">{AGGREGATOR_META[leg.source]?.label || leg.source}</span>
                    <span className="text-cream-20">{leg.percent}%</span>
                  </span>
                  <span className="text-cream-35">
                    {leg.status === 'pending' ? 'Waiting' :
                     leg.status === 'fetching' ? 'Getting route...' :
                     leg.status === 'simulating' ? 'Simulating...' :
                     leg.status === 'signing' ? 'Confirm in wallet' :
                     leg.status === 'confirming' ? 'Confirming...' :
                     leg.status === 'success' ? '✓ Done' :
                     leg.error || 'Failed'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Errors */}
        {quoteError && <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{quoteError}{quoteRetryIn != null && ` Retrying in ${quoteRetryIn}s.`}</div>}
        {/* DefiLlama Price Guard — server-side oracle blocked the swap */}
        {priceGuardBlocked && priceGuardDeviation === 0 && (
          <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{PRICE_NOT_CHECKED_TEXT}</div>
        )}
        {priceGuardBlocked && priceGuardDeviation !== 0 && (
          <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            <span className="font-semibold">&#128737; Swap blocked by server-side price protection.</span>{' '}
            The swap output is {priceGuardDeviation != null ? fmtPct(Math.abs(priceGuardDeviation) * 100, 1) : 'significantly'} below the fair market price
            verified by DefiLlama oracle. This may indicate extreme slippage, low liquidity, or a mispriced token.
            <span className="mt-1 block text-xs text-danger/80">
              Try a smaller amount, a different token pair, or wait for liquidity to stabilize. This protection cannot be overridden.
            </span>
          </div>
        )}
        {effectiveError && !isSplitActive && !priceGuardBlocked && <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{cowRoute ? `${NEW_ROUTE_TITLE}.` : effectiveError}</div>}
        {approvalError && <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{approvalError}</div>}
        {/* [SPRINT-9J J1] Oracle-INTEGRITY failure (stale / invalid / incomplete
            round): the oracle itself can't be trusted → HARD block, no override.
            Stale-gated so it doesn't flash on in-flight quote data. */}
        {/* [FIX-PRICE-ORACLE-FAIL-CLOSED] Also gated on a live trade (hasAmount && meta), matching
            the oracleUnavailable banner below. Since an unreadable feed now raises an integrity
            failure, this banner became reachable on an EMPTY form — and permanently so for a wallet
            on an unsupported chain, where the chain never resolves. The BLOCK itself is unaffected
            (anyBlocked still disables the button); only the red banner waits until there is an
            actual quote to block, which is the convention every sibling banner here already uses. */}
        {oracleIntegrityBlocked && !isExtremeBlock && !priceCheckStale && hasAmount && meta && (
          <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            <span className="font-semibold">&#9888; Swap blocked: oracle data unsafe.</span>{' '}
            {pairCheck.message ?? 'The Chainlink price feed is stale or invalid, so this swap price cannot be independently verified.'}
            <span className="mt-1 block text-xs text-danger/80">
              This guards against trading on a manipulated or outdated oracle and cannot be overridden. Try again once the feed updates.
            </span>
          </div>
        )}
        {/* [review F2] Extreme deviation vs a healthy oracle — beyond plausible
            price impact, so it is hard-blocked as possible manipulation / a broken
            quote (cannot be clicked through). */}
        {isExtremeBlock && !priceCheckStale && (
          <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            <span className="font-semibold">&#9888; Swap blocked:</span> price deviates {fmtPct(pairCheck.deviation * 100, 1)} from the Chainlink oracle: far beyond normal price impact.
            <span className="mt-1 block text-xs text-danger/80">
              This likely indicates price manipulation or a broken quote and cannot be overridden. Try a smaller amount or a different pair.
            </span>
          </div>
        )}
        {/* [SPRINT-9J J1] Healthy-oracle DEVIATION = the trade's own price impact on
            a low-liquidity route (expected, slippage-covered). Informed consent —
            the user already accepts slippage — instead of an indefinite pause.
            Genuine manipulation is still caught server-side (DefiLlama guard) and
            by the on-chain minimum output. */}
        {priceImpactConsentNeeded && !priceCheckStale && (
          <div className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
            <span className="font-semibold">&#9888; High price impact:</span> this route executes ~{fmtPct(pairCheck.deviation * 100, 1)} below the Chainlink reference price, expected slippage on a low-liquidity route, not an oracle problem.
            <label className="mt-2 flex min-h-[44px] items-center gap-2 text-xs text-warning/90 sm:min-h-0">
              <input
                type="checkbox"
                checked={priceImpactAccepted}
                onChange={(e) => setAcceptedDeviation(e.target.checked ? pairCheck.deviation : null)}
                className="h-5 w-5 accent-warning"
              />
              I understand the price impact and want to proceed.
            </label>
          </div>
        )}
        {/* [SPRINT-9W-oracle] cbETH depeg HARD block — market diverged ≥10% from the exchange
            rate: likely a depeg or a manipulated market feed. No click-through. */}
        {depegHardBlocked && !priceCheckStale && (
          <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            <span className="font-semibold">&#9888; Swap blocked: {depegCheck.symbol} depeg.</span>{' '}
            {depegCheck.message}
            <span className="mt-1 block text-xs text-danger/80">
              The market price has diverged sharply from the protocol exchange rate, likely a depeg or oracle manipulation. This cannot be overridden. Try again once the prices reconverge.
            </span>
          </div>
        )}
        {/* [FIX-ORACLE-FAIL-CLOSED] The depeg check applies to this pair but could NOT be run —
            feed read error/revert, stale round, or an unresolved chain. Blocks like a depeg, but
            says so honestly: we could not check, which is NOT the same claim as "it is depegged".
            Recoverable by its nature (the next successful read clears it), so it is worded as a
            retry rather than a verdict, and gated on a live quote so it never flashes on an empty
            form or a first render. */}
        {depegUnverified && hasAmount && meta && !priceCheckStale && (
          <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            <span className="font-semibold">&#9888; Swap paused: price not verified.</span>{' '}
            {depegCheck.message}
            <span className="mt-1 block text-xs text-danger/80">
              We could not get usable price-feed data to check this asset against its exchange rate, so we are not letting the swap through on a price we have not verified. This is not itself a depeg finding. We have not been able to make one either way. It clears once the feeds return good data.
            </span>
          </div>
        )}
        {/* [SPRINT-9W-oracle] cbETH depeg informed-consent — 2–10% off the exchange rate. The user
            must explicitly accept; consent auto-revokes if the divergence worsens (accepted+0.5%). */}
        {depegConsentNeeded && !priceCheckStale && (
          <div className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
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
        {/* Oracle unavailable — tiered warnings */}
        {oracleUnavailable && hasAmount && meta && !priceGateBlocked && (
          <>
            {oracleBlocked ? (
              <div className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
                {/* [feat/swap-price-tiers] The "value cannot be verified" branch is gone (consent dialog instead). */}
                <span className="font-semibold">&#9888; Swap blocked: no oracle verification.</span>{' '}
                This token has no Chainlink price feed. Swaps above ${fmtInt(UNVERIFIED_SWAP_BLOCK_USD)} are disabled when the price cannot be independently verified.
                <span className="mt-1 block text-xs text-danger/80">
                  This protects against catastrophic losses from mispriced tokens (wrapped tokens, rebasing tokens, exotic pairs). Reduce the amount or swap a token with oracle coverage.
                </span>
              </div>
            ) : oracleWarnThreshold ? (
              <div className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                <span className="font-semibold">&#9888; No oracle verification: high value swap.</span>{' '}
                This token has no Chainlink price feed. The quoted price cannot be independently verified.
                Swaps above ${fmtInt(UNVERIFIED_SWAP_BLOCK_USD)} will be blocked.
                <span className="mt-1 block text-xs text-warning/80">
                  Verify the price manually on CoinGecko or Etherscan before proceeding.
                </span>
              </div>
            ) : null /* [chore/copy-leftovers] Below the warn threshold the tier notice (QuoteBreakdown) is the ONLY price notice: the old blue unverified-price notice duplicated it. */}
          </>
        )}

        {/* Swap Button */}
        {/* [P223] Coming-soon banner — shown when the active chain has no
            deployed FeeCollector. Token selector + amount stay usable for
            browsing; quotes are skipped and the swap button is disabled. */}
        {!chainActive && (
          <div className="mb-3 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs text-blue-300">
            <span className="font-semibold">&#128640; Coming Soon on {chainName}.</span>{' '}
            Swaps aren&apos;t live on this network yet: switch to Ethereum to trade. You can still browse tokens here.
          </div>
        )}

        {/* [goal 203 R1] */}
        {openCow.text && (
          <div role="status" data-testid="open-cow-order" className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">{openCow.text}</div>
        )}

        {/* [P224 review] priceBlocked stays = anyBlocked (no `|| !chainActive`):
            on a coming-soon chain the button's own !isCorrectChain branch shows
            "Switch to Ethereum", and the banner + handler guard cover the rest —
            so mixing !chainActive into priceBlocked only created a blockReason
            mismatch with no observable effect. */}
        <SwapButton swapStatus={swapStatus} approvalStatus={approvalStatus} approvalReady={approvalReady} hasAmount={hasAmount} hasSufficientBalance={hasSufficientBalance} hasQuote={!!meta} quoteLoading={quoteLoading} priceBlocked={anyBlocked || openCow.blocked} blockReason={openCow.blocked ? 'cow-open' : depegHardBlocked ? 'depeg-block' : isExtremeBlock ? 'extreme' : oracleIntegrityBlocked ? 'oracle-stale' : depegUnverified ? 'depeg-unverified' : depegConsentBlocking ? 'depeg-consent' : priceImpactBlocking ? 'price-impact' : oracleBlocked ? 'oracle' : undefined} onApprove={handleApproveAndSwap} onSwap={handleSwap} />

        {/* [P95] Subtle gasless nudge — shown below the swap button when a
            non-CoW route is currently selected but the engine has flagged
            gasless as the better deal. Clicking scrolls to the QuoteBreakdown
            card so the user can act on the recommendation. */}
        {meta?.gasless?.recommended && meta.best.source !== 'cowswap' && (
          <button
            type="button"
            onClick={() => {
              document.getElementById('quote-breakdown')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }}
            className="mt-2 flex w-full items-center justify-center gap-1 rounded-lg border border-purple-500/20 bg-purple-500/5 px-3 py-1.5 text-[11px] text-purple-300 transition hover:border-purple-500/40 hover:bg-purple-500/10"
            aria-label="Gasless route available: review the recommendation"
          >
            <span aria-hidden="true">&#128161;</span>
            <span>
              Gasless option available
              {meta.gasless.gasSavingsUsd >= 0.5 && (
                <>: save ~{fmtUsd(meta.gasless.gasSavingsUsd)}</>
              )}
            </span>
          </button>
        )}

        {/* Pre-swap simulation status */}
        {simulationPassed === true && (swapStatus === 'swapping' || swapStatus === 'success') && (
          <div className="mt-2 flex items-center justify-center gap-1.5 text-[11px] text-emerald-400/80">
            <span>&#10003;</span> Pre-swap simulation passed: transaction verified safe
          </div>
        )}
        {simulationPassed === false && swapStatus === 'error' && (
          <div className="mt-2 flex items-center justify-center gap-1.5 text-[11px] text-danger/80">
            <span>&#10007;</span> Pre-swap simulation caught a revert: no gas was spent
          </div>
        )}
        {/* [P209 / FULL-L-05] Fail-open warning — the simulation was
            inconclusive (RPC hiccup / un-parseable error) so the only
            client-side revert guard was unavailable. Non-blocking: the
            on-chain minimumOutput still protects the fill. */}
        {simulationSkipped && (
          <div className="mt-2 flex items-center justify-center gap-1.5 text-[11px] text-warning/90">
            <span aria-hidden="true">&#9888;</span> Simulation unavailable: proceed with caution
          </div>
        )}
        {/* [SPRINT-9O Part B] Best route couldn't execute its pre-swap sim
            (e.g. mainnet Velora) → we auto-switched to a working source. */}
        {fallbackNotice && !newRoute.question && (
          <div className="mt-2 flex items-center justify-center gap-1.5 text-[11px] text-warning/90">
            <span aria-hidden="true">&#8635;</span> Switched to {AGGREGATOR_META[fallbackNotice.to]?.label ?? fallbackNotice.to}
          </div>
        )}

        {/* Pending tx link — chain-aware explorer link while waiting for confirmation.
            [fix/tx-links-remaining] txChainId is the chain this tx was actually SENT on
            (captured at send time by useSwap), never the live/active wallet chain — a
            chain switch mid-confirmation must not repaint this link to the wrong explorer. */}
        {swapStatus === 'swapping' && txHash && (
          <div className="mt-3 text-center text-sm">
            <a href={explorerTxUrl(txHash, txChainId ?? activeChainId)} target="_blank" rel="noopener noreferrer" className="text-cream-35 transition hover:text-cream hover:underline">
              Transaction sent: track on explorer &#8599;
            </a>
          </div>
        )}

        {/* Success link + Share button */}
        {swapStatus === 'success' && txHash && (
          <div className="mt-3 space-y-2">
            <div className="text-center text-sm">
              <a href={explorerTxUrl(txHash, txChainId ?? activeChainId)} target="_blank" rel="noopener noreferrer" className="text-cream-65 transition hover:text-cream hover:underline">View on explorer &#8599;</a>
            </div>
            {/* Share button — "I just saved X% via TeraSwap" */}
            {meta && meta.all.length > 1 && tokenIn && tokenOut && (() => {
              // [11-L-01] safeBigInt: malformed amounts → hide the share button rather than crash.
              const bestBig = safeBigInt(meta.best.toAmount)
              const worstBig = safeBigInt(meta.all[meta.all.length - 1].toAmount)
              if (bestBig === null || worstBig === null) return null
              const bestOut = Number(formatUnits(bestBig, tokenOut.decimals))
              const worstOut = Number(formatUnits(worstBig, tokenOut.decimals))
              const savedPercent = worstOut > 0 ? ((bestOut - worstOut) / worstOut * 100) : 0
              const savedDisplay = savedPercent > 0.01 ? fmtPct(savedPercent) : null
              const shareText = savedDisplay
                ? `I just saved ${savedDisplay} on my ${tokenIn.symbol} → ${tokenOut.symbol} swap by comparing ${meta.all.length} DEX sources with @TeraSwapDEX 🔥\n\nTeraSwap meta-aggregates ${INTEGRATED_DEX_SOURCE_COUNT} DEX sources for the best price.\nhttps://www.teraswap.app`
                : `Just swapped ${tokenIn.symbol} → ${tokenOut.symbol} via @TeraSwapDEX: compared ${meta.all.length} sources for the best price 🔥\n\nhttps://www.teraswap.app`
              return (
                <button
                  onClick={() => {
                    window.open(
                      `https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText)}`,
                      '_blank',
                      'noopener,noreferrer,width=550,height=420'
                    )
                  }}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-cream-08 bg-surface-tertiary py-2.5 text-[13px] font-semibold text-cream-65 transition-all hover:border-cream-35 hover:text-cream active:scale-[0.98]"
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
                  {savedDisplay ? `Share: saved ${savedDisplay}` : 'Share swap'}
                </button>
              )
            })()}
          </div>
        )}

        {/* Slippage Modal */}
        {showSlippage && <SlippageModal value={slippage} onChange={setSlippage} onClose={() => setShowSlippage(false)} isAuto={isAutoSlippage} onAutoChange={setIsAutoSlippage} tokenInSymbol={tokenIn?.symbol} tokenOutSymbol={tokenOut?.symbol} chainId={activeChainId} />}
      </div>

      {/* Active Approvals — below the swap box */}
      <ActiveApprovals />

      {/* Transaction preview confirmation modal */}
      {swapStatus === 'confirming' && pendingSwap && address && !newRoute.pending && (
        <TransactionPreview
          calldata={pendingSwap.routerCalldata}
          routerAddress={pendingSwap.routerAddress}
          source={pendingSwap.source}
          userAddress={address}
          tokenIn={pendingSwap.tokenIn}
          tokenOut={pendingSwap.tokenOut}
          amountInDisplay={fmtToken(pendingSwap.rawAmountBn, pendingSwap.tokenIn.decimals)}
          expectedOutput={(() => {
            // [SPRINT-9R R2] Render Send/Receive from the FROZEN pendingSwap snapshot — never live
            // quote state — so the modal always matches the calldata being signed (incl. after a 9O
            // source fallback). [11-L-01] safeBigInt: malformed toAmount → "—".
            const v = safeBigInt(pendingSwap.swapToAmount)
            return v !== null ? fmtToken(v, pendingSwap.tokenOut.decimals) : 'n/a'
          })()}
          routeViaFeeCollector={pendingSwap.routeViaFeeCollector}
          minimumOutput={pendingSwap.minimumOutput}
          onConfirm={confirmPreview}
          onCancel={cancelReview}
        />
      )}

      {newRoute.question && tokenOut && (
        <NewRouteDialog
          title={NEW_ROUTE_TITLE}
          body={newRouteBody({
            source: AGGREGATOR_META[newRoute.question.to]?.label ?? newRoute.question.to,
            amount: (() => { const v = safeBigInt(newRoute.question.toAmount); return v !== null ? fmtTokenDown(v, tokenOut.decimals) : 'n/a' })(),
            symbol: tokenOut.symbol,
            lessPercent: newRoute.question.lessPercent,
          })}
          onContinue={continueNewRoute}
          onClose={cancelNewRoute}
        />
      )}
      {cowRoute && tokenOut && (
        <NewRouteDialog
          title={NEW_ROUTE_TITLE}
          body={cowRouteBody({ amount: fmtTokenDown(BigInt(cowRoute.toAmount), tokenOut.decimals), symbol: tokenOut.symbol, lessPercent: cowRoute.lessPercent })}
          continueLabel={USE_COW_LABEL}
          onContinue={chooseCow}
          onClose={cancelNewRoute}
        />
      )}
      {noRouteOpen && !cowRoute && (
        <NewRouteDialog title={NO_OTHER_ROUTE_MESSAGE.split('. ')[0] + '.'} body={NO_OTHER_ROUTE_MESSAGE.split('. ')[1]} onClose={cancelNewRoute} />
      )}

      {/* [SPRINT-9U U1] CoW order review — the EIP-712 order is frozen and shown here before any
          wallet signature; confirmCowOrder signs exactly this payload. Chain/account switch or a
          re-quote invalidates the frozen order (useSwap reset effects) and re-presents. */}
      {swapStatus === 'cow_awaiting_review' && pendingCowOrder && address && (
        <CowOrderReviewModal
          order={pendingCowOrder}
          onConfirm={signCowOrder}
          onCancel={cancelReview}
        />
      )}

      {/* [SPRINT-9R R1] Split-swap review — no leg is signed until the user confirms this
          aggregate plan; each wallet prompt then maps 1:1 to a reviewed leg. A rebuild
          (re-running executeSplitSwap) returns here with a fresh plan, forcing re-review. */}
      {isSplitActive && splitSwapStatus === 'awaiting-review' && address && (
        <SplitReviewModal
          plannedLegs={splitPlannedLegs}
          tokenIn={tokenIn}
          tokenOut={tokenOut}
          userAddress={address}
          onConfirm={confirmSplit}
          onCancel={resetSplitSwap}
        />
      )}

      {/* [feat/swap-price-tiers D3] Informed consent for a pair with no reference price (owner copy, real values). */}
      {unpricedConsentOpen && tokenIn && tokenOut && (
        <SwapUnpricedConsentDialog
          symbolIn={tokenIn.symbol}
          symbolOut={tokenOut.symbol}
          quoteSourceCount={unpricedDialogValues.quoteSourceCount}
          quoteSpreadPct={unpricedDialogValues.quoteSpreadPct}
          minOut={unpricedDialogValues.minOut}
          onConfirm={confirmUnpricedSwap}
          onCancel={cancelUnpricedSwap}
        />
      )}

    </>
  )
}
