// feed-registry-reader.js — the on-chain read behind trust-class.js's createFeedRegistry (ADR-028 §4.1,
// goal 150 details A.2; owner answer 1, 2026-11-30: the registry is a mapping, so it is asked per token).

import { decodeFunctionResult, encodeFunctionData } from "viem"
import { MULTICALL3_ADDRESS, chunksOf, decodeAggregate3, encodeAggregate3 } from "./multicall3.js"
import { TOKEN_USD_FEEDS_ABI } from "./price-sources.js"

/** `tokenUsdFeeds` lookups per Multicall3 call. */
export const REGISTRY_CHUNK = 100

/**
 * `readFeeds` for createFeedRegistry: `tokenUsdFeeds(token)` on this chain's V3 executor, 100 tokens per
 * Multicall3 call. The only target is OUR executor and the call is a mapping getter, so no code named by an
 * order runs here. A chunk whose call fails gives no answers (its tokens keep what they had); the other
 * chunks are still read. With no V3 executor on the chain there is no registry: nothing is asked and every
 * row is UNTRUSTED.
 *
 * @param {{ call: (req: { to: string, data: string }) => Promise<{ data?: string }>, v3Address?: string|null, onCall?: () => void }} deps
 */
export function createRegistryReader({ call, v3Address, onCall = () => {} }) {
  return async function readFeeds(tokens) {
    const out = new Map()
    if (!v3Address) return out
    for (const chunk of chunksOf(tokens, REGISTRY_CHUNK)) {
      try {
        const calls = chunk.map((token) => ({
          target: v3Address,
          callData: encodeFunctionData({ abi: TOKEN_USD_FEEDS_ABI, functionName: "tokenUsdFeeds", args: [token] }),
        }))
        onCall()
        const res = await call({ to: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) })
        const results = decodeAggregate3(res?.data, chunk.length)
        results.forEach((r, i) => {
          if (!r.success) return
          try {
            const decoded = decodeFunctionResult({ abi: TOKEN_USD_FEEDS_ABI, functionName: "tokenUsdFeeds", data: r.returnData })
            const [feed, , , , registered] = decoded
            if (typeof registered === "boolean") out.set(chunk[i], { registered, feed: typeof feed === "string" ? feed : null })
          } catch {
            /* an answer that does not decode is no answer */
          }
        })
      } catch {
        /* this chunk gave no answers; its tokens keep what they had */
      }
    }
    return out
  }
}
