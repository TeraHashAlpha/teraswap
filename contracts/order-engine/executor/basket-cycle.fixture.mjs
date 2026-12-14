// basket-cycle.fixture.mjs — TEST-ONLY helpers (not a test) for goal 158's shipped-cycle tests: a world of the cycle
// fixture with the basket tables present, Base's basket tokens priced by the keeper's three sources, and a recorder of
// the order in which the database and the chain were asked.

import { mock } from "node:test"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor } from "./executor-cycle.fixture.mjs"
import { BASE, BASE_FEEDS, BASE_REFERENCE_USD } from "./basket.fixture.mjs"

export const BASKET_EXPORTS = [...DEFAULT_EXPORTS, ...ABI_EXPORTS, "bootBaskets"]
// The legs' minAmountOut is signed at the same prices (basket.fixture.mjs BASE_REFERENCE_USD).
export const BASKET_PRICES = Object.freeze(Object.fromEntries(Object.entries(BASE_REFERENCE_USD).filter(([token]) => token !== BASE.USDC)))

/**
 * A world with the basket tables present (or `tables`), the boot probe run (unless `boot: false`), the given baskets
 * and their legs stored, and Base's basket tokens priced by Chainlink (registry + feed), DefiLlama and CoinGecko.
 */
export async function basketWorld({ rows = [], baskets = [], exports = BASKET_EXPORTS, tables = "present", boot = true, loaded = null, from = null } = {}) {
  loaded ??= (await loadedAt(exports)).loaded
  const world = createWorld({ loaded, rows, baskets: tables, from, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  if (!from) {
    for (const [token, usd] of Object.entries(BASKET_PRICES)) {
      world.chain.registry.set(token, BASE_FEEDS[token])
      world.chain.feedPrices.set(BASE_FEEDS[token], usd)
      world.api.prices.set(token, usd)
    }
    for (const { basket, legs } of baskets) {
      world.db.tables.baskets.push(structuredClone(basket))
      world.db.tables.orders.push(...legs.map((l) => structuredClone(l)))
    }
  }
  if (boot) await world.run((mod) => mod.bootBaskets())
  return world
}

/** The fixture's clock in unix seconds before any world exists (a basket's t0 is set from it). */
export async function loadedAt(exports = BASKET_EXPORTS, extraVars = {}) {
  // The swap API is the fixture's (a DCA fill builds its route there), as in the DCA tests of the cycle fixture.
  const vars = Object.assign({ TERASWAP_API_URL: FAKE_API_URL }, extraVars)
  const loaded = await loadExecutor({ exports, env: vars })
  return { loaded, nowSec: Math.floor(loaded.clock.now / 1000) }
}

/**
 * [goal 162] One shipped cycle with setTimeout faked (the test enables node:test's mock.timers on setTimeout and resets
 * them): the keeper's own limits, its price sources' pacing and the fixture's delays pass `stepMs` at a time, the
 * microtasks of each step flushed first. Date stays the fixture's clock. Returns what the cycle returned and how many
 * faked milliseconds it took.
 */
export async function cycleOnFakeTimers(world, { stepMs = 100, advanceMs = 30_000, limitMs = 600_000 } = {}) {
  let done = false
  let elapsedMs = 0
  const pending = world.cycle({ advanceMs }).finally(() => {
    done = true
  })
  for (;;) {
    for (let i = 0; i < 30 && !done; i++) await new Promise((resolve) => setImmediate(resolve))
    if (done) break
    if (elapsedMs >= limitMs) throw new Error(`the cycle did not end in ${limitMs} ms`)
    mock.timers.tick(stepMs)
    elapsedMs += stepMs
  }
  return { out: await pending, elapsedMs }
}

/** Every database request and chain call of the world, in the order they happened, as short strings. */
export function recordOrder(world) {
  const events = []
  const handle = world.db.handle
  world.db.handle = (url, init = {}) => {
    const table = url.pathname.replace(/^\/rest\/v1\//, "")
    events.push(`db ${(init.method || "GET").toUpperCase()} ${table}${table === "orders" && url.searchParams.has("id") ? " by-id" : ""}`)
    return handle(url, init)
  }
  const pc = world.chain.publicClient
  for (const m of ["call", "readContract"]) {
    const real = pc[m]
    pc[m] = (args) => {
      events.push(`chain ${m} ${args.functionName ?? "call"}`)
      return real(args)
    }
  }
  return events
}
