// basket-selfcheck.js — Split DCA, goal 158 details D.1: the coordinator's self-check at boot. A fixture basket,
// entirely in memory (no database, no chain, no clock of the process), is decided by the SHIPPED coordinator and the
// answer is compared with the known one. basket_capable is published true only when this passes (and a V3 executor
// is configured, and both basket tables answered).
//
// What it proves at boot: the coordinator and the selection module this process loaded decide a known basket as
// they did when this file was written (the known answer below), store exactly one journal row for the tick, return
// the same picks when the same tick is polled again over the stored row (no second decision), and decide nothing
// while a picked leg is in flight. Never throws.

import { coordinateBasket } from "./basket-coordinator.js"

const T0 = 1_800_000_000 // 2027-01-15T08:00:00Z: a fixed time, never the process clock
const CADENCE = 86_400
const hex = (digit, n) => `0x${digit.repeat(n)}`

/** The fixture basket (the migration's columns the coordinator reads) and its three leg rows. */
function fixture(chainId) {
  const wallet = hex("1", 40)
  const tokenIn = hex("a", 40)
  const tokens = [hex("b", 40), hex("c", 40), hex("d", 40)]
  const hashes = [hex("1", 64), hex("2", 64), hex("3", 64)]
  const basket = {
    id: "self-check-basket",
    wallet,
    chain_id: chainId,
    token_in: tokenIn,
    cadence_s: CADENCE,
    cycles: 3,
    t0: T0,
    first_buy: "now",
    mode: "soft",
    threshold_bps: 2500,
    stable_leg: null,
    band_bps: null,
    status: "active",
  }
  const legs = [0, 1, 2].map((i) => {
    basket[`leg${i}_token_out`] = tokens[i]
    basket[`leg${i}_n`] = 3
    basket[`leg${i}_order_hash`] = hashes[i]
    return {
      id: `self-check-leg-${i}`,
      basket_id: basket.id,
      order_type: "dca",
      chain_id: chainId,
      wallet,
      token_in: tokenIn,
      token_out: tokens[i],
      dca_total: 3,
      dca_executed: 0,
      status: "active",
      order_hash: hashes[i],
      order_data: { owner: wallet, tokenIn, tokenOut: tokens[i], dcaTotal: "3", expiry: String(T0 + 10 * CADENCE) },
    }
  })
  return { basket, legs, prices: { [tokens[0]]: 100, [tokens[1]]: 200, [tokens[2]]: 300 } }
}

/**
 * The known answer: tick 0 of this basket, polled in its first slot. Recorded from the coordinator and selection
 * module of goal 158's base (origin/main e3a45a74); a change to either that changes this answer turns the self-check
 * off until this constant is reviewed.
 */
export const SELF_CHECK_KNOWN_PICKS = Object.freeze([
  Object.freeze({ leg: 0, slot: 1, kind: "select" }),
  Object.freeze({ leg: 1, slot: 1, kind: "catchup" }),
  Object.freeze({ leg: 2, slot: 1, kind: "catchup" }),
])

/**
 * @param {{ chainId: number, coordinate?: typeof coordinateBasket }} p  `coordinate`: the coordinator (tests give a broken one)
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
export async function basketSelfCheck({ chainId, coordinate = coordinateBasket }) {
  try {
    const { basket, legs, prices } = fixture(chainId)
    const stored = []
    let now = T0 + 10
    const deps = {
      chainId,
      now: () => now,
      resolvePrice: async (token) => ({ price: prices[token] ?? null, source: "self-check" }),
      db: {
        readTicks: async () => stored.map((r) => structuredClone(r)),
        insertTick: async (row) => {
          if (stored.some((r) => r.tick === row.tick)) throw new Error("duplicate")
          const kept = structuredClone(row)
          stored.push(kept)
          return structuredClone(kept)
        },
        setBasketStatus: async () => true,
      },
    }
    const shape = (picks) => picks.map((p) => ({ leg: p.leg, slot: p.slot, kind: p.kind }))

    const first = await coordinate({ basket, orders: legs, inFlight: [] }, deps)
    if (first.failClosed) return { ok: false, reason: `the fixture basket was refused (${first.reason})` }
    if (stored.length !== 1 || stored[0].tick !== 0) return { ok: false, reason: `expected one journal row for tick 0, got ${stored.length}` }
    if (JSON.stringify(shape(first.picks)) !== JSON.stringify(SELF_CHECK_KNOWN_PICKS)) return { ok: false, reason: "the fixture basket's picks differ from the known answer" }
    if (first.picks.some((p) => p.orderId !== legs[p.leg].id || p.tick !== 0)) return { ok: false, reason: "a pick names the wrong leg row or tick" }

    now += 60
    const again = await coordinate({ basket, orders: legs, inFlight: [] }, deps)
    if (stored.length !== 1 || again.wrote.length !== 0) return { ok: false, reason: "the same tick was decided twice" }
    if (JSON.stringify(shape(again.picks)) !== JSON.stringify(SELF_CHECK_KNOWN_PICKS)) return { ok: false, reason: "the stored tick gives other picks" }

    now += 60
    const inFlight = first.picks.map((p) => ({ orderId: p.orderId }))
    const held = await coordinate({ basket, orders: legs, inFlight }, deps)
    if (held.picks.length !== 0 || held.wrote.length !== 0) return { ok: false, reason: "a pick was offered while its leg is in flight" }

    return { ok: true, reason: "a fixture basket decided in memory as known: one row, the same picks again, none while in flight" }
  } catch (err) {
    return { ok: false, reason: `the self-check failed (${err && typeof err.name === "string" ? err.name : "error"})` }
  }
}
