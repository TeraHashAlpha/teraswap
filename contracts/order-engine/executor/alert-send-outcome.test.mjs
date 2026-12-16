// [goal 168d R3-2, audit A123c] How a Telegram send ended (alert.js TELEGRAM_OUTCOMES), so a Split DCA leg alert whose
// send TIMED OUT (no answer in 10 s, the request aborted by the keeper's limit) backs off, and a refusal or a 429 keeps
// the 10-minute retry (executor.js). sendTelegramAlert's answer and lines are unchanged (alert-send-failed.test.mjs).
//   O1  each answer's outcome: 2xx delivered; 429 rate-limited; 400, 403, 404 refused; 500, 502 and a failed request
//       failed; no answer within 10 s timeout; Telegram not configured;
//   O2  sendTelegramAlert answers true only for delivered, with the same one line for every other outcome;
//   O3  an abort that is NOT the time limit (a request ended by another error) is "failed", never "timeout".
//
// Run: node --test contracts/order-engine/executor/alert-send-outcome.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { TELEGRAM_DELIVERED, TELEGRAM_OUTCOMES, deliverOpsAlert, deliverOpsAlertOutcome, sendTelegramAlert } from "./alert.js"

let lines = []
let answer = 200
const saved = { token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID }
beforeEach(() => {
  lines = []
  answer = 200
  process.env.TELEGRAM_BOT_TOKEN = "test-token-0123456789"
  process.env.TELEGRAM_CHAT_ID = "42"
  mock.timers.enable({ apis: ["setTimeout"] })
  for (const level of ["error", "warn", "log"]) mock.method(console, level, (...args) => void lines.splice(lines.length, 0, args.map(String).join(" ")))
  mock.method(globalThis, "fetch", async (_url, init = {}) => {
    if (answer === "network") throw new TypeError("fetch failed")
    if (answer === "aborted-elsewhere") throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
    if (answer === "hang") {
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), { once: true })
      })
    }
    return new Response(JSON.stringify({ ok: answer === 200 }), { status: answer, headers: { "content-type": "application/json" } })
  })
})
afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
  for (const [k, v] of [["TELEGRAM_BOT_TOKEN", saved.token], ["TELEGRAM_CHAT_ID", saved.chat]]) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

/** Runs a send to its end, the 10 s limit advanced when the request hangs. */
async function settle(p) {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r))
    mock.timers.tick(1_000)
  }
  return p
}

const failedLines = () => lines.filter((l) => l.startsWith("[ALERT] Telegram send failed:"))

describe("[168d R3-2] a Telegram send's outcome", () => {
  const CASES = [
    [200, TELEGRAM_DELIVERED],
    [201, TELEGRAM_DELIVERED],
    [429, TELEGRAM_OUTCOMES.rateLimited],
    [400, TELEGRAM_OUTCOMES.refused],
    [403, TELEGRAM_OUTCOMES.refused],
    [404, TELEGRAM_OUTCOMES.refused],
    [500, TELEGRAM_OUTCOMES.failed],
    [502, TELEGRAM_OUTCOMES.failed],
    ["network", TELEGRAM_OUTCOMES.failed],
    ["hang", TELEGRAM_OUTCOMES.timeout],
  ]
  for (const [a, want] of CASES) {
    test(`O1: ${a}: ${want}`, async () => {
      answer = a
      assert.equal(await settle(deliverOpsAlertOutcome({ kind: "basket-leg-stopped", detail: "d", id: "basket-1" }, 0)), want)
      assert.equal(failedLines().length, want === TELEGRAM_DELIVERED ? 0 : 1, "one line for a send that did not deliver")
    })
  }

  test("O1: Telegram not configured: not-configured", async () => {
    delete process.env.TELEGRAM_BOT_TOKEN
    assert.equal(await deliverOpsAlertOutcome({ kind: "basket-leg-stopped", detail: "d", id: "basket-1" }, 0), TELEGRAM_OUTCOMES.notConfigured)
  })

  test("O2: sendTelegramAlert and deliverOpsAlert answer true only when delivered, with the same line as before", async () => {
    for (const [a, want] of CASES) {
      answer = a
      lines = []
      assert.equal(await settle(sendTelegramAlert("x", { kind: "k", id: "order-1" })), want === TELEGRAM_DELIVERED, `sendTelegramAlert on ${a}`)
      assert.equal(await settle(deliverOpsAlert({ kind: "k", detail: "d", id: "order-1" }, 0)), want === TELEGRAM_DELIVERED, `deliverOpsAlert on ${a}`)
      const f = failedLines()
      if (want === TELEGRAM_DELIVERED) assert.deepEqual(f, [])
      else {
        assert.equal(f.length, 2)
        const why = typeof a === "number" ? `(HTTP ${a})` : a === "network" ? "(TypeError: fetch failed)" : "(AbortError: This operation was aborted)"
        for (const l of f) assert.equal(l, `[ALERT] Telegram send failed: kind=k id=order-1 ${why}`)
      }
    }
  })

  test("O3: a request aborted by anything but the time limit is failed, never timeout", async () => {
    answer = "aborted-elsewhere"
    assert.equal(await settle(deliverOpsAlertOutcome({ kind: "basket-leg-stopped", detail: "d", id: "basket-1" }, 0)), TELEGRAM_OUTCOMES.failed)
  })
})
