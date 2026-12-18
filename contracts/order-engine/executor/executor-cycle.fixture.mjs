// executor-cycle.fixture.mjs — TEST-ONLY helper (not a test: `node --test` does not pick it up).
//
// Runs the SHIPPED executeCycle of executor.js against an in-process fake PostgREST, a fake chain and a fake
// swap API, so a cycle-level test exercises the real text and not a model of it.
//
// executor.js runs main() when imported, so it cannot be imported as it is. loadExecutor() copies its source
// to a temp file with these edits and nothing else:
//   1. every import specifier is made absolute (relative ones point back at this directory, packages resolve
//      from this directory's node_modules);
//   2. the tail from "// Handle graceful shutdown" on (the signal handlers and the `main().catch(…)` call) is cut;
//   3. `Date` and `console` are bound to this load's own clock and log capture (two `const` lines at the top);
//   4. an `export { … }` line is appended (after `append`, module-scope code a test adds: basket-tick.fixture.mjs puts
//      main()'s own tick there, cut from the same source).
// `source` loads another executor.js the same way (the differential test loads origin/main's frozen copy).
//
// Each load is a fresh module: its in-memory state (rotation, strikes, ready list, registry) starts empty,
// like a keeper restart. The helper modules it imports are shared by every load in the process.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  HttpRequestError,
  RpcRequestError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  hashStruct,
  keccak256,
  toHex,
} from "viem"
import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from "./multicall3.js"
import { parseCreatedAt } from "./order-scan.js"
import { ORDER_EXECUTED_EVENT } from "./record-execution.js"

const EXECUTOR_DIR = new URL("./", import.meta.url)

export const FAKE_SUPABASE_URL = "http://supabase.fake.test"
export const FAKE_API_URL = "http://api.fake.test"
export const FAKE_RPC_URL = "http://rpc.fake.test/v2/fixture-rpc-key-0123456789"
export const TEST_CHAIN_ID = 8453
export const V2_EXECUTOR = "0x135B339902Ea4E0fB4CF059961dc8856bA1D2598"
export const V3_EXECUTOR = "0x686b4f812291F4De238E59ED00BA6dD6129e60a0"
export const KEEPER_WALLET = "0x00000000000000000000000000000000000CA11E"
// 1inch v6: a router swap-route.js maps to an /api/swap source (a DCA row's route is built through it).
export const ROUTER = "0x111111125421cA6dc452d289314280a0f8842A65"
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
const ZERO_HASH = `0x${"00".repeat(32)}`

// Registered on the fake chain's V3 executor (token → its USD feed).
export const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
export const USDC_FEED = "0x7e860098f58bbfc8648a4311b374b1d669a2bc6b"
export const WETH = "0x4200000000000000000000000000000000000006"
export const WETH_FEED = "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70"

// Everything this fixture writes goes into directories of its own (mkdtemp: a fixed name in the shared temp
// directory is a file anyone on the machine can create first), removed when the test process ends.
const scratchDirs = []
function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}
process.on("exit", () => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
})

// An empty env file for env.js to load (a missing one prints a warning on every test file).
const EMPTY_ENV_FILE = join(scratchDir("keeper-cycle-env-"), "empty.env")
writeFileSync(EMPTY_ENV_FILE, "")

// Set BEFORE the first executor import in this process: alert.js and friends read the environment lazily,
// executor.js reads it at module scope on every load.
Object.assign(process.env, {
  CHAIN_ID: String(TEST_CHAIN_ID),
  SUPABASE_URL: FAKE_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: "fixture-service-role-key-0123456789",
  ORDER_EXECUTOR_ADDRESS: V2_EXECUTOR,
  ORDER_EXECUTOR_V3_ADDRESS: V3_EXECUTOR,
  RPC_URL: FAKE_RPC_URL,
  EXECUTOR_ENV_FILE: EMPTY_ENV_FILE,
  TELEGRAM_BOT_TOKEN: "fixture-telegram-token-0123456789",
  TELEGRAM_CHAT_ID: "-100123",
})
for (const name of ["TERASWAP_API_URL", "FLASHBOTS_RPC_URL", "ETH_USD_FEED", "HEALTH_TOKEN", "COINGECKO_API_KEY"]) delete process.env[name]

const loads = (globalThis.__keeperCycleFixtureLoads ??= new Map())
let loadSeq = 0

function resolveSpecifier(spec) {
  if (spec.startsWith("./") || spec.startsWith("../")) return new URL(spec, EXECUTOR_DIR).href
  if (spec.startsWith("node:") || builtinModules.includes(spec)) return spec
  return import.meta.resolve(spec)
}

export const DEFAULT_EXPORTS = ["executeCycle", "stats"]

/**
 * Load a copy of executor.js (edits in the header). `env` is applied on top of the fixture's own variables
 * for this load only (executor.js reads them at module scope). `optional` names are exported as
 * `<name>__opt`, undefined when that executor.js has no such binding (an older source). `append`: module-scope code
 * placed after the source and before the export line.
 * @returns {Promise<{ mod: object, clock: { now: number }, logs: string[] }>}
 */
export async function loadExecutor({ source = new URL("executor.js", EXECUTOR_DIR), exports = DEFAULT_EXPORTS, optional = [], env = {}, startAt = Date.parse("2026-12-01T00:00:00.000Z"), append = "" } = {}) {
  const id = `load${++loadSeq}`
  const clock = { now: startAt }
  const logs = []
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(clock.now)
      else super(...args)
    }
    static now() {
      return clock.now
    }
  }
  const capture = (level) => (...args) => logs.push(`${level} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`)
  const fakeConsole = { log: capture("log"), error: capture("error"), warn: capture("warn"), info: capture("info"), debug: capture("debug") }
  loads.set(id, { Date: FakeDate, console: fakeConsole })

  const src = readFileSync(source, "utf8")
  const cut = src.indexOf("\n// Handle graceful shutdown")
  assert.ok(cut > 0, "executor.js no longer has its `// Handle graceful shutdown` tail: update the fixture")
  let rewritten = 0
  let body = src.slice(0, cut + 1).replace(/^((?:import\b[^\n]*?\bfrom|import|\}\s*from)\s*)"([^"\n]+)"/gm, (_m, head, spec) => {
    rewritten++
    return `${head}"${resolveSpecifier(spec)}"`
  })
  assert.ok(rewritten >= 20, `only ${rewritten} import specifiers rewritten: the fixture's import pattern is stale`)
  // At the very top: module-scope code of executor.js (the stats object, a FATAL line) uses both.
  const head = `const Date = globalThis.__keeperCycleFixtureLoads.get(${JSON.stringify(id)}).Date\nconst console = globalThis.__keeperCycleFixtureLoads.get(${JSON.stringify(id)}).console\n`
  body = `${head}${body}\n${append}\nexport { ${exports.join(", ")} }\n`
  for (const name of optional) body += `export const ${name}__opt = (() => { try { return ${name} } catch { return undefined } })()\n`

  const saved = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    if (v === null) delete process.env[k]
    else process.env[k] = v
  }
  try {
    const dir = scratchDir("keeper-cycle-")
    const file = join(dir, "executor-under-test.mjs")
    writeFileSync(file, body)
    const mod = await import(pathToFileURL(file).href)
    return { mod, clock, logs }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// ── rows ─────────────────────────────────────────────────────────────────────────────────────────

const hex40 = (n) => `0x${n.toString(16).padStart(40, "0")}`

/** `n` seconds after a fixed origin, in PostgREST's timestamptz shape. */
export function isoAt(n, micros = 0) {
  const s = new Date(Date.parse("2026-08-01T00:00:00.000Z") + n * 1000).toISOString().slice(0, 19)
  return micros ? `${s}.${String(micros).padStart(6, "0").replace(/0+$/, "")}+00:00` : `${s}+00:00`
}

/**
 * A fake orders row, as POST /api/orders stores one. `n` makes the id, wallet, nonce and created_at unique.
 *   type      "limit" (v3, with a pinned route the keeper can replay) or "dca"
 *   tokenIn   default USDC (registered ⇒ the row is TRUSTED when its priceFeed is zero or USDC's feed)
 *   priceFeed default: USDC's feed for a limit order, zero for a DCA
 *   v3        false ⇒ no maxSlippageBps key (a v2 order, asked on the v2 executor)
 */
export function makeRow(n, { type = "limit", tokenIn = USDC, tokenOut = WETH, priceFeed, status = "active", chainId = TEST_CHAIN_ID, expiry, createdAt, v3 = true, dcaTotal = 4 } = {}) {
  const isDca = type === "dca"
  const exp = expiry ?? Math.floor(Date.parse("2027-06-01T00:00:00.000Z") / 1000)
  const feed = priceFeed ?? (isDca ? ZERO_ADDRESS : tokenIn === USDC ? USDC_FEED : tokenIn === WETH ? WETH_FEED : hex40(0xfeed00 + n))
  const routerData = isDca ? undefined : `0x5a${n.toString(16).padStart(70, "0")}`
  return {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
    created_at: createdAt ?? isoAt(n),
    updated_at: createdAt ?? isoAt(n),
    status,
    chain_id: chainId,
    wallet: hex40(0xa00000 + n),
    order_type: isDca ? "dca" : "limit",
    token_in: tokenIn,
    token_out: tokenOut,
    token_in_decimals: 6,
    token_out_decimals: 18,
    price_feed: feed,
    amount_in: "4000000",
    expiry: exp,
    signature: `0x${"11".repeat(64)}1b`,
    order_hash: keccak256(toHex(`order-${n}`)),
    consecutive_failures: 0,
    last_attempt_at: null,
    dca_interval: isDca ? 3600 : 0,
    dca_total: isDca ? dcaTotal : 1,
    dca_executed: 0,
    dca_last_exec: null,
    error: null,
    order_data: {
      owner: hex40(0xa00000 + n),
      tokenIn,
      tokenOut,
      amountIn: "4000000",
      minAmountOut: "1",
      ...(v3 ? { maxSlippageBps: 50 } : {}),
      orderType: isDca ? 2 : 0,
      condition: 0,
      targetPrice: "100000000",
      priceFeed: feed,
      expiry: String(exp),
      nonce: String(1_000_000 + n),
      router: ROUTER,
      routerDataHash: routerData ? keccak256(routerData) : ZERO_HASH,
      ...(routerData ? { routerData } : {}),
      dcaInterval: isDca ? "3600" : "0",
      dcaTotal: isDca ? String(dcaTotal) : "0",
    },
  }
}

// ── errors, as viem throws them ──────────────────────────────────────────────────────────────────

/** A JSON-RPC error body from the node, as viem's http transport wraps it. */
export function rpcError(code, message) {
  return new RpcRequestError({ body: { method: "eth_call" }, error: { code, message }, url: FAKE_RPC_URL })
}
/** Base (reth), measured 2026-11-30 on mainnet.base.org for a call that burns its 300,000 gas. */
export const outOfGasError = () => rpcError(-32003, "out of gas: gas required exceeds: 300000")
export const revertError = () => rpcError(3, "execution reverted")
/** A provider answering HTTP 503: a read error, whatever the page says. */
export const transportError = () => new HttpRequestError({ url: FAKE_RPC_URL, status: 503, details: "Service Unavailable" })

// ── fake PostgREST ───────────────────────────────────────────────────────────────────────────────

// [goal 158] and the Split DCA tables' integer columns (a keyset on basket_ticks.tick compares numbers).
const NUMERIC_COLUMNS = new Set(["chain_id", "expiry", "dca_executed", "dca_total", "consecutive_failures", "execution_number", "tick", "t0", "cycles", "cadence_s", "threshold_bps", "band_bps", "stable_leg", "leg0_n", "leg1_n", "leg2_n"])
const TIME_COLUMNS = new Set(["created_at", "updated_at", "last_attempt_at", "dca_last_exec", "executed_at"])

function compareValues(column, a, b) {
  if (NUMERIC_COLUMNS.has(column)) return Number(a) - Number(b)
  if (TIME_COLUMNS.has(column)) {
    const ta = parseCreatedAt(String(a))
    const tb = parseCreatedAt(String(b))
    if (ta && tb) return ta[0] - tb[0] || ta[1] - tb[1]
  }
  const sa = String(a).toLowerCase()
  const sb = String(b).toLowerCase()
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

const unquote = (v) => (v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v)

/** One `column.op.value` (or `op.value` with the column given) as a predicate. Throws on an unknown operator. */
function predicate(column, expr) {
  let negate = false
  let rest = expr
  if (rest.startsWith("not.")) {
    negate = true
    rest = rest.slice(4)
  }
  const dot = rest.indexOf(".")
  const op = dot < 0 ? rest : rest.slice(0, dot)
  const raw = dot < 0 ? "" : rest.slice(dot + 1)
  let test
  if (op === "in") {
    assert.ok(raw.startsWith("(") && raw.endsWith(")"), `in needs a (list): ${expr}`)
    const list = raw.slice(1, -1).split(",").map((v) => unquote(v.trim()))
    test = (row) => list.some((v) => compareValues(column, row[column], v) === 0)
  } else if (op === "is") {
    test = (row) => (raw === "null" ? row[column] == null : String(row[column]) === raw)
  } else {
    const value = unquote(raw)
    const cmp = { eq: (c) => c === 0, neq: (c) => c !== 0, lt: (c) => c < 0, lte: (c) => c <= 0, gt: (c) => c > 0, gte: (c) => c >= 0 }[op]
    if (!cmp) throw new Error(`fake PostgREST: unknown operator in ${column}=${expr}`)
    test = (row) => row[column] != null && cmp(compareValues(column, row[column], value))
  }
  return negate ? (row) => !test(row) : test
}

/** Split `a,b(c,d),"e,f"` at top-level commas. */
function splitTop(text) {
  const out = []
  let depth = 0
  let quoted = false
  let cur = ""
  for (const ch of text) {
    if (ch === '"') quoted = !quoted
    if (!quoted && ch === "(") depth++
    if (!quoted && ch === ")") depth--
    if (!quoted && depth === 0 && ch === ",") {
      out.push(cur)
      cur = ""
    } else cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/** A PostgREST logic tree: `(a.gt.1,and(b.eq.2,c.lt.3))`, joined by `join` ("or" | "and"). */
function logicTree(text, join) {
  assert.ok(text.startsWith("(") && text.endsWith(")"), `fake PostgREST: a logic tree needs parentheses: ${text}`)
  const parts = splitTop(text.slice(1, -1)).map((item) => {
    if (item.startsWith("and(")) return logicTree(item.slice(3), "and")
    if (item.startsWith("or(")) return logicTree(item.slice(2), "or")
    const dot = item.indexOf(".")
    assert.ok(dot > 0, `fake PostgREST: not a filter: ${item}`)
    return predicate(item.slice(0, dot), item.slice(dot + 1))
  })
  return join === "or" ? (row) => parts.some((p) => p(row)) : (row) => parts.every((p) => p(row))
}

function rowFilter(params) {
  const tests = []
  for (const [key, value] of params) {
    if (key === "select" || key === "order" || key === "limit" || key === "offset") continue
    if (key === "or" || key === "and") tests.push(logicTree(value, key))
    else tests.push(predicate(key, value))
  }
  return (row) => tests.every((t) => t(row))
}

function orderComparator(order) {
  const keys = order.split(",").map((part) => {
    const [column, dir = "asc"] = part.split(".")
    return { column, sign: dir === "desc" ? -1 : 1 }
  })
  return (a, b) => {
    for (const { column, sign } of keys) {
      const c = compareValues(column, a[column], b[column])
      if (c !== 0) return sign * c
    }
    return 0
  }
}

const json = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

/**
 * The fake database. `tables.orders` is the live array (tests read and edit it directly).
 * `fail(req)` may return null (answer normally), `{ status, body?, headers? }`, "throw" (a network error) or a
 * number of milliseconds to wait before answering normally (the caller's AbortSignal can fire first).
 * [goal 187 §5] Or "timeout": the request's time limit ran out before it landed (nothing written), or "landed-timeout":
 * it landed (written, as with null) and its time limit ran out before the answer came. Both throw what fetch throws then,
 * a DOMException named TimeoutError (AbortSignal.timeout's reason), without waiting for the real limit.
 * [goal 184 C1] `headers` (e.g. a Content-Range) go on that answer; a 204 has no body.
 *
 * [goal 158] `baskets` (also `db.baskets`, changeable during a test): the Split DCA tables `baskets` and `basket_ticks`.
 *   "absent"   (default) they are unknown tables, as before: a request on them is unexpected
 *   "missing"  production today (migration 20261116120000 not applied): 404 with code PGRST205
 *   "present"  both tables, with basket_ticks' UNIQUE (basket_id, tick) (409 / 23505) and its foreign key (409 / 23503)
 * `Prefer: return=representation` on a POST or a PATCH answers with the rows written, as PostgREST does.
 */
export function createFakeDb(rows = [], { baskets = "absent" } = {}) {
  const tables = {
    orders: rows.map((r) => structuredClone(r)),
    order_executions: [],
    circuit_breaker: [{ id: "dca", frozen: false, reason: null }],
    keeper_runtime_config: [],
    baskets: [],
    basket_ticks: [],
  }
  const BASKET_TABLES = new Set(["baskets", "basket_ticks"])
  // `cacheRows`: keep each order row's JSON text between reads (dropped when a PATCH writes the row). Opt-in:
  // only for a test that changes rows through requests or by adding rows, never by editing a row object.
  // `keepRequests: false` stops the request log from growing over a long run.
  const db = { tables, requests: [], unexpected: [], fail: () => null, cacheRows: false, keepRequests: true, baskets }
  const rowText = new WeakMap()
  const textOf = (row) => {
    let t = rowText.get(row)
    if (t === undefined) rowText.set(row, (t = JSON.stringify(row)))
    return t
  }

  db.handle = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    const table = url.pathname.replace(/^\/rest\/v1\//, "")
    const headers = new Headers(init.headers || {})
    // `limited`: the caller gave the request a time limit (an AbortSignal).
    const req = { method, table, search: url.search, params: url.searchParams, prefer: headers.get("prefer") || "", body: init.body ? JSON.parse(init.body) : null, limited: Boolean(init.signal) }
    if (db.keepRequests) db.requests.push(req)
    const verdict = db.fail(req)
    if (verdict === "throw") throw new TypeError("fetch failed")
    const timedOut = () => new DOMException("The operation was aborted due to timeout", "TimeoutError")
    if (verdict === "timeout") throw timedOut()
    if (verdict === "landed-timeout") {
      // the request is answered normally (it lands), with no fault and not logged twice; its answer is never read
      const { fail, keepRequests } = db
      db.fail = () => null
      db.keepRequests = false
      const landed = db.handle(url, { ...init, signal: undefined }) // synchronous up to its answer: no fault, no wait
      db.fail = fail
      db.keepRequests = keepRequests
      await landed
      throw timedOut()
    }
    if (typeof verdict === "number") {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, verdict)
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t)
          reject(init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError"))
        })
      })
    } else if (verdict && typeof verdict === "object") {
      const body = verdict.status === 204 ? null : (verdict.body ?? '{"message":"fixture failure"}')
      return new Response(body, { status: verdict.status, headers: { "content-type": "application/json", ...(verdict.headers ?? {}) } })
    }
    if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
    if (BASKET_TABLES.has(table) && db.baskets === "missing") {
      return json(404, { code: "PGRST205", details: null, hint: null, message: `Could not find the table 'public.${table}' in the schema cache` })
    }
    const data = BASKET_TABLES.has(table) && db.baskets !== "present" ? undefined : tables[table]
    if (!data) {
      db.unexpected.push(req)
      return json(404, { message: `fake PostgREST: no table ${table}` })
    }
    let match
    try {
      match = rowFilter(url.searchParams)
    } catch (err) {
      db.unexpected.push({ ...req, error: err.message })
      return json(400, { message: err.message })
    }
    if (method === "GET" || method === "HEAD") {
      let out = data.filter(match)
      const order = url.searchParams.get("order")
      if (order) out = [...out].sort(orderComparator(order))
      const total = out.length
      const limit = url.searchParams.get("limit")
      if (limit !== null) out = out.slice(0, Number(limit))
      const range = req.prefer.includes("count=exact") ? `${out.length ? `0-${out.length - 1}` : "*"}/${total}` : `${out.length ? `0-${out.length - 1}` : "*"}/*`
      if (db.cacheRows && method === "GET" && table === "orders") {
        return new Response(`[${out.map(textOf).join(",")}]`, { status: 200, headers: { "content-type": "application/json", "content-range": range } })
      }
      return json(200, method === "HEAD" ? null : out.map((r) => structuredClone(r)), { "content-range": range })
    }
    if (method === "PATCH") {
      const hit = data.filter(match)
      for (const row of hit) {
        Object.assign(row, structuredClone(req.body))
        rowText.delete(row)
      }
      // As PostgREST answers: "0-N/*" when rows changed, "*/*" when none did; [goal 184 C1] with `Prefer: count=exact` the
      // total is the count, "0-N/(N+1)" and "*/0" (before, this double answered "0-N/*" / "*/*" whatever the Prefer).
      const range = `${hit.length ? `0-${hit.length - 1}` : "*"}/${req.prefer.includes("count=exact") ? hit.length : "*"}`
      if (req.prefer.includes("return=representation")) return json(200, hit.map((r) => structuredClone(r)), { "content-range": range })
      return new Response(null, { status: 204, headers: { "content-range": range } })
    }
    if (method === "POST") {
      if (table === "order_executions" && data.some((r) => r.tx_hash === req.body.tx_hash)) {
        return json(409, { code: "23505", message: "duplicate key value violates unique constraint" })
      }
      if (table === "basket_ticks") {
        if (!tables.baskets.some((b) => b.id === req.body.basket_id)) return json(409, { code: "23503", message: "insert or update on table violates foreign key constraint" })
        if (data.some((r) => r.basket_id === req.body.basket_id && r.tick === req.body.tick)) {
          return json(409, { code: "23505", message: "duplicate key value violates unique constraint \"basket_ticks_basket_tick_unique\"" })
        }
      }
      const stored = { id: `${BASKET_TABLES.has(table) ? table : "exec"}-${data.length + 1}`, ...(BASKET_TABLES.has(table) ? { created_at: new Date().toISOString() } : {}), ...structuredClone(req.body) }
      data.push(stored)
      if (req.prefer.includes("return=representation")) return json(201, [structuredClone(stored)])
      return new Response(null, { status: 201 })
    }
    db.unexpected.push(req)
    return json(405, { message: "fake PostgREST: method not handled" })
  }
  /** PATCH and POST requests so far, as `{ method, table, search, body }`. */
  db.writes = () => db.requests.filter((r) => r.method === "PATCH" || r.method === "POST")
  db.row = (id) => tables.orders.find((r) => r.id === id)
  return db
}

// ── fake chain ───────────────────────────────────────────────────────────────────────────────────

const CAN_EXECUTE_OUTPUTS = [
  { name: "canExec", type: "bool" },
  { name: "reason", type: "string" },
]
const encodeAnswer = (canExec, reason) => encodeAbiParameters(CAN_EXECUTE_OUTPUTS, [canExec, reason])
const ANSWER_TRUE = encodeAnswer(true, "")
const answerFalse = new Map()
const SELECTOR_TOKEN_USD_FEEDS = "0x" + keccak256(toHex("tokenUsdFeeds(address)")).slice(2, 10)
const FEED_OUTPUTS = [{ type: "address" }, { type: "uint8" }, { type: "uint8" }, { type: "uint256" }, { type: "bool" }]

/**
 * The fake chain. Orders are known by their signed nonce (unique per makeRow).
 *   chain.set(row, { ready, burn, revert })   how that order's canExecute behaves
 *   burn    the order's tokenIn / priceFeed burns all the gas it is given
 *   revert  canExecute reverts
 *   ready   canExecute answers true (false: "Insufficient balance")
 *   slowMs  the order's own call answers only after this many milliseconds
 * `chain.fail(info)` may return an Error to throw for that RPC call (info: { method, kind, ids }).
 * Every eth_call the keeper makes is recorded in chain.calls as { kind, ids, gas }:
 *   kind "multicall" (a batch of canExecute), "single" (one canExecute by raw eth_call), "path" (the
 *   execution path's own readContract), "registry" (tokenUsdFeeds batch).
 */
export function createFakeChain({ registry = { [USDC]: USDC_FEED, [WETH]: WETH_FEED }, abis }) {
  const chain = {
    registry: new Map(Object.entries(registry).map(([t, f]) => [t.toLowerCase(), f.toLowerCase()])),
    behaviour: new Map(), // nonce → { ready, burn, revert }
    untrusted: new Set(), // nonces of rows the test declared untrusted (for the "never batched" check)
    calls: [],
    violations: [],
    fills: [], // { nonce, hash, to, args }
    receipts: new Map(),
    dcaCount: new Map(),
    balance: 10n ** 18n,
    gasPrice: 1_000_000n, // 0.001 gwei: Base's NORMAL tier
    feedPrices: new Map([[USDC_FEED, 1], [WETH_FEED, 3000]]), // USD answer of each Chainlink feed
    priceAgeSec: 0, // [goal 162 B] how old every Chainlink round is, in seconds
    block: 1_000n,
    fail: () => null,
    receiptUnavailable: false,
    cancelledHashes: new Set(), // [goal 184 C3] order hashes (lowercase) the executor's cancelledOrders answers true for
    // [goal 184b §3] the block each cancel landed in (hash → block). A cancel with no block here counts as older than any
    // block (as a dcaExecutions count set without a receipt). A reorg that drops a cancel: delete its hash from both.
    cancelledAt: new Map(),
  }
  const decoded = new Map() // calldata → { nonce, order }
  const decodeCanExecute = (data) => {
    let hit = decoded.get(data)
    if (!hit) {
      let order = null
      for (const abi of abis) {
        try {
          const d = decodeFunctionData({ abi, data })
          if (d.functionName === "canExecute") {
            order = d.args[0]
            break
          }
        } catch {
          /* the other executor's ABI */
        }
      }
      assert.ok(order, "the fake chain was sent calldata that is not canExecute")
      hit = { nonce: order.nonce.toString(), order }
      decoded.set(data, hit)
    }
    return hit
  }
  const stateOf = (nonce) => chain.behaviour.get(nonce) ?? { ready: false }
  const answerOf = (nonce) => {
    const s = stateOf(nonce)
    if (s.ready) return ANSWER_TRUE
    const reason = s.reason ?? "Insufficient balance"
    let a = answerFalse.get(reason)
    if (!a) answerFalse.set(reason, (a = encodeAnswer(false, reason)))
    return a
  }
  const guard = (info) => {
    const err = chain.fail(info)
    if (err) throw err
  }

  chain.set = (row, state) => chain.behaviour.set(String(row.order_data.nonce), { ...stateOf(String(row.order_data.nonce)), ...state })
  chain.markUntrusted = (row) => chain.untrusted.add(String(row.order_data.nonce))

  chain.publicClient = {
    async getBalance() {
      guard({ method: "getBalance", kind: "balance", ids: [] })
      return chain.balance
    },
    async getGasPrice() {
      guard({ method: "getGasPrice", kind: "gas", ids: [] })
      return chain.gasPrice
    },
    async getBlock() {
      guard({ method: "getBlock", kind: "gas", ids: [] })
      return { number: chain.block, baseFeePerGas: chain.gasPrice, timestamp: 1_800_000_000n }
    },
    async call(req) {
      const extra = Object.keys(req).filter((k) => !["to", "data", "gas"].includes(k))
      assert.deepEqual(extra, [], "the scan sent an eth_call with a field the fake chain does not know")
      if (req.to === MULTICALL3_ADDRESS) {
        const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data: req.data })
        const inner = args[0]
        if (inner.length > 0 && inner.every((c) => c.callData.startsWith(SELECTOR_TOKEN_USD_FEEDS))) {
          chain.calls.push({ kind: "registry", ids: [], gas: req.gas })
          guard({ method: "call", kind: "registry", ids: [] })
          const results = inner.map((c) => {
            const token = `0x${c.callData.slice(-40)}`.toLowerCase()
            const feed = chain.registry.get(token)
            return { success: true, returnData: encodeAbiParameters(FEED_OUTPUTS, [feed ?? ZERO_ADDRESS, feed ? 8 : 0, feed ? 6 : 0, 0n, Boolean(feed)]) }
          })
          return { data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: results }) }
        }
        const nonces = inner.map((c) => decodeCanExecute(c.callData).nonce)
        chain.calls.push({ kind: "multicall", ids: nonces, gas: req.gas })
        for (const n of nonces) if (chain.untrusted.has(n)) chain.violations.push(`untrusted order ${n} was asked inside a batch of ${nonces.length}`)
        guard({ method: "call", kind: "multicall", ids: nonces })
        // One burner inside a batch takes the gas the calls after it need: the whole batch fails.
        if (nonces.some((n) => stateOf(n).burn)) throw revertError()
        const results = nonces.map((n) => (stateOf(n).revert ? { success: false, returnData: "0x" } : { success: true, returnData: answerOf(n) }))
        return { data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: results }) }
      }
      const { nonce } = decodeCanExecute(req.data)
      chain.calls.push({ kind: "single", ids: [nonce], gas: req.gas, to: req.to })
      if (chain.untrusted.has(nonce) && req.gas !== 300_000n) chain.violations.push(`untrusted order ${nonce} was asked alone with gas ${req.gas}`)
      guard({ method: "call", kind: "single", ids: [nonce] })
      const s = stateOf(nonce)
      if (s.slowMs) await new Promise((resolve) => setTimeout(resolve, s.slowMs))
      if (s.burn) throw outOfGasError()
      if (s.revert) throw revertError()
      return { data: answerOf(nonce) }
    },
    async readContract({ address, functionName, args, blockNumber }) {
      if (functionName === "canExecute") {
        const nonce = args[0].nonce.toString()
        chain.calls.push({ kind: "path", ids: [nonce], gas: undefined, to: address })
        guard({ method: "readContract", kind: "path", ids: [nonce] })
        const s = stateOf(nonce)
        if (s.burn) throw outOfGasError()
        if (s.revert) throw revertError()
        return [s.ready === true, s.ready ? "" : (s.reason ?? "Insufficient balance")]
      }
      guard({ method: "readContract", kind: functionName, ids: [] })
      if (functionName === "latestRoundData") {
        const usd = chain.feedPrices.get(String(address).toLowerCase()) ?? 1
        return [1n, BigInt(Math.round(usd * 1e8)), 0n, BigInt(Math.floor(Date.now() / 1000) - chain.priceAgeSec), 1n]
      }
      if (functionName === "tokenUsdFeeds") {
        const feed = chain.registry.get(String(args[0]).toLowerCase())
        return [feed ?? ZERO_ADDRESS, feed ? 8 : 0, feed ? 6 : 0, 0n, Boolean(feed)]
      }
      if (functionName === "dcaExecutions") {
        const hash = String(args[0]).toLowerCase()
        const now = chain.dcaCount.get(hash) ?? 0
        if (blockNumber === undefined) return BigInt(now)
        // [goal 168d R3-1] the count AT a block (eth_call with a block number): the count now less this order's fills
        // mined after that block (a count set without a receipt counts as older than any block)
        let after = 0
        for (const r of chain.receipts.values()) {
          if (r.pending || r.status !== "success" || BigInt(r.blockNumber) <= BigInt(blockNumber)) continue
          if (r.logs.some((lg) => lg.topics[1].toLowerCase() === hash)) after++
        }
        return BigInt(Math.max(0, now - after))
      }
      // [goal 184 C3] the executor's public mapping cancelledOrders(bytes32) -> bool (v2 :146, v3 :173)
      // [goal 184b §3] AT a block (eth_call with a block number): true only if the cancel landed at or before it
      if (functionName === "cancelledOrders") {
        const hash = String(args[0]).toLowerCase()
        if (!chain.cancelledHashes.has(hash)) return false
        const landed = chain.cancelledAt.get(hash)
        return blockNumber === undefined || landed === undefined || BigInt(landed) <= BigInt(blockNumber)
      }
      throw new Error(`fake chain: readContract ${functionName} is not modelled`)
    },
    async waitForTransactionReceipt({ hash }) {
      guard({ method: "waitForTransactionReceipt", kind: "receipt", ids: [hash] })
      // [goal 150b R3.5] The process dies here, between the send and the writes: the wait never ends.
      if (chain.hangReceipts) return new Promise(() => {})
      if (chain.receiptUnavailable) throw transportError()
      return chain.receipts.get(hash)
    },
    async getBlockNumber() {
      guard({ method: "getBlockNumber", kind: "block", ids: [] })
      return chain.block
    },
    /** [goal 150b R3.5] The keeper wallet's nonce: "pending" counts every transaction sent, "latest" only the mined ones. */
    async getTransactionCount({ blockTag }) {
      guard({ method: "getTransactionCount", kind: "nonce", ids: [] })
      const mined = [...chain.receipts.values()].filter((r) => !r.pending).length
      return blockTag === "pending" ? chain.fills.length : mined
    },
    async getTransactionReceipt({ hash }) {
      guard({ method: "getTransactionReceipt", kind: "receipt", ids: [hash] })
      const r = chain.receipts.get(hash)
      if (!r || r.pending) throw new TransactionReceiptNotFoundError({ hash })
      return r
    },
    async getLogs({ address, args, fromBlock, toBlock }) {
      guard({ method: "getLogs", kind: "logs", ids: [] })
      const out = []
      for (const r of chain.receipts.values()) {
        if (r.pending || r.status !== "success") continue
        for (const lg of r.logs) {
          if (lg.address.toLowerCase() !== String(address).toLowerCase()) continue
          // an indexed argument may be one value or a list of values (any of them), as in eth_getLogs
          const wanted = args?.orderHash === undefined ? null : (Array.isArray(args.orderHash) ? args.orderHash : [args.orderHash]).map((h) => String(h).toLowerCase())
          if (wanted && !wanted.includes(lg.topics[1].toLowerCase())) continue
          if (fromBlock !== undefined && lg.blockNumber < fromBlock) continue
          if (toBlock !== undefined && lg.blockNumber > toBlock) continue
          out.push(lg)
        }
      }
      return out
    },
  }

  /**
   * The executor's getOrderHash of a signed order: EIP-712 hashStruct("Order", struct) under the schema of the executor
   * it was sent to (v3 has maxSlippageBps). [goal 150b R3.5] Real, so the keeper can find a fill by its order hash.
   */
  const orderFields = (abi) => abi.find((f) => f.name === "canExecute").inputs[0].components.map(({ name, type }) => ({ name, type }))
  chain.orderHashOf = (struct) => {
    const abi = abis.find((a) => orderFields(a).some((f) => f.name === "maxSlippageBps") === Object.hasOwn(struct, "maxSlippageBps"))
    return hashStruct({ data: struct, primaryType: "Order", types: { Order: orderFields(abi) } })
  }

  chain.walletClient = {
    account: { address: KEEPER_WALLET },
    async writeContract({ address, functionName, args }) {
      assert.equal(functionName, "executeOrder")
      const nonce = args[0].nonce.toString()
      guard({ method: "writeContract", kind: "send", ids: [nonce] })
      // The hash depends on the order and on how many transactions it has had, never on what was sent before
      // it for OTHER orders (two keepers that take the same orders in a different sequence get the same hashes).
      const hash = keccak256(toHex(`tx-${nonce}-${chain.fills.filter((f) => f.nonce === nonce).length + 1}`))
      chain.block += 1n
      const reverted = stateOf(nonce).txReverts === true
      const orderHash = chain.orderHashOf(args[0])
      const isDca = Number(args[0].orderType) === 2
      const logs = reverted
        ? []
        : [
            {
              address,
              blockNumber: chain.block,
              transactionHash: hash,
              logIndex: 0,
              topics: encodeEventTopics({ abi: [ORDER_EXECUTED_EVENT], eventName: "OrderExecuted", args: { orderHash, owner: args[0].owner, orderType: Number(args[0].orderType) } }),
              data: encodeAbiParameters(
                [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
                [args[0].tokenIn, args[0].tokenOut, isDca ? args[0].amountIn / args[0].dcaTotal : args[0].amountIn, 777n, 4n],
              ),
            },
          ]
      chain.receipts.set(hash, { status: reverted ? "reverted" : "success", transactionHash: hash, blockNumber: chain.block, gasUsed: 210_000n, effectiveGasPrice: 1_000_000n, logs, pending: stateOf(nonce).txPending === true })
      chain.fills.push({ nonce, hash, to: address, args })
      if (!reverted) {
        if (isDca) {
          const n = (chain.dcaCount.get(orderHash.toLowerCase()) ?? 0) + 1
          chain.dcaCount.set(orderHash.toLowerCase(), n)
          chain.set({ order_data: { nonce } }, { ready: false, reason: n >= Number(args[0].dcaTotal) ? "DCA complete" : "DCA interval not reached" })
        } else {
          chain.set({ order_data: { nonce } }, { ready: false, reason: "Nonce used" })
        }
      }
      return hash
    },
  }
  return chain
}

// ── the world: database + chain + fetch ──────────────────────────────────────────────────────────

/**
 * Wire a fake database and a fake chain to one loaded executor and replace global fetch while it is in use.
 * `world.cycle()` runs ONE shipped executeCycle and then moves the clock 30 s forward.
 */
export function createWorld({ loaded, rows = [], registry, abis, from = null, baskets = "absent" }) {
  // [goal 150b R3.5] `from`: a world whose keeper process "died": this new loaded keeper (a restart) works on the SAME
  // database, chain, swap API and Telegram (its clock and logs are its own).
  const db = from ? from.db : createFakeDb(rows, { baskets })
  const chain = from ? from.chain : createFakeChain({ registry, abis })
  const telegram = from ? from.telegram : []
  const other = from ? from.other : []
  // The swap API and the two off-chain price sources a DCA fill needs (executor loaded with
  // TERASWAP_API_URL = FAKE_API_URL). `api.swap(body)` / `api.quote(params)` may be replaced by a test and
  // return { status, json }.
  const api = from ? from.api : {
    prices: new Map([[USDC, 1], [WETH, 3000]]),
    requests: [],
    priceAgeSec: 0, // [goal 162 B] how old every DefiLlama and CoinGecko price is, in seconds
    out(body) {
      const pIn = api.prices.get(String(body.src).toLowerCase())
      const pOut = api.prices.get(String(body.dst).toLowerCase())
      if (!pIn || !pOut) return null
      const human = (Number(body.amount) / 10 ** Number(body.srcDecimals ?? 18)) * (pIn / pOut)
      return BigInt(Math.floor(human * 10 ** Number(body.dstDecimals ?? 18))).toString()
    },
    swap(body) {
      const toAmount = api.out(body)
      if (toAmount === null) return { status: 422, json: { error: "no route", code: "NO_ROUTE" } }
      return { status: 200, json: { tx: { to: ROUTER, data: "0xfeedface" }, toAmount } }
    },
    quote(params) {
      const toAmount = api.out({ src: params.get("src"), dst: params.get("dst"), amount: params.get("amount"), srcDecimals: params.get("srcDecimals"), dstDecimals: params.get("dstDecimals") })
      if (toAmount === null) return { status: 404, json: {} }
      return { status: 200, json: { best: { source: "1inch", toAmount }, all: [{ source: "1inch", toAmount }, { source: "0x", toAmount: ((BigInt(toAmount) * 999n) / 1000n).toString() }] } }
    },
  }
  const realFetch = globalThis.fetch
  // [goal 150b R3.3] The keeper alerts on its process's resident memory (process.memoryUsage.rss). A test process holds
  // far more than a keeper would (many worlds, the runner), so during a cycle the world answers for it: `world.rss`.
  const realRss = process.memoryUsage.rss
  const fakeFetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url)
    if (url.origin === FAKE_SUPABASE_URL) return db.handle(url, init)
    if (url.host === "api.telegram.org") {
      // [goal 168b S-2] `telegram.fault()` (a test's, shared by a restart): an HTTP status Telegram answers instead
      // (429, 502), or "network" (fetch throws); null or unset: delivered
      // [goal 168c R2-3] or "hang": no answer, the request ends only when the keeper aborts it (its 10 s time limit);
      // fault() is given the message's text
      // [goal 168d R3-2] or "late": delivered (it is in the list) but answered only after the keeper's 10 s limit (a hang)
      const fault = typeof telegram.fault === "function" ? telegram.fault(JSON.parse(init.body || "{}").text ?? "") : null
      if (fault === "network") throw new TypeError("fetch failed")
      if (fault === "late") telegram[telegram.length] = JSON.parse(init.body || "{}").text ?? ""
      if (fault === "hang" || fault === "late") {
        return new Promise((_, reject) => {
          const abort = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))
          if (init.signal?.aborted) abort()
          else init.signal?.addEventListener("abort", abort, { once: true })
        })
      }
      if (fault) return json(fault, { ok: false, error_code: fault, description: "fixture: Telegram refused" })
      telegram.push(JSON.parse(init.body || "{}").text ?? "")
      return json(200, { ok: true })
    }
    if (url.origin === FAKE_API_URL) {
      api.requests.push(`${init.method || "GET"} ${url.pathname}`)
      const r = url.pathname === "/api/swap" ? api.swap(JSON.parse(init.body || "{}")) : url.pathname === "/api/quote" ? api.quote(url.searchParams) : { status: 404, json: {} }
      return json(r.status, r.json)
    }
    const nowSec = Math.floor(Date.now() / 1000) - api.priceAgeSec
    if (url.host === "coins.llama.fi") {
      const coins = {}
      for (const key of decodeURIComponent(url.pathname.split("/").pop()).split(",")) {
        const usd = api.prices.get(key.split(":")[1]?.toLowerCase())
        if (usd) coins[key] = { price: usd, timestamp: nowSec }
      }
      return json(200, { coins })
    }
    if (url.host === "api.coingecko.com") {
      const out = {}
      for (const a of (url.searchParams.get("contract_addresses") || "").split(",")) {
        const usd = api.prices.get(a.toLowerCase())
        if (usd) out[a.toLowerCase()] = { usd, last_updated_at: nowSec }
      }
      return json(200, out)
    }
    other.push(`${init.method || "GET"} ${url.origin}${url.pathname}`)
    return json(501, { message: "fixture: host not modelled" })
  }
  // [goal 168 S-5] The machine's home: the keeper keeps state files under $HOME/.teraswap-keeper (rpc-auth.js
  // keeperStateDir; a leg alert's "sent by an earlier process" mark is one). Each world has a home of its own, made the
  // first time a cycle runs in it; a restart (`from`) is the same machine: the same home. Never the real one.
  const machine = from ? from.machine : { home: null }
  let realHome
  const world = {
    db,
    chain,
    api,
    telegram,
    other,
    machine,
    logs: loaded.logs,
    clock: loaded.clock,
    mod: loaded.mod,
    cycles: 0,
    /** The keeper process's resident memory, in bytes, as the keeper reads it during a cycle (64 MB: a quiet keeper). */
    rss: 64 * 1_048_576,
    install() {
      globalThis.fetch = fakeFetch
      process.memoryUsage.rss = () => world.rss
      if (machine.home === null) machine.home = scratchDir("keeper-world-home-")
      realHome = process.env.HOME
      process.env.HOME = machine.home
    },
    uninstall() {
      globalThis.fetch = realFetch
      process.memoryUsage.rss = realRss
      process.env.HOME = realHome
    },
    /** [goal 158] Run `fn(mod)` inside this world (its fetch installed), e.g. an exported boot step. */
    async run(fn) {
      world.install()
      try {
        return await fn(loaded.mod)
      } finally {
        world.uninstall()
      }
    },
    /** One shipped cycle; returns what executeCycle returned. */
    async cycle({ advanceMs = 30_000 } = {}) {
      world.install()
      try {
        const out = await loaded.mod.executeCycle(chain.publicClient, chain.walletClient, null, null, null, null)
        world.cycles++
        return out
      } finally {
        world.uninstall()
        loaded.clock.now += advanceMs
      }
    },
    /** The scan's eth_calls made since `from` (an index into chain.calls). */
    callsSince(from) {
      return chain.calls.slice(from)
    },
    lastLine(prefix) {
      for (let i = loaded.logs.length - 1; i >= 0; i--) {
        const at = loaded.logs[i].indexOf(prefix)
        if (at >= 0) return loaded.logs[i].slice(at)
      }
      return null
    },
  }
  return world
}

/** The two executor ABIs of a loaded executor.js, for createWorld({ abis }). */
export const ABI_EXPORTS = ["ORDER_EXECUTOR_ABI", "ORDER_EXECUTOR_V3_ABI"]
