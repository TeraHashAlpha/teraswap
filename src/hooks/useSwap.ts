import { useState, useEffect, useCallback, useRef } from 'react'
import {
  useAccount,
  useSendTransaction,
  useWaitForTransactionReceipt,
  useSignTypedData,
} from 'wagmi'
import { useActiveChainId } from '@/hooks/useChainId'
import { parseUnits, formatUnits, encodeFunctionData, erc20Abi } from 'viem'
import { getPublicClientForChain } from '@/lib/chains/clients'
import { validateFeeIntegrity, validateRouterAddress, usesFeeCollector, submitCowOrder, type NormalizedQuote, type QuoteMeta } from '@/lib/api'
import { DEFAULT_SLIPPAGE, AGGREGATOR_META, COW_SETTLEMENT, COW_VAULT_RELAYER, COW_MAX_ORDER_DURATION_SEC, FEE_COLLECTOR_ABI, FEE_BPS, FEE_NATIVE_SOURCES, type AggregatorName } from '@/lib/constants'
import { buildFeeCollectorSwapArgs } from '@/lib/simulation'
import { buildSimulationTx } from '@/lib/swap-simulation'
import { simulateBeforeWallet, SimulationUnavailableError } from '@/lib/swap-simulation-gate'
import { getChainConfig } from '@/lib/chains'
import { deriveMinimumOutput, assertSwapConsistentWithQuote, feeAdjustedQuoteBasis, StaleOrTamperedSwapError } from '@/lib/minimum-output'
import { isNativeETH, type Token } from '@/lib/tokens'
import type { CowOrderParams } from '@/lib/adapters/types'
import { logSwapToSupabase, updateSwapStatus } from '@/lib/analytics'
import { trackWalletActivity } from '@/lib/wallet-activity-tracker'
import { KNOWN_SWAP_SELECTORS } from '@/lib/swap-selectors'
import { lessPercent, NO_OTHER_ROUTE_MESSAGE, PRICE_GUARD_STOPPED_MESSAGE, shouldFallbackToNextSource } from '@/lib/swap-fallback'
import { markSourceFailed, sourcesToAsk } from '@/lib/failed-sources'
import { approvalMissing, blamesSource, cowItselfFailed, personCanFix, revertReason, SwapBuildError } from '@/lib/swap-build-error'
import { isExecutableSource } from '@/lib/executable-sources'
import { shownAmount, type FigureOnScreen } from '@/lib/figure-on-screen'
import { safeBigInt } from '@/lib/utils'
import { dropOpenCowOrder, keepOpenCowOrder, refusedByCow, signedCowOrder, watchCowOrder } from '@/lib/open-cow-orders'
import { COW_END_UNKNOWN_TEXT } from '@/lib/cow-hold'
import { approvalNeededText, priceGuardText, WALLET_DECLINED_TEXT } from '@/lib/swap-stop-texts'
import { validateCallDataRecipientAsync } from '@/lib/calldata-recipient'

// ── Price Guard error (DefiLlama server-side block) ──────
class PriceGuardError extends Error {
  deviation: number
  constructor(message: string, deviation: number) {
    super(message)
    this.name = 'PriceGuardError'
    this.deviation = deviation
  }
}

// ── Fallback receipt polling ──────────────────────────────
// wagmi's useWaitForTransactionReceipt can stall when the RPC is slow
// or returns transient errors. This manual poller provides a safety net.
const FALLBACK_POLL_INTERVAL = 3_000 // 3 seconds
const FALLBACK_START_DELAY = 8_000   // wait 8s before activating fallback
const SWAP_TIMEOUT_MS = 120_000      // 2 minutes hard timeout

/**
 * [feat/swap-price-tiers D3] /api/swap answered 409 `unpriced_ack_required`: the pair has no reference
 * price on either leg (DefiLlama or Chainlink) and the user has not consented yet. NOT a failed swap —
 * SwapBox opens the consent dialog and re-runs execute(…, { unpricedAck: true }).
 */
export class UnpricedAckRequiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnpricedAckRequiredError'
  }
}

/**
 * Fetch swap calldata via server-side API route (avoids CORS).
 */
async function fetchSwapViaApi(
  source: string, src: string, dst: string, amount: string,
  from: string, slippage: number, srcDecimals: number, dstDecimals: number,
  quoteMeta?: QuoteMeta, chainId?: number,
  /** Output destination — defaults to `from` server-side. Used when the
   *  caller is the FeeCollector contract but tokens must land in the
   *  user's wallet. */
  recipient?: string,
  /** [feat/swap-price-tiers D3] The user's informed consent for a pair with no reference
   *  price; sent as the boolean `true` only, never as a default. */
  unpricedAck?: boolean,
  /** [goal 199 R3] The walk has another source left: the server may then answer "walk now" instead of testing a broken one with
   *  this swap. Sent as `true` only. */
  hasAlternative?: boolean,
): Promise<NormalizedQuote> {
  const res = await fetch('/api/swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source, src, dst, amount, from, slippage,
      srcDecimals, dstDecimals, quoteMeta, chainId, recipient,
      ...(unpricedAck === true ? { unpricedAck: true } : {}),
      ...(hasAlternative === true ? { hasAlternative: true } : {}),
    }),
  })
  const data = await res.json()
  if (!res.ok) {
    // Detect server-side DefiLlama price guard block (HTTP 422)
    if (data.priceGuard) {
      throw new PriceGuardError(
        data.error || 'Swap blocked by server-side price protection.',
        typeof data.deviation === 'number' ? data.deviation : 0,
      )
    }
    // [feat/swap-price-tiers D3] Consent required — the DCA floorAck shape (409 + code).
    if (res.status === 409 && data.code === 'unpriced_ack_required') {
      throw new UnpricedAckRequiredError(data.error || 'No reference price for this pair: confirmation required.')
    }
    throw new SwapBuildError(data.error || `Swap API error ${res.status}`, res.status, data.code)
  }
  return data
}

/**
 * [goal 199] One press of Swap, across every source it walks to. Its failed sources are marked when it ends, not as it walks: a
 * mark changes the card's selected route (and its approval spender), which must not move under a review that is still working.
 */
interface SwapAttempt {
  id: number
  failed: AggregatorName[]
  /** [R2-2] The first reason in this attempt that the person can cure themselves (slippage, balance, amount), in its own words. */
  personCanFix: string | null
  /** The route this press asked for. Its own build is shown on the review again; only another one is a switch. */
  requested: AggregatorName
  /** [R2-1] The figure on screen at the press, net of our fee when the route it was shown for pays it (the amount a build answers is
   *  net too, so the two compare). null when the screen showed none: then any route is shown on the review again, never sent straight. */
  accepted: bigint | null
  /** A source reverted only because its own spender was never approved: not its failure, and what to say if nothing else works. */
  approvalMissing: boolean
}

export type SwapStatus =
  | 'idle'
  | 'fetching_swap'
  | 'simulating'
  | 'confirming'        // Waiting for user to review transaction preview
  | 'swapping'
  | 'cow_awaiting_review' // [SPRINT-9U U1] CoW order frozen, awaiting the user's review before EIP-712 signing
  | 'cow_signing'       // CoW: waiting for user to sign the order
  | 'cow_pending'       // CoW: order submitted, waiting for solver to fill
  | 'success'
  | 'error'

/** Prepared transaction data waiting for user confirmation in the preview modal. */
export interface PendingSwapData {
  source: AggregatorName
  /** Final sendTransaction params */
  txTo: `0x${string}`
  txData: `0x${string}`
  txValue: bigint
  txGas: bigint | undefined
  /** DEX router address (for calldata decoding in preview) */
  routerAddress: string
  /** DEX router calldata (for calldata decoding in preview) */
  routerCalldata: string
  routeViaFeeCollector: boolean
  routeType: 'fee_collector_eth' | 'fee_collector_erc20' | 'direct'
  /** Expected output amount (raw string) */
  swapToAmount: string
  /** Input amount in wei */
  rawAmountBn: bigint
  /** [SPRINT-9R R2] Frozen token snapshot — the Review modal renders the exact pair that was
   *  quoted/built, immune to live token-selector changes while status === 'confirming'. */
  tokenIn: Token
  tokenOut: Token
  /** [H-04] FeeCollector-enforced minimum output (raw wei). 0n when not routed via FeeCollector. */
  minimumOutput: bigint
  /** Timestamp when swap flow started */
  swapStartTime: number
}

/**
 * [SPRINT-9U U1] A frozen CoW order awaiting the user's review before the EIP-712 signature.
 * Phase A (executeCowSwap) builds + validates + FREEZES the EXACT typed-data payload (domain/types/
 * message) plus the orderParams needed to submit; Phase B (confirmCowOrder) signs THIS frozen payload
 * 1:1 — so the review modal renders exactly what the wallet will sign. chainId/account are captured for
 * a synchronous re-check at confirm time (alongside the chain/account-switch reset effects).
 */
export interface PendingCowOrder {
  /** The EXACT EIP-712 payload that will be signed (frozen). */
  domain: { name: string; version: string; chainId: number; verifyingContract: `0x${string}` }
  types: Record<string, ReadonlyArray<{ name: string; type: string }>>
  message: {
    sellToken: `0x${string}`; buyToken: `0x${string}`; receiver: `0x${string}`
    sellAmount: bigint; buyAmount: bigint; validTo: number; appData: `0x${string}`
    feeAmount: bigint; kind: string; partiallyFillable: boolean
    sellTokenBalance: string; buyTokenBalance: string
  }
  /** For submitCowOrder after signing (no re-fetch). */
  orderParams: CowOrderParams
  /** Frozen pair snapshot for faithful display + logging (immune to live token-selector changes). */
  tokenIn: Token
  tokenOut: Token
  /** Raw input amount (wei string) for logging. */
  rawAmount: string
  /** Settlement contract the order is bound to (domain.verifyingContract) — shown in the modal. */
  settlement: `0x${string}`
  /** What CoW quoted for this order, for the toast and the history once it fills. */
  toAmount: string
  /** Chain + account this order was built/validated for — confirmCowOrder rejects a mismatch. */
  chainId: number
  account: `0x${string}`
  /** Flow start time for duration analytics. */
  startTime: number
}

/** [SPRINT-9O Part B] Surfaced when the best route couldn't execute and the
 *  flow auto-switched to a working source. */
/** [goal 199 R4] The transaction in `pendingSwap` is for another route than the one the person accepted. */
export interface RouteSwitch {
  from: AggregatorName
  to: AggregatorName
  /** What `pendingSwap` was built for (base units of the bought token). */
  toAmount: string
  /** How much less than accepted, as "1.23%"; null = the same or more, so nothing to ask. */
  lessPercent: string | null
}

interface SwapFallbackNotice {
  from: AggregatorName
  to: AggregatorName
  reason?: string
}

interface UseSwapResult {
  status: SwapStatus
  txHash: `0x${string}` | undefined
  /** [fix/tx-links-remaining] The chain `txHash` was SENT on — captured once, at the send/sign
   *  moment (confirmSwap's sendTransaction / confirmCowOrder's frozen `p.chainId`), never the live
   *  `useActiveChainId()`. A wallet chain switch after sending must not repaint the explorer link to
   *  the new chain for a tx that was never broadcast there. `undefined` until a tx is actually sent. */
  txChainId: number | undefined
  errorMessage: string | null
  cowOrderUid: string | null
  /** [goal 203 R4] The error on screen is CoW's own failure, or the person's refusal of its order (`cowItselfFailed`). */
  cowFailed: boolean
  /** True when DefiLlama server-side oracle blocked the swap (output too far below fair value) */
  priceGuardBlocked: boolean
  /** Oracle deviation that triggered the price guard (e.g. -0.12 = 12% below fair value) */
  priceGuardDeviation: number | null
  /** [feat/swap-price-tiers D3] /api/swap answered 409 `unpriced_ack_required`: the pair has no reference
   *  price on either leg and needs the user's informed consent (SwapBox opens the dialog). Cleared by
   *  execute() and reset(). */
  unpricedAckRequired: boolean
  /** Pre-swap simulation result: true = passed, false = would revert, null = not yet simulated */
  simulationPassed: boolean | null
  /** [P209 / FULL-L-05] True when the simulation was inconclusive (RPC
   *  hiccup / un-parseable error) and the swap proceeded without a
   *  client-side revert guard. UI surfaces a non-blocking "simulation
   *  unavailable" warning; the on-chain minimumOutput still protects funds. */
  simulationSkipped: boolean
  /** [SPRINT-9O Part B] Non-null when the best route failed its pre-swap
   *  simulation (or otherwise couldn't execute) and the flow auto-switched to
   *  a working source. UI surfaces "switched from X to Y". */
  fallbackNotice: SwapFallbackNotice | null
  routeSwitch: RouteSwitch | null
  /** The route failed and there is no other one left: the UI shows NO_OTHER_ROUTE_MESSAGE. `errorMessage` keeps the reason. */
  noOtherRoute: boolean
  /** [R2-5] The amount last accepted (see SwapAttempt), for a screen that compares another offer with it. */
  accepted: bigint | null
  /** Stop before the wallet: the new route's price did not pass the card's own check. */
  refuseNewRoute: () => void
  /** Prepared tx data waiting for user confirmation (non-null when status === 'confirming') */
  pendingSwap: PendingSwapData | null
  /** [SPRINT-9U U1] Frozen CoW order awaiting review (non-null when status === 'cow_awaiting_review'). */
  pendingCowOrder: PendingCowOrder | null
  /** [LP-05] CoW-only: actual output-token surplus over the user's expected
   *  quoted output, raw wei. Populated on successful CoW fulfillment when
   *  the solver delivered more than originally quoted (positive price
   *  improvement). Null on error, on non-CoW swaps, or when the trades
   *  endpoint didn't return an executedBuyAmount. */
  mevSurplusActualWei: bigint | null
  /** `onScreen`: what the person was looking at when they pressed. Without it a switched route is always reviewed again. */
  execute: (source: AggregatorName, fallbacks?: AggregatorName[], opts?: { unpricedAck?: boolean }, onScreen?: FigureOnScreen) => Promise<void>
  /** Confirm the pending swap after reviewing the transaction preview */
  confirmSwap: () => void
  /** [SPRINT-9U U1] Phase B: sign the frozen CoW order + submit. Only runs from 'cow_awaiting_review'. */
  confirmCowOrder: () => Promise<void>
  reset: () => void
}

/** Accepted /price quote output, keyed by the source that quoted it. */
export type QuoteToAmountBySource = Partial<Record<AggregatorName, string>>

/**
 * Hook that executes the swap via the winning aggregator.
 * For CoW Protocol, uses EIP-712 signing instead of sendTransaction.
 */
export function useSwap(
  tokenIn: Token | null,
  tokenOut: Token | null,
  amountIn: string,
  slippage: number = DEFAULT_SLIPPAGE,
  /** [Architect ruling R3-2] Quote-phase toAmount PER SOURCE, from the same
   *  ranked `meta.all` the UI showed. Both the floor
   *  (assertSwapConsistentWithQuote) and the ceiling (validateFeeIntegrity)
   *  are applied against the quote of the source that ACTUALLY executes —
   *  including a 9O fallback, which is priced by its own quote rather than the
   *  best source's, so an honest next-best route no longer dead-ends the walk. */
  quoteToAmountBySource?: QuoteToAmountBySource,
  /** [P104 / 13A-L-02] Raw adapter gas USD on the best non-CoW quote for
   *  the same pair. The server clamps + persists this as gas_savings_usd
   *  on CoW swaps; we never trust a client-derived "savings" figure. */
  bestNonCowGasUsd?: number,
): UseSwapResult {
  const { address } = useAccount()
  // [SPRINT-9G G6] Single chain-id source of truth — useActiveChainId() (the
  // wallet/active chain, same as the quote pipeline), NOT wagmi useChainId(),
  // so the chain the swap is simulated + broadcast on always matches the quote.
  const chainId = useActiveChainId()
  const [status, setStatus] = useState<SwapStatus>('idle')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [cowOrderUid, setCowOrderUid] = useState<string | null>(null)
  const [txHashState, setTxHashState] = useState<`0x${string}` | undefined>()
  // [fix/tx-links-remaining] Chain txHashState/swapHash was actually sent/signed on. Reset in lockstep
  // with txHashState (same three sites below); set once, at the send/sign moment, never recomputed
  // from the live chainId.
  const [sentChainId, setSentChainId] = useState<number | undefined>()
  // [ADR-029, goal 133b I.1] The chain of the last STANDARD transaction broadcast, for the server-side confirmation
  // (updateSwapStatus): written where it is sent, read by the receipt effects (a ref: no effect re-runs on it).
  const broadcastChainIdRef = useRef<number | undefined>(undefined)
  const [priceGuardBlocked, setPriceGuardBlocked] = useState(false)
  const [priceGuardDeviation, setPriceGuardDeviation] = useState<number | null>(null)
  // [feat/swap-price-tiers D3] /api/swap wants the user's consent for an unpriced pair (409). The
  // ref carries the consent given to execute() into the fetch (and through the 9O fallback walk).
  // [fix/unpriced-ack-paths M-1] The CoW path reads the SAME ref — one consent, every /api/swap call.
  const [unpricedAckRequired, setUnpricedAckRequired] = useState(false)
  const unpricedAckRef = useRef(false)
  const [simulationPassed, setSimulationPassed] = useState<boolean | null>(null) // null = not run yet
  const [simulationSkipped, setSimulationSkipped] = useState(false) // [P209] inconclusive sim → fail-open warning
  const [pendingSwap, setPendingSwap] = useState<PendingSwapData | null>(null)
  // [SPRINT-9U U1] Frozen CoW order awaiting review before the EIP-712 signature.
  /** [goal 203 R4] The error on screen is CoW's own failure or the person's refusal of its order: the choice of CoW ends. */
  const [cowFailed, setCowFailed] = useState(false)
  const [pendingCowOrder, setPendingCowOrder] = useState<PendingCowOrder | null>(null)
  const [mevSurplusActualWei, setMevSurplusActualWei] = useState<bigint | null>(null)
  // [SPRINT-9O Part B] Set when a best route reverted its pre-swap sim and we auto-fell back.
  const [fallbackNotice, setFallbackNotice] = useState<SwapFallbackNotice | null>(null)
  const [routeSwitch, setRouteSwitch] = useState<RouteSwitch | null>(null)
  const [noOtherRoute, setNoOtherRoute] = useState(false)
  const [accepted, setAccepted] = useState<bigint | null>(null)

  // Q24: Mounted ref to prevent state updates after unmount (polling race condition)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // [FULL-M-04] Reset swap state on account switch or disconnect — prevents a
  // stale pendingSwap bound to wallet A from being confirmed under wallet B.
  // Uses a ref comparison so it only fires on an actual address change, never
  // on every render.
  const prevAddressRef = useRef(address)
  useEffect(() => {
    const prev = prevAddressRef.current
    const switched = prev && address && prev !== address
    const disconnected = !address
    if (switched || disconnected) {
      setPendingSwap(null)
      setPendingCowOrder(null) // [SPRINT-9U U1] never sign a CoW order reviewed under wallet A under wallet B
      setStatus('idle')
      setErrorMessage(null)
      setCowOrderUid(null)
      setTxHashState(undefined)
      setSentChainId(undefined)
    }
    prevAddressRef.current = address
  }, [address])

  // [P219] Reset swap state on chain switch — a pendingSwap (router calldata,
  // FeeCollector address, minimumOutput) built for chain A must never carry
  // over to chain B. Ref comparison fires only on an actual chain change, so
  // staying on mainnet leaves all existing behaviour untouched.
  const prevChainIdRef = useRef(chainId)
  useEffect(() => {
    if (prevChainIdRef.current !== chainId) {
      setPendingSwap(null)
      setPendingCowOrder(null) // [SPRINT-9U U1] CoW order built for chain A must not be signed on chain B
      setStatus('idle')
      setErrorMessage(null)
      setCowOrderUid(null)
      setTxHashState(undefined)
      setSentChainId(undefined)
      setSimulationPassed(null)
      setSimulationSkipped(false)
    }
    prevChainIdRef.current = chainId
  }, [chainId])

  const {
    sendTransaction,
    data: swapHash,
    error: sendError,
    reset: resetSend,
  } = useSendTransaction()

  const {
    signTypedDataAsync,
  } = useSignTypedData()

  const { isSuccess: swapConfirmed } = useWaitForTransactionReceipt({
    hash: swapHash,
    confirmations: 1,
    pollingInterval: 2_000, // poll every 2s (wagmi default is 4s)
  })

  // ── Standard swap flow (1inch, 0x, Velora, Odos, KyberSwap) ──
  // [SPRINT-9O Part B] Ref so the fallback path can re-enter the flow with the
  // next source without listing executeStandardSwap in its own dependency array.
  const executeStandardSwapRef = useRef<((source: AggregatorName, fallbacks: AggregatorName[], attempt: SwapAttempt) => Promise<void>) | null>(null)
  // [goal 199] The attempt in progress. A reset, a new press, a chain or account switch and an unmount all end it: a build that
  // answers afterwards is for a trade nobody is looking at, so it changes nothing on screen and never reaches the wallet.
  const attemptRef = useRef(0)
  useEffect(() => () => { attemptRef.current++ }, [address, chainId])
  const executeStandardSwap = useCallback(async (source: AggregatorName, fallbacks: AggregatorName[], attempt: SwapAttempt) => {
    if (!tokenIn || !tokenOut || !address || !amountIn) return

    setErrorMessage(null)
    setSimulationSkipped(false) // [P209] reset fail-open warning on each new swap
    setStatus('fetching_swap')
    const swapStartTime = Date.now()
    const trade = { chainId, tokenIn: tokenIn.address, tokenOut: tokenOut.address, slippage }
    /** The attempt is over: from now on its failed sources are not selected for this trade. */
    const markFailed = () => attempt.failed.forEach((s) => markSourceFailed({ ...trade, amount: parseUnits(amountIn, tokenIn.decimals).toString() }, s))
    // Nothing before the request is the source's doing (a malformed amount, a chain without a FeeCollector).
    let asked = false
    let approvalWasMissing = false
    let superseded = false
    /** Called after every wait that would otherwise write to the screen: an attempt that has ended stops there. */
    const stillWanted = () => {
      if (attempt.id === attemptRef.current) return
      superseded = true
      throw new Error('This attempt has ended.')
    }

    // [Wallet Activity] Track swap initiation
    trackWalletActivity(address, {
      category: 'swap', action: 'swap_initiated', source,
      token_in: tokenIn.symbol, token_out: tokenOut.symbol,
      metadata: { amountIn, slippage },
    })

    try {
      // [CHORE-SUSHI-V7] Defense-in-depth: a quote-only source (not execution-
      // wired on this chain — no SC-04 selector / R1 decoder / on-chain router
      // whitelist) must never reach a wallet prompt. The SwapBox scoping should
      // make this unreachable; throwing here lets the 9O walk continue to the
      // ranked executable fallbacks if a caller slipped one through.
      if (!isExecutableSource(source, chainId)) {
        throw new Error(`${source} is quote-only on this network. It can't settle swaps yet.`)
      }
      const rawAmountBn = parseUnits(amountIn, tokenIn.decimals)
      const routeViaFeeCollector = usesFeeCollector(source, chainId)

      // [P225] Resolve the FeeCollector address for the ACTIVE chain (mainnet
      // resolves to the canonical FeeCollector). Guard the null case defensively
      // — the activation guard should keep us off an unconfigured chain, but
      // never encode a call to the zero address.
      const feeCollectorAddress = getChainConfig(chainId).contracts.feeCollector
      if (routeViaFeeCollector && !feeCollectorAddress) {
        throw new Error(`Swaps via FeeCollector aren't available on chain ${chainId} yet.`)
      }

      // For FeeCollector routing: the contract deducts 0.1% fee first,
      // then forwards the NET amount to the DEX router. So we must build
      // the router calldata for the net amount, not the full amount.
      // This matches the exact amount FeeCollector approves to the router.
      const apiAmountBn = routeViaFeeCollector
        ? rawAmountBn - (rawAmountBn * BigInt(FEE_BPS) / 10000n)
        : rawAmountBn

      // [P139/P140] Sender + recipient switch.
      // When routing via FeeCollector the on-chain msg.sender hitting the
      // DEX router is the FeeCollector contract, so the aggregator must
      // build router calldata expecting FeeCollector as the funds source
      // (which forceApprove()s the router for the net amount). The user
      // wallet becomes the explicit recipient so output still lands there.
      // Helper extracted to src/lib/simulation.ts for unit testing.
      // [W5-I-02] buildFeeCollectorSwapArgs only reads the FeeCollector address
      // on the routeViaFeeCollector=true branch, where the throw above already
      // guarantees it's non-null — so no `?? FEE_COLLECTOR_ADDRESS` fallback.
      const apiArgs = buildFeeCollectorSwapArgs(routeViaFeeCollector, address, feeCollectorAddress!)
      asked = true
      const swapData = await fetchSwapViaApi(
        source,
        tokenIn.address,
        tokenOut.address,
        apiAmountBn.toString(),
        apiArgs.from,
        slippage,
        tokenIn.decimals,
        tokenOut.decimals,
        undefined,
        chainId, // [P219 review] thread active chain (CoW path already did this).
        apiArgs.recipient,
        unpricedAckRef.current, // [feat/swap-price-tiers D3] consent given to execute(), if any
        fallbacks.length > 0,
      )

      if (!swapData.tx) {
        throw new Error('Aggregator did not return transaction data')
      }

      // Security: validate swap target is a known router (SushiSwap RouteProcessor2 lesson)
      const routerCheck = validateRouterAddress(swapData.tx.to, source, chainId)
      if (!routerCheck.valid) {
        throw new Error(routerCheck.reason || 'Swap target address not whitelisted')
      }

      // Security: calldata sanity check (1inch Fusion v1 buffer overflow lesson)
      // Reject abnormally large calldata (>100KB) which may indicate overflow attacks
      const calldataLen = swapData.tx.data?.length ?? 0
      if (calldataLen > 200_000) { // 100KB hex = 200k chars
        throw new Error(`Abnormally large calldata (${Math.round(calldataLen / 2000)}KB). Swap rejected for safety.`)
      }
      if (calldataLen < 10) { // minimum valid calldata: 0x + 4byte selector
        throw new Error('Swap calldata is empty or too short. Possible API error.')
      }

      // [N-05] Validate function selector is a known swap method
      const selector = swapData.tx.data?.slice(0, 10)?.toLowerCase()
      if (selector && !KNOWN_SWAP_SELECTORS.has(selector)) {
        console.warn(`[TeraSwap] Unknown swap selector ${selector} from ${source}. Blocking for safety.`)
        throw new Error(`Unrecognized swap function selector (${selector}). Contact support if this persists.`)
      }

      // [R1] Validate recipient in calldata matches connected wallet.
      // [FULL-M-01] On direct routes the FeeCollector is NOT an acceptable
      // recipient — only fee-routed swaps may deliver to it.
      // [ADR-023] async: 0x's exec target is checked against the chain's live
      // Settler registry, which needs an on-chain read.
      const recipientCheck = await validateCallDataRecipientAsync(swapData.tx.data as string, address, routeViaFeeCollector, chainId)
      if (!recipientCheck.valid) {
        console.error('[R1] Recipient mismatch:', recipientCheck)
        throw new Error(
          `Swap recipient mismatch: calldata would send tokens to ${recipientCheck.extracted?.slice(0, 10)}... instead of your wallet. Swap blocked.`
        )
      }

      // [M-01 → P156] Fee integrity check — only for partner-fee sources.
      //
      // There are three fee modes today and the check is only meaningful for
      // one of them:
      //
      //   1. FeeCollector routing (routeViaFeeCollector=true)
      //      Fee is enforced on-chain by the FeeCollector contract. The
      //      aggregator API never sees it, so comparing quote-output (full
      //      input) vs swap-output (net input) produces false positives.
      //
      //   2. Partner fee via API (source ∈ FEE_NATIVE_SOURCES)
      //      The aggregator's own API applies the 0.1% fee on the response.
      //      THIS is what the check was built for — it catches the case
      //      where the partner-fee parameter was silently ignored upstream.
      //
      //   3. No fee at all (source ∈ FEE_INCOMPATIBLE_SOURCES)
      //      Quote and swap both run on the full amount; comparing them is
      //      meaningless and any difference is just routing volatility.
      //
      // The previous guard (!routeViaFeeCollector) conflated cases 2 and 3.
      // Sprint 25D expanded FEE_INCOMPATIBLE_SOURCES to all 11 sources to
      // work around the V1 router whitelist gap, which made case 3 the only
      // path — and triggered the false-positive block on every swap.
      //
      // Gating on FEE_NATIVE_SOURCES restricts the check to case 2 only.
      //
      // [fix/zerox-partner-fee-armed] The check is LIVE, not inert. It was
      // written when FEE_NATIVE_SOURCES was empty, but SPRINT-9T T1/T2 shipped
      // native partner-fee params for 0x, CoW and Bebop without updating the
      // list, so the guard silently never ran for the very sources it was
      // built for. The list now names all three (constants.ts, enforced by
      // partner-fee-drift.test.ts). Per-source behaviour, measured:
      //   - '0x'      ARMED, but an anomaly tripwire, not proof the fee was
      //               taken. Tolerance is a ONE-SIDED +2% ceiling (api.ts
      //               validateFeeIntegrity) against 0x's own 10 bps
      //               (FEE_BPS) fee — dropping that fee raises the output
      //               only ~0.1%, ~20x inside the 2% band, so the check
      //               cannot detect a dropped fee, symmetric or asymmetric.
      //               It only catches gross anomalies far past that band.
      //   - 'cowswap' inert by design — validateFeeIntegrity hard-skips it
      //               (solver surplus is not a deduction, so a higher fill is
      //               normal and must not block).
      //   - 'bebop'   armed but structurally untrippable: its price quote is
      //               GROSS and only the firm quote carries the fee, so
      //               swapToAmount <= quoteToAmount always.
      // Evidence: fee-integrity-armed.test.ts.
      // [Architect ruling R3-2] The accepted quote for THIS source. On the
      // primary path that is meta.best.toAmount — the figure the UI rendered.
      // On a 9O fallback it is the fallback's OWN quote from the same ranked
      // list, which is the whole point: before this, an honest next-best source
      // was floored against the best source's (higher) quote and a legitimate
      // -2% fallback dead-ended the walk. Absent → refused by the floor below
      // (fail-closed); unreachable by construction, since the fallback list is
      // built FROM meta.all (swap-fallback.ts:35).
      const quoteToAmount = quoteToAmountBySource?.[source]
      const usesPartnerFee = FEE_NATIVE_SOURCES.includes(source)
      if (quoteToAmount && usesPartnerFee) {
        const feeCheck = validateFeeIntegrity(quoteToAmount, swapData.toAmount, source)
        if (!feeCheck.valid) {
          console.error('[TeraSwap] Fee integrity BLOCKED:', feeCheck.reason)
          throw new Error(
            'Fee verification failed: swap output is unexpectedly high. ' +
            'This may indicate the partner fee was not applied. Swap blocked for safety.'
          )
        }
      }

      // For native ETH swaps, the router needs msg.value = input amount to wrap.
      // Some aggregators (KyberSwap, Odos) route through WETH internally and may
      // return value='0', causing TRANSFER_FROM_FAILED because the router tries
      // transferFrom(WETH) instead of receiving ETH via msg.value.
      const isNativeIn = tokenIn && isNativeETH(tokenIn)
      const apiValue = BigInt(swapData.tx.value || '0')
      // For non-FeeCollector: use apiAmountBn as fallback value for ETH
      // For FeeCollector: txValue is not used (FeeCollector gets full rawAmountBn)
      const txValue = isNativeIn && apiValue === 0n ? apiAmountBn : apiValue

      // ── [H-04] Compute FeeCollector-enforced minimumOutput ──
      // minimumOutput = swap toAmount * (10000 - slippageBps) / 10000 (shared
      // helper, src/lib/minimum-output.ts). The contract snapshots the user's
      // tokenOut balance pre-swap and reverts via InsufficientOutput(actual,
      // minimum) if the net delta is below this. For ETH output, pass
      // address(0); otherwise the ERC-20 output token address.
      // [W2-L-01] A malformed/zero swapData.toAmount on a fee-routed swap now
      // REFUSES the swap (deriveMinimumOutput throws UnusableQuoteError → this
      // try's catch → normal error + 9O fallback walk to the next source)
      // instead of the old 10-L-01 fallback to minimumOutput = 0n, which
      // silently disabled the on-chain InsufficientOutput check.
      // [fix/swap-toamount-lower-bound-vs-quote / Architect ruling on #524
      // Auditor H-01] Floor counterpart to the M-01 ceiling check above:
      // deriveMinimumOutput derives the on-chain floor from THIS SAME
      // swapData.toAmount, so a tampered or degraded /swap response with a
      // tiny toAmount would otherwise produce a tiny floor unopposed for
      // every source (M-01 above only fires for FEE_NATIVE_SOURCES and only
      // catches an implausibly HIGH output). Runs for every source not on
      // assertSwapConsistentWithQuote's own skip list, independent of
      // routeViaFeeCollector — a stale/tampered response is a risk to the
      // user's fill regardless of which contract enforces the floor.
      //
      // [Auditor H-01] FAIL-CLOSED, and reached on every real swap. Two
      // things were wrong with the first cut:
      //   1. `quoteToAmount` never arrived. This callback is memoized and its
      //      dep array omitted it (the `:726` react-hooks/exhaustive-deps
      //      warning named it), so the closure froze whatever the value was
      //      when the callback was last rebuilt — on the normal path that is
      //      BEFORE the /price quote resolves (the callback rebuilds on
      //      token/amount/slippage change; a resolving quote rebuilds
      //      nothing), i.e. `undefined`, or worse the PREVIOUS amount's
      //      quote. `quoteToAmount` is now in that dep array, so the value
      //      read here is the one the render that handled the click was
      //      showing — exactly the output the user accepted
      //      (SwapBox.tsx:485-487 renders it; :232 passes it in).
      //   2. Missing meant warn-and-proceed, so the guard could not fire.
      //      There is no legitimate quote-less flow into this function:
      //      SwapBox reaches it only via handleApproveAndSwap /
      //      handleSwap, both gated on `meta?.best.source`
      //      (SwapBox.tsx:637, :664), and `meta.best.toAmount` is the very
      //      field the UI renders as the expected output. A missing quote
      //      here is therefore a wiring failure or tampering — the helper
      //      refuses it (StaleOrTamperedSwapError, "no accepted quote to
      //      compare against"). No warn path survives.
      // [Architect ruling R3-3] routeViaFeeCollector nets FEE_BPS out of the
      // basis: the FeeCollector takes the fee off the INPUT (apiAmountBn
      // above), so a fee-routed swap's output is ~10 bps under the gross
      // quote by construction. Netting it here keeps the full 50 bps of
      // SWAP_QUOTE_TOLERANCE_BPS available for quote age and real drift.
      assertSwapConsistentWithQuote({
        quoteToAmount,
        swapToAmount: swapData.toAmount,
        slippagePercent: slippage,
        source,
        routeViaFeeCollector,
      })

      const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as `0x${string}`
      const minimumOutput = routeViaFeeCollector
        ? deriveMinimumOutput(swapData.toAmount, slippage)
        : 0n
      const tokenOutForFc: `0x${string}` = isNativeETH(tokenOut!)
        ? ZERO_ADDRESS
        : (tokenOut!.address as `0x${string}`)

      // ── FeeCollector routing ──
      // All sources (except 0x/CoW) route through FeeCollector contract.
      // FeeCollector takes 0.1% fee and forwards the net amount to the DEX router.

      // ── Pre-swap simulation (Active Simulation Mechanism) ──
      // Simulates the final transaction via eth_call before wallet prompt.
      // Catches reverts early → saves gas on failed txs.
      // [P207] Tx construction + classification shared with the split-swap
      // path via src/lib/swap-simulation.ts (buildSimulationTx + simulateSwapTx).
      {
        const simTx = buildSimulationTx({
          swapData,
          routeViaFeeCollector,
          isNativeIn: !!isNativeIn,
          tokenIn: tokenIn!,
          tokenOut: tokenOut!,
          rawAmount: rawAmountBn,
          slippage,
          fromAddress: address,
          source,
          chainId, // [P227 review] thread active chain so the sim targets the right FeeCollector + RPC (matches useSplitSwap)
        })

        stillWanted()
        setStatus('simulating' as SwapStatus)
        // [goal 174] A direct route (no FeeCollector in the path) gets one retry on an inconclusive simulation, then stops
        // here, before the wallet prompt; a fee-routed one is simulated once, exactly as before (swap-simulation-gate.ts).
        const sim = await simulateBeforeWallet(simTx, routeViaFeeCollector)
        stillWanted()
        if (sim.stopped) {
          setSimulationPassed(null) // it was not simulated: neither "passed" nor "caught a revert"
          throw new SimulationUnavailableError()
        }
        setSimulationPassed(sim.success)

        // [P209] Inconclusive simulation (RPC hiccup / un-parseable error):
        // the swap proceeds but we flag it so SwapBox can warn the user. NOT
        // fail-closed — the on-chain minimumOutput is the real protection.
        if (sim.success && sim.simulated === false) {
          console.warn('[TeraSwap] Proceeding without simulation confirmation')
          setSimulationSkipped(true)
        }

        if (!sim.success) {
          trackWalletActivity(address, {
            category: 'swap', action: 'swap_simulation_failed', source,
            token_in: tokenIn!.symbol, token_out: tokenOut!.symbol,
            success: false, error_msg: sim.error?.slice(0, 200),
            duration_ms: Date.now() - swapStartTime,
          })
          approvalWasMissing = !isNativeIn && await approvalMissing({
            chainId, token: tokenIn!.address, owner: address,
            spender: routeViaFeeCollector ? feeCollectorAddress! : swapData.tx.to, amount: rawAmountBn,
          })
          const reason = approvalWasMissing ? sim.error : await revertReason({ error: sim.error, direct: !routeViaFeeCollector, native: !!isNativeIn, chainId, token: tokenIn!.address, owner: address, amount: rawAmountBn })
          throw new Error(reason || 'Transaction simulation failed: swap would revert on-chain.')
        }
      }

      // ── Build final tx params and show confirmation preview ──
      // Prepare the transaction but pause for user review before signing.
      let pendingTxTo: `0x${string}`
      let pendingTxData: `0x${string}`
      let pendingTxValue: bigint
      let pendingTxGas: bigint | undefined
      let pendingRouteType: PendingSwapData['routeType']

      if (routeViaFeeCollector) {
        const router = swapData.tx.to as `0x${string}`
        const routerData = swapData.tx.data as `0x${string}`

        if (isNativeIn) {
          const feeCollectorCalldata = encodeFunctionData({
            abi: FEE_COLLECTOR_ABI,
            functionName: 'swapETHWithFee',
            args: [router, routerData, tokenOutForFc, minimumOutput],
          })
          pendingTxTo = feeCollectorAddress! // [P225] guarded non-null above
          pendingTxData = feeCollectorCalldata
          pendingTxValue = rawAmountBn
          pendingTxGas = swapData.tx.gas > 0 ? BigInt(swapData.tx.gas) + 100_000n : undefined
          pendingRouteType = 'fee_collector_eth'
        } else {
          // Pre-flight: verify user approved FeeCollector for the full amount
          if (address) {
            try {
              // [SPRINT-9Q] Read the allowance on the ACTIVE chain — getPrivateClient was
              // mainnet-pinned, so on Base this read mainnet and the swap reached the (Base)
              // sim without the real Base-FeeCollector approval. chainId 1 → getPrivateClient.
              const client = getPublicClientForChain(chainId)
              const allowance = await client.readContract({
                address: tokenIn!.address as `0x${string}`,
                abi: erc20Abi,
                functionName: 'allowance',
                args: [address, feeCollectorAddress!],
              })
              if (allowance < rawAmountBn) {
                throw new Error(
                  `Insufficient allowance for ${tokenIn!.symbol}. Please approve the FeeCollector first. ` +
                  `(Have: ${allowance.toString()}, Need: ${rawAmountBn.toString()})`
                )
              }
            } catch (err) {
              if (err instanceof Error && err.message.includes('Insufficient allowance')) throw err
              console.warn('[TeraSwap] Pre-flight FeeCollector allowance check failed:', err)
            }
          }

          const feeCollectorCalldata = encodeFunctionData({
            abi: FEE_COLLECTOR_ABI,
            functionName: 'swapTokenWithFee',
            args: [
              tokenIn!.address as `0x${string}`,
              rawAmountBn,
              router,
              routerData,
              tokenOutForFc,
              minimumOutput,
            ],
          })
          pendingTxTo = feeCollectorAddress! // [P225] guarded non-null above
          pendingTxData = feeCollectorCalldata
          pendingTxValue = 0n
          pendingTxGas = swapData.tx.gas > 0 ? BigInt(swapData.tx.gas) + 120_000n : undefined
          pendingRouteType = 'fee_collector_erc20'
        }
      } else {
        // Direct routing — pre-flight allowance check
        if (!isNativeIn && address) {
          try {
            // [SPRINT-9Q] Active-chain allowance read (was mainnet-pinned).
            const client = getPublicClientForChain(chainId)
            const allowance = await client.readContract({
              address: tokenIn!.address as `0x${string}`,
              abi: erc20Abi,
              functionName: 'allowance',
              args: [address, swapData.tx.to as `0x${string}`],
            })
            if (allowance < rawAmountBn) {
              throw new Error(
                `Insufficient allowance for ${tokenIn!.symbol}. Please approve the router first. ` +
                `(Have: ${allowance.toString()}, Need: ${rawAmountBn.toString()})`
              )
            }
          } catch (err) {
            if (err instanceof Error && err.message.includes('Insufficient allowance')) throw err
            console.warn('[TeraSwap] Pre-flight allowance check failed:', err)
          }
        }

        pendingTxTo = swapData.tx.to as `0x${string}`
        pendingTxData = swapData.tx.data as `0x${string}`
        pendingTxValue = txValue
        pendingTxGas = swapData.tx.gas > 0 ? BigInt(swapData.tx.gas) : undefined
        pendingRouteType = 'direct'
      }

      stillWanted()
      markFailed()

      // [goal 199 R4] Another route than the accepted one: the UI sends this frozen transaction to the wallet at once when it pays
      // the same or more, and asks first when it pays less (useRouteSwitch). A UI that knows nothing of it shows the usual review.
      const { requested, accepted } = attempt
      const builtAmount = safeBigInt(swapData.toAmount)
      if (source !== requested && accepted !== null && builtAmount !== null) {
        setRouteSwitch({ from: requested, to: source, toAmount: swapData.toAmount, lessPercent: lessPercent(accepted, builtAmount) })
      }

      // Store prepared tx and show confirmation modal
      setPendingSwap({
        source,
        txTo: pendingTxTo,
        txData: pendingTxData,
        txValue: pendingTxValue,
        txGas: pendingTxGas,
        routerAddress: swapData.tx.to,
        routerCalldata: swapData.tx.data,
        routeViaFeeCollector,
        routeType: pendingRouteType,
        swapToAmount: swapData.toAmount,
        rawAmountBn,
        // [SPRINT-9R R2] Freeze the token pair alongside the calldata so the preview is fully frozen.
        tokenIn: tokenIn!,
        tokenOut: tokenOut!,
        // [H-04] Only populated when routed via FeeCollector — 0x direct and CoW don't apply.
        minimumOutput: routeViaFeeCollector ? minimumOutput : 0n,
        swapStartTime,
      })
      setStatus('confirming')
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown error'
      const sourceFailed = asked && !approvalWasMissing && !superseded && blamesSource(err)
      if (sourceFailed) attempt.failed = [...attempt.failed, source]
      if (approvalWasMissing) attempt.approvalMissing = true
      else if (asked && !superseded && personCanFix(err)) attempt.personCanFix ??= errMsg
      if (attempt.id !== attemptRef.current) {
        markFailed()
        return
      }
      // [feat/swap-price-tiers D3] Not a failed swap: the server wants informed consent first.
      // Park in idle (no error banner), raise the flag for SwapBox's consent dialog; Continue
      // re-runs execute(…, { unpricedAck: true }). Never walk to another source — every
      // source would get the same 409 for the same pair.
      if (err instanceof UnpricedAckRequiredError) {
        setStatus('idle')
        setUnpricedAckRequired(true)
        return
      }
      // [SPRINT-9O Part B] A best route that reverts the pre-swap simulation
      // (the mainnet Velora→Augustus RouterNotWhitelisted bug) — or otherwise
      // can't execute — must not dead-end the user. Walk to the next-best source
      // that simulates OK. Deliberate price-guard blocks and user-actionable
      // errors (approval needed) stop instead of silently switching.
      //
      // [fix/swap-toamount-lower-bound-vs-quote] A StaleOrTamperedSwapError
      // gets the SAME treatment as PriceGuardError: never silently walk to
      // the next source. The whole point of the check is that this /swap
      // response can't be trusted — auto-retrying would just repeat the
      // fetch that already produced it, and the user should see WHY before
      // anything is retried (copy: "please review and try again").
      // [goal 174] A direct route stopped for an unavailable simulation is not walked either (owner 2026-12-15): the
      // person sees why the swap stopped and tries again.
      const [next, ...rest] = fallbacks
      if (
        next &&
        !(err instanceof PriceGuardError) &&
        !(err instanceof StaleOrTamperedSwapError) &&
        !(err instanceof SimulationUnavailableError) &&
        shouldFallbackToNextSource(err)
      ) {
        console.warn(`[9O] ${source} can't execute (${errMsg.slice(0, 80)}) — falling back to ${next}`)
        setFallbackNotice({ from: source, to: next, reason: errMsg })
        return executeStandardSwapRef.current?.(next, rest, attempt)
      }
      markFailed()
      setStatus('error')
      // [goal 199 R5] The text says the next step; the activity log below keeps the reason as it was thrown.
      const needsApproval = err instanceof SwapBuildError ? false : errMsg.includes('Insufficient allowance')
      setErrorMessage(
        err instanceof PriceGuardError ? priceGuardText(err.deviation)
          : needsApproval || ((sourceFailed || approvalWasMissing) && attempt.approvalMissing) ? approvalNeededText(tokenIn.symbol)
            : (sourceFailed && attempt.personCanFix) || errMsg, // [R2-2] what they can change beats the last route's own trouble
      )
      if (sourceFailed && !attempt.approvalMissing) {
        setNoOtherRoute(attempt.personCanFix === null)
        setFallbackNotice(null) // "Switched to…" would be the wrong last word
      }
      // Detect DefiLlama price guard block
      if (err instanceof PriceGuardError) {
        setPriceGuardBlocked(true)
        setPriceGuardDeviation(err.deviation)
      }
      trackWalletActivity(address, {
        category: 'swap',
        action: err instanceof PriceGuardError ? 'swap_blocked_price_guard' : 'swap_failed',
        source,
        token_in: tokenIn.symbol, token_out: tokenOut.symbol,
        success: false,
        error_code: err instanceof PriceGuardError ? 'price_guard' : undefined,
        error_msg: errMsg.slice(0, 200),
        duration_ms: Date.now() - swapStartTime,
        metadata: err instanceof PriceGuardError ? { deviation: err.deviation } : undefined,
      })
    }
    // [Auditor H-01] The quote map MUST be here: without it this memoized
    // callback kept the value from the render before the quote resolved, so
    // the accepted quote never reached assertSwapConsistentWithQuote (nor
    // validateFeeIntegrity above) on the normal path. `chainId` was missing
    // from the same array and is read throughout this callback
    // (isExecutableSource / usesFeeCollector / getChainConfig /
    // validateRouterAddress / buildSimulationTx), so a swap started after a
    // chain switch could have been built against the previous chain's config.
  }, [tokenIn, tokenOut, address, amountIn, slippage, sendTransaction, quoteToAmountBySource, chainId])
  // [SPRINT-9O Part B] Keep the ref pointed at the latest closure for the fallback recursion.
  executeStandardSwapRef.current = executeStandardSwap

  // ── CoW Protocol flow (intent-based, EIP-712 signing) ──
  const executeCowSwap = useCallback(async () => {
    if (!tokenIn || !tokenOut || !address || !amountIn) return

    setErrorMessage(null)
    setSimulationSkipped(false) // [P209] CoW doesn't simulate, but clear any prior warning
    setStatus('fetching_swap')
    const cowStartTime = Date.now()

    // [Wallet Activity] Track CoW swap initiation
    trackWalletActivity(address, {
      category: 'swap', action: 'swap_initiated', source: 'cowswap',
      token_in: tokenIn.symbol, token_out: tokenOut.symbol,
      metadata: { amountIn, slippage, flow: 'cow' },
    })

    try {
      // ── [FIX] Block native ETH — CoW requires WETH (no ETH-flow support yet) ──
      if (isNativeETH(tokenIn)) {
        throw new Error(
          'CoW Protocol requires WETH, not native ETH. Please wrap your ETH to WETH first, or select a different aggregator.'
        )
      }

      const rawAmountBn = parseUnits(amountIn, tokenIn.decimals)
      const rawAmount = rawAmountBn.toString()

      // ── [FIX] Pre-flight balance check ──
      // CoW orderbook rejects orders when the user doesn't have enough tokens.
      // Check locally first for a better error message.
      // [SPRINT-9Q] Chain-pin the CoW pre-flight reads — CoW supports Base, so the
      // balance/allowance checks must hit the active chain (chainId 1 → mainnet, byte-identical).
      const client = getPublicClientForChain(chainId)
      try {
        const balance = await client.readContract({
          address: tokenIn.address as `0x${string}`,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [address],
        })
        if (balance < rawAmountBn) {
          const have = formatUnits(balance, tokenIn.decimals)
          const need = formatUnits(rawAmountBn, tokenIn.decimals)
          throw new Error(
            `Insufficient ${tokenIn.symbol} balance. You have ${have} but need ${need}.`
          )
        }
      } catch (balErr) {
        // Re-throw our own balance error, ignore RPC errors (let CoW API catch them)
        if (balErr instanceof Error && balErr.message.includes('Insufficient')) throw balErr
        console.warn('[TeraSwap] Pre-flight balance check failed:', balErr)
      }

      // ── [FIX] Pre-flight allowance check ──
      // Verify VaultRelayer has sufficient allowance before signing + submitting.
      try {
        const allowance = await client.readContract({
          address: tokenIn.address as `0x${string}`,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [address, COW_VAULT_RELAYER as `0x${string}`],
        })
        if (allowance < rawAmountBn) {
          const have = formatUnits(allowance, tokenIn.decimals)
          const need = formatUnits(rawAmountBn, tokenIn.decimals)
          throw new Error(
            `Insufficient ${tokenIn.symbol} allowance for CoW VaultRelayer. Approved: ${have}, needed: ${need}. Please approve again.`
          )
        }
      } catch (allowErr) {
        if (allowErr instanceof Error && allowErr.message.includes('Insufficient')) throw allowErr
        console.warn('[TeraSwap] Pre-flight allowance check failed:', allowErr)
      }

      const swapData = await fetchSwapViaApi(
        'cowswap',
        tokenIn.address,
        tokenOut.address,
        rawAmount,
        address,
        slippage,
        tokenIn.decimals,
        tokenOut.decimals,
        undefined,
        chainId,
        undefined, // recipient — a CoW order settles to the signer (receiver check below)
        unpricedAckRef.current, // [fix/unpriced-ack-paths M-1] the SAME consent the standard path forwards
      )

      if (!swapData.cowOrderParams) {
        throw new Error('CoW Protocol did not return order parameters')
      }

      const orderParams = swapData.cowOrderParams

      // Security: verify receiver matches user wallet (Balancer manageUserBalance lesson)
      const receiver = (orderParams.receiver || '').toLowerCase()
      if (receiver && receiver !== address.toLowerCase()) {
        throw new Error(`CoW order receiver (${receiver}) does not match your wallet. Possible API compromise.`)
      }

      // [L-04] Security: cap validTo to max 30 minutes from now
      // Uses CoW-specific constant (not Permit2) for semantic clarity
      const maxValidTo = Math.floor(Date.now() / 1000) + COW_MAX_ORDER_DURATION_SEC
      if (orderParams.validTo > maxValidTo) {
        orderParams.validTo = maxValidTo
      }

      // [SPRINT-9U U1] Phase A ends by building the EXACT EIP-712 payload and FREEZING it for review.
      // The signature (Phase B → confirmCowOrder) is NOT reachable from here — no signTypedData below.
      const domain = {
        name: 'Gnosis Protocol',
        version: 'v2',
        chainId: chainId,
        verifyingContract: COW_SETTLEMENT as `0x${string}`,
      } as const

      const types = {
        Order: [
          { name: 'sellToken', type: 'address' },
          { name: 'buyToken', type: 'address' },
          { name: 'receiver', type: 'address' },
          { name: 'sellAmount', type: 'uint256' },
          { name: 'buyAmount', type: 'uint256' },
          { name: 'validTo', type: 'uint32' },
          { name: 'appData', type: 'bytes32' },
          { name: 'feeAmount', type: 'uint256' },
          { name: 'kind', type: 'string' },
          { name: 'partiallyFillable', type: 'bool' },
          { name: 'sellTokenBalance', type: 'string' },
          { name: 'buyTokenBalance', type: 'string' },
        ],
      } as const

      const message = {
        sellToken: orderParams.sellToken as `0x${string}`,
        buyToken: orderParams.buyToken as `0x${string}`,
        receiver: (orderParams.receiver || address) as `0x${string}`,
        sellAmount: BigInt(orderParams.sellAmount),
        buyAmount: BigInt(orderParams.buyAmount),
        validTo: orderParams.validTo,
        appData: orderParams.appDataHash as `0x${string}`,
        feeAmount: BigInt(orderParams.feeAmount),
        kind: orderParams.kind,
        partiallyFillable: orderParams.partiallyFillable,
        sellTokenBalance: orderParams.sellTokenBalance,
        buyTokenBalance: orderParams.buyTokenBalance,
      }

      // [SPRINT-9U U1] FREEZE the exact payload for review. confirmCowOrder signs THIS 1:1 — no
      // re-fetch, no rebuild — so the review modal shows precisely what the wallet will sign.
      setPendingCowOrder({
        domain,
        types,
        message,
        orderParams,
        tokenIn,
        tokenOut,
        rawAmount,
        toAmount: swapData.toAmount,
        settlement: COW_SETTLEMENT as `0x${string}`,
        chainId,
        account: address,
        startTime: cowStartTime,
      })
      setStatus('cow_awaiting_review')
    } catch (err) {
      // [fix/unpriced-ack-paths M-1] Same 409 handling as the standard path: not a failed swap — park
      // in idle (no error banner, no rejection event), raise the flag so SwapBox opens the consent
      // dialog; Continue re-runs execute('cowswap', …, { unpricedAck: true }). Nothing was frozen or
      // signed. Before this branch the user accepted the dialog and got a raw "Swap API error 409".
      if (err instanceof UnpricedAckRequiredError) {
        setStatus('idle')
        setUnpricedAckRequired(true)
        return
      }
      // [goal 199 R2] CoW could not build this order: the next press starts on the next route. The CoW flow itself is unchanged.
      if (err instanceof SwapBuildError && blamesSource(err)) markSourceFailed({ chainId, tokenIn: tokenIn.address, tokenOut: tokenOut.address, amount: parseUnits(amountIn, tokenIn.decimals).toString(), slippage }, 'cowswap')
      setCowFailed(cowItselfFailed(err))
      setStatus('error')
      // Detect DefiLlama price guard block in CoW flow too
      if (err instanceof PriceGuardError) {
        setPriceGuardBlocked(true)
        setPriceGuardDeviation(err.deviation)
      }
      let cowErrMsg = 'Unknown error'
      let cowErrCode = 'unknown'
      if (err instanceof Error) {
        const msg = err.message.toLowerCase()
        if (msg.includes('user rejected') || msg.includes('user denied')) {
          cowErrMsg = WALLET_DECLINED_TEXT
          cowErrCode = 'user_rejected'
        } else if (msg.includes('funds worth at least') || msg.includes('insufficient balance')) {
          cowErrMsg = `Insufficient balance or allowance for this CoW swap. Ensure you have enough ${tokenIn?.symbol ?? 'tokens'} and have approved the CoW VaultRelayer.`
          cowErrCode = 'insufficient_balance'
        } else if (msg.includes('insufficient') && msg.includes('allowance')) {
          cowErrMsg = err.message
          cowErrCode = 'insufficient_allowance'
        } else {
          cowErrMsg = err.message.slice(0, 200)
          cowErrCode = 'cow_error'
        }
      }
      setErrorMessage(err instanceof PriceGuardError ? priceGuardText(err.deviation) : cowErrMsg)
      trackWalletActivity(address!, {
        category: 'swap', action: 'swap_rejected', source: 'cowswap',
        token_in: tokenIn?.symbol, token_out: tokenOut?.symbol,
        success: false, error_code: cowErrCode, error_msg: cowErrMsg.slice(0, 200),
        duration_ms: Date.now() - cowStartTime,
      })
    }
  }, [tokenIn, tokenOut, address, amountIn, slippage, chainId, signTypedDataAsync, bestNonCowGasUsd])

  // ── [SPRINT-9U U1] Phase B: sign the FROZEN CoW order + submit (reachable ONLY via the review modal) ──
  const confirmCowOrder = useCallback(async () => {
    if (status !== 'cow_awaiting_review') return
    const p = pendingCowOrder
    if (!p || !address) return
    // [9R defense] Reject an order reviewed under a different chain/account than the one now connected.
    // The reset effects also close the modal; this holds the invariant synchronously regardless of timing.
    if (p.chainId !== chainId || p.account.toLowerCase() !== address.toLowerCase()) {
      setPendingCowOrder(null)
      setStatus('idle')
      return
    }
    // [SPRINT-9U audit] Freshness: don't waste a signature on an order whose validTo already passed
    // while the review sat open (CoW would reject it on submit anyway). Fail-safe → re-quote.
    if (p.message.validTo <= Math.floor(Date.now() / 1000)) {
      setPendingCowOrder(null)
      setStatus('error')
      setErrorMessage('This CoW Protocol order expired before you signed: please re-quote.')
      return
    }

    // [goal 203 R1] The order is followed for its whole life, so the person may be on another trade when it ends: from then on
    // nothing here writes to the screen. (The record, the telemetry and the card's notice do not depend on it.)
    const attempt = attemptRef.current
    const onScreen = () => attemptRef.current === attempt
    const show = (next: SwapStatus, message: string | null = null, byCow = false) => {
      if (!onScreen()) return
      setCowFailed(byCow)
      setStatus(next)
      setErrorMessage(message)
    }

    setStatus('cow_signing')
    trackWalletActivity(address, {
      category: 'swap', action: 'cow_signing', source: 'cowswap',
      token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol,
      duration_ms: Date.now() - p.startTime,
    })

    try {
      // Sign the EXACT frozen payload (no re-fetch, no rebuild).
      const signature = await signTypedDataAsync({
        domain: p.domain,
        types: p.types,
        primaryType: 'Order',
        message: p.message,
      })

      // Submit signed order to CoW orderbook
      show('cow_pending')
      // [goal 203 R1] On record before it is sent: from the signature on, this order can fill.
      let order = signedCowOrder(p)
      keepOpenCowOrder(order)
      let unanswered: unknown = null
      try {
        const uid = await submitCowOrder(p.orderParams, signature, p.chainId)
        const signedUid = order.uid
        order = { ...order, uid, known: true }
        keepOpenCowOrder(order, signedUid)
      } catch (err) {
        if (refusedByCow(err)) {
          dropOpenCowOrder(order.uid)
          throw err
        }
        unanswered = err // it may have arrived: CoW is asked for it below
      }
      const orderUid = order.uid
      if (onScreen()) setCowOrderUid(orderUid)
      trackWalletActivity(address, {
        category: 'swap', action: 'cow_submitted', source: 'cowswap',
        token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol,
        order_id: orderUid,
        duration_ms: Date.now() - p.startTime,
      })

      if (unanswered === null) logSwapToSupabase({
        wallet: address,
        chainId: p.chainId,
        source: 'cowswap',
        tokenIn: p.tokenIn,
        tokenOut: p.tokenOut,
        amountIn: p.rawAmount,
        amountOut: p.orderParams.buyAmount,
        slippage,
        mevProtected: true,
        feeCollected: false,
        status: 'pending',
        bestNonCowGasUsd,
        expectedOutput: p.orderParams.buyAmount,
      })

      // Poll for order fulfillment
      const result = await watchCowOrder(order)
      if (result.status === 'not_found') throw unanswered
      if (result.status === 'fulfilled' && result.txHash) {
        if (onScreen()) {
          setTxHashState(result.txHash as `0x${string}`)
          setSentChainId(p.chainId) // [fix/tx-links-remaining] the chain this CoW order was signed/submitted on
        }
        show('success')
        let cowSurplusForPatch: string | undefined
        if (result.executedBuyAmount) {
          try {
            const executed = BigInt(result.executedBuyAmount)
            const quoted = BigInt(p.orderParams.buyAmount)
            const surplus = executed - quoted
            if (onScreen()) setMevSurplusActualWei(surplus > 0n ? surplus : 0n)
            cowSurplusForPatch = surplus > 0n ? surplus.toString() : undefined
          } catch {
            if (onScreen()) setMevSurplusActualWei(null)
          }
        }
        updateSwapStatus({ txHash: result.txHash, status: 'confirmed', wallet: address, chainId: p.chainId, mevSavingsActual: cowSurplusForPatch })
        trackWalletActivity(address, {
          category: 'swap', action: 'swap_confirmed', source: 'cowswap',
          token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol,
          success: true, tx_hash: result.txHash, order_id: orderUid,
          duration_ms: Date.now() - p.startTime,
        })
      } else if (result.status === 'cancelled') {
        show('error', 'Order was cancelled by the protocol.', true)
        trackWalletActivity(address, { category: 'swap', action: 'cow_cancelled', source: 'cowswap', token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol, success: false, error_code: 'cancelled', order_id: orderUid, duration_ms: Date.now() - p.startTime })
      } else if (result.status !== 'expired') {
        // Filled without a transaction to show, or its time passed while CoW could not be read.
        show('error', COW_END_UNKNOWN_TEXT)
        trackWalletActivity(address, { category: 'swap', action: 'cow_unconfirmed', source: 'cowswap', token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol, success: false, error_code: result.status, order_id: orderUid, duration_ms: Date.now() - p.startTime })
      } else {
        show('error', 'Order expired. No solver filled it within the time limit. Try again or increase slippage.', true)
        trackWalletActivity(address, { category: 'swap', action: 'cow_expired', source: 'cowswap', token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol, success: false, error_code: 'expired', order_id: orderUid, duration_ms: Date.now() - p.startTime })
      }
    } catch (err) {
      if (err instanceof PriceGuardError && onScreen()) {
        setPriceGuardBlocked(true)
        setPriceGuardDeviation(err.deviation)
      }
      let cowErrMsg = 'Unknown error'
      let cowErrCode = 'unknown'
      if (err instanceof Error) {
        const msg = err.message.toLowerCase()
        if (msg.includes('user rejected') || msg.includes('user denied')) {
          cowErrMsg = WALLET_DECLINED_TEXT; cowErrCode = 'user_rejected'
        } else if (msg.includes('funds worth at least') || msg.includes('insufficient balance')) {
          cowErrMsg = `Insufficient balance or allowance for this CoW swap. Ensure you have enough ${p.tokenIn.symbol} and have approved the CoW VaultRelayer.`; cowErrCode = 'insufficient_balance'
        } else if (msg.includes('insufficient') && msg.includes('allowance')) {
          cowErrMsg = err.message; cowErrCode = 'insufficient_allowance'
        } else {
          cowErrMsg = err.message.slice(0, 200); cowErrCode = 'cow_error'
        }
      }
      show('error', cowErrMsg, cowItselfFailed(err))
      trackWalletActivity(address, {
        category: 'swap', action: 'swap_rejected', source: 'cowswap',
        token_in: p.tokenIn.symbol, token_out: p.tokenOut.symbol,
        success: false, error_code: cowErrCode, error_msg: cowErrMsg.slice(0, 200),
        duration_ms: Date.now() - p.startTime,
      })
    }
  }, [status, pendingCowOrder, address, chainId, slippage, bestNonCowGasUsd, signTypedDataAsync])

  // ── Main execute dispatcher ──
  const execute = useCallback(async (
    source: AggregatorName,
    fallbacks: AggregatorName[] = [],
    /** [feat/swap-price-tiers D3] `{ unpricedAck: true }` after the consent dialog; per attempt, never remembered. */
    opts?: { unpricedAck?: boolean },
    onScreen?: FigureOnScreen,
  ) => {
    setFallbackNotice(null) // [SPRINT-9O] fresh swap — clear any prior auto-switch notice
    unpricedAckRef.current = opts?.unpricedAck === true
    setUnpricedAckRequired(false)
    setRouteSwitch(null)
    setNoOtherRoute(false)
    setCowFailed(false)
    setPendingCowOrder(null)
    setCowOrderUid(null)
    const shown = onScreen && tokenOut ? shownAmount(onScreen.receive, tokenOut.decimals) : null
    const attempt: SwapAttempt = {
      id: ++attemptRef.current, failed: [], approvalMissing: false, personCanFix: null, requested: source,
      accepted: onScreen && shown !== null ? feeAdjustedQuoteBasis(shown, usesFeeCollector(onScreen.source, chainId)) : null,
    }
    setAccepted(attempt.accepted)
    if (!tokenIn || !tokenOut) return
    // [goal 199 R2] A source that just failed for this trade is not asked again, whatever the caller passed.
    const ranked = [source, ...fallbacks]
    let amount: string | null = null
    try { amount = parseUnits(amountIn, tokenIn.decimals).toString() } catch { /* a malformed amount: the flow below reports it as it always did */ }
    const [first, ...rest] = amount === null ? ranked : sourcesToAsk({ chainId, tokenIn: tokenIn.address, tokenOut: tokenOut.address, amount, slippage }, ranked)
    if (!first) {
      setStatus('error')
      setErrorMessage(NO_OTHER_ROUTE_MESSAGE)
      setNoOtherRoute(true)
      return
    }
    if (first !== source) setFallbackNotice({ from: source, to: first, reason: 'It failed a moment ago.' })
    if (first === 'cowswap') {
      return executeCowSwap()
    }
    return executeStandardSwap(first, rest, attempt)
  }, [executeCowSwap, executeStandardSwap, chainId, tokenIn, tokenOut, amountIn, slippage])

  /** [goal 199 R4] The card's price check, run on the new route's own amount, refuses it. The card then shows its own notice for it. */
  const refuseNewRoute = useCallback(() => {
    setPendingSwap(null)
    setRouteSwitch(null)
    setStatus('error')
    setErrorMessage(PRICE_GUARD_STOPPED_MESSAGE)
  }, [])

  // ── Confirm swap after user reviews transaction preview ──
  const confirmSwap = useCallback(() => {
    const data = pendingSwap
    if (!data || !tokenIn || !tokenOut || !address) return

    // Log swap to Supabase (fire-and-forget)
    logSwapToSupabase({
      wallet: address,
      chainId,
      source: data.source,
      tokenIn,
      tokenOut,
      amountIn: data.rawAmountBn.toString(),
      amountOut: data.swapToAmount,
      slippage,
      mevProtected: AGGREGATOR_META[data.source]?.mevProtected ?? false,
      feeCollected: data.routeViaFeeCollector,
      status: 'pending',
      // [P118] meta.best.toAmount, raw wei pre-slippage. The validator
      // computes surplus = actual - expectedMinOutput, but for ADR-006
      // we want surplus relative to the unmodified quote so we record
      // this separately from amount_out (which already equals toAmount
      // today but is semantically the "logged output" rather than the
      // "quoted output").
      expectedOutput: data.swapToAmount,
    })

    setStatus('swapping')
    trackWalletActivity(address, {
      category: 'swap', action: 'swap_submitted', source: data.source,
      token_in: tokenIn.symbol, token_out: tokenOut.symbol,
      duration_ms: Date.now() - data.swapStartTime,
      metadata: { routing: data.routeType },
    })

    setSentChainId(chainId) // [fix/tx-links-remaining] the chain this tx is broadcast to, captured now — never the live chainId at render time
    broadcastChainIdRef.current = chainId
    try {
      sendTransaction({
        to: data.txTo,
        data: data.txData,
        value: data.txValue,
        gas: data.txGas,
      })
    } catch (err) {
      setStatus('error')
      setErrorMessage(err instanceof Error ? err.message : 'Transaction failed')
    }

    setPendingSwap(null)
  }, [pendingSwap, tokenIn, tokenOut, address, chainId, slippage, sendTransaction])

  // Track standard tx confirmation (wagmi's built-in hook)
  useEffect(() => {
    if (swapConfirmed) {
      setStatus('success')
      if (swapHash) updateSwapStatus({ txHash: swapHash, status: 'confirmed', wallet: address, chainId: broadcastChainIdRef.current })
      if (address && swapHash) {
        trackWalletActivity(address, {
          category: 'swap', action: 'swap_confirmed',
          token_in: tokenIn?.symbol, token_out: tokenOut?.symbol,
          success: true, tx_hash: swapHash,
        })
      }
    }
  }, [swapConfirmed, swapHash, address])

  // ── Fallback receipt polling ─────────────────────────────
  // If wagmi's useWaitForTransactionReceipt stalls (RPC errors, slow node),
  // we manually poll eth_getTransactionReceipt as a safety net.
  const fallbackTimerRef = useRef<NodeJS.Timeout | null>(null)
  const swapStartTimeRef = useRef<number>(0)

  useEffect(() => {
    // Start tracking time when entering 'swapping' state
    if (status === 'swapping') {
      swapStartTimeRef.current = Date.now()
    }
  }, [status])

  useEffect(() => {
    if (!swapHash || status !== 'swapping') {
      // Clear fallback if status changes or no hash
      if (fallbackTimerRef.current) {
        clearInterval(fallbackTimerRef.current)
        fallbackTimerRef.current = null
      }
      return
    }

    // Give wagmi's hook a head start, then activate fallback
    const activateTimeout = setTimeout(() => {
      if (status !== 'swapping') return // already resolved

      // Fallback receipt polling activated
      // [SPRINT-9Q] Poll the ACTIVE chain — was mainnet-pinned, so a Base tx hash never
      // resolved and the swap hung to the 2-min timeout. chainId 1 → mainnet (unchanged).
      const client = getPublicClientForChain(chainId)

      fallbackTimerRef.current = setInterval(async () => {
        if (!mountedRef.current) { // Q24: stop polling if unmounted
          if (fallbackTimerRef.current) clearInterval(fallbackTimerRef.current)
          return
        }
        try {
          const receipt = await client.getTransactionReceipt({ hash: swapHash })
          if (receipt) {
            if (!mountedRef.current) return // Q24: check again after async
            // Fallback detected tx confirmation
            if (receipt.status === 'success') {
              setStatus('success')
              updateSwapStatus({ txHash: swapHash, status: 'confirmed', wallet: address, chainId: broadcastChainIdRef.current })
              if (address) {
                trackWalletActivity(address, {
                  category: 'swap', action: 'swap_confirmed',
                  success: true, tx_hash: swapHash,
                  metadata: { detection: 'fallback_poll' },
                })
              }
            } else {
              setStatus('error')
              setErrorMessage('Transaction reverted on-chain. Try increasing slippage.')
              updateSwapStatus({ txHash: swapHash, status: 'failed', wallet: address, chainId: broadcastChainIdRef.current })
              if (address) {
                trackWalletActivity(address, {
                  category: 'swap', action: 'swap_failed',
                  success: false, error_code: 'reverted', tx_hash: swapHash,
                  error_msg: 'Transaction reverted on-chain',
                })
              }
            }
            if (fallbackTimerRef.current) {
              clearInterval(fallbackTimerRef.current)
              fallbackTimerRef.current = null
            }
          }
        } catch {
          // Receipt not available yet — keep polling
        }

        // Hard timeout: after 2 minutes, stop polling and show timeout message
        if (Date.now() - swapStartTimeRef.current > SWAP_TIMEOUT_MS) {
          console.warn('[TeraSwap] Swap timeout reached for', swapHash)
          setStatus('error')
          setErrorMessage(
            `Transaction sent but confirmation is taking too long. ` +
            `Check your wallet or Etherscan for tx: ${swapHash.slice(0, 10)}...`
          )
          if (address) {
            trackWalletActivity(address, {
              category: 'swap', action: 'swap_timeout',
              success: false, error_code: 'timeout', tx_hash: swapHash,
              duration_ms: SWAP_TIMEOUT_MS,
            })
          }
          if (fallbackTimerRef.current) {
            clearInterval(fallbackTimerRef.current)
            fallbackTimerRef.current = null
          }
        }
      }, FALLBACK_POLL_INTERVAL)
    }, FALLBACK_START_DELAY)

    return () => {
      clearTimeout(activateTimeout)
      if (fallbackTimerRef.current) {
        clearInterval(fallbackTimerRef.current)
        fallbackTimerRef.current = null
      }
    }
  }, [swapHash, status, chainId])

  useEffect(() => {
    if (sendError) {
      setStatus('error')
      const parsedErr = parseWagmiError(sendError)
      setErrorMessage(parsedErr)
      if (swapHash) updateSwapStatus({ txHash: swapHash, status: 'failed', wallet: address, chainId: broadcastChainIdRef.current })
      if (address) {
        const isRejected = sendError.message.toLowerCase().includes('user rejected') ||
          sendError.message.toLowerCase().includes('user denied')
        trackWalletActivity(address, {
          category: 'swap',
          action: isRejected ? 'swap_rejected' : 'swap_failed',
          token_in: tokenIn?.symbol, token_out: tokenOut?.symbol,
          success: false,
          error_code: isRejected ? 'user_rejected' : 'tx_error',
          error_msg: parsedErr.slice(0, 200),
          tx_hash: swapHash,
        })
      }
    }
  }, [sendError, swapHash, address])

  // Merge txHash from both flows
  const txHash = swapHash || txHashState
  const txChainId = sentChainId

  const reset = useCallback(() => {
    attemptRef.current++
    setStatus('idle')
    setErrorMessage(null)
    setCowOrderUid(null)
    setTxHashState(undefined)
    setSentChainId(undefined)
    setPriceGuardBlocked(false)
    setPriceGuardDeviation(null)
    setUnpricedAckRequired(false) // [feat/swap-price-tiers]
    unpricedAckRef.current = false
    setSimulationPassed(null)
    setSimulationSkipped(false)
    setPendingSwap(null)
    setPendingCowOrder(null) // [SPRINT-9U U1]
    setMevSurplusActualWei(null)
    setFallbackNotice(null)
    setRouteSwitch(null)
    setNoOtherRoute(false)
    setCowFailed(false)
    resetSend()
  }, [resetSend])

  return { status, txHash, txChainId, errorMessage, cowOrderUid, cowFailed, priceGuardBlocked, priceGuardDeviation, unpricedAckRequired, simulationPassed, simulationSkipped, fallbackNotice, routeSwitch, noOtherRoute, accepted, pendingSwap, pendingCowOrder, mevSurplusActualWei, execute, confirmSwap, refuseNewRoute, confirmCowOrder, reset }
}

function parseWagmiError(error: Error): string {
  const msg = error.message.toLowerCase()
  if (msg.includes('user rejected') || msg.includes('user denied'))
    return WALLET_DECLINED_TEXT
  if (msg.includes('insufficient funds'))
    return 'Insufficient ETH for gas fees.'
  if (msg.includes('execution reverted'))
    return 'Swap reverted on-chain: price may have moved. Try increasing slippage.'
  if (msg.includes('nonce'))
    return 'Nonce conflict. Reset your wallet nonce or wait a moment.'
  if (msg.includes('intrinsic gas too low') || msg.includes('gas too low'))
    return 'Gas estimate too low. Try again: the network may be congested.'
  if (msg.includes('replacement transaction underpriced'))
    return 'A pending transaction is blocking this swap. Speed it up or wait.'
  if (msg.includes('already known'))
    return 'This transaction was already submitted. Check your wallet.'
  if (msg.includes('timeout') || msg.includes('failed to fetch'))
    return 'Network error. Check your connection and try again.'
  return error.message.slice(0, 150)
}
