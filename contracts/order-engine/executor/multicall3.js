// multicall3.js — the one batched read the keeper makes (ADR-028): Multicall3 `aggregate3` with
// allowFailure, so one inner call that reverts loses only its own answer.
//
// Who may share a batch is decided by the CALLERS, and it is narrow on purpose (ADR-028 §3, §4.3):
//   - trust-class.js   `tokenUsdFeeds(token)` on OUR executor (a mapping getter: no foreign code runs);
//   - order-scan.js    `canExecute` of TRUSTED rows only (every contract such a row touches is one the
//                      owner registered). An UNTRUSTED row never goes through this module.
// Pure: encode / decode only. The eth_call itself is the caller's (so the caller owns its gas and errors).

import { decodeFunctionResult, encodeFunctionData } from "viem"

/** Multicall3: the same address on Ethereum, Base and Arbitrum One (and every chain it is deployed to). */
export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11"

export const MULTICALL3_ABI = [
  {
    name: "aggregate3",
    type: "function",
    stateMutability: "payable",
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      {
        name: "returnData",
        type: "tuple[]",
        components: [
          { name: "success", type: "bool" },
          { name: "returnData", type: "bytes" },
        ],
      },
    ],
  },
]

/**
 * Calldata for `aggregate3(calls)`; every inner call is sent with allowFailure = true.
 * @param {{ target: string, callData: string }[]} calls
 * @returns {`0x${string}`}
 */
export function encodeAggregate3(calls) {
  return encodeFunctionData({
    abi: MULTICALL3_ABI,
    functionName: "aggregate3",
    args: [calls.map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }))],
  })
}

/**
 * The per-call results of one `aggregate3` answer, in the order the calls were sent. Throws when the
 * answer is not an aggregate3 result or does not hold exactly `expected` entries: a short or long answer
 * is no answer (the caller treats the whole chunk as failed), never a guess about which row it is for.
 * @param {`0x${string}`} data
 * @param {number} expected
 * @returns {{ success: boolean, returnData: `0x${string}` }[]}
 */
export function decodeAggregate3(data, expected) {
  const results = decodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", data })
  if (!Array.isArray(results) || results.length !== expected) {
    throw new Error(`aggregate3 answered ${Array.isArray(results) ? results.length : "no"} results for ${expected} calls`)
  }
  return results.map((r) => ({ success: r.success === true, returnData: r.returnData }))
}

/** `list` cut into consecutive pieces of at most `size`. */
export function chunksOf(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}
