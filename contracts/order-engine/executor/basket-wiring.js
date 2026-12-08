// basket-wiring.js — Split DCA ("basket"): the keeper's side of the coordinator (basket-coordinator.js), wired into
// the ADR-028 order scan. Goal 158, docs/feedback/feat-split-dca-keeper-wiring.md (the duty table) and the binding
// details file, sections B to D.
//
// This file holds, in order:
//   1. the state of the basket tables (details C.3)

/** While the tables are missing, the one line is logged at boot and then once an hour (details C.3). */
export const BASKET_TABLES_LINE_EVERY_MS = 3_600_000

/**
 * The basket tables as this process last found them (details C.3).
 *   off      no probe has run (a process that never ran main(), as the cycle fixture's): no basket code at all
 *   missing  a read answered PGRST205 / 42P01: production today. No basket code, no basket_capable, no alert;
 *            every order is ordinary, except a row with basket_id set, which is never executed
 *   present  both tables answered a read
 *   unknown  the boot probe failed (not "missing"): each cycle reads the baskets again, and the answer decides
 * In every state but `present`, a row with basket_id set is never executed (refusesBasketRows).
 * @param {{ log: (line: string) => void, nowMs?: () => number, chainId: number }} p
 */
export function createBasketTables({ log, nowMs = () => Date.now(), chainId }) {
  let state = "off"
  let reason = "the tables were not probed"
  let lineAt = null
  const missingLine = () =>
    `  baskets: tables missing on chain ${chainId} (${reason}; migration 20261116120000 not applied) -- Split DCA is off: ` +
    `no basket read, no basket_capable, every order is ordinary, a row with basket_id is never executed`
  const say = () => {
    lineAt = nowMs()
    log(missingLine())
  }
  return {
    get state() {
      return state
    },
    get reason() {
      return reason
    },
    /** A row with basket_id set may not run unless the tables are there (details C.3). */
    refusesBasketRows() {
      return state !== "present"
    },
    /** Is there basket work to do this cycle (present, or unknown and to be read again)? */
    active() {
      return state === "present" || state === "unknown"
    },
    /** The boot probe's answer (probeBasketTables). Never throws. */
    boot(probe) {
      reason = String(probe?.reason ?? "no answer")
      if (probe?.state === "present") {
        state = "present"
        log(`  baskets: tables present on chain ${chainId} (${reason})`)
      } else if (probe?.state === "missing") {
        state = "missing"
        say()
      } else {
        state = "unknown"
        log(`  baskets: tables NOT confirmed on chain ${chainId} (${reason}) -- no basket decision until a basket read answers; a row with basket_id is never executed`)
      }
    },
    /** A cycle's basket read answered: the tables are there (from unknown) or not (from any state). */
    readAnswered(present, why) {
      if (present) {
        if (state === "unknown") {
          state = "present"
          reason = "a basket read answered"
          log(`  baskets: tables present on chain ${chainId} (a basket read answered)`)
        }
        return
      }
      if (state === "missing") return
      state = "missing"
      reason = String(why ?? "a basket read answered: table missing")
      say()
    },
    /** Once an hour while missing (only after the boot line: a process that never probed says nothing). */
    hourly() {
      if (state === "missing" && lineAt !== null && nowMs() - lineAt >= BASKET_TABLES_LINE_EVERY_MS) say()
    },
  }
}
