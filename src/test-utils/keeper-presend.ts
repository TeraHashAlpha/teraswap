/**
 * [goal 188b S-1] What the KEEPER checks on a stored Split DCA leg before it sends a fill, the checks that run without a
 * chain, from the keeper's own code, in the order executor.js (the executing path, :4722-4956) runs them:
 *   1. basketRefusal's legRefusal (basket-legs.js), with the keeper's createLegIndex and createBasketTables (booted
 *      'present'), on an answer built the way basket-wiring.js builds it from the coordinator's picks (`{ ...pick,
 *      basketId, cycle, timeline: basketTimeline(basket), done: row.dca_executed }`); the basket is walked tick by tick
 *      by the keeper's coordinator (coordinateBasket) until each of its three legs has been picked once;
 *   2. resolveExecutorRouting, through keeper-order-struct.ts's slice of executor.js: a v3 order, the V3 executor;
 *   3. the struct literal of executor.js, through the same slice (it throws on an address or number it cannot read);
 *   4. the decimals the keeper routes with (`dbOrder.token_in_decimals ?? order_data.tokenInDecimals ?? 18`): the token's;
 *   5. computeNetChunkAmount (swap-route.js): the net amount of this fill, > 0;
 *   6. resolvePinnedRouterData (pinned-route.js): a DCA is not pinned (the keeper builds its route);
 *   7. sourceForRouter (swap-route.js; fetchSwapRoute, executor.js "no /api/swap source maps to order.router", skips the
 *      order on every cycle when it is null) and buildSwapRoutePayload: the /api/swap body of the fill;
 *   8. the routerData comparison (executor.js "[C-01] Verify routerData hash for keeper-built routes"), SLICED from the
 *      shipped file and run on a freshly built route: the keeper refuses the fill when the signed routerDataHash is not
 *      the zero hash and does not match the route it built.
 * NOT run (each needs a chain or the database): canExecute and the contract's own checks (OrderExecutorV3), basketRefusal's
 * two re-reads (readPickRowAgain, readPickBasketAgain), lockOrder, fetchSwapRoute's HTTP call, the deviation gate.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { keccak256, toHex, zeroHash } from 'viem'
import { basketTimeline, coordinateBasket } from '@/lib/basket/params'
import { keeperOrderStruct, keeperRoute } from './keeper-order-struct'
import { createLegIndex, isV3Dca, legRefusal } from '../../contracts/order-engine/executor/basket-legs.js'
import { createBasketTables } from '../../contracts/order-engine/executor/basket-wiring.js'
import { resolvePinnedRouterData } from '../../contracts/order-engine/executor/pinned-route.js'
import { buildSwapRoutePayload, computeNetChunkAmount, sourceForRouter } from '../../contracts/order-engine/executor/swap-route.js'

type Row = Record<string, unknown>

const EXECUTOR_JS = resolve(__dirname, '../../contracts/order-engine/executor/executor.js')
const SRC = readFileSync(EXECUTOR_JS, 'utf8')
const FROM = 'if (orderStruct.routerDataHash !== zeroHash) {'
const TO = '\n      }\n\n      // ── DCA execution-QUALITY defer gate'
/** executor.js's routerData comparison on a keeper-built route, as shipped (each anchor exactly once). */
export const ROUTER_DATA_CHECK = (() => {
  const a = SRC.indexOf(FROM)
  if (a < 0 || SRC.indexOf(FROM, a + 1) >= 0) throw new Error(`executor.js must hold exactly one: ${FROM}`)
  const b = SRC.indexOf(TO, a)
  if (b < 0) throw new Error('executor.js: the end of the routerData comparison is not where it was')
  return SRC.slice(a, b)
})()
const AsyncFunction = Object.getPrototypeOf(async function () { /* only its constructor is used */ }).constructor as new (
  ...args: string[]
) => (...a: unknown[]) => Promise<unknown>
/** The block runs inside a loop of one turn (its `continue` leaves it): `false` = the fill goes on, else `{ skipped }`. */
const routerDataFn = new AsyncFunction(
  'orderStruct', 'zeroHash', 'keccak256', 'swapData', 'log', 'dbOrder', 'handleExecutionFailure', 'obsCtx', 'OWN_REFUSAL',
  `let skipped = 0\nfor (const _once of [0]) {\n${ROUTER_DATA_CHECK}\nreturn false\n}\nreturn { skipped }`,
)
/** A route the keeper built for this fill (any calldata: the signed zero hash never compares it). */
export const FRESH_ROUTE = { data: keccak256(toHex('a route the keeper built for this fill')), toAmount: '1' }

/** The comparison as shipped: null when the fill goes on, else the cause handed to handleExecutionFailure. */
export async function keeperRouterDataCheck(orderStruct: Row, dbOrder: Row, swapData: { data: string } = FRESH_ROUTE): Promise<unknown> {
  let cause: unknown = null
  const out = await routerDataFn(
    orderStruct, zeroHash, keccak256, swapData, () => {}, dbOrder,
    async (_order: unknown, failure: unknown) => void (cause = failure), {}, { routerDataMismatch: 'routerDataMismatch' },
  )
  return out === false ? null : (cause ?? out)
}

/** The fields of executor.js's orderStruct read here (the struct literal sets them: bigint amounts, checksummed addresses). */
interface KeeperStruct { amountIn: bigint; dcaTotal: bigint; routerDataHash: string; router: string; tokenIn: string; tokenOut: string }

/** Steps 2 to 8 on one stored leg row, as it is when picked (`dca_executed` = the fills so far): null, or why the keeper refuses. */
export async function keeperPreSend(row: Row, chainId: number, decimals: { tokenIn: number; tokenOut: number }): Promise<string | null> {
  if (!isV3Dca(row)) return 'isV3Dca: not a signed V3 DCA order'
  const od = row.order_data as Row
  const routing = keeperRoute(od, chainId)
  if (!routing.ok || !routing.isV3) return `resolveExecutorRouting: ${routing.reason}`
  let struct: KeeperStruct
  try {
    struct = keeperOrderStruct(od, true) as unknown as KeeperStruct
  } catch (err) {
    return `order struct: ${(err as Error).message}`
  }
  const srcDecimals = Number(row.token_in_decimals ?? od.tokenInDecimals ?? 18)
  const dstDecimals = Number(row.token_out_decimals ?? od.tokenOutDecimals ?? 18)
  if (srcDecimals !== decimals.tokenIn || dstDecimals !== decimals.tokenOut) return `decimals: routed with ${srcDecimals}/${dstDecimals}`
  const net = computeNetChunkAmount({ amountIn: struct.amountIn, dcaTotal: Number(struct.dcaTotal), execCount: Number(row.dca_executed || 0), isDca: row.order_type === 'dca' })
  if (!(BigInt(net) > 0n)) return `computeNetChunkAmount: ${net}`
  const pinned = resolvePinnedRouterData({ orderType: String(row.order_type), orderData: od, signedRouterDataHash: struct.routerDataHash })
  if (pinned.pinned) return `resolvePinnedRouterData: ${pinned.reason}`
  const source = sourceForRouter(struct.router)
  if (!source) return `sourceForRouter: no /api/swap source for ${struct.router}`
  buildSwapRoutePayload({ source, tokenIn: struct.tokenIn, tokenOut: struct.tokenOut, amount: net, from: String(routing.execAddress), srcDecimals, dstDecimals, chainId })
  const refused = await keeperRouterDataCheck(struct as unknown as Row, row)
  return refused === null ? null : `routerData comparison: ${JSON.stringify(refused)}`
}

/** The keeper's leg index and basket tables (booted 'present') for one chain. */
function keeperLegState(chainId: number) {
  const tables = createBasketTables({ log: () => {}, chainId })
  tables.boot({ state: 'present', reason: 'the property' })
  // the stored server hash (every row here has basket_id, which alone makes it a leg: the hash is never compared)
  const index = createLegIndex({ orderHashOf: (row: object) => String((row as Row).order_hash).toLowerCase(), active: () => tables.active() })
  return { tables, index }
}

/**
 * legRefusal on one stored leg row with an answer of cycle 1 that holds `pick` (null: no pick for the row), built as
 * basket-wiring.js builds it; `done` is the leg's dca_executed when the pick was made.
 */
export function keeperLegRefusal(row: Row, basket: Row, pick: { tick: number; slot: 1 | 2; leg: number; done: number } | null, nowSec: number, chainId: number): string | null {
  const { tables, index } = keeperLegState(chainId)
  const timeline = basketTimeline(basket as never)
  const legHashes = new Set([0, 1, 2].map((i) => String(basket[`leg${i}_order_hash`]).toLowerCase()))
  const picks = new Map(pick === null ? [] : [[row.id, { orderId: row.id, leg: pick.leg, tick: pick.tick, slot: pick.slot, kind: 'select', basketId: basket.id, cycle: 1, timeline, done: pick.done }]])
  return legRefusal(row, { answer: { cycle: 1, picks, legHashes }, index, tables, nowSec })
}

export interface BasketWalk { picks: number; legsPicked: number; polls: number; refusals: string[] }

/**
 * Step 1 and then 2 to 8 on every pick: the keeper's coordinator polls the stored basket at the first tick (and the
 * reference tick before it), at each tick's start and its second slot, until each leg has been picked once; each pick is
 * checked by legRefusal at its slot's time and then by keeperPreSend, and is then filled (`dca_executed` + 1).
 * `legs`: the three stored rows (copied: the stored rows are not changed).
 */
export async function walkBasket(basket: Row, legs: Row[], chainId: number, decimalsOf: (tokenOut: string) => { tokenIn: number; tokenOut: number }): Promise<BasketWalk> {
  const rows = legs.map((r) => JSON.parse(JSON.stringify(r)) as Row)
  const timeline = basketTimeline(basket as never)
  const { tables, index } = keeperLegState(chainId)
  const legHashes = new Set([0, 1, 2].map((i) => String(basket[`leg${i}_order_hash`]).toLowerCase()))
  const ticks: Row[] = []
  const picked = new Set<number>()
  const out: BasketWalk = { picks: 0, legsPicked: 0, polls: 0, refusals: [] }
  let cycle = 0
  const poll = async (now: number) => {
    cycle++
    out.polls++
    const result = (await coordinateBasket(
      { basket, orders: rows, inFlight: [] },
      {
        chainId,
        now: () => now,
        resolvePrice: async (_token: string, hint: { stable: boolean }) => ({ price: 1, source: 'property', ...(hint.stable ? { bandAdd: 0 } : {}) }),
        db: {
          readTicks: async () => ticks.map((t) => ({ ...t })),
          insertTick: async (row: object) => {
            const stored: Row = { id: `tick-${ticks.length + 1}`, created_at: new Date(now * 1000).toISOString(), ...row }
            ticks.push(stored)
            return { ...stored }
          },
          setBasketStatus: async () => true,
        },
      },
    )) as { picks: { orderId: string; leg: number; tick: number; slot: 1 | 2 }[]; failClosed: boolean; reason: string | null; detail: string | null }
    if (result.failClosed) out.refusals.push(`coordinator at ${now}: ${result.reason} ${result.detail}`)
    // basket-wiring.js: the answer of this cycle
    const answer = {
      cycle,
      legHashes,
      picks: new Map(result.picks.map((p) => [p.orderId, { ...p, basketId: basket.id, cycle, timeline, done: rows.find((r) => r.id === p.orderId)!.dca_executed }])),
    }
    for (const pick of result.picks) {
      const row = rows.find((r) => r.id === pick.orderId)!
      const at = Math.max(now, timeline.slotTime(pick.tick, pick.slot))
      const refusal = legRefusal(row, { answer, index, tables, nowSec: at })
      if (refusal !== null) out.refusals.push(`legRefusal, leg ${pick.leg} tick ${pick.tick}: ${refusal}`)
      const presend = await keeperPreSend(row, chainId, decimalsOf(String(row.token_out)))
      if (presend !== null) out.refusals.push(`leg ${pick.leg} tick ${pick.tick}: ${presend}`)
      out.picks++
      picked.add(pick.leg)
      row.dca_executed = Number(row.dca_executed) + 1 // the fill
    }
  }
  if (timeline.referenceDeadline !== null) await poll(Number(basket.t0))
  for (let tick = 0; tick <= timeline.lastTick && picked.size < 3; tick++) {
    await poll(timeline.tickTime(tick))
    if (picked.size < 3) await poll(timeline.slotTime(tick, 2))
  }
  out.legsPicked = picked.size
  if (picked.size < 3) out.refusals.push(`only legs ${[...picked].join(',')} were picked by the last tick`)
  return out
}
