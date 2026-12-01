// untrusted-scan.js — ADR-028 §4.3 / goal 150 details B.4: an UNTRUSTED row is asked ALONE, with a gas
// limit, in turns.
//
// An untrusted row names contracts its signer chose (tokenIn, priceFeed), and canExecute calls them. Such a
// contract can answer normally forever, revert, or burn all the gas it is given. So:
//   - one eth_call per row, never a batch, with an explicit gas limit of 300,000 (askUntrusted);
//   - 25 rows per cycle, in rotation (createUntrustedRotation). The rotation is a LINE: the 25 rows at its
//     head are asked, a row that was asked goes to the back, and a row seen for the first time JOINS AT THE
//     BACK. [goal 150b R4.2] A row that answered "executable" keeps its place while it waits on the ready list
//     (the caller leaves ready rows out of the turns) and goes to the back once the path filled it or found it
//     no longer executable. After a restart the line is the rows in (created_at, id) order starting at a random row.
//     Why a line and not a cursor over created_at: a new row is always the newest, so with a cursor it would
//     always land AHEAD of the position. Anyone can create orders for free and cancel their own, so an
//     attacker who keeps cancelling rows the cursor has passed and creating new ones (25 per cycle is five
//     IPs at the route's rate limit) would keep the cursor from ever coming round: an honest row behind it
//     would never be asked. In a line nothing can get in front of a row that is already waiting, so a row
//     waits at most ceil(rows ahead of it / 25) cycles: 16 for a full pool of 400, whatever is created
//     meanwhile;
//   - a call that runs out of gas or reverts counts ONE STRIKE, and only when the RPC was healthy in the
//     same cycle (a trusted call answered, or an untrusted call of ANOTHER token answered). Three strikes in
//     a row: the caller marks the row failed with reason `unexecutable_token`. Any answer resets the strikes.
//     Strikes live in memory and are lost on restart (the safe direction);
//   - a READ error (transport, timeout, provider page, anything that is not proof the contract ran) is never
//     a strike and never moves the row: it keeps its place at the head of the line and is asked first in the
//     next cycle. A row keeps its place this way for at most READ_ERROR_TURNS cycles in a row, then goes to
//     the back like any asked row, so a row whose call always errors cannot hold the head of the line. In a
//     cycle where the node answered nothing at all (no call got a response and the keeper's own balance read
//     failed) nothing moves: not a place in the line, not a strike.
//
// Pure of I/O: the eth_call is injected.

import { ASK_ANSWERED, ASK_EXECUTION, ASK_READ, classifyAskError } from "./order-scan.js"

export { ASK_ANSWERED, ASK_EXECUTION, ASK_READ, classifyAskError }

/** Untrusted rows asked per cycle (details B.4). */
export const UNTRUSTED_BUDGET = 25
/** Gas limit of the single eth_call that asks an untrusted row (details B.4). */
export const UNTRUSTED_GAS_LIMIT = 300_000n
/** Consecutive strikes that make a row `failed` / `unexecutable_token` (details B.4). */
export const STRIKES_TO_FAIL = 3
/** Cycles in a row a row keeps its place after a read error, before it goes to the back of the line. */
export const READ_ERROR_TURNS = 3
/** Ceiling of active untrusted orders per chain, enforced at creation by POST /api/orders (owner: 400). */
export const UNTRUSTED_POOL_MAX = 400
/**
 * The untrusted pool size above which ops is alerted. Goal 150b R1.4 (audit A114): above 200, half the ceiling
 * (it was 320, 80%, in details B.9), so ops hears of a filling pool while there is room left.
 */
export const UNTRUSTED_POOL_ALERT_ABOVE = 200
/** Untrusted single calls in flight at once. Each is still its own eth_call. */
export const UNTRUSTED_CONCURRENCY = 5

/**
 * Ask each picked row alone: ONE eth_call per row, to that row's executor, with the gas limit.
 * `decode(item, data)` returns the row's canExecute answer (true / false) or throws.
 * @param {{
 *   items: { id: string, to: string, data: string }[],
 *   call: (req: { to: string, data: string, gas: bigint }) => Promise<{ data?: string }>,
 *   decode: (item: object, data: string) => boolean,
 *   onCall?: () => void,
 *   concurrency?: number,
 * }} p
 * @returns {Promise<Map<string, { kind: "answered", canExec: boolean } | { kind: "execution" } | { kind: "read" }>>}
 */
export async function askUntrusted({ items, call, decode, onCall = () => {}, concurrency = UNTRUSTED_CONCURRENCY }) {
  const outcomes = new Map()
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      const item = items[i]
      try {
        onCall()
        const res = await call({ to: item.to, data: item.data, gas: UNTRUSTED_GAS_LIMIT })
        outcomes.set(item.id, { kind: ASK_ANSWERED, canExec: decode(item, res?.data) === true })
      } catch (err) {
        outcomes.set(item.id, { kind: classifyAskError(err) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker))
  return outcomes
}

/**
 * The line of untrusted rows, the rows that kept their place after a read error, and each row's strikes
 * (all in memory).
 * @param {{ random?: () => number, budget?: number }} [opts]
 */
export function createUntrustedRotation({ random = Math.random, budget = UNTRUSTED_BUDGET } = {}) {
  /** id → its place in the line: a smaller number is asked sooner. */
  const place = new Map()
  let nextPlace = 0
  let started = false
  /** id → consecutive cycles this row kept its place after a read error. */
  const keptTurns = new Map()
  /** id → consecutive strikes. */
  const strikes = new Map()
  const toBack = (id) => place.set(id, nextPlace++)

  return {
    /**
     * The rows to ask this cycle: the `budget` rows at the head of the line. Rows seen for the first time
     * join the line at the back first, in the order given.
     * `rows` = every untrusted row that can be asked, in read order (created_at, id).
     * @returns {{ row: object, kept: boolean }[]}  `kept`: the row is here again because of a read error
     */
    select(rows) {
      if (rows.length === 0) return []
      let fresh = rows.filter((row) => !place.has(row.id))
      if (!started) {
        // A restart: the line is the rows in read order, starting at a random one.
        started = true
        const start = Math.min(fresh.length - 1, Math.max(0, Math.floor(random() * fresh.length)))
        fresh = [...fresh.slice(start), ...fresh.slice(0, start)]
      }
      for (const row of fresh) toBack(row.id)
      return rows
        .map((row) => ({ row, at: place.get(row.id) }))
        .sort((a, b) => a.at - b.at)
        .slice(0, budget)
        .map(({ row }) => ({ row, kept: keptTurns.has(row.id) }))
    },

    /**
     * Record what this cycle's asks gave.
     * @param {{
     *   picks: { row: object, kept: boolean }[],
     *   outcomes: Map<string, { kind: string }>,
     *   tokenOf: (row: object) => string|null,
     *   trustedAnswered: boolean,   // at least one trusted call answered this cycle
     *   rpcDown: boolean,           // the keeper's own cycle-start read of the chain failed
     * }} p
     * @returns {{ toFail: object[], struck: number, readErrors: number, moved: boolean }}
     */
    apply({ picks, outcomes, tokenOf, trustedAnswered, rpcDown }) {
      const kindOf = (pick) => outcomes.get(pick.row.id)?.kind ?? ASK_READ
      const readErrors = picks.filter((p) => kindOf(p) === ASK_READ).length
      if (picks.length === 0) return { toFail: [], struck: 0, readErrors: 0, moved: false }
      const nodeResponded = picks.some((p) => kindOf(p) !== ASK_READ)
      // The node answered nothing at all this cycle: an outage. Nothing moves.
      if (!nodeResponded && !trustedAnswered && rpcDown) return { toFail: [], struck: 0, readErrors, moved: false }

      const answeredTokens = new Set()
      for (const p of picks) if (kindOf(p) === ASK_ANSWERED) answeredTokens.add(tokenOf(p.row))

      const toFail = []
      let struck = 0
      for (const p of picks) {
        const id = p.row.id
        const kind = kindOf(p)
        if (kind === ASK_READ) {
          const n = (keptTurns.get(id) ?? 0) + 1
          if (n >= READ_ERROR_TURNS) {
            keptTurns.delete(id)
            toBack(id)
          } else {
            keptTurns.set(id, n) // its place in the line is unchanged: asked first next cycle
          }
          continue
        }
        keptTurns.delete(id)
        if (kind === ASK_ANSWERED) {
          strikes.delete(id)
          // [goal 150b R4.2 / A114 S-4] An order that answered "executable" KEEPS its place: it waits on the ready list
          // (the caller leaves it out of the next turns) and needs no new turn if the path cannot execute it yet. It
          // goes to the back once the path filled it or found it no longer executable (sendToBack).
          if (outcomes.get(id)?.canExec !== true) toBack(id)
          continue
        }
        toBack(id) // asked and the contract ran (out of gas, reverted): to the back of the line
        // Out of gas or reverted under the limit. A strike only with proof, from this same cycle, that
        // the RPC works: a trusted call answered, or an untrusted call of ANOTHER token answered.
        const token = tokenOf(p.row)
        const healthy = trustedAnswered || [...answeredTokens].some((t) => t !== token)
        if (!healthy) continue
        const n = (strikes.get(id) ?? 0) + 1
        strikes.set(id, n)
        struck++
        if (n >= STRIKES_TO_FAIL) toFail.push(p.row)
      }
      return { toFail, struck, readErrors, moved: true }
    },

    /** [goal 150b R4.2] An order the path executed, or found no longer executable: to the back of the line. */
    sendToBack(id) {
      if (place.has(id)) toBack(id)
    },
    /** Drop everything held about a row (it was marked failed, or it left the active set). */
    forget(id) {
      place.delete(id)
      keptTurns.delete(id)
      strikes.delete(id)
    },
    /** Ids this rotation holds state for (for pruning): every row in the line. */
    ids() {
      return new Set([...place.keys(), ...keptTurns.keys(), ...strikes.keys()])
    },
    strikesOf(id) {
      return strikes.get(id) ?? 0
    },
    /** For tests and /health: `line` is the ids in the order they will be asked. */
    snapshot() {
      const line = [...place.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id)
      return { line, started, keptTurns: new Map(keptTurns), strikes: new Map(strikes) }
    },
  }
}
