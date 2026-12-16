// [goal 168b S-2, audit A123] Every failed Telegram send in the keeper, for ANY alert, logs ONE line naming the alert's
// kind and its basket or order id ("none" when it has neither), and resolves false; an HTTP 2xx resolves true with no line.
// Before, sendTelegramAlert never read the answer: a 429 or a 502 counted as sent and said nothing; only a thrown fetch
// logged, with neither the kind nor the id.
//
// Run: node --test contracts/order-engine/executor/alert-send-failed.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import {
  sendTelegramAlert,
  sendTelegramHeartbeat,
  alertNewDcaPosition,
  alertNewSplitDcaBasket,
  createLowGasAlerter,
  alertUnexplainedOutflow,
  alertRpcAuth,
  alertOps,
  deliverOpsAlert,
  createOpsAlertGate,
} from "./alert.js"

let lines = []
let answer = 200
const saved = { token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID }
beforeEach(() => {
  lines = []
  answer = 200
  process.env.TELEGRAM_BOT_TOKEN = "test-token-0123456789"
  process.env.TELEGRAM_CHAT_ID = "42"
  for (const level of ["error", "warn", "log"]) mock.method(console, level, (...args) => void lines.splice(lines.length, 0, args.map(String).join(" ")))
  mock.method(globalThis, "fetch", async () => {
    if (answer === "network") throw new TypeError("fetch failed")
    return new Response(JSON.stringify({ ok: answer === 200 }), { status: answer, headers: { "content-type": "application/json" } })
  })
})
afterEach(() => {
  mock.restoreAll()
  for (const [k, v] of [["TELEGRAM_BOT_TOKEN", saved.token], ["TELEGRAM_CHAT_ID", saved.chat]]) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const failed = () => lines.filter((l) => l.startsWith("[ALERT] Telegram send failed:"))

/** Every alert the keeper sends, with the kind and id its failed line must name. */
const SENDERS = [
  ["sendTelegramAlert", () => sendTelegramAlert("x", { kind: "k", id: "order-1" }), "k", "order-1"],
  ["sendTelegramAlert, unnamed", () => sendTelegramAlert("x"), "unnamed", "none"],
  ["heartbeat", () => sendTelegramHeartbeat({ totalCycles: 1, totalExecuted: 0, totalErrors: 0 }), "heartbeat", "none"],
  ["new DCA position", () => alertNewDcaPosition({ tokenInSymbol: "USDC", tokenOutSymbol: "WETH", amountInHuman: 1, dcaInterval: 60, dcaTotal: 2, perChunkHuman: 0.5 }, 0), "new-dca-position", "none"],
  ["new Split DCA basket", () => alertNewSplitDcaBasket({ tokenInSymbol: "USDC", capitalHuman: "1", legs: [], cadence: 86400, cycles: 6, basketId: "basket-7" }, 0), "new-split-dca-basket", "basket-7"],
  ["low gas", () => createLowGasAlerter({ cooldownMs: 0 }).alert({ balanceEth: "0.001", gasUsdValue: 1, thresholdUsd: 5 }, 0), "low-gas", "none"],
  ["unexplained outflow", () => alertUnexplainedOutflow({ outflowEth: 1, thresholdEth: 0.5, walletAddress: "0x0000000000000000000000000000000000000001" }, 0), "unexplained-outflow", "none"],
  ["rpc auth", () => alertRpcAuth({ phase: "runtime", chainId: 8453, source: "RPC_URL", signal: "401", consecutive: 3, threshold: 3, origin: "cycle" }), "rpc-auth-runtime", "none"],
  ["ops", () => alertOps({ kind: "reconcile-pending", detail: "d", id: "order-2" }, 0), "reconcile-pending", "order-2"],
  ["ops, no id", () => alertOps({ kind: "rpc", detail: "d" }, 0), "rpc", "none"],
  ["ops through the cooldown gate", () => createOpsAlertGate({ cooldownMs: 600_000 }).alert({ kind: "failed-exec", detail: "d", id: "order-3" }, 0), "failed-exec", "order-3"],
  ["leg alert (deliverOpsAlert)", () => deliverOpsAlert({ kind: "basket-leg-stopped", detail: "d", id: "basket-9" }, 0), "basket-leg-stopped", "basket-9"],
]

describe("[168b S-2] a failed Telegram send logs one line with the alert's kind and id", () => {
  for (const mode of [429, 502, "network", "unconfigured"]) {
    for (const [name, send, kind, id] of SENDERS) {
      test(`${mode}: ${name}`, async () => {
        if (mode === "unconfigured") delete process.env.TELEGRAM_BOT_TOKEN
        else answer = mode
        await send()
        const got = failed()
        assert.equal(got.length, 1, `one line: ${JSON.stringify(lines)}`)
        assert.ok(got[0].includes(`kind=${kind} id=${id} `), got[0])
        assert.ok(!got[0].includes("test-token-0123456789"), "never the bot token")
        if (typeof mode === "number") assert.ok(got[0].includes(`HTTP ${mode}`), got[0])
        if (mode === "unconfigured") assert.ok(got[0].includes("not configured"), got[0])
      })
    }
  }

  test("the answer: true only on an HTTP 2xx (sendTelegramAlert, deliverOpsAlert)", async () => {
    assert.equal(await sendTelegramAlert("x", { kind: "k" }), true)
    assert.equal(await deliverOpsAlert({ kind: "basket-leg-unfunded", detail: "d", id: "b" }, 0), true)
    assert.deepEqual(failed(), [], "control: nothing logged when delivered")
    for (const a of [429, 502, 400, "network"]) {
      answer = a
      assert.equal(await sendTelegramAlert("x", { kind: "k" }), false, `${a}`)
      assert.equal(await deliverOpsAlert({ kind: "basket-leg-unfunded", detail: "d", id: "b" }, 0), false, `${a}`)
    }
    answer = 200
    delete process.env.TELEGRAM_BOT_TOKEN
    assert.equal(await sendTelegramAlert("x", { kind: "k" }), false, "unconfigured")
  })

  test("alertOps still returns its body; the gate passes the alert whole (its id) to send", async () => {
    const body = await alertOps({ kind: "rpc", detail: "d" }, 0)
    assert.match(body, /Ops issue: rpc/)
    const sent = []
    const gate = createOpsAlertGate({ send: async (p) => void sent.splice(sent.length, 0, p), cooldownMs: 600_000, now: () => 0 })
    await gate.alert({ kind: "failed-exec", detail: "d", id: "o" }, 0)
    await gate.alert({ kind: "x", detail: "d" }, 0)
    assert.deepEqual(sent, [{ kind: "failed-exec", detail: "d", id: "o" }, { kind: "x", detail: "d" }])
  })
})
