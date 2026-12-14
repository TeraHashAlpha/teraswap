// basket.fixture.mjs — TEST-ONLY helper (not a test: `node --test` does not pick it up) for goal 158, the Split DCA
// wiring. Rows in production's shapes: a `baskets` row as the migration defines it (20261116120000) and its three
// leg orders as POST /api/baskets will store them (SPEC §7): V3 DCA orders signed by the basket's wallet, one per leg,
// `basket_id` set, `order_hash` the REAL EIP-712 hashStruct of the signed fields (the V3 ORDER_TYPEHASH below), ids
// that can never be equal by construction (each kind of row has its own uuid variant nibble and a sequence number).

import { hashStruct, getAddress } from "viem"
import { buildOrderStruct } from "./order-scan.js"
import { computeReferenceExpectedOut } from "./order-floor.js"
import { CHAINLINK_USD_FEED_BY_CHAIN } from "./price-sources.js"

/** TeraSwapOrderExecutorV3.sol ORDER_TYPEHASH, field by field (the test below each use pins it to the ABI). */
export const V3_ORDER_TYPE =
  "Order(address owner,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,uint16 maxSlippageBps,uint8 orderType,uint8 condition,uint256 targetPrice,address priceFeed,uint256 expiry,uint256 nonce,address router,bytes32 routerDataHash,uint256 dcaInterval,uint256 dcaTotal)"
export const V3_ORDER_FIELDS = Object.freeze(
  V3_ORDER_TYPE.slice("Order(".length, -1)
    .split(",")
    .map((pair) => {
      const [type, name] = pair.split(" ")
      return Object.freeze({ name, type })
    }),
)

/** The order hash the V3 executor computes for a stored order_data (getOrderHash = hashStruct). */
export function v3OrderHash(orderData) {
  return hashStruct({ data: buildOrderStruct(orderData, true), primaryType: "Order", types: { Order: V3_ORDER_FIELDS } }).toLowerCase()
}

/** [goal 162 A] A Base token and its feed by the feed's pair, from the keeper's own table: no address is typed here. */
const baseToken = (pair) => {
  const found = Object.entries(CHAINLINK_USD_FEED_BY_CHAIN[8453]).filter(([, entry]) => entry.pair === pair)
  if (found.length !== 1) throw new Error(`${found.length} Base tokens with the feed ${pair}`)
  return { token: found[0][0], feed: found[0][1].feed.toLowerCase() }
}
const EURC = baseToken("EURC / USD")
const USDS = baseToken("USDS / USD")

// Base tokens registered in the V3 executor's tokenUsdFeeds (ADR-027 §5: phase 1), lowercase.
export const BASE = Object.freeze({
  USDC: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  WETH: "0x4200000000000000000000000000000000000006",
  CBBTC: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf",
  VIRTUAL: "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b",
  USDT: "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2",
  DAI: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb",
  EURC: EURC.token,
  USDS: USDS.token,
})
export const BASE_FEEDS = Object.freeze({
  [BASE.USDC]: "0x7e860098f58bbfc8648a4311b374b1d669a2bc6b",
  [BASE.WETH]: "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70",
  [BASE.CBBTC]: "0x07da0e54543a844a80abe69c8a12f22b3aa59f9d",
  [BASE.VIRTUAL]: "0xeaf310161c9ef7c813a14f8fef6fb271434019f7",
  [BASE.USDT]: "0xf19d560eb8d2adf07bd6d13ed03e1d11215721f9",
  [BASE.DAI]: "0x591e79239a7d679378ec8c847e5038150364c78f",
  [BASE.EURC]: EURC.feed,
  [BASE.USDS]: USDS.feed,
})
/** Each token's symbol (the orders rows' token_in_symbol / token_out_symbol columns). */
export const BASE_SYMBOLS = Object.freeze({ [BASE.USDC]: "USDC", [BASE.WETH]: "WETH", [BASE.CBBTC]: "cbBTC", [BASE.VIRTUAL]: "VIRTUAL", [BASE.USDT]: "USDT", [BASE.DAI]: "DAI", [BASE.EURC]: "EURC", [BASE.USDS]: "USDS" })
/** The USD prices a leg's minAmountOut is signed at by default (the shipped-cycle tests price the tokens the same). */
export const BASE_REFERENCE_USD = Object.freeze({ [BASE.USDC]: 1, [BASE.WETH]: 3000, [BASE.CBBTC]: 90_000, [BASE.USDT]: 1.0002, [BASE.DAI]: 0.9998, [BASE.VIRTUAL]: 1.5, [BASE.EURC]: 1.08, [BASE.USDS]: 0.9999 })
/** src/lib/order-engine/types.ts DEFAULT_MAX_SLIPPAGE_BPS: what a DCA order signs unless its owner changes it. */
export const DEFAULT_MAX_SLIPPAGE_BPS = 300
/** Each token's ERC-20 decimals (Base). */
export const BASE_DECIMALS = Object.freeze({ [BASE.USDC]: 6, [BASE.WETH]: 18, [BASE.CBBTC]: 8, [BASE.VIRTUAL]: 18, [BASE.USDT]: 6, [BASE.DAI]: 18, [BASE.EURC]: 6, [BASE.USDS]: 18 })
// 1inch v6, as in executor-cycle.fixture.mjs: a router the keeper builds a DCA route for.
export const LEG_ROUTER = "0x111111125421cA6dc452d289314280a0f8842A65"
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
const ZERO_HASH = `0x${"00".repeat(32)}`

const hex = (n, width) => n.toString(16).padStart(width, "0")
/** A uuid of version 4 shape; `variant` (8, 9, a, b) tells the kind of row apart, so two kinds never share an id. */
export const uuidOf = (variant, n) => `00000000-0000-4000-${variant}000-${hex(n, 12)}`
export const basketIdOf = (seq) => uuidOf("b", seq)
export const legOrderIdOf = (seq, leg) => uuidOf("a", seq * 3 + leg)
const walletOf = (seq) => `0x${hex(0xba5e000000 + seq, 40)}`

/** Hamilton (largest remainder) split of `cycles` by weights, as SPEC §3 (each at least 1). */
export function hamilton(cycles, weights) {
  const total = weights.reduce((a, b) => a + b, 0)
  const exact = weights.map((w) => (cycles * w) / total)
  const n = exact.map((x) => Math.max(1, Math.floor(x)))
  let left = cycles - n.reduce((a, b) => a + b, 0)
  const order = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1])
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) n[order[k][1]] += 1
  return n
}

/**
 * A leg's signed minAmountOut, as SPEC §2 item 6 has it ("derived exactly as a single-token DCA order is today":
 * src/lib/order-engine/v3-min-derivation.ts, called by src/ui/v2/dca/use-dca-form.ts): the fair value of the leg's
 * TOTAL amountIn (the executor scales it to each chunk) less maxSlippageBps, through the keeper's mirror of that formula
 * (order-floor.js computeReferenceExpectedOut). Never 1: the V3 executor reverts InvalidMinOutput on a scaled 0
 * (TeraSwapOrderExecutorV3.sol:530), which the fork test met with the old "1".
 */
function signedMin(amountIn, tokenIn, tokenOut, referenceUsd, maxSlippageBps) {
  const fair = computeReferenceExpectedOut({
    netAmountIn: amountIn,
    srcDecimals: BASE_DECIMALS[tokenIn] ?? 18,
    dstDecimals: BASE_DECIMALS[tokenOut] ?? 18,
    priceInUsd: referenceUsd[tokenIn],
    priceOutUsd: referenceUsd[tokenOut],
  })
  if (fair === null) throw new Error(`no reference price for ${tokenIn} -> ${tokenOut}: a leg is never signed with minAmountOut 1`)
  const min = (fair * BigInt(10_000 - maxSlippageBps)) / 10_000n
  if (min <= 0n) throw new Error("the signed minimum rounds to 0")
  return min
}

/**
 * One basket and its three leg orders.
 * @param {number} seq unique per basket in a test (ids, wallet and nonces come from it)
 * @param {object} [o]
 * @returns {{ basket: object, legs: object[] }}
 */
export function makeBasket(
  seq,
  {
    chainId = 8453,
    t0 = 1_800_000_000,
    cadence = 86_400,
    cycles = 6,
    firstBuy = "reference",
    mode = "soft",
    thresholdBps = 2500,
    tokens = [BASE.WETH, BASE.CBBTC, BASE.USDT],
    weights = [2, 2, 1],
    stableLeg = 2,
    bandBps = 100,
    capital = 3_000_000_000n, // 3,000 USDC
    tokenIn = BASE.USDC,
    status = "active",
    createdAt = new Date(t0 * 1000).toISOString().slice(0, 19) + "+00:00",
    margin = 3_600,
    router = LEG_ROUTER, // the fork test signs with a router the real V3 executor whitelists
    wallet = walletOf(seq), // the fork test's owner is a real key (its legs are signed for the real executor)
    referenceUsd = BASE_REFERENCE_USD, // the prices minAmountOut is signed at (the fork test: the fork's Chainlink answers)
    maxSlippageBps = DEFAULT_MAX_SLIPPAGE_BPS,
  } = {},
) {
  const id = basketIdOf(seq)
  const n = hamilton(cycles, weights)
  const wsum = weights.reduce((a, b) => a + b, 0)
  const amounts = weights.map((w) => (capital * BigInt(w)) / BigInt(wsum))
  amounts[2] += capital - amounts.reduce((a, b) => a + b, 0n) // rounding dust to the last leg (ADR-027 §2)
  const expiry = t0 + (cycles + 4) * cadence + margin
  const legs = tokens.map((tokenOut, i) => {
    const orderData = {
      owner: getAddress(wallet),
      tokenIn: getAddress(tokenIn),
      tokenOut: getAddress(tokenOut),
      amountIn: amounts[i].toString(),
      minAmountOut: signedMin(amounts[i], tokenIn, tokenOut, referenceUsd, maxSlippageBps).toString(),
      maxSlippageBps,
      orderType: 2,
      condition: 0,
      targetPrice: "0",
      priceFeed: ZERO_ADDRESS,
      expiry: String(expiry),
      nonce: String(7_000_000 + seq * 3 + i),
      router: getAddress(router),
      routerDataHash: ZERO_HASH,
      dcaInterval: String(cadence / 2),
      dcaTotal: String(n[i]),
    }
    return {
      id: legOrderIdOf(seq, i),
      created_at: createdAt,
      updated_at: createdAt,
      status: "active",
      chain_id: chainId,
      wallet,
      order_type: "dca",
      token_in: tokenIn,
      token_out: tokenOut,
      token_in_symbol: BASE_SYMBOLS[tokenIn] ?? null,
      token_out_symbol: BASE_SYMBOLS[tokenOut] ?? null,
      token_in_decimals: BASE_DECIMALS[tokenIn] ?? 18,
      token_out_decimals: BASE_DECIMALS[tokenOut] ?? 18,
      price_feed: ZERO_ADDRESS,
      amount_in: amounts[i].toString(),
      expiry,
      // A placeholder no production row could hold (A118; goal 158b: left as it is): the API stores an order only when
      // its signature recovers to the row's wallet over the signed fields (src/app/api/orders/route.ts,
      // recoverTypedDataAddress), and a fixed 0x22... does not. The fake chain never checks it (it answers by nonce);
      // the fork test, whose V3 executor does, signs each leg itself (basket-fork.test.mjs).
      signature: `0x${"22".repeat(64)}1c`,
      order_hash: v3OrderHash(orderData),
      consecutive_failures: 0,
      last_attempt_at: null,
      dca_interval: cadence / 2,
      dca_total: n[i],
      dca_executed: 0,
      dca_last_exec: null,
      error: null,
      basket_id: id,
      order_data: orderData,
    }
  })
  const basket = {
    id,
    created_at: createdAt,
    wallet,
    chain_id: chainId,
    token_in: tokenIn,
    capital: capital.toString(),
    cadence_s: cadence,
    cycles,
    t0,
    first_buy: firstBuy,
    mode,
    threshold_bps: thresholdBps,
    stable_leg: stableLeg,
    band_bps: stableLeg === null ? null : bandBps,
    band_ack_at: null,
    status,
  }
  legs.forEach((leg, i) => {
    basket[`leg${i}_token_out`] = tokens[i]
    basket[`leg${i}_n`] = n[i]
    basket[`leg${i}_weight_num`] = weights[i]
    basket[`leg${i}_weight_den`] = wsum
    basket[`leg${i}_order_hash`] = leg.order_hash
  })
  return { basket, legs }
}
