// leg-unfunded.js — [goal 167 B] a Split DCA leg whose owner is short of balance or allowance when its transaction is
// built (164-details.md, owner decisions 2026-12-12: "B by selector" and "the infra-miss trail").
//
// The keeper's checks before a send are the scan's canExecute, the path's own canExecute and the send's gas estimate; a
// wallet that stays short never passes the first two. Only a shortfall that appears after the path's canExecute is seen,
// at the estimate, before any transaction: the V3 executor reverts with InsufficientBalance() or InsufficientAllowance()
// (TeraSwapOrderExecutorV3.sol:289-290, :511-515), and the error carries only the selector. On origin/main that miss is
// counted 1 of 8 on the ladder (no text), and a text that names the shortfall fails the order at once.
// For a LEG only, such a miss is the owner's wallet, not the order: not failed, not counted, the chunk stays due.
// [A122 S-1] Only the executor's own error is read: its two selectors, and the text rules on the outer error. The router's
// revert text inside SwapFailed (`swapReason`, even "transfer amount exceeds balance") is decided as on origin/main.
// [goal 168 R2-1, A122b] Revert data whose selector is SwapFailed(bytes) is never a shortfall, whatever the node's own
// message says (anvil prints the router's raw text there): the contract checks the owner's balance and allowance with its
// own errors (:513, :515) before it calls the router (:570), and SwapFailed wraps only that call's failure (:571).
// A transaction that was sent and reverted stays on the ladder (its bound); an expired order, or a miss that is already
// ours (ADR-026 infra), is decided as before.
//
// Pure: no I/O. executor.js legUnfundedMiss applies it.

import { keccak256, toHex } from "viem"

import { FAILURE_REASON, MISS_CAUSE, classifyFailure, classifyMissCause } from "./retry-policy.js"
import { extractRevertData } from "./revert-decode.js"

/** The prefix of the reason a leg's row stores (orders.last_infra_miss_reason): `unfunded:balance`, `unfunded:allowance`. */
export const UNFUNDED_PREFIX = "unfunded:"

const selectorOf = (signature) => keccak256(toHex(signature)).slice(0, 10)

/** The executor's two errors, by selector (computed from their signatures, never typed). */
export const UNFUNDED_SELECTORS = Object.freeze({
  [selectorOf("InsufficientBalance()")]: "balance",
  [selectorOf("InsufficientAllowance()")]: "allowance",
})

/** [goal 168 R2-1] The V3 executor's SwapFailed(bytes): the router's failure, wrapped (computed from its signature, never typed). */
export const SWAP_FAILED = selectorOf("SwapFailed(bytes)")

/** The reason stored for a cause. */
export const unfundedReason = (cause) => `${UNFUNDED_PREFIX}${cause}`

/**
 * Is this miss of a leg its owner's shortfall, seen before any transaction? "balance" | "allowance" | null (decide as
 * before). `dbOrder` is the leg's row; the other fields are what the order loop's catch has (executor.js).
 * @param {{ dbOrder: object, err: unknown, swapReason?: string|null, executorErrorName?: string|null, txSent?: boolean, paused?: string|null, nowSec: number }} p
 * @returns {"balance"|"allowance"|null}
 */
export function unfundedCauseOf({ dbOrder, err, swapReason = null, executorErrorName = null, txSent = false, paused = null, nowSec }) {
  if (txSent || err == null) return null // sent: a mined revert or an unread receipt, decided as before
  const expiry = Number(dbOrder?.expiry)
  if (Number.isFinite(expiry) && expiry > 0 && Number.isFinite(nowSec) && expiry < nowSec) return null // expiry first, as before
  const miss = classifyMissCause({ err, swapReason, executorErrorName, txSent: false, paused })
  if (miss.cause !== MISS_CAUSE.ORDER) return null // ours already (ADR-026): not counted, as before
  let data = null
  try {
    data = extractRevertData(err)
  } catch {
    data = null
  }
  if (typeof data === "string" && data.length >= 10) {
    const selector = data.slice(0, 10).toLowerCase()
    if (selector === SWAP_FAILED) return null // [goal 168 R2-1] the router's failure, before any text rule: decided as before
    const cause = UNFUNDED_SELECTORS[selector]
    if (cause) return cause
  }
  // [A122 S-1] The text rules read the executor's OWN error only, never `swapReason`: that is the ROUTER's revert text the
  // executor wrapped in SwapFailed (a swap that failed inside the router, not the owner short: the contract checks the
  // owner with its own custom errors first). Such a leg is decided as on origin/main (handleExecutionFailure).
  const { terminal, reason } = classifyFailure({ err, swapReason: null })
  if (terminal && reason === FAILURE_REASON.INSUFFICIENT_BALANCE) return "balance"
  if (terminal && reason === FAILURE_REASON.INSUFFICIENT_ALLOWANCE) return "allowance"
  return null
}

/**
 * The shortfall a leg's row records, while it is current: "balance" | "allowance" | null. Current = the row's last
 * infra miss is an unfunded one and is later than the leg's last fill (`dca_last_exec`): the next fill clears it with no
 * write of its own (164 rule 5, owner decision: the infra-miss trail is never reset).
 * @param {{ last_infra_miss_reason?: string|null, last_infra_miss_at?: string|null, dca_last_exec?: string|null }} row
 */
export function unfundedReasonOf(row) {
  const reason = row?.last_infra_miss_reason
  if (typeof reason !== "string" || !reason.startsWith(UNFUNDED_PREFIX)) return null
  const cause = reason.slice(UNFUNDED_PREFIX.length)
  if (cause !== "balance" && cause !== "allowance") return null
  const at = Date.parse(row.last_infra_miss_at ?? "")
  if (!Number.isFinite(at)) return null
  const last = Date.parse(row.dca_last_exec ?? "")
  return Number.isFinite(last) && last >= at ? null : cause
}
