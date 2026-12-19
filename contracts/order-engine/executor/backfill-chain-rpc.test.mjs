// [goal 168c R2-5, audit A123b] backfill-execution.mjs reads the chain's RPC from the env file it is given (RPC_URL, as
// the keeper and list-missing-fills.mjs do; BACKFILL_RPC_URL, when set, takes its place) and the chain from CHAIN_ID, and
// refuses to run without them, or when the RPC answers another chain id: there is no default RPC. On bacd3dd7 it read
// BACKFILL_RPC_URL or else Base's public RPC, whatever the env file said: an Arbitrum fill was looked up on Base.
//   C1  the env file's RPC_URL (EXECUTOR_ENV_FILE): the stub is asked, nothing else is (no outside host), a dry run;
//   C2  no RPC at all: refused by name, no request anywhere;
//   C3  no CHAIN_ID: refused by name, the RPC never asked;
//   C4  the RPC answers 42161, CHAIN_ID is 8453: refused after the chain id alone (positive control: CHAIN_ID 42161 passes
//       the check with the same stub);
//   C5  BACKFILL_RPC_URL still takes RPC_URL's place, and is checked against CHAIN_ID the same way.
//   RB  the runbook's recovery steps (§ 11, the `basket-leg-fill-unrecorded` row), RUN AS WRITTEN from a copy of the repo's
//       layout, against a local JSON-RPC stub and a local PostgREST stub: `cd contracts/order-engine/executor`, the
//       list-missing-fills command, the backfill's dry run for each listed hash, then BACKFILL_APPLY=1: the missing fill is
//       written once with its chain number, the order patched; the dry run writes nothing. Negative control: the same
//       steps with an env file whose CHAIN_ID is not the RPC's: both scripts refuse, nothing is written.
//   RR  [goal 168d R3-4, audit A123c] both scripts run from the root of a copy of the repo (no env file there): § 11 quotes
//       each one's own FATAL line next to its name (on f12409b8 it named the RPC_URL line for both; the backfill stops at
//       the Supabase one).
// Every CLI runs with no-external-fetch.fixture.mjs preloaded: a request to any host but 127.0.0.1 fails and is printed.
//
// Run: node --test contracts/order-engine/executor/backfill-chain-rpc.test.mjs

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { EXPECTED_ORDER_TYPEHASH_V3 } from "./chain-verify.js"
import { CONTRACT, makeOrderExecutedLog } from "./record-execution.test.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PRELOAD = pathToFileURL(join(HERE, "no-external-fetch.fixture.mjs")).href
const RUNBOOK = join(HERE, "..", "..", "..", "docs", "Runbooks", "EXECUTOR-OPERATIONS.md")
const T0 = 1_700_000_000
const LATEST = 1000
const hex = (n) => "0x" + n.toString(16)
const ORDER_HASH = "0x" + "ab".repeat(32)
const TX_A = "0x" + "a1".repeat(32) // fill #1, recorded
const TX_B = "0x" + "b2".repeat(32) // fill #2, missing
const FILLS = [
  { tx: TX_A, block: 400 },
  { tx: TX_B, block: 600 },
]
const ORDER = {
  id: "0b3c9e1a-0000-4000-8000-0000000000aa", order_type: "dca", status: "active", dca_executed: 1, dca_total: 3, chain_id: 8453,
  router: "0x" + "99".repeat(20), token_in_symbol: "USDC", token_out_symbol: "WETH", amount_in: "3000000", order_hash: ORDER_HASH,
  created_at: new Date((T0 + 2 * 300) * 1000).toISOString(),
}

const cleanups = []
after(async () => {
  for (const c of cleanups.reverse()) await c()
})

const logOf = (f) => ({
  ...makeOrderExecutedLog({ orderHash: ORDER_HASH }),
  blockNumber: hex(f.block), blockHash: "0x" + "11".repeat(32), transactionHash: f.tx, transactionIndex: "0x0", logIndex: "0x0", removed: false,
})
const block = (n) => ({
  number: hex(n), hash: "0x" + n.toString(16).padStart(64, "0"), parentHash: "0x" + "33".repeat(32), timestamp: hex(T0 + 2 * n),
  transactions: [], uncles: [], gasLimit: "0x1", gasUsed: "0x0", miner: "0x" + "00".repeat(20), extraData: "0x", nonce: "0x0000000000000000",
  logsBloom: "0x" + "00".repeat(256), sha3Uncles: "0x" + "44".repeat(32), stateRoot: "0x" + "55".repeat(32),
  receiptsRoot: "0x" + "66".repeat(32), transactionsRoot: "0x" + "77".repeat(32), difficulty: "0x0", totalDifficulty: "0x0", size: "0x1",
})

async function listen(handler) {
  const sockets = new Set()
  const server = createServer(handler)
  server.on("connection", (s) => {
    sockets.add(s)
    s.on("close", () => sockets.delete(s))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const stop = async () => {
    for (const s of sockets) s.destroy()
    if (server.listening) {
      server.close()
      await once(server, "close")
    }
  }
  cleanups[cleanups.length] = stop
  return server.address().port
}

/** The chain: `chainId` (hex), the executor's code and ORDER_TYPEHASH, two fills of ORDER_HASH. Records the methods asked. */
async function rpcStub(chainId = "0x2105") {
  const seen = []
  const port = await listen((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const call = JSON.parse(body)
      seen.push(call.method)
      const reply = (result) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }))
      const [p0] = call.params ?? []
      switch (call.method) {
        case "eth_chainId": return reply(chainId)
        case "eth_blockNumber": return reply(hex(LATEST))
        case "eth_getCode": return reply("0x6080604052")
        case "eth_call": return reply(EXPECTED_ORDER_TYPEHASH_V3)
        case "eth_getBlockByNumber": return reply(block(p0 === "latest" ? LATEST : Number(BigInt(p0))))
        case "eth_getLogs": {
          const from = Number(BigInt(p0.fromBlock))
          const to = Number(BigInt(p0.toBlock))
          return reply(FILLS.filter((f) => f.block >= from && f.block <= to).map(logOf))
        }
        case "eth_getTransactionReceipt": {
          const f = FILLS.find((x) => x.tx === String(p0).toLowerCase())
          if (!f) return reply(null)
          return reply({
            status: "0x1", blockNumber: hex(f.block), blockHash: "0x" + "11".repeat(32), to: CONTRACT, from: "0x" + "88".repeat(20),
            gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x1", transactionHash: f.tx, transactionIndex: "0x0",
            logsBloom: "0x" + "00".repeat(256), type: "0x2", contractAddress: null, logs: [logOf(f)],
          })
        }
        default:
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32601, message: `stub: ${call.method}` } }))
      }
    })
  })
  return { url: `http://127.0.0.1:${port}/v2/stub-key`, seen }
}

/**
 * PostgREST: fill #1 recorded; the order; writes recorded in `writes`.
 * [goal 184b §4] CHANGED EXPECTATION (ROUND 2): THE ORDER'S ROW HAS A STATUS OF ITS OWN (`row.status`; the lookup by order hash
 * answers ORDER as it was READ, `statusRead`, default the same): A PATCH ON `orders` CONDITIONED `&status=in.(<s>,…)` CHANGES
 * THE ROW ONLY WHEN ITS STATUS IS ONE OF THEM, A PATCH WITH NO CONDITION ALWAYS (943e2bac'S); `Prefer: return=representation`
 * ANSWERS THE ROWS CHANGED (`select=id`), AS POSTGREST DOES; BEFORE, EVERY PATCH WAS ANSWERED 204. A read of the row's status
 * answers it.
 */
async function supabaseStub({ status = ORDER.status, statusRead = ORDER.status } = {}) {
  const writes = []
  const row = { status, dca_executed: ORDER.dca_executed }
  const port = await listen((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const path = decodeURIComponent(req.url ?? "")
      const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(value === undefined ? "" : JSON.stringify(value))
      if (req.method === "PATCH" && path.startsWith(`/rest/v1/orders?id=eq.${ORDER.id}`)) {
        const patch = JSON.parse(body || "{}")
        writes.push({ method: req.method, path, body: patch })
        const cond = /&status=in\.\(([a-z_,]+)\)/.exec(path)
        const eq = /&status=eq\.([a-z_]+)(?:&|$)/.exec(path) // [goal 187 §4] the status-free write's condition
        const hit = cond !== null ? cond[1].split(",").includes(row.status) : eq !== null ? eq[1] === row.status : true
        if (hit) row.patched = true
        if (hit && patch.dca_executed !== undefined) row.dca_executed = patch.dca_executed
        if (hit && patch.status !== undefined) row.status = patch.status
        if (String(req.headers.prefer ?? "").includes("return=representation")) return json(200, hit ? [{ id: ORDER.id }] : [])
        return json(204)
      }
      if (req.method === "POST" || req.method === "PATCH") {
        writes.push({ method: req.method, path, body: JSON.parse(body || "{}") })
        return json(req.method === "POST" ? 201 : 204)
      }
      if (path === `/rest/v1/orders?id=eq.${ORDER.id}&select=status`) return json(200, [{ status: row.status }])
      if (path.startsWith("/rest/v1/order_executions?select=tx_hash")) return json(200, [{ tx_hash: TX_A }])
      if (path.startsWith("/rest/v1/order_executions?tx_hash=eq.")) return json(200, [])
      if (path.startsWith(`/rest/v1/orders?order_hash=eq.${ORDER_HASH}`)) return json(200, [{ ...ORDER, status: statusRead }])
      return json(200, [])
    })
  })
  return { url: `http://127.0.0.1:${port}`, writes, row }
}

/** `/bin/sh -c <command>` from `cwd`, the preload in NODE_OPTIONS, an env built from scratch (plus `env`). */
async function sh(command, cwd, env = {}) {
  const child = spawn("/bin/sh", ["-c", command], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: `--import ${PRELOAD}`, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (c) => (stdout += c))
  child.stderr.on("data", (c) => (stderr += c))
  const code = await new Promise((resolve) => {
    // a guard against a CLI that never exits, not a wait: each run ends in a few seconds
    const kill = setTimeout(() => {
      child.kill("SIGKILL")
      resolve("KILLED")
    }, 60_000)
    child.on("exit", (c) => {
      clearTimeout(kill)
      resolve(c)
    })
  })
  return { code, stdout, stderr, all: `${stdout}\n${stderr}` }
}

const tempDir = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  cleanups[cleanups.length] = () => rmSync(d, { recursive: true, force: true })
  return d
}
const envFile = (dir, name, vars) => writeFileSync(join(dir, name), Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 })
const backfill = (args) => `node ${JSON.stringify(join(HERE, "backfill-execution.mjs"))} ${args}`
const noOutside = (run) => assert.ok(!/no-external-fetch: refused/.test(run.all), `no request left 127.0.0.1:\n${run.all}`)

describe("[168c R2-5] the backfill's RPC is the chain's, from the env file; never a default", () => {
  test("C1 the env file's RPC_URL: asked, a dry run, no outside host", async () => {
    const rpc = await rpcStub()
    const sb = await supabaseStub()
    const dir = tempDir("bf-c1-")
    envFile(dir, "chain.env", { RPC_URL: rpc.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 0, run.all)
    noOutside(run)
    assert.deepEqual(rpc.seen.slice(0, 2), ["eth_chainId", "eth_getTransactionReceipt"], "the chain id first, then the receipt")
    assert.match(run.stdout, /chain: 8453 \(the RPC answers it\)/)
    assert.match(run.stdout, /DRY RUN — nothing written/)
    assert.deepEqual(sb.writes, [])
  })

  test("C2 no RPC at all: refused by name, no request anywhere", async () => {
    const sb = await supabaseStub()
    const dir = tempDir("bf-c2-")
    envFile(dir, "chain.env", { CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 1)
    noOutside(run)
    assert.match(run.stderr, /^FATAL: RPC_URL must be set in the environment \(the chain's env file: EXECUTOR_ENV_FILE=<file>\) -- there is no default RPC\.$/m)
  })

  test("C3 no CHAIN_ID: refused by name, the RPC never asked", async () => {
    const rpc = await rpcStub()
    const sb = await supabaseStub()
    const dir = tempDir("bf-c3-")
    envFile(dir, "chain.env", { RPC_URL: rpc.url, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 1)
    noOutside(run)
    assert.match(run.stderr, /^FATAL: CHAIN_ID is not set — there is no default chain/m)
    assert.deepEqual(rpc.seen, [])
  })

  test("C4 the RPC answers 42161, CHAIN_ID is 8453: refused after the chain id alone; CHAIN_ID 42161 passes the check", async () => {
    const rpc = await rpcStub("0xa4b1")
    const sb = await supabaseStub()
    const dir = tempDir("bf-c4-")
    envFile(dir, "base.env", { RPC_URL: rpc.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`EXECUTOR_ENV_FILE=base.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 1)
    noOutside(run)
    assert.match(run.stderr, /^REFUSING: the RPC answers chain 42161, CHAIN_ID is 8453 -- the env file must describe one chain\.$/m)
    assert.deepEqual(rpc.seen, ["eth_chainId"])
    // positive control: the same stub, the chain it answers
    envFile(dir, "arb.env", { RPC_URL: rpc.url, CHAIN_ID: 42161, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const ok = await sh(`EXECUTOR_ENV_FILE=arb.env ${backfill(TX_B)}`, dir)
    assert.equal(ok.code, 0, ok.all)
    assert.match(ok.stdout, /chain: 42161 \(the RPC answers it\)/)
    assert.deepEqual(sb.writes, [])
  })

  test("C5 BACKFILL_RPC_URL takes RPC_URL's place, checked against CHAIN_ID the same way", async () => {
    const wrong = await rpcStub("0xa4b1")
    const right = await rpcStub()
    const sb = await supabaseStub()
    const dir = tempDir("bf-c5-")
    envFile(dir, "chain.env", { RPC_URL: wrong.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`BACKFILL_RPC_URL=${right.url} EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 0, run.all)
    assert.deepEqual(wrong.seen, [], "the env file's RPC_URL is not asked when BACKFILL_RPC_URL is set")
    assert.equal(right.seen[0], "eth_chainId")
    const refused = await sh(`BACKFILL_RPC_URL=${wrong.url} EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /^REFUSING: the RPC answers chain 42161, CHAIN_ID is 8453/m)
  })
})

/** The `basket-leg-fill-unrecorded` row's Do cell, from § 11 of the runbook. */
function recoveryCell() {
  const text = readFileSync(RUNBOOK, "utf-8")
  const row = text.split("\n").find((l) => l.startsWith("| `basket-leg-fill-unrecorded` |"))
  assert.ok(row, "the runbook has the basket-leg-fill-unrecorded row")
  const cells = row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|")
  assert.equal(cells.length, 3, "Kind | Means | Do")
  return cells[2]
}

/** A copy of the repo's layout for the executor's scripts (no test file), node_modules linked: the commands' cwd. */
function repoCopy() {
  const root = tempDir("bf-runbook-")
  const dir = join(root, "contracts", "order-engine", "executor")
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(HERE)) {
    if (/\.(test|fixture)\.mjs$/.test(f) || !/\.(js|mjs|cjs|json)$/.test(f)) continue
    copyFileSync(join(HERE, f), join(dir, f))
  }
  symlinkSync(join(HERE, "node_modules"), join(dir, "node_modules"), "dir")
  return { root, dir }
}

describe("[168c R2-5] the runbook's recovery steps, run as written against local stubs", () => {
  for (const control of [false, true]) {
    test(control ? "RB negative control: CHAIN_ID not the RPC's: both scripts refuse, nothing written" : "RB the list, the dry run, then BACKFILL_APPLY=1: the missing fill written once, the order patched", async () => {
      const cell = recoveryCell()
      const spans = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1])
      const cd = spans.find((x) => x.startsWith("cd "))
      const list = spans.find((x) => x.includes(" node list-missing-fills.mjs "))
      const dry = spans.find((x) => x.startsWith("EXECUTOR_ENV_FILE=") && x.includes(" node backfill-execution.mjs "))
      const apply = spans.find((x) => x.startsWith("BACKFILL_APPLY=1 ") && x.includes(" node backfill-execution.mjs "))
      assert.deepEqual([cd, Boolean(list), Boolean(dry), Boolean(apply)], ["cd contracts/order-engine/executor", true, true, true], "the four steps, as § 11 writes them")
      assert.ok(cell.indexOf(dry) < cell.indexOf(apply), "the dry run before BACKFILL_APPLY=1")
      const rpc = await rpcStub()
      const sb = await supabaseStub()
      const { root, dir } = repoCopy()
      envFile(dir, "stub-chain.env", {
        RPC_URL: rpc.url, CHAIN_ID: control ? 42161 : 8453, ORDER_EXECUTOR_V3_ADDRESS: CONTRACT, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key",
      })
      const fill = (cmd, tx) =>
        cmd
          .replace(/<the chain's env file[^>]*>/, "stub-chain.env")
          .replace("<the same file>", "stub-chain.env")
          .replace("<the order's created_at, in unix seconds>", String(Math.floor(Date.parse(ORDER.created_at) / 1000)))
          .replace("<txHash>", tx ?? "<txHash>")
      for (const c of [list, dry, apply]) assert.ok(!/<[a-z]/.test(fill(c, TX_B)), `every placeholder filled: ${fill(c, TX_B)}`)
      const listed = await sh(`${cd} && ${fill(list)}`, root)
      noOutside(listed)
      if (control) {
        assert.equal(listed.code, 1, listed.all)
        const refused = await sh(`${cd} && ${fill(apply, TX_B)}`, root)
        assert.equal(refused.code, 1)
        assert.match(refused.stderr, /^REFUSING: the RPC answers chain 8453, CHAIN_ID is 42161/m)
        assert.deepEqual(sb.writes, [], "nothing written")
        return
      }
      assert.equal(listed.code, 0, listed.all)
      const out = list.match(/--out (\S+)/)[1]
      const hashes = readFileSync(join(dir, out), "utf-8").split("\n").filter(Boolean)
      assert.deepEqual(hashes, [TX_B], "the missing fill, alone")
      for (const tx of hashes) {
        const d = await sh(`${cd} && ${fill(dry, tx)}`, root)
        assert.equal(d.code, 0, d.all)
        noOutside(d)
        assert.match(d.stdout, /execution_number=2 of 2 on-chain fill\(s\)/)
        assert.match(d.stdout, /DRY RUN — nothing written\. Re-run with BACKFILL_APPLY=1 to apply\./)
      }
      assert.deepEqual(sb.writes, [], "the dry run writes nothing")
      for (const tx of hashes) {
        const a = await sh(`${cd} && ${fill(apply, tx)}`, root)
        assert.equal(a.code, 0, a.all)
        noOutside(a)
      }
      const posts = sb.writes.filter((w) => w.method === "POST")
      const patches = sb.writes.filter((w) => w.method === "PATCH")
      assert.deepEqual(posts.map((w) => [w.path, w.body.tx_hash, w.body.execution_number]), [["/rest/v1/order_executions", TX_B, 2]])
      // [goal 184b §4] CHANGED EXPECTATION (ROUND 2): THE PATCH IS CONDITIONED ON THE STATUS (`&status=in.(active,executing)`)
      // AND ANSWERS THE ROWS CHANGED (`&select=id`); BEFORE: `orders?id=eq.<id>` ALONE
      assert.deepEqual(patches.map((w) => [w.path, w.body.dca_executed]), [[`/rest/v1/orders?id=eq.${ORDER.id}&status=in.(active,executing)&select=id`, 2]])
    })
  }
})

// [goal 184b §4, audit A127 S-4] backfill-execution.mjs read the order, decided its patch from that read, then PATCHed it by
// id only (943e2bac :327): a cancel written between the read and the patch was overwritten (`status` active again, the
// cancelled order live). Now the PATCH lands only on a row still `active` or `executing` (`status=in.(active,executing)`,
// as the keeper's fill write); when it changes no row, the status is read again and printed ("status kept: <status>") and
// nothing else is written.
describe("[184b §4] the backfill's order patch is conditioned on the status", () => {
  for (const [name, statusRead, statusNow, kept] of [
    ["a cancel written between the read and the PATCH stays cancelled (on 943e2bac: active again)", "active", "cancelled", true],
    ["CONTROL: no write in between: the row is patched (one row changed)", "active", "active", false],
  ]) {
    test(name, async () => {
      const rpc = await rpcStub()
      const sb = await supabaseStub({ status: statusNow, statusRead })
      const dir = tempDir("bf-s4-")
      envFile(dir, "chain.env", { RPC_URL: rpc.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
      const run = await sh(`BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
      assert.equal(run.code, 0, run.all)
      noOutside(run)
      const patches = sb.writes.filter((w) => w.method === "PATCH")
      assert.equal(patches.length, 1, "one patch, nothing else written after it")
      assert.equal(patches[0].body.status, statusRead === "active" ? "active" : undefined, "control: the patch is decided from the read")
      assert.equal(sb.row.status, statusNow, kept ? "the status is kept" : "patched")
      assert.equal(sb.row.patched === true, !kept, kept ? "the row is not written" : "the row is written")
      if (kept) {
        assert.match(run.stdout, /orders patch: ok=true status=200 rows=0/)
        assert.match(run.stdout, new RegExp(`^status kept: cancelled \\(read again; the patch lands only on an active or executing row, it was read as ${statusRead}; nothing else is written\\)$`, "m"))
      } else {
        // the CONTROL passes on 943e2bac too: the row patched, no "status kept" line (its answer line had no row count)
        assert.match(run.stdout, /orders patch: ok=true/)
        assert.doesNotMatch(run.stdout, /status kept/)
      }
      assert.deepEqual(sb.writes.filter((w) => w.method === "POST").map((w) => w.body.tx_hash), [TX_B], "the fill's execution row, once")
    })
  }
})

// [goal 187 §4, audit A127b, the S-4 note] A row read `cancelled`, `expired` or `failed` (the rows § 11 sends an operator
// here for): round 2 conditioned the order patch on `active`/`executing`, so the execution row was recorded and the row's
// count left behind. Now its count is written in a PATCH that carries NO status, conditioned on the status read
// (`&status=eq.<it>`); "status kept: <status>" is printed; the status never moves.
// CHANGED EXPECTATION: [184b §4]'s THIRD CASE ("A ROW READ ALREADY CANCELLED: NOTHING WRITTEN TO IT") IS MOVED HERE, ITS
// EXPECTATION CHANGED: THE COUNT IS WRITTEN (dca_executed 1 -> 2), WITHOUT A STATUS, ON `status=eq.cancelled`.
describe("[187 §4] a row read cancelled, expired or failed: its count advanced, its status never written", () => {
  for (const statusRead of ["cancelled", "expired", "failed"]) {
    test(`read ${statusRead}: dca_executed 1 -> 2 in a PATCH without status on status=eq.${statusRead}; "status kept: ${statusRead}"`, async () => {
      const rpc = await rpcStub()
      const sb = await supabaseStub({ status: statusRead, statusRead })
      const dir = tempDir("bf-187-4-")
      envFile(dir, "chain.env", { RPC_URL: rpc.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
      const run = await sh(`BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
      assert.equal(run.code, 0, run.all)
      noOutside(run)
      const patches = sb.writes.filter((w) => w.method === "PATCH")
      assert.equal(patches.length, 1, "one patch")
      assert.equal(patches[0].path, `/rest/v1/orders?id=eq.${ORDER.id}&status=eq.${statusRead}&select=id`)
      assert.equal("status" in patches[0].body, false, "the patch carries no status")
      assert.equal("executed_at" in patches[0].body, false)
      assert.equal(patches[0].body.dca_executed, 2)
      assert.equal(sb.row.dca_executed, 2, "the count advanced")
      assert.equal(sb.row.status, statusRead, "the status kept")
      assert.match(run.stdout, new RegExp(`^\\(the row is ${statusRead}: the patch is written without a status, only on a row still ${statusRead}\\)$`, "m"))
      assert.match(run.stdout, /orders patch: ok=true status=200 rows=1/)
      assert.match(run.stdout, new RegExp(`^status kept: ${statusRead} \\(the count is written without the status, on the status read\\)$`, "m"))
      assert.deepEqual(sb.writes.filter((w) => w.method === "POST").map((w) => w.body.tx_hash), [TX_B], "the fill's execution row, once")
    })
  }
  test("read cancelled, then made active by someone else before the PATCH: nothing written to it, \"status kept: active\" (read again)", async () => {
    const rpc = await rpcStub()
    const sb = await supabaseStub({ status: "active", statusRead: "cancelled" })
    const dir = tempDir("bf-187-4b-")
    envFile(dir, "chain.env", { RPC_URL: rpc.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 0, run.all)
    const patches = sb.writes.filter((w) => w.method === "PATCH")
    assert.equal(patches.length, 1, "one patch, nothing else written after it")
    assert.equal(sb.row.patched === true, false, "the row is not written")
    assert.equal(sb.row.dca_executed, ORDER.dca_executed)
    assert.equal(sb.row.status, "active")
    assert.match(run.stdout, /orders patch: ok=true status=200 rows=0/)
    assert.match(run.stdout, /^status kept: active \(read again; the count is written only on a row still cancelled, as it was read; nothing else is written\)$/m)
  })
  test("CONTROL: read active: the patch with its status, on status=in.(active,executing), as round 2", async () => {
    const rpc = await rpcStub()
    const sb = await supabaseStub({ status: "active", statusRead: "active" })
    const dir = tempDir("bf-187-4c-")
    envFile(dir, "chain.env", { RPC_URL: rpc.url, CHAIN_ID: 8453, SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: "stub-key" })
    const run = await sh(`BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=chain.env ${backfill(TX_B)}`, dir)
    assert.equal(run.code, 0, run.all)
    const patches = sb.writes.filter((w) => w.method === "PATCH")
    assert.deepEqual(patches.map((w) => [w.path, w.body.status, w.body.dca_executed]), [[`/rest/v1/orders?id=eq.${ORDER.id}&status=in.(active,executing)&select=id`, "active", 2]])
    assert.doesNotMatch(run.stdout, /status kept|without a status/)
  })
})

// [goal 168d R3-4, audit A123c] § 11 names what each recovery script prints when run from the repo root (where there is
// no env file): on f12409b8 it named the RPC_URL message for both, and the backfill stops at the Supabase one.
describe("[168d R3-4] from the repo root, each recovery script stops at the message § 11 names", () => {
  test("RR: list-missing-fills.mjs and backfill-execution.mjs from the root of a copy of the repo (no env file): § 11 quotes each one's line", async () => {
    const cell = recoveryCell()
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const { root } = repoCopy()
    const runs = {
      "list-missing-fills.mjs": await sh(`node contracts/order-engine/executor/list-missing-fills.mjs --from-ts ${T0} --out missing.json`, root),
      "backfill-execution.mjs": await sh(`node contracts/order-engine/executor/backfill-execution.mjs ${TX_B}`, root),
    }
    for (const [script, run] of Object.entries(runs)) {
      assert.equal(run.code, 1, `${script}: refused (${run.all})`)
      noOutside(run)
      const fatal = run.stderr.split("\n").find((l) => l.startsWith("FATAL: "))
      assert.ok(fatal, `${script} printed a FATAL line: ${run.stderr}`)
      const said = new RegExp("`" + esc(script) + "` (?:stops )?at `" + esc(fatal) + "`")
      assert.match(cell, said, `§ 11 names ${script}'s own line from the repo root: ${fatal}`)
    }
    assert.notEqual(runs["list-missing-fills.mjs"].stderr, runs["backfill-execution.mjs"].stderr, "control: the two scripts stop at different lines")
  })
})
