/**
 * TeraSwapOrderExecutor v2 — Type definitions
 */

import type { DcaFloorTier } from './dca-floor-tier'

// ── Enums matching Solidity contract ─────────────────────
export enum OrderType {
  LIMIT = 0,
  STOP_LOSS = 1,
  DCA = 2,
}

export enum PriceCondition {
  ABOVE = 0,
  BELOW = 1,
}

// ── On-chain Order struct ────────────────────────────────
export interface OnChainOrder {
  owner: `0x${string}`
  tokenIn: `0x${string}`
  tokenOut: `0x${string}`
  amountIn: bigint
  minAmountOut: bigint
  // [SPRINT-V3-P2 / ADR-013 §1] uint16, present ONLY on a v3-signed order. undefined ⇒ v2
  // order (v2 has no such field — no signing/hash/domain impact, byte-identical). A defined
  // value is the discriminator computeOrderHash/confirmOrder use to pick the v3 typehash +
  // domain (version "3") over v2's.
  maxSlippageBps?: number
  orderType: OrderType
  condition: PriceCondition
  targetPrice: bigint
  priceFeed: `0x${string}`
  expiry: bigint
  nonce: bigint
  router: `0x${string}`
  routerDataHash: `0x${string}`  // [C-01] keccak256 of routerData — prevents calldata substitution
  dcaInterval: bigint
  dcaTotal: bigint
}

// ── EIP-712 types for signing (v2 and v3) ────────────────
// [fix/orders-server-side-order-hash] Defined in ./order-eip712-types (no imports, no enums, so
// plain-Node scripts can load them) and re-exported here unchanged: every importer of ./types sees
// the same objects as before.
export { ORDER_EIP712_TYPES, ORDER_V3_EIP712_TYPES } from './order-eip712-types'

// The exact EIP-712 type string the v3 contract hashes for ORDER_TYPEHASH — pinned here so a
// unit test can assert byte-for-byte parity against the .sol source (read-only reference).
export const ORDER_V3_TYPE_STRING =
  'Order(address owner,address tokenIn,address tokenOut,uint256 amountIn,' +
  'uint256 minAmountOut,uint16 maxSlippageBps,uint8 orderType,uint8 condition,' +
  'uint256 targetPrice,address priceFeed,uint256 expiry,uint256 nonce,address router,' +
  'bytes32 routerDataHash,uint256 dcaInterval,uint256 dcaTotal)'

// [ADR-013 §1/N3] Immutable on-chain cap — mirrors MAX_ORDER_SLIPPAGE_BPS in the v3 contract
// (uint16, no setter). Client-side enforcement is defense-in-depth only; the contract enforces
// regardless.
export const MAX_ORDER_SLIPPAGE_BPS = 500
// Phase-0 keeper band default (order-floor.js DCA_ORACLE_FLOOR_BPS) — the starting point shown
// to the user, adjustable up to MAX_ORDER_SLIPPAGE_BPS.
export const DEFAULT_MAX_SLIPPAGE_BPS = 300

// ── Order status (Supabase + UI) ─────────────────────────
export type AutonomousOrderStatus =
  | 'signing'       // User is signing EIP-712
  | 'active'        // Stored in Supabase, executor monitoring
  | 'executing'     // Executor is executing
  | 'filled'        // Successfully executed on-chain
  | 'partially_filled' // DCA: some executions done
  | 'cancelled'     // User cancelled on-chain
  | 'expired'       // Past expiry timestamp
  | 'error'         // Submission or execution error

// ── UI order record ──────────────────────────────────────
export interface AutonomousOrder {
  id: string                    // local UUID
  orderHash: string             // keccak256 of signed order
  order: OnChainOrder           // the raw order struct
  signature: string             // EIP-712 signature
  status: AutonomousOrderStatus
  orderType: OrderType
  // [CHORE-DCA-POSITIONS-DASHBOARD] Chain the order executes on (from orders.chain_id). Optional for
  // legacy/local records; consumers default to mainnet (1). DCA is Base (8453) → drives BaseScan links
  // + chain-keyed token logos.
  chainId?: number
  // Token metadata (for display)
  tokenInSymbol: string
  tokenInDecimals: number
  tokenOutSymbol: string
  tokenOutDecimals: number
  // DCA tracking
  dcaExecuted: number           // how many DCA fills completed
  dcaTotal: number              // total DCA executions
  // [FEAT-DCA-FLOOR-TIERS] Consent tier recorded at creation; null/undefined = none required.
  floorTier?: DcaFloorTier | null
  // Timestamps
  createdAt: number
  executedAt: number | null
  expiresAt: number
  // Error info
  error: string | null
  // Execution result
  amountOut: string | null
  txHash: string | null
  // [fix/dca-finished-order-shown-incomplete] Set ONLY on the copies useOrderEngine hands to the screens, never stored
  // (saveOrders drops it): the server could not confirm this order's status and fill count on the last check, so a row
  // prints its count as the last known one ("Last known: 1 of 3 buys. Could not be refreshed.", owner 2026-12-04).
  notRefreshed?: true
}

// ── Config for creating new orders ───────────────────────
export interface CreateOrderConfig {
  tokenIn: { address: string; symbol: string; decimals: number }
  tokenOut: { address: string; symbol: string; decimals: number }
  amountIn: string              // in wei
  minAmountOut: string          // in wei
  orderType: OrderType
  condition: PriceCondition
  targetPrice: string           // in 8 decimals (Chainlink format)
  priceFeed: string             // Chainlink feed address (0x0 = no condition)
  expirySeconds: number         // seconds from now
  router: string                // whitelisted DEX router
  /** Keccak256 hash of the router calldata (ZeroHash for DCA since calldata varies) */
  routerDataHash?: `0x${string}`
  /**
   * [SPRINT-P1B / ADR-014 option (a)] The FULL pinned router calldata for a non-DCA v3 order.
   * Persisted to Supabase (`order_data.routerData`) and replayed VERBATIM by the keeper at
   * trigger — the contract requires `keccak256(routerData) == routerDataHash`
   * (TeraSwapOrderExecutorV3.sol:465). Undefined for DCA (calldata is keeper-built per chunk).
   */
  routerData?: `0x${string}`
  // [SPRINT-V3-P2] Present ONLY when this order should sign against v3 (the caller already
  // checked getOrderExecutorV3(chainId) !== null). undefined ⇒ v2 order, byte-identical to
  // today. useOrderEngine uses its presence (not a separate flag) as the v2/v3 discriminator,
  // matching OnChainOrder.maxSlippageBps.
  maxSlippageBps?: number
  /**
   * [FIX-CBETH-DIRECT-FEED-AND-APPROX-SCOPE / INC-2026-08-07-001 follow-up 1] LIVE USD price of one
   * whole `tokenIn`, from the SAME source the signing floor rests on (Chainlink, else DefiLlama) —
   * never the `APPROX_PRICES` table.
   *
   * Used ONLY to render the "~$…" figure inside the per-buy minimum copy. It does not gate anything:
   * `createOrder`'s pre-sign floor is the exact base-unit `MIN_ORDER_AMOUNT` comparison and is
   * unaffected by this value's presence or absence. Omitted / null ⇒ the copy simply drops the USD
   * suffix and states the floor in token units, which is the repo's "never fabricate USD" rule
   * rather than a degraded message. The table used to fill this in and read ~83% high on ETH
   * (3500 against a live ~1912 at the time of the incident).
   */
  priceInUsd?: number | null
  // DCA-specific
  dcaInterval?: number          // seconds between executions
  dcaTotal?: number             // total number of executions
  /**
   * [FEAT-DCA-FLOOR-TIERS] The user's acknowledgement of a DCA tier below `onchain-feed`. The SERVER
   * re-classifies and rejects a missing/mismatched tier, so this is evidence, not authority.
   */
  floorAck?: { tier: Exclude<DcaFloorTier, 'onchain-feed'>; acknowledgedAt: string }
}

// ── Events for UI reactivity ─────────────────────────────
export type OrderEngineEvent =
  | { type: 'order_created'; orderId: string; orderHash: string }
  | { type: 'order_signed'; orderId: string }
  | { type: 'order_cancelled'; orderId: string }
  // [fix/tx-links-remaining] chainId is the FILLED ORDER's own chain (AutonomousOrder.chainId at
  // fill time), carried through so the fill toast's explorer link never guesses from the live wallet
  // chain. Optional for parity with AutonomousOrder.chainId (legacy/local records may lack it).
  | { type: 'order_filled'; orderId: string; txHash: string; chainId?: number }
  | { type: 'order_error'; orderId: string; error: string }
  // [fix/dca-finished-order-shown-incomplete] Cancel (or Cancel All) found the order already finished on the server: nothing
  // was asked or sent. `message` is the owner's sentence for the server's status (finished-orders.ts).
  | { type: 'order_already_finished'; orderId: string; message: string }
  | { type: 'dca_execution'; orderId: string; executionNumber: number }
