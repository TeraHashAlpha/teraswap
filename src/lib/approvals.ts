// ── Approval method types ────────────────────────────────
/** The one way TeraSwap approves a token: an exact on-chain approve to the swap's spender (or nothing to approve). */
export type ApprovalMethod = 'exact'

export interface ApprovalPlan {
  method: ApprovalMethod
  /** Does the user need an on-chain approve tx before the swap? */
  needsOnChainApprove: boolean
  /** Human-friendly label */
  label: string
  /** Estimated extra gas cost (0 when nothing has to be approved) */
  extraGas: number
}
