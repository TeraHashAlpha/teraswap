#!/usr/bin/env node
// measure-swapfailed-node.mjs — goal 168 commit 1, a MEASUREMENT (changes nothing in the keeper).
//
// Question (A122b R2-1): when the V3 executor reverts with SwapFailed(bytes) around the ROUTER's own revert, does a public
// Base node print the router's words in its JSON-RPC error `message`? The keeper's shortfall rule (leg-unfunded.js) reads
// the outer error's text, so a node that does would make a router failure look like the owner being short.
//
// How: an eth_call (and an eth_estimateGas, the call the keeper's send really makes) with a state override that puts, at
// a fresh address, 14 bytes of code that copy a payload to memory and REVERT with it. Payloads:
//   A  SwapFailed(bytes) around Error("ERC20: transfer amount exceeds balance")      (the router's require text)
//   B  SwapFailed(bytes) around the raw UTF-8 bytes of the same text                  (a router reverting with raw text)
//   P  Error("ERC20: transfer amount exceeds balance") alone                          positive control: a node decodes it
//   N  InsufficientBalance()                                                           negative control: no text at all
// For each node: its client version; each answer's code, message and data; whether the data is exactly the payload
// planted (computed, with a length sentinel); whether the message names the text; and what origin/main's own
// unfundedCauseOf answers for viem's real error from that node (eth_call through viem, the keeper's ABI-less path).
//
// Read-only calls to public Base endpoints, no key, no wallet, nothing sent. Output: stdout only.
// Run: node contracts/order-engine/executor/measure-swapfailed-node.mjs [endpoint ...]

import { concat, createPublicClient, encodeAbiParameters, http, keccak256, toHex } from "viem"

import { unfundedCauseOf } from "./leg-unfunded.js"

const DEFAULT_ENDPOINTS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.drpc.org", "https://1rpc.io/base"]
const TEXT = "ERC20: transfer amount exceeds balance"
const TIMEOUT_MS = 15_000

const selectorOf = (signature) => keccak256(toHex(signature)).slice(0, 10)
const errorString = (text) => concat([selectorOf("Error(string)"), encodeAbiParameters([{ type: "string" }], [text])])
const swapFailed = (inner) => concat([selectorOf("SwapFailed(bytes)"), encodeAbiParameters([{ type: "bytes" }], [inner])])

const PAYLOADS = [
  ["A swapfailed(Error(string))", swapFailed(errorString(TEXT))],
  ["B swapfailed(raw utf-8)", swapFailed(toHex(TEXT))],
  ["P error(string) alone", errorString(TEXT)],
  ["N InsufficientBalance()", selectorOf("InsufficientBalance()")],
]

/** Runtime code that reverts with `payload`: CODECOPY(0, PRELUDE, len) then REVERT(0, len). */
function revertingCode(payload) {
  const len = (payload.length - 2) / 2
  if (len > 0xffff) throw new Error("payload too long")
  const len2 = len.toString(16).padStart(4, "0")
  const prelude = (offset) => `61${len2}60${offset}600039` + `61${len2}6000fd`
  const PRELUDE_BYTES = prelude("00").length / 2
  const code = `0x${prelude(PRELUDE_BYTES.toString(16).padStart(2, "0"))}${payload.slice(2)}`
  // length sentinel: the code is the prelude and the payload, nothing lost
  if ((code.length - 2) / 2 !== PRELUDE_BYTES + len) throw new Error("code length mismatch")
  return { code, preludeBytes: PRELUDE_BYTES, payloadBytes: len }
}

// A fresh address, derived (never typed): no account on Base holds code there.
const TARGET = `0x${keccak256(toHex("swapfailed-node-measure-1")).slice(-40)}`
const FROM = `0x${keccak256(toHex("swapfailed-node-measure-from")).slice(-40)}`

async function rpc(url, method, params) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: ctl.signal })
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      return { http: res.status, raw: text.slice(0, 300) }
    }
    return { http: res.status, body }
  } catch (err) {
    return { failed: String(err?.name ?? "error") }
  } finally {
    clearTimeout(t)
  }
}

const show = (s) => JSON.stringify(s)

function describe(answer, payload) {
  if (answer.failed) return `request failed (${answer.failed})`
  if (!answer.body) return `HTTP ${answer.http}, not JSON: ${show(answer.raw)}`
  const { error, result } = answer.body
  if (!error) return `no error, result ${show(result)}`
  if (error.code === undefined && error.message === undefined) return `an error with no code and no message: ${show(error).slice(0, 300)}`
  const data = typeof error.data === "string" ? error.data : error.data === undefined ? null : show(error.data)
  const same = typeof error.data === "string" && error.data.toLowerCase() === payload.toLowerCase()
  const dataLen = typeof error.data === "string" ? (error.data.length - 2) / 2 : null
  const names = typeof error.message === "string" && error.message.includes("transfer amount exceeds balance")
  return [
    `code ${error.code}`,
    `message ${show(error.message)}`,
    `data ${data === null ? "(none)" : data.length > 90 ? `${data.slice(0, 74)}...${data.slice(-12)}` : data}`,
    `data bytes ${dataLen === null ? "-" : dataLen} (planted ${(payload.length - 2) / 2}), equal to the planted payload: ${same}`,
    `message names the text: ${names}`,
  ].join("\n      ")
}

/** What origin/main's leg-unfunded.js answers for viem's own error from this node (eth_call, no ABI). */
async function viemAnswer(url, code) {
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: TIMEOUT_MS }) })
  try {
    await client.call({ to: TARGET, data: "0x", stateOverride: [{ address: TARGET, code }] })
    return "viem: no error"
  } catch (err) {
    const cause = unfundedCauseOf({ dbOrder: { expiry: 4_000_000_000 }, err, txSent: false, nowSec: Math.floor(Date.now() / 1000) })
    const details = err?.details ?? err?.cause?.details ?? null
    return `viem ${err?.name}: details ${show(details)}; unfundedCauseOf on this tree -> ${show(cause)}`
  }
}

const endpoints = process.argv.length > 2 ? process.argv.slice(2) : DEFAULT_ENDPOINTS
console.log(`target ${TARGET} (${(TARGET.length - 2) / 2} bytes), from ${FROM} (${(FROM.length - 2) / 2} bytes)`)
for (const [name, payload] of PAYLOADS) {
  const { preludeBytes, payloadBytes } = revertingCode(payload)
  console.log(`payload ${name}: ${payloadBytes} bytes, selector ${payload.slice(0, 10)}, code = ${preludeBytes}-byte prelude + payload`)
}
console.log(`selectors: SwapFailed(bytes) ${selectorOf("SwapFailed(bytes)")}, Error(string) ${selectorOf("Error(string)")}, InsufficientBalance() ${selectorOf("InsufficientBalance()")}`)
for (const url of endpoints) {
  const version = await rpc(url, "web3_clientVersion", [])
  const chain = await rpc(url, "eth_chainId", [])
  const block = await rpc(url, "eth_blockNumber", [])
  console.log(`\n== ${url}`)
  console.log(`  client ${show(version.body?.result ?? version.body?.error?.message ?? version.failed ?? version.raw)}, chainId ${show(chain.body?.result ?? null)}, block ${show(block.body?.result ?? null)}`)
  for (const [name, payload] of PAYLOADS) {
    const { code } = revertingCode(payload)
    const override = { [TARGET]: { code } }
    const call = await rpc(url, "eth_call", [{ from: FROM, to: TARGET, data: "0x" }, "latest", override])
    const est = await rpc(url, "eth_estimateGas", [{ from: FROM, to: TARGET, data: "0x" }, "latest", override])
    console.log(`  ${name}`)
    console.log(`    eth_call:\n      ${describe(call, payload)}`)
    console.log(`    eth_estimateGas:\n      ${describe(est, payload)}`)
    console.log(`    ${await viemAnswer(url, code)}`)
  }
}
