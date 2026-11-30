// untrusted-scan.js — ADR-028 §4.3 / goal 150 details B.4: an UNTRUSTED row is asked ALONE, with a gas
// limit, in turns.
//
// An untrusted row names contracts its signer chose (tokenIn, priceFeed), and canExecute calls them. Such a
// contract can answer normally forever, revert, or burn all the gas it is given. So:
//   - one eth_call per row, never a batch, with an explicit gas limit of 300,000 (askUntrusted);
//   - 25 rows per cycle, in rotation: each cycle goes on after the last row asked; after a restart the
//     rotation starts at a random position (createUntrustedRotation);
//   - a call that runs out of gas or reverts counts ONE STRIKE, and only when the RPC was healthy in the
//     same cycle (a trusted call answered, or an untrusted call of ANOTHER token answered). Three strikes in
//     a row: the caller marks the row failed with reason `unexecutable_token`. Any answer resets the strikes.
//     Strikes live in memory and are lost on restart (the safe direction);
//   - a READ error (transport, timeout, provider page, anything that is not proof the contract ran) is never
//     a strike and never costs the row its turn: the row is asked first in the next cycle. A row keeps its
//     turn this way for at most READ_ERROR_TURNS cycles in a row, then waits for its normal turn again, so a
//     row whose call always errors cannot freeze the rotation. In a cycle where the node answered nothing at
//     all (no call got a response and the keeper's own balance read failed) nothing moves: not the position,
//     not a kept turn, not a strike.
//
// Pure of I/O: the eth_call is injected.

import { ASK_ANSWERED, ASK_EXECUTION, ASK_READ, classifyAskError, compareRowKeys } from "./order-scan.js"

export { ASK_ANSWERED, ASK_EXECUTION, ASK_READ, classifyAskError }

/** Untrusted rows asked per cycle (details B.4). */
export const UNTRUSTED_BUDGET = 25
/** Gas limit of the single eth_call that asks an untrusted row (details B.4). */
export const UNTRUSTED_GAS_LIMIT = 300_000n
/** Consecutive strikes that make a row `failed` / `unexecutable_token` (details B.4). */
export const STRIKES_TO_FAIL = 3
/** Cycles in a row a row keeps its turn after a read error, before it waits for its normal turn. */
export const READ_ERROR_TURNS = 3
/** Ceiling of active untrusted orders per chain, enforced at creation by POST /api/orders (owner: 400). */
export const UNTRUSTED_POOL_MAX = 400
/** The untrusted pool size above which ops is alerted (details B.9: above 320, 80% of the ceiling). */
export const UNTRUSTED_POOL_ALERT_ABOVE = 320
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
 * The rotation over the untrusted rows, their kept turns and their strikes (all in memory).
 * @param {{ random?: () => number, budget?: number }} [opts]
 */
export function createUntrustedRotation({ random = Math.random, budget = UNTRUSTED_BUDGET } = {}) {
  /** The last row the rotation passed: `{ created_at, id }`. null = before the first row. */
  let cursor = null
  let started = false
  /** id → consecutive cycles this row kept its turn after a read error. */
  const keptTurns = new Map()
  /** id → consecutive strikes. */
  const strikes = new Map()

  return {
    /**
     * The rows to ask this cycle: the rows that kept their turn, then the rotation, `budget` at most.
     * `rows` = every untrusted row that can be asked, in read order (created_at, id).
     * @returns {{ row: object, kept: boolean }[]}
     */
    select(rows) {
      if (rows.length === 0) return []
      if (!started) {
        started = true
        const start = Math.min(rows.length - 1, Math.max(0, Math.floor(random() * rows.length)))
        cursor = start === 0 ? null : { created_at: rows[start - 1].created_at, id: rows[start - 1].id }
      }
      const picks = []
      const taken = new Set()
      for (const row of rows) {
        if (picks.length >= budget) break
        if (keptTurns.has(row.id)) {
          picks.push({ row, kept: true })
          taken.add(row.id)
        }
      }
      let from = 0
      if (cursor) {
        from = rows.findIndex((row) => compareRowKeys(row, cursor) > 0)
        if (from < 0) from = 0
      }
      for (let step = 0; step < rows.length && picks.length < budget; step++) {
        const row = rows[(from + step) % rows.length]
        if (taken.has(row.id)) continue
        picks.push({ row, kept: false })
        taken.add(row.id)
      }
      return picks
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

      const rotated = picks.filter((p) => !p.kept)
      if (rotated.length > 0) {
        const last = rotated[rotated.length - 1].row
        cursor = { created_at: last.created_at, id: last.id }
      }
      const answeredTokens = new Set()
      for (const p of picks) if (kindOf(p) === ASK_ANSWERED) answeredTokens.add(tokenOf(p.row))

      const toFail = []
      let struck = 0
      for (const p of picks) {
        const id = p.row.id
        const kind = kindOf(p)
        if (kind === ASK_READ) {
          const n = (keptTurns.get(id) ?? 0) + 1
          if (n >= READ_ERROR_TURNS) keptTurns.delete(id)
          else keptTurns.set(id, n)
          continue
        }
        keptTurns.delete(id)
        if (kind === ASK_ANSWERED) {
          strikes.delete(id)
          continue
        }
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

    /** Drop everything held about a row (it was marked failed, or it left the active set). */
    forget(id) {
      keptTurns.delete(id)
      strikes.delete(id)
    },
    /** Ids this rotation holds state for (for pruning). */
    ids() {
      return new Set([...keptTurns.keys(), ...strikes.keys()])
    },
    strikesOf(id) {
      return strikes.get(id) ?? 0
    },
    /** For tests and /health. */
    snapshot() {
      return { cursor: cursor ? { ...cursor } : null, started, keptTurns: new Map(keptTurns), strikes: new Map(strikes) }
    },
  }
}
