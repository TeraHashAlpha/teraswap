// [goal 150 details B.7 / owner 2026-11-18] The keeper's read of the DCA freeze flag fails CLOSED: any error,
// a timeout, a missing row or a malformed value = frozen for this cycle.
//
// Run: node --test contracts/order-engine/executor/freeze-read.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { FREEZE_READ_TIMEOUT_MS, readDcaFreeze } from "./freeze-read.js"

const answer = (status, body) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

describe("readDcaFreeze", () => {
  test("a readable row saying frozen: false is the ONLY thing that lets DCA through", async () => {
    assert.deepEqual(await readDcaFreeze({ supabaseFetch: answer(200, [{ frozen: false, reason: null }]) }), { frozen: false, reason: null, unreadable: false })
    assert.deepEqual(await readDcaFreeze({ supabaseFetch: answer(200, [{ frozen: false, reason: "left over" }]) }), { frozen: false, reason: "left over", unreadable: false })
  })

  test("a readable row saying frozen: true is frozen, with its reason", async () => {
    assert.deepEqual(await readDcaFreeze({ supabaseFetch: answer(200, [{ frozen: true, reason: "incident 42" }]) }), { frozen: true, reason: "incident 42", unreadable: false })
    assert.deepEqual(await readDcaFreeze({ supabaseFetch: answer(200, [{ frozen: true }]) }), { frozen: true, reason: null, unreadable: false })
  })

  test("the request is the circuit_breaker row id='dca', with a time limit", async () => {
    const seen = []
    await readDcaFreeze({
      supabaseFetch: async (path, options) => {
        seen.push({ path, signal: options?.signal })
        return new Response('[{"frozen":false}]', { status: 200 })
      },
    })
    assert.equal(seen[0].path, "circuit_breaker?id=eq.dca&select=frozen,reason")
    assert.ok(seen[0].signal instanceof AbortSignal)
    assert.equal(FREEZE_READ_TIMEOUT_MS, 10_000)
  })

  const closedCases = {
    "HTTP 500": answer(500, { message: "boom" }),
    "HTTP 404 (the table does not exist)": answer(404, { message: 'relation "circuit_breaker" does not exist' }),
    "HTTP 401": answer(401, { message: "JWT expired" }),
    "the row is missing": answer(200, []),
    "the answer is not a list": answer(200, { frozen: false }),
    "the answer is null": answer(200, null),
    "the answer is not JSON": answer(200, "<html>gateway</html>"),
    "frozen is the string false": answer(200, [{ frozen: "false" }]),
    "frozen is 0": answer(200, [{ frozen: 0 }]),
    "frozen is null": answer(200, [{ frozen: null }]),
    "frozen is absent": answer(200, [{ reason: null }]),
    "the row is not an object": answer(200, ["frozen"]),
    "the first row is null": answer(200, [null]),
    "the read throws (network)": async () => {
      throw new TypeError("fetch failed")
    },
    "no Response at all": async () => undefined,
  }
  for (const [name, supabaseFetch] of Object.entries(closedCases)) {
    test(`FROZEN: ${name}`, async () => {
      const flag = await readDcaFreeze({ supabaseFetch })
      assert.equal(flag.frozen, true)
      assert.equal(flag.unreadable, true)
      assert.match(flag.reason, /^the freeze flag could not be read \(.+\); treated as frozen for this cycle$/)
    })
  }

  test("FROZEN: no answer within the time limit (the read is aborted, not waited for)", async () => {
    const started = Date.now()
    const flag = await readDcaFreeze({
      timeoutMs: 40,
      supabaseFetch: (_path, { signal }) =>
        new Promise((_resolve, reject) => {
          // A real request holds a socket, and a socket keeps the process alive. AbortSignal.timeout's own
          // timer does not (it is unref'd on Node 20 and 22, CI's versions): without something standing in
          // for the socket the process would have nothing left to wait for and the test runner would end.
          const socket = setInterval(() => {}, 1_000)
          signal.addEventListener("abort", () => {
            clearInterval(socket)
            reject(signal.reason)
          })
        }),
    })
    assert.equal(flag.frozen, true)
    assert.equal(flag.why, "no answer in 40 ms")
    assert.ok(Date.now() - started < 2_000)
  })

  test("FROZEN: a frozen:false that arrives after the time limit does not count", async () => {
    const flag = await readDcaFreeze({
      timeoutMs: 30,
      supabaseFetch: (_path, { signal }) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(new Response('[{"frozen":false}]', { status: 200 })), 300)
          signal.addEventListener("abort", () => {
            clearTimeout(t)
            reject(signal.reason)
          })
        }),
    })
    assert.equal(flag.frozen, true)
    assert.equal(flag.unreadable, true)
  })

  test("the cause never carries a URL, a key or the response body", async () => {
    const leaky = async () => new Response('{"message":"SECRET-BODY https://db.example/rest/v1?apikey=abc"}', { status: 500 })
    const thrower = async () => {
      throw new Error("request to https://db.example/rest/v1/circuit_breaker?apikey=abc failed")
    }
    for (const supabaseFetch of [leaky, thrower]) {
      const flag = await readDcaFreeze({ supabaseFetch })
      const text = JSON.stringify(flag)
      assert.equal(/https?:|apikey|SECRET-BODY|db\.example/.test(text), false, text)
    }
  })
})

describe("executor.js reads the flag through readDcaFreeze and treats anything but a readable false as frozen", () => {
  const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")

  test("readFreezeFlag is readDcaFreeze with the default limit", () => {
    const body = SRC.slice(SRC.indexOf("async function readFreezeFlag() {"), SRC.indexOf("\n}\n", SRC.indexOf("async function readFreezeFlag() {")))
    assert.ok(body.includes("await readDcaFreeze({ supabaseFetch })"))
    assert.equal(body.includes("frozen: false"), false, "readFreezeFlag has a branch that answers `not frozen` by itself")
  })

  test("the cycle is frozen unless the flag says false, and a throw from the read is frozen too", () => {
    const begin = SRC.slice(SRC.indexOf("async function beginCycleObservability("), SRC.indexOf("\n  return ctx\n}"))
    assert.ok(begin.includes("ctx.frozen = flag.frozen !== false"))
    const afterRead = begin.slice(begin.indexOf("const flag = await readFreezeFlag()"))
    const catchBlock = afterRead.slice(afterRead.indexOf("} catch {"), afterRead.indexOf("  try {", afterRead.indexOf("} catch {")))
    assert.ok(catchBlock.includes("ctx.frozen = true"), "a failed freeze read must leave the cycle frozen")
    assert.equal(SRC.includes("treating as NOT frozen"), false)
  })
})
