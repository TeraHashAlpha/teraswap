/**
 * [203b R8] The types of the swap hook that modules under src/lib read (cow-hold.ts, open-cow-orders.ts). They live here because a
 * lib module that imports from src/hooks/useSwap.ts closes an import cycle: the hook imports those modules. The hook exports both
 * again, so every other importer is unchanged.
 */
import type { CowOrderParams } from '@/lib/adapters/types'
import type { Token } from '@/lib/tokens'

export type SwapStatus =
  | 'idle'
  | 'fetching_swap'
  | 'simulating'
  | 'confirming'        // Waiting for user to review transaction preview
  | 'swapping'
  | 'cow_awaiting_review' // [SPRINT-9U U1] CoW order frozen, awaiting the user's review before EIP-712 signing
  | 'cow_signing'       // CoW: waiting for user to sign the order
  | 'cow_pending'       // CoW: order submitted, waiting for solver to fill
  | 'success'
  | 'error'

/**
 * [SPRINT-9U U1] A frozen CoW order awaiting the user's review before the EIP-712 signature.
 * Phase A (executeCowSwap) builds + validates + FREEZES the EXACT typed-data payload (domain/types/
 * message) plus the orderParams needed to submit; Phase B (confirmCowOrder) signs THIS frozen payload
 * 1:1 — so the review modal renders exactly what the wallet will sign. chainId/account are captured for
 * a synchronous re-check at confirm time (alongside the chain/account-switch reset effects).
 */
export interface PendingCowOrder {
  /** The EXACT EIP-712 payload that will be signed (frozen). */
  domain: { name: string; version: string; chainId: number; verifyingContract: `0x${string}` }
  types: Record<string, ReadonlyArray<{ name: string; type: string }>>
  message: {
    sellToken: `0x${string}`; buyToken: `0x${string}`; receiver: `0x${string}`
    sellAmount: bigint; buyAmount: bigint; validTo: number; appData: `0x${string}`
    feeAmount: bigint; kind: string; partiallyFillable: boolean
    sellTokenBalance: string; buyTokenBalance: string
  }
  /** For submitCowOrder after signing (no re-fetch). */
  orderParams: CowOrderParams
  /** Frozen pair snapshot for faithful display + logging (immune to live token-selector changes). */
  tokenIn: Token
  tokenOut: Token
  /** Raw input amount (wei string) for logging. */
  rawAmount: string
  /** Settlement contract the order is bound to (domain.verifyingContract) — shown in the modal. */
  settlement: `0x${string}`
  /** What CoW quoted for this order, for the toast and the history once it fills. */
  toAmount: string
  /** Chain + account this order was built/validated for — confirmCowOrder rejects a mismatch. */
  chainId: number
  account: `0x${string}`
  /** Flow start time for duration analytics. */
  startTime: number
}
