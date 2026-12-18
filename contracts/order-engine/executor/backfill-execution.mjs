// [CHORE-KEEPER-RECORD-EXECUTIONS] Backfill one CONFIRMED executeOrder tx into
// order_executions and advance its parent order — using the SAME pure helpers the
// keeper uses (record-execution.js), so valuation, row shape, and idempotency are
// byte-identical to the live path. Reusable for any fill the keeper missed before
// this fix shipped.
//
// READ-ONLY by default (prints the row it WOULD write). Set BACKFILL_APPLY=1 to write.
// Confirmed-only: refuses to record a tx whose receipt status is not "success".
// Idempotent: recordExecutionRow skips if a row with this tx_hash already exists.
//
// [FIX-BACKFILL-EXECUTION-NUMBER-AND-TIMESTAMP] execution_number and created_at are DERIVED FROM
// THE CHAIN, not guessed: every OrderExecuted log for this order's hash is fetched (reusing
// list-missing-fills.mjs's scanLogsChunked/resolveBlockFromTimestamp — same chunking + block-range
// safety as the missing-fills scanner), sorted by (blockNumber, logIndex), and this tx's 1-based
// rank in that ordering is the execution number; created_at comes from this tx's own block
// timestamp. Previously execution_number was hard-coded to 1 for every backfilled fill (wrong for
// any order's 2nd+ chunk) and created_at silently defaulted to insert time (the backfill run's
// clock, not when the fill happened) — see docs/feedback/fix-backfill-execution-number-and-timestamp.md.
//
// --repair: for a tx whose order_executions row ALREADY exists (e.g. backfilled before this fix),
// PATCH only execution_number/created_at to the chain-derived values. Never touches amounts,
// status, or the parent order. Refuses unless exactly one row matches tx_hash.
//
// Usage, from this folder, with the chain's env file (env.js loads it: RPC_URL, CHAIN_ID, SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, as the keeper of that chain reads them):
//   EXECUTOR_ENV_FILE=<the chain's env file> node backfill-execution.mjs <txHash> [expectedOrderIdPrefix]
//   EXECUTOR_ENV_FILE=<the chain's env file> node backfill-execution.mjs <txHash> --repair
//   BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=<the chain's env file> node backfill-execution.mjs <txHash>   (writes)
//
// [goal 168c R2-5, audit A123b] The RPC is the env file's RPC_URL (BACKFILL_RPC_URL, when set, takes its place), and
// CHAIN_ID names the chain: either missing, or an RPC that answers another chain id, and nothing is read or written.
// There is no default RPC (before: Base's public RPC whatever the chain, the env file's RPC_URL ignored).
//
// No secrets are embedded; everything comes from env.

// [KEEPER-ENV-ORDER] MUST stay the first import (see env.js) — loads .env.executor
// from cwd before the module-scope env reads below; explicit shell env still wins.
import "./env.js"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { createPublicClient, http } from "viem"
import { decodeOrderExecuted, ORDER_EXECUTED_EVENT, buildExecutionRow, recordExecutionRow } from "./record-execution.js"
import { scanLogsChunked, resolveBlockFromTimestamp, isHttpUrl } from "./list-missing-fills.mjs"
import { parseChainIdEnv } from "./boot-config.js"
// [A92 S-1] An error is printed through redactError, never as err.message: viem's message carries `URL: <RPC_URL>`,
// the provider key in its path (redact-a92-s1-cli.test.mjs).
import { redactError, redactSecretLiterals } from "./redact.js"
import { CliExit, exitAfterDrain } from "./exit-drained.js"
import { shownStatus } from "./order-status.js"
import { format } from "node:util"

// [A93 R2-1] EVERY line this CLI prints passes the configured-secret scrub last: a provider that echoes only the request
// path (`Cannot POST /v2/<key>`) gives redactError no host to anchor on, and a Supabase or gateway error body is printed
// as it came (`orders lookup failed: HTTP 401 <body>`). Nothing below calls console.* directly.
const say = (...args) => console.log(redactSecretLiterals(format(...args)))
const sayErr = (...args) => console.error(redactSecretLiterals(format(...args)))

// ── Pure / injectable helpers (exported for backfill-execution.test.mjs; no client, no network) ──

// 1-based rank of `txHash`'s OrderExecuted log among every OrderExecuted log this order hash has
// ever emitted, ordered by (blockNumber, logIndex) — matches the live keeper's fill sequence
// regardless of the order the backfill hashes are processed in. `getLogs`/`getLatestBlock`/
// `getBlockTimestamp` are injected (same shape as list-missing-fills.mjs's scanLogsChunked /
// resolveBlockFromTimestamp) so this is testable without a live RPC.
export async function computeExecutionNumber({
  orderHash, txHash, sinceTs, chunkSize = 10000,
  getLogs, getLatestBlock, getBlockTimestamp, log = () => {},
}) {
  const latestBlock = await getLatestBlock()
  const fromBlock =
    sinceTs != null
      ? await resolveBlockFromTimestamp({ targetTs: sinceTs, latestBlock, getBlockTimestamp })
      : 0
  const rawLogs = await scanLogsChunked({ getLogs, fromBlock, toBlock: latestBlock, chunkSize, log })
  const sorted = [...rawLogs].sort((a, b) => {
    const byBlock = Number(a.blockNumber) - Number(b.blockNumber)
    return byBlock !== 0 ? byBlock : Number(a.logIndex) - Number(b.logIndex)
  })
  const rank = sorted.findIndex(
    (lg) => String(lg.transactionHash).toLowerCase() === String(txHash).toLowerCase(),
  )
  if (rank === -1) {
    throw new Error(
      `tx ${txHash} not found among ${sorted.length} on-chain OrderExecuted log(s) for order ${orderHash}`,
    )
  }
  return { executionNumber: rank + 1, totalOnChain: sorted.length }
}

// Parent-order patch for a CHAIN-DERIVED execution number (generalizes the old hard-coded-1 logic
// to any 1-based fill index). Only (re)sets status from a non-terminal state so a repaired/replayed
// backfill never reactivates a cancelled/expired order; dca_last_exec is set only if not already
// present, so a later out-of-order backfill never regresses it.
export function computeOrderPatch({ order, executionNumber, blockIso }) {
  const currentExec = Number(order.dca_executed || 0)
  const total = Math.max(Number(order.dca_total) || 1, 1)
  const wantStatus =
    order.order_type === "dca" ? (executionNumber >= total ? "executed" : "active") : "executed"

  const patch = {}
  if (currentExec < executionNumber) patch.dca_executed = executionNumber
  if (["active", "executing", null, undefined].includes(order.status)) patch.status = wantStatus
  if (blockIso && !order.dca_last_exec) patch.dca_last_exec = blockIso
  if (Object.keys(patch).length) patch.updated_at = new Date().toISOString()
  return patch
}

// --repair guard: never patch execution_number alone. If the block timestamp couldn't be fetched
// (blockTimestamp null — the try/catch around client.getBlock() below caught something), created_at
// would be missing from the patch while execution_number still changed, leaving the row internally
// inconsistent (a new fill index next to a stale insert-time created_at). --repair refuses instead;
// a normal (non-repair) backfill is unaffected — it already tolerates a missing block timestamp.
export function canRepair(blockTimestamp) {
  return blockTimestamp != null
}

// --repair guard: exactly one existing order_executions row for this tx_hash, or refuse. Narrow by
// design — --repair only ever patches execution_number/created_at on a row it can uniquely identify.
export function resolveRepairTarget(existingRows) {
  if (!Array.isArray(existingRows) || existingRows.length !== 1) {
    return { ok: false, count: Array.isArray(existingRows) ? existingRows.length : 0 }
  }
  return { ok: true, row: existingRows[0] }
}

/** [goal 187 §4] The statuses a backfilled fill never moves a row out of, its count advanced all the same. */
export const STATUS_KEPT_ON_FILL = ["cancelled", "expired", "failed"]

// ── Entrypoint (never runs on import — only when invoked as `node backfill-execution.mjs`) ──────

async function main() {
  const SUPABASE_URL = process.env.SUPABASE_URL
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
  // [goal 168c R2-5] the chain's own RPC, never a default one
  const RPC_NAME = process.env.BACKFILL_RPC_URL ? "BACKFILL_RPC_URL" : "RPC_URL"
  const RPC_URL = process.env.BACKFILL_RPC_URL || process.env.RPC_URL || ""
  const APPLY = process.env.BACKFILL_APPLY === "1"
  const rawChunk = Number(process.env.LOGS_CHUNK || "10000")
  const LOGS_CHUNK = Number.isFinite(rawChunk) && rawChunk > 0 ? rawChunk : 10000

  const rawArgs = process.argv.slice(2)
  const REPAIR = rawArgs.includes("--repair")
  const positional = rawArgs.filter((a) => a !== "--repair")
  const txHash = positional[0]
  const expectedPrefix = positional[1] || ""

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    sayErr("FATAL: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment.")
    throw new CliExit(1)
  }
  if (!RPC_URL) {
    sayErr("FATAL: RPC_URL must be set in the environment (the chain's env file: EXECUTOR_ENV_FILE=<file>) -- there is no default RPC.")
    throw new CliExit(1)
  }
  for (const [name, value] of [["SUPABASE_URL", SUPABASE_URL], [RPC_NAME, RPC_URL]]) {
    if (!isHttpUrl(value)) {
      sayErr(`FATAL: ${name} is not a valid http(s) URL.`) // [A93 R2-2] the name, never the value
      throw new CliExit(1)
    }
  }
  if (!txHash) {
    sayErr("Usage: node backfill-execution.mjs <txHash> [expectedOrderIdPrefix]")
    sayErr("       node backfill-execution.mjs <txHash> --repair")
    throw new CliExit(1)
  }
  const chainIdResult = parseChainIdEnv(process.env.CHAIN_ID)
  if (!chainIdResult.ok) {
    sayErr(`FATAL: ${chainIdResult.reason}`)
    throw new CliExit(1)
  }
  const CHAIN_ID = chainIdResult.chainId

  async function supabaseFetch(path, options = {}) {
    return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      ...options,
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        ...options.headers,
      },
    })
  }

  const client = createPublicClient({ transport: http(RPC_URL) })

  // [A92 S-1] The RPC by HOST only: BACKFILL_RPC_URL routinely carries the provider key in its path, query or userinfo,
  // and `new URL(…).host` drops all three (same rule as executor.js's boot refusal). [A93 R2-2] It parses: checked above.
  const rpcHost = new URL(RPC_URL).host
  say(`\n=== Backfill ${txHash} (apply=${APPLY}${REPAIR ? ", repair" : ""}) via RPC host=${rpcHost} ===`)

  // [goal 168c R2-5] the RPC answers the chain CHAIN_ID names, or nothing is read
  const rpcChainId = await client.getChainId()
  if (rpcChainId !== CHAIN_ID) {
    sayErr(`REFUSING: the RPC answers chain ${rpcChainId}, CHAIN_ID is ${CHAIN_ID} -- the env file must describe one chain.`)
    throw new CliExit(1)
  }
  say(`chain: ${CHAIN_ID} (the RPC answers it)`)

  const receipt = await client.getTransactionReceipt({ hash: txHash })
  say(
    `receipt: status=${receipt.status} block=${receipt.blockNumber} to=${receipt.to} gasUsed=${receipt.gasUsed}`,
  )
  if (receipt.status !== "success") {
    sayErr("REFUSING: receipt status is not 'success' — never record an un-confirmed execution.")
    throw new CliExit(1)
  }

  // receipt.to is the OrderExecutor contract the keeper called executeOrder on.
  const decoded = decodeOrderExecuted(receipt.logs, receipt.to)
  if (!decoded) {
    sayErr("FATAL: no OrderExecuted event found in this tx's logs.")
    throw new CliExit(1)
  }
  say("decoded OrderExecuted:", decoded)

  // Exact, unique lookup by the on-chain order hash.
  const ores = await supabaseFetch(`orders?order_hash=eq.${decoded.orderHash}&select=*`)
  if (!ores.ok) {
    sayErr(`FATAL: orders lookup failed: HTTP ${ores.status} ${await ores.text()}`)
    throw new CliExit(1)
  }
  const orders = await ores.json()
  const order = Array.isArray(orders) ? orders[0] : null
  if (!order) {
    sayErr(`FATAL: no order with order_hash=${decoded.orderHash}`)
    throw new CliExit(1)
  }
  if (expectedPrefix && !String(order.id).startsWith(expectedPrefix)) {
    sayErr(`FATAL: order id ${order.id} does not start with expected prefix ${expectedPrefix}`)
    throw new CliExit(1)
  }
  say(
    `order: id=${order.id} type=${order.order_type} status=${order.status} ` +
      `dca_executed=${order.dca_executed} dca_total=${order.dca_total} chain_id=${order.chain_id} ` +
      `pair=${order.token_in_symbol}->${order.token_out_symbol} router=${order.router}`,
  )

  // [FIX-BACKFILL-EXECUTION-NUMBER-AND-TIMESTAMP] Chain-derived 1-based execution number — this
  // tx's rank among every OrderExecuted log this order hash has emitted. Scan from the order's
  // creation time (when available) to bound the eth_getLogs range; from genesis otherwise.
  const sinceTs = order.created_at ? Math.floor(new Date(order.created_at).getTime() / 1000) : undefined
  const { executionNumber, totalOnChain } = await computeExecutionNumber({
    orderHash: decoded.orderHash,
    txHash,
    sinceTs,
    chunkSize: LOGS_CHUNK,
    getLogs: (from, to) =>
      client.getLogs({
        address: receipt.to,
        event: ORDER_EXECUTED_EVENT,
        args: { orderHash: decoded.orderHash },
        fromBlock: BigInt(from),
        toBlock: BigInt(to),
      }),
    getLatestBlock: async () => Number(await client.getBlockNumber()),
    getBlockTimestamp: async (n) => Number((await client.getBlock({ blockNumber: BigInt(n) })).timestamp),
    log: (msg) => say(msg),
  })

  // Block timestamp for both order_executions.created_at and dca_last_exec.
  let blockTimestamp = null
  let blockIso = null
  try {
    const block = await client.getBlock({ blockNumber: receipt.blockNumber })
    blockTimestamp = Number(block.timestamp)
    blockIso = new Date(blockTimestamp * 1000).toISOString()
  } catch {
    /* non-fatal */
  }

  const execRow = buildExecutionRow({ dbOrder: order, txHash, receipt, decoded, executionNumber, blockTimestamp })
  say(
    `chain-derived: execution_number=${executionNumber} of ${totalOnChain} on-chain fill(s), ` +
      `created_at=${execRow.created_at || "(block timestamp unavailable)"}`,
  )
  say("order_executions row to write:", execRow)

  if (REPAIR) {
    if (!canRepair(blockTimestamp)) {
      sayErr(
        "FATAL: --repair could not fetch this tx's block timestamp — refusing to patch " +
          "execution_number without created_at (never patch half of the pair).",
      )
      throw new CliExit(1)
    }

    const existingRes = await supabaseFetch(`order_executions?tx_hash=eq.${txHash}&select=id`)
    if (!existingRes.ok) {
      sayErr(`FATAL: order_executions lookup failed: HTTP ${existingRes.status} ${await existingRes.text()}`)
      throw new CliExit(1)
    }
    const existingRows = await existingRes.json()
    const target = resolveRepairTarget(existingRows)
    if (!target.ok) {
      sayErr(
        `FATAL: --repair requires exactly 1 existing order_executions row for tx_hash=${txHash} (found ${target.count})`,
      )
      throw new CliExit(1)
    }
    const patch = { execution_number: execRow.execution_number, created_at: execRow.created_at }
    say("order_executions REPAIR patch to apply:", patch)

    if (!APPLY) {
      say("\nDRY RUN — nothing written. Re-run with BACKFILL_APPLY=1 to apply.\n")
      throw new CliExit(0)
    }

    const pres = await supabaseFetch(`order_executions?tx_hash=eq.${txHash}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(patch),
    })
    say(`order_executions repair: ok=${pres.ok} status=${pres.status}`)
    say("\nDone.\n")
    throw new CliExit(0)
  }

  const orderPatch = computeOrderPatch({ order, executionNumber, blockIso })
  say("orders patch to apply:", orderPatch)
  // [goal 187 §4] what such a row gets, said before anything is written
  if (STATUS_KEPT_ON_FILL.includes(order.status)) say(`(the row is ${shownStatus(order.status)}: the patch is written without a status, only on a row still ${shownStatus(order.status)})`)

  if (!APPLY) {
    say("\nDRY RUN — nothing written. Re-run with BACKFILL_APPLY=1 to apply.\n")
    throw new CliExit(0)
  }

  const rec = await recordExecutionRow(supabaseFetch, execRow)
  say("order_executions write:", rec)

  if (Object.keys(orderPatch).length > 1 && STATUS_KEPT_ON_FILL.includes(order.status)) {
    // [goal 187 §4, audit A127b S-4 note] A row read `cancelled`, `expired` or `failed`: its count (and dca_last_exec, by
    // computeOrderPatch's rule: only when the row has none) is advanced in a write that carries NO status, conditioned on
    // the status read (`&status=eq.<it>`), as the keeper's own fill write keeps another party's status (executor.js
    // patchFillRow). The status never moves. One row changed: "status kept: <status>". None (the status changed since the
    // read): it is read again and printed, and nothing else is written. Before (465e46c8): the write was conditioned on
    // `active`/`executing`, so such a row kept its old count (the execution row was recorded, dca_executed left behind).
    // Built as a spread, then two keys deleted (not a rest binding): scripts/orders/orders-columns.ts reads every request
    // body on `orders` from the code, and it follows a spread but not a destructuring rest. The body sent is the same.
    const kept = { ...orderPatch }
    delete kept.status
    delete kept.executed_at
    const pres = await supabaseFetch(`orders?id=eq.${order.id}&status=eq.${order.status}&select=id`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(kept),
    })
    let changed = null
    try {
      const got = await pres.clone().json()
      changed = Array.isArray(got) ? got.length : null
    } catch {
      changed = null
    }
    say(`orders patch: ok=${pres.ok} status=${pres.status} rows=${changed ?? "unknown"}`)
    if (pres.ok && changed === 1) {
      say(`status kept: ${shownStatus(order.status)} (the count is written without the status, on the status read)`)
    } else if (pres.ok) {
      let now = null
      try {
        const sres = await supabaseFetch(`orders?id=eq.${order.id}&select=status`)
        const got = sres.ok ? await sres.json() : null
        now = Array.isArray(got) && got.length === 1 ? got[0]?.status : null
      } catch {
        now = null
      }
      if (changed === 0) say(`status kept: ${shownStatus(now)} (read again; the count is written only on a row still ${shownStatus(order.status)}, as it was read; nothing else is written)`)
      else say(`orders patch: its answer cannot be read; the status now: ${shownStatus(now)} (read again; nothing else is written)`)
    }
  } else if (Object.keys(orderPatch).length > 1) {
    // [goal 184b §4, audit A127 S-4] The patch lands only on a row still `active` or `executing` (the statuses
    // computeOrderPatch moves from; the keeper's fill write uses the same condition): a cancel, an expiry or a failure
    // written since the read is kept. The answer is the rows changed (their ids). None: the status is read again, printed,
    // and nothing else is written to the row. Before (943e2bac): by id only, over any status written since.
    const pres = await supabaseFetch(`orders?id=eq.${order.id}&status=in.(active,executing)&select=id`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(orderPatch),
    })
    let changed = null
    try {
      const got = await pres.clone().json()
      changed = Array.isArray(got) ? got.length : null
    } catch {
      changed = null
    }
    say(`orders patch: ok=${pres.ok} status=${pres.status} rows=${changed ?? "unknown"}`)
    if (pres.ok && changed !== 1) {
      let now = null
      try {
        const sres = await supabaseFetch(`orders?id=eq.${order.id}&select=status`)
        const got = sres.ok ? await sres.json() : null
        now = Array.isArray(got) && got.length === 1 ? got[0]?.status : null
      } catch {
        now = null
      }
      if (changed === 0) say(`status kept: ${shownStatus(now)} (read again; the patch lands only on an active or executing row, it was read as ${shownStatus(order.status)}; nothing else is written)`)
      else say(`orders patch: its answer cannot be read; the status now: ${shownStatus(now)} (read again; nothing else is written)`)
    }
  } else {
    say("orders patch: nothing to change")
  }
  say("\nDone.\n")
}

const isMainModule = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMainModule) {
  main().catch((err) => {
    if (err instanceof CliExit) return exitAfterDrain(err.code)
    sayErr(`FATAL: ${redactError(err)}`)
    exitAfterDrain(1)
  })
}
