/**
 * TeraSwap — useOrderEngine hook
 *
 * Manages the full lifecycle of autonomous orders:
 * 1. Build order struct from UI config
 * 2. Sign via EIP-712 (wagmi signTypedData)
 * 3. Submit to Supabase (executor picks it up)
 * 4. Poll for status changes + real-time subscription
 * 5. Cancel on-chain + in Supabase
 *
 * Works for all order types: Limit, Stop-Loss, DCA.
 */

'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  setOrdersReadSigner,
  OrdersReadSignerUnavailableError,
  type SignTypedDataFn,
} from '@/lib/order-engine/read-auth'
import { useAccount, useChainId, useSignTypedData, useReadContract, useWriteContract, useSwitchChain } from 'wagmi'
import { keccak256, encodeAbiParameters, toBytes } from 'viem'
import {
  ORDER_EXECUTOR_ABI,
  getOrderExecutor,
  MIN_ORDER_AMOUNT,
  ORDER_EIP712_TYPES,
  CANCEL_ORDER_TYPES,
  getOrderExecutorDomain,
  // [feat/arbitrum-dca-gates — third gate] The executor an order is signed / cancelled against is
  // resolved from the ORDER's version (never from v2's presence); the CancelOrder ownership proof
  // is namespaced by ONE chain-level rule shared with PATCH /api/orders/[id].
  resolveSigningExecutor,
  getCancelOrderDomain,
  OrderType,
  PriceCondition,
  ORDER_POLL_INTERVAL_MS,
  createOrderInSupabase,
  fetchUserOrders,
  fetchActiveOrders,
  // [fix/dca-finished-order-shown-incomplete] The server row is the truth for status and fill count.
  fetchFinishedOrders,
  applyServerRows,
  keepCancelledCopies,
  cancelledAgainstLive,
  // [fix/dca-finished-order-shown-incomplete R2] "Cancelled" is the chain's fact (the executor's own record, via /api/rpc).
  readChainCancelled,
  withDeadline,
  CANCEL_CHECK_DEADLINE_MS,
  OWN_CANCEL_CHAIN_CHECK_MS,
  mapDbStatus,
  isServerFinished,
  alreadyFinishedMessage,
  ORDER_HASH_RE,
  cancelOrderInSupabase,
  ensureOrdersReadAuth,
  retryOrdersReadAuth,
  ReadAuthRequiredError,
  // [SPRINT-V3-P2] v3 signing — fail-closed while getOrderExecutorV3(chainId) is null.
  getOrderExecutorV3,
  getOrderExecutorV3Domain,
  ORDER_V3_EIP712_TYPES,
  // [SPRINT-V3-P3] v3 cancel/invalidate — fail-closed while getOrderExecutorV3(chainId) is null.
  ORDER_EXECUTOR_V3_ABI,
  computeInvalidationBatches,
} from '@/lib/order-engine'
import type {
  OnChainOrder,
  AutonomousOrder,
  AutonomousOrderStatus,
  CreateOrderConfig,
  OrderEngineEvent,
  OrderRow,
  ChainCancelAnswer,
} from '@/lib/order-engine'
import { formatMinBuyMessage, formatMinBuyUnit } from '@/lib/dca-quick-fill'
import { initSecureStorage, secureGet, secureSet } from '@/lib/secure-storage'
import { NATIVE_ETH } from '@/lib/constants'
import { getWrappedNative, getChainName } from '@/lib/chains/registry'
import { findChainToken } from '@/lib/chains/tokens'
import { DEFAULT_CHAIN_ID } from '@/lib/chains'

// ── Order hash computation (matches contract's getOrderHash) ──
const ORDER_TYPEHASH = keccak256(toBytes(
  'Order(address owner,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,uint8 orderType,uint8 condition,uint256 targetPrice,address priceFeed,uint256 expiry,uint256 nonce,address router,bytes32 routerDataHash,uint256 dcaInterval,uint256 dcaTotal)'
))

const ORDER_HASH_PARAMS = [
  { type: 'bytes32' as const },
  { type: 'address' as const },
  { type: 'address' as const },
  { type: 'address' as const },
  { type: 'uint256' as const },
  { type: 'uint256' as const },
  { type: 'uint8' as const },
  { type: 'uint8' as const },
  { type: 'uint256' as const },
  { type: 'address' as const },
  { type: 'uint256' as const },
  { type: 'uint256' as const },
  { type: 'address' as const },
  { type: 'bytes32' as const },  // routerDataHash [C-01]
  { type: 'uint256' as const },
  { type: 'uint256' as const },
]

// [SPRINT-V3-P2 / ADR-013 §1] v3 adds maxSlippageBps (uint16) right after minAmountOut — mirrors
// contracts/order-engine/TeraSwapOrderExecutorV3.sol's ORDER_TYPEHASH field-for-field (pinned in
// lib/order-engine/types.test.ts against the .sol source). A v3 order is one whose
// order.maxSlippageBps is defined; a v2 order never sets it.
const ORDER_V3_TYPEHASH = keccak256(toBytes(
  'Order(address owner,address tokenIn,address tokenOut,uint256 amountIn,' +
  'uint256 minAmountOut,uint16 maxSlippageBps,uint8 orderType,uint8 condition,' +
  'uint256 targetPrice,address priceFeed,uint256 expiry,uint256 nonce,address router,' +
  'bytes32 routerDataHash,uint256 dcaInterval,uint256 dcaTotal)'
))

const ORDER_V3_HASH_PARAMS = [
  { type: 'bytes32' as const },
  { type: 'address' as const },
  { type: 'address' as const },
  { type: 'address' as const },
  { type: 'uint256' as const },
  { type: 'uint256' as const },
  { type: 'uint16' as const },   // maxSlippageBps [ADR-013 §1]
  { type: 'uint8' as const },
  { type: 'uint8' as const },
  { type: 'uint256' as const },
  { type: 'address' as const },
  { type: 'uint256' as const },
  { type: 'uint256' as const },
  { type: 'address' as const },
  { type: 'bytes32' as const },
  { type: 'uint256' as const },
  { type: 'uint256' as const },
]

/** Pure client-side computation — no RPC call needed. Dispatches to the v3 typehash/params when
 *  order.maxSlippageBps is defined, else the v2 path (byte-identical to before). */
function computeOrderHash(order: OnChainOrder): `0x${string}` {
  if (order.maxSlippageBps !== undefined) {
    return keccak256(encodeAbiParameters(ORDER_V3_HASH_PARAMS, [
      ORDER_V3_TYPEHASH,
      order.owner,
      order.tokenIn,
      order.tokenOut,
      BigInt(order.amountIn.toString()),
      BigInt(order.minAmountOut.toString()),
      order.maxSlippageBps,
      Number(order.orderType),
      Number(order.condition),
      BigInt(order.targetPrice.toString()),
      order.priceFeed,
      BigInt(order.expiry.toString()),
      BigInt(order.nonce.toString()),
      order.router,
      order.routerDataHash,
      BigInt(order.dcaInterval.toString()),
      BigInt(order.dcaTotal.toString()),
    ]))
  }
  return keccak256(encodeAbiParameters(ORDER_HASH_PARAMS, [
    ORDER_TYPEHASH,
    order.owner,
    order.tokenIn,
    order.tokenOut,
    BigInt(order.amountIn.toString()),
    BigInt(order.minAmountOut.toString()),
    Number(order.orderType),
    Number(order.condition),
    BigInt(order.targetPrice.toString()),
    order.priceFeed,
    BigInt(order.expiry.toString()),
    BigInt(order.nonce.toString()),
    order.router,
    order.routerDataHash,  // [C-01]
    BigInt(order.dcaInterval.toString()),
    BigInt(order.dcaTotal.toString()),
  ]))
}

// ── Storage key ──────────────────────────────────────────
// [P200] Orders are encrypted at rest via SecureStorage (AES-256-GCM, key
// derived from the connected wallet). The v4 key marks the encrypted format;
// v3 used weak XOR obfuscation and is migrated + removed on first load.
const STORAGE_KEY = 'teraswap_orders_v4'

// Legacy v3 key + XOR constant — retained ONLY to migrate existing
// plaintext/obfuscated data into the encrypted store, then deleted. No new
// write ever takes this path (the encoder was removed in P200).
const LEGACY_XOR_KEY = 'teraswap_orders_v3'
const LEGACY_OBFUSCATION_KEY = 'TeraSwap_2026_v3'

/** Decode-only XOR (mirror of the removed `obfuscate`) for v3 → v4 migration. */
function legacyDeobfuscate(encoded: string): string {
  try {
    const data = atob(encoded)
    const key = LEGACY_OBFUSCATION_KEY
    let result = ''
    for (let i = 0; i < data.length; i++) {
      result += String.fromCharCode(data.charCodeAt(i) ^ key.charCodeAt(i % key.length))
    }
    return result
  } catch { return '' }
}

/** Read the legacy v3 payload: try XOR-decode first, then plain JSON. */
function readLegacyOrders(): AutonomousOrder[] {
  if (typeof window === 'undefined') return []
  let raw: string | null = null
  try {
    raw = localStorage.getItem(LEGACY_XOR_KEY)
  } catch { return [] }
  if (!raw) return []
  try {
    return JSON.parse(legacyDeobfuscate(raw))
  } catch {
    try {
      return JSON.parse(raw)
    } catch {
      return []
    }
  }
}

/**
 * Load orders from the encrypted v4 store, transparently migrating any legacy
 * v3 data on first run. Async because AES-GCM decryption is async.
 */
async function loadOrders(): Promise<AutonomousOrder[]> {
  if (typeof window === 'undefined') return []
  const encrypted = await secureGet<AutonomousOrder[]>(STORAGE_KEY)
  if (encrypted && encrypted.length > 0) return encrypted

  // No encrypted data yet — attempt a one-time migration from legacy v3.
  const legacy = readLegacyOrders()
  if (legacy.length > 0) {
    await saveOrders(legacy)
    try { localStorage.removeItem(LEGACY_XOR_KEY) } catch { /* ignore */ }
    return legacy
  }
  // Either genuinely empty, or v4 held an empty array.
  return encrypted ?? []
}

// [fix/v1-maintenance C4] Writes are serialised PER STORAGE KEY. secureSet is async (AES-GCM) and its
// duration varies, so two overlapping saves could finish out of order and leave the OLDER list in storage.
// Each save is queued behind the previous one for the same key (FIFO ⇒ the later call is written last,
// last-write-wins by call order). A failed write never blocks the queue. The payload is snapshotted
// synchronously at call time, so later mutation of `orders` cannot change what an earlier call writes.
const pendingWrites = new Map<string, Promise<void>>()

function enqueueWrite(key: string, write: () => Promise<void>): Promise<void> {
  const prev = pendingWrites.get(key) ?? Promise.resolve()
  const next = prev.then(write, write) // run after the previous write settles, whichever way it settled
  pendingWrites.set(key, next)
  const cleanup = () => { if (pendingWrites.get(key) === next) pendingWrites.delete(key) }
  next.then(cleanup, cleanup)
  return next
}

/**
 * Resolve once every queued/in-flight order write has settled (including writes enqueued while waiting).
 * The queue is module-level, so a write started by one hook instance outlives its unmount; callers that must
 * observe a settled store (tests between cases, a teardown) await this instead of racing the queue.
 */
export async function flushOrderWrites(): Promise<void> {
  while (pendingWrites.size > 0) await Promise.allSettled([...pendingWrites.values()])
}

// Pre-serialise BigInt → string; SecureStorage's internal JSON.stringify cannot handle BigInt on its own.
// [fix/dca-finished-order-shown-incomplete] `notRefreshed` is a display mark on the hook's answer, never stored.
const storedJson = (value: unknown): string =>
  JSON.stringify(value, (k, v) => (k === 'notRefreshed' ? undefined : typeof v === 'bigint' ? v.toString() : v))

/**
 * Encrypt + persist a WHOLE order list under the v4 key, replacing what is stored. Only the one-time v3 migration and tests use
 * it; the hook writes through persistOrderChanges (below). Exported for tests (write-ordering, planting a stored copy).
 */
export async function saveOrders(orders: AutonomousOrder[]): Promise<void> {
  if (typeof window === 'undefined') return
  const serialisable = JSON.parse(storedJson(orders))
  await enqueueWrite(STORAGE_KEY, () => secureSet(STORAGE_KEY, serialisable))
}

/**
 * [fix/dca-finished-order-shown-incomplete round 3, T1, A115b R2-1] The store's name for an order: its hash, lower case, never its
 * id. A real order has two ids, the copy's (confirmOrder: crypto.randomUUID()) and its row's (gen_random_uuid()); round 2 merged by
 * id, so after a signed load the store held the order twice, both copies were shown, and Cancel All sent two paid transactions. A
 * copy with no hash at all (none is written today) keeps its id, so two of those are never merged into one.
 */
export function orderStoreKey(o: Pick<AutonomousOrder, 'id' | 'orderHash'>): string {
  return (o.orderHash ? o.orderHash : `id:${o.id}`).toLowerCase()
}

/**
 * [round 3, T2, A115b R2-2] The statuses a stored `cancelled` mark gives way to: the server finished the order (filled, expired,
 * failed = `error`), or the user sent a new cancel. A live status never replaces it (see persistOrderChanges).
 */
const ENDS_A_CANCEL_MARK: ReadonlySet<AutonomousOrderStatus> = new Set<AutonomousOrderStatus>(['cancelled', 'filled', 'expired', 'error'])

/**
 * [round 3, T1.2] A store that already holds two copies of one order (round 2 wrote them) is read as one: the first stored copy,
 * which is where round 2 put the row's copy (persistOrderChanges wrote new copies first, and the row's copy came after the one
 * confirmOrder made). A cancelled mark held by either copy stays on the one kept (T2: the mark is never lost). Orders with one copy
 * come back as they are. `healed` names the orders that had more than one, so the load writes them back as one.
 */
function healDuplicateCopies(copies: readonly AutonomousOrder[]): { copies: AutonomousOrder[]; healed: Set<string> } {
  const byKey = new Map<string, AutonomousOrder[]>()
  for (const o of copies) {
    const k = orderStoreKey(o)
    const same = byKey.get(k)
    if (same) same.push(o)
    else byKey.set(k, [o])
  }
  const healed = new Set<string>()
  const out: AutonomousOrder[] = []
  for (const [k, same] of byKey) {
    const [first] = same
    if (same.length === 1) { out.push(first); continue }
    healed.add(k)
    const marked = same.some((o) => o.status === 'cancelled') && !ENDS_A_CANCEL_MARK.has(first.status)
    out.push(marked ? { ...first, status: 'cancelled' } : first)
  }
  return { copies: out, healed }
}

/**
 * [fix/dca-finished-order-shown-incomplete R1 / A115 S-1] One instance's changes to the stored list, by order (orderStoreKey: the
 * hash, round 3).
 * The store is ONE value shared by every tab and every mounted useOrderEngine. Each instance used to write its whole list
 * there, so a tab opened before an order was created elsewhere saved its older list over the newer one: the new LIVE order
 * vanished from the screen while the keeper kept executing it. Now a write is a read-modify-write: read what is stored, put in
 * the copies this instance changed or added (by order), drop the orders it removed (REMOVE, dismiss), keep every other stored copy
 * as it is. An instance never writes a list missing an order it did not remove.
 */
export interface OrderStoreChanges {
  /** Copies this instance changed or added since it last read or wrote them. */
  upserts: readonly AutonomousOrder[]
  /** Orders this instance removed (REMOVE), by orderStoreKey. */
  removals: readonly string[]
}

/**
 * The read-modify-write runs inside this tab's write queue (enqueueWrite) and, where the browser has Web Locks, inside a lock
 * every tab of the site shares, so another tab cannot write between this read and this write.
 */
async function withStoreLock(write: () => Promise<void>): Promise<void> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks || typeof locks.request !== 'function') return write()
  await locks.request(`teraswap:${STORAGE_KEY}`, write)
}

export async function persistOrderChanges(changes: OrderStoreChanges): Promise<void> {
  if (typeof window === 'undefined') return
  if (changes.upserts.length === 0 && changes.removals.length === 0) return
  // Snapshotted now (FIFO queue: a later call is applied after this one).
  const upserts: AutonomousOrder[] = JSON.parse(storedJson(changes.upserts))
  const removals = new Set(changes.removals.map((k) => k.toLowerCase()))
  await enqueueWrite(STORAGE_KEY, () =>
    withStoreLock(async () => {
      const stored = (await secureGet<AutonomousOrder[]>(STORAGE_KEY)) ?? []
      // [round 3, T1] By order: a copy and its row (two ids, one hash) are ONE entry. Every stored copy of an order this write
      // names is replaced by the one copy written, in the first one's place (a second stored copy of it is healed away); a removal
      // drops every copy of that order. No other order's entries are touched.
      // [round 3, T2, A115b R2-2] The cancelled mark is never lost. A stored `cancelled` copy (any copy of the order) is not
      // overwritten by a live status: a reopen (the chain said "not cancelled" yet, or could not be asked) and another tab's older
      // copy change only what is SHOWN. The new copy's other fields (its fill count) are written; the mark gives way only to a
      // status in ENDS_A_CANCEL_MARK: the server finished the order, or a new cancel. The chain saying cancelled keeps it.
      const marked = new Set(stored.filter((o) => o.status === 'cancelled').map(orderStoreKey))
      const changed = new Map<string, AutonomousOrder>()
      for (const o of upserts) {
        const k = orderStoreKey(o)
        if (removals.has(k)) continue
        changed.set(k, marked.has(k) && !ENDS_A_CANCEL_MARK.has(o.status) ? { ...o, status: 'cancelled' } : o)
      }
      const placed = new Set<string>()
      const kept: AutonomousOrder[] = []
      for (const o of stored) {
        const k = orderStoreKey(o)
        if (removals.has(k)) continue
        const next = changed.get(k)
        if (!next) { kept.push(o); continue }
        if (placed.has(k)) continue
        placed.add(k)
        kept.push(next)
      }
      // New copies first, as the hook lists them (confirmOrder puts a new order at the top).
      const added = [...changed].filter(([k]) => !placed.has(k)).map(([, o]) => o)
      await secureSet(STORAGE_KEY, [...added, ...kept])
    }),
  )
}

// ── Dismissed orders (UI-only soft-delete) ───────────────
// Cancelled/terminal orders stay in Supabase for the audit trail, so a
// page refresh re-syncs them from the server and they reappear. Persisting
// the IDs the user has explicitly dismissed keeps them hidden across
// reloads. No Supabase row is ever deleted.
const DISMISSED_ORDERS_KEY = 'teraswap_dismissed_orders'

function getDismissedOrderIds(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const stored = localStorage.getItem(DISMISSED_ORDERS_KEY)
    return stored ? JSON.parse(stored) : []
  } catch {
    return []
  }
}

function dismissOrder(orderId: string): void {
  if (typeof window === 'undefined') return
  const ids = getDismissedOrderIds()
  if (!ids.includes(orderId)) {
    ids.push(orderId)
    try {
      localStorage.setItem(DISMISSED_ORDERS_KEY, JSON.stringify(ids))
    } catch { /* quota exceeded */ }
  }
}

// ── Convert Supabase row → UI order ──────────────────────
// (mapDbStatus moved to lib/order-engine/finished-orders.ts, unchanged, so the reconcile there maps the same way.)

/** [fix/dca-finished-order-shown-incomplete] Keys of the per-wallet, memory-only sets below: `${wallet}:${orderHash}`. */
const walletHashKey = (wallet: string, hash: string) => `${wallet.toLowerCase()}:${hash}`

function rowToOrder(row: OrderRow): AutonomousOrder {
  const typeMap: Record<string, OrderType> = {
    limit: OrderType.LIMIT,
    stop_loss: OrderType.STOP_LOSS,
    dca: OrderType.DCA,
  }

  return {
    id: row.id,
    orderHash: row.order_hash,
    order: row.order_data as unknown as OnChainOrder,
    // [fix/order-signature-not-returned] Read routes no longer return it; nothing here reads it ('' = not held).
    signature: row.signature ?? '',
    status: mapDbStatus(row.status as string),
    orderType: typeMap[row.order_type] ?? OrderType.LIMIT,
    // [CHORE-DCA-POSITIONS-DASHBOARD] Thread the chain (BaseScan links + chain-keyed logos) and the
    // REAL token decimals (was hardcoded 18 → wrong amounts for USDC(6) etc.). Safe defaults preserve
    // legacy/mainnet behaviour byte-identically.
    chainId: row.chain_id ?? DEFAULT_CHAIN_ID,
    tokenInSymbol: row.token_in_symbol || '',
    tokenInDecimals: row.token_in_decimals ?? 18,
    tokenOutSymbol: row.token_out_symbol || '',
    tokenOutDecimals: row.token_out_decimals ?? 18,
    dcaExecuted: row.dca_executed,
    dcaTotal: row.dca_total ?? 0,
    floorTier: (row.floor_tier as AutonomousOrder['floorTier']) ?? null,
    createdAt: new Date(row.created_at).getTime(),
    executedAt: row.executed_at ? new Date(row.executed_at).getTime() : null,
    expiresAt: Number(row.expiry) * 1000,
    error: row.error,
    amountOut: row.amount_out,
    txHash: row.tx_hash,
  }
}

// ── Hook ─────────────────────────────────────────────────
/**
 * [SPRINT-9U U2] A frozen autonomous-order awaiting the user's review before the EIP-712 signature.
 * createOrder (Phase A) builds + FREEZES this; confirmOrder (Phase B) signs the SAME struct 1:1. The
 * review modal renders exclusively from it, so modal == signed payload. chainId/account are captured
 * for a synchronous re-check at confirm time (alongside the chain/account-switch reset effects).
 */
export interface PendingOrderReview {
  order: OnChainOrder
  config: CreateOrderConfig
  computedHash: `0x${string}`
  chainId: number
  account: `0x${string}`
}

/**
 * [CANCEL-REVIEW] A frozen cancel/invalidate plan awaiting the user's review — closes the 9U FEEDBACK
 * gap: cancel/invalidate signatures (and the on-chain cancel tx) were un-gated. cancelOrder /
 * cancelAllOrders (Phase A) FREEZE this; confirmCancel (Phase B) executes the SAME frozen payload 1:1
 * (`orderStruct` is the exact cancelOrder() tx arg; `newNonce` the exact invalidateNonces() arg). The
 * review modal renders exclusively from it, so modal == executed payload. chainId/account are captured
 * for the synchronous confirm-time re-check (alongside the chain/account-switch reset effects).
 * Chain-agnostic: carries the ACTIVE chainId (Base-ready), never assumes mainnet.
 */
export type PendingCancelReview =
  | {
      action: 'cancel'
      orderId: string
      order: AutonomousOrder
      orderStruct: OnChainOrder
      // [SPRINT-V3-P3] Which executor + ABI confirmCancel must target — computed once at freeze
      // time from orderStruct.maxSlippageBps, never re-derived at confirm time.
      isV3: boolean
      chainId: number
      account: `0x${string}`
    }
  | {
      action: 'invalidate'
      // [SPRINT-V3-P3] null when there are no v2 orders to invalidate (a v3-only or empty
      // portfolio) — the v2 invalidateNonces() call is skipped entirely in that case.
      newNonce: bigint | null
      // v2 orders covered by `newNonce` (sequential mass-cancel, unchanged from #299).
      v2AffectedOrders: AutonomousOrder[]
      // [SPRINT-V3-P3] v3 NON-DCA orders covered by invalidateUnorderedNonces, batched per
      // bitmap word (computeInvalidationBatches) — one on-chain call per DISTINCT word.
      v3Batches: Array<{ wordPos: bigint; mask: bigint; affectedOrders: AutonomousOrder[] }>
      // [SPRINT-V3-P3] v3 DCA orders — the contract's bitmap check is explicitly SKIPPED for
      // DCA (TeraSwapOrderExecutorV3.sol:377 `order.orderType != OrderType.DCA`; DCA gates on
      // dcaExecutions/cancelledOrders instead), so invalidateUnorderedNonces has ZERO effect on
      // them. Each is mass-cancelled via its OWN cancelOrder() call (cancelledOrders[orderHash]
      // IS checked unconditionally, DCA included) — a batch of individual cancels, not a bitmap op.
      v3DcaOrders: Array<{ order: AutonomousOrder; orderStruct: OnChainOrder }>
      // Union of v2AffectedOrders + every v3Batch's affectedOrders + v3DcaOrders — what the
      // review modal counts/lists.
      affectedOrders: AutonomousOrder[]
      // [fix/cross-chain-order-cancel] Active orders on a DIFFERENT chain than the one this plan
      // executes against. `orders` is fetched per-wallet, not per-chain, so a "cancel all" click
      // can see active orders on several chains at once — but the wallet is connected to exactly
      // one chain, and a chain switch clears this whole frozen plan (the [9R defense] reset
      // effect), so one confirmCancel can only ever run against ONE chain's contracts. Rather than
      // silently drop the rest, cancelAllOrders freezes only the active chain's group and lists
      // everything else here so the review modal can say what it skipped — never silent partial
      // success.
      skippedOrders: AutonomousOrder[]
      chainId: number
      account: `0x${string}`
    }

/**
 * [SPRINT-V3-P3] Rebuild the on-chain Order struct (proper BigInt types — Supabase/localStorage
 * round-trips leave them as strings) from a stored AutonomousOrder. Shared by single-cancel and
 * v3 DCA mass-cancel (both send this exact shape to cancelOrder()) so the field list can't drift
 * between the two call sites.
 */
function buildOrderStructForCancel(order: AutonomousOrder, isV3: boolean): OnChainOrder {
  const o = order.order
  return {
    owner: o.owner,
    tokenIn: o.tokenIn,
    tokenOut: o.tokenOut,
    amountIn: BigInt(o.amountIn.toString()),
    minAmountOut: BigInt(o.minAmountOut.toString()),
    // [SPRINT-V3-P3] Must round-trip EXACTLY what was signed — cancelOrder() hashes the full
    // struct, so a v3 order missing this field would hash to something the contract never saw.
    ...(isV3 ? { maxSlippageBps: Number(o.maxSlippageBps) } : {}),
    orderType: Number(o.orderType),
    condition: Number(o.condition),
    targetPrice: BigInt(o.targetPrice.toString()),
    priceFeed: o.priceFeed,
    expiry: BigInt(o.expiry.toString()),
    nonce: BigInt(o.nonce.toString()),
    router: o.router,
    routerDataHash: (o.routerDataHash || '0x0000000000000000000000000000000000000000000000000000000000000000') as `0x${string}`,  // [C-01]
    dcaInterval: BigInt(o.dcaInterval.toString()),
    dcaTotal: BigInt(o.dcaTotal.toString()),
  }
}

export function useOrderEngine() {
  const { address } = useAccount()
  const chainId = useChainId()
  // [CHORE-ORDER-EXEC-PREP A] Resolve the OrderExecutor for the connected chain. null = no executor
  // deployed there (e.g. Base today) → order creation / signing / on-chain reads are fail-closed.
  const orderExecutor = getOrderExecutor(chainId)
  // [SPRINT-V3-P2] v3 executor for the connected chain. null on every chain today (v3 is not
  // deployed) — createOrder/confirmOrder only take the v3 signing branch when this is non-null
  // AND the caller's config explicitly requested it (maxSlippageBps set); otherwise the v2 path
  // below is exercised exactly as before.
  const orderExecutorV3 = getOrderExecutorV3(chainId)
  const { signTypedDataAsync } = useSignTypedData()
  // [A97 S-1] The account connected NOW (updated on every account change): a read message for a wallet is signed only
  // while that wallet is the connected account, and wagmi is told which account must sign (`account`), so it refuses rather
  // than let another account sign a message naming this one (until this effect has run, wagmi's own check covers it).
  const connectedRef = useRef(address)
  useEffect(() => {
    connectedRef.current = address
  }, [address])
  const readSignerFor = useCallback(
    (wallet: string): SignTypedDataFn =>
      async (typed) => {
        if (connectedRef.current?.toLowerCase() !== wallet.toLowerCase()) throw new OrdersReadSignerUnavailableError()
        try {
          return await signTypedDataAsync({ ...typed, account: wallet as `0x${string}` } as Parameters<typeof signTypedDataAsync>[0])
        } catch (err) {
          // wagmi: the account is not (any more) one the connector holds — the same case as above, not a refusal.
          if (err instanceof Error && err.name === 'ConnectorAccountNotFoundError') throw new OrdersReadSignerUnavailableError()
          throw err
        }
      },
    [signTypedDataAsync],
  )
  // [A87b R2-1, A97 S-1/S-4] The fills of a LIVE order need the same read signature as the list: hand the other readers
  // (executions-client.ts) this mount's { address, signer }, so they take the list's sign-once path instead of prompting
  // on their own, and only for the wallet that is connected. One entry per mount: unmounting removes only this one, and
  // with no account connected this mount holds none.
  const signerOwnerRef = useRef<object>({})
  useEffect(() => {
    const owner = signerOwnerRef.current
    setOrdersReadSigner(owner, address ? { address, sign: readSignerFor(address) } : null)
    return () => setOrdersReadSigner(owner, null)
  }, [address, readSignerFor])
  const { writeContractAsync } = useWriteContract()
  // [fix/cross-chain-order-cancel] Cancel resolves its executor/domain from the ORDER's chain, never
  // the wallet's active one — when they differ this requests a switch instead of falling through.
  const { switchChainAsync } = useSwitchChain()

  const [orders, setOrders] = useState<AutonomousOrder[]>([])
  // [SPRINT-9U U2] Frozen order awaiting review before the EIP-712 signature.
  const [pendingOrder, setPendingOrder] = useState<PendingOrderReview | null>(null)
  // [CANCEL-REVIEW] Frozen cancel/invalidate plan awaiting review before any tx/signature.
  const [pendingCancel, setPendingCancel] = useState<PendingCancelReview | null>(null)
  const [latestEvent, setLatestEvent] = useState<OrderEngineEvent | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  // [AUDIT-W6 / W6-M-01] Active-order reads need one session signature. True
  // when the user rejected the prompt — the UI offers an explicit retry
  // (requestOrdersReadAuth) instead of popup-spamming.
  // [A100 R2-3] Also true when the wallet was asked and its signature does not recover to it (a smart-contract account,
  // or a wallet that answered with another account): asked once, then this "Sign to view" state instead of a prompt on
  // every read. The state remembers WHICH wallet it is for and shows only while that wallet is the connected account
  // (owner decision 2026-11-20): it used to be one flag per mount, which stayed up after a switch to a wallet whose
  // orders load fine.
  // [A102 R3-1] One entry PER WALLET (owner decision 2026-11-26), and every change names the wallet of the read that
  // caused it: a late answer to another wallet's read neither lowers this one's state nor takes its place (there was one
  // slot, which B's late 401 could overwrite or clear, leaving A with no rows and no button). A wallet's entry comes down
  // when it signs here, or when a read of ITS orders is answered (the user may have signed on another mounted surface).
  const [readAuthDeniedFor, setReadAuthDeniedFor] = useState<ReadonlySet<string>>(() => new Set<string>())
  const readAuthDenied = !!address && readAuthDeniedFor.has(address.toLowerCase())
  const raiseReadAuthDenied = useCallback((wallet: string) => {
    const key = wallet.toLowerCase()
    setReadAuthDeniedFor((prev) => (prev.has(key) ? prev : new Set(prev).add(key)))
  }, [])
  const lowerReadAuthDenied = useCallback((wallet: string) => {
    const key = wallet.toLowerCase()
    setReadAuthDeniedFor((prev) => {
      if (!prev.has(key)) return prev // unchanged: no re-render on each answered poll
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }, [])
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // [P200] Guard: don't persist the initial empty array before the async load
  // resolves — otherwise the save effect would clobber the encrypted store.
  const hasLoadedRef = useRef(false)
  // [fix/dca-finished-order-shown-incomplete R1] Each copy as this instance last read it from the store or wrote it there (by order:
  // orderStoreKey, its hash, round 3 T1), and the orders it removed and has not written yet. The save effect writes only the copies
  // that differ from this record (persistOrderChanges): a copy this instance never touched keeps whatever another tab or mount stored.
  const storedByKeyRef = useRef<Map<string, string>>(new Map())
  const removedKeysRef = useRef<Set<string>>(new Set())

  // [AUDIT-W6 / W6-M-01] Run an orders fetch; on the server's 401
  // READ_AUTH_REQUIRED, sign the session read message ONCE (deduped +
  // denial-remembered in read-auth.ts) and retry. Kept in a ref so the load
  // and poll effects don't gain re-run dependencies.
  // [fix/dca-finished-order-shown-incomplete] `onNoSignature`: told when the read came back empty because the session holds no
  // read signature for this wallet (refused or mismatched), so the caller can use the public read of finished rows instead.
  const withReadAuthRef = useRef<(fetchFn: () => Promise<OrderRow[]>, onNoSignature?: () => void) => Promise<OrderRow[]>>(
    async (fetchFn) => fetchFn(),
  )
  withReadAuthRef.current = async (fetchFn, onNoSignature) => {
    try {
      return await fetchFn()
    } catch (err) {
      if (!(err instanceof ReadAuthRequiredError) || !address) throw err
      const outcome = await ensureOrdersReadAuth(address, readSignerFor(address))
      // [A97 S-4] 'unavailable' = this wallet is no longer the connected account: not a refusal, so no "Sign to view".
      if (outcome === 'unavailable') return []
      // 'denied' (refused) or [A100 R2-3] 'mismatch' (asked, the signature does not recover to this wallet): "Sign to view"
      // for THIS wallet; read-auth.ts remembers both, so the next read or poll comes back here without a prompt.
      if (outcome !== 'ok') {
        raiseReadAuthDenied(address)
        onNoSignature?.()
        return []
      }
      lowerReadAuthDenied(address)
      return fetchFn()
    }
  }

  // ── [fix/dca-finished-order-shown-incomplete] The server row is the truth for status and fill count ──────────────────
  // The copy in `teraswap_orders_v4` used to be corrected only by SIGNED reads (the list at load, the by-hash poll), and the poll
  // asked only about orders the copy held as live: with no read signature in the session the owner's finished DCA stayed
  // "1 of 3 buys" with a Cancel button, and once the copy said `cancelled` nothing asked again. Now every live or locally
  // cancelled copy is checked against its server row until the server says it is finished. Both sets are per wallet, in memory:
  //   settled     the server answered it finished (no status leaves a finished one): not asked about again this session;
  //   unconfirmed the last check could not confirm the copy: no read signature in the session and no finished row for it, or
  //               the signed read failed (server unreachable, an error answer). The copy is kept as it is and handed to the
  //               screens marked `notRefreshed`.
  // [R2] A copy cancelled here keeps `cancelled` against a live row only when the chain says so (below); it takes the row's count.
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [unconfirmed, setUnconfirmed] = useState<ReadonlySet<string>>(() => new Set<string>())
  // The same set as `settled`, for the async flows below (a timer, an awaited read) that must see it as it is now.
  const settledRef = useRef<Set<string>>(new Set())
  const settle = useCallback((wallet: string, hashes: Iterable<string>) => {
    const keys = [...hashes].map((h) => walletHashKey(wallet, h))
    for (const k of keys) settledRef.current.add(k)
    setSettled((prev) => (keys.every((k) => prev.has(k)) ? prev : new Set([...prev, ...keys])))
  }, [])
  const noteChecked = useCallback((wallet: string, confirmedHashes: Iterable<string>, unconfirmedHashes: Iterable<string>) => {
    const ok = [...confirmedHashes].map((h) => walletHashKey(wallet, h))
    const not = [...unconfirmedHashes].map((h) => walletHashKey(wallet, h))
    setUnconfirmed((prev) => {
      if (ok.every((k) => !prev.has(k)) && not.every((k) => prev.has(k))) return prev // unchanged: no re-render per tick
      const next = new Set(prev)
      for (const k of ok) next.delete(k)
      for (const k of not) next.add(k)
      return next
    })
  }, [])
  // Overwrite copies with their server rows (lib/order-engine/finished-orders.ts). On the signed poll read the fill event still
  // fires once, on a move from a live status into 'filled', as it always did; the public reads pass announceFills=false (see
  // their call sites).
  const applyRows = useCallback((rows: readonly OrderRow[], announceFills = true, keepCancelled?: ReadonlySet<string>) => {
    if (rows.length === 0) return
    setOrders((prev) => {
      const applied = applyServerRows(prev, rows, keepCancelled)
      if (announceFills) for (const f of applied.filled) setLatestEvent({ type: 'order_filled', orderId: f.id, txHash: f.txHash, chainId: f.chainId })
      return applied.orders
    })
  }, [])
  // ── [fix/dca-finished-order-shown-incomplete R2, A115 S-2] "Cancelled" is the chain's fact ─────────────────────────────────
  // confirmCancel marks a copy `cancelled` when the wallet returns the transaction's hash (no receipt), and the keeper never writes
  // `cancelled` back: a copy alone cannot say whether the cancel landed. The executor's own record decides (chain-cancelled.ts,
  // one eth_call per chain through /api/rpc, CANCEL_CHECK_DEADLINE_MS), keyed `${wallet}:${hash}`:
  //   chainAsked     this load's read per copy (at most one per order per load; reset when the wallet's orders are loaded);
  //   chainAnswers   their answers; `cancelled` keeps the copy cancelled against a live row;
  //   trustedCancels copies this tab cancelled, kept cancelled until ONE read OWN_CANCEL_CHAIN_CHECK_MS after the hash (owner
  //                  answer 3), never at the next poll, which could find the transaction still pending;
  //   chainUnknown   the read failed: the server row wins, and the row is labelled as not refreshed (Cancel offered).
  // Owner answer 2: with no read signature (no live row to see) a copy cancelled here and not finished on the server is asked
  // about too; not cancelled on chain, or no answer, and it is shown live again with Cancel.
  // [R6, A115 S-6] The wallet and chain as they are now, for a click whose reads were still out when either changed.
  const walletNowRef = useRef<{ address: string | undefined; chainId: number }>({ address, chainId })
  useEffect(() => { walletNowRef.current = { address, chainId } }, [address, chainId])
  const stillCurrent = useCallback((wallet: string, chain: number) => {
    const now = walletNowRef.current
    return !!now.address && now.address.toLowerCase() === wallet.toLowerCase() && now.chainId === chain
  }, [])
  // [round 3, T3, A115b R2-3] The chain check acts only on the connected wallet's orders. A copy is acted on when the flow's
  // wallet is the one connected now and the copy is not recorded as another wallet's (`order.owner`; the keeper builds the on-chain
  // struct from order_data, so every row carries it; a copy with none came from this wallet's own read). Another wallet's copies
  // can sit in the list after a switch (P-1, not this round): they are never read about, reopened or kept cancelled from here.
  const actsOn = useCallback((wallet: string, o: AutonomousOrder) => {
    const now = walletNowRef.current.address?.toLowerCase()
    if (!now || now !== wallet.toLowerCase()) return false
    const owner = o.order?.owner
    return !owner || owner.toLowerCase() === now
  }, [])
  const isWalletNow = useCallback((wallet: string) => walletNowRef.current.address?.toLowerCase() === wallet.toLowerCase(), [])
  const chainAskedRef = useRef<Map<string, Promise<ChainCancelAnswer>>>(new Map())
  const chainAnswersRef = useRef<Map<string, ChainCancelAnswer>>(new Map())
  const trustedCancelsRef = useRef<Set<string>>(new Set())
  const ownCancelTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const [chainUnknown, setChainUnknown] = useState<ReadonlySet<string>>(() => new Set<string>())
  // The latest committed `orders`, for the async flows below.
  const ordersRef = useRef<AutonomousOrder[]>([])
  useEffect(() => { ordersRef.current = orders }, [orders])
  useEffect(() => {
    const timers = ownCancelTimersRef.current
    return () => { for (const t of timers) clearTimeout(t); timers.clear() }
  }, [])
  const isTrusted = useCallback((wallet: string, hash: string) => trustedCancelsRef.current.has(walletHashKey(wallet, hash)), [])
  /** The hashes whose copies stay `cancelled` against a live row: the chain said cancelled, or this tab's cancel is still trusted. */
  const keepCancelledFor = useCallback((wallet: string): Set<string> => {
    const prefix = `${wallet.toLowerCase()}:`
    const keep = new Set<string>()
    for (const [k, a] of chainAnswersRef.current) if (a === 'cancelled' && k.startsWith(prefix)) keep.add(k.slice(prefix.length))
    for (const k of trustedCancelsRef.current) if (k.startsWith(prefix)) keep.add(k.slice(prefix.length))
    return keep
  }, [])
  /**
   * The chain's answer for each copy. A copy already asked this load gets that answer (a read still in flight is awaited, not
   * repeated); `fresh` (before a cancel review, and a cancel's own read) always reads, and its answer replaces the earlier one.
   */
  const askChain = useCallback(async (wallet: string, all: readonly AutonomousOrder[], fresh = false): Promise<Map<string, ChainCancelAnswer>> => {
    // [round 3, T3] Only the connected wallet's copies are asked about; any other copy gets no answer (and no read).
    const copies = all.filter((o) => actsOn(wallet, o))
    const asked = chainAskedRef.current
    const todo = copies.filter((o) => fresh || !asked.has(walletHashKey(wallet, o.orderHash)))
    if (todo.length > 0) {
      const read = readChainCancelled(todo, { deadlineMs: CANCEL_CHECK_DEADLINE_MS })
      for (const o of todo) asked.set(walletHashKey(wallet, o.orderHash), read.then((m) => m.get(o.orderHash) ?? 'failed'))
    }
    const out = new Map<string, ChainCancelAnswer>()
    for (const o of copies) {
      const key = walletHashKey(wallet, o.orderHash)
      const answer = await (asked.get(key) ?? Promise.resolve<ChainCancelAnswer>('failed'))
      chainAnswersRef.current.set(key, answer)
      out.set(o.orderHash, answer)
    }
    const keys = [...out].map(([h, a]) => [walletHashKey(wallet, h), a] as const)
    setChainUnknown((prev) => {
      if (keys.every(([k, a]) => (a === 'failed') === prev.has(k))) return prev
      const next = new Set(prev)
      for (const [k, a] of keys) { if (a === 'failed') next.add(k); else next.delete(k) }
      return next
    })
    return out
  }, [actsOn])
  /**
   * Copies the chain does not hold cancelled (or could not be asked about), and the server does not hold finished: live again.
   * [round 3, T2] On the screen only: the store keeps the cancelled mark (persistOrderChanges), so the next load asks the chain
   * again, and a cancel that mined later shows Cancelled then.
   */
  const reopen = useCallback((wallet: string, hashes: Iterable<string>) => {
    const open = new Set([...hashes].filter((h) => !settledRef.current.has(walletHashKey(wallet, h)) && !isTrusted(wallet, h)))
    if (open.size === 0) return
    setOrders((prev) => {
      let changed = false
      const next = prev.map((o) => {
        if (o.status !== 'cancelled' || !open.has(o.orderHash) || !actsOn(wallet, o)) return o // [round 3, T3] owner filter
        changed = true
        return { ...o, status: 'active' as AutonomousOrderStatus }
      })
      return changed ? next : prev
    })
  }, [isTrusted, actsOn])
  /** The chain holds these orders cancelled (a check before Cancel): their copies say so. */
  const markCancelled = useCallback((hashes: readonly string[]) => {
    if (hashes.length === 0) return
    const set = new Set(hashes)
    setOrders((prev) => prev.map((o) => (set.has(o.orderHash) && o.status !== 'cancelled' ? { ...o, status: 'cancelled' as AutonomousOrderStatus } : o)))
  }, [])
  /** Copies cancelled here against these live rows: ask the chain (once per load), except a cancel this tab still trusts. */
  const decideCancelled = useCallback(async (wallet: string, copies: readonly AutonomousOrder[], rows: readonly OrderRow[]) => {
    // [round 3, T3] Only the connected wallet's copies.
    const own = copies.filter((o) => actsOn(wallet, o))
    const conflicts = cancelledAgainstLive(own, rows).filter((o) => !isTrusted(wallet, o.orderHash))
    if (conflicts.length > 0) await askChain(wallet, conflicts)
    return keepCancelledFor(wallet)
  }, [askChain, isTrusted, keepCancelledFor, actsOn])
  /**
   * Owner answer 3: a cancel this tab just sent keeps its copy `cancelled` until ONE chain read, OWN_CANCEL_CHAIN_CHECK_MS after
   * the wallet returned the hash. Cancelled there: it stays. Not cancelled, or no answer: live again, Cancel offered (as R2.1),
   * unless the server holds it finished. No further read for it this session (that read is this load's answer).
   */
  const trustOwnCancel = useCallback((wallet: string, copies: readonly AutonomousOrder[]) => {
    const asked = copies.filter((o) => ORDER_HASH_RE.test(o.orderHash))
    if (asked.length === 0) return
    for (const o of asked) trustedCancelsRef.current.add(walletHashKey(wallet, o.orderHash))
    const chainAtCancel = walletNowRef.current.chainId
    const timer = setTimeout(() => {
      ownCancelTimersRef.current.delete(timer)
      // [round 3, T3, A115b R2-3] The wallet or its chain changed since the cancel: this timer does nothing (no read, no reopen).
      // It drops its trust and forgets the earlier answer, so the wallet's own next load or poll asks the chain once: back on the
      // wallet before the minute, a later timer is not needed (the trust still holds until this one fires on that wallet).
      if (!stillCurrent(wallet, chainAtCancel)) {
        for (const o of asked) {
          const key = walletHashKey(wallet, o.orderHash)
          trustedCancelsRef.current.delete(key)
          chainAskedRef.current.delete(key)
          chainAnswersRef.current.delete(key)
        }
        return
      }
      void (async () => {
        const answers = await askChain(wallet, asked, true)
        for (const o of asked) trustedCancelsRef.current.delete(walletHashKey(wallet, o.orderHash))
        reopen(wallet, asked.filter((o) => answers.get(o.orderHash) !== 'cancelled').map((o) => o.orderHash))
      })()
    }, OWN_CANCEL_CHAIN_CHECK_MS)
    ownCancelTimersRef.current.add(timer)
  }, [askChain, reopen, stillCurrent])

  // One check of these copies. The signed by-hash read first, as the poll always made it (it answers live and finished rows
  // alike, and the existing once-per-session read prompt lives there: nothing new is asked). When it comes back empty because the
  // session holds no read signature, the PUBLIC read of finished rows (no signature, no prompt: owner answer 1). Stable (every
  // input is a stable callback; the signed read is taken from its ref at call time), so the poll effect gains no re-run.
  const check = useCallback(async (wallet: string, hashes: string[]) => {
    const signal = { noSignature: false }
    const failed = new Set<string>()
    let signedRows: OrderRow[] = []
    try {
      signedRows = (await withReadAuthRef.current(() => {
        failed.clear()
        return fetchActiveOrders(wallet, hashes, () => lowerReadAuthDenied(wallet), (chunk) => { for (const h of chunk) failed.add(h) })
      }, () => { signal.noSignature = true })) ?? []
    } catch {
      for (const h of hashes) failed.add(h) // no signed answer this time
    }
    // [round 3, T3] The wallet changed while the read was out: its answer is not applied to the list the new wallet sees.
    if (!isWalletNow(wallet)) return
    // [R2] A copy cancelled here facing a live row keeps `cancelled` only when the chain says so.
    const keep = await decideCancelled(wallet, ordersRef.current, signedRows)
    if (!isWalletNow(wallet)) return
    applyRows(signedRows, true, keep)
    const seen = new Set(signedRows.map((r) => r.order_hash))
    const finished = signedRows.filter((r) => isServerFinished(r.status as string)).map((r) => r.order_hash)
    const notConfirmed: string[] = []
    if (signal.noSignature) {
      const rest = hashes.filter((h) => !seen.has(h))
      const pub = await fetchFinishedOrders(wallet, rest)
      if (!isWalletNow(wallet)) return // [round 3, T3]
      // Silent: this read cannot tell a fill made a moment ago from one made weeks ago (it never sees a live row), so it does not
      // replay "DCA complete!", its sound or its trade record for a copy that missed its fill.
      applyRows(pub.rows, false)
      const pubFinished = new Set(pub.rows.map((r) => r.order_hash))
      finished.push(...pubFinished)
      notConfirmed.push(...rest.filter((h) => !pubFinished.has(h)))
      // [R2, owner answer 2] No live row can be seen here: a copy cancelled here that the server does not hold finished is asked
      // about on the chain (once per load); not cancelled there, or no answer, and it is shown live again, with Cancel.
      const open = ordersRef.current.filter(
        (o) => o.status === 'cancelled' && rest.includes(o.orderHash) && !pubFinished.has(o.orderHash) && !isTrusted(wallet, o.orderHash) &&
          actsOn(wallet, o), // [round 3, T3] only the connected wallet's copies
      )
      if (open.length > 0) {
        const answers = await askChain(wallet, open)
        reopen(wallet, open.filter((o) => answers.get(o.orderHash) !== 'cancelled').map((o) => o.orderHash))
      }
    } else {
      notConfirmed.push(...[...failed].filter((h) => !seen.has(h)))
    }
    settle(wallet, finished)
    const nc = new Set(notConfirmed)
    noteChecked(wallet, hashes.filter((h) => !nc.has(h)), nc)
  }, [applyRows, settle, noteChecked, lowerReadAuthDenied, decideCancelled, askChain, reopen, isTrusted, actsOn, isWalletNow])
  // [fix/dca-finished-order-shown-incomplete R5, A115 S-5] One pre-cancel check (server + chain, each at most
  // CANCEL_CHECK_DEADLINE_MS) at a time. `cancelChecking` names what is being checked (an order id, or 'all' for Cancel All) so
  // the control that was clicked can show itself busy; any Cancel / Cancel All click while a check is in flight is ignored.
  const cancelCheckRef = useRef<string | null>(null)
  const [cancelChecking, setCancelChecking] = useState<string | null>(null)
  const beginCancelCheck = useCallback((key: string): boolean => {
    if (cancelCheckRef.current !== null) return false
    cancelCheckRef.current = key
    setCancelChecking(key)
    return true
  }, [])
  const endCancelCheck = useCallback(() => {
    cancelCheckRef.current = null
    setCancelChecking(null)
  }, [])
  // Item 3: the read Cancel and Cancel All make first. Public (no signature, no prompt); returns the rows the server holds as
  // finished among these copies, already applied to them. No answer = [] (the caller goes on as it always did). Silent: the
  // click is told there was nothing to cancel (one message, not a fill toast as well).
  const refreshFinished = useCallback(async (wallet: string, copies: readonly AutonomousOrder[]): Promise<OrderRow[]> => {
    const hashes = copies.map((o) => o.orderHash).filter((h) => ORDER_HASH_RE.test(h))
    if (hashes.length === 0) return []
    // [R5] At most CANCEL_CHECK_DEADLINE_MS: a slow or silent server is no answer, and the review opens as it always did.
    const answer = await withDeadline(fetchFinishedOrders(wallet, hashes), CANCEL_CHECK_DEADLINE_MS)
    if (answer === 'timeout') return []
    const { rows } = answer
    if (rows.length === 0) return []
    applyRows(rows, false)
    settle(wallet, rows.map((r) => r.order_hash))
    noteChecked(wallet, rows.map((r) => r.order_hash), [])
    return rows
  }, [applyRows, settle, noteChecked])

  // [P213/FULL-M-06] Local session nonce tracking. Two orders created before
  // wagmi re-fetches `nonces(user)` would otherwise read the same on-chain
  // value and produce a colliding nonce (the second order unexecutable).
  // `localNonceRef` remembers the highest nonce issued this session;
  // `creatingRef` is a mutex that serialises createOrder calls.
  const localNonceRef = useRef<bigint | null>(null)
  const creatingRef = useRef(false)

  // [SPRINT-9U U2 / 9R defense] Discard a pending review on chain/account switch — never sign an
  // order reviewed under chain/account A while connected as B. Ref comparison fires only on a change.
  // [CANCEL-REVIEW] The same invalidation applies to a frozen cancel/invalidate plan.
  const prevOrderChainRef = useRef(chainId)
  useEffect(() => {
    if (prevOrderChainRef.current !== chainId) {
      setPendingOrder(null)
      setPendingCancel(null)
    }
    prevOrderChainRef.current = chainId
  }, [chainId])
  const prevOrderAddrRef = useRef(address)
  useEffect(() => {
    const prev = prevOrderAddrRef.current
    if ((prev && address && prev !== address) || (prev && !address)) {
      setPendingOrder(null)
      setPendingCancel(null)
    }
    prevOrderAddrRef.current = address
  }, [address])

  // ── Read current nonce + invalidated nonce from contract ──
  const { data: currentNonce, refetch: refetchNonce } = useReadContract({
    address: orderExecutor ?? undefined,
    abi: ORDER_EXECUTOR_ABI,
    functionName: 'nonces',
    args: address ? [address] : undefined,
    query: { enabled: !!address && !!orderExecutor }, // fail-closed: no executor on this chain → no read
  })
  const { data: currentInvalidatedNonce } = useReadContract({
    address: orderExecutor ?? undefined,
    abi: ORDER_EXECUTOR_ABI,
    functionName: 'invalidatedNonces',
    args: address ? [address] : undefined,
    query: { enabled: !!address && !!orderExecutor },
  })

  // ── Load orders on mount / wallet change ───────────────
  useEffect(() => {
    // Reset the persist guard so the new wallet's load can't be pre-empted by
    // a stale save, and so a disconnected → connected transition reloads.
    hasLoadedRef.current = false

    if (!address) {
      setOrders([])
      setIsLoading(false)
      return
    }

    // Derive this wallet's AES-GCM key before any secure read/write.
    initSecureStorage(address)
    // [R2] A new load: each copy may be asked about on the chain once again.
    chainAskedRef.current = new Map()

    let cancelled = false

    void (async () => {
      // 1. Local (encrypted) cache — decrypt + filter to this wallet.
      // [round 3, T1.2] One copy per order: a store that already holds two copies of one hash is read as one (healDuplicateCopies).
      const { copies: local, healed } = healDuplicateCopies((await loadOrders()).filter(o =>
        o.order?.owner?.toLowerCase() === address.toLowerCase(),
      ))
      if (cancelled) return
      // [R1] What this instance read: the save effect writes only what differs from it. A healed order is left out of the record,
      // so the save effect writes its one copy back, and persistOrderChanges replaces every stored copy of that hash with it.
      storedByKeyRef.current = new Map(local.filter(o => !healed.has(orderStoreKey(o))).map(o => [orderStoreKey(o), storedJson(o)]))

      // Merge-guard: if another effect (e.g. a realtime event) already
      // populated state during the await, append local-only orders instead of
      // clobbering it. [round 3, T1] By order (hash), not id.
      setOrders(prev => {
        if (prev.length === 0) return local
        const seen = new Set(prev.map(orderStoreKey))
        return [...prev, ...local.filter(o => !seen.has(orderStoreKey(o)))]
      })
      // Loading is done — allow the save effect to persist subsequent changes.
      hasLoadedRef.current = true

      // 2. Refresh from Supabase (authoritative source).
      try {
        // [W6-M-01] May prompt for the one-per-session read signature.
        const rows = await withReadAuthRef.current(() => fetchUserOrders(address, () => lowerReadAuthDenied(address)))
        if (cancelled) return
        if (rows.length > 0) {
          const dismissed = getDismissedOrderIds()
          const remote = rows.map(rowToOrder).filter(o => !dismissed.includes(o.id))
          // [fix/dca-finished-order-shown-incomplete R2] A copy cancelled here keeps `cancelled` while its row is still live only
          // when the chain says it is cancelled (one read per order per load, 4 s). The copies as stored and as now held.
          const keep = await decideCancelled(address, [...local, ...ordersRef.current], rows)
          if (cancelled) return
          setOrders(prev => keepCancelledCopies(prev, remote, keep))
          // [fix/dca-finished-order-shown-incomplete] These rows came from the server: the finished ones need no further check.
          settle(address, rows.filter(r => isServerFinished(r.status as string)).map(r => r.order_hash))
          noteChecked(address, rows.map(r => r.order_hash), [])
        }
      } catch {
        /* keep the local cache on network error */
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    })()

    return () => { cancelled = true }
  }, [address, lowerReadAuthDenied, settle, noteChecked, decideCancelled])

  // ── Save on change (including clearing when empty) ─────
  useEffect(() => {
    // [P200] Skip until the async load has populated state — otherwise the
    // initial empty array would overwrite the encrypted store.
    if (!hasLoadedRef.current) return
    // [R1] Only this instance's changes, by order (round 3: its hash): the copies that differ from what it last read or wrote, and
    // the orders it removed. A copy missing from `orders` that this instance did not remove stays in the store.
    const record = storedByKeyRef.current
    const upserts: AutonomousOrder[] = []
    for (const o of orders) {
      const k = orderStoreKey(o)
      const json = storedJson(o)
      if (record.get(k) === json) continue
      record.set(k, json)
      upserts.push(o)
    }
    const removals = [...removedKeysRef.current]
    removedKeysRef.current.clear()
    for (const k of removals) record.delete(k)
    void persistOrderChanges({ upserts, removals })
  }, [orders])

  // ── [P213/FULL-M-06] Reset session nonce tracking on account change ──
  // A new (or disconnected) wallet starts fresh from its own on-chain nonce —
  // never carry over the previous account's local high-water mark.
  useEffect(() => {
    localNonceRef.current = null
  }, [address])

  // [P213/FULL-M-06] Next nonce for an order: max(on-chain, local+1). Defers to
  // the on-chain value when it's higher (another session/device advanced it),
  // otherwise increments the local high-water mark so rapid sequential creates
  // never collide before wagmi re-fetches.
  const getNextNonce = useCallback((): bigint => {
    const onChainNonce = currentNonce !== undefined ? BigInt(currentNonce.toString()) : 0n
    const localNonce = localNonceRef.current
    const next = localNonce !== null
      ? (localNonce + 1n > onChainNonce ? localNonce + 1n : onChainNonce)
      : onChainNonce
    localNonceRef.current = next
    return next
  }, [currentNonce])

  // ── Poll the orders the server has not settled ─────────
  // [BUGFIX] Compute outside useEffect to avoid inline .filter() in deps
  // [fix/user-ip-privacy A76 S-6] The poll asks the server for THESE orders, by hash (fetchActiveOrders) — not for
  // the wallet's 50 newest rows. A stable, sorted key so the effect restarts only when the tracked set changes.
  // [fix/dca-finished-order-shown-incomplete] It used to track only copies the browser held as live, so a copy that went
  // wrong (the owner's local Cancel on an order the keeper had finished) was never asked about again. It now tracks, until the
  // server says finished, the live copies and the copies cancelled here (confirmCancel writes `cancelled` without the server).
  // `filled` and `expired` are only ever written from a server row, and no status leaves either; a local `error` is a submission
  // that failed here (the server may hold no row for it), not asked about, as before.
  // The fields the poll applies are unchanged ([fix/user-ip-privacy]: every field the old realtime socket pushed, not only
  // on a status change), now in applyServerRows (lib/order-engine/finished-orders.ts).
  const trackedHashesKey = address
    ? orders
      .filter(o => o.status === 'active' || o.status === 'executing' || o.status === 'partially_filled' || o.status === 'cancelled')
      .map(o => o.orderHash)
      .filter(h => ORDER_HASH_RE.test(h) && !settled.has(walletHashKey(address, h)))
      .sort()
      .join(',')
    : ''
  useEffect(() => {
    if (!address) return
    const trackedHashes = trackedHashesKey ? trackedHashesKey.split(',') : []

    if (trackedHashes.length === 0) {
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
      return
    }

    async function pollStatus() {
      if (!address) return
      try {
        // [W6-M-01] Uses the cached session signature; signs once if missing (the existing prompt: nothing new is asked).
        await check(address, trackedHashes)
      } catch { /* retry next tick */ }
    }

    pollStatus()
    pollRef.current = setInterval(pollStatus, ORDER_POLL_INTERVAL_MS)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [address, trackedHashesKey, check])

  // ── [SPRINT-9U U2] Create order = Phase A: build + FREEZE for review (NO signature here) ────────
  const createOrder = useCallback(async (config: CreateOrderConfig) => {
    if (!address) throw new Error('Wallet not connected')

    // [CHORE-DCA-PRELAUNCH-FIXES Fix 1] Pre-sign floor guard. Reject BEFORE freezing for
    // review / signing / persisting when the per-execution amount is below the contract's
    // MIN_ORDER_AMOUNT, so the user is never asked to spend an EIP-712 signature on an order
    // the contract will revert (DCAChunkTooSmall / OrderTooSmall). DCA divides per chunk via
    // the SAME default the signed struct uses (dcaTotal ?? 1) ⇒ non-DCA reduces to amountIn.
    const perExecution = BigInt(config.amountIn) / BigInt(config.dcaTotal ?? 1)
    if (perExecution < MIN_ORDER_AMOUNT) {
      const isDca = (config.dcaTotal ?? 1) > 1
      // [fix/dca-min-buy-copy] Human/USD-readable copy instead of raw base units — the SAME
      // formatter DCAPanel's inline warning uses, so the toast and the inline hint never drift.
      // [FIX-CBETH-DIRECT-FEED-AND-APPROX-SCOPE] The LIVE price the caller priced the form with —
      // NOT `APPROX_PRICES`. The table is a hand-edited constant that read ETH at 3500 against a
      // live ~1912 (INC-2026-08-07-001 §2), so every "~$…" figure in this floor copy was ~83% high;
      // absent a live price the copy states the floor in token units instead of fabricating USD.
      const priceUsd = config.priceInUsd ?? null
      const error = isDca
        ? formatMinBuyMessage({
            minBuyRaw: MIN_ORDER_AMOUNT,
            decimals: config.tokenIn.decimals,
            symbol: config.tokenIn.symbol,
            totalRaw: BigInt(config.amountIn),
            requestedBuys: config.dcaTotal ?? 1,
            priceUsd,
          }).text
        : `Order amount must be at least ${formatMinBuyUnit(MIN_ORDER_AMOUNT, config.tokenIn.decimals, config.tokenIn.symbol, priceUsd)}. The on-chain minimum.`
      setLatestEvent({
        type: 'order_error',
        orderId: crypto.randomUUID(),
        error,
      })
      return
    }

    // [CHORE-DCA-WETH-INPUT] Defense-in-depth: a conditional order's tokenIn (spend token)
    // must be an ERC-20 — the OrderExecutor pulls it via a DIRECT ERC-20 allowance/transferFrom
    // to the executor (NOT Permit2; see useOrderApproval), which the native-ETH sentinel can't
    // satisfy (the contract would revert, wasting an EIP-712
    // signature). The UI hides native ETH from the DCA INPUT selector, but resolve the
    // sentinel here too (chain-aware WETH, never hardcoded) so it can NEVER reach the signed
    // struct.
    //
    // [fix/dca-native-out-signs-weth] tokenOut is left untouched HERE, and that is deliberate: the
    // sentence that used to stand in this spot — "native ETH is a valid OUTPUT (contract unwraps)"
    // — was false, and it is the belief that shipped an unexecutable order. The executor snapshots
    // `IERC20(order.tokenOut).balanceOf(address(this))` unconditionally before the swap
    // (TeraSwapOrderExecutorV3.sol:567) and re-reads it after (:579); the native sentinel has no
    // code on any chain, so that read reverts and EVERY fill reverts with it. Its unwrap branch
    // (:593) is keyed on `order.tokenOut == WETH`, i.e. only the WRAPPED address ever reaches the
    // native-ETH delivery path. The resolution therefore happens ONCE, upstream, at DCAPanel's
    // `tokenOut` memo (lib/chains/tokens.ts::resolveSignableToken), so the address the user is
    // shown and the address that is signed are the same value and cannot drift. Resolving it a
    // second time here would re-create exactly that drift — a struct saying one thing and a panel
    // saying another — which is the failure this fix removes, not a belt to add.
    const tokenInAddress = config.tokenIn.address.toLowerCase() === NATIVE_ETH.toLowerCase()
      ? getWrappedNative(chainId)
      : (config.tokenIn.address as `0x${string}`)

    // [P213/FULL-M-06] Session-tracked nonce (max of on-chain and local+1)
    // instead of the raw wagmi read, so rapid sequential creates don't collide.
    const nonce = getNextNonce()
    const expiry = BigInt(Math.floor(Date.now() / 1000) + config.expirySeconds)

    // [SPRINT-V3-P2] v3 signing requires BOTH the caller opting in (config.maxSlippageBps set —
    // DCAPanel only does this after deriving a real absolute min) AND the connected chain actually
    // having a v3 executor configured. Either missing ⇒ fall back to the v2 struct, unchanged.
    const signV3 = config.maxSlippageBps !== undefined && orderExecutorV3 !== null

    // Build on-chain order struct
    const order: OnChainOrder = {
      owner: address,
      tokenIn: tokenInAddress,
      tokenOut: config.tokenOut.address as `0x${string}`,
      amountIn: BigInt(config.amountIn),
      minAmountOut: BigInt(config.minAmountOut),
      ...(signV3 ? { maxSlippageBps: config.maxSlippageBps } : {}),
      orderType: config.orderType,
      condition: config.condition,
      targetPrice: BigInt(config.targetPrice),
      priceFeed: config.priceFeed as `0x${string}`,
      expiry,
      nonce,
      router: config.router as `0x${string}`,
      routerDataHash: config.routerDataHash ?? '0x0000000000000000000000000000000000000000000000000000000000000000' as `0x${string}`,  // [C-01] — ZeroHash for DCA (calldata varies per execution)
      dcaInterval: BigInt(config.dcaInterval ?? 0),
      // [BUGFIX] Default to 1 (not 0) to match API default — prevents order hash mismatch
      dcaTotal: BigInt(config.dcaTotal ?? 1),
    }

    // Compute bytes32 orderHash client-side (matches contract's getOrderHash — no RPC needed)
    const computedHash = computeOrderHash(order)

    // [SPRINT-9U U2] FREEZE for review — confirmOrder signs THIS exact struct 1:1 (no rebuild).
    // Re-calling createOrder (a re-config / re-quote) overwrites the frozen order → re-review.
    setPendingOrder({ order, config, computedHash, chainId, account: address })
  }, [address, chainId, getNextNonce, setLatestEvent])

  // ── [SPRINT-9U U2] Phase B: sign the FROZEN order + submit (reachable ONLY via the review modal) ──
  const confirmOrder = useCallback(async () => {
    const p = pendingOrder
    if (!p || !address) return
    // [9R defense] Reject a review built under a different chain/account than the one now connected.
    // The reset effects also clear it; this holds the invariant synchronously, independent of timing.
    if (p.chainId !== chainId || p.account.toLowerCase() !== address.toLowerCase()) {
      setPendingOrder(null)
      return
    }
    // [SPRINT-9U audit] Freshness: don't sign an order whose expiry already passed while the review
    // sat open (it could never trigger). Fail-safe → discard + surface an error so the user recreates.
    if (Number(p.order.expiry) <= Math.floor(Date.now() / 1000)) {
      setPendingOrder(null)
      setLatestEvent({ type: 'order_error', orderId: crypto.randomUUID(), error: 'Order expired before signing: please recreate it.' })
      return
    }
    // [SPRINT-V3-P2] order.maxSlippageBps defined ⇒ this order was built for v3 (createOrder
    // already gated that on orderExecutorV3 !== null) — everything below branches on it: the
    // precondition, the domain (version "3") and the typed-data schema, so a v3 order can never
    // verify against v2 and vice-versa. v2 orders take the exact path they always have.
    const isV3Order = p.order.maxSlippageBps !== undefined
    // [CHORE-ORDER-EXEC-PREP A] Fail-closed: never sign an order on a chain with no OrderExecutor
    // (e.g. Base before its executor — the same address is the FeeCollector there, not an executor).
    // [feat/arbitrum-dca-gates — third gate] "No OrderExecutor" means the executor THIS order will
    // be signed against, resolved from the order's own version through resolveSigningExecutor —
    // the single source of truth the pre-sign approval spender already uses (useOrderApproval), so
    // the contract that was approved and the contract that is signed for cannot diverge here. The
    // old `!orderExecutor` (v2) precondition was vestigial on Base (v2 and v3 both exist, and the
    // domain below is chosen by version, not by v2) and wrong on Arbitrum One (v3-only): it refused
    // every v3 DCA after the approval had already gone to the v3 executor. A chain with no executor
    // for this order's version is still refused, with the same message as before.
    if (!resolveSigningExecutor(chainId, isV3Order)) {
      setPendingOrder(null)
      setLatestEvent({ type: 'order_error', orderId: crypto.randomUUID(), error: `Conditional orders are not yet available on chain ${chainId}.` })
      return
    }
    if (creatingRef.current) return
    creatingRef.current = true
    setPendingOrder(null) // consume the review
    setIsSubmitting(true)

    const { order, config, computedHash } = p
    const orderId = crypto.randomUUID()
    const typeLabel = config.orderType === OrderType.LIMIT ? 'limit'
      : config.orderType === OrderType.STOP_LOSS ? 'stop_loss' : 'dca'

    // [CHORE-DCA-WETH-INPUT] If createOrder remapped a native-ETH input to WETH, the signed
    // struct + persisted token_in already hold the WETH address. Derive the matching display
    // symbol/decimals from the per-chain catalog so the stored/in-memory metadata doesn't keep
    // labelling a WETH address as "ETH". Reachable for limit/stop_loss (whose panels still offer
    // native ETH as input); the order-build guard rewrites it for all conditional types.
    const tokenInRemapped = order.tokenIn.toLowerCase() !== config.tokenIn.address.toLowerCase()
    const resolvedTokenIn = tokenInRemapped ? findChainToken(order.tokenIn, p.chainId) : undefined
    const tokenInSymbol = resolvedTokenIn?.symbol ?? config.tokenIn.symbol
    const tokenInDecimals = resolvedTokenIn?.decimals ?? config.tokenIn.decimals

    const newOrder: AutonomousOrder = {
      id: orderId,
      orderHash: computedHash,
      order,
      signature: '',
      status: 'signing',
      // [CHORE-DCA-POSITIONS-DASHBOARD] Stamp the chain it's signed under (= connected chain) so the
      // optimistic record drives BaseScan links/logos before the Supabase round-trip.
      chainId,
      orderType: config.orderType,
      tokenInSymbol,
      tokenInDecimals,
      tokenOutSymbol: config.tokenOut.symbol,
      tokenOutDecimals: config.tokenOut.decimals,
      dcaExecuted: 0,
      dcaTotal: config.dcaTotal ?? 0,
      floorTier: config.floorAck?.tier ?? null,
      createdAt: Date.now(),
      executedAt: null,
      expiresAt: Number(order.expiry) * 1000,
      error: null,
      amountOut: null,
      txHash: null,
    }

    setOrders(prev => [newOrder, ...prev])

    try {
      // [CHORE-ORDER-API-CHAIN-AWARE] Single load-bearing value: the chainId this order is SIGNED
      // under. p.chainId === chainId is already asserted synchronously by the guard above (the
      // p.chainId !== chainId check that clears the review), so the connected chain and the frozen
      // plan's chain are identical here. Using ONE const for BOTH the signing domain AND the POSTed
      // chainId makes the sent == signed invariant explicit — a future refactor cannot let them
      // diverge.
      const signedChainId = chainId
      // [CHORE-ORDER-EXEC-PREP A] EIP-712 domain via the per-chain resolver, chosen by the order's
      // version (isV3Order above): v3 ⇒ version "3" + the v3 typed-data schema, v2 ⇒ the path it
      // always had (getOrderExecutorDomain, ORDER_EIP712_TYPES). Mainnet (chainId 1) is byte-identical
      // to the previous inline domain; it throws on a chain with no executor for this version — but
      // the fail-closed guard above already returned for that case, so this is reached only when valid.
      const domain = isV3Order ? getOrderExecutorV3Domain(signedChainId) : getOrderExecutorDomain(signedChainId)

      // Sign the FROZEN order
      const signature = await signTypedDataAsync({
        domain,
        types: isV3Order ? ORDER_V3_EIP712_TYPES : ORDER_EIP712_TYPES,
        primaryType: 'Order',
        message: isV3Order
          ? {
              owner: order.owner,
              tokenIn: order.tokenIn,
              tokenOut: order.tokenOut,
              amountIn: order.amountIn,
              minAmountOut: order.minAmountOut,
              maxSlippageBps: order.maxSlippageBps!,
              orderType: order.orderType,
              condition: order.condition,
              targetPrice: order.targetPrice,
              priceFeed: order.priceFeed,
              expiry: order.expiry,
              nonce: order.nonce,
              router: order.router,
              routerDataHash: order.routerDataHash,
              dcaInterval: order.dcaInterval,
              dcaTotal: order.dcaTotal,
            }
          : {
              owner: order.owner,
              tokenIn: order.tokenIn,
              tokenOut: order.tokenOut,
              amountIn: order.amountIn,
              minAmountOut: order.minAmountOut,
              orderType: order.orderType,
              condition: order.condition,
              targetPrice: order.targetPrice,
              priceFeed: order.priceFeed,
              expiry: order.expiry,
              nonce: order.nonce,
              router: order.router,
              routerDataHash: order.routerDataHash,  // [C-01]
              dcaInterval: order.dcaInterval,
              dcaTotal: order.dcaTotal,
            },
      })

      // Submit to Supabase
      const row = await createOrderInSupabase({
        wallet: address,
        // [CHORE-ORDER-API-CHAIN-AWARE] = the chainId used to build the signing domain above; the
        // backend reuses getOrderExecutorDomain(this) for byte-identical recovery (sent == signed).
        chainId: signedChainId,
        orderHash: computedHash, // Real bytes32 hash from contract's getOrderHash
        orderType: typeLabel,
        // [CHORE-DCA-WETH-INPUT] Persist EXACTLY what was signed/hashed (order.tokenIn), not
        // config.tokenIn.address — if a native-ETH sentinel was resolved to WETH above, the
        // stored row must match the signed struct (the orderHash binds order.tokenIn), else the
        // DB row and the on-chain order would disagree. Mirrors [CHORE-DCA-PRELAUNCH-FIXES Fix 2].
        tokenIn: order.tokenIn,
        tokenOut: config.tokenOut.address,
        amountIn: config.amountIn,
        minAmountOut: config.minAmountOut,
        targetPrice: config.targetPrice,
        priceFeed: config.priceFeed,
        priceCondition: config.condition === PriceCondition.ABOVE ? 'above' : 'below',
        expiry: new Date(Number(order.expiry) * 1000),
        nonce: Number(order.nonce),
        router: config.router,
        // [CHORE-DCA-PRELAUNCH-FIXES Fix 2] Persist EXACTLY what was signed — the frozen
        // struct is canonical (the orderHash binds it). Use the struct's dca values (which
        // already applied the 0n/1n defaults) instead of re-deriving a different `?? null`
        // default here, so the stored row can't disagree with the signed struct.
        dcaInterval: Number(order.dcaInterval),
        dcaTotal: Number(order.dcaTotal),
        signature,
        orderData: {
          owner: order.owner,
          tokenIn: order.tokenIn,
          tokenOut: order.tokenOut,
          amountIn: order.amountIn.toString(),
          minAmountOut: order.minAmountOut.toString(),
          // [SPRINT-V3-P2] Persisted ONLY for a v3 order — its presence in the stored order_data
          // JSON is what the keeper uses to route v2 vs v3 (dual-executor migration, commit 4).
          ...(order.maxSlippageBps !== undefined ? { maxSlippageBps: order.maxSlippageBps } : {}),
          orderType: order.orderType,
          condition: order.condition,
          targetPrice: order.targetPrice.toString(),
          priceFeed: order.priceFeed,
          expiry: order.expiry.toString(),
          nonce: order.nonce.toString(),
          router: order.router,
          routerDataHash: order.routerDataHash,  // [C-01]
          // [SPRINT-P1B / ADR-014 (a)] The FULL pinned calldata for a non-DCA v3 order. The keeper
          // replays these bytes VERBATIM at trigger — it never rebuilds a route, because the
          // contract requires keccak256(routerData) == routerDataHash (V3:465). Absent for DCA,
          // whose calldata is keeper-built per chunk against the ZeroHash bypass.
          ...(config.routerData !== undefined ? { routerData: config.routerData } : {}),
          dcaInterval: order.dcaInterval.toString(),
          dcaTotal: order.dcaTotal.toString(),
        },
        tokenInSymbol,
        tokenOutSymbol: config.tokenOut.symbol,
        tokenInDecimals,
        tokenOutDecimals: config.tokenOut.decimals,
        // [SPRINT-V3-P2] The route uses THIS top-level field (not orderData.maxSlippageBps) to
        // decide the v2/v3 verification path — must match order.maxSlippageBps exactly (the M-07
        // cross-check above already asserts orderData.maxSlippageBps === this value).
        maxSlippageBps: order.maxSlippageBps,
        // [SPRINT-P1B] Send the SIGNED hash so the server recovers against it. Without this the
        // server falls back to ZeroHash and a pinned-route order 400s on "Signature mismatch".
        routerDataHash: order.routerDataHash,
        // [FEAT-DCA-FLOOR-TIERS] Evidence of consent; the server re-classifies and decides.
        ...(config.floorAck ? { floorAck: config.floorAck } : {}),
      })

      const orderHash = row?.order_hash ?? computedHash

      // [P213/FULL-M-06] Sync the on-chain nonce now that this order consumed
      // one, so the next on-chain comparison reflects the advance.
      refetchNonce().catch(() => {})

      setOrders(prev => prev.map(o =>
        o.id === orderId
          ? { ...o, orderHash, signature, status: 'active' as AutonomousOrderStatus }
          : o
      ))

      setLatestEvent({ type: 'order_created', orderId, orderHash })
    } catch (err) {
      const errorMsg = err instanceof Error
        ? (err.message.toLowerCase().includes('user rejected')
            ? 'Signature rejected in wallet.'
            : err.message.slice(0, 120))
        : 'Unknown error'

      setOrders(prev => prev.map(o =>
        o.id === orderId
          ? { ...o, status: 'error' as AutonomousOrderStatus, error: errorMsg }
          : o
      ))
      setLatestEvent({ type: 'order_error', orderId, error: errorMsg })
    } finally {
      setIsSubmitting(false)
      creatingRef.current = false // [P213] release the create mutex
    }
  }, [pendingOrder, address, chainId, signTypedDataAsync, refetchNonce])

  // [SPRINT-9U U2] Cancel a pending review without signing (modal "Cancel").
  const clearPendingOrder = useCallback(() => setPendingOrder(null), [])

  // ── [CANCEL-REVIEW] Cancel order = Phase A: FREEZE the cancel plan for review (NO tx/signature) ──
  const cancelOrder = useCallback(async (orderId: string) => {
    if (!address) return
    const order = orders.find(o => o.id === orderId)
    if (!order) return

    // [fix/dca-finished-order-shown-incomplete] Item 3: before any review, signature, chain switch or transaction, ask the
    // server about THIS order (the public read of finished rows: no signature). Finished there: nothing is asked or sent,
    // the row takes the server's status and count, and the screen says so (the owner's sentence). No answer, or not
    // finished: the review opens as it always did (owner answer 2026-12-04).
    // [R2] The chain is asked at the same time: an order its executor holds as cancelled gets no review and no transaction either.
    // [R5] Both reads are bounded (4 s); a click while a check is in flight is ignored.
    if (!beginCancelCheck(orderId)) return
    const [finished, onChain] = await Promise.all([refreshFinished(address, [order]), askChain(address, [order], true)])
      .finally(endCancelCheck)
    // [R6, A115 S-6] The wallet or its chain changed while the reads were out: this click was the old one's; nothing opens.
    if (!stillCurrent(address, chainId)) return
    if (finished.length > 0) {
      setLatestEvent({ type: 'order_already_finished', orderId, message: alreadyFinishedMessage(finished.map(r => r.status as string)) })
      return
    }
    if (onChain.get(order.orderHash) === 'cancelled') {
      markCancelled([order.orderHash])
      setLatestEvent({ type: 'order_already_finished', orderId, message: alreadyFinishedMessage(['cancelled']) })
      return
    }

    // [fix/cross-chain-order-cancel] THE RULE: cancel resolves its executor + domain from the
    // ORDER's own chain, never the wallet's active one. `orders` is fetched per-wallet
    // (fetchUserOrders(address)), not per-chain, so a Base order and an Arbitrum order sit side by
    // side in the same list while the wallet is connected to only one chain at a time — without
    // this guard, cancelling a Base order while connected to Arbitrum would send its struct to the
    // Arbitrum V3 (msg.sender == owner still passes there; an irrelevant hash gets marked) and the
    // Supabase row would flip regardless (feedback doc: "the third gate", cross-chain cancel
    // concern). Request a chain switch; if it fails or is refused, refuse the cancel by name —
    // NEVER fall through and freeze a plan under the wrong chain.
    const orderChainId = order.chainId ?? DEFAULT_CHAIN_ID
    if (orderChainId !== chainId) {
      const chainName = getChainName(orderChainId)
      try {
        await switchChainAsync({ chainId: orderChainId })
      } catch {
        setLatestEvent({
          type: 'order_error',
          orderId,
          error: `This order is on ${chainName}: switch your wallet to ${chainName} to cancel it.`,
        })
        return
      }
      // The switch succeeded, but every value this closure captured (chainId, orderExecutorV3) was
      // read from the render THIS callback closed over — stale for the chain we just switched to.
      // Re-deriving them inline here risks exactly the kind of divergence this fix closes, so bail
      // instead: the chain-change reset effect clears any pending review, wagmi's chainId updates on
      // the next render, and a second click re-runs this same guard, which now falls straight through.
      setLatestEvent({
        type: 'order_error',
        orderId,
        error: `Switched to ${chainName}: click Cancel again to continue.`,
      })
      return
    }

    // [SPRINT-V3-P2 -> SPRINT-V3-P3] v3 cancel is now wired (below), targeting the v3
    // executor+ABI so the on-chain cancelOrder() hash matches what was actually signed. The
    // refuse-guard STAYS for a chain whose v3 address is null: without a real v3 contract to
    // send the tx to, sending a v3 order's struct to v2's cancelOrder would compute the WRONG
    // hash (different typehash) and either no-op or, worse, leave the Supabase row marked
    // cancelled while the real (elsewhere-configured) v3 order stays live on-chain.
    const isV3 = order.order.maxSlippageBps !== undefined
    if (isV3 && !orderExecutorV3) {
      setLatestEvent({
        type: 'order_error',
        orderId,
        error: `v3 conditional orders are not yet available on chain ${chainId}. This order cannot be cancelled here.`,
      })
      return
    }

    try {
      // Reconstruct the order struct with proper BigInt types (may be strings from localStorage).
      // This FROZEN struct is the exact cancelOrder() tx argument confirmCancel sends 1:1 — the
      // review modal renders from it, so modal == executed payload.
      const orderStruct = buildOrderStructForCancel(order, isV3)

      // Re-calling cancelOrder overwrites the frozen plan → re-review. chainId is the ACTIVE
      // chain (chain-agnostic — ready for the Base order engine), captured for the confirm-time
      // re-check.
      setPendingCancel({ action: 'cancel', orderId, order, orderStruct, isV3, chainId, account: address })
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message.slice(0, 120) : 'Cancel failed'
      setLatestEvent({ type: 'order_error', orderId, error: errorMsg })
    }
  }, [address, orders, chainId, orderExecutorV3, switchChainAsync, refreshFinished, askChain, markCancelled, beginCancelCheck, endCancelCheck, stillCurrent])

  // ── [CANCEL-REVIEW] Cancel ALL = Phase A: FREEZE the invalidate plan for review (NO tx) ──
  const cancelAllOrders = useCallback(async () => {
    if (!address) return
    const liveCopies = orders.filter(o =>
      o.status === 'active' || o.status === 'executing' || o.status === 'partially_filled'
    )
    // [fix/dca-finished-order-shown-incomplete] Item 3 for Cancel All: the copies the server holds as finished leave the plan
    // (their rows are updated); when none is left, nothing is asked or sent and the screen says why.
    // [R2] So do the copies the chain holds as cancelled, among those this plan could send a transaction for (this chain's).
    // [R5] Both reads are bounded (4 s); a click while a check is in flight is ignored.
    if (!beginCancelCheck('all')) return
    const [finished, onChain] = await Promise.all([
      refreshFinished(address, liveCopies),
      askChain(address, liveCopies.filter(o => (o.chainId ?? DEFAULT_CHAIN_ID) === chainId), true),
    ]).finally(endCancelCheck)
    if (!stillCurrent(address, chainId)) return // [R6, A115 S-6] as in cancelOrder
    const finishedHashes = new Set(finished.map(r => r.order_hash))
    const chainCancelled = liveCopies
      .filter(o => !finishedHashes.has(o.orderHash) && onChain.get(o.orderHash) === 'cancelled')
      .map(o => o.orderHash)
    markCancelled(chainCancelled)
    const gone = new Set([...finishedHashes, ...chainCancelled])
    const activeAll = liveCopies.filter(o => !gone.has(o.orderHash))
    if (activeAll.length === 0 && gone.size > 0) {
      const statuses = [...finished.map(r => r.status as string), ...chainCancelled.map(() => 'cancelled')]
      setLatestEvent({ type: 'order_already_finished', orderId: 'all', message: alreadyFinishedMessage(statuses) })
      return
    }
    // [fix/cross-chain-order-cancel] `orders` spans every chain the wallet has ever created an
    // order on, but the wallet is connected to exactly ONE chain, and a chain switch clears this
    // whole frozen plan (the [9R defense] reset effect) — so a single confirmCancel can only ever
    // execute against one chain's contracts. CHOICE: cancel only the active chain's group and
    // report the rest as skipped, rather than attempting a switch-per-group sequence the
    // freeze/review architecture has no way to run safely inside one confirm (a mid-sequence chain
    // change would blow away the very plan carrying the remaining groups). Never silent partial
    // success — skippedOrders below is what the review modal lists.
    const active = activeAll.filter(o => (o.chainId ?? DEFAULT_CHAIN_ID) === chainId)
    const skippedOrders = activeAll.filter(o => (o.chainId ?? DEFAULT_CHAIN_ID) !== chainId)
    const v2Orders = active.filter(o => o.order.maxSlippageBps === undefined)
    // [SPRINT-V3-P3] Only build a v3 plan when v3 is actually configured for THIS chain — an
    // order shouldn't exist with maxSlippageBps set anywhere else, but never construct a plan
    // this hook has no real contract to execute against.
    const v3Orders = orderExecutorV3 ? active.filter(o => o.order.maxSlippageBps !== undefined) : []
    // [SPRINT-V3-P3] The contract's bitmap check is skipped for DCA (see buildOrderStructForCancel's
    // sibling comment on the type) — split v3 orders so DCA gets individual cancelOrder() calls
    // and everything else gets batched into the bitmap.
    const v3NonDca = v3Orders.filter(o => o.orderType !== OrderType.DCA)
    const v3Dca = v3Orders.filter(o => o.orderType === OrderType.DCA)

    // v2 sequential mass-cancel — unchanged from #299, null when there's nothing v2 to cancel.
    let newNonce: bigint | null = null
    if (v2Orders.length > 0) {
      const nonce = currentNonce !== undefined ? BigInt(currentNonce.toString()) : 0n
      const invalidated = currentInvalidatedNonce !== undefined ? BigInt(currentInvalidatedNonce.toString()) : 0n
      // newNonce must be > invalidatedNonces[user] AND should cover all current v2 orders.
      // FROZEN here — confirmCancel sends exactly this value (no recompute after review).
      newNonce = (nonce > invalidated ? nonce : invalidated) + 1n
    }

    // v3 bitmap batches (non-DCA only) — one on-chain call per DISTINCT word.
    const batches = computeInvalidationBatches(v3NonDca.map(o => BigInt(o.order.nonce.toString())))
    const v3Batches = batches.map(b => ({
      ...b,
      affectedOrders: v3NonDca.filter(o => (BigInt(o.order.nonce.toString()) >> 8n) === b.wordPos),
    }))

    // v3 DCA — individual cancelOrder() structs, frozen now so confirmCancel sends them 1:1.
    const v3DcaOrders = v3Dca.map(order => ({ order, orderStruct: buildOrderStructForCancel(order, true) }))

    setPendingCancel({
      action: 'invalidate',
      newNonce,
      v2AffectedOrders: v2Orders,
      v3Batches,
      v3DcaOrders,
      affectedOrders: [...v2Orders, ...v3NonDca, ...v3Dca],
      skippedOrders,
      chainId,
      account: address,
    })
  }, [address, orders, currentNonce, currentInvalidatedNonce, chainId, orderExecutorV3, refreshFinished, askChain, markCancelled, beginCancelCheck, endCancelCheck, stillCurrent])

  // ── [CANCEL-REVIEW] Phase B: execute the FROZEN plan (reachable ONLY via the review modal) ──
  const confirmCancel = useCallback(async () => {
    const p = pendingCancel
    if (!p || !address) return
    // [9R defense] Reject a review built under a different chain/account than the one now connected.
    // The reset effects also clear it; this holds the invariant synchronously, independent of timing.
    if (p.chainId !== chainId || p.account.toLowerCase() !== address.toLowerCase()) {
      setPendingCancel(null)
      return
    }
    setPendingCancel(null) // consume the review (also serialises double-confirms)

    // [CHORE-ORDER-EXEC-PREP A] Fail-closed: no OrderExecutor on this chain → no on-chain cancel/
    // invalidate. [feat/arbitrum-dca-gates — third gate] "No OrderExecutor" is asked PER LEG of the
    // frozen plan, by that leg's version — never as a blanket v2 precondition. The old
    // `!orderExecutor` (v2) gate here was vestigial on Base (the target below was already chosen by
    // version) and wrong on Arbitrum One (v3-only): it refused the on-chain cancel of every v3 DCA,
    // which is exactly the uncancellable-order class INC-2026-08-26-001 describes.

    if (p.action === 'cancel') {
      const { orderId, order, orderStruct, isV3 } = p
      // [fix/cross-chain-order-cancel] Resolved from the ORDER's own chain, never `chainId` (the
      // active one) — the [9R defense] guard above (p.chainId !== chainId) already forces them
      // equal by the time we get here (cancelOrder only ever freezes a plan once the wallet is ON
      // order.chainId), but naming the source explicitly means a future loosening of that guard
      // can't silently reintroduce the wrong-chain cancel this fix closes.
      const orderChainId = order.chainId ?? DEFAULT_CHAIN_ID
      // [SPRINT-V3-P3] Re-check at confirm time (chain may have changed since the freeze —
      // the [9R defense] chainId guard above already covers the common case, this is
      // belt-and-suspenders). Never send a v3 struct to v2's cancelOrder — different typehash,
      // would either no-op or hash-mismatch — and never a v2 struct to v3's. resolveSigningExecutor
      // is the SAME resolver the order's signing domain came from, so cancelOrder() lands on the
      // very contract whose domain separator verified the signature: V3.sol:636 marks
      // cancelledOrders[getOrderHash(order)] on address(this), the :449 verifier's domain.
      const cancelExecAddress = resolveSigningExecutor(orderChainId, isV3)
      if (!cancelExecAddress) {
        setLatestEvent({
          type: 'order_error',
          orderId,
          error: isV3
            ? `v3 conditional orders are not yet available on chain ${orderChainId}.`
            : `Conditional orders are not available on chain ${orderChainId}.`,
        })
        return
      }
      const cancelExecAbi = isV3 ? ORDER_EXECUTOR_V3_ABI : ORDER_EXECUTOR_ABI
      try {
        // Cancel on-chain — contract verifies msg.sender == order.owner, then marks hash as
        // cancelled. Sends the FROZEN struct the user just reviewed, 1:1. `chainId: orderChainId`
        // is defense-in-depth: the [9R defense] guard already guarantees the connected chain IS
        // orderChainId here, but naming it stops wagmi from ever routing this tx anywhere else.
        await writeContractAsync({
          address: cancelExecAddress,
          abi: cancelExecAbi,
          functionName: 'cancelOrder',
          args: [orderStruct],
          chainId: orderChainId,
        })

        // Cancel in Supabase (uses the stored order_hash, which may be UUID or bytes32).
        // [FULL-H-01] The PATCH endpoint now requires an EIP-712 CancelOrder
        // signature. We sign over the resolved Supabase row id so the server can
        // recover the signer and confirm ownership. A declined signature is
        // swallowed by cancelOrderInSupabase (returns false) — the on-chain
        // cancel above is authoritative, so the order is still cancelled.
        // [fix/cross-chain-order-cancel] Domain AND the chainId reported to the API are the
        // ORDER's chain (orderChainId), through the ONE rule both sides recover under
        // (getCancelOrderDomain: v2's where v2 exists, else v3's) — never the wallet's active
        // chain, and never the v2 domain by name, which throws on a v3-only chain.
        await cancelOrderInSupabase(address, order.orderHash, async (rowId) => {
          const signature = await signTypedDataAsync({
            domain: getCancelOrderDomain(orderChainId),
            types: CANCEL_ORDER_TYPES,
            primaryType: 'CancelOrder',
            message: { id: rowId, action: 'cancel' },
          })
          return { signature, chainId: orderChainId }
        })

        // [round 3, T1] By order (hash): a read may have given the copy its row's id since the review opened.
        const cancelledKey = orderStoreKey(order)
        setOrders(prev => prev.map(o =>
          orderStoreKey(o) === cancelledKey
            ? { ...o, status: 'cancelled' as AutonomousOrderStatus }
            : o
        ))
        // [R2, owner answer 3] Kept cancelled until one chain read a minute after the hash; then the chain decides.
        trustOwnCancel(address, [order])
        setLatestEvent({ type: 'order_cancelled', orderId })
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message.slice(0, 120) : 'Cancel failed'
        setLatestEvent({ type: 'order_error', orderId, error: errorMsg })
      }
      return
    }

    // p.action === 'invalidate'
    // [feat/arbitrum-dca-gates — third gate] The v2 leg (invalidateNonces) exists only when there
    // are v2 orders to cover (newNonce non-null) and needs the v2 executor only then; the v3 legs
    // need the v3 executor. Neither version's absence blocks the other's cancel — on the v3-only
    // Arbitrum a v3 DCA mass-cancel proceeds, and a plan with a v2 leg there is refused as before.
    if (p.newNonce !== null && !orderExecutor) {
      setLatestEvent({ type: 'order_error', orderId: 'all', error: `Conditional orders are not available on chain ${chainId}.` })
      return
    }
    // [SPRINT-V3-P3] A v3 batch/DCA plan needs the v3 executor — belt-and-suspenders re-check
    // (mirrors the single-cancel re-check above); unreachable in practice since cancelAllOrders
    // only ever builds a non-empty v3 plan when orderExecutorV3 was already truthy.
    if ((p.v3Batches.length > 0 || p.v3DcaOrders.length > 0) && !orderExecutorV3) {
      setLatestEvent({ type: 'order_error', orderId: 'all', error: `v3 conditional orders are not yet available on chain ${chainId}.` })
      return
    }
    try {
      // v2 sequential mass-cancel — unchanged from #299, skipped entirely when there's nothing
      // v2 to cancel (newNonce is null). `orderExecutor!` is the guard above, same idiom as the
      // `orderExecutorV3!` legs below.
      if (p.newNonce !== null) {
        await writeContractAsync({
          address: orderExecutor!,
          abi: ORDER_EXECUTOR_ABI,
          functionName: 'invalidateNonces',
          args: [p.newNonce], // the FROZEN nonce the user reviewed
        })
      }

      // [SPRINT-V3-P3] v3 non-DCA mass-cancel: one invalidateUnorderedNonces call per bitmap word.
      for (const batch of p.v3Batches) {
        await writeContractAsync({
          address: orderExecutorV3!,
          abi: ORDER_EXECUTOR_V3_ABI,
          functionName: 'invalidateUnorderedNonces',
          args: [batch.wordPos, batch.mask],
        })
      }

      // [SPRINT-V3-P3] v3 DCA mass-cancel: the bitmap doesn't cover DCA (contract-level — see
      // buildOrderStructForCancel's comment), so each gets its own cancelOrder() call.
      for (const { orderStruct } of p.v3DcaOrders) {
        await writeContractAsync({
          address: orderExecutorV3!,
          abi: ORDER_EXECUTOR_V3_ABI,
          functionName: 'cancelOrder',
          // buildOrderStructForCancel(order, true) always sets maxSlippageBps — the ABI's tuple
          // type requires it non-optional (OnChainOrder's field is optional to stay a single v2/v3
          // type elsewhere in this file).
          args: [{ ...orderStruct, maxSlippageBps: orderStruct.maxSlippageBps! }],
        })
      }

      // Mark all reviewed orders as cancelled in Supabase + local state.
      // [FULL-H-01] The PATCH endpoint now requires an EIP-712 CancelOrder
      // signature, so each per-order Supabase sync must be signed too — without
      // this the rows would stay 'active' in Supabase while the chain + local
      // UI show 'cancelled' (DB/chain divergence). One signature per reviewed
      // order; declined signatures are swallowed (the on-chain calls above are
      // authoritative regardless).
      for (const order of p.affectedOrders) {
        // [fix/cross-chain-order-cancel] Per-order chain, not the outer `chainId` — cancelAllOrders
        // already restricts `p.affectedOrders` to the active chain's group, so these are equal in
        // practice, but resolving from the order keeps the rule identical to single-cancel above.
        const orderChainId = order.chainId ?? DEFAULT_CHAIN_ID
        await cancelOrderInSupabase(address, order.orderHash, async (rowId) => {
          const signature = await signTypedDataAsync({
            domain: getCancelOrderDomain(orderChainId), // the ONE proof-domain rule (see single cancel)
            types: CANCEL_ORDER_TYPES,
            primaryType: 'CancelOrder',
            message: { id: rowId, action: 'cancel' },
          })
          return { signature, chainId: orderChainId }
        }).catch(() => {})
      }

      // Mark exactly the REVIEWED set locally — the UI matches what the modal showed.
      // [round 3, T1] By order (hash), as the single cancel above.
      const affectedKeys = new Set(p.affectedOrders.map(orderStoreKey))
      setOrders(prev => prev.map(o =>
        affectedKeys.has(orderStoreKey(o))
          ? { ...o, status: 'cancelled' as AutonomousOrderStatus }
          : o
      ))
      trustOwnCancel(address, p.affectedOrders) // [R2, owner answer 3]

      setLatestEvent({ type: 'order_cancelled', orderId: 'all' })
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message.slice(0, 120) : 'Cancel all failed'
      setLatestEvent({ type: 'order_error', orderId: 'all', error: errorMsg })
    }
  }, [pendingCancel, address, chainId, orderExecutor, orderExecutorV3, writeContractAsync, signTypedDataAsync, trustOwnCancel])

  // [CANCEL-REVIEW] Dismiss a pending cancel review without executing (modal "Keep order(s)").
  const clearPendingCancel = useCallback(() => setPendingCancel(null), [])

  // ── Remove order from local list ───────────────────────
  const removeOrder = useCallback((orderId: string) => {
    setOrders(prev => {
      const target = prev.find(o => o.id === orderId)
      if (!target) return prev
      // Active orders must be cancelled on-chain, not dismissed.
      const isActive = target.status === 'active'
        || target.status === 'executing'
        || target.status === 'partially_filled'
        || target.status === 'signing'
      if (isActive) return prev
      // Persist the dismissal so a Supabase re-sync on reload doesn't
      // resurrect the order (the row stays in the DB for the audit trail).
      dismissOrder(orderId)
      // [R1] The save effect drops this order from the store (and only this one): it no longer writes the whole list from here.
      // [round 3, T1] By order (hash): every stored copy of it. The dismissed list above keeps the id, as REMOVE always did.
      removedKeysRef.current.add(orderStoreKey(target))
      return prev.filter(o => o.id !== orderId)
    })
  }, [])

  // ── Derived data ───────────────────────────────────────
  // [fix/dca-finished-order-shown-incomplete] The screens get the copies with `notRefreshed` on those the last check could not
  // confirm (item 1: the row says so instead of showing a stale count as fact). Only here: `orders` state, and the store, never
  // carry it.
  // [R2] Also a copy whose chain read failed (the server row won; whether its cancel landed is unknown), until the server finishes it.
  const shownOrders = useMemo(() => {
    if (!address || (unconfirmed.size === 0 && chainUnknown.size === 0)) return orders
    const notRefreshed = (k: string) => unconfirmed.has(k) || (chainUnknown.has(k) && !settled.has(k))
    return orders.map(o => (notRefreshed(walletHashKey(address, o.orderHash)) ? { ...o, notRefreshed: true as const } : o))
  }, [orders, unconfirmed, chainUnknown, settled, address])
  const activeOrders = shownOrders.filter(o =>
    o.status === 'active' || o.status === 'executing' || o.status === 'partially_filled' || o.status === 'signing'
  )
  const historyOrders = shownOrders.filter(o =>
    o.status === 'filled' || o.status === 'expired' || o.status === 'cancelled' || o.status === 'error'
  )
  const limitOrders = shownOrders.filter(o => o.orderType === OrderType.LIMIT)
  const stopLossOrders = shownOrders.filter(o => o.orderType === OrderType.STOP_LOSS)
  const dcaOrders = shownOrders.filter(o => o.orderType === OrderType.DCA)

  // [AUDIT-W6 / W6-M-01] Explicit user retry after a rejected read-signature
  // prompt: forget the session denial, sign, and reload the list.
  // [A100 R2-3] The same for a remembered mismatch: this is the one way such a wallet is asked again (once per use).
  const requestOrdersReadAuth = useCallback(async () => {
    if (!address) return
    retryOrdersReadAuth(address)
    const outcome = await ensureOrdersReadAuth(address, readSignerFor(address))
    if (outcome !== 'ok') return
    lowerReadAuthDenied(address)
    try {
      const rows = await fetchUserOrders(address)
      if (rows.length > 0) {
        const dismissed = getDismissedOrderIds()
        const remote = rows.map(rowToOrder).filter(o => !dismissed.includes(o.id))
        const keep = await decideCancelled(address, ordersRef.current, rows) // [R2] as at load
        setOrders(prev => keepCancelledCopies(prev, remote, keep))
        settle(address, rows.filter(r => isServerFinished(r.status as string)).map(r => r.order_hash))
        noteChecked(address, rows.map(r => r.order_hash), [])
      }
    } catch {
      /* the poll will pick the list up on its next tick */
    }
  }, [address, readSignerFor, lowerReadAuthDenied, settle, noteChecked, decideCancelled])

  return {
    orders: shownOrders,
    activeOrders,
    historyOrders,
    limitOrders,
    stopLossOrders,
    dcaOrders,
    latestEvent,
    isSubmitting,
    isLoading,
    // [W6-M-01] Active-order reads are signature-gated; see requestOrdersReadAuth.
    readAuthDenied,
    requestOrdersReadAuth,
    currentNonce: currentNonce ? BigInt(currentNonce.toString()) : 0n,
    createOrder,
    // [SPRINT-9U U2] EIP-712 review gate
    pendingOrder,
    confirmOrder,
    clearPendingOrder,
    // [CANCEL-REVIEW] cancel/invalidate review gate (cancelOrder/cancelAllOrders only FREEZE)
    pendingCancel,
    confirmCancel,
    clearPendingCancel,
    cancelOrder,
    cancelAllOrders,
    // [R5] The pre-cancel check in flight: the clicked order's id, 'all' for Cancel All, null when none.
    cancelChecking,
    removeOrder,
  }
}
