// ready-queue.js — ADR-028 §4.5 / goal 150 details B.5: the rows that answered "executable", in order.
//
// The scan asks canExecute without locking; a row that answers true is READY and goes to the execution
// path, which locks it, asks canExecute again and runs every gate. The path takes at most MAX_BATCH
// executions per cycle, so ready rows can outnumber what one cycle executes. This list keeps them:
//   - a ready row that did not fit stays where it is, ahead of rows that became ready later;
//   - a row the path tried and did not execute (a defer, a skip, a miss) goes to the BACK, so rows that are
//     ready but never execute cannot hold the front of the line (the 15-oldest-rows problem, one level up);
//   - a row leaves when it is executed, when a canExecute answer says it is no longer executable, or when TWO
//     COMPLETE reads in a row no longer hold it (goal 150b R4.1, the B.8 rule; audit A114 S-4: it used to leave after
//     ONE, and a row the path had left `executing` for a moment lost its place and needed a new turn). The caller
//     counts a row in `executing` as present;
//   - a read error removes nothing: without a complete read, a row that was not read is still in the list
//     (it is simply not handed out in that cycle, because its fresh row is not there).
//
// In memory; a restart starts it empty and the next scans fill it again. Pure of I/O.

export function createReadyQueue() {
  /** Insertion-ordered: order id → true. */
  const queue = new Map()
  /** [goal 150b R4.1] Listed ids that the LAST complete read did not hold. */
  const absentOnce = new Set()

  return {
    /**
     * Take this cycle's scan answers into the list.
     * @param {{ ready?: Iterable<string>, notReady?: Iterable<string>, present?: Set<string>|null }} p
     *   ready     ids that answered true, in the order they should queue (appended if not already listed)
     *   notReady  ids that answered false, or whose own call failed
     *   present   the ids of a COMPLETE read (`active` and `executing` rows); null/undefined when it was not complete
     */
    update({ ready = [], notReady = [], present = null } = {}) {
      for (const id of notReady) {
        queue.delete(id)
        absentOnce.delete(id)
      }
      if (present) {
        for (const id of [...queue.keys()]) {
          if (present.has(id)) absentOnce.delete(id)
          else if (absentOnce.has(id)) {
            queue.delete(id) // absent from two complete reads in a row
            absentOnce.delete(id)
          } else absentOnce.add(id) // the first absence: kept
        }
      }
      for (const id of ready) {
        absentOnce.delete(id)
        if (!queue.has(id)) queue.set(id, true)
      }
    },

    /**
     * The rows the execution path gets this cycle: the first `limit` listed rows whose fresh row is in
     * `rowsById` and that `skip` does not hold back (a row in backoff, a row being reconciled). A row that is
     * skipped keeps its place.
     * @returns {object[]}
     */
    batch({ rowsById, limit, skip = () => false }) {
      const out = []
      for (const id of queue.keys()) {
        if (out.length >= limit) break
        const row = rowsById.get(id)
        if (!row || skip(row)) continue
        out.push(row)
      }
      return out
    },

    /**
     * After the path ran.
     * @param {{ attempted: string[], filled?: Set<string>, notReady?: Set<string>, stoppedAt?: string|null }} p
     *   attempted  ids the path took, in order
     *   filled     ids it executed: they leave
     *   notReady   ids whose second canExecute said no: they leave
     *   stoppedAt  the id at which the path stopped the whole cycle (gas above the ceiling): that row and
     *              every row after it keep their place
     */
    settle({ attempted, filled = new Set(), notReady = new Set(), stoppedAt = null }) {
      for (const id of attempted) {
        if (id === stoppedAt) break
        if (!queue.has(id)) continue
        queue.delete(id)
        if (!filled.has(id) && !notReady.has(id)) queue.set(id, true) // tried, not executed: to the back
        else absentOnce.delete(id)
      }
    },

    remove(id) {
      queue.delete(id)
      absentOnce.delete(id)
    },
    has(id) {
      return queue.has(id)
    },
    ids() {
      return [...queue.keys()]
    },
    get size() {
      return queue.size
    },
  }
}
