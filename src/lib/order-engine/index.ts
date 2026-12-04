/**
 * TeraSwapOrderExecutor v2 — Order Engine SDK
 *
 * Re-exports everything the frontend needs.
 */

export { ORDER_EXECUTOR_ABI,
  // [SPRINT-V3-P3] cancel/invalidate write path only (cancelOrder, invalidateUnorderedNonces).
  ORDER_EXECUTOR_V3_ABI } from './abi'
export { ORDER_EXECUTOR_BY_CHAIN, getOrderExecutor, ORDER_EXECUTOR_ADDRESS, getOrderExecutorDomain, CANCEL_ORDER_TYPES, WHITELISTED_ROUTERS, getWhitelistedRouters, getDefaultRouter, MAINNET_FEEDS_BY_SYMBOL, getChainlinkFeeds, EXPIRY_PRESETS, DCA_INTERVAL_PRESETS, DCA_TOTAL_PRESETS, MAX_EXPIRY_DAYS, MAX_ACTIVE_ORDERS, ORDER_POLL_INTERVAL_MS, MIN_ORDER_AMOUNT,
  // [FIX-CLOSE-COMMENT-ENFORCED-BOUNDARIES / #424 L-1] ORDER_EXECUTOR_V3_BY_CHAIN is deliberately
  // NOT re-exported here. It is the raw, env-only slot map — config.ts's own comment above its
  // definition says "Never read this map directly for a signing / execution / API decision", but a
  // comment is not a boundary. Every real consumer needs getOrderExecutorV3(chainId), which applies
  // ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS on top of the map; a module importing the raw map from this
  // barrel would bypass that allowlist with no tripwire. No production code did — verified by
  // grepping every importer before this change — so the map is kept internal to config.ts instead
  // of guarded. A test that needs the raw map for a real env-reached-the-module sanity check (as
  // page.arbitrum-dark.test.tsx and dca-launch.arbitrum-activation.test.ts do) imports it from
  // '@/lib/order-engine/config' directly, not from this public barrel.
  getOrderExecutorV3, getOrderExecutorV3Domain, resolveSigningExecutor,
  // [feat/arbitrum-dca-gates — third gate] The ONE CancelOrder ownership-proof domain rule shared by
  // useOrderEngine and PATCH /api/orders/[id]: v2's domain where v2 exists, else v3's, else throw.
  getCancelOrderDomain,
  // [INC-2026-08-26-001] v3 chain eligibility is a code decision — getOrderExecutorV3 is null
  // unless the chain is on this allowlist AND its env slot is set (env can disable, never enable).
  ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS, isOrderExecutorV3EligibleChain,
  // [SPRINT-P1B / ADR-014 (a)] Pinned canonical-route router selection (never widens the whitelist).
  CANONICAL_ROUTE_ROUTER_KEY, getCanonicalRouteRouter, isWhitelistedRouter,
  // [ADR-020] getDefaultRouter / getCanonicalRouteRouter return null and getWhitelistedRouters
  // returns {} on a chain with no order-engine router set. Every consumer here must REFUSE on
  // that — never substitute another chain's routers — and this is the one reason string they
  // all show, so the copy cannot drift between the three creation panels.
  NO_ROUTER_FOR_CHAIN_REASON } from './config'
// [SPRINT-P1B / ADR-014 (a)] Deterministic quote-free pinned route for non-DCA v3 orders.
export { buildCanonicalRoute, verifyRouterDataHash, computeNetAmountIn, CANONICAL_FEE_TIERS,
  SWAPROUTER02_EXACT_INPUT_SINGLE_SELECTOR, EXACT_INPUT_SINGLE_PARAMS, ORDER_FEE_BPS,
  ORDER_BPS_DENOMINATOR, DEFAULT_CANONICAL_FEE_TIER, STABLE_CANONICAL_FEE_TIER,
  pickCanonicalFeeTier } from './canonical-route'
export type { CanonicalRoute, CanonicalFeeTier, BuildCanonicalRouteParams } from './canonical-route'
// [SPRINT-P1B] Client-side mirror of the server's $1 dust floor, run BEFORE approve.
export { checkMinOutEconomicFloor } from './economic-floor'
export type { MinOutFloorParams, MinOutFloorResult } from './economic-floor'
// [FIX-DCA-NOFEED-FAIL-CLOSED] The executor's OWN tokenUsdFeeds registry — the source
// _fairValueOut consults (V3:540-554). Panels import the module directly (like check-route) so it
// can be stubbed per suite; re-exported here for parity with the other order-engine helpers.
export { classifyDcaFloor, classifyDcaFloorDetailed, DCA_NO_PRICE_FILL_CAP_MAX_USD, effectiveNoPriceCapUsd } from './dca-floor-tier'
export type { DcaFloorTier, DcaFloorClassification } from './dca-floor-tier'
export { readExecutorFeedCoverage, EXECUTOR_FEED_REGISTRY_FN } from './executor-feed-registry'
export type { ExecutorFeedCoverage, ExecutorFeedLeg, ExecutorFeedReader,
  ExecutorFeedCoverageParams } from './executor-feed-registry'
// [SPRINT-P1B] Limit/TP launch gate + the Stop-Loss deferral reason (deferred to v4).
export { isLimitLaunchEnabled, isLimitLive, LIMIT_TP_CHAIN_ID, STOP_LOSS_DEFERRED_REASON } from './limit-launch'
export { OrderType, PriceCondition, ORDER_EIP712_TYPES,
  // [SPRINT-V3-P2 / ADR-013 §1]
  ORDER_V3_EIP712_TYPES, ORDER_V3_TYPE_STRING, MAX_ORDER_SLIPPAGE_BPS, DEFAULT_MAX_SLIPPAGE_BPS } from './types'
export type { OnChainOrder, AutonomousOrder, AutonomousOrderStatus, CreateOrderConfig, OrderEngineEvent } from './types'
// [SPRINT-V3-P2] Pure absolute-min derivation (signing-side floor, ADR-013 §1 I-01/L-01 closure).
export { deriveAbsoluteMinAmountOut, computeReferenceExpectedOutTs, deriveSigningMinAmountOut } from './v3-min-derivation'
export type { MinAmountOutSource, DeriveSigningMinParams, DeriveSigningMinResult } from './v3-min-derivation'
// [SPRINT-V3-P3] Pure Permit2-style bitmap math for v3 mass-cancel (invalidateUnorderedNonces).
export { bitmapPositions, computeInvalidationBatches, isNonceInBatch } from './v3-nonce-bitmap'
export type { BitmapPosition, InvalidationBatch } from './v3-nonce-bitmap'
export { createOrderInSupabase, fetchUserOrders, fetchActiveOrders, fetchFinishedOrders, cancelOrderInSupabase } from './supabase'
export type { OrderRow } from './supabase'
// [fix/dca-finished-order-shown-incomplete] The server row is the truth for status and fill count (pure, unit-tested).
export { ORDER_HASH_RE, mapDbStatus, isServerFinished, applyServerRows, keepCancelledCopies, cancelledAgainstLive } from './finished-orders'
// [R2] "Cancelled" is the chain's fact: the executor's own record, read through /api/rpc.
export { readChainCancelled, withDeadline, CANCEL_CHECK_DEADLINE_MS, OWN_CANCEL_CHAIN_CHECK_MS } from './chain-cancelled'
export type { ChainCancelAnswer, ChainCancelReader } from './chain-cancelled'
export { ALREADY_FINISHED_TITLE, alreadyFinishedMessage, alreadyFinishedToast, lastKnownProgress, dcaProgressText } from './finished-copy'
// [AUDIT-W6 / W6-M-01] Per-session proof-of-ownership for active-order reads.
// [A100 R2-1] The cache accessors and the two header names are NOT re-exported: read headers are built in one place
// (ordersReadHeaders, which verifies the entry first); the server routes import the header names from './read-auth'.
export {
  buildOrdersReadTypedData,
  verifyOrdersReadAccess,
  ensureOrdersReadAuth,
  retryOrdersReadAuth,
  ordersReadHeaders,
  ReadAuthRequiredError,
  PUBLIC_ORDER_STATUSES,
  ORDERS_READ_TTL_MS,
  ORDERS_READ_PURPOSE,
} from './read-auth'
export type { OrdersReadAuth } from './read-auth'
// [CHORE-DCA-POSITIONS-DASHBOARD] Positions dashboard helpers (pure, unit-tested).
export { nextBuyAtMs, isDue, formatHMS } from './dca-countdown'
export { fillUsd, APPROX_PRICES } from './usd'
export { sourceForRouter, routeLabel, ROUTER_TO_SOURCE } from './route-source'
export { failedOrderReason, DEFAULT_FAILED_REASON, FAILURE_REASON_LABELS } from './failed-reason'
export { dcaScheduleFitsExpiry } from './dca-creation-guard'
export type { DcaScheduleFit } from './dca-creation-guard'
// [CHORE-DCA-CUSTOM-PERIODS] Custom interval/buys mode: input clamps, auto-derived expiry
// (capped at MAX_EXPIRY_DAYS), the SC-02 min-chunk dust guard, and the summary line.
export {
  DCA_CUSTOM_BUYS_MIN,
  DCA_CUSTOM_BUYS_MAX,
  DCA_CUSTOM_INTERVAL_NUMBER_MIN,
  DCA_CUSTOM_INTERVAL_NUMBER_MAX,
  DCA_MIN_CHUNK_USD_DEFAULT,
  clampCustomBuys,
  clampCustomIntervalNumber,
  customIntervalSeconds,
  deriveCustomExpirySeconds,
  getDcaMinChunkUsd,
  applyDcaMinChunkGuard,
  customDcaSummary,
} from './dca-custom'
export type { DcaCustomIntervalUnit, DcaMinChunkResult } from './dca-custom'
// [CHORE-DCA-BUDGET-UX] $ <-> bps mapping for the DCA "max execution cost" UX (display/derivation
// only — no signed-struct change; maxSlippageBps itself is unchanged/pre-existing).
export { budgetUsdToBps, bpsToBudgetUsd, MIN_FLOOR_BPS, DEFAULT_MAX_BPS } from './budget-slippage'
