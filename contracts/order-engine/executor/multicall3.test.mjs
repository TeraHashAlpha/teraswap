// [goal 150b R6.1 / audit A114 L-1] An aggregate3 answer that does not hold exactly one result per call is NO answer:
// never mapped to rows by position. The auditor's mutant B9 (multicall3.js:67 `results.length < expected` instead of
// `!==`) let a LONGER answer through; these tests fail with it.
//
// Run: node --test contracts/order-engine/executor/multicall3.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { encodeFunctionResult } from "viem"

import { MULTICALL3_ABI, MULTICALL3_ADDRESS, decodeAggregate3 } from "./multicall3.js"
import { askTrusted } from "./order-scan.js"

const answer = (n) =>
  encodeFunctionResult({
    abi: MULTICALL3_ABI,
    functionName: "aggregate3",
    result: Array.from({ length: n }, (_, i) => ({ success: true, returnData: `0x${(i + 1).toString(16).padStart(64, "0")}` })),
  })

describe("decodeAggregate3: exactly one result per call, or no answer at all", () => {
  test("as many results as calls: decoded, in order", () => {
    const r = decodeAggregate3(answer(3), 3)
    assert.deepEqual(r.map((x) => BigInt(x.returnData)), [1n, 2n, 3n])
  })

  test("a LONGER answer throws (mutant B9 decoded it)", () => {
    assert.throws(() => decodeAggregate3(answer(4), 3), /aggregate3 answered 4 results for 3 calls/)
    assert.throws(() => decodeAggregate3(answer(101), 100), /aggregate3 answered 101 results for 100 calls/)
  })

  test("a SHORTER answer throws", () => {
    assert.throws(() => decodeAggregate3(answer(2), 3), /aggregate3 answered 2 results for 3 calls/)
    assert.throws(() => decodeAggregate3(answer(0), 1), /aggregate3 answered 0 results for 1 calls/)
  })
})

describe("askTrusted with an answer of the wrong length: every row of the chunk is unknown this cycle, none mapped by position", () => {
  const items = Array.from({ length: 3 }, (_, i) => ({ id: `row-${i}`, to: "0x686b4f812291F4De238E59ED00BA6dD6129e60a0", data: `0xab${i}` }))
  for (const n of [4, 2]) {
    test(`${n} results for 3 calls, and the single calls fail too: no answer for any row`, async () => {
      const asked = await askTrusted({
        items,
        call: async ({ to }) => {
          if (to === MULTICALL3_ADDRESS) return { data: answer(n) }
          throw new Error("HTTP request failed. Status: 503")
        },
      })
      assert.equal(asked.answers.size, 0)
      assert.equal(asked.failedChunks, 1)
      assert.equal(asked.unanswered, 3)
    })
  }

  test("the chunk is then asked again one row per call: each row gets ITS own answer", async () => {
    const asked = await askTrusted({
      items,
      call: async ({ to, data }) => (to === MULTICALL3_ADDRESS ? { data: answer(4) } : { data: `0x${data.slice(-1).padStart(64, "0")}` }),
    })
    assert.deepEqual([...asked.answers].map(([id, a]) => [id, BigInt(a.returnData)]), [["row-0", 0n], ["row-1", 1n], ["row-2", 2n]])
    assert.equal(asked.singles, 3)
  })
})
