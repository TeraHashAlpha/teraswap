/**
 * [goal 188 A.3, B to F] POST /api/baskets after its route's own gates (the flag, the rate limit, the body cap, the
 * pinned chain): a Split DCA basket and its three signed leg orders, all or none.
 *
 *   A.3  the chain capable (readBasketCapability: true AND a fresh stamp), the DCA freeze flag (the read POST /api/orders
 *        uses, fail-open as there), a v3 executor configured for the chain;
 *   B    the body: known keys only, every address lower case 0x + 40 hex after normalising (mixed case must be its
 *        EIP-55 checksum);
 *   C    what the server decides from the parameters (tokenIn, capital, split, cadence, cycles, legs, stable leg and band,
 *        t0, first buy) and the three orders it derives from them; each signed order must equal it field by field (C.8);
 *        [goal 188b S-1] every OTHER signed field too, as a single-token DCA v3 order on the chain signs it today: the
 *        zero routerDataHash and no routerData, the zero priceFeed, targetPrice 0, condition 'above', the chain's default
 *        router (getDefaultRouter, the one the DCA forms sign), maxSlippageBps a whole number within the v3 limits and
 *        the same on the three legs; and, after D, a signed floor (minAmountOut) worth no more than the USDC the leg
 *        spends (owner answer 2026-12-20: there is no single signed value to pin, the site derives it from live prices);
 *   D    every check of an ordinary v3 DCA order, per leg, through the SAME functions POST /api/orders calls
 *        (order-create-checks.ts) with `basketLeg` (no 2-365 rule); the 20-active-orders limit for the three together;
 *        one signature lookup for the three; the client's orderHash must be the server's hash, in lower case;
 *   E    one call of create_basket_within_ceilings (store.ts): the only write;
 *   F    201 with the stored basket (view.ts), never a signature or order_data.
 * Every refusal is fixed words with a field's NAME at most (BASKET_WORDS, LEG_CHECK_WORDS): no value the client sent,
 * no database or vendor text.
 */
import { isAddress, zeroAddress, zeroHash } from 'viem'
import { getDcaFreezeState } from '@/lib/dca-freeze'
import { getDefaultRouter, getOrderExecutorV3 } from '@/lib/order-engine/config'
import { MAX_ORDER_SLIPPAGE_BPS } from '@/lib/order-engine/types'
import {
  MAX_ORDER_EXPIRY_S,
  checkActiveOrderLimit,
  checkNewOrder,
  findOrderBySignature,
  orderRow,
  prepareOrder,
  unixSeconds,
  type ActiveOrdersDb,
  type CheckedOrder,
  type OrderCheckFailure,
  type OrderCheckRule,
  type OrderOutcome,
  type PreparedOrder,
  type SignatureLookupDb,
} from '@/lib/order-engine/order-create-checks'
import { TRUSTED_POOL_FULL_MESSAGE, UNTRUSTED_POOL_FULL_MESSAGE, type OrdersRpcDb } from '@/lib/order-engine/order-ceilings'
import { classifyNewOrder, type TrustRegistry } from '@/lib/order-engine/trust-class'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { readBasketCapability } from './capability'
import { readBasketTokens, type BasketLeg, type BasketTokens } from './legs'
import {
  BAND_DEFAULT_BPS,
  BAND_WARNING_BPS,
  CADENCES_S,
  LEG_COUNT,
  MIN_CYCLES,
  MIN_FILL_USD,
  PEG_BY_SYMBOL,
  RULE9_DEFAULT_MODE,
  RULE9_DEFAULT_THRESHOLD_BPS,
  SPLITS,
  chooseN,
  dcaIntervalOf,
  legAmounts,
  legExpiry,
  type FirstBuy,
  type Split,
} from './params'
import { createBasketWithinCeilings } from './store'
import { basketView } from './view'

export interface BasketAnswer {
  status: number
  body: Record<string, unknown>
}
const answer = (status: number, body: Record<string, unknown>): BasketAnswer => ({ status, body })

/** The words of every refusal of the basket itself (the table in the branch's FEEDBACK is built from these). */
export const BASKET_WORDS = {
  notAvailable: 'Split DCA is not available',
  paused: 'Split DCA is paused. Try again in a few minutes.',
  frozen: 'New DCA orders are temporarily paused. Existing orders are unaffected and you can still cancel them.',
  unknownField: 'Unknown field in the request',
  invalidValue: 'Invalid value',
  invalidAddress: 'Invalid address',
  tokenInNotSold: 'Split DCA sells USDC only',
  splitNotOffered: 'Split not offered',
  cadenceNotOffered: 'Cadence not offered',
  cycles: 'Cycles out of range',
  legsSame: 'The three legs must be different tokens',
  legIsTokenIn: 'A leg cannot buy the token sold',
  tokenNotAvailable: 'Token not available for Split DCA',
  tokensUnreadable: 'The token list cannot be read right now. Try again in a minute.',
  stables: 'At most one leg may be a stable coin',
  bandAck: 'Peg band above 10% needs confirmation',
  t0: 'Start time too far from now',
  firstLeg: 'With firstBuy "now" the token bought first must be leg 0',
  capital: 'Capital too small for this split and number of cycles',
  mismatch: 'Order does not match the basket',
  activeOrders: 'This wallet created too many orders in the last hour. Try again later.',
  lookupUnavailable: 'Could not check for an existing order. Try again shortly.',
  exists: 'One of the three orders already exists',
  walletFull: 'This wallet has too many active orders on this network for three more. Cancel one, or wait for one to finish, then try again.',
  untrustedFull: UNTRUSTED_POOL_FULL_MESSAGE,
  trustedFull: TRUSTED_POOL_FULL_MESSAGE,
  unavailable: 'Could not create the basket right now. Try again shortly.',
  saveFailed: 'Could not save the basket. Try again.',
  internal: 'Internal error',
  // [goal 188 G] GET
  readAuth: 'Reading baskets requires a wallet signature',
  readUnavailable: 'Could not read baskets right now. Try again shortly.',
} as const

/**
 * D: the words a leg's refusal carries, by the shared check's rule (its status is the shared check's). Fixed: the
 * shared bodies of some rules carry values (a chunk amount, the client's decimals, a freeze reason, USD figures), which
 * this route never sends back. Rules a DCA leg cannot reach (they belong to Limit/TP/SL) keep a fixed word too.
 */
export const LEG_CHECK_WORDS: Record<OrderCheckRule, string> = {
  address: 'Invalid address in the order',
  order_type: 'Invalid orderType',
  price_condition: 'Invalid priceCondition',
  native_input: 'Use WETH (not native ETH) as the order input',
  signature_missing: 'Missing signature or orderHash',
  signature_format: 'Invalid signature format',
  amount_positive: 'amountIn must be positive',
  amount_minimum: 'Order amount below minimum (10,000 wei)',
  amount_format: 'Invalid amountIn: must be a numeric string',
  expiry_past: 'Expiry must be in the future',
  expiry_too_far: 'Expiry beyond the order limit',
  dca_interval: 'DCA interval must be at least 60 seconds',
  dca_total: 'DCA must have at least 1 execution',
  dca_chunk: 'DCA chunk amount below minimum (10,000 wei). Increase the capital or reduce the cycles.',
  dca_frozen: BASKET_WORDS.frozen,
  same_tokens: 'tokenIn and tokenOut must differ',
  price_feed: 'Invalid or missing Chainlink price feed address',
  price_feed_required: 'This order type requires a Chainlink price feed',
  chain_id: 'Invalid chainId',
  native_output: 'Use WETH (not native ETH) as the DCA output',
  slippage: 'maxSlippageBps out of range',
  executor: 'Conditional orders are not available on this chain',
  token_not_on_chain: 'A token of the order is not a token on this chain',
  token_check_unavailable: 'Cannot verify the tokens right now. Try again shortly.',
  signature_mismatch: 'Signature mismatch',
  signature_failed: 'Signature verification failed',
  stop_loss_deferred: 'This order type is not available',
  limit_chain: 'This order type is not available on this chain',
  order_data_mismatch: 'orderData does not match the order',
  router_data_hash_required: 'Invalid pinned route',
  router_data_missing: 'Invalid pinned route',
  router_data_hash: 'Invalid pinned route',
  router_not_served: 'Invalid pinned route',
  floor_ack_required: 'Acknowledgement required for this pair',
  floor_ack_time: 'floorAck.acknowledgedAt must be an ISO timestamp from the last 24 hours',
  decimals_unreadable: 'Order value cannot be verified: the token decimals cannot be read on-chain',
  decimals_mismatch: 'Order value cannot be verified: the token decimals do not match the chain',
  unpriceable_output: 'Order value cannot be verified: no price coverage',
  unpriceable_input_decimals: 'Order value cannot be verified: no price coverage',
  unpriceable_both: 'Order value cannot be verified: no price coverage',
  dust_input: 'The input amount per buy is below the minimum',
  min_out_zero: 'minAmountOut must be a real, non-zero signed floor for a no-feed output token',
  dust_min_out: 'minAmountOut is below the minimum',
  active_orders_limit: BASKET_WORDS.activeOrders,
  lookup_unavailable: BASKET_WORDS.lookupUnavailable,
  exists: BASKET_WORDS.exists,
}

/** A leg's refusal by the shared checks: their status, fixed words, the leg, and only server words beside them. */
function legRefusal(leg: number, failure: OrderCheckFailure): BasketAnswer {
  const extra: Record<string, unknown> = {}
  const tier = failure.body.requiredTier
  if ((failure.rule === 'floor_ack_required' || failure.rule === 'floor_ack_time') && typeof tier === 'string') extra.requiredTier = tier
  const field = failure.body.leg
  if (field === 'tokenIn' || field === 'tokenOut') extra.field = field
  return answer(failure.status, { error: LEG_CHECK_WORDS[failure.rule], leg, ...extra })
}

const BODY_KEYS = new Set([
  'chainId', 'wallet', 'tokenIn', 'capital', 'split', 'cadenceS', 'cycles', 't0', 'firstBuy', 'firstLeg', 'thresholdBps',
  'mode', 'legs', 'stableLeg', 'bandBps', 'bandAck', 'orders',
])
const LEG_KEYS = new Set(['tokenOut'])
/** The keys of a signed order the shared checks read (POST /api/orders reads the same; it ignores others, a basket refuses them). */
const ORDER_KEYS = new Set([
  'wallet', 'orderType', 'tokenIn', 'tokenOut', 'tokenInSymbol', 'tokenOutSymbol', 'tokenInDecimals', 'tokenOutDecimals',
  'amountIn', 'minAmountOut', 'maxSlippageBps', 'targetPrice', 'priceFeed', 'priceCondition', 'expiry', 'nonce', 'router',
  'routerDataHash', 'dcaInterval', 'dcaTotal', 'chainId', 'signature', 'orderHash', 'orderData', 'floorAck',
])
const MODES = new Set(['soft', 'rigid'])
const BPS_MAX = 9999
/** C.5: the client's t0 is accepted from this long before the server's now to this long after it. */
const T0_PAST_S = 300
const T0_FUTURE_S = 60
const UINT256_LIMIT = 2n ** 256n
const SERVER_HASH = /^0x[0-9a-f]{64}$/
/**
 * [goal 188b S-1] The price condition a DCA order signs: `PriceCondition.ABOVE` (the new interface's DCA draft,
 * buildDcaDraft, and DCAPanel.tsx), sent as the label 'above' (src/hooks/useOrderEngine.ts). A DCA has no feed, so the
 * contract never reads it; any other value is refused, not stored.
 */
const DCA_PRICE_CONDITION = 'above'
/** [goal 188b S-1] The targetPrice a DCA order signs: '0' (buildDcaDraft); the number 0 signs the same uint256. */
const isZeroTarget = (value: unknown) => value === '0' || value === 0

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isWhole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const absent = (value: unknown) => value === undefined || value === null

/** B: an address as lower case 0x + 40 hex. A mixed-case text must be its EIP-55 checksum, else it does not normalise. */
export function normalizeAddress(value: unknown): string | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) return null
  const hex = value.slice(2)
  if (hex !== hex.toLowerCase() && hex !== hex.toUpperCase() && !isAddress(value, { strict: true })) return null
  return value.toLowerCase()
}

const sameSplit = (a: Split, b: unknown): boolean =>
  Array.isArray(b) && b.length === a.length && a.every((w, i) => Array.isArray(b[i]) && b[i].length === w.length && w.every((x, j) => b[i][j] === x))

interface Parsed {
  wallet: string
  tokenIn: string
  capital: bigint
  capitalText: string
  split: Split
  cadenceS: number
  cycles: number
  t0: number
  firstBuy: FirstBuy
  firstLeg: unknown
  thresholdBps: number
  mode: 'soft' | 'rigid'
  legs: string[]
  stableLeg: unknown
  bandBps: unknown
  bandAck: unknown
  orders: Record<string, unknown>[]
}
type Step<T> = { ok: true; value: T } | { ok: false; answer: BasketAnswer }
const refuse = (status: number, body: Record<string, unknown>): { ok: false; answer: BasketAnswer } => ({ ok: false, answer: answer(status, body) })
const invalid = (field: string) => refuse(400, { error: BASKET_WORDS.invalidValue, field })

/** B: the body's shape. */
function parseBody(body: Record<string, unknown>): Step<Parsed> {
  if (Object.keys(body).some((key) => !BODY_KEYS.has(key))) return refuse(400, { error: BASKET_WORDS.unknownField })
  const wallet = normalizeAddress(body.wallet)
  if (!wallet) return refuse(400, { error: BASKET_WORDS.invalidAddress, field: 'wallet' })
  const tokenIn = normalizeAddress(body.tokenIn)
  if (!tokenIn) return refuse(400, { error: BASKET_WORDS.invalidAddress, field: 'tokenIn' })
  const capitalText = body.capital
  if (typeof capitalText !== 'string' || !/^[1-9][0-9]*$/.test(capitalText) || BigInt(capitalText) >= UINT256_LIMIT) return invalid('capital')
  const split = SPLITS.find((s) => sameSplit(s, body.split))
  if (!split) return refuse(400, { error: BASKET_WORDS.splitNotOffered, field: 'split' })
  const cadenceS = body.cadenceS
  if (!isWhole(cadenceS) || !CADENCES_S.includes(cadenceS)) return refuse(400, { error: BASKET_WORDS.cadenceNotOffered, field: 'cadenceS' })
  if (!isWhole(body.cycles) || body.cycles < MIN_CYCLES) return refuse(400, { error: BASKET_WORDS.cycles, field: 'cycles' })
  if (!isWhole(body.t0) || body.t0 <= 0) return invalid('t0')
  const firstBuy = body.firstBuy === undefined ? 'reference' : body.firstBuy
  if (firstBuy !== 'reference' && firstBuy !== 'now') return invalid('firstBuy')
  const thresholdBps = body.thresholdBps === undefined ? RULE9_DEFAULT_THRESHOLD_BPS : body.thresholdBps
  if (!isWhole(thresholdBps) || thresholdBps < 1 || thresholdBps > BPS_MAX) return invalid('thresholdBps')
  const mode = body.mode === undefined ? RULE9_DEFAULT_MODE : body.mode
  if (typeof mode !== 'string' || !MODES.has(mode)) return invalid('mode')
  if (!Array.isArray(body.legs) || body.legs.length !== LEG_COUNT || !body.legs.every(isRecord)) return invalid('legs')
  const legs: string[] = []
  for (const leg of body.legs as Record<string, unknown>[]) {
    if (Object.keys(leg).some((key) => !LEG_KEYS.has(key))) return refuse(400, { error: BASKET_WORDS.unknownField })
    const tokenOut = normalizeAddress(leg.tokenOut)
    if (!tokenOut) return refuse(400, { error: BASKET_WORDS.invalidAddress, field: 'legs' })
    legs.push(tokenOut)
  }
  if (!Array.isArray(body.orders) || body.orders.length !== LEG_COUNT || !body.orders.every(isRecord)) return invalid('orders')
  const orders = body.orders as Record<string, unknown>[]
  for (const [leg, order] of orders.entries()) {
    if (Object.keys(order).some((key) => !ORDER_KEYS.has(key))) return refuse(400, { error: BASKET_WORDS.unknownField, leg })
  }
  return {
    ok: true,
    value: {
      wallet, tokenIn, capital: BigInt(capitalText), capitalText, split, cadenceS, cycles: body.cycles, t0: body.t0, firstBuy,
      firstLeg: body.firstLeg, thresholdBps, mode: mode as 'soft' | 'rigid', legs, stableLeg: body.stableLeg,
      bandBps: body.bandBps, bandAck: body.bandAck, orders,
    },
  }
}

interface Derived {
  legTokens: BasketLeg[]
  stableLeg: number | null
  bandBps: number | null
  bandAckAt: string | null
  amounts: bigint[]
  n: number[]
  dcaInterval: number
  expiry: number
}

/** C.1 to C.7: what the server decides; nothing here is taken from the client's orders. */
function derive(p: Parsed, tokens: BasketTokens, nowS: number, nowMs: number): Step<Derived> {
  // C.1 the token sold: the catalog's USDC on the chain.
  if (p.tokenIn !== tokens.tokenIn.address.toLowerCase()) return refuse(400, { error: BASKET_WORDS.tokenInNotSold, field: 'tokenIn' })
  // C.3 three different legs, none the token sold, each one the registry serves (a token without a config row is refused).
  if (new Set(p.legs).size !== LEG_COUNT) return refuse(400, { error: BASKET_WORDS.legsSame, field: 'legs' })
  if (p.legs.includes(p.tokenIn)) return refuse(400, { error: BASKET_WORDS.legIsTokenIn, field: 'legs' })
  const legTokens: BasketLeg[] = []
  for (const address of p.legs) {
    const token = tokens.legs.find((t) => t.address.toLowerCase() === address)
    if (!token) return refuse(403, { error: BASKET_WORDS.tokenNotAvailable, token: address })
    legTokens.push(token)
  }
  // C.4 the stable leg and its band.
  const stables = legTokens.flatMap((t, i) => (Object.hasOwn(PEG_BY_SYMBOL, t.symbol) ? [i] : []))
  if (stables.length > 1) return refuse(400, { error: BASKET_WORDS.stables, field: 'legs' })
  let stableLeg: number | null = null
  let bandBps: number | null = null
  let bandAckAt: string | null = null
  if (stables.length === 1) {
    if (p.stableLeg !== stables[0]) return invalid('stableLeg')
    const band = absent(p.bandBps) ? BAND_DEFAULT_BPS : p.bandBps
    if (!isWhole(band) || band < 1 || band > BPS_MAX) return invalid('bandBps')
    if (!absent(p.bandAck) && typeof p.bandAck !== 'boolean') return invalid('bandAck')
    if (band > BAND_WARNING_BPS) {
      if (p.bandAck !== true) return refuse(400, { error: BASKET_WORDS.bandAck, requires: 'bandAck' })
      bandAckAt = new Date(nowMs).toISOString()
    }
    stableLeg = stables[0]
    bandBps = band
  } else {
    if (!absent(p.stableLeg)) return invalid('stableLeg')
    if (!absent(p.bandBps)) return invalid('bandBps')
    if (!absent(p.bandAck)) return invalid('bandAck')
  }
  // C.5 t0 is the client's (the expiry is signed before the request exists), within the window around the server's now.
  if (p.t0 < nowS - T0_PAST_S || p.t0 > nowS + T0_FUTURE_S) return refuse(400, { error: BASKET_WORDS.t0, serverNow: nowS })
  // C.6 the first buy. In 'now' mode the token the user chose is leg 0: the schema's place for it (the comment on
  // baskets.first_buy, migration 20261116120000), which the keeper's scheduler reads positionally.
  if (p.firstBuy === 'now') {
    if (p.firstLeg !== 0) return refuse(400, { error: BASKET_WORDS.firstLeg, field: 'firstLeg' })
  } else if (!absent(p.firstLeg)) {
    return invalid('firstLeg')
  }
  // C.2 the cycles: every leg's expiry within the order expiry limit (the same bound the shared expiry check applies).
  const expiry = legExpiry(p.t0, p.cycles, p.cadenceS, p.firstBuy)
  if (expiry > nowS + MAX_ORDER_EXPIRY_S) return refuse(400, { error: BASKET_WORDS.cycles, field: 'cycles' })
  // C.7 the amounts and the chunks. Every leg uses MIN_FILL_USD.otherRoute: nothing in the code decides "canonical
  // route" for a DCA order today (see the branch's FEEDBACK).
  let amounts: bigint[]
  let n: number[]
  try {
    amounts = legAmounts(p.capital, p.split)
    const capitalUsd = Number(p.capital) / Number(10n ** BigInt(tokens.tokenIn.decimals))
    n = chooseN(p.split, capitalUsd, p.cycles, MIN_FILL_USD.otherRoute)
  } catch {
    return refuse(400, { error: BASKET_WORDS.capital, field: 'capital' })
  }
  return { ok: true, value: { legTokens, stableLeg, bandBps, bandAckAt, amounts, n, dcaInterval: dcaIntervalOf(p.cadenceS), expiry } }
}

/**
 * [goal 188b S-3] The largest nonce a leg row can hold: orders.nonce is a PostgreSQL INTEGER (contracts/order-engine/
 * schema.sql), a signed 32-bit number. A larger one passed every check and then failed the insert (22003): a 500.
 */
const NONCE_MAX = 2n ** 31n - 1n

/**
 * A nonce as the integer it signs (uint256): a whole number or a decimal text, 0 to NONCE_MAX (the column's range);
 * anything else is null (C.8: 400 field nonce, never a 500 at the insert).
 */
function nonceOf(value: unknown): bigint | null {
  let nonce: bigint | null = null
  if (isWhole(value) && value >= 0) nonce = BigInt(value)
  else if (typeof value === 'string' && /^[0-9]{1,78}$/.test(value)) nonce = BigInt(value)
  return nonce !== null && nonce <= NONCE_MAX ? nonce : null
}

/** [goal 188b S-1] A whole number of basis points within the limits POST /api/orders applies to a v3 order (> 0, <= the cap). */
const isLegSlippage = (value: unknown): value is number => isWhole(value) && value > 0 && value <= MAX_ORDER_SLIPPAGE_BPS

/**
 * C.8: the first field of leg `i`'s order that is not what the basket derives, by name; null when all match.
 * [goal 188b S-1] `router` is the chain's default router (getDefaultRouter), lower case, decided by the caller.
 */
function legMismatch(order: Record<string, unknown>, i: number, chainId: number, p: Parsed, d: Derived, tokens: BasketTokens, router: string): string | null {
  const leg = d.legTokens[i]
  const callerOrderData = order.orderData
  const fields: [string, boolean][] = [
    ['orderType', order.orderType === 'dca'],
    ['chainId', order.chainId === chainId],
    ['wallet', normalizeAddress(order.wallet) === p.wallet],
    ['tokenIn', normalizeAddress(order.tokenIn) === p.tokenIn],
    ['tokenOut', normalizeAddress(order.tokenOut) === p.legs[i]],
    ['amountIn', order.amountIn === d.amounts[i].toString()],
    ['dcaInterval', order.dcaInterval === d.dcaInterval],
    ['dcaTotal', order.dcaTotal === d.n[i]],
    ['expiry', order.expiry === d.expiry],
    // [goal 188b S-1] the user's own choice, but one whole number within the v3 limits, the same on the three legs (a
    // number also makes the shared checks decide v3)
    ['maxSlippageBps', isLegSlippage(order.maxSlippageBps) && order.maxSlippageBps === p.orders[0].maxSlippageBps],
    ['nonce', nonceOf(order.nonce) !== null],
    // [goal 188b S-1] what a single-token DCA v3 order on the chain signs today, field by field:
    ['router', normalizeAddress(order.router) === router],
    ['priceFeed', normalizeAddress(order.priceFeed) === zeroAddress],
    ['targetPrice', isZeroTarget(order.targetPrice)],
    ['priceCondition', order.priceCondition === DCA_PRICE_CONDITION],
    // the zero hash (the keeper builds each fill's route afresh; a hash it cannot match refuses every pick), and no
    // pinned calldata beside it
    ['routerDataHash', order.routerDataHash === undefined || order.routerDataHash === zeroHash],
    ['routerData', !(isRecord(callerOrderData) && Object.hasOwn(callerOrderData, 'routerData'))],
    // the stored symbols and decimals are the registry's; a client copy must agree
    ['tokenInSymbol', order.tokenInSymbol === undefined || order.tokenInSymbol === tokens.tokenIn.symbol],
    ['tokenOutSymbol', order.tokenOutSymbol === undefined || order.tokenOutSymbol === leg.symbol],
    ['tokenInDecimals', order.tokenInDecimals === undefined || order.tokenInDecimals === tokens.tokenIn.decimals],
    ['tokenOutDecimals', order.tokenOutDecimals === undefined || order.tokenOutDecimals === leg.decimals],
  ]
  return fields.find(([, ok]) => !ok)?.[0] ?? null
}

export interface CreateBasketDeps {
  /** The service-role client (supabase-js satisfies all three). */
  db: (ActiveOrdersDb & SignatureLookupDb & OrdersRpcDb) | null
}

/**
 * A.3 to F for a body whose chain the route has pinned (`chainId`). Never throws: an unexpected error is a 500 with fixed
 * words (its detail goes to the server log).
 */
export async function createBasket(body: Record<string, unknown>, chainId: number, deps: CreateBasketDeps): Promise<BasketAnswer> {
  const logs: PreparedOrder[] = []
  const logAll = (outcome: OrderOutcome) => logs.forEach((prepared) => prepared.logOutcome(outcome))
  try {
    const db = deps.db
    if (!db) return answer(503, { error: BASKET_WORDS.notAvailable })
    // A.3
    const capability = await readBasketCapability(chainId)
    if (!capability.capable) return answer(503, { error: BASKET_WORDS.paused, reason: capability.reason })
    if ((await getDcaFreezeState()).frozen) return answer(403, { error: BASKET_WORDS.frozen, frozen: true })
    if (!getOrderExecutorV3(chainId)) return answer(503, { error: BASKET_WORDS.notAvailable })
    // [goal 188b S-1] The router every leg signs: the chain's default, the one a DCA order is signed with today
    // (src/lib/order-engine/config.ts getDefaultRouter, read by DCAPanel.tsx and the new interface's DCA form). None for
    // the chain: fail closed, as the forms do.
    const defaultRouter = getDefaultRouter(chainId)
    if (!defaultRouter) return answer(503, { error: BASKET_WORDS.notAvailable })
    const router = defaultRouter.address.toLowerCase()

    // B
    const parsed = parseBody(body)
    if (!parsed.ok) return parsed.answer
    const p = parsed.value

    // C
    const tokens = await readBasketTokens(chainId)
    if (!tokens) return answer(503, { error: BASKET_WORDS.tokensUnreadable })
    const nowMs = Date.now()
    const derived = derive(p, tokens, unixSeconds(nowMs), nowMs)
    if (!derived.ok) return derived.answer
    const d = derived.value
    const nonces = new Set<bigint>()
    for (const [i, order] of p.orders.entries()) {
      const field = legMismatch(order, i, chainId, p, d, tokens, router)
      if (field) return answer(400, { error: BASKET_WORDS.mismatch, leg: i, field })
      const nonce = nonceOf(order.nonce) as bigint
      if (nonces.has(nonce)) return answer(400, { error: BASKET_WORDS.mismatch, leg: i, field: 'nonce' })
      nonces.add(nonce)
    }

    // D: each leg through the shared checks, the three at once; the first refusal by leg order is the answer. The
    // addresses are the normalised ones (the same 20 bytes the signature covers); symbols and decimals the registry's.
    const legBodies = p.orders.map((order, i) => ({
      ...order,
      wallet: p.wallet,
      tokenIn: p.tokenIn,
      tokenOut: p.legs[i],
      router: normalizeAddress(order.router),
      priceFeed: normalizeAddress(order.priceFeed),
      tokenInSymbol: tokens.tokenIn.symbol,
      tokenOutSymbol: d.legTokens[i].symbol,
      tokenInDecimals: tokens.tokenIn.decimals,
      tokenOutDecimals: d.legTokens[i].decimals,
    }))
    const results = await Promise.all(legBodies.map((legBody) => checkNewOrder(legBody, { basketLeg: true })))
    const checked: CheckedOrder[] = []
    for (const [i, result] of results.entries()) {
      if (!result.ok) return legRefusal(i, result)
      // E: the API refuses what the tables do not: a leg hash that is not the server's, lower case.
      if (!SERVER_HASH.test(result.checked.serverOrderHash)) throw new Error('the server order hash is not lower case hex')
      if (p.orders[i].orderHash !== result.checked.serverOrderHash) return answer(400, { error: BASKET_WORDS.mismatch, leg: i, field: 'orderHash' })
      // [goal 188b S-1, owner answer 2026-12-20] The signed floor is worth no more than the USDC the leg spends (counted
      // at $1, as C_usd is): the value is the dust check's own (the lower of DefiLlama and Chainlink). Above it no fill can
      // ever clear the floor. A floor no source prices keeps the single-DCA rule (the shared checks: non-zero).
      const floorUsd = result.checked.minOutUsd
      const spendUsd = Number(d.amounts[i]) / Number(10n ** BigInt(tokens.tokenIn.decimals))
      if (floorUsd !== null && floorUsd > spendUsd) return answer(400, { error: BASKET_WORDS.mismatch, leg: i, field: 'minAmountOut' })
      checked.push(result.checked)
    }

    // D: the 20-active-orders limit, the three counted together.
    const activeLimit = await checkActiveOrderLimit(db, p.wallet, LEG_COUNT)
    if (activeLimit) return answer(activeLimit.status, { error: BASKET_WORDS.activeOrders })
    // D: the canonical signatures and the stored order_data; then one lookup for the 4 texts of each of the 3 signatures.
    const prepared = legBodies.map((legBody, i) => prepareOrder(legBody, checked[i]))
    logs.push(...prepared)
    const existing = await findOrderBySignature(db, p.wallet, prepared.flatMap((x) => x.signatureTexts))
    if (existing === 'error') {
      logAll('error')
      return answer(503, { error: BASKET_WORDS.lookupUnavailable })
    }
    if (existing === 'exists') {
      logAll('exists')
      return answer(409, { error: BASKET_WORDS.exists })
    }

    // E: the rows, then the one write.
    const orders = legBodies.map((legBody, i) => orderRow(legBody, checked[i], prepared[i], { tokenIn: legBody.tokenInDecimals, tokenOut: legBody.tokenOutDecimals }))
    // Every column written out (scripts/orders/orders-columns.ts reads these keys against production's baskets columns,
    // and refuses a computed one).
    const basket: Record<string, unknown> = {
      wallet: p.wallet,
      chain_id: chainId,
      token_in: p.tokenIn,
      capital: p.capitalText,
      cadence_s: p.cadenceS,
      cycles: p.cycles,
      t0: p.t0,
      first_buy: p.firstBuy,
      mode: p.mode,
      threshold_bps: p.thresholdBps,
      stable_leg: d.stableLeg,
      band_bps: d.bandBps,
      band_ack_at: d.bandAckAt,
      leg0_token_out: p.legs[0],
      leg0_n: d.n[0],
      leg0_weight_num: p.split[0][0],
      leg0_weight_den: p.split[0][1],
      leg0_order_hash: checked[0].serverOrderHash,
      leg1_token_out: p.legs[1],
      leg1_n: d.n[1],
      leg1_weight_num: p.split[1][0],
      leg1_weight_den: p.split[1][1],
      leg1_order_hash: checked[1].serverOrderHash,
      leg2_token_out: p.legs[2],
      leg2_n: d.n[2],
      leg2_weight_num: p.split[2][0],
      leg2_weight_den: p.split[2][1],
      leg2_order_hash: checked[2].serverOrderHash,
    }
    let created = await createBasketWithinCeilings(db, { basket, orders, trust: null })
    if (created.kind === 'class_needed') {
      const classes = await Promise.all(legBodies.map((legBody) => classifyNewOrder({ chainId, tokenIn: legBody.tokenIn, priceFeed: legBody.priceFeed })))
      const registry: TrustRegistry = new Map(classes.flatMap((c) => [...c.countRegistry]))
      created = await createBasketWithinCeilings(db, { basket, orders, trust: classes.map((c) => c.trust), registry })
    }
    switch (created.kind) {
      case 'created':
        logAll('stored')
        return answer(201, { basket: basketView(created.basket, created.orders) })
      case 'refused':
        // as POST /api/orders: a ceiling's refusal writes no outcome line
        if (created.ceiling === 'wallet') return answer(409, { error: BASKET_WORDS.walletFull, code: 'wallet_order_limit' })
        if (created.ceiling === 'untrusted') return answer(409, { error: BASKET_WORDS.untrustedFull, code: 'untrusted_pool_full' })
        return answer(409, { error: BASKET_WORDS.trustedFull, code: 'trusted_pool_full' })
      case 'exists':
      case 'duplicate':
        logAll('exists')
        return answer(409, { error: BASKET_WORDS.exists })
      case 'insert_error':
        logAll('error')
        console.error('[baskets] insert refused:', errorDetailForLog(created.message))
        return answer(500, { error: BASKET_WORDS.saveFailed })
      default:
        // unavailable (the function missing, an error, a timeout), or a second class_needed: fail closed.
        logAll('error')
        return answer(503, { error: BASKET_WORDS.unavailable })
    }
  } catch (err: unknown) {
    logAll('error')
    console.error('[baskets] POST failed:', errorDetailForLog(err))
    return answer(500, { error: BASKET_WORDS.internal })
  }
}
