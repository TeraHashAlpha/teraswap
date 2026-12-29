/**
 * [goal 188 D] The checks of a new order, ONE definition for the two routes that create orders:
 *   POST /api/orders   (src/app/api/orders/route.ts): one order;
 *   POST /api/baskets  (src/app/api/baskets/route.ts): the three leg orders of a Split DCA basket, each through these.
 *
 * Moved here from POST /api/orders without a change of behaviour: the same checks in the same order, the same
 * dependency calls, the same answers (route.create-differential.test.ts posts 2 332 generated requests to that route and
 * compares every status, body and dependency call with the record origin/main 3db4a653 produced: 0 differences).
 *
 * Each check that refuses returns an OrderCheckFailure: the HTTP status and the exact body POST /api/orders answers, plus
 * a `rule` naming the check. POST /api/orders answers `body`; POST /api/baskets answers its own fixed words for the rule
 * (some of `body` carries text the caller sent, which the basket route never echoes).
 *
 * The comments are the route's, moved with the code (their line references are to the route as it was).
 */
import { recoverTypedDataAddress, zeroHash } from 'viem'
import {
  getOrderExecutor, getOrderExecutorDomain, MIN_ORDER_AMOUNT,
  getOrderExecutorV3, getOrderExecutorV3Domain,
  isWhitelistedRouter,
} from '@/lib/order-engine/config'
import { verifyRouterDataHash } from '@/lib/order-engine/canonical-route'
import { STOP_LOSS_DEFERRED_REASON, LIMIT_TP_CHAIN_ID } from '@/lib/order-engine/limit-launch'
import { ORDER_EIP712_TYPES, ORDER_V3_EIP712_TYPES, MAX_ORDER_SLIPPAGE_BPS } from '@/lib/order-engine/types'
import {
  computeOrderHash, normalizeOrderHashText, orderSignatureEncodings, canonicalOrderSignature, describeCallerText, callerTextDigest,
} from '@/lib/order-engine/order-hash'
import { getDcaMinChunkUsd } from '@/lib/order-engine/dca-custom'
import { checkTokenOnChain } from '@/lib/order-engine/token-on-chain'
import { classifyDcaFloor, floorAckCovers, type DcaFloorTier } from '@/lib/order-engine/dca-floor-tier'
import { getDcaFreezeState } from '@/lib/dca-freeze'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { NATIVE_ETH } from '@/lib/constants'
import { fetchDefiLlamaPrice } from '@/lib/defillama'
import { computeTokenAmountUsd, fetchErc20Decimals } from '@/lib/chainlink'
import { getChainConfig } from '@/lib/chains/registry'
import { DECIMALS_MIN, DECIMALS_MAX, DECIMALS_READ_TIMEOUT_MS, withAbortingDeadline } from '@/lib/token-decimals'

/** [A89 R2-3] The pre-insert signature lookup gives up after this long (fail closed: 503). */
export const SIGNATURE_LOOKUP_TIMEOUT_MS = 3_000

/** Every check that can refuse a new order, by name. */
export type OrderCheckRule =
  | 'address' | 'order_type' | 'price_condition' | 'native_input' | 'signature_missing' | 'signature_format'
  | 'amount_positive' | 'amount_minimum' | 'amount_format' | 'expiry_past' | 'expiry_too_far'
  | 'dca_interval' | 'dca_total' | 'dca_chunk' | 'dca_frozen' | 'same_tokens' | 'price_feed' | 'price_feed_required'
  | 'chain_id' | 'native_output' | 'slippage' | 'executor' | 'token_not_on_chain' | 'token_check_unavailable'
  | 'signature_mismatch' | 'signature_failed' | 'stop_loss_deferred' | 'limit_chain' | 'order_data_mismatch'
  | 'router_data_hash_required' | 'router_data_missing' | 'router_data_hash' | 'router_not_served'
  | 'floor_ack_required' | 'floor_ack_time' | 'decimals_unreadable' | 'decimals_mismatch' | 'unpriceable_output'
  | 'unpriceable_input_decimals' | 'unpriceable_both' | 'dust_input' | 'min_out_zero' | 'dust_min_out'
  | 'active_orders_limit' | 'lookup_unavailable' | 'exists'

export interface OrderCheckFailure {
  ok: false
  status: number
  /** The body POST /api/orders answers, exactly as before the move. */
  body: Record<string, unknown>
  rule: OrderCheckRule
}

const fail = (rule: OrderCheckRule, status: number, body: Record<string, unknown>): OrderCheckFailure =>
  ({ ok: false, status, body, rule })

// ── [A86 S-4/S-5] The stored order_data is BUILT by the server (used by POST only) ────────────────────────────────────
// The keeper builds the on-chain struct ONLY from order_data (executor.js "Use order_data directly") and decides v2/v3 by
// order_data.maxSlippageBps being present (executor-routing.js:25). order_data used to be the caller's copy, so a row could
// be stored active whose order_data was not the signed order (the contract then answers "Invalid signature"), and a
// v2-signed order whose copy carried maxSlippageBps was routed to V3. Now every signed field comes from the message the
// signer was recovered from, in the shapes the keeper's builder reads (getAddress / BigInt / Number):
//   address, bytes32  the signed text (viem validated it during recovery);
//   uint256           a decimal string of BigInt(value), the integer viem hashed (viem coerces with BigInt, toHex.js);
//   uint8, uint16     a number.
// The fields are those of the schema the signature was recovered under, so maxSlippageBps is there if and only if the
// route decided v3. From the caller's orderData only routerData is kept, and only when it hashes to the signed
// routerDataHash. No other key is stored (owner decision 2026-11-18: the token symbols/decimals some callers add are
// dropped; the keeper reads them only as fallbacks behind the row's own columns).
export type SignedOrderData = Record<string, string | number>
type OrderSchema = { readonly Order: readonly { readonly name: string; readonly type: string }[] }

function signedOrderData(types: OrderSchema, message: Record<string, unknown>): SignedOrderData {
  const out: SignedOrderData = {}
  for (const { name, type } of types.Order) {
    const value = message[name] as string | number | bigint | boolean
    if (type === 'address' || type === 'bytes32') out[name] = String(value)
    else if (type === 'uint256') out[name] = BigInt(value).toString()
    else out[name] = Number(BigInt(value)) // uint8, uint16
  }
  return out
}

/** order_data keys the differs line may name; any other caller key is only counted (its name is caller text). */
const ORDER_DATA_KEYS = [
  ...ORDER_V3_EIP712_TYPES.Order.map((f) => f.name),
  'routerData', 'tokenInSymbol', 'tokenOutSymbol', 'tokenInDecimals', 'tokenOutDecimals',
]
const ORDER_DATA_KEY_SET = new Set<string>(ORDER_DATA_KEYS)

/** [A86 S-4] The keys whose value in the caller's orderData is not the stored one (absent orderData: every key). */
function orderDataDifferences(caller: Record<string, unknown> | null, built: SignedOrderData) {
  const fields = new Set<string>()
  let otherKeys = 0
  if (!caller) {
    for (const key of Object.keys(built)) fields.add(key)
  } else {
    for (const key of Object.keys(caller)) {
      if (!ORDER_DATA_KEY_SET.has(key)) { otherKeys += 1; continue }
      if (!Object.hasOwn(built, key) || JSON.stringify(caller[key]) !== JSON.stringify(built[key])) fields.add(key)
    }
    for (const key of Object.keys(built)) if (!Object.hasOwn(caller, key)) fields.add(key)
  }
  return { fields: ORDER_DATA_KEYS.filter((k) => fields.has(k)), otherKeys }
}

// [CHORE-DCA-WETH-INPUT] Conditional order types whose INPUT must be an ERC-20 (never native ETH).
const CONDITIONAL_ORDER_TYPES = new Set(['limit', 'stop_loss', 'dca'])

// ── [SPRINT-P1B-SEC] Strict discriminator parsing (CodeQL: user-controlled bypass) ───────────
// The order type and price condition are the discriminators every policy gate in this route keys
// on (Stop-Loss deferral, DCA validation, the pinned-route requirement, the native-ETH gate).
// They previously reached those gates as RAW request strings, while the EIP-712 message derived
// its enums from the same strings through a LOSSY, silently-defaulting mapping:
//
//     orderTypeEnum = body.orderType === 'limit' ? 0 : body.orderType === 'stop_loss' ? 1 : 2
//     conditionEnum = body.priceCondition === 'above' ? 0 : 1
//
// Anything unrecognised fell through to DCA / BELOW instead of being rejected. That let a caller
// desync the POLICY view from the SIGNED view with nothing more than different casing — e.g.
// `priceCondition: 'BELOW'` failed the `=== 'below'` Stop-Loss gate while still encoding
// condition = 1 (BELOW) into the signed struct, producing a real, executable on-chain stop-loss
// that the deferral policy was supposed to refuse.
//
// These maps are total-with-rejection: an unknown value yields undefined and is refused up front,
// so the string→enum relation is bijective and the policy view can no longer disagree with the
// signed view. Map (not an object literal) so inherited keys like `constructor` cannot match.
const ORDER_TYPE_ENUM = new Map<string, 0 | 1 | 2>([['limit', 0], ['stop_loss', 1], ['dca', 2]])
const PRICE_CONDITION_ENUM = new Map<string, 0 | 1>([['above', 0], ['below', 1]])

/** Canonical enum values — the ONLY thing policy gates may branch on. */
const ORDER_TYPE_STOP_LOSS = 1
const ORDER_TYPE_DCA = 2
const CONDITION_BELOW = 1

/** Inverse maps, so the persisted row is derived from the enum rather than the raw request text. */
const ORDER_TYPE_LABEL = ['limit', 'stop_loss', 'dca'] as const
const PRICE_CONDITION_LABEL = ['above', 'below'] as const

export const ORDER_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const MAX_EXPIRY_DAYS = 90
/** [goal 188 C2] The order expiry limit in seconds: the one bound of the expiry check below, read by POST /api/baskets. */
export const MAX_ORDER_EXPIRY_S = MAX_EXPIRY_DAYS * 86400
/** [goal 188] Now, in whole unix seconds, as the expiry check reads it. */
export const unixSeconds = (ms: number = Date.now()): number => Math.floor(ms / 1000)
const MAX_ACTIVE_ORDERS = 20
// [API-02] MIN_ORDER_AMOUNT (= contract's 10_000) is now imported from order-engine/config.ts —
// [CHORE-DCA-PRELAUNCH-FIXES] single source of truth shared with the client pre-sign guard.

// [CHORE-EIP712-ORDER-TYPES-DEDUP] The Order schema is single-sourced from
// order-engine/types.ts (ORDER_EIP712_TYPES) — the SAME object the client
// signs with in useOrderEngine. It was previously re-declared inline here
// (byte-identical, proven by digest comparison at dedup time); a one-sided
// edit would have silently broken recoverTypedDataAddress with a 400
// "Signature mismatch". Schema + digest are locked by
// src/lib/order-engine/types.test.ts.

/** [goal 201 R1] The two tokens' decimals as the chain answered them, read once per request. */
export interface OrderDecimals { tokenIn: number; tokenOut: number }

/**
 * [goal 201 R1] Read both tokens' decimals on the order's chain. The request's own figures are only compared: one that
 * differs is refused, an omitted one is fine, and a token whose decimals cannot be read refuses the order.
 *
 * tokenOut keeps fetchErc20Decimals' own range, 1 to 30 (what a v3 order's output was already held to). tokenIn takes
 * 0 to 36, token-decimals.ts's range: its decimals were never a reason to refuse, and the Arbitrum catalog the panels
 * sell from holds a 0-decimals token (CAW).
 */
export async function readOrderDecimals(body: Record<string, any>, chainId: number): Promise<OrderCheckFailure | { ok: true; decimals: OrderDecimals }> {
  // [goal 204 S-1] Each read is aborted at token-decimals.ts's deadline: a hung one is a failed one, not a held request.
  const read = (token: string, bounds?: { min: number; max: number }) =>
    withAbortingDeadline((signal) => fetchErc20Decimals(token, chainId, bounds, signal), DECIMALS_READ_TIMEOUT_MS)
  const [tokenIn, tokenOut] = await Promise.all([
    read(body.tokenIn, { min: DECIMALS_MIN, max: DECIMALS_MAX }),
    read(body.tokenOut),
  ])
  const refusal = decimalsRefusal('tokenOut', body.tokenOutDecimals, tokenOut) ?? decimalsRefusal('tokenIn', body.tokenInDecimals, tokenIn)
  if (refusal) return refusal
  return { ok: true, decimals: { tokenIn: tokenIn!, tokenOut: tokenOut! } }
}

function decimalsRefusal(leg: 'tokenIn' | 'tokenOut', claimed: unknown, onChain: number | null): OrderCheckFailure | null {
  if (onChain === null) {
    return fail('decimals_unreadable', 422, {
      error: `Order value cannot be verified: could not read ${leg} decimals on-chain. Unpriceable v3 orders are blocked.`,
      unpriceable: true,
    })
  }
  if (claimed === undefined || claimed === null) return null
  // [goal 204 S-4] Only a number or a non-blank text can agree with the chain; converting an object can throw.
  const comparable = typeof claimed === 'number' || (typeof claimed === 'string' && claimed.trim() !== '')
  if (comparable && Number(claimed) === onChain) return null
  return fail('decimals_mismatch', 422, { error: `${leg}Decimals mismatch: client claimed ${claimWords(claimed, onChain)}, on-chain reports ${onChain}` })
}

/** The refused claim as the error names it: its text, unless it has none or reads like the chain's own figure ([18]). */
function claimWords(claimed: unknown, onChain: number): string {
  const unnamed = 'a value that is not a number'
  try {
    const text = `${claimed}`
    return text === String(onChain) ? unnamed : text
  } catch {
    return unnamed
  }
}

/** What the checks established about an order that passed them; the row and the stored order_data come from it. */
export interface CheckedOrder {
  chainId: number
  isV3Order: boolean
  orderTypeLabel: (typeof ORDER_TYPE_LABEL)[number]
  priceConditionLabel: (typeof PRICE_CONDITION_LABEL)[number]
  /** The server's hash of the signed order: the ONLY value ever stored in order_hash. */
  serverOrderHash: `0x${string}`
  /** The signed fields as they are stored in order_data. */
  signedData: SignedOrderData
  /** The caller's orderData.routerData, kept in order_data only when it hashes to the signed routerDataHash. */
  storedRouterData: unknown
  routerDataMatchesSigned: boolean
  floorTier: DcaFloorTier | null
  floorAckAt: string | null
  /**
   * [goal 188b S-1] The USD value of the signed minAmountOut as the v3 dust check below computed it (the lower of the
   * DefiLlama and Chainlink estimates); null when that check did not value it (a v2 order, or a tokenOut neither source
   * prices). POST /api/orders never reads it; POST /api/baskets caps a leg's floor with it (owner answer 2026-12-20).
   */
  minOutUsd: number | null
  /**
   * [goal 201 R1] Both tokens' on-chain decimals. Null when these checks did not read them: a v2 order (the accept table
   * refuses it before anything is stored) and a basket leg (its decimals are the server's token table's, create.ts).
   */
  decimals: OrderDecimals | null
}

export interface OrderCheckOptions {
  /**
   * [goal 188 D] A Split DCA leg: the "2-365 executions" rule does not apply (a leg's dcaTotal may be 1, the contract
   * needs more than 0); dcaTotal must still be a whole number of at least 1. POST /api/orders never sets this.
   */
  basketLeg?: boolean
}

/**
 * Steps 5 to 22 of POST /api/orders (audit 177 section 2), in the route's order: formats, the strict discriminators,
 * native-token refusals, amounts, expiry, the DCA rules and the freeze flag, the chain's executor, the token-on-chain
 * check, signature recovery and the server's order hash, the Stop-Loss deferral and the Limit/TP chain pin, orderData
 * against the signed fields, the pinned-route rules, floor-tier consent and the v3 dust floor.
 */
export async function checkNewOrder(body: Record<string, any>, opts: OrderCheckOptions = {}): Promise<OrderCheckFailure | { ok: true; checked: CheckedOrder }> {
  // Validate addresses
  for (const field of ['wallet', 'tokenIn', 'tokenOut', 'router'] as const) {
    if (!ORDER_ADDRESS_RE.test(body[field] ?? '')) {
      return fail('address', 400, { error: `Invalid ${field} address` })
    }
  }

  // ── [SPRINT-P1B-SEC] Parse the discriminators STRICTLY, before any gate reads them ────────
  // Everything downstream branches on these enums, never on the raw strings, so a request field
  // can no longer steer a policy decision away from what the signature will bind.
  if (typeof body.orderType !== 'string' || !ORDER_TYPE_ENUM.has(body.orderType)) {
    return fail('order_type', 400, { error: `Invalid orderType — must be one of: ${[...ORDER_TYPE_ENUM.keys()].join(', ')}` })
  }
  if (typeof body.priceCondition !== 'string' || !PRICE_CONDITION_ENUM.has(body.priceCondition)) {
    return fail('price_condition', 400, { error: `Invalid priceCondition — must be one of: ${[...PRICE_CONDITION_ENUM.keys()].join(', ')}` })
  }
  const orderTypeEnum = ORDER_TYPE_ENUM.get(body.orderType)!
  const conditionEnum = PRICE_CONDITION_ENUM.get(body.priceCondition)!
  // Canonical spellings, derived FROM the enum — never the caller's original casing.
  const orderTypeLabel = ORDER_TYPE_LABEL[orderTypeEnum]
  const priceConditionLabel = PRICE_CONDITION_LABEL[conditionEnum]

  // [CHORE-DCA-WETH-INPUT] Fail-closed: a conditional order's INPUT (spend token) must be an
  // ERC-20 (WETH), never native ETH. The OrderExecutor pulls tokenIn via Permit2/transferFrom,
  // which the native sentinel can't satisfy, so reject it here (case-insensitive — the sentinel
  // is EIP-55 mixed case). tokenOut may still be native ETH (the contract unwraps WETH→ETH on
  // delivery). Placed after the address loop (tokenIn is now a known-valid hex string) and before
  // any signature/DB work. Instant-swap is a different route and is unaffected.
  if (
    CONDITIONAL_ORDER_TYPES.has(orderTypeLabel) &&
    typeof body.tokenIn === 'string' &&
    body.tokenIn.toLowerCase() === NATIVE_ETH.toLowerCase()
  ) {
    return fail('native_input', 400, { error: 'Use WETH (not native ETH) as the order input' })
  }

  // codeql[js/user-controlled-bypass] — presence precondition only; the security decision is the
  // ECDSA recovery at the EIP-712 block below (recovered address must equal body.wallet).
  if (!body.signature || !body.orderHash) {
    return fail('signature_missing', 400, { error: 'Missing signature or orderHash' })
  }
  // [M-01] Validate signature format before passing to viem
  if (typeof body.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(body.signature)) {
    return fail('signature_format', 400, { error: 'Invalid signature format' })
  }
  // codeql[js/user-controlled-bypass] — amountIn is bound by the EIP-712 signature and re-enforced
  // on-chain (MIN_ORDER_AMOUNT / OrderTooSmall); this is a fast-fail, not the security boundary.
  if (!body.amountIn || body.amountIn === '0') {
    return fail('amount_positive', 400, { error: 'amountIn must be positive' })
  }

  // [API-02] Validate amountIn >= contract MIN_ORDER_AMOUNT
  try {
    if (BigInt(body.amountIn) < MIN_ORDER_AMOUNT) {
      return fail('amount_minimum', 400, { error: 'Order amount below minimum (10,000 wei)', minimum: '10000' })
    }
  } catch {
    return fail('amount_format', 400, { error: 'Invalid amountIn: must be a numeric string' })
  }

  // Validate expiry
  const now = unixSeconds()
  if (body.expiry <= now) {
    return fail('expiry_past', 400, { error: 'Expiry must be in the future' })
  }
  if (body.expiry > now + MAX_ORDER_EXPIRY_S) {
    return fail('expiry_too_far', 400, { error: `Expiry cannot exceed ${MAX_EXPIRY_DAYS} days` })
  }

  // Validate DCA fields
  // [SPRINT-P1B-SEC] Keyed on the canonical enum: a raw-string compare here let `orderType:'DCA'`
  // skip the interval/chunk minimums AND the freeze circuit-breaker while still encoding a real
  // DCA (enum 2) into the signed struct.
  if (orderTypeEnum === ORDER_TYPE_DCA) {
    if (!body.dcaInterval || body.dcaInterval < 60) {
      return fail('dca_interval', 400, { error: 'DCA interval must be ≥ 60s' })
    }
    if (opts.basketLeg) {
      // [goal 188 D] A leg: no 2-365 rule; at least one whole execution (the chunk division below needs it).
      if (typeof body.dcaTotal !== 'number' || !Number.isSafeInteger(body.dcaTotal) || body.dcaTotal < 1) {
        return fail('dca_total', 400, { error: 'DCA must have at least 1 execution' })
      }
    } else if (!body.dcaTotal || body.dcaTotal < 2 || body.dcaTotal > 365) {
      return fail('dca_total', 400, { error: 'DCA must have 2-365 executions' })
    }
    // [API-02] Validate individual DCA chunk >= MIN_ORDER_AMOUNT
    const chunkAmount = BigInt(body.amountIn) / BigInt(body.dcaTotal)
    if (chunkAmount < MIN_ORDER_AMOUNT) {
      return fail('dca_chunk', 400, {
        error: 'DCA chunk amount below minimum (10,000 wei). Increase total amount or reduce number of executions.',
        minimum: '10000',
        chunkAmount: chunkAmount.toString(),
      })
    }

    // [DCA-FREEZE] Circuit-breaker gate — ONLY for new DCA orders. When the
    // breaker is frozen we refuse to CREATE new DCA positions, but existing
    // orders are untouched (no update/delete here) and cancellation stays
    // available (the cancel route never reads this flag). Fail-open: any read
    // error ⇒ getDcaFreezeState() returns { frozen:false } and we proceed.
    // Non-DCA orders (limit/stop_loss) never reach this branch — byte-identical.
    const fz = await getDcaFreezeState()
    if (fz.frozen) {
      return fail('dca_frozen', 403, {
        error:
          'New DCA orders are temporarily paused' +
          (fz.reason ? ': ' + fz.reason : '') +
          '. Existing orders are unaffected and you can still cancel them.',
        frozen: true,
      })
    }
  }

  if (body.tokenIn.toLowerCase() === body.tokenOut.toLowerCase()) {
    return fail('same_tokens', 400, { error: 'tokenIn and tokenOut must differ' })
  }

  // Validate priceFeed — must be a valid address.
  // DCA orders may use address(0) to skip price condition (execute at any price on schedule).
  const ZERO_ADDR = '0x0000000000000000000000000000000000000000'
  // codeql[js/user-controlled-bypass] — format check on a signature-bound field; the binding
  // decision is the contract's own _checkPriceCondition (staleness, round integrity, feed config).
  if (!body.priceFeed || !body.priceFeed.startsWith('0x') || body.priceFeed.length !== 42) {
    return fail('price_feed', 400, { error: 'Invalid or missing Chainlink price feed address' })
  }
  // Non-DCA orders must have a real price feed (not zero address)
  if (orderTypeEnum !== ORDER_TYPE_DCA && body.priceFeed === ZERO_ADDR) {
    return fail('price_feed_required', 400, { error: 'Limit/Stop-Loss orders require a Chainlink price feed' })
  }

  // [CHORE-ORDER-API-CHAIN-AWARE] Derive the verification chain from the SIGNED order (body.chainId)
  // — the SAME chainId the frontend put in the EIP-712 domain when it signed (getOrderExecutorDomain
  // on the client). The server no longer reads process.env.CHAIN_ID for verification, so a single
  // deployment serves every wired chain. Validate it's an integer, then FAIL-CLOSED before any
  // signature verification when the chain has no real OrderExecutor (mirrors the cancel route's
  // body.chainId precedent in [id]/route.ts). The executor address is resolved server-side from the
  // allowlist (getOrderExecutor), NEVER from the body — a forged chainId either resolves to null
  // (400 here) or to a real executor whose domain the signature won't recover under ('Signature
  // mismatch'). Mainnet (chainId 1) is byte-identical: getOrderExecutorDomain(1) === the previous
  // hand-assembled domain field-for-field.
  const chainId = body.chainId
  if (typeof chainId !== 'number' || !Number.isInteger(chainId)) {
    return fail('chain_id', 400, { error: 'Invalid chainId' })
  }

  // [SPRINT-V3-P2 / ADR-013 §1] A v3 order is one the client signed with maxSlippageBps set
  // (the frontend only sets it once getOrderExecutorV3(chainId) is configured — see
  // useOrderEngine.ts). Server-side detection is INDEPENDENT of client intent: presence of a
  // numeric top-level body.maxSlippageBps is the sole discriminator, and everything downstream
  // (executor resolution, domain, typed-data schema, extra validation) branches on it. Never
  // trust the client's claim that this is/isn't v3 beyond this one typed field — the recovered
  // signer check below is what actually proves the order was signed under the claimed schema.
  // [A86 S-5] This is the ONLY place v3 is decided: the stored order_data carries maxSlippageBps if and only if this is
  // true (signedOrderData), so the keeper's presence test (executor-routing.js:25) reads this decision back.
  const isV3Order = typeof body.maxSlippageBps === 'number'

  // [FEAT-DCA-FLOOR-TIERS / Auditor L-01] A v3 DCA must carry the WRAPPED native as tokenOut, as
  // the official client signs it (DCAPanel.tsx:865). The classifier prices/looks up the signed
  // address verbatim, so the sentinel would classify as `unpriced` and consent to a pair the
  // user never saw. Rejected, deliberately NOT mapped to WETH server-side: the signed leg and the
  // classified leg must be the same address.
  if (
    isV3Order &&
    orderTypeEnum === ORDER_TYPE_DCA &&
    typeof body.tokenOut === 'string' &&
    body.tokenOut.toLowerCase() === NATIVE_ETH.toLowerCase()
  ) {
    return fail('native_output', 400, { error: 'Use WETH (not native ETH) as the DCA output' })
  }

  if (isV3Order) {
    // [ADR-013 §1/N3] Mirrors the contract's immutable MAX_ORDER_SLIPPAGE_BPS cap — reject
    // absent/zero/out-of-range before any signature work (closes I-01 off-chain).
    if (!Number.isFinite(body.maxSlippageBps) || body.maxSlippageBps <= 0 || body.maxSlippageBps > MAX_ORDER_SLIPPAGE_BPS) {
      return fail('slippage', 400, { error: `maxSlippageBps must be > 0 and <= ${MAX_ORDER_SLIPPAGE_BPS}` })
    }
  }

  // [SPRINT-V3-P2] Executor resolution branches on isV3Order — a v3 order on a chain with no
  // v3 executor configured is rejected here, fail-closed, exactly like the v2 unwired-chain
  // case below. A v2 order is completely unaffected (identical to before this sprint).
  const executorAddress = isV3Order ? getOrderExecutorV3(chainId) : getOrderExecutor(chainId)
  if (!executorAddress) {
    return fail('executor', 400, { error: `${isV3Order ? 'v3 c' : 'C'}onditional orders are not yet available on chain ${chainId}` })
  }
  // [fix/dca-chain-switch] A v3 DCA may only name tokens that exist on the ORDER'S chain. A stale
  // client once put Arbitrum's WETH/ARB in a Base request and the server classified, then accepted,
  // it. Known-map hits cost nothing; an unknown address needs code at it (eth_getCode on chainId,
  // cached 10 min). Before signature recovery so a refused order never reaches signing or insert;
  // the only RPC an unauthenticated caller can cause is one cached getCode per unknown address.
  // Native-sentinel rules are unchanged (checkTokenOnChain passes it; the WETH-only rule above
  // still rejects it as a DCA output).
  if (isV3Order && orderTypeEnum === ORDER_TYPE_DCA) {
    for (const leg of ['tokenIn', 'tokenOut'] as const) {
      const v = await checkTokenOnChain(chainId, body[leg])
      if (v.onChain === false) {
        return fail('token_not_on_chain', 400, { error: `${leg} is not a token on chain ${chainId}`, code: 'token_not_on_chain', leg, reason: v.reason })
      }
      if (v.onChain === null) {
        return fail('token_check_unavailable', 503, { error: `Cannot verify ${leg} on chain ${chainId} right now. Try again shortly.`, code: 'token_check_unavailable', leg })
      }
    }
  }

  // [fix/orders-server-side-order-hash, audit 2026-11-16 S-5] Set below from the typed data the signer
  // is recovered from; the ONLY value ever stored in order_hash. body.orderHash is compared, never stored.
  let serverOrderHash: `0x${string}`
  // [A86 S-4] The signed fields as they are stored in order_data (signedOrderData), set in the same block.
  let signedData: SignedOrderData
  {
    try {
      const domain = isV3Order ? getOrderExecutorV3Domain(chainId) : getOrderExecutorDomain(chainId)
      const types = isV3Order ? ORDER_V3_EIP712_TYPES : ORDER_EIP712_TYPES
      // [SPRINT-P1B-SEC] Enums come from the strict parse above — the same values every policy
      // gate uses. Previously re-derived here by a lossy mapping, which is what allowed the
      // policy view and the signed view to disagree.
      const message = {
        owner: body.wallet, tokenIn: body.tokenIn, tokenOut: body.tokenOut,
        amountIn: body.amountIn, minAmountOut: body.minAmountOut,
        // [ADR-013 §1] Only present in the v3 schema — omitted entirely for a v2 message so the
        // v2 typed-data encoding stays byte-identical to before this sprint.
        ...(isV3Order ? { maxSlippageBps: body.maxSlippageBps } : {}),
        orderType: orderTypeEnum, condition: conditionEnum,
        targetPrice: body.targetPrice, priceFeed: body.priceFeed,
        expiry: body.expiry, nonce: body.nonce, router: body.router,
        routerDataHash: body.routerDataHash ?? zeroHash,  // [C-01]
        dcaInterval: body.dcaInterval ?? 0, dcaTotal: body.dcaTotal ?? 1,
      }

      const recovered = await recoverTypedDataAddress({
        domain,
        types,
        primaryType: 'Order' as const,
        message,
        signature: body.signature as `0x${string}`,
      })
      if (recovered.toLowerCase() !== body.wallet.toLowerCase()) {
        return fail('signature_mismatch', 400, { error: 'Signature mismatch' })
      }
      // [S-5] The order hash, from the SAME `types` + `message` the signer was just recovered from:
      // EIP-712 hashStruct = the executor's getOrderHash(order) (V3 :1149, v2 :964), the key of
      // cancelledOrders / dcaExecutions and the OrderExecuted topic. The domain only enters the
      // digest recovery checked. Proven against the contracts in OrderHashDifferential.t.sol.
      serverOrderHash = computeOrderHash({ types, message })
      // [A86 S-4] The stored copy of the signed fields must hash to the same order. It does by construction (BigInt is
      // viem's own coercion); checked so a future encoding difference fails here, not as a row the keeper cannot execute.
      signedData = signedOrderData(types, message)
      if (computeOrderHash({ types, message: signedData }) !== serverOrderHash) {
        throw new Error('the signed fields could not be stored as signed')
      }
    } catch (err: unknown) {
      // [goal 143 §2 / A110 P-11] A fixed text: the recovery library's message stays in the server log.
      console.warn('[orders] signature check threw:', errorDetailForLog(err))
      return fail('signature_failed', 400, { error: 'Signature verification failed' })
    }
  }

  // ── [SPRINT-P1B / ADR-014] Stop-Loss is deferred to the v4 executor ──────────────────────
  // Owner decision 2026-07-22. Under ADR-014 option (a) the route is pinned at signing, so a
  // dislocated pool at trigger makes the fill revert and the order simply stays open. For a
  // Limit/TP that is an acceptable outcome; for a Stop-Loss "did not fill during a crash" IS
  // the loss — an inverted failure mode. SL therefore waits for v4.
  //
  // NOTE on the discriminator: the contract uses OrderType.STOP_LOSS (enum 1) for BOTH SL and
  // Take-Profit, so orderType alone cannot separate them. The condition can: a stop_loss order
  // triggering when price falls BELOW target is an SL; ABOVE is a Take-Profit.
  //
  // [SPRINT-P1B-SEC] Placed AFTER signature recovery and keyed on the ENUMS that were encoded
  // into the verified message — not on `body.orderType` / `body.priceCondition`. Recovery has
  // now proven the wallet signed a struct carrying exactly these enum values, so refusing on
  // them refuses the order that would actually execute on-chain. Deciding this from the raw
  // request strings (as it did before) allowed a casing desync — `priceCondition: 'BELOW'`
  // slipped past `=== 'below'` while still encoding condition = 1 into the signed struct.
  if (orderTypeEnum === ORDER_TYPE_STOP_LOSS && conditionEnum === CONDITION_BELOW) {
    return fail('stop_loss_deferred', 400, {
      error: STOP_LOSS_DEFERRED_REASON,
      detail:
        'A stop-loss needs a route that can still fill in a fast market. The current executor ' +
        'pins the route when you sign, which cannot be guaranteed to fill during a crash — so ' +
        'stop-loss orders are held back until the v4 executor ships. Take-Profit and Limit ' +
        'orders are unaffected.',
    })
  }

  // ── [feat/arbitrum-dca-gates] Limit / Take-Profit are Base-only, server-side too ─────────
  // `isLimitLive` (limit-launch.ts) pins chainId === LIMIT_TP_CHAIN_ID, but it is consulted only
  // by the panels; this route never asked. That was harmless while the v3 eligibility list held a
  // single chain, because the executor null-check above refused every other chain first. The
  // list is SHARED with DCA, so widening it for Arbitrum DCA would otherwise open non-DCA v3
  // creation on 42161 to a hand-crafted POST the UI never offers — a Limit/TP the keeper would
  // try to fill against an unconfigured oracle floor. Mirrors the pin, keyed on the VERIFIED
  // enum (same reason as the SL gate above); DCA is untouched and Base (8453) is byte-identical.
  if (isV3Order && orderTypeEnum !== ORDER_TYPE_DCA && chainId !== LIMIT_TP_CHAIN_ID) {
    return fail('limit_chain', 400, { error: `Limit/Take-Profit orders are not available on chain ${chainId}` })
  }

  // [Audit M-07] Cross-validate order_data blob against top-level fields
  // [A86 S-4] Kept as it was: what it refuses is still refused. The stored order_data no longer depends on it (it is
  // built from the verified message below); a difference it does not refuse is logged there by key name.
  if (body.orderData) {
    const od = body.orderData
    const mismatchFields: string[] = []
    if (od.owner?.toLowerCase() !== body.wallet?.toLowerCase()) mismatchFields.push('owner/wallet')
    if (od.tokenIn?.toLowerCase() !== body.tokenIn?.toLowerCase()) mismatchFields.push('tokenIn')
    if (od.tokenOut?.toLowerCase() !== body.tokenOut?.toLowerCase()) mismatchFields.push('tokenOut')
    if (String(od.amountIn) !== String(body.amountIn)) mismatchFields.push('amountIn')
    if (String(od.minAmountOut) !== String(body.minAmountOut)) mismatchFields.push('minAmountOut')
    if (od.router?.toLowerCase() !== body.router?.toLowerCase()) mismatchFields.push('router')
    // [SPRINT-V3-P2] Only checked for a v3 order — od.maxSlippageBps is absent entirely on v2.
    if (isV3Order && Number(od.maxSlippageBps) !== Number(body.maxSlippageBps)) mismatchFields.push('maxSlippageBps')
    // [SPRINT-P1B] The pinned calldata's hash must match the hash the user SIGNED. Checked
    // inside the M-07 block because it is the same class of guarantee: order_data must not be
    // able to disagree with the signed struct.
    //
    // Only for a REAL hash: ZeroHash is the DCA/legacy shape, where order_data legitimately
    // omits routerDataHash entirely (and `'0x00..00'` is a truthy string, so a bare truthiness
    // check here would false-positive on every such order).
    if (
      body.routerDataHash &&
      body.routerDataHash !== zeroHash &&
      od.routerDataHash?.toLowerCase() !== body.routerDataHash.toLowerCase()
    ) {
      mismatchFields.push('routerDataHash')
    }
    if (mismatchFields.length > 0) {
      return fail('order_data_mismatch', 400, { error: `order_data mismatch on fields: ${mismatchFields.join(', ')}` })
    }
  }

  // ── [SPRINT-P1B / ADR-014 (a)] Pinned-route integrity for non-DCA orders ─────────────────
  // Runs AFTER signature recovery on purpose: recovery has already proven the user signed
  // exactly `body.routerDataHash`, so verifying the stored calldata against it proves the
  // stored bytes are the ones that will satisfy the contract at :465. Doing this before
  // recovery would only compare two attacker-supplied values.
  //
  // The keeper replays these bytes verbatim and never rebuilds a route, so calldata that does
  // not match here would produce an order that can never fill. Reject at creation instead.
  // Scoped to v3 when it shipped; [goal 150b R5.1, goal 150c R2-1(a)] the hash and stored-route checks now hold for
  // v2 non-DCA orders too (below), the router check stays v3-only.
  // [A86 S-4] Straight-line, so the hash check below runs ONCE for every order: a pinned (v3 non-DCA) order is refused
  // on it exactly as before (same checks, same order, same answers); for every order, the stored order_data keeps the
  // caller's routerData only when it holds (routerDataMatchesSigned, used where order_data is built).
  const pinnedOrder = isV3Order && orderTypeEnum !== ORDER_TYPE_DCA
  const storedRouterData = body.orderData?.routerData

  // [goal 150b R5.1 / A114 S-5] A v2 order that is not DCA and signed a ZERO routerDataHash can never execute either:
  // the v2 executor reverts RouterDataMismatch for it (TeraSwapOrderExecutor.sol:420), and the keeper refuses to send
  // it. It used to be stored (the checks below are v3-only) and then reached the keeper every cycle. Refused here with
  // the same answer as the v3 one (its parenthesis names v3's revert; the UI never signs such a v2 order).
  const nonDcaV2 = !isV3Order && orderTypeEnum !== ORDER_TYPE_DCA
  // codeql[js/user-controlled-bypass] — routerDataHash is part of the EIP-712 message just
  // verified, so this reads a signature-bound value; the contract re-enforces RouterDataRequired.
  if ((pinnedOrder || nonDcaV2) && (!body.routerDataHash || body.routerDataHash === zeroHash)) {
    return fail('router_data_hash_required', 400, {
      error:
        'Non-DCA orders must commit to a real routerDataHash — the executor rejects ZeroHash ' +
        '(RouterDataRequired), so such an order could never execute.',
    })
  }
  // [goal 150c R2-1(a) / audit A114b] The two checks of the stored route below now hold for EVERY non-DCA order, v2 as
  // well as v3: the keeper replays the stored bytes for any non-DCA order (pinned-route.js resolvePinnedRouterData)
  // and never builds one, so a v2 order with a real hash and no stored routerData, or one that does not hash to it,
  // could never execute (A114b: such orders were accepted, 201). Same checks, same order, same answers as v3's; the
  // router check after them stays v3-only.
  const nonDcaOrder = pinnedOrder || nonDcaV2
  // codeql[js/user-controlled-bypass] — presence precondition for the cryptographic check on the
  // next lines: verifyRouterDataHash compares these unsigned bytes against the SIGNED hash.
  if (nonDcaOrder && !storedRouterData) {
    return fail('router_data_missing', 400, { error: 'Non-DCA orders must include the pinned calldata in orderData.routerData' })
  }
  // signedData.routerDataHash is the signed text: for a non-DCA order it is body.routerDataHash (non-zero, checked above).
  const routerDataMatchesSigned = typeof storedRouterData === 'string' &&
    verifyRouterDataHash(storedRouterData as `0x${string}`, signedData.routerDataHash as `0x${string}`)
  if (nonDcaOrder && !routerDataMatchesSigned) {
    return fail('router_data_hash', 400, { error: 'orderData.routerData does not hash to the signed routerDataHash' })
  }
  if (pinnedOrder) {
    // The committed router must be one this chain actually serves. Never widens the executor's
    // on-chain whitelist — it only refuses a router we could not execute against.
    if (!isWhitelistedRouter(chainId, body.router)) {
      return fail('router_not_served', 400, { error: `Router ${body.router} is not served on chain ${chainId}` })
    }
  }

  // [SPRINT-V3-P2 / ADR-013 §1, I-01+L-01 off-chain closure] USD dust floor for v3 orders only
  // — v2's minAmountOut is meaningless (always '1', the on-chain clamp made it a no-op), so
  // there is nothing to dust-check there. A v3 order's minAmountOut is the SIGNED absolute
  // floor the contract enforces verbatim on no-feed pairs — a dust-sized signed min is exactly
  // as unprotective as the old 1-wei clamp, so reject it here rather than let it reach the
  // contract. Prices the tokenOut leg (DefiLlama + server Chainlink, same plumbing /api/swap's
  // >$10k gate uses); unpriceable on BOTH sources fails CLOSED (mirrors that gate's posture) —
  // never trust the client's own derivation.
  //
  // [SPRINT-V3-P3 / M-01] The decimals used to convert body.minAmountOut into a human token
  // amount MUST come from the chain, never from body.tokenOutDecimals: a client that inflates
  // (or deflates) its claimed decimals shifts the computed USD value by a power of 10 and can
  // make a genuinely-dust minAmountOut look economically meaningful (or vice versa) to this
  // gate — the exact bypass the audit flagged. fetchErc20Decimals reads decimals() on-chain via
  // RPC; a client value that disagrees is a malformed/malicious order, rejected outright (422),
  // not silently corrected or merely warned about. If the on-chain read itself fails, the floor
  // cannot be computed with any authority at all — fail closed exactly like the unpriceable
  // branch below (never fall back to the untrusted client figure).
  // ── [FEAT-DCA-FLOOR-TIERS] Informed consent for a DCA the contract cannot fully floor ──────
  // Owner decision 2026-10-11: DCA works for ANY token; the browser's hard block became consent.
  // The SERVER is the authority: it classifies the pair itself (never from the body) and the
  // body must carry an acknowledgement of that tier OR A STRONGER one (floorAckCovers; owner
  // decision 2026-10-11 — the browser may see a price source as down when the server does not);
  // the SERVER's tier is what gets recorded, never the acked one. Runs after signature recovery so an
  // unauthenticated caller cannot make this route spend RPC / price-API calls. Any lookup failure
  // classifies as `unpriced` (the strongest warning), so a degraded dependency can only ask for
  // MORE consent. Scoped to v3 DCA; Limit/TP/SL and the v2 path are untouched.
  let floorTier: DcaFloorTier | null = null
  let floorAckAt: string | null = null
  if (isV3Order && orderTypeEnum === ORDER_TYPE_DCA) {
    floorTier = await classifyDcaFloor({ chainId, tokenIn: body.tokenIn, tokenOut: body.tokenOut })
    if (floorTier !== 'onchain-feed') {
      const ack = body.floorAck
      if (!ack || typeof ack !== 'object' || !floorAckCovers(ack.tier, floorTier)) {
        return fail('floor_ack_required', 409, {
          error: `Acknowledgement required: this pair is "${floorTier}". Resubmit with floorAck.tier = "${floorTier}".`,
          requiredTier: floorTier,
        })
      }
      const ackMs = typeof ack.acknowledgedAt === 'string' ? Date.parse(ack.acknowledgedAt) : NaN
      const now = Date.now()
      if (!Number.isFinite(ackMs) || ackMs > now + 5 * 60_000 || ackMs < now - 24 * 3_600_000) {
        return fail('floor_ack_time', 400, { error: 'floorAck.acknowledgedAt must be an ISO timestamp from the last 24 hours', requiredTier: floorTier })
      }
      floorAckAt = new Date(ackMs).toISOString()
    }
  }

  // [goal 188b S-1] The value the dust check gives the signed floor, handed back to the caller (no answer depends on it).
  let signedFloorUsd: number | null = null
  let decimals: OrderDecimals | null = null
  if (isV3Order) {
    const dustFloorUsd = getDcaMinChunkUsd()
    const llamaChain = (() => {
      try { return getChainConfig(chainId).slug } catch { return 'ethereum' }
    })()

    // [goal 201 R1] One read of both tokens, used by every figure below and stored. A basket leg keeps its own path: the
    // tokenOut read only (its stored decimals are the server's token table's, and create.ts checked the claims against it).
    let onChainDecimals: number
    if (opts.basketLeg) {
      const outDecimals = await fetchErc20Decimals(body.tokenOut, chainId).catch(() => null)
      const refusal = decimalsRefusal('tokenOut', body.tokenOutDecimals, outDecimals)
      if (refusal) return refusal
      onChainDecimals = outDecimals!
    } else {
      const read = await readOrderDecimals(body, chainId)
      if (!read.ok) return read
      decimals = read.decimals
      onChainDecimals = decimals.tokenOut
    }

    let minOutUsd: number | null = null
    try {
      const [llama, link] = await Promise.all([
        fetchDefiLlamaPrice(body.tokenOut, llamaChain).catch(() => null),
        computeTokenAmountUsd(body.tokenOut, String(body.minAmountOut), chainId, decimals?.tokenOut).catch(() => null),
      ])
      // [M-01] onChainDecimals — the RPC-verified value — not the client-supplied figure.
      const minOutFloat = Number(body.minAmountOut) / 10 ** onChainDecimals
      const candidates = [
        llama && Number.isFinite(minOutFloat) ? minOutFloat * llama.price : null,
        link?.usd ?? null,
      ].filter((v): v is number => v != null && Number.isFinite(v) && v >= 0)
      // [M-01] min-combine: the floor gate must be the HARDEST of the two independent
      // estimates to pass, not the easiest — max() let a manipulated/optimistic single leg
      // wave a dust order through whenever the other leg happened to price it generously.
      if (candidates.length > 0) minOutUsd = Math.min(...candidates)
    } catch {
      // Each leg already degrades to null individually; a wholesale failure leaves minOutUsd
      // null and the fail-CLOSED branch below fires.
    }

    if (minOutUsd === null) {
      // ── [FIX-DCA-NOFEED-CONSENT] No-feed OUTPUT — value the INPUT instead ──────────────
      // Owner decision 2026-07-23: a no-price-feed output token (e.g. ETHFI) no longer hard
      // blocks a DCA. Scoped to DCA only (orderType===dca) — Limit/TP behavior for an
      // unpriceable output is UNCHANGED (still blocked below), since the owner's decision was
      // framed specifically around DCA and this repo has not separately reviewed relaxing it
      // for the trigger-condition order types.
      //
      // The per-CHUNK input (never the whole-order total) is what actually changes hands each
      // fill, so that is what must clear the dust floor — WETH/USDC (the only DCA inputs today)
      // are always feed-covered, so this leg is expected to price in the overwhelming majority
      // of cases; the "both no-feed" branch below exists only for a theoretical future input.
      if (orderTypeEnum !== ORDER_TYPE_DCA) {
        return fail('unpriceable_output', 422, {
          error: 'Order value cannot be verified: no price coverage (DefiLlama or Chainlink) for the output token. Unpriceable v3 orders are blocked.',
          unpriceable: true,
        })
      }

      const dcaTotalForChunk = Number(body.dcaTotal) > 0 ? BigInt(body.dcaTotal) : 1n
      const perChunkInputRaw = BigInt(body.amountIn) / dcaTotalForChunk

      // [goal 201 R1] The value read above. Outside 1 to 30 it still refuses here, as it did when it was read here.
      const onChainInputDecimals = decimals
        ? (decimals.tokenIn >= 1 && decimals.tokenIn <= 30 ? decimals.tokenIn : null)
        : await fetchErc20Decimals(body.tokenIn, chainId).catch(() => null)
      if (onChainInputDecimals === null) {
        return fail('unpriceable_input_decimals', 422, {
          error: 'Order value cannot be verified: could not read tokenIn decimals on-chain, and the output token has no price coverage. Unpriceable v3 orders are blocked.',
          unpriceable: true,
        })
      }

      let inputUsd: number | null = null
      try {
        const [llamaIn, linkIn] = await Promise.all([
          fetchDefiLlamaPrice(body.tokenIn, llamaChain).catch(() => null),
          computeTokenAmountUsd(body.tokenIn, perChunkInputRaw.toString(), chainId, decimals?.tokenIn).catch(() => null),
        ])
        const perChunkInputFloat = Number(perChunkInputRaw) / 10 ** onChainInputDecimals
        const inputCandidates = [
          llamaIn && Number.isFinite(perChunkInputFloat) ? perChunkInputFloat * llamaIn.price : null,
          linkIn?.usd ?? null,
        ].filter((v): v is number => v != null && Number.isFinite(v) && v >= 0)
        if (inputCandidates.length > 0) inputUsd = Math.min(...inputCandidates)
      } catch {
        // Falls through to the null (unpriceable) branch below, same posture as the output leg.
      }

      if (inputUsd === null) {
        // Neither leg can be assessed — the rare "both no-feed" case. Block clearly.
        return fail('unpriceable_both', 422, {
          error: 'Order value cannot be verified: neither the output token nor the input token has price coverage (DefiLlama or Chainlink). Unpriceable v3 orders are blocked.',
          unpriceable: true,
        })
      }
      if (inputUsd < dustFloorUsd) {
        return fail('dust_input', 400, {
          error: `The input amount per buy is below the $${dustFloorUsd} minimum ($${inputUsd.toFixed(4)}) — the order must be economically meaningful, not dust.`,
          minimumUsd: dustFloorUsd,
        })
      }
      // [FIX-DCA-NOFEED-CONSENT] The output can't be USD-valued, so the ONE thing we can and
      // MUST still verify is that the signed minAmountOut is a real, non-zero floor — never
      // the 1-wei/zero no-op the v2 clamp used to permit. This does not (and cannot) prove the
      // value is "quote-derived", only that it is not degenerate; the on-chain
      // max(oracleFloor, minAmountOut) check remains the terminal backstop regardless.
      if (BigInt(body.minAmountOut) <= 0n) {
        return fail('min_out_zero', 400, { error: 'minAmountOut must be a real, non-zero signed floor for a no-feed output token.' })
      }
      // Allowed: input-side value clears the dust floor and the signed min is non-degenerate.
      // The frontend is responsible for having shown the no-feed consent modal before this
      // request was ever sent (see DCAPanel + NoFeedConsentModal) — the API cannot verify
      // "did the user see the modal" and does not attempt to; it only enforces the bounds.
    } else if (minOutUsd < dustFloorUsd) {
      return fail('dust_min_out', 400, {
        error: `minAmountOut is below the $${dustFloorUsd} minimum ($${minOutUsd.toFixed(4)}) — the signed floor must be economically meaningful, not dust.`,
        minimumUsd: dustFloorUsd,
      })
    }
    signedFloorUsd = minOutUsd
  }

  return {
    ok: true,
    checked: {
      chainId, isV3Order, orderTypeLabel, priceConditionLabel, serverOrderHash: serverOrderHash!, signedData: signedData!,
      storedRouterData, routerDataMatchesSigned, floorTier, floorAckAt, minOutUsd: signedFloorUsd,
      decimals,
    },
  }
}

/** The one database call of step 23. supabase-js's client satisfies it. */
export interface ActiveOrdersDb {
  rpc(fn: 'check_order_rate_limit', args: { p_wallet: string; p_max_orders: number; p_window_minutes: number }): PromiseLike<{ data: unknown }>
}

/**
 * Step 23: at most MAX_ACTIVE_ORDERS active orders per wallet created in the last hour (check_order_rate_limit, whose
 * errors were never refused: a missing answer lets the order through, as before). `adding` orders are counted together:
 * the function answers "fewer than p_max_orders", so `adding` orders fit when fewer than MAX_ACTIVE_ORDERS − (adding − 1)
 * are there. POST /api/orders adds 1 (p_max_orders 20, as before); a basket adds its three legs.
 */
export async function checkActiveOrderLimit(db: ActiveOrdersDb, wallet: string, adding = 1): Promise<OrderCheckFailure | null> {
  // Rate limiting
  const { data: canCreate } = await db.rpc('check_order_rate_limit', {
    p_wallet: wallet.toLowerCase(),
    p_max_orders: MAX_ACTIVE_ORDERS - (adding - 1),
    p_window_minutes: 60,
  })
  if (canCreate === false) {
    return fail('active_orders_limit', 429, { error: 'Rate limit exceeded' })
  }
  return null
}

export type OrderOutcome = 'stored' | 'exists' | 'error'

/** Step 24: what the row stores (the canonical signature, the order_data built from the signed fields) and the log line. */
export interface PreparedOrder {
  /** The 4 texts of this signature that recover the same signer. */
  signatureTexts: string[]
  storedSignature: string
  orderData: SignedOrderData
  /** Writes the observe-mode lines (hash text, order_data differences) once the request's outcome is known. */
  logOutcome: (outcome: OrderOutcome) => void
}

export function prepareOrder(body: Record<string, any>, checked: CheckedOrder): PreparedOrder {
  const { chainId, isV3Order, orderTypeLabel, serverOrderHash, signedData, storedRouterData, routerDataMatchesSigned } = checked
  // [fix/orders-server-side-order-hash, audit 2026-11-16 S-5] OBSERVE mode. A caller whose orderHash
  // text is not the server's hash (compared after lower-casing and one leading 0x) is NOT refused in
  // this release: the row is stored under the server's hash, one structured line is logged, and the
  // answer is the same as for a matching text. How to switch to reject later:
  // docs/feedback/fix-orders-server-side-order-hash.md.
  // [A86 S-7] The line is written once the request's outcome is known (stored / exists / error), so it never
  // names a row this request did not store: `serverHash` is the hash of the signed order, `outcome` says what
  // happened to it. It never carries the signature or the wallet.
  // [A95 S-1] Nor any text the caller sent: the caller's orderHash appears only as its SHAPE (<hash-shaped> /
  // <string len N> / <type T>) and, [A98 R2-1] only for 0x + 64 hex (a short text's digest can be reversed), the first 16 hex
  // of its keccak256, to match two lines about one text. A text that mixes signature hex with other hex has the shape of a
  // hash, so no rule about which hex "belongs to the signature" can be complete (A89 R2-1 had one); the line carries none of it.
  // [A86 S-3] The 4 texts of this signature that recover the same signer (v 27/28 or 0/1, s or its twin n − s).
  const signatureTexts = orderSignatureEncodings(body.signature) ?? [body.signature.toLowerCase()]
  // [A95 S-2] What the row stores: the one text of this signature the executors accept (v 27/28, low s, lower case, 0x).
  // Recovery above accepted whichever of the 4 texts the caller sent (viem takes v 0/1 and the high-s twin), but the
  // executors' ECDSA.recover refuses those: a row holding one could never execute. Same signer, same hash. Every check
  // has run on the text as sent; nothing accepted before is refused. (Always non-null here: recovery succeeded on a
  // 130-hex text with v 0/1/27/28; the fallback keeps the text as sent rather than refuse.)
  const storedSignature = canonicalOrderSignature(body.signature) ?? body.signature
  const callerHashMismatch = normalizeOrderHashText(body.orderHash) !== serverOrderHash
  const logHashMismatch = (outcome: OrderOutcome) => {
    if (!callerHashMismatch) return
    console.warn(JSON.stringify({
      event: 'orders_order_hash_mismatch',
      mode: 'observe',
      outcome,
      chainId,
      version: isV3Order ? 3 : 2,
      orderType: orderTypeLabel,
      serverHash: serverOrderHash,
      callerHash: describeCallerText(body.orderHash),
      callerHashDigest: callerTextDigest(body.orderHash),
    }))
  }

  // [A86 S-4/S-5] The order_data this row stores: the signed fields (signedData, from the verified message), plus the
  // caller's routerData only when it hashes to the SIGNED routerDataHash (routerDataMatchesSigned: the one check of the
  // pinned-route block above, which refuses on it for a v3 non-DCA order; for every other order a routerData that fails
  // it is dropped, never refused). A caller orderData that differs is not refused (the request is answered as before):
  // one line names the keys.
  const callerOrderData = body.orderData && typeof body.orderData === 'object' && !Array.isArray(body.orderData)
    ? (body.orderData as Record<string, unknown>)
    : null
  const orderData: SignedOrderData = {
    ...signedData,
    ...(routerDataMatchesSigned ? { routerData: storedRouterData as string } : {}),
  }
  const orderDataDiff = orderDataDifferences(callerOrderData, orderData)
  const logOrderDataDiffers = (outcome: OrderOutcome) => {
    if (orderDataDiff.fields.length === 0 && orderDataDiff.otherKeys === 0) return
    console.warn(JSON.stringify({
      event: 'orders_order_data_differs',
      outcome,
      chainId,
      version: isV3Order ? 3 : 2,
      orderType: orderTypeLabel,
      serverHash: serverOrderHash,
      fields: orderDataDiff.fields,
      otherKeys: orderDataDiff.otherKeys,
    }))
  }
  const logOutcome = (outcome: OrderOutcome) => {
    logHashMismatch(outcome)
    logOrderDataDiffers(outcome)
  }
  return { signatureTexts, storedSignature, orderData, logOutcome }
}

/** The one read of step 25. supabase-js's client satisfies it. */
export interface SignatureLookupDb {
  from(table: 'orders'): {
    select(columns: 'id'): {
      eq(column: 'wallet', value: string): {
        or(filter: string): {
          limit(n: number): { abortSignal(signal: AbortSignal): PromiseLike<{ data: unknown[] | null; error: unknown }> }
        }
      }
    }
  }
}

/**
 * Step 25: is a row with one of this signature's texts already stored for this wallet? 'error' when the lookup cannot
 * answer (the caller fails closed, 503).
 */
export async function findOrderBySignature(db: SignatureLookupDb, wallet: string, signatureTexts: string[]): Promise<'none' | 'exists' | 'error'> {
  // [A86 S-3] One signed order is stored once, whatever order_hash text an older row carries. Rows written before
  // PR #708 kept the caller's text (a UUID, upper case, 0X, no prefix, another hash), so unique_order_hash cannot see
  // them; their signature column can. Any row whose signature is one of the 4 texts that recover the same signer is
  // this order: 409, nothing written. Each text is compared case-insensitively and exactly: it is 0x + 130 hex (checked
  // above, and rebuilt from the parsed bytes), so no LIKE/PostgREST pattern character (% _ *) reaches the filter.
  // [A89 R2-4] Scoped to this wallet (recovery proved message.owner = body.wallet signed it, so a row holding this
  // signature has this owner): the lookup uses idx_orders_wallet instead of scanning the table. Every stored wallet is
  // lower case (orders_normalize_wallet trigger, schema.sql:270-287).
  // [A89 R2-3] At most SIGNATURE_LOOKUP_TIMEOUT_MS, retries included (postgrest-js stops retrying once the signal has
  // fired). Fail closed if the lookup cannot answer in time.
  const sameSignature = signatureTexts.map((text) => `signature.ilike.${text}`).join(',')
  const existing = await db
    .from('orders')
    .select('id')
    .eq('wallet', wallet.toLowerCase())
    .or(sameSignature)
    .limit(1)
    .abortSignal(AbortSignal.timeout(SIGNATURE_LOOKUP_TIMEOUT_MS))
  if (existing.error) return 'error'
  if ((existing.data ?? []).length > 0) return 'exists'
  return 'none'
}

/**
 * Step 26: the row of a new order (no basket_id: POST /api/orders never writes one; POST /api/baskets adds it). Every
 * column but status is written by create_order_within_ceilings from this row (and by create_basket_within_ceilings for a
 * leg). [goal 201 R1] `decimals` is the server's, never the request's: the chain's for POST /api/orders, the token table's for a
 * leg. The keeper's price floor and dollar cap read them.
 */
export function orderRow(body: Record<string, any>, checked: CheckedOrder, prepared: PreparedOrder, decimals: OrderDecimals): Record<string, unknown> {
  const { chainId, orderTypeLabel, priceConditionLabel, serverOrderHash, floorTier, floorAckAt } = checked
  return {
      wallet: body.wallet.toLowerCase(),
      order_type: orderTypeLabel,
      token_in: body.tokenIn.toLowerCase(),
      token_in_symbol: body.tokenInSymbol,
      token_out: body.tokenOut.toLowerCase(),
      token_out_symbol: body.tokenOutSymbol,
      amount_in: body.amountIn,
      min_amount_out: body.minAmountOut,
      target_price: body.targetPrice,
      price_feed: body.priceFeed?.toLowerCase() || '',
      price_condition: priceConditionLabel,
      expiry: body.expiry,
      nonce: body.nonce,
      signature: prepared.storedSignature,
      // [S-5] The server's hash of the signed order, never body.orderHash. A row written by this code carries that
      // hash, so unique_order_hash refuses a second row for it whatever text is sent; a row written before PR #708
      // may carry other text, and the signature lookup above is what refuses a second row for it [A86 S-3].
      order_hash: serverOrderHash,
      dca_interval: body.dcaInterval ?? 0,
      dca_total: body.dcaTotal ?? 1,
      router: body.router.toLowerCase(),
      // [A86 S-4/S-5] Built above from the verified message, never the caller's copy.
      order_data: prepared.orderData,
      token_in_decimals: decimals.tokenIn,
      token_out_decimals: decimals.tokenOut,
      // [CHORE-ORDER-API-CHAIN-AWARE] Persist the VERIFIED signed chainId (not process.env.CHAIN_ID)
      // so a Base order stores chain_id=8453 and mainnet stores chain_id=1 (= today's DEFAULT,
      // byte-identical). The keeper scopes its active-orders query by this column per chain.
      chain_id: chainId,
      // [FEAT-DCA-FLOOR-TIERS] Only for a consent-requiring DCA, so every other insert is
      // byte-identical (and unaffected if the nullable columns are not yet migrated).
      ...(floorTier !== null && floorTier !== 'onchain-feed'
        ? { floor_tier: floorTier, floor_ack_at: floorAckAt }
        : {}),
      // The function writes 'active' whatever this says; kept so the row reads as it always did.
      status: 'active',
  }
}
