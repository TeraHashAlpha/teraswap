/**
 * price-sources.js — the three independent USD price sources behind the DCA floor PRICE QUORUM
 * (ADR-024, owner decisions 2026-10-11).
 *
 * Trust order (highest first):
 *   1. chainlink  — on-chain. The OrderExecutorV3 `tokenUsdFeeds(token)` registry when it answers
 *                   `registered`, else the keeper's MIRROR of src/lib/chains/chainlink-feeds.ts for
 *                   this chain (drift-guarded by price-sources.test.mjs, same pattern as
 *                   eth-usd-feed.js), read over the keeper's own RPC. Integrity checks mirror the
 *                   contract's: answer > 0, answeredInRound >= roundId, updatedAt fresh.
 *   2. defillama  — coins.llama.fi current price by chain:address. This is the client executor.js has
 *                   used since SPRINT-ORDER-ONCHAIN-FLOOR / P1a (same endpoint, same 5 s cap),
 *                   re-homed here and BATCHED per cycle.
 *   3. coingecko  — api.coingecko.com simple/token_price by platform + contract address. The ONE new
 *                   independent off-chain source the quorum needs besides DefiLlama: no key required,
 *                   ONE contract address per request (the keyless tier answers HTTP 400 / error 10012
 *                   to a batched `contract_addresses` list — observed 2026-10-26, ADR-024), issued
 *                   sequentially with a small pause, once per active DCA token per cycle and cached
 *                   for that cycle; HTTP 429 is honoured (back off, retry once, then absent — and no
 *                   further CoinGecko request that cycle). The keyless tier allows roughly 30
 *                   requests/min. COINGECKO_API_KEY (optional, sent as the demo-tier header) raises
 *                   the limit. Why CoinGecko and not something
 *                   already wired: nothing in this repo prices a token BY CONTRACT ADDRESS
 *                   independently of DefiLlama/Chainlink — the app's multi-source compare is exactly
 *                   those two, scripts/token-catalog uses CoinGecko only for catalog metadata, and
 *                   /api/token-logo only for logos. A 0x/1inch quote is not a price source: it is the
 *                   very thing the floor exists to check.
 *
 * Every source yields `{ price, ts, source }` or nothing. A quote older than MAX_PRICE_AGE_SEC
 * (order-floor.js, env-overridable) is ABSENT, not stale-but-present; a quote with NO timestamp is
 * also absent (unknown age cannot be proven fresh). Every I/O dependency — RPC client, fetch, clock,
 * env — is injected, so the module is unit-testable with ZERO network; it is separate from
 * executor.js for the same reason eth-usd-feed.js / order-floor.js are (executor.js auto-runs
 * main() on import).
 *
 * Never throws: a source that fails is simply absent for that leg this cycle. The quorum
 * (order-floor.js resolveFloorPrice) decides what an absence means.
 */

import { getMaxPriceAgeSec } from "./order-floor.js"

export const SOURCE_CHAINLINK = "chainlink"
export const SOURCE_DEFILLAMA = "defillama"
export const SOURCE_COINGECKO = "coingecko"

/** Native-ETH sentinel the app signs for an unwrapped leg. Off-chain sources and the feed mirror
 *  price it as the chain's wrapped native (what the app's getChainlinkFeed does too). */
export const NATIVE_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

/** Wrapped-native (WETH) per chain. Arbitrum does NOT reuse the OP-stack 0x4200…0006 predeploy —
 *  its entry is pinned to docs/Reports/ARBITRUM-ADDRESS-MANIFEST.json by arbitrum-plumbing.test.mjs. */
export const WRAPPED_NATIVE_BY_CHAIN = Object.freeze({
  1: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  8453: "0x4200000000000000000000000000000000000006",
  42161: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
})

/** ETH/WETH (and the native sentinel) on every chain — the legs an explicit ETH_USD_FEED env
 *  override applies to (eth-usd-feed.js keeps prod byte-identical where that var is set). */
export const ETH_PRICED_ADDRESSES = new Set([NATIVE_ETH_SENTINEL, ...Object.values(WRAPPED_NATIVE_BY_CHAIN)])

/** DefiLlama chain slugs — mirrors src/lib/chains/registry.ts (ethereum / base / arbitrum). An
 *  unmapped chain has no DefiLlama source (absent), never a guessed slug. */
export const DEFILLAMA_CHAIN_SLUG = Object.freeze({ 1: "ethereum", 8453: "base", 42161: "arbitrum" })

/** CoinGecko asset-platform ids — mirrors src/app/api/token-logo/route.ts COINGECKO_PLATFORM. */
export const COINGECKO_PLATFORM = Object.freeze({ 1: "ethereum", 8453: "base", 42161: "arbitrum-one" })

/**
 * Keeper-side MIRROR of the app's Chainlink token → USD-feed map (src/lib/chains/chainlink-feeds.ts
 * CHAINLINK_FEEDS_BY_CHAIN; chain 1 via src/lib/constants.ts CHAINLINK_FEEDS / CHAINLINK_ETH_USD).
 * The keeper is a standalone Node package and cannot import the app's TypeScript, so the values
 * are mirrored and price-sources.test.mjs parses the TS and FAILS on any drift (address, decimals
 * or pair description) — the mirror can never rot silently. Keys are lowercased token addresses.
 *
 * 8453 / 42161: complete copies (the drift test asserts key-set equality). Chain 1: a deliberate
 * SUBSET (ETH + the three majors) — no keeper runs DCA on mainnet today; the drift test asserts
 * every mirrored entry equals the app's. Used only when the V3 registry does not cover the token.
 */
export const CHAINLINK_USD_FEED_BY_CHAIN = Object.freeze({
  1: Object.freeze({
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": { feed: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", decimals: 8, pair: "ETH / USD" },
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { feed: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", decimals: 8, pair: "USDC / USD" },
    "0xdac17f958d2ee523a2206206994597c13d831ec7": { feed: "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D", decimals: 8, pair: "USDT / USD" },
    "0x6b175474e89094c44da98b954eedeac495271d0f": { feed: "0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9", decimals: 8, pair: "DAI / USD" },
  }),
  8453: Object.freeze({
    "0x4200000000000000000000000000000000000006": { feed: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", decimals: 8, pair: "ETH / USD" },
    // [goal 158 owner answer 2] deviationBps: the feed's deviation threshold, the stable leg's bandAdd (SPEC §4a: 0.3% on
    // Base USDT/USD and DAI/USD). Read only by basket-prices.js; maxStaleness is read on-chain (tokenUsdFeeds).
    // [goal 162 A] USDS / USD 0.5%, EURC / USD 0.3%. `peg`: the feed of what the token is pegged to when that is not the
    // dollar (EURC: EUR / USD, 0.1%, heartbeat 3 600 s), never the token's own price. Every value is the plain entry of
    // Chainlink's reference directory, written by a script and read back on two RPCs (the goal's evidence file).
    "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": { feed: "0x591e79239a7d679378eC8c847e5038150364C78F", decimals: 8, pair: "DAI / USD", deviationBps: 30 },
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { feed: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B", decimals: 8, pair: "USDC / USD" },
    "0x9e1028f5f1d5ede59748ffcee5532509976840e0": { feed: "0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428", decimals: 8, pair: "COMP / USD" },
    "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42": { feed: "0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250", decimals: 8, pair: "EURC / USD", deviationBps: 30, peg: { feed: "0xc91D87E81faB8f93699ECf7Ee9B44D11e1D53F0F", decimals: 8, pair: "EUR / USD", deviationBps: 10, heartbeat: 3600 } },
    "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2": { feed: "0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9", decimals: 8, pair: "USDT / USD", deviationBps: 30 },
    "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b": { feed: "0xEaf310161c9eF7c813A14f8FEF6Fb271434019F7", decimals: 8, pair: "VIRTUAL / USD" },
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": { feed: "0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D", decimals: 8, pair: "cbBTC / USD" },
    // [feat/dca-feed-batch] Batch 2026-11: copied from src/config/dca-feed-registrations.json (the drift test proves equality).
    "0x940181a94a35a4569e4529a3cdfb74e38fd98631": { feed: "0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0", decimals: 8, pair: "AERO / USD" },
    "0xbaa5cc21fd487b8fcc2f632f3f4e8d37262a0842": { feed: "0xe95e258bb6615d47515Fc849f8542dA651f12bF6", decimals: 8, pair: "MORPHO / USD" },
    "0x9eaf8c1e34f05a589eda6bafdf391cf6ad3cb239": { feed: "0xD40e758b5eC80820B68DFC302fc5Ce1239083548", decimals: 8, pair: "YFI / USD" },
    "0x6985884c4392d348587b19cb9eaaf157f13271cd": { feed: "0xdc31a4CCfCA039BeC6222e20BE7770E12581bfEB", decimals: 8, pair: "ZRO / USD" },
    "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22": { feed: "0xd7818272B9e248357d13057AAb0B417aF31E817d", decimals: 8, pair: "CBETH / USD" },
    "0x63706e401c06ac8513145b7687a14804d17f814b": { feed: "0x3d6774EF702A10b20FCa8Ed40FC022f7E4938e07", decimals: 8, pair: "AAVE / USD" },
    "0x88fb150bdc53a65fe94dea0c9ba0a6daf8c6e196": { feed: "0x17CAb8FE31E32f08326e5E27412894e49B0f9D65", decimals: 8, pair: "LINK / USD" },
    "0x820c137fa70c8691f0e44dc420a5e53c168921dc": { feed: "0x2330aaE3bca5F05169d5f4597964D44522F62930", decimals: 8, pair: "USDS / USD", deviationBps: 50 },
    // [feat/dca-feed-batch-2026-12] Batch 2026-12: generated from src/config/dca-feed-registrations.json (the drift test proves equality).
    "0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf": { feed: "0xaABc55Ca55D70B034e4daA2551A224239890282F", decimals: 18, pair: "VVV / USD" },
  }),
  42161: Object.freeze({
    "0x82af49447d8a07e3bd95bd0d56f35241523fbab1": { feed: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", decimals: 8, pair: "ETH / USD" },
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831": { feed: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", decimals: 8, pair: "USDC / USD" },
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1": { feed: "0xc5C8E77B397E531B8EC06BFb0048328B30E9eCfB", decimals: 8, pair: "DAI / USD" },
    "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": { feed: "0x3f3f5dF88dC9F13eac63DF89EC16ef6e7E25DdE7", decimals: 8, pair: "USDT / USD" },
    "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f": { feed: "0xd0C7101eACbB49F3deCcCc166d238410D6D46d57", decimals: 8, pair: "WBTC / USD" },
    "0xba5ddd1f9d7f570dc94a51479a000e3bce967196": { feed: "0xaD1d5344AaDE45F43E596773Bcc4c423EAbdD034", decimals: 8, pair: "AAVE / USD" },
    "0x912ce59144191c1204e64559fe8253a0e49e6548": { feed: "0xb2A824043730FE05F3DA2efaFa1CBbe83fa548D6", decimals: 8, pair: "ARB / USD" },
    "0x354a6da3fcde098f8389cad84b0182725c6c91de": { feed: "0xe7C53FFd03Eb6ceF7d208bC4C13446c76d1E5884", decimals: 8, pair: "COMP / USD" },
    "0x11cdb42b0eb46d95f990bedd4695a6e3fa034978": { feed: "0xaebDA2c976cfd1eE1977Eac079B4382acb849325", decimals: 8, pair: "CRV / USD" },
    "0x13ad51ed4f1b7e9dc168d8a00cb3f4ddd85efa60": { feed: "0xA43A34030088E6510FecCFb77E88ee5e7ed0fE64", decimals: 8, pair: "LDO / USD" },
    "0xf97f4df75117a78c1a5a0dbb814af92458539fb4": { feed: "0x86E53CF1B870786351Da77A57575e79CB55812CB", decimals: 8, pair: "LINK / USD" },
    "0x539bde0d7dbd336b79148aa742883198bbf60342": { feed: "0x47E55cCec6582838E173f252D08Afd8116c2202d", decimals: 8, pair: "MAGIC / USD" },
    "0x0c880f6761f1af8d9aa9c466984b80dab9a8c9e8": { feed: "0x66853E19d73c0F9301fe099c324A1E9726953433", decimals: 8, pair: "PENDLE / USD" },
    "0xd4d42f0b6def4ce0383636770ef773390d85c61a": { feed: "0xb2A8BA74cbca38508BA1632761b56C897060147C", decimals: 8, pair: "SUSHI / USD" },
    "0xfa7f8980b0f1e64a2062791cc3b0871572f1f7f0": { feed: "0x9C917083fDb403ab5ADbEC26Ee294f6EcAda2720", decimals: 8, pair: "UNI / USD" },
  }),
})

/** OrderExecutorV3 `tokenUsdFeeds(address)` — the mapping `_readFeedUsd` reads on-chain
 *  (TeraSwapOrderExecutorV3.sol:229). Output order mirrors src/lib/order-engine/abi.ts. */
export const TOKEN_USD_FEEDS_ABI = [
  {
    name: "tokenUsdFeeds",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [
      { name: "feed", type: "address" },
      { name: "feedDecimals", type: "uint8" },
      { name: "tokenDecimals", type: "uint8" },
      { name: "maxStaleness", type: "uint256" },
      { name: "registered", type: "bool" },
    ],
  },
]

/** Chainlink AggregatorV3 `latestRoundData()`. */
export const AGGREGATOR_V3_ABI = [
  {
    name: "latestRoundData",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
]

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
const ADDRESS_RE = /^0x[0-9a-f]{40}$/
/** Tolerated clock skew for a quote timestamped in the future (seconds). Beyond it ⇒ absent. */
export const FUTURE_SKEW_SEC = 300
/** DefiLlama batch size per request (URL-length safe). DefiLlama ONLY — CoinGecko is one address per
 *  request (COINGECKO_ADDRESSES_PER_REQUEST): its keyless tier answers HTTP 400 (error 10012) to a
 *  batched `contract_addresses` list, which made the whole leg silently absent whenever ≥ 2 DCA
 *  tokens were registered (observed 2026-10-26). */
export const BATCH_SIZE = 50
/** CoinGecko: exactly ONE contract address per simple/token_price request (keyless-tier limit). */
export const COINGECKO_ADDRESSES_PER_REQUEST = 1
/** Pause between consecutive CoinGecko requests in a cycle (ms) — sequential, never a burst. */
export const COINGECKO_REQUEST_DELAY_MS = 250
/** HTTP 429: wait (the vendor's Retry-After when given, clamped to [RETRY_DELAY, RETRY_MAX]) and retry
 *  exactly ONCE; a second 429 ends the CoinGecko leg for the cycle (remaining tokens absent). */
export const COINGECKO_RETRY_DELAY_MS = 2_000
export const COINGECKO_RETRY_MAX_MS = 10_000
/** Wall-clock budget for the whole sequential CoinGecko leg per cycle (ms). Tokens not reached inside
 *  it are absent this cycle — sequential requests must never stall a cycle (the per-request
 *  SOURCE_TIMEOUT_MS alone would allow 5 s × N). */
export const COINGECKO_CYCLE_BUDGET_MS = 20_000
/** Per-request cap — never stall a cycle on a slow vendor (same 5 s executor.js always used). */
export const SOURCE_TIMEOUT_MS = 5_000

/**
 * Lowercase a token address; the native sentinel becomes the chain's wrapped native. Anything that
 * is not a 20-byte hex address ⇒ null (no source is ever asked about junk).
 * @param {unknown} token
 * @param {number|string} chainId
 * @returns {string|null}
 */
export function normalizeToken(token, chainId) {
  if (typeof token !== "string") return null
  const addr = token.trim().toLowerCase()
  if (!ADDRESS_RE.test(addr)) return null
  if (addr === NATIVE_ETH_SENTINEL) return WRAPPED_NATIVE_BY_CHAIN[Number(chainId)] || null
  return addr
}

/**
 * Freshness gate shared by every source: age within [−FUTURE_SKEW_SEC, maxAgeSec].
 * @param {number} ts unix seconds
 * @param {number} nowSec unix seconds
 * @param {number} maxAgeSec
 */
export function isFresh(ts, nowSec, maxAgeSec) {
  const age = nowSec - ts
  return age <= maxAgeSec && age >= -FUTURE_SKEW_SEC
}

/**
 * Build a quote from raw vendor fields, or null when unusable (non-positive / non-finite price,
 * missing or stale timestamp). The single place the "age > MAX_PRICE_AGE_SEC ⇒ absent" rule lives.
 * @returns {{ price: number, ts: number, source: string }|null}
 */
export function toQuote({ price, ts, source, nowSec, maxAgeSec }) {
  const p = Number(price)
  const t = Number(ts)
  if (!Number.isFinite(p) || p <= 0) return null
  if (!Number.isFinite(t) || t <= 0) return null
  if (!isFresh(t, nowSec, maxAgeSec)) return null
  return { price: p, ts: t, source }
}

function uniqueNormalized(tokens, chainId) {
  const out = new Set()
  for (const t of Array.isArray(tokens) ? tokens : []) {
    const a = normalizeToken(t, chainId)
    if (a) out.add(a)
  }
  return [...out]
}

function chunks(arr, size) {
  const out = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

const big = (v) => (typeof v === "bigint" ? v : BigInt(v))

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const NO_RESPONSE = Object.freeze({ status: null, json: null, retryAfterMs: null })

/** `Retry-After: <seconds>` → ms, or null when absent / not a positive number / no headers object. */
function parseRetryAfterMs(res) {
  const h = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null
  const s = Number(h)
  return Number.isFinite(s) && s > 0 ? s * 1000 : null
}

/** GET + JSON with a hard timeout. `{ status, json, retryAfterMs }`: status is the HTTP status (null on
 *  abort / network / parse error), json the parsed body on 2xx only. Never throws. */
async function getJsonStatus(fetchImpl, url, { timeoutMs = SOURCE_TIMEOUT_MS, headers = {} } = {}) {
  if (typeof fetchImpl !== "function") return NO_RESPONSE
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { signal: controller.signal, headers })
    if (!res) return NO_RESPONSE
    const status = Number.isInteger(res.status) ? res.status : null
    if (!res.ok) return { status, json: null, retryAfterMs: parseRetryAfterMs(res) }
    return { status, json: await res.json(), retryAfterMs: null }
  } catch {
    return NO_RESPONSE
  } finally {
    clearTimeout(timer)
  }
}

/** GET + JSON with a hard timeout; any failure (non-2xx, abort, parse) ⇒ null. Never throws. */
async function getJson(fetchImpl, url, opts) {
  return (await getJsonStatus(fetchImpl, url, opts)).json
}

/**
 * Source 1 — on-chain Chainlink. Feed resolution, in order:
 *   a. OrderExecutorV3 `tokenUsdFeeds(token)` when `v3Address` is set AND the registry says
 *      registered (its own feedDecimals are used);
 *   b. for an ETH-priced leg, `ethUsdFeed` (the keeper's resolved ETH_USD_FEED — env override
 *      first, else the chain default from eth-usd-feed.js);
 *   c. the CHAINLINK_USD_FEED_BY_CHAIN mirror for this chain.
 * No feed ⇒ null without a read. A registry read error falls through to b/c (the registry being
 * momentarily unreadable must not blind the leg to a feed the mirror knows about).
 *
 * @param {object} p
 * @param {string} p.token
 * @param {number|string} p.chainId
 * @param {{ readContract: Function }|null} p.publicClient
 * @param {string} [p.v3Address]
 * @param {string|null} [p.ethUsdFeed]
 * @param {number} p.nowSec
 * @param {number} p.maxAgeSec
 * @returns {Promise<{ price: number, ts: number, source: 'chainlink', feed: string, via: 'v3-registry'|'eth-usd-feed'|'mirror' }|null>}
 */
export async function readChainlinkUsd({ token, chainId, publicClient, v3Address, ethUsdFeed, nowSec, maxAgeSec }) {
  try {
    const addr = normalizeToken(token, chainId)
    if (!addr || !publicClient || typeof publicClient.readContract !== "function") return null

    let feed = null
    let decimals = null
    let via = null

    if (v3Address) {
      try {
        const r = await publicClient.readContract({
          address: v3Address,
          abi: TOKEN_USD_FEEDS_ABI,
          functionName: "tokenUsdFeeds",
          args: [addr],
        })
        const [f, feedDecimals, , , registered] = Array.isArray(r) ? r : []
        if (registered === true && typeof f === "string" && f.toLowerCase() !== ZERO_ADDRESS) {
          feed = f
          decimals = Number(feedDecimals)
          via = "v3-registry"
        }
      } catch {
        /* registry unreadable this cycle → fall through to the mirror */
      }
    }

    if (!feed && ethUsdFeed && ETH_PRICED_ADDRESSES.has(addr)) {
      feed = ethUsdFeed
      decimals = 8
      via = "eth-usd-feed"
    }

    if (!feed) {
      const m = CHAINLINK_USD_FEED_BY_CHAIN[Number(chainId)]?.[addr]
      if (!m) return null
      feed = m.feed
      decimals = m.decimals
      via = "mirror"
    }

    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null

    const round = await publicClient.readContract({ address: feed, abi: AGGREGATOR_V3_ABI, functionName: "latestRoundData" })
    const [roundId, answer, , updatedAt, answeredInRound] = Array.isArray(round) ? round : []
    const ans = big(answer)
    if (ans <= 0n) return null
    if (big(answeredInRound) < big(roundId)) return null
    const q = toQuote({ price: Number(ans) / 10 ** decimals, ts: Number(updatedAt), source: SOURCE_CHAINLINK, nowSec, maxAgeSec })
    return q ? { ...q, feed, via } : null
  } catch {
    return null
  }
}

/**
 * Source 2 — DefiLlama, batched: ONE request per 50 tokens (`prices/current/slug:a,slug:b,…`).
 * @returns {Promise<Map<string, { price: number, ts: number, source: 'defillama' }>>} keyed by
 *   normalized token; a token with no usable/fresh price is simply absent.
 */
export async function fetchDefiLlamaUsd({ tokens, chainId, fetchImpl, nowSec, maxAgeSec, timeoutMs = SOURCE_TIMEOUT_MS }) {
  const out = new Map()
  try {
    const slug = DEFILLAMA_CHAIN_SLUG[Number(chainId)]
    if (!slug) return out
    const addrs = uniqueNormalized(tokens, chainId)
    for (const chunk of chunks(addrs, BATCH_SIZE)) {
      const keys = chunk.map((a) => `${slug}:${a}`)
      const json = await getJson(fetchImpl, `https://coins.llama.fi/prices/current/${keys.join(",")}`, { timeoutMs })
      if (!json || typeof json !== "object") continue
      for (const a of chunk) {
        const row = json?.coins?.[`${slug}:${a}`]
        const q = toQuote({ price: row?.price, ts: row?.timestamp, source: SOURCE_DEFILLAMA, nowSec, maxAgeSec })
        if (q) out.set(a, q)
      }
    }
  } catch {
    /* never throws — whatever was parsed before the error stays */
  }
  return out
}

/**
 * Source 3 — CoinGecko simple/token_price, ONE contract address per request (the keyless-tier limit;
 * BATCH_SIZE is DefiLlama's), sequential with COINGECKO_REQUEST_DELAY_MS between requests, with
 * `include_last_updated_at=true` so the age gate has a timestamp. `apiKey` (COINGECKO_API_KEY) is
 * optional and sent as the demo-tier header; keyless works at the public rate limit.
 *
 * HTTP 429 is honoured: back off (Retry-After when given, clamped) and retry that token ONCE; a
 * second 429 makes it absent AND ends the leg for this cycle — no further request (keeping going
 * would be the opposite of honouring the limit). Any other non-2xx / junk body ⇒ that token absent,
 * the next token is still asked. The whole leg stops at COINGECKO_CYCLE_BUDGET_MS. `onNote` receives
 * a short reason whenever the leg stops early or a token is rejected (the per-cycle keeper log line).
 * `sleep` / `clock` are injectable so the tests run with zero waiting. Result shape unchanged.
 * @returns {Promise<Map<string, { price: number, ts: number, source: 'coingecko' }>>}
 */
export async function fetchCoinGeckoUsd({
  tokens,
  chainId,
  fetchImpl,
  nowSec,
  maxAgeSec,
  apiKey,
  timeoutMs = SOURCE_TIMEOUT_MS,
  requestDelayMs = COINGECKO_REQUEST_DELAY_MS,
  retryDelayMs = COINGECKO_RETRY_DELAY_MS,
  budgetMs = COINGECKO_CYCLE_BUDGET_MS,
  sleep = defaultSleep,
  clock = Date.now,
  onNote = () => {},
}) {
  const out = new Map()
  try {
    const platform = COINGECKO_PLATFORM[Number(chainId)]
    if (!platform) return out
    const addrs = uniqueNormalized(tokens, chainId)
    const headers = apiKey ? { "x-cg-demo-api-key": apiKey } : {}
    const startedAt = clock()
    for (let i = 0; i < addrs.length; i++) {
      const a = addrs[i]
      if (clock() - startedAt > budgetMs) {
        onNote(`budget ${budgetMs} ms exhausted, ${addrs.length - i} of ${addrs.length} token(s) not asked`)
        break
      }
      if (i > 0) await sleep(requestDelayMs)
      // ONE address per request — never `a,b,c` (HTTP 400 / 10012 on the keyless tier).
      const url =
        `https://api.coingecko.com/api/v3/simple/token_price/${platform}` +
        `?contract_addresses=${a}&vs_currencies=usd&include_last_updated_at=true`
      let r = await getJsonStatus(fetchImpl, url, { timeoutMs, headers })
      if (r.status === 429) {
        const wait = Math.min(Math.max(r.retryAfterMs ?? retryDelayMs, retryDelayMs), COINGECKO_RETRY_MAX_MS)
        await sleep(wait)
        r = await getJsonStatus(fetchImpl, url, { timeoutMs, headers })
        if (r.status === 429) {
          onNote(`429 twice on ${a} — ${addrs.length - i} of ${addrs.length} token(s) absent`)
          break
        }
      }
      if (r.status !== null && (r.status < 200 || r.status >= 300)) onNote(`HTTP ${r.status} on ${a}`)
      const json = r.json
      if (!json || typeof json !== "object") continue
      // CoinGecko echoes contract addresses lowercased; tolerate a checksummed echo anyway.
      const rows = new Map(Object.entries(json).map(([k, v]) => [String(k).toLowerCase(), v]))
      const row = rows.get(a)
      const q = toQuote({ price: row?.usd, ts: row?.last_updated_at, source: SOURCE_COINGECKO, nowSec, maxAgeSec })
      if (q) out.set(a, q)
    }
  } catch {
    /* never throws */
  }
  return out
}

/**
 * Per-CYCLE quote context: the executor creates one at the top of each cycle, registers every
 * active DCA token, then asks `legQuotes(token)` per leg. Off-chain sources are fetched ONCE per
 * cycle for the whole registered set (one DefiLlama request per 50 tokens; one CoinGecko request
 * PER TOKEN, sequential) and cached; Chainlink reads are memoized per token for the cycle. A token
 * first seen AFTER the batch went out gets one supplementary batch of its own — registration is an
 * optimisation, never a correctness requirement. `summaryLine()` is the per-cycle tally the executor
 * logs (`chainlink=n defillama=n coingecko=n`) so a silently absent source is visible in pm2 logs.
 *
 * @param {object} p
 * @param {number|string} p.chainId
 * @param {{ readContract: Function }|null} p.publicClient
 * @param {string} [p.v3Address]            ORDER_EXECUTOR_V3_ADDRESS ("" / undefined ⇒ mirror only)
 * @param {string|null} [p.ethUsdFeed]      the keeper's resolved ETH_USD_FEED
 * @param {Function} [p.fetchImpl]          defaults to globalThis.fetch; tests inject a fake
 * @param {() => number} [p.now]            unix SECONDS; tests inject a fixed clock
 * @param {object} [p.env]                  process.env by default (MAX_PRICE_AGE_SEC, COINGECKO_API_KEY)
 * @param {number|null} [p.maxAgeSec]       [goal 162 B] the largest quote age of THIS context, in seconds. Only the Split DCA
 *                                          decision gives one (basket-prices.js); absent ⇒ MAX_PRICE_AGE_SEC, as ever
 * @param {(ms: number) => Promise<void>} [p.sleep]  CoinGecko pacing / back-off; tests inject a no-op
 * @param {() => number} [p.clock]          ms clock for the CoinGecko leg budget; tests inject a fake
 * @returns {{ registerTokens: (tokens: unknown[]) => void, legQuotes: (token: string) => Promise<Array<{price:number, ts:number, source:string}>>, sourceSummary: () => Promise<null|{tokens:number, chainlink:number, defillama:number, coingecko:number, notes:string[]}>, summaryLine: () => Promise<string|null>, maxAgeSec: number }}
 */
export function createCycleQuoteContext({
  chainId,
  publicClient,
  v3Address,
  ethUsdFeed = null,
  fetchImpl = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000),
  env = process.env,
  maxAgeSec: givenMaxAgeSec = null,
  sleep = defaultSleep,
  clock = Date.now,
}) {
  const maxAgeSec = givenMaxAgeSec ?? getMaxPriceAgeSec(env)
  const apiKey = env && env.COINGECKO_API_KEY ? String(env.COINGECKO_API_KEY) : undefined
  const registered = new Set()
  const chainlinkMemo = new Map() // addr -> Promise<quote|null>
  const supplementary = new Map() // addr -> Promise<batch> for tokens seen after the main batch
  let mainBatch = null // Promise<batch>, created on first use
  const batches = [] // every off-chain batch promise this cycle (main + supplementary) — for the tally
  const geckoNotes = [] // why the CoinGecko leg stopped early / rejected a token — for the log line

  async function fetchBatch(addrs) {
    const nowSec = now()
    const [llama, gecko] = await Promise.all([
      fetchDefiLlamaUsd({ tokens: addrs, chainId, fetchImpl, nowSec, maxAgeSec }),
      fetchCoinGeckoUsd({ tokens: addrs, chainId, fetchImpl, nowSec, maxAgeSec, apiKey, sleep, clock, onNote: (n) => geckoNotes.push(n) }),
    ])
    return { llama, gecko, covered: new Set(addrs) }
  }

  function registerTokens(tokens) {
    for (const t of Array.isArray(tokens) ? tokens : []) {
      const a = normalizeToken(t, chainId)
      if (a) registered.add(a)
    }
  }

  async function offchainFor(addr) {
    if (!mainBatch) {
      registered.add(addr)
      mainBatch = fetchBatch([...registered])
      batches.push(mainBatch)
    }
    const batch = await mainBatch
    if (batch.covered.has(addr)) return batch
    if (!supplementary.has(addr)) {
      const p = fetchBatch([addr])
      supplementary.set(addr, p)
      batches.push(p)
    }
    return supplementary.get(addr)
  }

  async function legQuotes(token) {
    const addr = normalizeToken(token, chainId)
    if (!addr) return []
    if (!chainlinkMemo.has(addr)) {
      chainlinkMemo.set(
        addr,
        readChainlinkUsd({ token: addr, chainId, publicClient, v3Address: v3Address || undefined, ethUsdFeed, nowSec: now(), maxAgeSec }).catch(() => null),
      )
    }
    const [cl, off] = await Promise.all([chainlinkMemo.get(addr), offchainFor(addr).catch(() => null)])
    const quotes = []
    if (cl) quotes.push(cl)
    const l = off?.llama?.get(addr)
    if (l) quotes.push(l)
    const g = off?.gecko?.get(addr)
    if (g) quotes.push(g)
    return quotes // trust order: chainlink, defillama, coingecko
  }

  /**
   * [fix/unpriced-ack-paths] Per-cycle tally: DISTINCT tokens with a fresh quote per source over
   * everything read this cycle (every batch, every memoized Chainlink read), plus the CoinGecko leg's
   * notes. null when nothing was asked (an idle cycle logs nothing). Never throws.
   */
  async function sourceSummary() {
    if (chainlinkMemo.size === 0 && batches.length === 0) return null
    let chainlink = 0
    for (const p of chainlinkMemo.values()) if (await p) chainlink++
    const llama = new Set()
    const gecko = new Set()
    for (const p of batches) {
      const b = await p.catch(() => null)
      if (!b) continue
      for (const k of b.llama.keys()) llama.add(k)
      for (const k of b.gecko.keys()) gecko.add(k)
    }
    const tokens = new Set([...registered, ...chainlinkMemo.keys()]).size
    return { tokens, chainlink, defillama: llama.size, coingecko: gecko.size, notes: [...geckoNotes] }
  }

  /** The ONE line per cycle the executor logs — a silently absent source shows as `=0` with its reason. */
  async function summaryLine() {
    const s = await sourceSummary()
    if (!s) return null
    const tail = s.notes.length ? ` (coingecko: ${s.notes.join("; ")})` : ""
    return `DCA price sources: tokens=${s.tokens} chainlink=${s.chainlink} defillama=${s.defillama} coingecko=${s.coingecko}${tail}`
  }

  return { registerTokens, legQuotes, sourceSummary, summaryLine, maxAgeSec }
}
