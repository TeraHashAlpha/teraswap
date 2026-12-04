// trust-class.js — ADR-028 §4.1 / goal 150 details A: every order is TRUSTED or UNTRUSTED, decided from
// the SIGNED order alone.
//
//   TRUSTED    tokenIn has a USD feed registered in this chain's executor (`tokenUsdFeeds`, read on-chain)
//              AND priceFeed is the zero address or that registered feed.
//   UNTRUSTED  everything else. tokenOut does not decide the class.
//
// Why it matters: `canExecute` (TeraSwapOrderExecutorV3.sol:361-409) calls `order.priceFeed.latestRoundData()`
// and `order.tokenIn.balanceOf / allowance`, contracts NAMED BY THE ORDER'S SIGNER, and anyone can create an
// order for free. A trusted row touches only contracts the owner registered, so it cannot burn gas and may be
// asked in a batch; an untrusted row is asked alone, with a gas limit (order-scan.js).
//
// The same rule lives in the app (src/lib/order-engine/trust-class.ts); both are run against the same 30
// orders (fixtures/trust-class.fixture.json) and against each other.
//
// THE REGISTRY CANNOT BE LISTED: `tokenUsdFeeds` is a mapping (V3:229), the chain answers only for a token
// it is asked about (owner answer 1, 2026-11-30). createFeedRegistry therefore asks per token: every distinct
// tokenIn of the active rows, once when first seen and again every hour. When a read fails the last good
// answer is kept; a token with no good answer yet is not registered, so its rows are UNTRUSTED (stricter,
// never looser).

// This file imports nothing (the app's test imports it to compare the two sides); the on-chain read is
// feed-registry-reader.js.

export const TRUSTED = "trusted"
export const UNTRUSTED = "untrusted"

/** How long one on-chain answer about a token is used before it is asked again (details A.2: every hour). */
export const REGISTRY_REFRESH_MS = 3_600_000
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

/** Lower-case form of a well-formed address; null for anything else (never trimmed, never repaired). */
export function normalizeAddress(value) {
  return typeof value === "string" && ADDRESS_RE.test(value) ? value.toLowerCase() : null
}

function feedFor(registry, token) {
  if (!registry) return null
  const raw = typeof registry.get === "function" ? registry.get(token) : Object.hasOwn(registry, token) ? registry[token] : null
  const feed = normalizeAddress(raw)
  return feed && feed !== ZERO_ADDRESS ? feed : null
}

/**
 * The class of one signed order.
 * @param {{ tokenIn?: unknown, priceFeed?: unknown }|null|undefined} order  the signed fields (a row's order_data)
 * @param {Map<string, string>|Record<string, string>|null|undefined} registry  lower-case token → its registered feed
 * @returns {"trusted"|"untrusted"}
 */
export function classifyOrder(order, registry) {
  const tokenIn = normalizeAddress(order?.tokenIn)
  const priceFeed = normalizeAddress(order?.priceFeed)
  if (!tokenIn || !priceFeed) return UNTRUSTED
  const feed = feedFor(registry, tokenIn)
  if (!feed) return UNTRUSTED
  return priceFeed === ZERO_ADDRESS || priceFeed === feed ? TRUSTED : UNTRUSTED
}

/**
 * The keeper's view of the executor's feed registry: what the chain last answered for each token asked.
 *
 * `readFeeds(tokens)` resolves to a Map token → `{ registered, feed }` holding ONLY the tokens the chain
 * answered for (a token missing from it, or a rejected promise, is "no answer": the previous answer stays).
 *
 * @param {{
 *   readFeeds: (tokens: string[]) => Promise<Map<string, { registered: boolean, feed: string|null }>>,
 *   now?: () => number,
 *   refreshMs?: number,
 * }} deps
 */
export function createFeedRegistry({ readFeeds, now = Date.now, refreshMs = REGISTRY_REFRESH_MS }) {
  /** token → { feed: string|null, at: number }. feed null = the chain said "not registered". */
  const answers = new Map()
  let lastGoodAt = null
  let lastFailedAt = null

  return {
    /**
     * Bring the answers up to date for the tokens in play: asks the chain for each one never answered and
     * each one whose answer is `refreshMs` old. Never throws; a failed read changes nothing.
     * @param {Iterable<unknown>} tokens  the tokenIn of every active row read this cycle
     * @returns {Promise<{ asked: number, answered: number, failed: number }>}
     */
    async sync(tokens) {
      const t = now()
      const live = new Set()
      for (const raw of tokens) {
        const token = normalizeAddress(raw)
        if (token && token !== ZERO_ADDRESS) live.add(token)
      }
      const due = [...live].filter((token) => {
        const a = answers.get(token)
        return !a || t - a.at >= refreshMs
      })
      // An answer about a token no active row names any more is dropped once it is stale (bounded memory).
      for (const [token, a] of answers) if (!live.has(token) && t - a.at >= refreshMs) answers.delete(token)
      if (due.length === 0) return { asked: 0, answered: 0, failed: 0 }

      let got = null
      try {
        got = await readFeeds(due)
      } catch {
        got = null
      }
      let answered = 0
      for (const token of due) {
        const a = got && typeof got.get === "function" ? got.get(token) : null
        if (!a || typeof a.registered !== "boolean") continue
        const feed = a.registered ? normalizeAddress(a.feed) : null
        // "registered" with no usable feed address is not an answer this code understands: keep the last one.
        if (a.registered && (!feed || feed === ZERO_ADDRESS)) continue
        answers.set(token, { feed, at: t })
        answered++
      }
      const failed = due.length - answered
      if (answered > 0) lastGoodAt = t
      if (failed > 0) lastFailedAt = t
      return { asked: due.length, answered, failed }
    },
    /** The registered feed of `token` (lower case), or null: not registered, or never answered. */
    feedOf(token) {
      const key = normalizeAddress(token)
      return key ? (answers.get(key)?.feed ?? null) : null
    },
    /** The class of one signed order against the answers held now. */
    classify(order) {
      return classifyOrder(order, this)
    },
    /** Map-like read used by classifyOrder. */
    get(token) {
      return answers.get(token)?.feed ?? null
    },
    /** For /health and the cycle line: how many tokens are held, how many of them registered. */
    stats() {
      let registered = 0
      for (const a of answers.values()) if (a.feed) registered++
      return { tokens: answers.size, registered, lastGoodAt, lastFailedAt }
    },
  }
}
