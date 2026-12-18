/**
 * TeraSwap Order Executor -- Self-hosted keeper
 *
 * Replaces Gelato Web3 Functions with a standalone Node.js process.
 * Runs every POLL_INTERVAL_MS, checks Supabase for active orders,
 * verifies on-chain conditions via canExecute(), fetches swap routes,
 * and sends executeOrder() transactions directly.
 *
 * +---------------------------------------------------------+
 * |  Self-hosted Executor (one cycle at a time, every 30s)   |
 * |  0. Record fills still owed; unlock stale locks (>60s)   |
 * |  1. Read EVERY active order of the chain (runbook § 9)   |
 * |  2. Scan, no lock: trusted in batches, untrusted alone   |
 * |  3. For each order that said yes (MAX_BATCH executions): |
 * |     a. Atomic lock: set status -> "executing"            |
 * |     b. Call contract.canExecute() on-chain, again        |
 * |     c. Fetch swap route from TeraSwap API                |
 * |     d. Send executeOrder() transaction                   |
 * |     e. Record execution in order_executions table        |
 * |     f. Update order status                               |
 * |  4. Log the `scan` line, wait, repeat                    |
 * +---------------------------------------------------------+
 *
 * DEPLOYMENT:
 *   1. Copy .env.executor.example -> .env.executor
 *   2. Fill in secrets
 *   3. npm install
 *   4. npm start  (or use pm2 / systemd for production)
 *
 * REQUIRED ENV VARS:
 *   RPC_URL                     -- RPC endpoint of the chain named by CHAIN_ID
 *   EXECUTOR_PRIVATE_KEY        -- Private key for the executor wallet (pays gas)
 *   SUPABASE_URL                -- Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY   -- Supabase service role key (server-side)
 *   ORDER_EXECUTOR_ADDRESS      -- Deployed v2 contract address. Optional when
 *                                  ORDER_EXECUTOR_V3_ADDRESS is set (a v3-only
 *                                  chain, e.g. Arbitrum One); at least ONE of
 *                                  the two must be configured.
 *   TERASWAP_API_URL            -- (optional) Base URL for swap route API
 *   CHAIN_ID                    -- REQUIRED, no default [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY].
 *                                  One keeper INSTANCE per chain: 1, 8453 (Base), 42161 (Arbitrum
 *                                  One). Missing / empty / non-integer ⇒ FATAL naming CHAIN_ID,
 *                                  before any client exists (boot-config.js). It used to default
 *                                  to 1, which made an unconfigured process a MAINNET keeper.
 *   EXECUTOR_ENV_FILE           -- (optional, shell/pm2 env only) which env file env.js loads;
 *                                  default .env.executor. Each pm2 app names its own (see
 *                                  ecosystem.config.cjs) so two chains never share a file.
 *
 * BOOT REFUSAL [FIX-KEEPER-BOOT-CHAIN-VERIFICATION]: before any work, main() asks the chain to
 * confirm this config (chain-verify.js) — eth_chainId must equal CHAIN_ID, the executor address
 * must hold code THERE, and the contract must self-identify via ORDER_TYPEHASH(). A mismatch, an
 * unreachable/slow RPC or a malformed answer exits non-zero after a bounded retry; the keeper never
 * warns and continues. "Keeper won't start" with a FATAL chain-verify line is that gate, not a bug:
 * fix RPC_URL / CHAIN_ID / ORDER_EXECUTOR_ADDRESS so they describe the same chain.
 * [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] Then, once the signer address is derived (KMS), the
 * INSTANCE is proven too: whitelistedExecutors(signer) must be true on every configured executor,
 * or the boot refuses — the right contract with the wrong key never reaches an order.
 * Boot order: env file → CHAIN_ID parse → env presence → eth_chainId/code/ORDER_TYPEHASH → signer →
 * whitelistedExecutors(signer) → balance → servers → first cycle (Supabase chain_id=eq.CHAIN_ID).
 *
 * FREEZE-OBSERVABILITY (all OPTIONAL, safe defaults; alerts only fire when Telegram is set):
 *   OUTFLOW_THRESHOLD_ETH       -- (optional) unexplained ETH outflow "full alarm" (default 0.01)
 *   ETH_USD_FEED                -- (optional) Chainlink ETH/USD aggregator, 8 dec. Unset ⇒ resolved
 *                                  for CHAIN_ID from eth-usd-feed.js (1 / 8453 / 42161), which
 *                                  mirrors src/lib/chains/chainlink-feeds.ts. A chain with no
 *                                  known aggregator disables the Chainlink read (fail-closed) —
 *                                  never another chain's feed.
 *   LOW_GAS_USD_THRESHOLD       -- (optional) USD gas-value below which a low-gas alert fires (default 5)
 *   LOW_GAS_ALERT_COOLDOWN_MS   -- (optional) while the breach persists, re-alert at most once per this
 *                                  many ms with a suppressed count; one recovery message when the
 *                                  balance is back above the threshold (default 3600000 = 1 h)
 *   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID -- (optional) Telegram alert sink (see alert.js)
 *
 * SIGNING (prefer a managed signer over a plaintext key -- required on every production chain):
 *   KMS_KEY_ID                  -- (recommended) AWS KMS key id for signing
 *   KMS_REGION                  -- REQUIRED with KMS_KEY_ID, no default: the region selects WHICH
 *                                  key a bare id/alias names (a us-east-1 default was identity-bearing)
 *   VAULT_ADDR                  -- HashiCorp Vault signer address
 *   ALLOW_PLAINTEXT_KEY         -- bypass the production-chain plaintext-key refusal (DANGEROUS)
 *   ALLOW_PLAINTEXT_KEY_MAINNET -- back-compat alias for ALLOW_PLAINTEXT_KEY (either enables the bypass)
 */

// [KEEPER-ENV-ORDER] MUST stay the first import: env.js loads .env.executor in its
// module body, so it must evaluate before any module below reads process.env at
// module scope (alert.js, retry-policy.js, deviation-guard.js). Pinned by
// env-order.test.mjs.
import "./env.js"
import { ENV_FILE } from "./env.js" // same module instance as the line above; only the path is read
import {
  createPublicClient,
  createWalletClient,
  http,
  getContract,
  getAddress,
  keccak256,
  formatUnits,
  formatEther,
  zeroHash,
  zeroAddress,
  encodeFunctionData,
  decodeFunctionResult,
  decodeFunctionData, // [goal 184 C3] the order a scan record's canExecute call asks about
  hashStruct,
} from "viem"
import { createServer } from "http"
import { createHash } from "crypto" // [goal 168 S-5] the name of a leg alert's state file
import { join } from "path" // [goal 168 S-5]
import { lstatSync } from "fs" // [goal 187 §1] the stamp of a held-fills file that cannot be used (its alert's id)
import { createExecutorAccount } from "./kms-signer.js"  // [C-02/B-01] HSM/KMS support
import { startEventWatcher } from "./event-watcher.js"
// [PERF-KEEPER-IDLE-BACKOFF] Orders-driven idle backoff for RPC work (pure, unit-tested in
// idle-backoff.test.mjs). With 0 active orders the full cycle and the event-watcher poll run every
// IDLE_POLL_INTERVAL_MS; the Supabase probe stays at POLL_INTERVAL_MS so a new order promotes the
// keeper within one poll. With ≥1 order every cycle is byte-for-byte today's.
// One balance read per idle cycle: the next cycle's start read closes an idle cycle's outflow window
// (createIdleBalanceCarry) with the same math (unexplainedOutflowWei); active cycles keep two reads.
import {
  POLL_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  createIdleCadence,
  unexplainedOutflowWei,
  createIdleBalanceCarry,
} from "./idle-backoff.js"
// [ADR-028 §4.6] One cycle at a time: the next tick is scheduled when the previous has ended, and a
// watchdog pages ops when a cycle passes 5 minutes without ever ending it (cycle-loop.js).
import { createCycleLoop, CYCLE_WATCHDOG_MS } from "./cycle-loop.js"
// [ADR-028] How the keeper finds executable orders when anyone can create orders. Every active row is
// read; rows whose contracts the owner registered (TRUSTED, trust-class.js) are asked all together
// through Multicall3 (order-scan.js); only rows that answer "executable" reach the execution path.
import { TRUSTED, createFeedRegistry, normalizeAddress } from "./trust-class.js"
import { createRegistryReader } from "./feed-registry-reader.js"
import { ASK_ANSWERED, ASK_EXECUTION, CALL_CACHE_MAX, SCAN_READ_TIMEOUT_MS, TRUSTED_CEILING, TRUSTED_POOL_ALERT_ABOVE, TRUSTED_POOL_MAX, activeOrdersPath, askTrusted, buildOrderStruct, classifyAskError, readActiveRows, selectTrusted } from "./order-scan.js"
// [ADR-028 §4.3] Every other row (UNTRUSTED: its tokenIn or priceFeed is a contract its signer chose) is
// asked ALONE, with a gas limit, 25 per cycle in rotation; three failed calls in a row with a healthy RPC
// make it `failed` / `unexecutable_token` (untrusted-scan.js).
import { STRIKES_TO_FAIL, UNTRUSTED_BUDGET, UNTRUSTED_GAS_LIMIT, UNTRUSTED_POOL_ALERT_ABOVE, UNTRUSTED_POOL_MAX, askUntrusted, createUntrustedRotation } from "./untrusted-scan.js"
// [ADR-028 §4.5, §4.7] The rows that answered "executable", kept in order from cycle to cycle
// (ready-queue.js), and the fills whose record is still owed after a failed write or an unreadable
// receipt, recorded from the chain at the start of the next cycle (reconcile.js).
import { createReadyQueue } from "./ready-queue.js"
import { RECONCILE_FILL, RECONCILE_MAX_CYCLES, RECONCILE_RECEIPT, createReconcileList, reconcileEntry } from "./reconcile.js"
// [ADR-028 §4.7, §4.8 / details B.7-B.9] The DCA freeze read fails CLOSED (freeze-read.js); in-memory state
// about an order is dropped only after TWO complete reads without it, ops alerts repeat at most hourly, and
// each cycle logs one `scan …` line whose numbers /health repeats (scan-housekeeping.js).
import { readDcaFreeze } from "./freeze-read.js"
// [goal 150b R3.4, R3.5 / A114 S-1] A stop lets the order in flight finish (shutdown.js), and a new process reconciles
// the rows the previous one left `executing` from the chain before anything can unlock them (boot-reconcile.js).
import { createShutdown } from "./shutdown.js"
import { createBootReconcile } from "./boot-reconcile.js"
import { RSS_ALERT_ABOVE_BYTES, createAbsenceTracker, createAlertGate, emptyScanStats, formatScanLine } from "./scan-housekeeping.js"
import { ExecutorMonitor } from "./monitor.js"            // [EX-MON] Prometheus + Telegram
// [DCA-OBS] Freeze-urgency scoring + Telegram alert builders (pure/fail-safe modules).
import { computeFreezeScore, scoreTier, TIER_WARN_THRESHOLD, TIER_CRITICAL_THRESHOLD } from "./freeze-score.js"
import { buildQuotePath, buildSwapRoutePayload, computeNetChunkAmount, sourceForRouter } from "./swap-route.js" // [chore/dca-router-chainaware] router-constrained route for the net chunk; buildQuotePath = unconstrained best-of-N reference for the deviation gate [chore/dca-deviation-guard]
import { decodeSwapFailed, extractRevertData, decodeExecutorMarketRevert } from "./revert-decode.js" // [chore/dca-swapfailed] unwrap SwapFailed(bytes); [FIX-P1B-M01] the executor's own market reverts
// [CHORE-KEEPER-RECORD-EXECUTIONS] Confirmed-only, idempotent order_executions row
// + parent-order status transition (pure, unit-tested in record-execution.test.mjs).
import {
  decodeOrderExecuted,
  shouldRecord,
  nextOrderStatus,
  buildExecutionRow,
  recordExecutionRow,
  ORDER_EXECUTED_EVENT,
} from "./record-execution.js"
import {
  alertNewDcaPosition,
  alertNewSplitDcaBasket,
  alertLowGas,
  alertUnexplainedOutflow,
  alertOps as sendOpsAlert,
  deliverOpsAlert, deliverOpsAlertOutcome, TELEGRAM_OUTCOMES, // [goal 168b S-2] a leg alert's mark only once Telegram took it
  alertRpcAuth,
  createOpsAlertGate,
  readOpsAlertCooldownMs,
} from "./alert.js"
// [fix/executor-alert-masking-rpc-auth] INC-2026-10-30-001: every error that reaches a log line or
// an alert goes through redactError (viem puts the keyed RPC URL in err.message). Pinned for every
// console.* / log() call in this directory by redact.test.mjs's source guard.
import { redactError, redactUrl } from "./redact.js"
// [fix/executor-alert-masking-rpc-auth] RPC auth/allowlist rejection = FATAL-OPS, not transient:
// boot says `rpc: AUTH REJECTED …` and alerts (rate-limited across pm2 restarts); at runtime 3
// consecutive auth errors ⇒ ONE high-urgency alert + `paused: rpc-auth` on /health, /metrics and
// keeper_runtime_config. Reporting only — no gate, no change to what a cycle executes.
import { classifyRpcError, createRpcAuthMonitor, createBootAlertGate, keeperStateDir, readOwnedState, writeOwnedState, RPC_AUTH, PAUSED_RPC_AUTH } from "./rpc-auth.js"
// [chore/dca-resilience] Transient-vs-permanent failure classification + retry
// decision + reason-bearing orders patches (pure, unit-tested in
// retry-policy.test.mjs). Replaces the old blunt MAX_RETRIES=3 → 'failed' (no
// reason) that permanently failed a routable DCA on a single transient miss.
// [FIX-RETRY-CAP-RESTART] The consecutive-miss DECISION reads the row (orders.consecutive_failures
// / last_attempt_at, migration 20260827190000_add_orders_retry_state.sql); the in-memory Map below
// is only a same-process backoff cache. Otherwise every keeper restart reset the count to 0 —
// INC-2026-08-07-001: 516 reverts under a cap of 8 across 228 restarts.
// [FIX-RETRY-FALLBACK-MIGRATION-LAGS] ...with ONE exception: while the database has not received
// that migration the row cannot hold a count, so the decision falls back to the Map — the
// PREVIOUS behaviour (cap fires within one process, resets on restart) rather than no cap at all.
import {
  MAX_CYCLE_FAILURES,
  planFailureHandling,
  classifySwapApiMiss,
  recordInfraMiss,
  clearInfraMisses,
  stripInfraMissColumns,
  isInfraMissColumnRejection,
  readPersistedRetryState,
  isInBackoffWindow,
  resetRetryStateFields,
  stripRetryStateColumns,
  createRetryStateAvailability,
  prevFailuresForDecision,
  RETRY_STATE_COLUMNS_MISSING_ALERT,
  FAILURE_REASON,
  buildOrderFailurePatch,
  MISS_CAUSE,
  buildInfraMissPatch, // [goal 167 B] a leg's unfunded miss records the ADR-026 trail
  backoffMs, // [goal 168e R4-6] the wait a leg search's line names
  collectErrorText, // [A123e R5-2] a node's words for a pruned block
} from "./retry-policy.js"
// [chore/dca-deviation-guard] Execution-QUALITY defer gate for DCA fills (pure,
// unit-tested in deviation-guard.test.mjs). Compares the committed order.router's
// quote to the best cross-agg quote; if the committed route has drifted past the
// threshold it DEFERS the fill within a bounded window — it never fails, never
// switches aggregators, and never touches DCA market-price neutrality. SEPARATE
// from retry-policy.js: a defer is NOT a failure (no orderRetries, no failure alert).
import {
  DCA_DEVIATION_THRESHOLD,
  DCA_DEVIATION_WINDOW_FRACTION,
  computeDeviation,
  dcaDueSec,
  decideDcaExecution,
} from "./deviation-guard.js"

// [SPRINT-ORDER-ONCHAIN-FLOOR / P1a] Oracle-bounded per-fill floor for DCA:
// reject a fill whose built output is below an INDEPENDENT fair-value reference,
// closing the "on-chain minOut is 1 wei for DCA" gap that let a compromised
// keeper / loose calldata drain a chunk to dust. Pure gate; see order-floor.js.
// [ADR-024 / feat/keeper-price-quorum] The reference is now a per-leg PRICE
// QUORUM over three independent sources (price-sources.js): quorum / single /
// skip-the-cycle. The former transient-vs-feedless fail-open branch is gone.
import {
  computeReferenceExpectedOut,
  decideFloor,
  getFloorMaxSlippageBps,
  getFailOpenMaxUsd,
  resolveFloorPrice,
  combineLegModes,
  singleSourceFloorBps,
  decideSingleSourceCap,
  recordQuorumSkip,
  clearQuorumSkips,
  resolveFailOpenMaxUsd,
  DCA_NO_PRICE_FILL_CAP_MAX_USD,
} from "./order-floor.js"
import { createCycleQuoteContext, FUTURE_SKEW_SEC } from "./price-sources.js" // [goal 187 §1] FUTURE_SKEW_SEC: a hold's time
// [ADR-024 scope addition 2026-10-11] Boot-time publish of the effective (ceiling-clamped) no-price
// fill cap to keeper_runtime_config — logged, never fatal, tolerates the table not existing yet.
import { buildRuntimeConfigRow, publishRuntimeConfig, readKeeperVersion, publishPausedState } from "./runtime-config.js"
// [goal 158] Split DCA: the basket tables' adapter (details C) and the keeper's side of the coordinator (B, C.3, D).
import { createBasketDb, errorName, withTimeLimit } from "./basket-db.js"
import { LEG_CHAIN_READ_TIMEOUT_MS, createCountSearch, createFillSearch, legChainVerdict } from "./leg-chain-count.js"
import { unfundedCauseOf, unfundedReason } from "./leg-unfunded.js"
import { MOVES_FROM, lockAnswer, recordOf, rowsChanged, saysCancelled, shownRange, shownStatus } from "./order-status.js" // [goal 184 C1] the lock knows whether it took the row; [goal 184 C2] a status someone else wrote is kept
import { BASKET_READ_EVERY_MS, BASKET_READ_FAILING_MS, BASKET_STEP_DEADLINE_MS, createBasketClock, createBasketStep, createBasketTables } from "./basket-wiring.js"
import { createBasketPriceResolver } from "./basket-prices.js"
import { createLegIndex, legRefusal, scanInput } from "./basket-legs.js"
import { basketSelfCheck } from "./basket-selfcheck.js"
import { createBasketCapability, readBasketChains } from "./basket-capability.js"
// [CHORE-KEEPER-HARDENING / P5a] A configured-but-unwired VAULT_ADDR must NOT
// count as a managed signer (else it suppresses the plaintext-key FATAL).
import { resolveSignerKind, vaultCountsAsManagedSigner } from "./signer-guard.js"
// [SPRINT-ORDER-ONCHAIN-FLOOR / P1a step 2] Fail-closed submission policy: never
// SILENTLY fall back to the public mempool on a public-mempool chain. See
// submission-policy.js (Base's sequencer mempool is private → submits normally).
import { resolveSubmissionPolicy } from "./submission-policy.js"
// [SPRINT-V3-P2 / ADR-013 §1] Dual-executor (v2/v3) selection per order — pure, unit-tested.
import { resolveExecutorRouting } from "./executor-routing.js"
// [SPRINT-P1B / ADR-014 (a)] Pinned-route replay for non-DCA v3 orders (Limit / Take-Profit).
import { resolvePinnedRouterData, planPinnedRouteRevert, isMarketRevert, isRouteNotCommitted } from "./pinned-route.js"
// [FIX-KEEPER-GAS-TIER-BASE] Per-chain gas-tier resolution — mainnet byte-identical, Base gets
// its own calibrated regime instead of the mainnet-scaled defaults.
import { getGasTierConfig, resolveGasTier as resolveGasTierForChain, assertTierOrdering } from "./gas-tier.js"
// [FIX-KEEPER-ETH-USD-FEED-CHAINAWARE] Chain-aware ETH/USD aggregator resolution — fail-closed
// (unknown chain ⇒ no feed ⇒ no read) so the ETH leg of the DCA floor reference can never be
// priced off another chain's aggregator.
import { resolveEthUsdFeed } from "./eth-usd-feed.js"
// [FIX-KEEPER-BOOT-CHAIN-VERIFICATION] Boot-time, FAIL-CLOSED verification that the RPC really IS
// CHAIN_ID and that the configured executor address is a deployed TeraSwapOrderExecutor there
// (eth_chainId + eth_getCode + an ORDER_TYPEHASH() self-identification read, ADR-018's pattern).
// validateConfig only checks the address is PRESENT — presence is not identity, and the same
// deployer/nonce lands on the same address on every chain.
import {
  verifyChainBinding,
  verifyExecutorWhitelist,
  createRpcProbe,
  EXPECTED_ORDER_TYPEHASH_V2,
  EXPECTED_ORDER_TYPEHASH_V3,
} from "./chain-verify.js"
// [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] Strict, default-free CHAIN_ID parse (pure, unit-tested in
// boot-identity.test.mjs). Applied at module scope below because CHAIN_ID is consumed at module scope
// (feed resolution, the viem chain object) — a bad value must exit before any of that, and before
// any client exists.
import { parseChainIdEnv } from "./boot-config.js"

// ---- Configuration -----------------------------------------------------
// .env.executor is loaded by ./env.js (the FIRST import above), so every read
// below — and every module-scope read in the modules imported above — sees it.

const RPC_URL = process.env.RPC_URL
const PRIVATE_KEY = process.env.EXECUTOR_PRIVATE_KEY
const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const CONTRACT_ADDRESS = process.env.ORDER_EXECUTOR_ADDRESS
// [SPRINT-V3-P2 / ADR-013] v3 executor for the chain THIS keeper instance serves (CHAIN_ID).
// Unset/empty = v3 DISABLED — any order whose order_data carries maxSlippageBps (a v3-signed
// order) is SKIPPED + FLAGGED, never mis-routed to the v2 contract (see the dual-executor
// routing block in executeCycle). v2 orders are completely unaffected either way.
const V3_CONTRACT_ADDRESS = process.env.ORDER_EXECUTOR_V3_ADDRESS || ""
const FEE_COLLECTOR_ADDRESS = process.env.FEE_COLLECTOR_ADDRESS || ""
const API_URL = process.env.TERASWAP_API_URL || ""
// [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] NO default. This line used to parseInt the variable
// with a fallback of 1: an unset variable made a MAINNET keeper and "8453abc" made a Base one. Refuse here, at module scope, before any client exists — the chain id decides
// which orders are polled, which per-chain tables apply and which chain the RPC must prove it is.
const CHAIN_ID_RESOLUTION = parseChainIdEnv(process.env.CHAIN_ID)
if (!CHAIN_ID_RESOLUTION.ok) {
  console.error(`FATAL: ${CHAIN_ID_RESOLUTION.reason}`)
  console.error(`   (env file: ${ENV_FILE}) Refusing to boot.`)
  process.exit(1)
}
const CHAIN_ID = CHAIN_ID_RESOLUTION.chainId

// [CHORE-EXECUTOR-KEY-GUARD] Chains where a plaintext EXECUTOR_PRIVATE_KEY is acceptable (dev/testnet
// only -- no real funds). Every OTHER chain (mainnet 1, Base 8453, and any future production chain)
// requires a managed signer (KMS/Vault) unless an explicit override is set.
const TESTNET_CHAIN_IDS = new Set([11155111 /* Sepolia */, 84532 /* Base Sepolia */])

// [B-02] Flashbots Protect RPC -- prevents MEV/sandwich attacks on executor txs
const FLASHBOTS_RPC = process.env.FLASHBOTS_RPC_URL || ""

// [SPRINT-ORDER-ONCHAIN-FLOOR / P1a step 2] Explicit, documented override to
// permit PUBLIC-mempool submission on a public-mempool chain (e.g. Ethereum
// mainnet) with no private relay. Default OFF → the keeper fail-CLOSES rather
// than silently sandwiching a fill (mirrors ALLOW_PLAINTEXT_KEY). Base and other
// OP-stack chains use their private sequencer mempool and need no override.
const ALLOW_PUBLIC_MEMPOOL = process.env.ALLOW_PUBLIC_MEMPOOL === "true"

// [ADR-024 / feat/keeper-price-quorum] DEFILLAMA_CHAIN_SLUG and ETH_PRICED_ADDRESSES moved to
// price-sources.js (exported; slug map + Arbitrum WETH still manifest-pinned by
// arbitrum-plumbing.test.mjs there). The DCA reference price is now a per-leg quorum over
// Chainlink / DefiLlama / CoinGecko, fetched once per cycle by createCycleQuoteContext.

// [DCA-OBS] Freeze-observability env vars (all OPTIONAL, safe defaults; alerting
// is non-blocking and only fires when Telegram is configured via alert.js).
//   OUTFLOW_THRESHOLD_ETH  -- ETH leaving the executor wallet beyond own gas spend
//                             that counts as a "full alarm" unexplained outflow.
//                             Default 0.01 ETH. Drives the DOMINANT freeze signal.
//   ETH_USD_FEED           -- Chainlink ETH/USD aggregator (8 decimals). Values the
//                             wallet's ETH for the low-gas signal AND prices the ETH
//                             leg of the DCA oracle-floor reference. Unset ⇒ resolved
//                             per chain (eth-usd-feed.js); unknown chain ⇒ no read.
//   LOW_GAS_USD_THRESHOLD  -- USD value of the wallet's ETH below which we emit a
//                             low-gas alert. Default 5 (matches freeze-score GAS_LOW_USD).
//   LOW_GAS_ALERT_COOLDOWN_MS -- read by alert.js at alert time: re-alert cadence while the
//                             breach persists (default 3600000 = 1 h) + one recovery message.
const OUTFLOW_THRESHOLD_ETH = parseFloat(process.env.OUTFLOW_THRESHOLD_ETH || "0.01")
// [FIX-KEEPER-ETH-USD-FEED-CHAINAWARE] Chain-aware, FAIL-CLOSED ETH/USD aggregator resolution
// (eth-usd-feed.js, pinned to the app's chainlink-feeds.ts by a drift test). Replaces the previous
// "|| <mainnet address>" tail, which handed EVERY unlisted chain a codeless address — this is not
// only the low-gas alert: the SAME resolved feed is handed to the per-cycle quote context as the
// ETH leg's Chainlink source for the DCA price quorum [ADR-024]. An explicit ETH_USD_FEED still
// overrides, verbatim and first. A chain with no known aggregator now resolves to NULL (readEthUsd
// skips the read; the quorum's other sources carry the leg) rather than to another chain's feed.
const ETH_USD_FEED_RESOLUTION = resolveEthUsdFeed({ chainId: CHAIN_ID, envFeed: process.env.ETH_USD_FEED })
const ETH_USD_FEED = ETH_USD_FEED_RESOLUTION.feed
const LOW_GAS_USD_THRESHOLD = parseFloat(process.env.LOW_GAS_USD_THRESHOLD || "5")

// POLL_INTERVAL_MS (30s) + IDLE_POLL_INTERVAL_MS (300s) come from ./idle-backoff.js (imported above).
const MAX_BATCH = 5             // Max orders per cycle
const LOCK_TIMEOUT_MS = 60_000  // 60s -- unlock stale orders
// ── Gas Strategy Tiers ──────────────────────────────────────
// [FIX-KEEPER-GAS-TIER-BASE] Per-chain now (gas-tier.js) — mainnet keeps its original hardcoded
// values (30/80/100 gwei thresholds, 1.5/2.5/4 gwei priority, 2/2.5/3 base-fee multipliers,
// same unsuffixed env vars); Base (8453) gets its own regime derived from
// FILL-ECONOMICS-CALIBRATION.md's measured ~0.005-0.006 gwei live floor. Orders below ceiling but
// above their tier threshold may be deferred — this is intentional (see resolveGasTier below).

// Urgency thresholds
const EXPIRY_URGENCY_SECONDS = parseInt(process.env.GAS_EXPIRY_URGENCY_S || "7200") // 2 hours

// [chore/dca-resilience] Per-order CONSECUTIVE transient-failure tracking. A miss
// (no route this cycle, route/API hiccup, transient revert, momentary slippage)
// keeps the order ACTIVE and retries a later cycle with backoff (backoffMs); only
// a PERMANENT reason (classifyFailure) or the consecutive-failure CAP
// (MAX_CYCLE_FAILURES, default 8) marks it 'failed' — with the real reason. The
// count resets to 0 on any successful execution.
// [FIX-RETRY-CAP-RESTART] This Map is a same-process BACKOFF CACHE only. The count
// that decides retry-vs-fail is the row's orders.consecutive_failures (written by
// every ladder patch, read by planFailureHandling), and the cycle's backoff gate
// falls back to the row's last_attempt_at when this Map is empty — i.e. after a
// restart. The pinned-route path below still writes here (backoff reuse) but
// never persists a count, so it can never feed the ladder.
const orderRetries = new Map()   // orderId -> { count, lastAttempt }  (backoff cache)
// [ADR-026 / A73 S-1] orderId -> { streak, lastAttempt, reason, backoffMs }: consecutive INFRA misses
// (never counted, never persisted). The cycle gate backs an order off at the ladder's cadence on this
// streak so an outage does not re-attempt every order every tick; any order miss or fill clears it.
const orderInfraMisses = new Map()
// [SPRINT-P1B / ADR-014 (a)] orderId -> consecutive pinned-route reverts. Tracked separately from
// orderRetries because a pinned-route revert must NEVER walk the failure ladder to 'failed' — the
// order stays fillable until expiry. Cleared on any successful fill.
const pinnedRouteReverts = new Map()
// [ADR-024 / feat/keeper-price-quorum] orderId -> consecutive cycles SKIPPED for lack of a price
// quorum (0 sources, or 2 that disagree with no third). In-memory only, never persisted, never a
// failure-ladder input: a skip leaves the order untouched. Alert at SKIP_ALERT_CYCLES (order-
// floor.js); cleared the first cycle a price resolves again, and on any successful fill.
const quorumSkips = new Map()
// [goal 150b R5.2 / A114 S-5] The path's refusals that are the ORDER's own (its stored route can never be used): an
// `order` miss through the retry ladder (counted, backoff, failed at MAX_CYCLE_FAILURES), not straight back to the list.
// They used to unlock the row and come back every cycle with an alert each time (A114: 1,080 such orders kept an honest
// order waiting 74 cycles, 14.7 alerts per cycle).
const OWN_REFUSAL = Object.freeze({
  pinnedRouteUnusable: Object.freeze({ cause: MISS_CAUSE.ORDER, reason: "pinned-route-unusable" }),
  routerDataMismatch: Object.freeze({ cause: MISS_CAUSE.ORDER, reason: "router-data-mismatch" }),
})

// ── [ADR-028] Order-scan state (in memory only; a restart starts it empty) ──────────────────────
//   cycle            how many scans this process has run
//   client           the public client of the cycle in progress (the registry reader reads through it)
//   registry         what the chain last answered about each tokenIn's USD feed (trust-class.js)
//   calls            order id -> that row's canExecute call, built once per row (the signed fields never change);
//                    [goal 150b R3.1] only rows of the last complete read, at most CALL_CACHE_MAX of them
//   lastExamined     order id -> the scan in which a trusted row last got an answer (ceiling ordering)
//   firstSeen        order id -> the scan in which a trusted row was first seen (ceiling ordering: a row
//                    never examined waits from then, so new rows queue behind rows already waiting)
//   flagged          order ids already reported as having no executor on this keeper
//   lastActiveCount  the size of the last active set read (kept when a read fails outright)
//   rotation         where the untrusted rotation is, which rows kept their turn after a read error, and
//                    each row's strikes (untrusted-scan.js). It starts at a random position.
//   ready            the rows that answered "executable" and have not been executed yet, in order
//   reconcile        the orders whose fill is still to be recorded from the chain; they are HELD meanwhile
//   absence          which order ids were absent from the last COMPLETE read (state is dropped at the second)
//   alerts           at most one ops alert of a kind per hour
//   now              this cycle's numbers (the `scan …` line and /health)
const scanState = {
  cycle: 0,
  client: null,
  registry: null,
  calls: new Map(),
  lastExamined: new Map(),
  firstSeen: new Map(),
  flagged: new Set(),
  lastActiveCount: 0,
  rotation: createUntrustedRotation({ random: () => Math.random() }),
  ready: createReadyQueue(),
  reconcile: createReconcileList(),
  absence: { infra: createAbsenceTracker(), scan: createAbsenceTracker() },
  alerts: createAlertGate({ now: () => Date.now() }),
  now: emptyScanStats(UNTRUSTED_POOL_MAX),
  // [goal 150b R3.5] The rows the previous process left `executing`, reconciled from the chain before any unlock.
  boot: createBootReconcile({ chainId: CHAIN_ID }),
  // [goal 184b §2] The rows with another party's status after a lost receipt: their own lookup (runBootReconcile), so that a
  // read of theirs that fails holds nothing and delays nothing (`boot` above is origin/main's, alone in heldIds()).
  bootMarked: createBootReconcile({ chainId: CHAIN_ID }),
}

// ── [goal 158] Split DCA ("basket"): the tables' state and their adapter ─────────────────────────
// basketTables  off (no probe ran) | missing (production today: one line at boot and once an hour, no basket code) |
//               present | unknown (the boot probe failed; the cycle's basket read decides). Details C.3.
// basketClock   unix seconds that never step back in this process (B.5): the coordinator's clock and the pre-lock check's
// basketStep    one basket read, the decisions and the picks of each cycle (B.3 to B.8); basketCycle: the last answer
const basketTables = createBasketTables({ log, nowMs: () => Date.now(), chainId: CHAIN_ID })
const basketClock = createBasketClock(() => Date.now())
// [goal 167 A] legRowsNow: the leg rows the basket step read this cycle, whole (`select=*`), kept for the lost-receipt
// catch-up (catchUpLegFills), which makes no request of its own for them. null until the step reads them this cycle.
let legRowsNow = null
const basketDbRaw = createBasketDb({ supabaseFetch, chainId: CHAIN_ID })
const basketDb = {
  ...basketDbRaw,
  readLegRows: async (orderHashes) => {
    const rows = await basketDbRaw.readLegRows(orderHashes)
    legRowsNow = rows
    return rows
  },
}
const basketStep = createBasketStep({
  db: basketDb,
  tables: basketTables,
  chainId: CHAIN_ID,
  clock: basketClock,
  log,
  orderHashOf: (row) => orderTargetOf(row)?.orderHash?.toLowerCase() ?? null,
})
let basketCycle = null
// basketStatsNow  this cycle's basket numbers (null until the basket step runs this cycle): the `scan …` line's tail and
//                 /health. [goal 158b §2] `held` (legs kept out of the scan) is added by keepLegsOutOfScan.
let basketStatsNow = null
// [goal 158b §3, A118 S-2] basketCapability  keeper_runtime_config.basket_capable as a live statement: written with its
// stamp basket_capable_at at boot, refreshed at most once a minute while capable (every tick: the cycle and the idle
// probe), false at once on drift, false at shutdown (basket-capability.js; readers: true AND the stamp under 5 minutes
// old). /health `capable` and `capableAt` are what this process last stored.
// [goal 158c §1, A118b R2-1] It follows the basket reads' evidence (basketStep.lastRead, failingSince), by the clock:
// `true` only when the most recent basket read answered and is at most 2 minutes old; false once reads have failed for
// 5 minutes in a row. On an idle chain the probe tick makes that read once a minute (basketProbeTick).
// [goal 162 D, A118c R3-1] And not while the basket step is slow (basketStep.stepSlow): no refresh, no false.
// [goal 158b §4] The chains this keeper may be basket-capable on (BASKET_CHAINS; default 8453: SPEC §1, phase 1 is
// Base). Read once at load; an unparseable value means the default and is said at boot (basketConditions).
const BASKET_CHAINS = readBasketChains(process.env.BASKET_CHAINS)
const BASKET_CHAIN_LISTED = BASKET_CHAINS.chains.includes(CHAIN_ID)
const basketCapability = createBasketCapability({ db: basketDb, tables: basketTables, reads: () => ({ lastRead: basketStep.lastRead, failingSince: basketStep.failingSince, stepSlow: basketStep.stepSlow }), chainId: CHAIN_ID, log, nowMs: () => Date.now() })
// basketLegs    which rows are Split DCA legs (basket-legs.js: a basket set on the row, or a leg hash) (B.1, B.2)
const basketLegs = createLegIndex({ orderHashOf: (row) => orderTargetOf(row)?.orderHash ?? null, active: () => basketTables.active() })

// [goal 150b R3.4] SIGINT / SIGTERM: no new order is started, the order in flight finishes, then the process exits
// (the handlers are at the end of this file; main() attaches the cycle loop).
// [goal 158b §3] Before the exit: basket_capable=false (basket-capability.js stop()), beside the running cycle's end, at
// most 2 s from the signal (shutdown.js BEFORE_EXIT_LIMIT_MS); it never delays the order in flight.
const shutdown = createShutdown({ exit: (code) => process.exit(code), log: (msg) => log(msg), beforeExit: () => basketCapability.stop() })

// [goal 150b R5.3 / A114 S-5] Every ops alert of this process goes through one gate: at most one alert of a kind per
// OPS_ALERT_COOLDOWN_MS (default 10 minutes; 0 = every alert sends), the suppressed ones counted in the next. Alerts
// about a sent transaction, a freeze or a reconcile are never held back (alert.js OPS_ALERT_NEVER_SUPPRESSED). Read
// once at load (env.js has loaded the env file by then).
const opsAlertGate = createOpsAlertGate({ send: (p, score) => sendOpsAlert(p, score), cooldownMs: readOpsAlertCooldownMs(), now: () => Date.now() })
/** The keeper's alertOps: alert.js's, through the cooldown. Same arguments and answer (null when it was held back). */
async function alertOps(p, score) {
  return opsAlertGate.alert(p, score)
}

// [ADR-028 §4.7] The executor's own count of executions of a DCA order (public mapping, v2 and v3).
const DCA_EXECUTIONS_ABI = [
  {
    name: "dcaExecutions",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "orderHash", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
]

// [goal 184 C3] The executor's own cancelled state of an order (public mapping `cancelledOrders(bytes32) -> bool`, v2 and v3:
// TeraSwapOrderExecutor.sol:146, TeraSwapOrderExecutorV3.sol:173; set by cancelOrder, :579 / :639).
const CANCELLED_ORDERS_ABI = [
  {
    name: "cancelledOrders",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "", type: "bytes32" }],
    outputs: [{ name: "", type: "bool" }],
  },
]

// [DCA-OBS] Cross-cycle freeze-observability state (in-memory only; never persisted).
//   seenDcaOrderIds          -- DCA order ids already announced via alertNewDcaPosition.
//   consecutiveExecFailures  -- back-to-back executeOrder failures (drives a freeze signal;
//                               reset to 0 on any successful execution).
//   rpcDown                  -- last cycle could not read chain state (RPC unreachable).
//   freezeAlertedState       -- the frozen flag last alerted on, so we alert ONCE per
//                               state transition (null = never alerted this run).
const seenDcaOrderIds = new Set()
let consecutiveExecFailures = 0
let rpcDown = false
let freezeAlertedState = null
// [fix/executor-alert-masking-rpc-auth] The process's RPC-auth monitor (rpc-auth.js), created in
// main() once the boot gates pass; null before that (callers then keep today's handling).
let rpcAuthMonitor = null
// [PERF-KEEPER-IDLE-BACKOFF] The last IDLE cycle's observability context, held until the next
// successful cycle-start balance read closes its outflow window (see endCycleObservability).
const idleBalanceCarry = createIdleBalanceCarry()

// ---- Chain config (minimal, supports any chain ID) ---------------------

const chain = {
  id: CHAIN_ID,
  name: "ethereum",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  // `|| ""` only keeps this literal well-formed at module scope; validateConfig() refuses an unset
  // or blank RPC_URL before this object is ever handed to a transport.
  rpcUrls: { default: { http: [RPC_URL || ""] } },
}

// ---- Validate config ---------------------------------------------------

function validateConfig() {
  const required = {
    RPC_URL,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SUPABASE_KEY,
  }

  // [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] Blank counts as missing: a whitespace-only value is
  // present to `!v` but useless to a transport, and would otherwise surface as a confusing
  // transport error instead of the variable's name.
  const isBlank = (v) => v === undefined || v === null || String(v).trim() === ""
  const missing = Object.entries(required)
    .filter(([, v]) => isBlank(v))
    .map(([k]) => k)

  if (missing.length > 0) {
    console.error(`FATAL: Missing required env vars: ${missing.join(", ")}`)
    console.error(`   (env file: ${ENV_FILE}) Copy .env.executor.example -> ${ENV_FILE} and fill in values`)
    process.exit(1)
  }

  // [A6-KEEPER-BOOT-GATE-OPTIONAL-V2] ORDER_EXECUTOR_ADDRESS is required only when
  // ORDER_EXECUTOR_V3_ADDRESS is absent: a v3-only chain (Arbitrum One has no v2 OrderExecutor)
  // boots with v3 alone. A keeper with NEITHER address still fails closed right here — both
  // variables named, before any RPC client exists. The chain-verify gate in main() re-checks the
  // same rule against its own contracts array as a backstop.
  if (!CONTRACT_ADDRESS && !V3_CONTRACT_ADDRESS) {
    console.error(
      "FATAL: no executor contract configured — set ORDER_EXECUTOR_ADDRESS (v2) and/or " +
        "ORDER_EXECUTOR_V3_ADDRESS (v3). A keeper with neither has nothing to verify or execute.",
    )
    console.error("   Copy .env.executor.example -> .env.executor and fill in values")
    process.exit(1)
  }

  // [C-02/B-01] Validate that at least one signing method is configured.
  // [CHORE-KEEPER-HARDENING / P5a] An unwired VAULT_ADDR does NOT count as a
  // managed signer (signer-guard.VAULT_WIRED=false), so it can neither satisfy
  // "a signer exists" on its own nor suppress the plaintext-key FATAL below.
  const hasKms = !isBlank(process.env.KMS_KEY_ID)
  const hasVault = !isBlank(process.env.VAULT_ADDR)
  const hasKey = !isBlank(PRIVATE_KEY)
  const signerKind = resolveSignerKind({ hasKms, hasVaultConfigured: hasVault, hasKey })

  if (signerKind === "none") {
    console.error("FATAL: No usable signing method configured.")
    console.error("   Set KMS_KEY_ID (recommended) or EXECUTOR_PRIVATE_KEY (VAULT_ADDR is not yet wired).")
    process.exit(1)
  }

  // [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] KMS_REGION has no default any more. kms-signer.js used
  // to fall back to us-east-1, and the region is identity-bearing: a bare key id or alias names a
  // DIFFERENT key (or none) in every region, and two keepers on one host each have their own key.
  if (hasKms && isBlank(process.env.KMS_REGION)) {
    console.error("FATAL: Missing required env vars: KMS_REGION (required with KMS_KEY_ID — no default region)")
    console.error(`   (env file: ${ENV_FILE}) Set KMS_REGION to the region of the KMS key this instance signs with.`)
    process.exit(1)
  }

  if (hasKey && !hasKms && !vaultCountsAsManagedSigner(hasVault)) {
    // [EX-01 / CHORE-EXECUTOR-KEY-GUARD] A plaintext EXECUTOR_PRIVATE_KEY controls real funds on any
    // PRODUCTION chain, so it is FATAL on every chain that is NOT an explicit testnet (mainnet 1, Base
    // 8453, and any future prod chain). Prefer KMS_KEY_ID (AWS KMS) / VAULT_ADDR (HashiCorp Vault).
    // Escape hatch: ALLOW_PLAINTEXT_KEY (generic) or ALLOW_PLAINTEXT_KEY_MAINNET (back-compat alias).
    const allowPlaintext = !!process.env.ALLOW_PLAINTEXT_KEY || !!process.env.ALLOW_PLAINTEXT_KEY_MAINNET
    if (TESTNET_CHAIN_IDS.has(CHAIN_ID)) {
      console.warn(`WARNING: Using plaintext EXECUTOR_PRIVATE_KEY on testnet (CHAIN_ID=${CHAIN_ID}) -- migrate to KMS/Vault before any production chain!`)
    } else if (allowPlaintext) {
      console.warn(`WARNING: plaintext EXECUTOR_PRIVATE_KEY accepted on production CHAIN_ID=${CHAIN_ID} via an explicit override (ALLOW_PLAINTEXT_KEY) -- this is DANGEROUS; migrate to KMS/Vault.`)
    } else {
      console.error(`FATAL: plaintext EXECUTOR_PRIVATE_KEY is not allowed on production chain CHAIN_ID=${CHAIN_ID}.`)
      console.error("   Configure KMS_KEY_ID (AWS KMS) or VAULT_ADDR (HashiCorp Vault) instead.")
      console.error("   To intentionally run with a plaintext key, set ALLOW_PLAINTEXT_KEY=true (or ALLOW_PLAINTEXT_KEY_MAINNET).")
      process.exit(1)
    }
  }

  // [CHORE-KEEPER-HARDENING / P5a] Startup assertion: surface the RESOLVED signer
  // kind so a plaintext-behind-VAULT_ADDR downgrade can never be silent. Anything
  // unsafe on a production chain has already been FATAL'd above (fail-closed).
  console.log(
    `[C-02] Resolved signer: ${signerKind}` +
      (signerKind === "plaintext" ? " (plaintext key -- prefer KMS on production)" : ""),
  )
}

// ---- ABI (JSON format for viem) ----------------------------------------

const ORDER_EXECUTOR_ABI = [
  {
    name: "canExecute",
    type: "function",
    stateMutability: "view",
    inputs: [
      {
        name: "order",
        type: "tuple",
        components: [
          { name: "owner", type: "address" },
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "minAmountOut", type: "uint256" },
          { name: "orderType", type: "uint8" },
          { name: "condition", type: "uint8" },
          { name: "targetPrice", type: "uint256" },
          { name: "priceFeed", type: "address" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "router", type: "address" },
          { name: "routerDataHash", type: "bytes32" },
          { name: "dcaInterval", type: "uint256" },
          { name: "dcaTotal", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
    ],
    outputs: [
      { name: "canExec", type: "bool" },
      { name: "reason", type: "string" },
    ],
  },
  {
    name: "executeOrder",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "order",
        type: "tuple",
        components: [
          { name: "owner", type: "address" },
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "minAmountOut", type: "uint256" },
          { name: "orderType", type: "uint8" },
          { name: "condition", type: "uint8" },
          { name: "targetPrice", type: "uint256" },
          { name: "priceFeed", type: "address" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "router", type: "address" },
          { name: "routerDataHash", type: "bytes32" },
          { name: "dcaInterval", type: "uint256" },
          { name: "dcaTotal", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
      { name: "routerData", type: "bytes" },
    ],
    outputs: [],
  },
]

// [SPRINT-V3-P2 / ADR-013 §1] v3 ABI subset — the ONLY struct difference from v2 is
// maxSlippageBps (uint16) inserted right after minAmountOut, mirroring
// contracts/order-engine/TeraSwapOrderExecutorV3.sol's Order struct field-for-field (audited SHA
// 954c415). Selected per-order by the dual-executor routing in executeCycle — never used for a
// v2 order.
const ORDER_EXECUTOR_V3_ABI = [
  {
    name: "canExecute",
    type: "function",
    stateMutability: "view",
    inputs: [
      {
        name: "order",
        type: "tuple",
        components: [
          { name: "owner", type: "address" },
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "minAmountOut", type: "uint256" },
          { name: "maxSlippageBps", type: "uint16" },
          { name: "orderType", type: "uint8" },
          { name: "condition", type: "uint8" },
          { name: "targetPrice", type: "uint256" },
          { name: "priceFeed", type: "address" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "router", type: "address" },
          { name: "routerDataHash", type: "bytes32" },
          { name: "dcaInterval", type: "uint256" },
          { name: "dcaTotal", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
    ],
    outputs: [
      { name: "canExec", type: "bool" },
      { name: "reason", type: "string" },
    ],
  },
  {
    name: "executeOrder",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "order",
        type: "tuple",
        components: [
          { name: "owner", type: "address" },
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "minAmountOut", type: "uint256" },
          { name: "maxSlippageBps", type: "uint16" },
          { name: "orderType", type: "uint8" },
          { name: "condition", type: "uint8" },
          { name: "targetPrice", type: "uint256" },
          { name: "priceFeed", type: "address" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "router", type: "address" },
          { name: "routerDataHash", type: "bytes32" },
          { name: "dcaInterval", type: "uint256" },
          { name: "dcaTotal", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
      { name: "routerData", type: "bytes" },
    ],
    outputs: [],
  },
]

// Chainlink price feed ABI (for debug logging)
const PRICE_FEED_ABI = [
  {
    name: "latestRoundData",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
]

// ---- Types -------------------------------------------------------------

function orderTypeToEnum(type) {
  switch (type) {
    case "limit": return 0
    case "stop_loss": return 1
    case "dca": return 2
    default: return 0
  }
}

// ---- Supabase helpers --------------------------------------------------

/**
 * [goal 187 §5] Every keeper database request has a time limit. A caller's own signal is kept (the scan's reads:
 * SCAN_READ_TIMEOUT_MS; the basket reads: their own); any other request, every write included, gets this one. Before, a
 * write had none, and a database that never answered held the cycle (and the order's lock) for as long as it hung.
 * A request that runs out of it throws a TimeoutError: for a WRITE that is an unknown outcome (it may have landed), never
 * "not written" (outcomeUnknown below). Every caller of a write already handles a thrown request; each status-moving one
 * is shown to treat a timed-out write as unknown in db-write-timeout.test.mjs.
 */
const DB_REQUEST_TIMEOUT_MS = 15_000

/** [goal 187 §5] A thrown database request whose outcome is unknown: its time limit ran out, or it was aborted. */
const outcomeUnknown = (err) => err?.name === "TimeoutError" || err?.name === "AbortError"

async function supabaseFetch(path, options = {}) {
  const url = `${SUPABASE_URL}/rest/v1/${path}`
  const res = await fetch(url, {
    ...options,
    signal: options.signal ?? AbortSignal.timeout(DB_REQUEST_TIMEOUT_MS), // [goal 187 §5]
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  })
  return res
}

// [ADR-028 §4.2] The idle probe of main()'s runTick: is there ANY active order on this chain? One id,
// no RPC. (The cycle itself reads every active order: readActiveOrders below.)
async function fetchActiveOrders() {
  // [CHORE-ORDER-API-CHAIN-AWARE] Scoped by the keeper's configured chain, like every orders read: a
  // per-chain keeper only ever sees its OWN chain's rows.
  // [ADR-028 / details B.7] A scan read: 10 s at most (a hung read used to hang the keeper).
  const res = await supabaseFetch(`orders?status=eq.active&chain_id=eq.${CHAIN_ID}&select=id&order=created_at.asc&limit=1`, {
    signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS),
  })
  if (!res.ok) {
    console.error(`  Supabase fetch error (idle probe): HTTP ${res.status}`)
    return []
  }
  const data = await jsonOf(res) // [goal 150b R6.2] a body that is not JSON: its status and "not JSON", no body text
  return Array.isArray(data) ? data : []
}

// [ADR-028 §4.2 / details B.2] EVERY active order of this keeper's chain, by keyset pages of 500 ordered
// by (created_at, id). Before, the cycle read the 15 oldest (`limit=${MAX_BATCH * 3}`), so 15 orders that
// never become executable hid every newer one (SEC-4). A page error ends the reading for this cycle and
// keeps the rows read so far (`complete: false`); nothing is reset by it. Never throws.
// [CHORE-ORDER-API-CHAIN-AWARE] chain_id=eq.CHAIN_ID is part of every page (order-scan.js activeOrdersPath).
// [details B.7] Each page has SCAN_READ_TIMEOUT_MS (10 s) to answer. [goal 187 §5] Every other database request has
// supabaseFetch's DB_REQUEST_TIMEOUT_MS (15 s), the writes and the reads made while a fill is recorded included (before:
// only the scan's reads had a limit).
// [goal 150b R3.1 / audit A114 S-1] Each row is kept as a SCAN RECORD (scanRecordOf): the few fields the scan reads, and
// its canExecute call built once; the page's full rows are dropped as soon as the next page is asked for. The rows the
// execution path takes are read again, whole, by id (readRowsForPath): at most MAX_BATCH * 3 per cycle.
async function readActiveOrders() {
  return readActiveRows({
    fetchPage: async (after) => {
      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return jsonOf(res)
    },
    keep: scanRecordOf,
  })
}

/**
 * [goal 150b R6.2 / A114 L-2] A scan read's JSON. A body that is not JSON (a platform page, a proxy's text) is an error
 * that names the HTTP status and "not JSON", never a word of the body: the parser's own message quoted its first
 * characters into the log line.
 */
async function jsonOf(res) {
  try {
    return await res.json()
  } catch {
    throw new Error(`HTTP ${res.status}: not JSON`)
  }
}

/**
 * [goal 150b R3.1] What the scan keeps of one row for the rest of the cycle: the fields the scan reads (the expiry, the
 * class's two signed fields, the retry state the backoff check reads) and the row's canExecute call. Measured (A114):
 * a whole row plus its cached call was about 4.4 KB retained per order; a scan record is the call (shared with the
 * cache) and a few short strings.
 */
function scanRecordOf(row) {
  const od = row.order_data && typeof row.order_data === "object" ? row.order_data : null
  return {
    id: row.id,
    created_at: row.created_at,
    status: row.status,
    expiry: row.expiry,
    order_type: row.order_type,
    consecutive_failures: row.consecutive_failures,
    last_attempt_at: row.last_attempt_at,
    order_data: od ? { tokenIn: od.tokenIn, priceFeed: od.priceFeed } : null,
    scanCall: canExecuteCallFor(row),
    // [goal 150b R5.1, 150c R2-1(b)] a non-DCA order whose pinned route the path refuses: failed at first contact
    routeNotCommitted: isRouteNotCommitted(row.order_type, od),
    // [goal 158 details B.1] what tells a Split DCA leg (basket-legs.js keyOf): null for a row that can never be one
    basketLeg: basketLegs.keyOf(row),
  }
}

/**
 * [goal 150b R5.1, 150c R2-1(b)] Mark non-DCA orders whose pinned route the path refuses (pinned-route.js
 * isRouteNotCommitted) `failed` / route_not_committed: they can never execute. ONE write and ONE log line per
 * ROUTE_NOT_COMMITTED_CHUNK orders (A114/A114b measured floods of 1,080 such orders), no alert. Only rows still active
 * are touched. Never throws; a write that fails is tried again next cycle (the rows stay out of the scan meanwhile).
 */
const ROUTE_NOT_COMMITTED_CHUNK = 100
async function failRouteNotCommitted(records) {
  for (let i = 0; i < records.length; i += ROUTE_NOT_COMMITTED_CHUNK) {
    const chunk = records.slice(i, i + ROUTE_NOT_COMMITTED_CHUNK)
    const what = `${chunk.length} order(s) (${chunk.slice(0, 3).map((r) => `${r.id.slice(0, 8)}...`).join(", ")}${chunk.length > 3 ? ", ..." : ""})`
    try {
      const res = await supabaseFetch(`orders?id=in.(${chunk.map((r) => r.id).join(",")})&status=eq.active&chain_id=eq.${CHAIN_ID}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(buildOrderFailurePatch(FAILURE_REASON.ROUTE_NOT_COMMITTED, new Date().toISOString())),
      })
      if (!res.ok) {
        log(`  WARNING: ${what} NOT marked ${FAILURE_REASON.ROUTE_NOT_COMMITTED} (HTTP ${res.status}) -- tried again next cycle`)
        continue
      }
    } catch (err) {
      // [goal 187 §5] a write that timed out may have landed: its outcome is unknown, never "not marked"
      if (outcomeUnknown(err)) log(`  WARNING: ${what}: the write marking them ${FAILURE_REASON.ROUTE_NOT_COMMITTED} timed out, its outcome unknown (${redactError(err, { max: 80 })}) -- read again next cycle`)
      else log(`  WARNING: ${what} NOT marked ${FAILURE_REASON.ROUTE_NOT_COMMITTED} (${redactError(err, { max: 80 })}) -- tried again next cycle`)
      continue
    }
    for (const r of chunk) {
      scanState.rotation.forget(r.id)
      scanState.ready.remove(r.id)
      orderRetries.delete(r.id)
      quorumSkips.delete(r.id)
      clearInfraMisses(orderInfraMisses, r.id)
    }
    stats.failedRouteNotCommitted += chunk.length
    log(`  ${what} FAILED -- reason=${FAILURE_REASON.ROUTE_NOT_COMMITTED}: orders that are not DCA and have no stored route matching the signed routerDataHash can never execute`)
  }
}

/**
 * [goal 150b R3.1] The rows the execution path gets this cycle, read again whole (`select=*`, as the path always read
 * them) by id, still `active`, in the order of `records`. A row that is no longer active is left out (it would not have
 * locked). A failed read gives the path nothing this cycle: a read error, the ready list keeps every row. Never throws.
 */
async function readRowsForPath(records) {
  if (records.length === 0) return []
  try {
    const ids = records.map((r) => r.id).join(",")
    const res = await supabaseFetch(`orders?id=in.(${ids})&status=eq.active&chain_id=eq.${CHAIN_ID}&select=*`, { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const rows = await jsonOf(res)
    if (!Array.isArray(rows)) throw new Error("the answer is not a list")
    const byId = new Map(rows.filter((r) => r && typeof r.id === "string").map((r) => [r.id, r]))
    return records.map((r) => byId.get(r.id)).filter(Boolean)
  } catch (err) {
    scanState.now.readErrors++
    log(`  The ${records.length} ready order(s) could not be read for the execution path (${redactError(err, { max: 80 })}) -- none is attempted this cycle; the ready list is unchanged`)
    return []
  }
}

/**
 * [goal 150b R3.3] Ops alert when the process's resident memory passes RSS_ALERT_ABOVE_BYTES (200 MB; pm2 restarts the
 * process at 256 MB, ecosystem.config.cjs). At most once an hour (scanAlert). Never throws.
 */
async function checkProcessMemory() {
  let rss = 0
  try {
    rss = process.memoryUsage.rss()
  } catch {
    return
  }
  if (rss > RSS_ALERT_ABOVE_BYTES) {
    await scanAlert(
      "memory",
      `The keeper on chain ${CHAIN_ID} uses ${Math.round(rss / 1_048_576)} MB of memory (alert above ${RSS_ALERT_ABOVE_BYTES / 1_048_576} MB; pm2 restarts it at 256 MB). ${scanState.lastActiveCount} active order(s) were read last cycle.`,
    )
  }
}

/** [ADR-028] The feed registry of this chain's executor, read through the cycle's public client. */
function scanRegistry() {
  if (!scanState.registry) {
    scanState.registry = createFeedRegistry({
      readFeeds: createRegistryReader({ call: (req) => scanState.client.call(req), v3Address: V3_CONTRACT_ADDRESS }),
      now: () => Date.now(),
    })
  }
  return scanState.registry
}

/**
 * [ADR-028] A row's own canExecute call: `{ to, data, abi }`; `{ blocked }` when this keeper has no executor
 * for it; null when its order_data cannot be turned into an order. Built once per row. The executor and the
 * struct are chosen exactly as the execution path chooses them (resolveExecutorRouting, buildOrderStruct).
 */
function canExecuteCallFor(dbOrder) {
  // [goal 150b R3.1] A scan record carries its call (built from the whole row when the page was read).
  if (Object.hasOwn(dbOrder, "scanCall")) return dbOrder.scanCall
  if (scanState.calls.has(dbOrder.id)) return scanState.calls.get(dbOrder.id)
  let entry = null
  try {
    const od = dbOrder.order_data
    if (od) {
      // (Named `route`, not `routing`: the app's test utility keeper-order-struct.ts slices the execution
      // path's own `const routing = …` call out of this file and requires that text to occur exactly once.)
      const route = resolveExecutorRouting({
        orderData: od,
        v2Address: CONTRACT_ADDRESS,
        v2Abi: ORDER_EXECUTOR_ABI,
        v3Address: V3_CONTRACT_ADDRESS,
        v3Abi: ORDER_EXECUTOR_V3_ABI,
      })
      if (!route.ok) entry = { blocked: "v3" }
      else if (!route.isV3 && !CONTRACT_ADDRESS) entry = { blocked: "v2" }
      else {
        entry = {
          to: route.execAddress,
          abi: route.execAbi,
          data: encodeFunctionData({
            abi: route.execAbi,
            functionName: "canExecute",
            args: [buildOrderStruct(od, route.isV3), dbOrder.signature],
          }),
        }
      }
    }
  } catch {
    entry = null // a malformed order_data or signature: this row cannot be asked
  }
  // [goal 150b R3.1] At most CALL_CACHE_MAX entries: the oldest goes first (it is rebuilt from its row if needed again).
  while (scanState.calls.size >= CALL_CACHE_MAX) scanState.calls.delete(scanState.calls.keys().next().value)
  scanState.calls.set(dbOrder.id, entry)
  return entry
}

/** [ADR-028] canExecute's answer from its return data: true / false, or null when it does not decode. */
function decodeCanExecute(abi, data) {
  try {
    const [canExec] = decodeFunctionResult({ abi, functionName: "canExecute", data })
    return canExec === true
  } catch {
    return null
  }
}

/** [goal 184 C3] The executor's hash of an order struct (getOrderHash = EIP-712 hashStruct over canExecute's Order). */
function orderHashOf(abi, orderStruct) {
  const fields = abi.find((f) => f.name === "canExecute").inputs[0].components.map(({ name, type }) => ({ name, type }))
  return hashStruct({ data: orderStruct, primaryType: "Order", types: { Order: fields } })
}

/** [goal 184 C3] The order a canExecute call asks about, and its executor: the struct is decoded from the call itself. */
function orderTargetOfCall(call) {
  try {
    const { args } = decodeFunctionData({ abi: call.abi, data: call.data })
    return { orderHash: orderHashOf(call.abi, args[0]), address: call.to }
  } catch {
    return null
  }
}

/** [goal 184 C3] canExecute's reason from its return data (a string), or null when it does not decode. */
function decodeCanExecuteReason(abi, data) {
  try {
    const [, reason] = decodeFunctionResult({ abi, functionName: "canExecute", data })
    return typeof reason === "string" ? reason : null
  } catch {
    return null
  }
}

/**
 * [ADR-028] A row this keeper has no executor for is never asked, so it never reaches the execution path's
 * own skip-and-flag (which stays, for a row that does). Flagged here, once per order per process.
 */
async function flagUnroutable(dbOrder, which) {
  if (scanState.flagged.has(dbOrder.id)) return
  scanState.flagged.add(dbOrder.id)
  const variable = which === "v3" ? "ORDER_EXECUTOR_V3_ADDRESS" : "ORDER_EXECUTOR_ADDRESS"
  log(`  Order ${dbOrder.id.slice(0, 8)}... -- ${which} order but ${variable} is unset on this keeper -- not asked, left active`)
  try {
    await alertOps(
      { kind: "submission-blocked", id: dbOrder.id, detail: `${which} order ${dbOrder.id} received but ${variable} is unset for chain ${CHAIN_ID} -- it is not examined until that executor is configured` },
      TIER_WARN_THRESHOLD,
    )
  } catch {}
}

/**
 * [ADR-028 / owner answer 4b, 2026-11-30] The cycle now reads every active row, so it meets every row whose
 * expiry has passed. They are marked `expired` by ONE write (the status the loop below gives a row it meets,
 * one write each). Never throws; a write that fails is tried again next cycle.
 */
async function expireOverdueOrders(nowSec, overdue, held) {
  try {
    const notHeld = held.size > 0 ? `&id=not.in.(${[...held].join(",")})` : ""
    const res = await supabaseFetch(`orders?status=eq.active&chain_id=eq.${CHAIN_ID}&expiry=lt.${nowSec}${notHeld}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "expired", updated_at: new Date().toISOString() }),
    })
    if (!res.ok) {
      log(`  WARNING: ${overdue.length} order(s) past their expiry NOT marked expired (HTTP ${res.status}) -- tried again next cycle`)
      return false
    }
  } catch (err) {
    // [goal 187 §5] a write that timed out may have landed: its outcome is unknown, never "not marked"
    if (outcomeUnknown(err)) log(`  WARNING: ${overdue.length} order(s) past their expiry: the write marking them expired timed out, its outcome unknown (${redactError(err, { max: 80 })}) -- read again next cycle`)
    else log(`  WARNING: ${overdue.length} order(s) past their expiry NOT marked expired (${redactError(err, { max: 80 })}) -- tried again next cycle`)
    return false
  }
  for (const o of overdue) {
    orderRetries.delete(o.id)
    quorumSkips.delete(o.id)
    clearInfraMisses(orderInfraMisses, o.id)
  }
  log(`  ${overdue.length} order(s) past their expiry marked expired`)
  return true
}

/**
 * [ADR-028 §4.8 / details B.9] One ops alert about the scan, at most once per hour per kind. The detail is
 * built from counts and ids only; alertOps redacts it again. Never throws.
 */
async function scanAlert(kind, detail) {
  if (!scanState.alerts.allow(kind)) return
  try {
    await alertOps({ kind, detail: `${detail} Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.` }, TIER_WARN_THRESHOLD)
  } catch { /* alert is best-effort */ }
}

/** [ADR-028 §4.8 / details B.9] The cycle's one `scan …` line, and the same numbers for /health. */
function reportScan(executed) {
  const scan = scanState.now
  scan.executed = executed
  scan.ready = scanState.ready.size
  stats.scan = { ...scan, at: new Date().toISOString() }
  stats.scanReadErrors += scan.readErrors
  // [goal 158 details D.2] While the basket tables are there: four more numbers on the line, and /health stats.baskets
  // with the last blocked reason of each blocked basket. Tables missing: the line is exactly the one before.
  // [goal 158b §2, A118 S-3] In every state the basket code runs in (present, unknown, drift) the line ends with six
  // numbers, so a failed read never looks like "no baskets": `baskets=12?` is the last good count when this cycle has no
  // good read of its own (its read failed, or the step did not run), and `basket_read_errors` counts the failed reads.
  const baskets = basketTables.active() ? (basketStatsNow ?? { baskets: basketStep.lastGoodCount ?? 0, fresh: false, decided: 0, picks: 0, blocked: 0, held: 0, stopped: 0, chainAhead: 0, unfunded: 0, basketReadErrors: 0, failingCycles: basketStep.failingCycles }) : null
  const blocked = basketStep.blockedReport()
  stats.baskets = {
    tables: basketTables.state,
    capable: basketCapability.stored,
    capableAt: basketCapability.storedAt,
    // [goal 158c §2] basketDeadline: 1 when the basket step reached its deadline this cycle, else 0
    ...(baskets === null ? {} : { baskets: baskets.baskets, fresh: baskets.fresh, decided: baskets.decided, picks: baskets.picks, blocked: baskets.blocked, held: baskets.held, stopped: baskets.stopped, chainAhead: baskets.chainAhead ?? 0, unfunded: baskets.unfunded ?? 0, basketReadErrors: baskets.basketReadErrors, failingCycles: baskets.failingCycles, basketDeadline: baskets.deadline === 1 ? 1 : 0 }),
    blockedTotal: blocked.total,
    lastBlocked: blocked.list,
    at: new Date().toISOString(),
  }
  log(`  ${formatScanLine(scan, baskets)}`)
}

/**
 * [ADR-028 §4.5] Is this row inside a backoff window right now? The SAME two checks the execution path
 * makes before it locks a row (the retry ladder's window, then the infra-miss window), so that a row the
 * path would skip without doing anything does not take one of the cycle's places. Pinned to the path's
 * own expressions by ready-queue-cycle.test.mjs.
 */
function inRetryBackoff(dbOrder, nowMs) {
  const retryState = orderRetries.get(dbOrder.id) || readPersistedRetryState(dbOrder)
  if (isInBackoffWindow({ count: retryState.count, lastAttempt: retryState.lastAttempt, nowMs })) return true
  const infraState = orderInfraMisses.get(dbOrder.id)
  return Boolean(infraState && isInBackoffWindow({ count: infraState.streak, lastAttempt: infraState.lastAttempt, nowMs }))
}

/**
 * [ADR-028 §4.7 / details B.6] The two writes that record a confirmed fill go through this. There is NO
 * time limit on them. A write that throws or is refused does not make the attempt "failed" (the fill is on
 * the chain): `ok()` turns false and the caller holds the order for reconciliation.
 */
function fillWrites() {
  let ok = true
  return {
    /** The order patch (patchOrderRow's promise). Resolves to its Response, or null when it threw. */
    async patch(pending) {
      try {
        const res = await pending
        if (!res || res.ok !== true) ok = false
        return res
      } catch (err) {
        ok = false
        console.error("  A write after a confirmed fill threw:", redactError(err))
        return null
      }
    },
    /** The order_executions insert (recordExecutionRow's promise). Always resolves to its result shape. */
    async record(pending) {
      try {
        const rec = await pending
        if (!rec || !(rec.recorded === true || rec.reason === "duplicate")) ok = false
        return rec || { recorded: false, error: "no answer" }
      } catch (err) {
        ok = false
        return { recorded: false, error: redactError(err) }
      }
    },
    ok: () => ok,
  }
}

/**
 * [ADR-028 §4.7] Put an order on the reconcile list: a transaction was sent for it and either a write that
 * records its fill failed (RECONCILE_FILL), or its outcome could not be read (RECONCILE_RECEIPT; owner
 * answer 4a). From now until the chain has been read it is HELD: not scanned, not executed, not expired.
 */
function holdForReconcile(dbOrder, { txHash, kind, execAddress = null, nextBestOut = null, nextBestSource = null }) {
  let address = execAddress
  if (!address) {
    try {
      address = resolveExecutorRouting({
        orderData: dbOrder.order_data,
        v2Address: CONTRACT_ADDRESS,
        v2Abi: ORDER_EXECUTOR_ABI,
        v3Address: V3_CONTRACT_ADDRESS,
        v3Abi: ORDER_EXECUTOR_V3_ABI,
      }).execAddress
    } catch { /* the reconcile step then finds no fill of ours and gives up after RECONCILE_MAX_CYCLES */ }
  }
  const entry = { orderId: dbOrder.id, txHash, kind, execAddress: address, atIso: new Date().toISOString(), nextBestOut, nextBestSource }
  scanState.reconcile.add(entry)
  storeHold(dbOrder, entry) // [goal 187 §1] on disk before anything relies on it: before the line below, before the mark's write
  scanState.ready.remove(dbOrder.id)
  log(
    `  Order ${dbOrder.id.slice(0, 8)}... tx ${String(txHash).slice(0, 10)}... -- ` +
      `${kind === RECONCILE_FILL ? "a write that records this fill did not land" : "the transaction's outcome could not be read"}: ` +
      `the order is held and the next cycle records what the chain says`,
  )
}

/**
 * [goal 187 §1, audit A127 P-1 and A127b R2-3] A held fill (holdForReconcile: a transaction this keeper sent whose receipt
 * it could not read, or whose fill write did not land) is PERSISTED: one owned state file per chain,
 * ~/.teraswap-keeper/held-fills-<chain>.json (rpc-auth.js readOwnedState / writeOwnedState: 0700 / 0600, never via a link,
 * written to a temporary file that is renamed over it), written inside holdForReconcile, so before its line, before the
 * failed path writes its mark (the write R2-3 loses) and before any later cycle. Before (465e46c8) the hold lived only in
 * the process's reconcile list, and a restart before the next cycle lost the fill (P-1: 8 of 400 seeds; R2-3: 5 of 100
 * with 20% database faults, the mark's write failed too).
 * A new process loads the file at its first cycle, before the boot reconcile, the reconcile, any unlock and any send, and
 * puts each hold back on the reconcile list: its fill is recorded through the fill write (patchFillRow: someone else's
 * status kept), once; nothing is sent or signed for it. While a boot lookup still looks at its row (the executing rows' or
 * the marked rows'), a loaded hold waits: a fill that lookup finds is recorded by origin/main's path (its entry takes the
 * hold's place), and one recorded from the file is never handed to the lookup's path again (settledFromFile).
 * The file holds exactly the holds on the reconcile list: a hold leaves it when its entry leaves the list (recorded;
 * reverted; the row gone; given up after RECONCILE_MAX_CYCLES, as before, with its alert; handed to a leg's boot search,
 * which records it from the logs), or when the boot reconcile's own path takes its order.
 * Fields of a hold (nothing else; no wallet, no signature, no secret): orderId (the row's id), chainId, txHash, orderNonce
 * (the order's signed nonce, order_data.nonce: the transaction's own nonce is chosen inside viem and never known),
 * atIso (the hold's time: the fill write's updated_at and dca_last_exec, as in the process that held it), kind
 * ("fill": a write that records it did not land; "receipt": its outcome could not be read), execAddress (the executor
 * the transaction called), nextBestOut and nextBestSource (the DCA quote the execution row records). The file's name is
 * fixed: no path comes from a row.
 * Bound: one hold per order (the list is keyed by order, and a held order is never sent again until it leaves it), so at
 * most one per live order of the chain: 2,400 at the creation ceilings (2,000 trusted + 400 untrusted), HELD_FILLS_MAX. A
 * hold past it is not stored (one line; it lives in memory, as before). A file over HELD_FILLS_MAX_BYTES (2,400 holds take
 * about 1.1 MB) is not read. At load, a hold older than HELD_FILL_MAX_AGE_MS is reported once (alert held-fill-dropped,
 * through the durable path) and dropped. A file that cannot be used (too large, not JSON, not a hold file, not the
 * keeper's own: a link, another owner, another name): one line, one alert (held-fills-unreadable, durable path, once per
 * such file), nothing loaded from it, the keeper starts; nothing is ever sent because of it.
 */
const HELD_FILLS_MAX = 2_400
const HELD_FILLS_MAX_BYTES = 2 * 1024 * 1024
const HELD_FILL_MAX_AGE_MS = 7 * 24 * 3_600_000
const HELD_FILL_DROPPED = "held-fill-dropped"
const HELD_FILLS_UNREADABLE = "held-fills-unreadable"
const heldFillsFile = () => join(keeperStateDir(), `held-fills-${CHAIN_ID}.json`)
const storedHolds = new Map() // orderId -> the stored hold, as the file holds it
const settledFromFile = new Set() // `${orderId}:${txHash}` (lower case): a stored hold recorded in this process
let heldFillsLoaded = false
const TX_HASH = /^0x[0-9a-fA-F]{64}$/
const DECIMAL_TEXT = /^[0-9]{1,78}$/
// (sameTx, below with the leg searches: the same transaction, whatever the case of its hex)
const settledKey = (orderId, txHash) => `${orderId}:${String(txHash).toLowerCase()}`

/** The stored form of a hold (the fields above), or null when the hold has none the file can hold. */
function storedHoldOf(dbOrder, entry) {
  if (typeof entry.orderId !== "string" || !ORDER_ID.test(entry.orderId) || typeof entry.txHash !== "string" || !TX_HASH.test(entry.txHash)) return null
  const nonce = dbOrder?.order_data?.nonce
  const out = entry.nextBestOut === null || entry.nextBestOut === undefined ? null : String(entry.nextBestOut)
  const source = entry.nextBestSource === null || entry.nextBestSource === undefined ? null : storableText(entry.nextBestSource, 64)
  return {
    orderId: entry.orderId,
    chainId: CHAIN_ID,
    txHash: entry.txHash,
    orderNonce: nonce !== null && nonce !== undefined && DECIMAL_TEXT.test(String(nonce)) ? String(nonce) : null,
    atIso: entry.atIso,
    kind: entry.kind === RECONCILE_FILL ? RECONCILE_FILL : RECONCILE_RECEIPT,
    execAddress: typeof entry.execAddress === "string" && EXECUTOR_ADDRESS.test(entry.execAddress) ? entry.execAddress : null,
    nextBestOut: out !== null && DECIMAL_TEXT.test(out) ? out : null,
    nextBestSource: out !== null && DECIMAL_TEXT.test(out) ? source : null,
  }
}

/** The file, from storedHolds; false (and one line) when it cannot be written. */
function saveHeldFills(what) {
  try {
    writeOwnedState(heldFillsFile(), JSON.stringify({ v: 1, chainId: CHAIN_ID, holds: [...storedHolds.values()] }))
    return true
  } catch (err) {
    const kind = errorName(err)
    log(`  Held fills: the state file could not be written (${kind}) after ${what} -- a restart before the next write would act on the file as it was`)
    return false
  }
}

/** [goal 187 §1] holdForReconcile's hold, to the file. Never throws. */
function storeHold(dbOrder, entry) {
  const stored = storedHoldOf(dbOrder, entry)
  if (stored === null) {
    log(`  Held fills: the hold of order ${String(entry.orderId).slice(0, 8)}... has no id or transaction the file can hold -- not stored (it lives in this process only)`)
    return
  }
  if (!storedHolds.has(stored.orderId) && storedHolds.size >= HELD_FILLS_MAX) {
    log(`  Held fills: ${storedHolds.size} holds are stored already (the most) -- order ${stored.orderId.slice(0, 8)}...'s is not stored (it lives in this process only)`)
    return
  }
  storedHolds.set(stored.orderId, stored)
  saveHeldFills(`holding order ${stored.orderId.slice(0, 8)}...`)
}

/**
 * [goal 187 §1] An entry left the reconcile list: its stored hold (the same order and transaction) leaves the file. A
 * stored hold of the same order with ANOTHER transaction (the boot reconcile's path took the order with a fill a second
 * sender made) goes back on the list: it is settled in its turn. Never throws.
 */
function releaseStoredHold(orderId, txHash, { recorded = false } = {}) {
  const h = storedHolds.get(orderId)
  if (!h) return
  if (sameTx(h.txHash, txHash)) {
    if (recorded) settledFromFile.add(settledKey(orderId, txHash))
    storedHolds.delete(orderId)
    saveHeldFills(`order ${orderId.slice(0, 8)}...'s hold ended`)
    return
  }
  if (!scanState.reconcile.has(orderId)) {
    scanState.reconcile.add(loadedEntryOf(h))
    log(`  Held fills: order ${orderId.slice(0, 8)}... also has a stored hold of tx ${h.txHash.slice(0, 10)}... -- it is settled next`)
  }
}

/** A stored hold as a reconcile entry (`loaded`: it waits while a boot lookup looks at its row). */
const loadedEntryOf = (h) => ({ orderId: h.orderId, txHash: h.txHash, kind: h.kind, execAddress: h.execAddress, atIso: h.atIso, nextBestOut: h.nextBestOut, nextBestSource: h.nextBestSource, loaded: true })

/** Does a boot lookup still look at this row? (Its first read not answered yet counts: it may.) */
function bootStillLooksAt(orderId) {
  for (const b of [scanState.boot, scanState.bootMarked]) {
    if (b.done()) continue
    const ids = b.heldIds()
    if (ids === null || ids.has(orderId)) return true
  }
  return false
}

/** A stored hold as the file gives it, checked; null when it is not one. */
function checkedHold(h, nowMs) {
  if (!h || typeof h !== "object" || Array.isArray(h)) return null
  if (typeof h.orderId !== "string" || !ORDER_ID.test(h.orderId)) return null
  if (h.chainId !== CHAIN_ID || typeof h.txHash !== "string" || !TX_HASH.test(h.txHash)) return null
  if (h.kind !== RECONCILE_FILL && h.kind !== RECONCILE_RECEIPT) return null
  if (!(h.orderNonce === null || (typeof h.orderNonce === "string" && DECIMAL_TEXT.test(h.orderNonce)))) return null
  if (!(h.execAddress === null || (typeof h.execAddress === "string" && EXECUTOR_ADDRESS.test(h.execAddress)))) return null
  if (!(h.nextBestOut === null || (typeof h.nextBestOut === "string" && DECIMAL_TEXT.test(h.nextBestOut)))) return null
  if (!(h.nextBestSource === null || (typeof h.nextBestSource === "string" && h.nextBestSource.length <= 64 && storableText(h.nextBestSource, 64) === h.nextBestSource))) return null
  if (typeof h.atIso !== "string" || h.atIso.length > 40) return null
  const atMs = Date.parse(h.atIso)
  if (!Number.isFinite(atMs) || atMs > nowMs + FUTURE_SKEW_SEC * 1000 || new Date(atMs).toISOString() !== h.atIso) return null
  return { orderId: h.orderId, chainId: h.chainId, txHash: h.txHash, orderNonce: h.orderNonce, atIso: h.atIso, kind: h.kind, execAddress: h.execAddress, nextBestOut: h.nextBestOut, nextBestSource: h.nextBestSource }
}

/** Why the file cannot be used, as one fixed word (never the error's text). */
function unusableHeldFillsReason(err) {
  if (err?.code === "EFBIG") return "too-large"
  if (err?.name === "SyntaxError") return "not-json"
  if (err?.code === "ELOOP" || /link|owner|regular file|untrusted|changed while/.test(String(err?.message ?? ""))) return "not-the-keepers-own"
  return "unreadable"
}

/** [goal 187 §1] A held-fill alert, once per machine (its mark), through the durable path. Never throws. */
async function sendHeldFillAlert(kind, id, detail) {
  try {
    if (!legAlertPendingLoaded) loadLegAlertPending()
    if (legAlertSentBefore(kind, id, { quiet: true })) return
    if (legAlertRetry.has(`${kind}:${id}`)) return // pending already: its retry sends it
    await tryLegAlert(kind, id, detail)
  } catch { /* the durable path keeps it */ }
}

/**
 * [goal 187 §1] Once per process, at its first cycle, before the boot reconcile: the holds an earlier process left, back on
 * the reconcile list. Never throws; never sends a transaction.
 */
async function loadHeldFills() {
  heldFillsLoaded = true
  const nowMs = Date.now()
  let text = null
  let reason = null
  try {
    text = readOwnedState(heldFillsFile(), {}, { maxBytes: HELD_FILLS_MAX_BYTES })
  } catch (err) {
    if (err?.code === "ENOENT") return
    reason = unusableHeldFillsReason(err)
  }
  let holds = []
  if (reason === null) {
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.v !== 1 || parsed.chainId !== CHAIN_ID || !Array.isArray(parsed.holds) || parsed.holds.length > HELD_FILLS_MAX) reason = "not-a-hold-file"
      else holds = parsed.holds
    } catch (err) {
      reason = unusableHeldFillsReason(err)
    }
  }
  if (reason !== null) {
    let stamp = "none"
    try {
      const st = lstatSync(heldFillsFile())
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}`
    } catch { /* no stamp: the alert's id is the reason's */ }
    const id = createHash("sha256").update(`${reason}:${stamp}`).digest("hex").slice(0, 32)
    log(`  Held fills: the state file of chain ${CHAIN_ID} cannot be used (${reason}) -- no hold is loaded from it; a fill an earlier process held may be unrecorded (alert ${HELD_FILLS_UNREADABLE})`)
    await sendHeldFillAlert(
      HELD_FILLS_UNREADABLE,
      id,
      `On chain ${CHAIN_ID}, the keeper's held-fills file (~/.teraswap-keeper/held-fills-${CHAIN_ID}.json) cannot be used (${reason}): no hold is loaded from it and nothing is sent because of it. ` +
        `A fill an earlier keeper process held when it stopped may be unrecorded: run list-missing-fills.mjs from the time of the restart and backfill-execution.mjs for any fill it lists. ` +
        (reason === "not-the-keepers-own"
          ? `The file is not the keeper's own (a link, another owner or a second name): find who made it, then move it out of that folder; until then no hold is stored. `
          : `The keeper writes a new file at its next hold. `) +
        `Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
    )
    return
  }
  let loaded = 0
  let notHolds = 0
  const dropped = []
  for (const raw of holds) {
    const h = checkedHold(raw, nowMs)
    if (h === null || storedHolds.has(h.orderId)) {
      notHolds++
      continue
    }
    if (nowMs - Date.parse(h.atIso) > HELD_FILL_MAX_AGE_MS) {
      dropped[dropped.length] = h
      continue
    }
    storedHolds.set(h.orderId, h)
    scanState.reconcile.add(loadedEntryOf(h))
    loaded++
  }
  if (dropped.length > 0 || notHolds > 0) saveHeldFills("loading the held fills")
  if (loaded > 0) log(`  Held fills: ${loaded} fill(s) an earlier keeper process held when it stopped -- each is settled from the chain before anything else touches its order`)
  if (notHolds > 0) {
    log(`  Held fills: ${notHolds} entr(y/ies) of the state file of chain ${CHAIN_ID} are not holds -- not loaded (alert ${HELD_FILLS_UNREADABLE})`)
    await sendHeldFillAlert(
      HELD_FILLS_UNREADABLE,
      createHash("sha256").update(`entries:${text}`).digest("hex").slice(0, 32),
      `On chain ${CHAIN_ID}, ${notHolds} entr(y/ies) of the keeper's held-fills file (~/.teraswap-keeper/held-fills-${CHAIN_ID}.json) are not holds: they are not loaded, nothing is sent because of them, and the file is rewritten without them. ` +
        `A fill an earlier keeper process held may be unrecorded: run list-missing-fills.mjs from the time of the restart and backfill-execution.mjs for any fill it lists. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
    )
  }
  for (const h of dropped) log(`  Held fills: order ${h.orderId.slice(0, 8)}... tx ${h.txHash.slice(0, 10)}... was held since ${h.atIso}, more than ${HELD_FILL_MAX_AGE_MS / 86_400_000} days -- dropped, not looked up (alert ${HELD_FILL_DROPPED})`)
  await Promise.allSettled(
    dropped.map((h) =>
      sendHeldFillAlert(
        HELD_FILL_DROPPED,
        `${h.orderId}:${h.txHash.toLowerCase()}`,
        `Order ${h.orderId} on chain ${CHAIN_ID}: transaction ${h.txHash}, held by an earlier keeper process since ${h.atIso}, is more than ${HELD_FILL_MAX_AGE_MS / 86_400_000} days old and is dropped from the held-fills file: the keeper no longer looks it up. ` +
          `If it filled the order, record it with backfill-execution.mjs. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
      ),
    ),
  )
}

/** [ADR-028 §4.7] The reads and writes of reconcile.js reconcileEntry, on this chain. */
function reconcileDeps(publicClient) {
  return {
    fetchRow: async (orderId) => {
      const r = await supabaseFetch(`orders?id=eq.${orderId}&chain_id=eq.${CHAIN_ID}&select=*`)
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const rows = await r.json()
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null
    },
    getReceipt: async (hash) => {
      try {
        return await publicClient.getTransactionReceipt({ hash })
      } catch (err) {
        if (err?.name === "TransactionReceiptNotFoundError") return null
        throw err
      }
    },
    getOrderExecutedLogs: ({ address, orderHash, blockNumber }) =>
      publicClient.getLogs({ address, event: ORDER_EXECUTED_EVENT, args: { orderHash }, fromBlock: blockNumber, toBlock: blockNumber }),
    // [goal 168d R3-1] `blockNumber`: the count at that block (a Split DCA leg's fill numbered from the chain, reconcile.js
    // numberAtBlock); without it the call is the one origin/main makes
    readDcaExecutions: ({ address, orderHash, blockNumber }) =>
      publicClient.readContract({ address, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [orderHash], ...(blockNumber !== undefined ? { blockNumber } : {}) }),
    recordExecution: (row) => recordExecutionRow(supabaseFetch, row),
    patchOrder: (orderId, patch) => patchFillRow(orderId, patch), // [goal 167 C] never out of cancelled, expired or failed
  }
}

/**
 * [ADR-028 §4.7 / details B.6] Before anything else touches those rows: for every order on the reconcile
 * list, read the chain (the receipt, the executor's OrderExecuted events for that order hash, the DCA
 * count) and record what it says. Never throws.
 */
async function reconcilePending(publicClient) {
  for (const entry of scanState.reconcile.entries()) {
    // [goal 187 §1] a hold loaded from the file waits while a boot lookup looks at its row: a fill found there is recorded
    // by that lookup's path (origin/main's), whose entry then takes this one's place
    if (entry.loaded === true && bootStillLooksAt(entry.orderId)) continue
    entry.tries = (entry.tries ?? 0) + 1
    const tag = `${entry.orderId.slice(0, 8)}... tx ${String(entry.txHash).slice(0, 10)}...`
    let res
    try {
      res = await reconcileEntry(entry, reconcileDeps(publicClient))
    } catch {
      res = { done: false, outcome: "unreadable" }
    }
    if (res.outcome === "recorded") {
      scanState.reconcile.remove(entry.orderId)
      releaseStoredHold(entry.orderId, entry.txHash, { recorded: true }) // [goal 187 §1]
      // What a fill clears on the live path (it could not, or the miss was recorded after it).
      orderRetries.delete(entry.orderId)
      clearInfraMisses(orderInfraMisses, entry.orderId)
      pinnedRouteReverts.delete(entry.orderId)
      clearQuorumSkips(quorumSkips, entry.orderId)
      stats.reconciled++
      log(`  Reconciled order ${tag}: the chain's fill #${res.executionNumber} is recorded (${res.counted ? "the row counts it already: not patched" : `status ${res.status}`}${numberedNowNote(res)})`) // [goal 168d R3-1] counted
      if (res.chainAhead !== undefined) legRecount(entry.orderId, res, entry.execAddress) // [goal 168d R3-1]
      // [goal 168 S-2] a leg's fill found on the chain, held with the fills found after it: those next, in order
      if (Array.isArray(entry.rest) && entry.rest.length > 0) await recordFoundFills(publicClient, entry.orderId, entry.rest, { execAddress: entry.execAddress, atIso: entry.atIso, recount: entry.recount === true })
    } else if (res.outcome === "moved" && legSearchFromReconcile(entry, res)) {
      // [goal 168e R4-4] its block's state not served and the chain two or more fills beyond the row: a leg boot search
      // records every missing fill from the logs (the row held meanwhile); its give-up records this one under the count now
      scanState.reconcile.remove(entry.orderId)
      releaseStoredHold(entry.orderId, entry.txHash) // [goal 187 §1] the search records it (its state is stored: goal 168c)
    } else if (res.done) {
      scanState.reconcile.remove(entry.orderId)
      releaseStoredHold(entry.orderId, entry.txHash) // [goal 187 §1] reverted, the row gone, or given up (as before)
      if (res.outcome === "unresolved") {
        stats.reconcileUnresolved++
        log(`  Reconcile ${tag}: no receipt (or no fill of this order in it) after ${RECONCILE_MAX_CYCLES} cycles -- the order is released`)
        try {
          await alertOps(
            {
              kind: "reconcile-unresolved",
              id: entry.orderId, // [ADR-028 / goal 168b S-2] named in a failed send's line
              detail:
                `Order ${entry.orderId} on chain ${CHAIN_ID}: transaction ${entry.txHash} still has no receipt (or holds no fill of this order) after ${RECONCILE_MAX_CYCLES} cycles. ` +
                `The order is released to the normal flow. If that transaction lands later, its fill is NOT recorded by the keeper: check it and use list-missing-fills.mjs / backfill-execution.mjs. ` +
                `Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
            },
            TIER_WARN_THRESHOLD,
          )
        } catch { /* alert is best-effort */ }
      } else {
        log(`  Reconcile ${tag}: ${res.outcome} -- nothing to record, the order is released`)
      }
    } else {
      if (res.outcome === "unreadable") scanState.now.readErrors++
      log(`  Reconcile ${tag}: ${res.outcome} (try ${entry.tries}) -- the order stays held`)
      if (entry.tries === RECONCILE_MAX_CYCLES || (entry.tries > RECONCILE_MAX_CYCLES && entry.tries % 120 === 0)) {
        try {
          await alertOps(
            {
              kind: "reconcile-pending",
              id: entry.orderId, // [ADR-028 / goal 168b S-2] named in a failed send's line
              detail:
                `Order ${entry.orderId} on chain ${CHAIN_ID}: the record of transaction ${entry.txHash} is still owed after ${entry.tries} cycles (${res.outcome}). ` +
                `The order is held (not examined, not executed) until it is recorded. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
            },
            TIER_WARN_THRESHOLD,
          )
        } catch { /* alert is best-effort */ }
      }
    }
  }
}

// [goal 167 A] The searches for a leg's missing fills (leg-chain-count.js), and the orders already alerted in this process.
const legFillSearch = createFillSearch({ chainId: CHAIN_ID })
const legCountSearch = createCountSearch() // [goal 168d R3-1] legRecount's: no ranged log read
const legChainAlerted = new Set()
const legCatchUpDone = new Map() // order id -> the last_infra_miss_at its catch-up read has settled (once per miss and process)

/**
 * [goal 167 A] A Split DCA leg, locked, immediately before its transaction is sent: the V3 executor's own count for the
 * order against the pick's (leg-chain-count.js). "send" only when they are equal. Otherwise nothing is sent and nothing
 * is counted on the 8-miss ladder: the chain ahead records the fills the database misses (reconcile.js); the chain
 * behind is logged and alerted once per order and process; a read that fails or does not answer within
 * LEG_CHAIN_READ_TIMEOUT_MS is logged. The row is unlocked to `active` unless a fill was recorded (the reconcile's
 * patch has set it) or is held for reconcile. Never throws.
 */
async function legChainGate(publicClient, dbOrder, execAddress) {
  const tag = `Order ${String(dbOrder.id).slice(0, 8)}... Split DCA leg NOT sent`
  const pick = basketCycle ? basketCycle.picks.get(dbOrder.id) : undefined
  const pickCount = pick ? pick.done : dbOrder.dca_executed
  let target = null
  let chainCount = null
  try {
    target = orderTargetOf(dbOrder)
    if (!target) throw new Error("no order hash")
    const raw = await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
      publicClient.readContract({ address: execAddress, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [target.orderHash] }),
    )
    chainCount = typeof raw === "bigint" && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : null
  } catch (err) {
    const kind = errorName(err)
    scanState.now.readErrors++
    log(`  ${tag}: the executor's count could not be read (${kind}) -- not counted, tried again next cycle`)
    await legNotSent(dbOrder, "chain-count-unread")
    return "unread"
  }
  const verdict = legChainVerdict({ chainCount, pickCount })
  if (verdict === "send") return "send"
  if (verdict === "unread") {
    log(`  ${tag}: the executor's count is not a whole number -- not counted, tried again next cycle`)
    await legNotSent(dbOrder, "chain-count-unread")
    return verdict
  }
  if (verdict === "behind") {
    log(`  ${tag}: the executor counts ${chainCount} fill(s), the pick ${pickCount}`)
    await legChainAlert(dbOrder, "basket-leg-chain-behind", `the executor counts ${chainCount} fill(s) and the database ${pickCount}. The leg is not sent while the chain is behind the database.`)
    await legNotSent(dbOrder, "chain-behind")
    return verdict
  }
  if (basketStatsNow) basketStatsNow.chainAhead = (basketStatsNow.chainAhead ?? 0) + 1
  log(`  ${tag}: the executor counts ${chainCount} fill(s), the pick ${pickCount} -- the missing fill(s) are recorded from the chain`)
  const recorded = await recordChainAhead(publicClient, dbOrder, { target, execAddress, chainCount })
  if (recorded === null) await legNotSent(dbOrder, "chain-ahead")
  return verdict
}

/**
 * [goal 167 A] The legs picked this cycle that the scan did not find ready and whose row says its last transaction's
 * receipt could not be read AFTER its last recorded fill (`last_infra_miss_reason` receipt-unavailable, its time later
 * than `dca_last_exec`): the hold for reconcile lived in memory and this process may not have it. A pick whose chunk
 * is the leg's last is never sent again (the contract says it is complete), so the gate before the send never sees it.
 * The executor's count is read once per order and miss in this process; ahead, the missing fills are recorded as at
 * the gate (recordChainAhead). Rows held for reconcile are left to it. [goal 168] Every other leg picked this cycle that
 * the scan did not find ready: legPickCount (once per pick). Never throws.
 */
async function catchUpLegFills(publicClient, rows, readyBatch) {
  if (!basketCycle || basketCycle.picks.size === 0 || !Array.isArray(rows)) return
  const ready = new Set(readyBatch.map((r) => r.id))
  const held = new Set(scanState.reconcile.ids())
  for (const row of rows) {
    if (!basketCycle.picks.has(row.id) || ready.has(row.id) || held.has(row.id) || row.status !== "active") continue
    const missMs = Date.parse(row.last_infra_miss_at ?? "")
    const lastMs = Date.parse(row.dca_last_exec ?? "")
    const lostReceipt = row.last_infra_miss_reason === "receipt-unavailable" && Number.isFinite(missMs) && !(Number.isFinite(lastMs) && missMs <= lastMs)
    if (!lostReceipt) {
      await legPickCount(publicClient, row)
      continue
    }
    if (legCatchUpDone.get(row.id) === row.last_infra_miss_at) continue
    if (legSearchWaits(row.id, Date.now())) continue // [goal 168b S-3] its search failed: the boot search's back-off
    const tag = `Order ${String(row.id).slice(0, 8)}...`
    let target = null
    let chainCount = null
    try {
      target = orderTargetOf(row)
      if (!target) throw new Error("no order hash")
      const raw = await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
        publicClient.readContract({ address: target.address, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [target.orderHash] }),
      )
      chainCount = typeof raw === "bigint" && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : null
    } catch (err) {
      const kind = errorName(err)
      scanState.now.readErrors++
      log(`  ${tag} Split DCA leg: the executor's count could not be read after a lost receipt (${kind}) -- asked again next cycle`)
      continue
    }
    const verdict = legChainVerdict({ chainCount, pickCount: row.dca_executed })
    if (verdict !== "ahead") {
      legCatchUpDone.set(row.id, row.last_infra_miss_at)
      continue
    }
    if (basketStatsNow) basketStatsNow.chainAhead = (basketStatsNow.chainAhead ?? 0) + 1
    log(`  ${tag} Split DCA leg: the executor counts ${chainCount} fill(s), the database ${row.dca_executed} after a lost receipt -- the missing fill(s) are recorded from the chain`)
    const recorded = await recordChainAhead(publicClient, row, { target, execAddress: target.address, chainCount }, { backoff: true, lock: true }) // [goal 168c R2-1] locked before its found fills are recorded
    if (recorded !== null) legCatchUpDone.set(row.id, row.last_infra_miss_at)
  }
}

const legPickRead = new Map() // [goal 168] order id -> the pick and row count its read has settled (once per pick and process)

/**
 * [goal 168, A122 pre-existing] A leg the journal picked this cycle that the scan did not find ready (canExecute said
 * no), with no lost receipt to catch up: the executor's count is read once per pick and row count in this process. A
 * leg whose whole remainder was filled elsewhere is never ready again (the contract says complete), so the read just
 * before a send never comes; it stayed active and unrecorded with no alert. Ahead, the missing fills are recorded
 * through the same search as at the gate (recordChainAhead). Equal or behind: nothing more for that pick (the gate
 * reads again before any send). A read that fails is asked again next cycle. Never throws.
 */
async function legPickCount(publicClient, row) {
  const pick = basketCycle.picks.get(row.id)
  const key = `${pick.basketId}:${pick.tick}:${pick.slot}:${row.dca_executed}`
  if (legPickRead.get(row.id) === key) return
  if (legSearchWaits(row.id, Date.now())) return // [goal 168b S-3] its search failed: the boot search's back-off
  const tag = `Order ${String(row.id).slice(0, 8)}...`
  let target = null
  let chainCount = null
  try {
    target = orderTargetOf(row)
    if (!target) throw new Error("no order hash")
    const raw = await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
      publicClient.readContract({ address: target.address, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [target.orderHash] }),
    )
    chainCount = typeof raw === "bigint" && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : null
  } catch (err) {
    const kind = errorName(err)
    scanState.now.readErrors++
    log(`  ${tag} Split DCA leg picked, not ready: the executor's count could not be read (${kind}) -- asked again next cycle`)
    return
  }
  if (legChainVerdict({ chainCount, pickCount: row.dca_executed }) !== "ahead") {
    legPickRead.set(row.id, key)
    return
  }
  if (basketStatsNow) basketStatsNow.chainAhead = (basketStatsNow.chainAhead ?? 0) + 1
  log(`  ${tag} Split DCA leg picked, not ready: the executor counts ${chainCount} fill(s), the database ${row.dca_executed} -- the missing fill(s) are recorded from the chain`)
  const recorded = await recordChainAhead(publicClient, row, { target, execAddress: target.address, chainCount }, { backoff: true, lock: true }) // [goal 168c R2-1] locked before its found fills are recorded
  if (recorded !== null) legPickRead.set(row.id, key)
}

/**
 * [goal 167 A] The path's question just before it sends: null (send) for an ordinary order, and for a Split DCA leg
 * whose executor counts what its pick counts (legChainGate); else why it was not sent (the row is unlocked, or its
 * missing fills recorded, by the gate). A leg on a V2 executor is never sent. Never throws.
 */
async function legSendRefusal(publicClient, dbOrder, execAddress, isV3) {
  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return null
  if (!isV3) {
    log(`  Order ${String(dbOrder.id).slice(0, 8)}... Split DCA leg NOT sent: not a V3 order`)
    await updateOrderStatus(dbOrder.id, "active")
    return "not a V3 order"
  }
  const verdict = await legChainGate(publicClient, dbOrder, execAddress)
  return verdict === "send" ? null : verdict
}

/**
 * [goal 167 A.3] The order patch of a confirmed DCA fill (`patch`), for a Split DCA leg only once its execution row has
 * landed: the row is written FIRST, so a write that fails leaves the order `executing` (held for reconcile; after a
 * restart the boot reconcile reads it) instead of `active` with a fill and no row. The row's result is kept on `fill`
 * (`fill.legRec`) for the path's line that would write it. An ordinary order: the patch, as before.
 */
async function legRowFirst(dbOrder, fill, { txHash, receipt, execAddress, nextBestOut, nextBestSource }, patch) {
  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return patch()
  const rec = await fill.record(
    recordExecutionRow(supabaseFetch, buildExecutionRow({ dbOrder, txHash, receipt, decoded: decodeOrderExecuted(receipt.logs, execAddress), nextBestOut, nextBestSource })),
  )
  fill.legRec = rec
  if (rec.recorded === true || rec.reason === "duplicate") return patch()
  return { ok: false, status: 0 } // nothing patched: the reconcile records this fill, the row stays locked meanwhile
}

const legUnfundedAlerted = new Set() // [goal 167 B] the baskets alerted `basket-leg-unfunded` in this process

/**
 * [goal 168 S-5, A122] A Split DCA leg alert (`kind`, for the basket or order `id`) is said once per basket or order on
 * a machine, across restarts: the in-process sets say once per process, and a mark that survives a restart says that
 * an EARLIER process delivered it. One owned state file per alert and id under ~/.teraswap-keeper (rpc-auth.js
 * readOwnedState / writeOwnedState: 0700 / 0600, never via a link), with no expiry; the id is hashed into the file's
 * name (never a path from a row).
 * [goal 168b S-2, A123] The mark is written only once Telegram answered OK (alert.js deliverOpsAlert). A send that
 * failed, or Telegram not configured, writes nothing: the same process tries it again no more than once every
 * LEG_ALERT_RETRY_MS (retryLegAlerts, every cycle), and a later process sends it. Before, the mark was written when the
 * gate was asked, before the send, whose answer was never read: a failed first send was lost on that machine for good.
 * [goal 168c R2-3, A123b] "A later process sends it" held only for an alert raised again: a one-shot alert (the boot
 * search's give-up) was retried only in memory, and a restart lost it. Now every leg alert not delivered yet is PENDING
 * ON DISK (legAlertPendingFile: written before its first send, the entry removed once Telegram answered OK and its mark is
 * written); a new process loads it at its first cycle and sends it then, then at most once every LEG_ALERT_RETRY_MS, until
 * Telegram answers OK. An alert pending already is never sent again by its path's raise (the retry owns it).
 */
const LEG_ALERT_RETRY_MS = 10 * 60_000
/**
 * [goal 168d R3-2, audit A123c] A leg alert whose send TIMED OUT (no answer in 10 s: a Telegram that delivers but answers
 * late looks the same) is tried again 10, 20 and 40 minutes later, then every hour, while its sends keep timing out; a
 * refusal (a 4xx), a 429 or any other failure keeps the 10-minute retry and ends the ladder. A Telegram that delivers
 * every send but answers each one late gets the alert at minutes 0, 10, 30 and 70, then hourly: 26 sends in its first
 * 24 hours (25 duplicates), 24 a day after (f12409b8: every 10 minutes, 7 in the first hour, 144 a day). The ladder
 * lives in the process: a new process sends a pending alert at its first cycle (goal 168c R2-3, unchanged) and starts
 * the ladder again, so a keeper restarted every hour sends it 3 times an hour, 72 a day (f12409b8: 6, 144).
 */
const LEG_ALERT_TIMEOUT_LADDER_MS = Object.freeze([10 * 60_000, 20 * 60_000, 40 * 60_000, 60 * 60_000])
/** The wait before an alert's next try after `timeouts` sends in a row timed out (0: the 10-minute retry). */
function legAlertRetryDelayMs(timeouts) {
  if (!Number.isSafeInteger(timeouts) || timeouts < 1) return LEG_ALERT_RETRY_MS
  return LEG_ALERT_TIMEOUT_LADDER_MS[Math.min(timeouts, LEG_ALERT_TIMEOUT_LADDER_MS.length) - 1]
}
const legAlertRetry = new Map() // `${kind}:${id}` -> { kind, id, detail, lastTryMs, timeouts }: the leg alerts not delivered yet
const legAlertPendingFile = () => join(keeperStateDir(), `pending-leg-alerts-${CHAIN_ID}.json`)
const LEG_ALERT_KIND = /^basket-leg-[a-z-]{1,40}$/
let legAlertPendingLoaded = false
/**
 * [goal 184b §1, audit A127 S-1] `order-cancelled-on-chain` (cancelledOnChain below) goes through this same machinery: its
 * entry is PENDING ON DISK before the keeper's move, with two more fields, `address` (the executor that holds the order
 * cancelled) and `settled` (true once the keeper KNOWS its move landed: the database said one row changed). An entry not
 * settled is settled at its send by a read of the row (settleCancelAlerts): `cancelled` with error `cancelled` is sent;
 * anything else is dropped with one line; a failed read keeps it. Its mark (legAlertFile) is written only on Telegram's
 * OK, so one machine never delivers two for one order. Before (943e2bac): one plain send after the move, never retried.
 */
const CANCEL_ALERT_KIND = "order-cancelled-on-chain"
// [goal 187 §1] and the held fills' two (loadHeldFills): pending on disk, delivered once per machine, as these
const isHeldFillAlertKind = (kind) => kind === HELD_FILL_DROPPED || kind === HELD_FILLS_UNREADABLE
const isPendingAlertKind = (kind) => kind === CANCEL_ALERT_KIND || LEG_ALERT_KIND.test(kind) || isHeldFillAlertKind(kind)
const EXECUTOR_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const ORDER_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * [goal 168c, CodeQL js/http-to-file-access] The pending file holds text from ONE fixed alphabet: printable ASCII and "§",
 * what every leg alert text is made of. A database value (an order or basket id, inside a detail) reaches the file only
 * through this filter: any other character is stored as "?", the text cut at `max` (the loader's own bounds). The keeper's
 * own texts pass unchanged.
 */
const LEG_ALERT_STORABLE = new Set([...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), "§"])
function storableText(s, max) {
  let out = ""
  for (const ch of String(s).slice(0, max)) out += LEG_ALERT_STORABLE.has(ch) ? ch : "?"
  return out
}
const legAlertNotStorable = new Set() // the keys whose id the filter would change: said once per process

/**
 * [goal 168c R2-3] legAlertRetry to its file (kind, id, detail only, through storableText); false (and one line) when it
 * cannot be written. An id the filter would change is not stored (its mark's name is its hash, so a changed id would
 * never find it): that alert is retried by this process only, with one line.
 */
function saveLegAlertPending() {
  const out = {}
  for (const [key, r] of legAlertRetry) {
    const id = storableText(r.id, 200)
    if (id.length === 0 || id !== r.id) {
      if (!legAlertNotStorable.has(key)) {
        legAlertNotStorable.add(key)
        log(`  Split DCA leg alert ${r.kind}: its id has characters the pending file does not hold -- not stored, retried by this process only`)
      }
      continue
    }
    out[`${r.kind}:${id}`] = { kind: r.kind, id, detail: storableText(r.detail, 8000) }
    if (r.kind === CANCEL_ALERT_KIND) Object.assign(out[`${r.kind}:${id}`], { address: storableText(r.address, 42), settled: r.settled === true }) // [goal 184b §1]
  }
  try {
    writeOwnedState(legAlertPendingFile(), JSON.stringify(out))
    return true
  } catch (err) {
    const kind = errorName(err)
    log(`  Split DCA leg alerts not delivered yet could not be stored (${kind}) -- a restart before Telegram takes them would not send them`)
    return false
  }
}

/**
 * [goal 168c R2-3] Once per process, before its first leg alert or retry: the alerts an earlier process left pending,
 * each due now (sent at this cycle's retry). An entry that is not one is skipped; a file that cannot be read or parsed
 * holds none, with one line. Never throws.
 */
function loadLegAlertPending() {
  legAlertPendingLoaded = true
  let stored = {}
  try {
    const parsed = JSON.parse(readOwnedState(legAlertPendingFile()))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed
  } catch (err) {
    if (err?.code !== "ENOENT") {
      const kind = errorName(err)
      log(`  Split DCA: the leg alerts an earlier process left pending could not be read (${kind}) -- none is sent from it`)
    }
  }
  let n = 0
  let cancels = 0 // [goal 184b §1]
  let held = 0 // [goal 187 §1]
  for (const r of Object.values(stored)) {
    if (!r || typeof r !== "object" || typeof r.kind !== "string" || !isPendingAlertKind(r.kind)) continue
    if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 200 || typeof r.detail !== "string" || r.detail.length > 8000) continue
    const cancel = r.kind === CANCEL_ALERT_KIND
    if (cancel && (typeof r.address !== "string" || !EXECUTOR_ADDRESS.test(r.address) || typeof r.settled !== "boolean")) continue
    const key = `${r.kind}:${r.id}`
    if (legAlertRetry.has(key)) continue
    legAlertRetry.set(key, { kind: r.kind, id: r.id, detail: r.detail, lastTryMs: -Infinity, ...(cancel ? { address: r.address, settled: r.settled } : {}) })
    if (cancel) cancels++
    else if (isHeldFillAlertKind(r.kind)) held++ // [goal 187 §1]
    else n++
  }
  if (n > 0) log(`  Split DCA: ${n} leg alert(s) an earlier keeper process could not deliver -- sent now, then at most once every ${LEG_ALERT_RETRY_MS / 60_000} minutes until Telegram takes them`)
  if (held > 0) log(`  Held fills: ${held} alert(s) an earlier keeper process could not deliver -- sent now, then at most once every ${LEG_ALERT_RETRY_MS / 60_000} minutes until Telegram takes them`)
  if (cancels > 0) log(`  ${cancels} ${CANCEL_ALERT_KIND} alert(s) an earlier keeper process could not deliver -- sent now (a move whose outcome it did not know: its row read first), then at most once every ${LEG_ALERT_RETRY_MS / 60_000} minutes until Telegram takes them`)
}
function legAlertFile(kind, id) {
  const digest = createHash("sha256").update(`${CHAIN_ID}:${kind}:${id}`).digest("hex").slice(0, 32)
  return join(keeperStateDir(), `leg-alert-${CHAIN_ID}-${digest}.json`)
}

/**
 * Did an earlier keeper process on this machine deliver this leg alert (its mark)? A mark that cannot be read, is not
 * one, or is dated in the future means "no": louder, never quieter. Never throws.
 */
function legAlertSentBefore(kind, id, { quiet = false } = {}) {
  let sent = false
  try {
    const parsed = JSON.parse(readOwnedState(legAlertFile(kind, id)))
    sent = Boolean(parsed) && Number.isFinite(parsed.lastSentAt) && parsed.lastSentAt <= Date.now()
  } catch {
    sent = false
  }
  if (sent && !quiet) log(`  Split DCA ${kind} for ${String(id).slice(0, 8)}... was already sent by an earlier keeper process -- not sent again`)
  return sent
}

/**
 * One try of a leg alert: delivered, its mark (a mark that cannot be written: the next process says it again), then it
 * leaves the pending file; else retried later. [goal 168c R2-3] Pending on disk BEFORE its first send.
 */
async function tryLegAlert(kind, id, detail) {
  const key = `${kind}:${id}`
  if (!legAlertRetry.has(key)) {
    if (!legAlertPendingLoaded) loadLegAlertPending()
    legAlertRetry.set(key, { kind, id, detail, lastTryMs: Date.now(), timeouts: 0 })
    saveLegAlertPending()
  }
  let outcome = TELEGRAM_OUTCOMES.failed
  try {
    outcome = await deliverOpsAlertOutcome({ kind, detail, id }, TIER_WARN_THRESHOLD) // [goal 168d R3-2]
  } catch {
    outcome = TELEGRAM_OUTCOMES.failed
  }
  const delivered = outcome === TELEGRAM_OUTCOMES.delivered
  if (!delivered) {
    const r = legAlertRetry.get(key)
    if (r) {
      r.lastTryMs = Date.now()
      r.timeouts = outcome === TELEGRAM_OUTCOMES.timeout ? (r.timeouts ?? 0) + 1 : 0 // [goal 168d R3-2] a timeout climbs the ladder; anything else ends it
    }
    return
  }
  try {
    writeOwnedState(legAlertFile(kind, id), JSON.stringify({ lastSentAt: Date.now(), suppressed: 0 }))
  } catch { /* cannot persist: a later process says it again (louder, never quieter) */ }
  legAlertRetry.delete(key)
  saveLegAlertPending()
}

/** A leg alert, first time in this process: sent unless an earlier process delivered it. Never throws. */
async function sendLegAlert(kind, id, detail) {
  if (legAlertSentBefore(kind, id)) return
  if (!legAlertPendingLoaded) loadLegAlertPending()
  if (legAlertRetry.has(`${kind}:${id}`)) return // [goal 168c R2-3] pending already: its retry sends it
  await tryLegAlert(kind, id, detail)
}

/**
 * [goal 168b S-2] Every cycle: each leg alert not delivered yet, again once LEG_ALERT_RETRY_MS has passed. Never throws.
 * [goal 168c R2-4, A123b] The due ones are sent together, not one after another: a Telegram that does not answer holds
 * the cycle for one send's time limit (alert.js, 10 s) in total, whatever their number (on 99c2bea3: one limit each).
 */
async function retryLegAlerts() {
  const nowMs = Date.now()
  const due = []
  const dueCancels = [] // [goal 184b §1] the order-cancelled-on-chain ones: settled, then sent together (sendCancelAlerts)
  for (const r of [...legAlertRetry.values()]) {
    if (nowMs - r.lastTryMs < legAlertRetryDelayMs(r.timeouts)) continue // [goal 168d R3-2] the timeout ladder
    if (legAlertSentBefore(r.kind, r.id, { quiet: true })) {
      legAlertRetry.delete(`${r.kind}:${r.id}`) // another process on this machine delivered it meanwhile
      saveLegAlertPending()
      continue
    }
    if (r.kind === CANCEL_ALERT_KIND) dueCancels[dueCancels.length] = r
    else due[due.length] = r
  }
  const cancels = dueCancels.length > 0 ? sendCancelAlerts(dueCancels) : null // [goal 184b §1] beside the leg alerts, not after them
  await Promise.allSettled(due.map((r) => tryLegAlert(r.kind, r.id, r.detail)))
  if (cancels) await cancels
}

/**
 * [goal 184b §1, audit A127 S-1 / M-1] The `order-cancelled-on-chain` alerts, through the leg alerts' machinery above.
 * CANCEL_BATCH_FROM or more due at once go as ONE message per CANCEL_BATCH_LINES orders: the count, then one line per
 * order (its id, the chain, the executor's address; never a wallet). Owner decision 2026-12-18 ("Name every order"): more
 * than 30 are split into several such messages, so every order is named in one; the specification's "and N more" is not
 * used. 30 lines keep a message under alert.js ALERT_TEXT_MAX (cancel-alert-durable.test.mjs measures it). Fewer than
 * CANCEL_BATCH_FROM: one message each, as before. The messages of one send go together (one Telegram time limit, 10 s, in
 * all). Never throws.
 */
const CANCEL_BATCH_FROM = 4
const CANCEL_BATCH_LINES = 30
const cancelAlertKey = (id) => `${CANCEL_ALERT_KIND}:${id}`

/** The single message's text: round 1's (goal 184 C3), unchanged. */
function cancelAlertDetail(id, from, address) {
  return `Order ${id} on chain ${CHAIN_ID} is cancelled on the chain (the executor ${address}'s cancelledOrders says so) while its row was ${from}: the row is now cancelled (${FAILURE_REASON.CANCELLED}) and is not tried again. The database had missed that cancel. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`
}

/** One batch message's text (`part` of `parts`). */
function cancelBatchDetail(chunk, part, parts) {
  const head = `${chunk.length} orders on chain ${CHAIN_ID} are cancelled on the chain (their executor's cancelledOrders says so) while their rows were not${parts > 1 ? ` (message ${part} of ${parts})` : ""}: each row is now cancelled (${FAILURE_REASON.CANCELLED}) and is not tried again. The database had missed those cancels. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`
  return [head, ...chunk.map((r) => `${r.id} chain ${CHAIN_ID} executor ${r.address}`)].join("\n")
}

/**
 * Before the keeper's move: the order's entry, pending on disk (not settled). null when an earlier process on this
 * machine delivered this order's alert already (its mark): none is pending, none is sent again.
 */
function pendCancelAlert(dbOrder, from, target) {
  if (!legAlertPendingLoaded) loadLegAlertPending() // never write the file before reading what an earlier process left
  const key = cancelAlertKey(dbOrder.id)
  const known = legAlertRetry.get(key)
  if (known) return known
  if (legAlertSentBefore(CANCEL_ALERT_KIND, dbOrder.id, { quiet: true })) {
    log(`  Order ${String(dbOrder.id).slice(0, 8)}... its ${CANCEL_ALERT_KIND} alert was delivered by a keeper process on this machine already -- not sent again`)
    return null
  }
  const r = { kind: CANCEL_ALERT_KIND, id: dbOrder.id, detail: cancelAlertDetail(dbOrder.id, from, target.address), address: target.address, settled: false, lastTryMs: -Infinity, timeouts: 0 }
  legAlertRetry.set(key, r)
  saveLegAlertPending()
  return r
}

/**
 * The entries whose move's outcome the keeper does not know, settled by ONE read of their rows (by id, this chain): a row
 * `cancelled` with error `cancelled` (the keeper's own move) is sent; any other row, or none, is dropped with one line. A
 * failed read keeps them all (tried again at the next send, LEG_ALERT_RETRY_MS later). Resolves to the ones to send.
 */
async function settleCancelAlerts(entries) {
  const readable = entries.filter((r) => ORDER_ID.test(r.id))
  for (const r of entries) {
    if (readable.includes(r)) continue
    legAlertRetry.delete(cancelAlertKey(r.id))
    log(`  Order ${String(r.id).slice(0, 8)}... its ${CANCEL_ALERT_KIND} alert is dropped: its id is not an order id, its row cannot be read`)
  }
  let rows = []
  try {
    if (readable.length > 0) {
      const res = await supabaseFetch(`orders?id=in.(${readable.map((r) => r.id).join(",")})&chain_id=eq.${CHAIN_ID}&select=id,status,error`, { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      rows = await jsonOf(res)
      if (!Array.isArray(rows)) throw new Error("the answer is not a list")
    }
  } catch (err) {
    const kind = errorName(err)
    const nowMs = Date.now()
    for (const r of readable) r.lastTryMs = nowMs
    log(`  ${readable.length} ${CANCEL_ALERT_KIND} alert(s) whose move's outcome is not known: their rows could not be read (${kind}) -- kept, read again in ${LEG_ALERT_RETRY_MS / 60_000} minutes`)
    if (readable.length < entries.length) saveLegAlertPending()
    return []
  }
  const byId = new Map(rows.filter((row) => row && typeof row.id === "string").map((row) => [row.id, row]))
  const out = []
  for (const r of readable) {
    const row = byId.get(r.id)
    if (row && row.status === "cancelled" && row.error === FAILURE_REASON.CANCELLED) {
      r.settled = true
      out[out.length] = r
      continue
    }
    legAlertRetry.delete(cancelAlertKey(r.id))
    const now = row ? `${shownStatus(row.status)}${row.status === "cancelled" ? " (not the keeper's cancel)" : ""}` : "not found"
    log(`  Order ${String(r.id).slice(0, 8)}... no ${CANCEL_ALERT_KIND} alert: the row is ${now}, the keeper's move did not land`)
  }
  saveLegAlertPending()
  return out
}

/** One batch message; its orders' marks only on Telegram's OK, else each is retried as a leg alert is. */
async function tryCancelBatch(chunk, part, parts) {
  let outcome = TELEGRAM_OUTCOMES.failed
  try {
    outcome = await deliverOpsAlertOutcome({ kind: CANCEL_ALERT_KIND, detail: cancelBatchDetail(chunk, part, parts), id: `batch of ${chunk.length} from ${chunk[0].id}` }, TIER_WARN_THRESHOLD)
  } catch {
    outcome = TELEGRAM_OUTCOMES.failed
  }
  const nowMs = Date.now()
  if (outcome !== TELEGRAM_OUTCOMES.delivered) {
    for (const r of chunk) {
      r.lastTryMs = nowMs
      r.timeouts = outcome === TELEGRAM_OUTCOMES.timeout ? (r.timeouts ?? 0) + 1 : 0 // the leg alerts' ladder
    }
    return
  }
  for (const r of chunk) {
    try {
      writeOwnedState(legAlertFile(r.kind, r.id), JSON.stringify({ lastSentAt: nowMs, suppressed: 0 }))
    } catch { /* cannot persist: a later process says it again (louder, never quieter) */ }
    legAlertRetry.delete(cancelAlertKey(r.id))
  }
  saveLegAlertPending()
}

/** The due cancel alerts: the unknown ones settled by a read, then sent (one batch per 30 from 4 up). Never throws. */
async function sendCancelAlerts(due) {
  try {
    const known = due.filter((r) => r.settled === true)
    const unknown = due.filter((r) => r.settled !== true)
    const sendable = unknown.length > 0 ? [...known, ...(await settleCancelAlerts(unknown))] : known
    if (sendable.length === 0) return
    if (sendable.length < CANCEL_BATCH_FROM) {
      await Promise.allSettled(sendable.map((r) => tryLegAlert(r.kind, r.id, r.detail)))
      return
    }
    const chunks = []
    for (let i = 0; i < sendable.length; i += CANCEL_BATCH_LINES) chunks[chunks.length] = sendable.slice(i, i + CANCEL_BATCH_LINES)
    await Promise.allSettled(chunks.map((chunk, i) => tryCancelBatch(chunk, i + 1, chunks.length)))
  } catch (err) {
    const kind = errorName(err)
    log(`  The ${CANCEL_ALERT_KIND} alerts could not be sent (${kind}) -- they stay pending`)
  }
}

/** After a cancel step (the scan's, or one at the path): every cancel alert due now. Never throws. */
async function flushCancelAlerts() {
  const nowMs = Date.now()
  const due = []
  for (const r of [...legAlertRetry.values()]) {
    if (r.kind !== CANCEL_ALERT_KIND || nowMs - r.lastTryMs < legAlertRetryDelayMs(r.timeouts)) continue
    if (legAlertSentBefore(r.kind, r.id, { quiet: true })) {
      legAlertRetry.delete(cancelAlertKey(r.id))
      saveLegAlertPending()
      continue
    }
    due[due.length] = r
  }
  if (due.length > 0) await sendCancelAlerts(due)
}

/**
 * [goal 167 B] A Split DCA leg's miss, from the order loop's catch, BEFORE the ladder: when its owner was short of
 * balance or allowance at the send's own gas estimate (leg-unfunded.js: the executor's two selectors, or the text rules),
 * no transaction was sent and the miss is the wallet's, not the order's. The row stays `active` with the ADR-026 trail
 * (`last_infra_miss_reason` `unfunded:balance` / `unfunded:allowance`: the stored reason, current until the leg's next
 * fill), nothing is counted on the 8-miss ladder, the chunk stays due (nothing is journaled), and the in-memory infra
 * streak spaces the next attempt (30 s doubling to 30 min). One `basket-leg-unfunded` alert per basket and process: its
 * id, the leg index and the cause, nothing else. Returns the cause, or null for any other order or miss (decided as
 * before). Never throws.
 */
async function legUnfundedMiss(dbOrder, { err, swapReason, executorErrorName, txSent }) {
  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return null
  const cause = unfundedCauseOf({ dbOrder, err, swapReason, executorErrorName, txSent, paused: rpcAuthMonitor ? rpcAuthMonitor.state().paused : null, nowSec: Math.floor(Date.now() / 1000) })
  if (cause === null) return null
  const reason = unfundedReason(cause)
  try {
    await moveOrderStatus(dbOrder.id, "executing", buildInfraMissPatch(new Date().toISOString(), reason)) // [goal 184 C2] only out of the keeper's own lock
  } catch { /* the stale unlock returns the row; nothing is counted either way */ }
  const infra = recordInfraMiss(orderInfraMisses, dbOrder.id, { reason, nowMs: Date.now() })
  if (basketStatsNow) basketStatsNow.unfunded = (basketStatsNow.unfunded ?? 0) + 1
  log(`  Order ${String(dbOrder.id).slice(0, 8)}... Split DCA leg NOT bought: its owner's ${cause} is short (${reason}) -- not counted, the chunk stays due, tried again in ~${Math.round(infra.backoffMs / 1000)}s`)
  const pick = basketCycle ? basketCycle.picks.get(dbOrder.id) : undefined
  if (pick && !legUnfundedAlerted.has(pick.basketId)) {
    legUnfundedAlerted.add(pick.basketId)
    await sendLegAlert("basket-leg-unfunded", pick.basketId, `Split DCA basket ${pick.basketId}: leg ${pick.leg} short of ${cause}`) // [goal 168 S-5, 168b S-2]
  }
  return cause
}

/** [goal 167 A] Unlock a leg that was not sent; the in-memory infra streak spaces its next attempt (counts nothing). */
async function legNotSent(dbOrder, reason) {
  await updateOrderStatus(dbOrder.id, "active")
  recordInfraMiss(orderInfraMisses, dbOrder.id, { reason, nowMs: Date.now() })
}

/** [goal 167 A] One ops alert per order and process (never held back: alert.js OPS_ALERT_NEVER_SUPPRESSED). */
async function legChainAlert(dbOrder, kind, what) {
  const key = `${kind}:${dbOrder.id}`
  if (legChainAlerted.has(key)) return
  legChainAlerted.add(key)
  // [goal 168 S-5, 168b S-2] once per order across restarts; its mark only once Telegram took it
  await sendLegAlert(kind, dbOrder.id, `Split DCA basket ${basketCycle?.picks.get(dbOrder.id)?.basketId ?? "(unknown)"} on chain ${CHAIN_ID}, leg order ${dbOrder.id}: ${what} Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11.`)
}

/**
 * [goal 167 A.3] The chain holds fills of a leg the database does not: find them (this order's OrderExecuted logs since
 * its last recorded fill) and record each through reconcile.js, in order, exactly once. "recorded" (the row now says
 * what the chain says), "held" (a write did not land: the reconcile list records it next cycle), or null (not found
 * yet: the search goes on next cycle, or found incomplete: alerted once). Never throws.
 * [goal 168b S-3, A123] `backoff`: the search of a picked leg that is not ready (legPickCount, catchUpLegFills) notes
 * its outcome, so a failed read is followed by the boot search's back-off (legSearchWaits, 30 s doubling to 30 min)
 * instead of a read every cycle. The send gate passes nothing: its behaviour is unchanged.
 * [goal 168c R2-1] `lock`: the same two callers' row is `active`; it is locked before its found fills are recorded
 * (legFillsFromChain), so a fill held for a failed write is never only in memory.
 */
async function recordChainAhead(publicClient, dbOrder, { target, execAddress, chainCount }, { backoff = false, lock = false } = {}) {
  const r = await legFillsFromChain(publicClient, dbOrder, { target, execAddress, chainCount }, { lock, wait: backoff ? "backoff" : null })
  if (backoff) legSearchNoted(dbOrder.id, r.outcome, Date.now())
  if (r.outcome === "incomplete") {
    log(`  Order ${String(dbOrder.id).slice(0, 8)}... the chain's logs since its last recorded fill hold ${r.found} fill(s), the database misses ${r.need} -- nothing recorded`)
    await legChainAlert(dbOrder, "basket-leg-fill-unrecorded", `the executor counts ${chainCount} fill(s), the database ${Number(dbOrder.dca_executed)}, and the logs since the last recorded fill hold ${r.found} of the ${r.need} missing. The leg is not sent until they agree: list-missing-fills.mjs / backfill-execution.mjs.`)
  }
  return r.outcome === "recorded" || r.outcome === "held" ? r.outcome : null
}

/**
 * [goal 168b S-1] recordChainAhead's search and record, with its outcome named: "recorded", "held" (the reconcile list
 * records the rest), "pending" (the range goes on next cycle), "error" (a read failed), "incomplete" (the whole range
 * read, not exactly the fills the database misses: nothing recorded, `found` / `need`) or "lost" (a found fill reverted
 * or its row is gone: nothing more recorded). Logs as recordChainAhead did; alerts nothing. Never throws.
 * [goal 168c R2-1, A123b] `lock`: a leg whose row is `active` (picked, not ready) is locked (`executing`, lockOrder) once
 * its fills are found and before the first is recorded: with recordFoundFills keeping it `executing` until the last, a
 * fill held for a failed write is on a row a restart's boot reconcile reads. A lock that does not take (the row is no
 * longer active, or the write failed) changes nothing else: the fills are recorded as before.
 */
/**
 * [goal 168d R3-1] legRecount's search: the fills made after the row's last recorded fill, by the executor's count at a
 * block and one block's log (leg-chain-count.js createCountSearch), each recorded under that count (its place on the
 * chain), the last counting again (recordFoundFills `recount`). "recorded", "held", "released" (no fill after the row's),
 * "pending", "error", "incomplete" (with `why`), "lost". Each count read within LEG_CHAIN_READ_TIMEOUT_MS. Never throws.
 */
async function legFillsByCount(publicClient, s) {
  const id8 = String(s.row.id).slice(0, 8)
  let r
  try {
    r = await legCountSearch.step(
      s.row.id,
      { rowTxHash: typeof s.row.tx_hash === "string" ? s.row.tx_hash : null, rowCount: Number(s.row.dca_executed) },
      {
        getBlockNumber: () => publicClient.getBlockNumber(),
        blockOf: async (hash) => {
          const receipt = await reconcileDeps(publicClient).getReceipt(hash) // null: the chain has no receipt for it
          return receipt ? receipt.blockNumber : null
        },
        countAt: async (blockNumber) => {
          try {
            return await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
              publicClient.readContract({ address: s.target.address, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [s.target.orderHash], blockNumber }),
            )
          } catch (err) {
            s.pastStateRefused = true // [goal 168e R4-4] the search goes on in the logs (continueLegBootSearches)
            s.pastReadKind = pastReadKind(err) // [A123e R5-2] read by that step's line only
            throw err
          }
        },
        logsAt: (blockNumber) => publicClient.getLogs({ address: s.execAddress, event: ORDER_EXECUTED_EVENT, args: { orderHash: s.target.orderHash }, fromBlock: blockNumber, toBlock: blockNumber }),
      },
    )
  } catch {
    r = { outcome: "error" }
  }
  if (r.outcome === "pending" || r.outcome === "error") {
    if (r.outcome === "error") scanState.now.readErrors++
    // [goal 168e R4-6, A123d] what happens next: a failed read waits the back-off (legSearchNoted, the caller's)
    log(`  Order ${id8}... the search for the fill(s) after its last recorded one is ${r.outcome === "error" ? `not answered -- the row stays held; next try in ${legSearchNextTry(s.row.id)}` : "not finished -- the row stays held; it goes on next cycle"}`)
    return { outcome: r.outcome }
  }
  if (r.outcome === "incomplete") return { outcome: "incomplete", why: r.why }
  if (r.fills.length === 0) return { outcome: "released" }
  const done = await recordFoundFills(publicClient, s.row.id, r.fills.map((f) => ({ txHash: f.txHash, executionNumber: f.executionNumber })), { execAddress: s.execAddress, atIso: new Date().toISOString(), recount: true })
  if (done !== "recorded") return { outcome: done === null ? "lost" : done }
  orderRetries.delete(s.row.id)
  clearInfraMisses(orderInfraMisses, s.row.id)
  return { outcome: "recorded" }
}

async function legFillsFromChain(publicClient, dbOrder, { target, execAddress, chainCount }, { lock = false, recount = false, wait = null } = {}) {
  const id8 = String(dbOrder.id).slice(0, 8)
  const rowCount = Number(dbOrder.dca_executed)
  const fromMs = Date.parse(dbOrder.dca_last_exec ?? "") || Date.parse(dbOrder.created_at ?? "") || 0
  const createdMs = Date.parse(dbOrder.created_at ?? "")
  let r
  try {
    r = await legFillSearch.step(
      dbOrder.id,
      // [goal 168 S-2] the range starts at the block of the row's transaction (its last recorded fill), not at dca_last_exec
      { fromSec: Math.floor(fromMs / 1000), rowTxHash: typeof dbOrder.tx_hash === "string" ? dbOrder.tx_hash : null, rowCount, chainCount, createdSec: Number.isFinite(createdMs) ? Math.floor(createdMs / 1000) : 0 },
      {
        getBlockNumber: () => publicClient.getBlockNumber(),
        getLogs: ({ fromBlock, toBlock }) => publicClient.getLogs({ address: execAddress, event: ORDER_EXECUTED_EVENT, args: { orderHash: target.orderHash }, fromBlock, toBlock }),
        nowSec: () => Math.floor(Date.now() / 1000),
        blockOf: async (hash) => {
          const receipt = await reconcileDeps(publicClient).getReceipt(hash) // null: the chain has no receipt for it
          return receipt ? receipt.blockNumber : null
        },
      },
    )
  } catch {
    r = { outcome: "error" }
  }
  if (r.outcome === "pending" || r.outcome === "error") {
    if (r.outcome === "error") scanState.now.readErrors++
    // [goal 168e R4-6, A123d] what happens next, by the caller (`wait`): "held" the boot search (its row held, a failed
    // read waits the back-off), "backoff" a picked leg not ready (the same back-off), null the send gate (no back-off)
    const next = r.outcome !== "error" ? "it goes on next cycle" : wait === null ? "asked again before its next send" : `next try in ${legSearchNextTry(dbOrder.id)}`
    log(`  Order ${id8}... the search for its missing fill(s) is ${r.outcome === "error" ? "not answered" : "not finished"} -- ${wait === "held" ? "the row stays held; " : ""}${next}`)
    return { outcome: r.outcome }
  }
  if (r.outcome === "incomplete") return { outcome: "incomplete", found: r.found, need: r.need }
  if (lock) {
    let locked = false
    let lockErr = null
    try {
      locked = (await lockOrder(dbOrder.id)).locked // [goal 184 C1] true only when the database changed this one row
    } catch (err) {
      locked = false
      lockErr = err
    }
    // [goal 187 §5] a lock that timed out may have landed (the row may be executing): its outcome is unknown, said so
    if (!locked && outcomeUnknown(lockErr)) log(`  Order ${id8}...: its lock before its missing fill(s) are recorded timed out, its outcome unknown -- they are recorded all the same`)
    else if (!locked) log(`  Order ${id8}... was not locked before its missing fill(s) are recorded (no longer active, or the write failed) -- they are recorded all the same`)
  }
  const done = await recordFoundFills(publicClient, dbOrder.id, r.fills, { execAddress, atIso: new Date().toISOString(), recount }) // [goal 168d R3-1] the boot search's
  if (done !== "recorded") return { outcome: done === null ? "lost" : done }
  orderRetries.delete(dbOrder.id)
  clearInfraMisses(orderInfraMisses, dbOrder.id)
  return { outcome: "recorded" }
}

/**
 * [goal 168b S-1] The back-off of a leg's search after a failed read: retry-policy.js's (30 s doubling to 30 min), on
 * the failed steps in a row (`errors`, the last at `lastErrorAt`). A step that read its part of the range ends the run.
 * The boot search (continueLegBootSearches) and, [S-3], the search of a picked leg that is not ready (legPickCount,
 * catchUpLegFills, through recordChainAhead's `backoff`) both use it, one state per order. A not-ready search never
 * gives up: its leg stays active, and the gate before any send reads the count again.
 */
const legSearchErrors = new Map() // order id -> { errors, lastErrorAt }
const legSearchWaits = (orderId, nowMs) => {
  const e = legSearchErrors.get(orderId)
  return Boolean(e) && isInBackoffWindow({ count: e.errors, lastAttempt: e.lastErrorAt, nowMs })
}
/** Notes a search step's outcome; returns the failed steps in a row (0 after any other outcome). */
/**
 * [goal 168e R4-6, A123d] The wait before a leg search's next try after the failed read about to be noted (legSearchNoted:
 * retry-policy.js backoffMs of the failed reads in a row, this one included), as a line says it.
 */
function legSearchNextTry(orderId) {
  const ms = backoffMs((legSearchErrors.get(orderId)?.errors ?? 0) + 1)
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`
}

/** A node's words for a block whose state it no longer has. */
const PAST_STATE_MISSING = /missing trie node|historical state|state (?:is )?not available|state at block [^\n]{0,80}pruned/

/** viem's wrappers round every failed readContract: their names say nothing of the cause. */
const READ_WRAPPERS = /^(?:ContractFunctionExecutionError|CallExecutionError)$/

/**
 * [A123e R5-2] The kind of a failed count read at a past block, for its line only. null: the node says it has no state
 * there (the line keeps "the node did not serve ..."). Else the name of the first cause inside viem's wrappers (a 429, a
 * timeout and a refusal all arrive as ContractFunctionExecutionError), with the HTTP status when there is one: names and
 * a number, never the message. With an HTTP status the text is a provider's page, not the node's words (as
 * classifyFailure). Not the innermost cause: under a JSON-RPC error that is the raw body, which has no name.
 */
function pastReadKind(err) {
  let cause = null
  let status = null
  try {
    for (let e = err, depth = 0; depth < 10 && e !== null && typeof e === "object"; depth++, e = e.cause) {
      if (cause === null && typeof e.name === "string" && !READ_WRAPPERS.test(e.name)) cause = e
      if (Number.isInteger(e.status)) status = e.status
    }
  } catch {
    /* a hostile link ends the walk */
  }
  const kind = errorName(cause ?? err)
  if (status !== null) return `${kind}, HTTP ${status}`
  return PAST_STATE_MISSING.test(collectErrorText(err)) ? null : kind
}

function legSearchNoted(orderId, outcome, nowMs) {
  if (outcome !== "error") {
    legSearchErrors.delete(orderId)
    return 0
  }
  const errors = (legSearchErrors.get(orderId)?.errors ?? 0) + 1
  legSearchErrors.set(orderId, { errors, lastErrorAt: nowMs })
  return errors
}

/**
 * [goal 168c R2-2, A123b] A boot search not finished this long after it BEGAN gives up: the wall clock, from its start
 * stored in the keeper's state folder (legBootSearchStored), so the bound is the same across restarts (on bacd3dd7 it was
 * 10 failed reads in a row in one process: hourly restarts held a row 30 h). Checked every cycle, whatever the back-off.
 */
const LEG_BOOT_SEARCH_GIVE_UP_MS = 2 * 3_600_000
const LEG_BOOT_SEARCH_GIVE_UP_WHY = `not finished ${LEG_BOOT_SEARCH_GIVE_UP_MS / 3_600_000} hours after it began`
/** [goal 168b S-1] order id -> { row, target, execAddress, chainCount, fill, startedAt, firstFill? }: the boot searches not finished yet. */
const legBootSearches = new Map()

/**
 * [goal 168c R2-2] What a restart must not lose of a boot search, one file per chain in the keeper's state folder (the
 * marks' rules: readOwnedState / writeOwnedState, 0700 / 0600, never via a link): order id -> { lock, startedAt, fill }.
 *   lock       the row's updated_at when the search began: the row keeps it while the search's fills are recorded (a
 *              hold patch keeps the lock, reconcile.js), so an entry whose lock differs is an older episode, never used;
 *   startedAt  when the search began (ms): the give-up is LEG_BOOT_SEARCH_GIVE_UP_MS after it, in every process; null
 *              once the search found every fill and one is held for a failed write (the reconcile list's, unbounded as on
 *              origin/main): a restart before it lands searches again, from a new start, keeping `fill`;
 *   fill       the latest fill the FIRST boot reconcile found { txHash, execAddress, blockNumber, logIndex } (origin/main
 *              records it at that boot), or null: the give-up records it, also when a later boot found a newer one (then
 *              both, in chain order, each under its own number). [goal 168d R3-1] Identified by its transaction and placed
 *              by its block and log index; it carries NO number: a number read at the boot was the count AFTER the boot
 *              window (a fill made meanwhile gave it that fill's number); the reconcile reads it from the chain at its
 *              block (reconcile.js numberAtBlock).
 * Read when the boot reconcile hands out a row (syncLegBootSearchStored: entries of rows this boot did not find left
 * `executing`, or of another lock, are dropped); an entry is written when its search begins and removed when it ends
 * with every fill recorded, released, or given up with nothing recorded. A search whose found fill is held keeps it
 * (startedAt null), and so does a give-up that handed a fill to the reconcile list, until a boot finds the row no longer
 * `executing` (giveUpLegBootSearch).
 */
const legBootSearchStored = new Map()
const legBootSearchFile = () => join(keeperStateDir(), `leg-boot-searches-${CHAIN_ID}.json`)
const HASH_32 = /^0x[0-9a-fA-F]{64}$/
const ADDRESS_20 = /^0x[0-9a-fA-F]{40}$/
const BLOCK_DEC = /^[0-9]{1,20}$/
/**
 * [goal 168d R3-1] A fill as stored: its transaction and executor; its place on the chain (block, log index) when known.
 * [goal 168e R4-4] `count`: the executor's count read at the boot that found it, when known: its number only when the node
 * cannot serve its block's state (the give-up's numberIfUnread); never compared, never a dedup key.
 */
const storedFillOf = (f) => {
  if (!f || typeof f !== "object" || !HASH_32.test(String(f.txHash)) || !ADDRESS_20.test(String(f.execAddress))) return null
  const out = { txHash: f.txHash, execAddress: f.execAddress }
  if (BLOCK_DEC.test(String(f.blockNumber ?? ""))) out.blockNumber = String(f.blockNumber)
  if (Number.isSafeInteger(f.logIndex) && f.logIndex >= 0) out.logIndex = f.logIndex
  if (Number.isSafeInteger(f.count) && f.count >= 1) out.count = f.count
  return out
}
const sameTx = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase()
/**
 * [goal 168d R3-1] `a` lies before `b` on the chain (block, then log index). A fill with no stored place is the first
 * boot's (a later boot's window reads from the same lock, so its latest fill is at or after it): before.
 */
const chainBefore = (a, b) => {
  if (a.blockNumber === undefined || b.blockNumber === undefined) return true
  const ba = BigInt(a.blockNumber)
  const bb = BigInt(b.blockNumber)
  return ba !== bb ? ba < bb : (a.logIndex ?? 0) < (b.logIndex ?? 0)
}

/** Writes legBootSearchStored to its file; false (and one line) when it cannot: a restart then starts the bound again. */
function saveLegBootSearchStored() {
  try {
    writeOwnedState(legBootSearchFile(), JSON.stringify(Object.fromEntries(legBootSearchStored)))
    return true
  } catch (err) {
    const kind = errorName(err)
    log(`  Boot reconcile: the boot searches' start times could not be stored (${kind}) -- a restart would start their ${LEG_BOOT_SEARCH_GIVE_UP_MS / 3_600_000}-hour bound again`)
    return false
  }
}

/**
 * [goal 168c R2-2] Each cycle the boot reconcile hands out rows: each boot search it began takes, once, its stored start
 * (and the fill the first boot found) when the file holds one for the same lock, else starts now; the file is written back
 * with these entries and those of rows this boot found left `executing` under the same lock (not handed out yet, or
 * ended with a fill held). A file that is missing holds none; one that cannot be read or parsed holds none, with one
 * line. Never throws.
 */
function syncLegBootSearchStored(nowMs) {
  let stored = {}
  try {
    const parsed = JSON.parse(readOwnedState(legBootSearchFile()))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed
  } catch (err) {
    if (err?.code !== "ENOENT") {
      const kind = errorName(err)
      log(`  Boot reconcile: the boot searches' start times could not be read (${kind}) -- every boot search starts now`)
    }
  }
  const entryOf = (id) => (Object.prototype.hasOwnProperty.call(stored, id) && stored[id] && typeof stored[id] === "object" ? stored[id] : null)
  legBootSearchStored.clear()
  for (const [id, row] of bootLegRows) {
    const e = entryOf(id)
    if (e && !legBootSearches.has(id) && e.lock === String(row.updated_at ?? "")) legBootSearchStored.set(id, e)
  }
  for (const [id, s] of legBootSearches) {
    const lock = String(s.row.updated_at ?? "")
    if (!s.synced) {
      s.synced = true
      const e = entryOf(id)
      const same = e !== null && e.lock === lock
      const kept = same && Number.isFinite(e.startedAt) && e.startedAt > 0
      s.startedAt = kept ? Math.min(e.startedAt, nowMs) : nowMs
      keepFirstFill(s, same ? storedFillOf(e.fill) : null)
      if (kept) {
        log(`  Boot reconcile: order ${String(id).slice(0, 8)}... its search for the missing fill(s) began ${Math.round((nowMs - s.startedAt) / 60_000)} min ago (stored) -- it gives up at ${new Date(s.startedAt + LEG_BOOT_SEARCH_GIVE_UP_MS).toISOString()}`)
      }
    }
    legBootSearchStored.set(id, { lock, startedAt: s.startedAt, fill: storedFillOf(s.firstFill ?? s.fill), ...(s.recount === true ? { recount: true } : {}) }) // [goal 168d R3-1]
  }
  saveLegBootSearchStored()
}

/**
 * The fill origin/main recorded at the first boot (`first`, stored): the give-up records it (and this boot's newer one
 * after it). [goal 168d R3-1, A123c] Kept whenever its TRANSACTION differs from this boot's (and from the row's own last
 * recorded fill), never compared by number: on f12409b8 two numbers read as counts compared equal and dropped it. Placed in
 * chain order; a fill the row counts already is never patched back (reconcile.js `counted`). [goal 168e R4-4] One rule for
 * syncLegBootSearchStored and legSearchFromReconcile.
 */
function keepFirstFill(s, first) {
  if (!first || sameTx(first.txHash, s.row.tx_hash)) return
  if (!s.fill) s.fill = first
  else if (!sameTx(first.txHash, s.fill.txHash)) {
    if (chainBefore(first, s.fill)) s.firstFill = first
    else {
      s.firstFill = s.fill
      s.fill = first
    }
  }
}

/** [goal 168c R2-2] The boot search of `id` has ended (recorded, released, given up): its stored entry goes. */
function forgetLegBootSearchStored(id) {
  if (legBootSearchStored.delete(id)) saveLegBootSearchStored()
}

/** [goal 168c R2-2] The boot search of `id` found every fill and one is held: its bound ends, its first boot's fill stays. */
function endLegBootSearchBound(id) {
  const e = legBootSearchStored.get(id)
  if (!e) return
  legBootSearchStored.set(id, { ...e, startedAt: null })
  saveLegBootSearchStored()
}

/**
 * [goal 168b S-1, A123] Every cycle, whatever the picks or the row's status: each boot search not finished goes on
 * (legBootFill started it) until it records every fill or gives up. Its row stays held (`executing`, never unlocked:
 * unlockStaleOrders), as the reconcile list holds a fill's row, so a restart's boot reconcile finds it again.
 *   recorded / held   done (a held fill and the fills found after it are the reconcile list's);
 *   pending           goes on next cycle (the range is finite: 200 000 blocks a cycle);
 *   error             goes on after the back-off (legSearchWaits) [goal 168c R2-2: until the wall-clock bound];
 *   incomplete / lost gives up.
 * Giving up: the latest fill the boot reconcile found goes to the ordinary reconcile, as on origin/main (it records it
 * as the executor's count), and one alert. Never throws.
 * [goal 168c R2-1] A search legBootCount registered (no fill in the boot window) reads the executor's count first
 * (`chainCount` null): ahead, it goes on as any boot search; equal or behind, or a count that is not a whole number, the
 * row is released as before; a read that fails is a failed step (the back-off).
 * [goal 168c R2-2] `error` no longer gives up by a count of failures in one process: a search not finished
 * LEG_BOOT_SEARCH_GIVE_UP_MS after it began (its stored start) gives up, at the first cycle at or after that moment.
 */
async function continueLegBootSearches(publicClient) {
  const nowMs = Date.now()
  for (const [id, s] of [...legBootSearches]) {
    if (nowMs - s.startedAt >= LEG_BOOT_SEARCH_GIVE_UP_MS) {
      await giveUpLegBootSearch(id, s, LEG_BOOT_SEARCH_GIVE_UP_WHY)
      continue
    }
    if (legSearchWaits(id, nowMs)) continue
    if (s.chainCount === null) {
      const counted = await legBootCountStep(publicClient, id, s, nowMs)
      if (counted !== "ahead") continue
    }
    let r
    try {
      // [goal 168d R3-1] legRecount's search: by the executor's count at a block, no ranged log read
      // [goal 168e R4-4, A123d] a count at a past block is an improvement when the node serves it, never a requirement:
      // after a refused one (a node without archive state never serves it) the search goes on in the logs, from the row's
      // last recorded fill, each fill numbered by its position after it (legFillsFromChain, as a search two behind)
      if (s.recount === true && s.pastStateRefused === true && s.inLogs !== true) {
        s.inLogs = true
        legCountSearch.forget(id)
        log(s.pastReadKind
          ? `  Order ${String(id).slice(0, 8)}... the executor's count at a past block could not be read (${s.pastReadKind}) -- the search for the fill(s) after its last recorded one goes on in the logs`
          : `  Order ${String(id).slice(0, 8)}... the node did not serve the executor's count at a past block -- the search for the fill(s) after its last recorded one goes on in the logs`)
      }
      r = s.recount === true && s.inLogs !== true ? await legFillsByCount(publicClient, s) : await legFillsFromChain(publicClient, s.row, { target: s.target, execAddress: s.execAddress, chainCount: s.chainCount }, { recount: true, wait: "held" })
    } catch {
      r = { outcome: "error" }
    }
    if (r.outcome === "released") {
      // [goal 168d R3-1] the chain counts no fill after the row's last: released (the stale-lock release of this cycle)
      legBootSearches.delete(id)
      legSearchErrors.delete(id)
      forgetLegBootSearchStored(id)
      log(`  Boot reconcile: order ${String(id).slice(0, 8)}... the chain counts no fill after its last recorded one -- released to the normal flow`)
      continue
    }
    // [goal 168d R3-1] its last fill recorded with the chain beyond it: legRecount began the next search, which stays
    if (r.outcome === "recorded" && legBootSearches.get(id) !== s) continue
    legSearchNoted(id, r.outcome, nowMs)
    if (r.outcome === "recorded" || r.outcome === "held") {
      legBootSearches.delete(id)
      // [goal 168c R2-2] the search has found every fill: its bound ends. Held (a fill's write failed: the reconcile list's,
      // unbounded as on origin/main), the entry keeps the first boot's fill: a restart before it lands searches again,
      // from a new start, and a give-up then records that fill too
      if (r.outcome === "recorded") forgetLegBootSearchStored(id)
      else endLegBootSearchBound(id)
      continue
    }
    if (r.outcome === "pending" || r.outcome === "error") continue
    await giveUpLegBootSearch(id, s, r.outcome === "incomplete" ? (typeof r.why === "string" ? r.why : `the logs hold ${r.found} of the ${r.need} missing`) : "a found fill could not be recorded")
  }
}

/**
 * [goal 168c R2-1, A123b] The executor's count of a leg legBootCount registered: "ahead" (the search goes on this cycle),
 * "released" (equal, behind or not a whole number: the row is released to the normal flow, as before), "error" (a failed
 * step: the back-off; the search's wall-clock bound gives up). Never throws.
 */
async function legBootCountStep(publicClient, id, s, nowMs) {
  const id8 = String(id).slice(0, 8)
  const rowCount = Number(s.row.dca_executed)
  let chainCount = null
  try {
    const raw = await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
      publicClient.readContract({ address: s.target.address, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [s.target.orderHash] }),
    )
    chainCount = typeof raw === "bigint" && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : null
  } catch (err) {
    const kind = errorName(err)
    scanState.now.readErrors++
    legSearchNoted(id, "error", nowMs)
    log(`  Boot reconcile: order ${id8}... the executor's count could not be read (${kind}) -- the row stays held, asked again after the back-off`)
    return "error"
  }
  legSearchNoted(id, "pending", nowMs)
  if (legChainVerdict({ chainCount, pickCount: rowCount }) !== "ahead") {
    legBootSearches.delete(id)
    legSearchErrors.delete(id)
    forgetLegBootSearchStored(id)
    log(`  Boot reconcile: order ${id8}... was left executing with no fill in the boot window and the chain counts ${chainCount} fill(s), the database ${rowCount} -- released to the normal flow`)
    return "released"
  }
  s.chainCount = chainCount
  stats.bootReconciled++
  log(`  Boot reconcile: order ${id8}... was left executing with no fill in the boot window and the chain counts ${chainCount} fill(s), the database ${rowCount} -- every missing fill is recorded from the chain`)
  return "ahead"
}

/**
 * [goal 168d R3-1] The last fill a boot path found for a Split DCA leg is recorded (reconcile.js `recount`) and the
 * executor's count, read with it, is beyond the row: fills were made after it, by another executor, while the row was
 * held. The row stays `executing` and a boot search records them from the chain (from the row's last recorded fill, by
 * transaction, in chain order: legFillsFromChain); its last fill counts again, until the row equals the chain's count.
 * Released instead, a basket over or a cancel left them unrecorded and the row below origin/main's count (which numbered
 * the found fill by that count). Bounded as every boot search (LEG_BOOT_SEARCH_GIVE_UP_MS, stored): a stored recount of
 * the same lock keeps its start across a restart; any other entry of the row (the episode just ended) is replaced.
 */
function legRecount(orderId, res, execAddress) {
  const row = res.row
  let target = null
  try {
    target = orderTargetOf(row)
  } catch {
    target = null
  }
  if (!target) return // not a V3 order a search can read: the stale-lock release frees the row, as before
  const lock = String(row.updated_at ?? "")
  const e = legBootSearchStored.get(orderId)
  const nowMs = Date.now()
  const kept = Boolean(e) && e.recount === true && e.lock === lock && Number.isFinite(e.startedAt) && e.startedAt > 0
  const startedAt = kept ? Math.min(e.startedAt, nowMs) : nowMs
  legSearchErrors.delete(orderId)
  legFillSearch.forget(orderId)
  legCountSearch.forget(orderId)
  legBootSearches.set(orderId, { row, target, execAddress, chainCount: res.chainAhead, fill: null, startedAt, synced: true, recount: true })
  legBootSearchStored.set(orderId, { lock, startedAt, fill: null, recount: true })
  saveLegBootSearchStored()
  log(`  Boot reconcile: order ${String(orderId).slice(0, 8)}... the chain counts ${res.chainAhead} fill(s), the database ${Number(row.dca_executed)} after its fill #${res.executionNumber} -- the later fill(s) are recorded from the chain too (the row stays held)`)
}

/** [goal 168e R4-4] The reconcile line's note for a leg's fill numbered by the count now (its block's state not served). */
const numberedNowNote = (res) => (res?.numberedNow === true ? "; numbered by the executor's count now: the node cannot serve the state at its block" : "")

/**
 * [goal 168e R4-4, audit A123d] A Split DCA leg's boot-found fill on the reconcile list (one fill behind at the boot) whose
 * block's state the node does not serve (reconcile.js "moved"), with the chain now two or more fills beyond the row: the
 * fills made since are not known by number without that state. On dc887eba the fill was held for good there (no number by
 * guess; a node without archive state never answers); origin/main records it under the count now. Now the row gets a leg
 * boot search, as legBootFill gives one two or more behind: held, every missing fill found in the logs from the row's last
 * recorded fill and recorded by its position (no state read at a past block), and bounded by LEG_BOOT_SEARCH_GIVE_UP_MS
 * (a stored start of the same lock kept, with the first boot's fill: keepFirstFill), whose give-up records this fill under
 * the executor's count read when the node could not serve that block's state (`numberIfUnread`). False (the entry stays on the list) when the row signs no order a search can read, or a
 * search of the row is already running. Never throws.
 */
function legSearchFromReconcile(entry, res) {
  const row = res.row
  const id = entry.orderId
  let target = null
  try {
    target = row ? orderTargetOf(row) : null
  } catch {
    target = null
  }
  if (!target || legBootSearches.has(id) || !Number.isSafeInteger(res.chainCount)) return false
  const lock = String(row.updated_at ?? "")
  const e = legBootSearchStored.get(id)
  const same = Boolean(e) && e.lock === lock
  const nowMs = Date.now()
  const kept = same && Number.isFinite(e.startedAt) && e.startedAt > 0
  const s = {
    row,
    target,
    execAddress: entry.execAddress,
    chainCount: res.chainCount,
    fill: { txHash: entry.txHash, execAddress: entry.execAddress, blockNumber: res.blockNumber, ...(Number.isSafeInteger(res.logIndex) ? { logIndex: res.logIndex } : {}), count: res.chainCount },
    startedAt: kept ? Math.min(e.startedAt, nowMs) : nowMs,
    synced: true,
  }
  keepFirstFill(s, same ? storedFillOf(e.fill) : null)
  legSearchErrors.delete(id)
  legFillSearch.forget(id)
  legCountSearch.forget(id)
  legBootSearches.set(id, s)
  legBootSearchStored.set(id, { lock, startedAt: s.startedAt, fill: storedFillOf(s.firstFill ?? s.fill) })
  saveLegBootSearchStored()
  log(`  Boot reconcile: order ${String(id).slice(0, 8)}... the node cannot serve the state at its fill's block and the chain counts ${res.chainCount} fill(s), the database ${Number(row.dca_executed)} -- every missing fill is recorded from the chain (tx ${String(entry.txHash).slice(0, 10)}... is the latest; the row stays held)`)
  return true
}

/**
 * [goal 168b S-1] The boot search of `id` ends without every fill: the latest goes to the ordinary reconcile, one alert.
 * [goal 168c R2-1] A search legBootCount registered has no latest fill (the boot window held none): nothing is recorded,
 * the row is released (origin/main records nothing for it either); its count never read: no alert (nothing is known to
 * be missing), the line only.
 * [goal 168c R2-2] The fill recorded is the one the FIRST boot reconcile found (stored: origin/main recorded it at that
 * boot), under its own number, and, when a later boot found a newer one, that one after it (one reconcile
 * entry: the first held with the newer as its `rest`, so they land in chain order); the row leaves `executing` when the
 * last lands (or, nothing recorded, at the stale-lock release of this cycle). Its stored entry goes when nothing is
 * recorded; a fill handed to the reconcile list keeps it (the row is still `executing` until the fill lands: a restart
 * before then gives up again at once, with the same fill, instead of a new 2 hours; the next boot drops it once the row
 * has left `executing`).
 */
async function giveUpLegBootSearch(id, s, why) {
  legBootSearches.delete(id)
  legSearchErrors.delete(id)
  legFillSearch.forget(id)
  legCountSearch.forget(id) // [goal 168d R3-1]
  if (!s.fill) forgetLegBootSearchStored(id)
  const id8 = String(id).slice(0, 8)
  if (s.fill) {
    const atIso = new Date().toISOString()
    // [goal 168d R3-1, A123c] each fill under its place on the chain: the executor's count at its own block (reconcile.js
    // numberAtBlock), never a number read at a boot (the count after the window, which a fill made meanwhile moves)
    // [goal 168e R4-4, A123d] `numberIfUnread`: a node that does not serve that block's state numbers it by the executor's
    // count read at the boot that found it (`count`; origin/main numbers it so, at its boot), never by the count at the
    // give-up (a fill made in the 2 hours since moves it); the first boot's fill below the latest's. Never held for good.
    const latestNumber = Number.isSafeInteger(s.fill.count) ? s.fill.count : s.chainCount
    if (s.firstFill) {
      const firstNumber = Number.isSafeInteger(latestNumber) ? Math.min(Number.isSafeInteger(s.firstFill.count) ? s.firstFill.count : latestNumber - 1, latestNumber - 1) : null
      scanState.reconcile.add({ orderId: id, txHash: s.firstFill.txHash, kind: RECONCILE_FILL, execAddress: s.firstFill.execAddress, atIso, nextBestOut: null, nextBestSource: null, numberAtBlock: true, numberIfUnread: firstNumber, hold: true, rest: [{ txHash: s.fill.txHash, numberAtBlock: true, numberIfUnread: latestNumber }], recount: true })
      log(`  Boot reconcile: order ${id8}... the fill its first boot reconcile found (tx ${String(s.firstFill.txHash).slice(0, 10)}...) is recorded too, before the latest, under its number on the chain`)
    } else {
      scanState.reconcile.add({ orderId: id, txHash: s.fill.txHash, kind: RECONCILE_FILL, execAddress: s.fill.execAddress, atIso, nextBestOut: null, nextBestSource: null, numberAtBlock: true, numberIfUnread: latestNumber, recount: true })
    }
    stats.bootReconciled++
    // [goal 168e R4-6, A123d] what happens: the reconcile list records it (from the next cycle; held while its write fails)
    log(`  Boot reconcile: order ${id8}... the search for its missing fill(s) gave up (${why}) -- its latest fill (tx ${String(s.fill.txHash).slice(0, 10)}...) goes to the reconcile list, the row held until it is recorded: under the executor's count at its block, or, when the node does not serve that block's state, the count read when it was found`)
  } else if (s.recount === true) {
    // [goal 168d R3-1] legRecount's search: the fills after the row's last recorded one were not found
    log(`  Boot reconcile: order ${id8}... the search for the fill(s) after its last recorded one gave up (${why}) -- nothing more is recorded: released to the normal flow`)
  } else {
    log(`  Boot reconcile: order ${id8}... the search for its missing fill(s) gave up (${why}) -- nothing is recorded (the boot window held no fill of it): released to the normal flow`)
  }
  // [goal 168e R4-4] the alert names what is still missing: by number, between the row's count and the executor's
  const rowCount = Number(s.row.dca_executed)
  const between = s.chainCount - rowCount - 1 - (s.firstFill ? 1 : 0)
  const fillsText = (from, to) => (from === to ? `fill #${from}` : `fills #${from} to #${to}`)
  if (s.chainCount === null) return
  await legChainAlert(
    s.row,
    "basket-leg-fill-unrecorded",
    `the previous keeper process left it executing; the executor counts ${s.chainCount} fill(s), the database ${rowCount}, and the search for the missing fills gave up (${why}). ` +
      (s.fill
        ? `Its latest fill (tx ${s.fill.txHash}) is recorded under its number on the chain (the executor's count at its block; the count read when it was found, when the node does not serve that block's state)` +
          (s.firstFill ? `, with the first boot's fill (tx ${s.firstFill.txHash}) before it` : "") +
          `. Still missing: ${between > 0 ? `${between} of the ${fillsText(rowCount + 1, s.chainCount - 1)}, with no execution row` : "none below it"}`
        : `None of them is recorded. Still missing: the ${fillsText(rowCount + 1, s.chainCount)}, with no execution row`) + // [goal 168d R3-1]
      ": list-missing-fills.mjs / backfill-execution.mjs.",
  )
}

/**
 * [goal 167 A.3 / goal 168 S-2] A leg's missing fills found on the chain, recorded in chain order through reconcile.js,
 * each exactly once. The first that does not land is held for reconcile WITH the fills found after it (`rest`):
 * reconcilePending records it and then them, so no fill the search found is dropped (A122 S-2: they were, and the next
 * search could not see them). "recorded", "held", or null (a fill reverted or its row is gone: nothing more). Never throws.
 * [goal 168c R2-1, A123b] Every fill but the last is recorded with the row kept `executing` (reconcile.js `hold`): the row
 * leaves `executing` only with the last found fill, so while one is held (in this process's memory) the row is where a
 * restart's boot reconcile reads it, and the next process finds the held fill again from the row's last recorded one.
 */
async function recordFoundFills(publicClient, orderId, fills, { execAddress, atIso, recount = false }) {
  const id8 = String(orderId).slice(0, 8)
  for (let k = 0; k < fills.length; k++) {
    const f = fills[k]
    // [goal 168d R3-1] `recount`: fills a boot path found (the last reads the executor's count again: legRecount)
    const entry = { orderId, txHash: f.txHash, kind: RECONCILE_FILL, execAddress, atIso, nextBestOut: null, nextBestSource: null, cycles: 0, executionNumber: f.executionNumber, ...(f.numberAtBlock === true ? { numberAtBlock: true } : {}), ...(Number.isSafeInteger(f.numberIfUnread) ? { numberIfUnread: f.numberIfUnread } : {}), hold: k < fills.length - 1, ...(recount ? { recount: true } : {}) } // [goal 168e R4-4] numberIfUnread
    let res
    try {
      res = await reconcileEntry(entry, reconcileDeps(publicClient))
    } catch {
      res = { done: false, outcome: "unreadable" }
    }
    if (res.outcome === "recorded") {
      stats.reconciled++
      log(`  Reconciled order ${id8}... tx ${String(f.txHash).slice(0, 10)}...: the chain's fill #${res.executionNumber} is recorded (${res.counted ? "the row counts it already: not patched" : `status ${res.status}`}${numberedNowNote(res)})`) // [goal 168d R3-1] counted
      if (res.chainAhead !== undefined) legRecount(orderId, res, execAddress) // [goal 168d R3-1]
      continue
    }
    if (!res.done) {
      const rest = fills.slice(k + 1)
      scanState.reconcile.add(rest.length > 0 ? { ...entry, rest } : entry)
      scanState.ready.remove(orderId)
      log(
        `  Order ${id8}... tx ${String(f.txHash).slice(0, 10)}... -- fill ${Number.isSafeInteger(f.executionNumber) ? `#${f.executionNumber}` : "(numbered from the chain at its block)"} is not recorded yet (${res.outcome}): the order is held and the next cycle records it` + // [goal 168d R3-1]
          (rest.length > 0 ? ` and the ${rest.length} found after it` : ""),
      )
      return "held"
    }
    log(`  Order ${id8}... tx ${String(f.txHash).slice(0, 10)}... -- ${res.outcome}: nothing recorded`)
    return null
  }
  return "recorded"
}

/**
 * [ADR-028 §4.3 / owner decision 6.c] Mark an untrusted row `failed` with reason `unexecutable_token`: its
 * own canExecute call ran out of gas or reverted under the gas limit STRIKES_TO_FAIL times in a row, with
 * the RPC healthy each time. Only a row that is still active is touched (a cancelled order stays
 * cancelled). Never throws; when the write fails the strikes stay and it is tried again at the row's next turn.
 */
async function failUnexecutable(dbOrder) {
  try {
    const res = await supabaseFetch(`orders?id=eq.${dbOrder.id}&status=eq.active&chain_id=eq.${CHAIN_ID}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(buildOrderFailurePatch(FAILURE_REASON.UNEXECUTABLE_TOKEN, new Date().toISOString())),
    })
    if (!res.ok) {
      log(`  WARNING: order ${dbOrder.id.slice(0, 8)}... NOT marked ${FAILURE_REASON.UNEXECUTABLE_TOKEN} (HTTP ${res.status}) -- tried again at its next turn`)
      return false
    }
  } catch (err) {
    // [goal 187 §5] a write that timed out may have landed: its outcome is unknown, never "not marked"
    if (outcomeUnknown(err)) log(`  WARNING: order ${dbOrder.id.slice(0, 8)}...: the write marking it ${FAILURE_REASON.UNEXECUTABLE_TOKEN} timed out, its outcome unknown (${redactError(err, { max: 80 })}) -- read again at its next turn`)
    else log(`  WARNING: order ${dbOrder.id.slice(0, 8)}... NOT marked ${FAILURE_REASON.UNEXECUTABLE_TOKEN} (${redactError(err, { max: 80 })}) -- tried again at its next turn`)
    return false
  }
  scanState.rotation.forget(dbOrder.id)
  scanState.calls.delete(dbOrder.id)
  orderRetries.delete(dbOrder.id)
  quorumSkips.delete(dbOrder.id)
  clearInfraMisses(orderInfraMisses, dbOrder.id)
  stats.failedUnexecutable++
  log(
    `  Order ${dbOrder.id.slice(0, 8)}... FAILED -- reason=${FAILURE_REASON.UNEXECUTABLE_TOKEN}: its own canExecute call ran out of gas or reverted ` +
      `under ${UNTRUSTED_GAS_LIMIT} gas ${STRIKES_TO_FAIL} times in a row with the RPC healthy`,
  )
  return true
}

/**
 * [ADR-028 §4.1-4.3] The scan: of the active rows just read, which may go to the execution path now?
 * Nothing here locks a row. It writes only to mark overdue rows expired and to fail an unexecutable row.
 *   1. rows past their expiry are marked expired and leave the cycle;
 *   2. each remaining row gets its class from its signed order and the chain's feed registry;
 *   3. TRUSTED rows are asked canExecute all together (Multicall3, 100 per call, 2,000 per cycle). A row
 *      with no answer is unknown this cycle and is asked again in the next one;
 *   4. UNTRUSTED rows are asked one eth_call each, with a gas limit, 25 per cycle in rotation. NO untrusted
 *      row ever shares an eth_call with another row;
 *   5. rows that answered true join the ready list (ready-queue.js); the path gets the first MAX_BATCH * 3
 *      of it that are not inside a backoff window. A row being reconciled is left out of all of the above.
 * `complete` says whether `orders` is the whole active set: only then does a row's absence remove it.
 * @returns {Promise<{ batch: object[] }>} the rows the execution path gets this cycle, in order
 */
async function scanOrders(publicClient, orders, complete, present = new Set(orders.map((o) => o.id))) {
  scanState.cycle++
  scanState.client = publicClient
  const nowSec = Math.floor(Date.now() / 1000)
  const held = new Set(scanState.reconcile.ids())
  const scan = scanState.now

  // [details B.8] What the scan holds about an order (its call, when it was last examined, its strikes and
  // kept turn) is dropped only when the order was absent from two complete reads in a row.
  // [goal 150b R4.1] `present` = every live row read (`active` and `executing`).
  if (complete) {
    // [goal 150b R3.1] A cached call holds no state (it is rebuilt from the row): it goes at the FIRST complete read
    // without its row, so the cache never outgrows the active set (and never CALL_CACHE_MAX).
    for (const id of [...scanState.calls.keys()]) if (!present.has(id)) scanState.calls.delete(id)
    const mine = new Set([...scanState.lastExamined.keys(), ...scanState.firstSeen.keys(), ...scanState.flagged, ...scanState.rotation.ids()])
    const keep = scanState.absence.scan.keep(mine, present)
    for (const id of mine) {
      if (keep.has(id)) continue
      scanState.lastExamined.delete(id)
      scanState.firstSeen.delete(id)
      scanState.flagged.delete(id)
      scanState.rotation.forget(id)
    }
  }

  const overdue = orders.filter((o) => !held.has(o.id) && Number(o.expiry) < nowSec)
  if (overdue.length > 0) await expireOverdueOrders(nowSec, overdue, held)
  // [goal 150b R5.1, 150c R2-1(b)] An order that can never execute (not DCA, no usable stored route) is failed at first
  // contact and takes no part in the rest of the scan: never asked, never locked, never on the ready list.
  const notCommitted = orders.filter((o) => !held.has(o.id) && !(Number(o.expiry) < nowSec) && o.routeNotCommitted === true)
  if (notCommitted.length > 0) await failRouteNotCommitted(notCommitted)
  const live = orders.filter((o) => !held.has(o.id) && !(Number(o.expiry) < nowSec) && o.routeNotCommitted !== true)

  const registry = scanRegistry()
  const synced = await registry.sync(live.map((o) => o.order_data?.tokenIn))
  if (synced.failed > 0) scan.readErrors++
  const trusted = []
  const untrusted = []
  for (const o of live) (registry.classify(o.order_data) === TRUSTED ? trusted : untrusted).push(o)

  for (const o of trusted) if (!scanState.firstSeen.has(o.id)) scanState.firstSeen.set(o.id, scanState.cycle)
  // [goal 150b R1.4] The trusted pool passes half its creation ceiling: ops hears of it while there is room left.
  if (trusted.length > TRUSTED_POOL_ALERT_ABOVE) {
    await scanAlert(
      "trusted-pool",
      `Chain ${CHAIN_ID} holds ${trusted.length} active trusted orders (alert above ${TRUSTED_POOL_ALERT_ABOVE}; new ones are refused at ${TRUSTED_POOL_MAX}). All of them are asked every cycle up to ${TRUSTED_CEILING}.`,
    )
  }
  const { selected, over } = selectTrusted({ rows: trusted, lastExamined: scanState.lastExamined, firstSeen: scanState.firstSeen })
  if (over > 0) {
    await scanAlert(
      "trusted-ceiling",
      `Chain ${CHAIN_ID} holds ${trusted.length} active trusted orders; ${TRUSTED_CEILING} are asked per cycle, the ones examined longest ago first, so each is now asked every ${Math.ceil(trusted.length / TRUSTED_CEILING)} cycles instead of every cycle.`,
    )
  }
  const items = []
  for (const o of selected) {
    const c = canExecuteCallFor(o)
    if (c?.blocked) await flagUnroutable(o, c.blocked)
    else if (c) items.push({ id: o.id, to: c.to, data: c.data, abi: c.abi, row: o })
  }
  const asked = await askTrusted({
    items,
    call: (req) => publicClient.call(req),
    isRevert: (err) => classifyAskError(err) === ASK_EXECUTION,
  })
  const readyTrusted = []
  const notReady = []
  const saidCancelled = [] // [goal 184 C3] rows whose canExecute answered the contract's "Order cancelled": the mapping is read for them
  for (const it of items) {
    const answer = asked.answers.get(it.id)
    if (!answer) continue // no answer this cycle: unknown, never hostile; asked again next cycle
    scanState.lastExamined.set(it.id, scanState.cycle)
    if (answer.returnData && decodeCanExecute(it.abi, answer.returnData) === true) readyTrusted.push(it.row)
    else {
      notReady.push(it.id)
      if (answer.returnData && saysCancelled(decodeCanExecuteReason(it.abi, answer.returnData))) saidCancelled.push({ row: it.row, call: it }) // [goal 184 C3]
    }
  }
  const trustedAnswered = [...asked.answers.values()].some((a) => typeof a.returnData === "string")
  scan.trusted = trusted.length
  scan.trustedAsked = items.length
  scan.readErrors += asked.failedChunks + asked.unanswered
  if (items.length > 0 && !trustedAnswered) {
    await scanAlert("trusted-read-failed", `On chain ${CHAIN_ID} none of the ${items.length} trusted orders asked this cycle got an answer from the RPC, so none can execute until it answers. They are asked again next cycle; nothing was changed.`)
  }

  // UNTRUSTED: each one alone, with the gas limit, in rotation.
  const untrustedSaidCancelled = new Set() // [goal 184 C3]
  const askable = []
  for (const o of untrusted) {
    const c = canExecuteCallFor(o)
    if (c?.blocked) await flagUnroutable(o, c.blocked)
    else if (c) askable.push(o)
  }
  // [goal 150b R4.2] A row on the ready list needs no turn: the path asks it (it keeps its place in the line).
  const picks = scanState.rotation.select(askable.filter((o) => !scanState.ready.has(o.id)))
  const outcomes = await askUntrusted({
    items: picks.map((p) => {
      const c = canExecuteCallFor(p.row)
      return { id: p.row.id, to: c.to, data: c.data, abi: c.abi }
    }),
    call: (req) => publicClient.call(req),
    decode: (item, data) => {
      const canExec = decodeCanExecute(item.abi, data)
      if (canExec === null) throw new Error("the answer is not a canExecute answer")
      if (canExec === false && saysCancelled(decodeCanExecuteReason(item.abi, data))) untrustedSaidCancelled.add(item.id) // [goal 184 C3]
      return canExec
    },
  })
  const applied = scanState.rotation.apply({
    picks,
    outcomes,
    tokenOf: (row) => normalizeAddress(row.order_data?.tokenIn),
    trustedAnswered,
    rpcDown,
  })
  for (const row of applied.toFail) if (await failUnexecutable(row)) scan.failedUnexecutable++
  scan.untrusted = askable.length
  scan.untrustedAsked = picks.length
  scan.pool = untrusted.length
  scan.readErrors += applied.readErrors
  if (untrusted.length > UNTRUSTED_POOL_ALERT_ABOVE) {
    await scanAlert(
      "untrusted-pool",
      `Chain ${CHAIN_ID} holds ${untrusted.length} active untrusted orders (alert above ${UNTRUSTED_POOL_ALERT_ABOVE}; new ones are refused at ${UNTRUSTED_POOL_MAX}). They are asked ${UNTRUSTED_BUDGET} per cycle, so one waits up to ${Math.ceil(untrusted.length / UNTRUSTED_BUDGET)} cycles for its turn.`,
    )
  }
  const readyUntrusted = []
  for (const { row } of picks) {
    const outcome = outcomes.get(row.id)
    if (outcome?.kind === ASK_ANSWERED && outcome.canExec === true) readyUntrusted.push(row)
    else if (outcome?.kind === ASK_ANSWERED || outcome?.kind === ASK_EXECUTION) notReady.push(row.id)
    // a read error says nothing: a row already on the ready list stays there
    if (outcome?.kind === ASK_ANSWERED && outcome.canExec === false && untrustedSaidCancelled.has(row.id)) saidCancelled.push({ row, call: canExecuteCallFor(row) }) // [goal 184 C3]
  }
  // [goal 184 C3] A row whose canExecute said "Order cancelled": the executor's own cancelled state is read, and only that
  // read can make the row `cancelled` (from `active`, as the scan read it). No such answer: nothing is read.
  // [goal 184b §1, audit A127 M-1] 5 at a time, no new read after 15 s, then the alerts (on 943e2bac: one after the other).
  if (saidCancelled.length > 0) await readScanCancels(publicClient, saidCancelled)

  // The ready list: rows that answered true join it (behind those already waiting), rows that answered
  // "not executable" leave it, and only a COMPLETE read removes a row for being absent.
  scanState.ready.update({
    ready: [...readyTrusted, ...readyUntrusted].map((o) => o.id),
    notReady,
    present: complete ? present : null, // [goal 150b R4.1] a row leaves after TWO complete reads without it
  })
  const rowsById = new Map(live.map((o) => [o.id, o]))
  const nowMs = Date.now()
  const batch = scanState.ready.batch({ rowsById, limit: MAX_BATCH * 3, skip: (row) => inRetryBackoff(row, nowMs) })

  return { batch }
}

/**
 * [goal 184 C1] Lock an active row of this chain (`executing`). The database says how many rows the PATCH changed
 * (`count=exact`: PostgREST's Content-Range, order-status.js rowsChanged): `{ locked: true }` only for exactly one.
 * No row (a cancel written after the scan read it, another process holding it), an answer that cannot be read, or a
 * refused request: `{ locked: false, why }`, and nothing is sent. A request that throws throws, as before (the path's catch).
 * Before, the no-row answer of a PATCH sent without a count (range `*`, total `*`) was taken for a lock.
 */
async function lockOrder(orderId) {
  const res = await supabaseFetch(
    // [CHORE-ORDER-API-CHAIN-AWARE] Defense-in-depth: the id is already row-specific, but the chain
    // filter ensures a keeper can only claim rows for its own chain even if an id from another chain
    // somehow reached this call.
    `orders?id=eq.${orderId}&status=eq.active&chain_id=eq.${CHAIN_ID}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=headers-only,count=exact" }, // [goal 184 C1] the answer counts the rows changed
      body: JSON.stringify({
        status: "executing",
        updated_at: new Date().toISOString(),
      }),
    }
  )
  return lockAnswer(res) // [goal 184 C1] { locked, why }
}

/**
 * [goal 184 C2] The keeper's own status moves through this: an unlock (`active`) lands only on a row still `executing`
 * (the keeper's lock), the path's expiry before the lock (`expired`) only on a row still `active` (order-status.js
 * MOVES_FROM). A row someone else moved keeps its status (moveOrderStatus). Before, the PATCH filtered by id only.
 */
async function updateOrderStatus(orderId, status) {
  const from = MOVES_FROM[status]
  if (from === undefined) throw new TypeError(`updateOrderStatus: the keeper never moves a row to ${status} this way`)
  await moveOrderStatus(orderId, from, { status, updated_at: new Date().toISOString() })
}

/**
 * [goal 184 C2] A status move of the keeper's: `patch` (its `status` included) lands only on a row still in `from`, the
 * status the keeper put the row in. The database says how many rows that changed (`count=exact`, as the lock). None: the
 * row's status is someone else's (`cancelled`, `expired`, `failed`, `executed`, or `active` again) and is KEPT; the rest of
 * the attempt's record (order-status.js recordOf: attempt time, miss reason, counters; never `status`, `error`,
 * `executed_at`) is written by a second request on the row without `status`, which also answers the status; with nothing to
 * record, the status is only read. One line says "status kept: <status>". A refused request is logged by patchOrderRow and
 * nothing more is asked; a request that throws throws, as before. Resolves to { moved, res } (res: the last Response).
 */
async function moveOrderStatus(orderId, from, patch) {
  // [goal 184b §5] `now`: the row's status as the move left it (null: not known), for a caller that says whose it is
  const res = await patchOrderRow(orderId, patch, { where: `&status=eq.${from}`, prefer: "return=minimal,count=exact" })
  if (!res.ok) return { moved: false, res, now: null }
  const range = res.headers.get("content-range")
  const rows = rowsChanged(range)
  if (rows === 1) return { moved: true, res, now: patch.status }
  const record = recordOf(patch)
  const second = record === null
    ? await supabaseFetch(`orders?id=eq.${orderId}&select=status`, { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })
    : await patchOrderRow(orderId, record, { where: "&select=status", prefer: "return=representation" })
  let now = null
  try {
    const got = await second.clone().json()
    now = Array.isArray(got) && got.length === 1 ? got[0]?.status : null
  } catch { /* the status is not readable: "unknown" */ }
  const id8 = String(orderId).slice(0, 8)
  if (rows === 0) {
    log(`  Order ${id8}... status kept: ${shownStatus(now)} (the keeper's ${from} -> ${patch.status} found the row no longer ${from}${record === null ? "" : "; the attempt's record is written without the status"})`)
  } else {
    log(`  Order ${id8}... the keeper's ${from} -> ${patch.status} has an answer that cannot be read (${shownRange(range)}); the row is now ${shownStatus(now)}${record === null ? "" : "; the attempt's record is written without the status"}`)
  }
  return { moved: rows === null && now === patch.status, res: record === null ? res : second, now }
}

// [FIX-RETRY-CAP-RESTART] PATCH an orders row, tolerating a database that has not yet received
// migration 20260827190000_add_orders_retry_state.sql. PostgREST rejects an unknown column with
// HTTP 400 (PGRST204 "Could not find the '<col>' column"); if that happens for the retry-state
// columns, the STATUS transition must still land — an order that should be 'failed' must not sit
// in 'executing' until the stale-unlock returns it to 'active' and it is retried forever — so the
// patch is re-sent without them and ops is paged. Any other non-2xx is logged, never swallowed.
//
// [FIX-RETRY-FALLBACK-MIGRATION-LAGS] This function is also the SENSOR for the fallback: the same
// two outcomes that already distinguish "columns rejected" from "columns written" now drive
// `retryStateAvailability`, so the failure ladder knows which source of truth it may use.
//   • the specific 400 naming a retry-state column  → markMissing()  (decision falls back to Map)
//   • a patch that CARRIED those columns is accepted → markPresent() (decision returns to the row)
// Only a patch that actually carried the columns can clear the state — a status-only patch
// succeeding proves nothing about the schema, and neither does the stripped re-send below.
//
// [ADR-026] The two infra-miss columns (last_infra_miss_at / last_infra_miss_reason, migration
// 20261104120000_orders_infra_miss.sql, applied manually) get the SAME tolerance, independently: the
// specific 400 naming one of them re-sends the patch without them (logged once per process) and
// never touches `retryStateAvailability` — that sensor is about the retry-state columns only.
const retryStateAvailability = createRetryStateAvailability()
let infraMissColumnsWarned = false
async function patchOrderRow(orderId, patch, { where = "", prefer = "return=minimal" } = {}) {
  // [goal 167 C] `where`: a further condition on the row (patchFillRow's status condition); `prefer`: what the answer holds
  const send = (body) =>
    supabaseFetch(`orders?id=eq.${orderId}${where}`, {
      method: "PATCH",
      headers: { Prefer: prefer },
      body: JSON.stringify(body),
    })
  const carriesRetryState = (p) => Object.keys(stripRetryStateColumns(p)).length < Object.keys(p).length
  const carriesInfraMiss = (p) => Object.keys(stripInfraMissColumns(p)).length < Object.keys(p).length

  let current = patch
  let res = await send(current)
  let body = ""
  if (!res.ok) {
    try { body = await res.text() } catch { /* body is diagnostic only */ }
    if (res.status === 400 && carriesInfraMiss(current) && isInfraMissColumnRejection(body)) {
      if (!infraMissColumnsWarned) {
        infraMissColumnsWarned = true
        console.error(
          `  Order ${orderId.slice(0, 8)}... infra-miss columns REJECTED (${res.status}: ${body.slice(0, 160)}) — ` +
            `migration 20261104120000_orders_infra_miss.sql is NOT applied; the 24 h infra-miss count stays empty. Re-sending without them (logged once per process).`,
        )
      }
      current = stripInfraMissColumns(current)
      res = await send(current)
      if (!res.ok) { try { body = await res.text() } catch { /* diagnostic only */ } }
    }
  }
  const hadRetryState = carriesRetryState(current)
  if (res.ok) {
    // The migration is applied (possibly JUST applied, mid-process): the row can hold the count
    // again, so the decision must go back to reading it. This is what stops the fallback latching.
    if (hadRetryState && !retryStateAvailability.isAvailable()) {
      retryStateAvailability.markPresent()
      log(
        "  retry-state columns are available again — the retry cap is reading the persisted count " +
          "(restart-proof) once more; the in-memory fallback is off",
      )
    }
    return res
  }
  const stripped = stripRetryStateColumns(current)
  if (res.status === 400 && hadRetryState && /consecutive_failures|last_attempt_at/.test(body)) {
    console.error(
      `  Order ${orderId.slice(0, 8)}... retry-state columns REJECTED (${res.status}: ${body.slice(0, 160)}) — ` +
        `migration 20260827190000_add_orders_retry_state.sql is NOT applied; the retry cap has fallen back to the in-memory count (resets on restart). Re-sending without them.`,
    )
    if (retryStateAvailability.markMissing()) {
      try {
        await alertOps(
          { kind: "schema-drift", detail: RETRY_STATE_COLUMNS_MISSING_ALERT },
          TIER_WARN_THRESHOLD,
        )
      } catch { /* alert is best-effort */ }
    }
    res = await send(stripped)
    if (res.ok) return res
    try { body = await res.text() } catch { /* diagnostic only */ }
    // [ADR-026] Both migrations missing: PostgREST named last_attempt_at first (patch key order), so
    // the infra columns are only rejected NOW — strip them too; the status transition must land.
    if (res.status === 400 && carriesInfraMiss(stripped) && isInfraMissColumnRejection(body)) {
      infraMissColumnsWarned = true
      res = await send(stripInfraMissColumns(stripped))
      if (res.ok) return res
      try { body = await res.text() } catch { /* diagnostic only */ }
    }
  }
  console.error(`  Order ${orderId.slice(0, 8)}... orders PATCH FAILED (${res.status}: ${body.slice(0, 160)}) — patch keys: ${Object.keys(patch).join(",")}`)
  return res
}

/** [goal 167 C] The statuses a recorded fill may move a row out of: the keeper's own two. */
const FILL_MAY_MOVE = "&status=in.(active,executing)&select=id"
const FILL_KEEPS_STATUS = "&status=not.in.(active,executing)"

/**
 * [goal 167 C] The order patch of a recorded fill: the order loop's two (DCA, Limit / Stop-Loss) and the reconcile's
 * (reconcile.js, through reconcileDeps). Recording a fill never moves a row out of `cancelled`, `expired` or `failed`
 * (A121: a cancel made while the transaction was in flight was undone by the fill). The whole patch, status included,
 * lands only on a row still `active` or `executing`: one request, as before, for that usual case. A row in any other
 * status gets the same patch WITHOUT `status` and `executed_at` (a second request): the fill's count, transaction,
 * time and retry reset are recorded, the status stays the user's or the keeper's (a cancelled row keeps its true
 * count). Resolves to the last Response, as patchOrderRow does.
 */
async function patchFillRow(orderId, patch) {
  const res = await patchOrderRow(orderId, patch, { where: FILL_MAY_MOVE, prefer: "return=representation" })
  if (!res.ok) return res
  let rows = null
  try {
    rows = await res.clone().json()
  } catch { /* no readable answer: the second request below is harmless either way */ }
  if (Array.isArray(rows) && rows.length > 0) return res
  const kept = { ...patch }
  delete kept.status
  delete kept.executed_at
  log(`  Order ${String(orderId).slice(0, 8)}... is no longer active or executing: its fill is recorded, its status is kept`)
  return patchOrderRow(orderId, kept, { where: FILL_KEEPS_STATUS })
}

// [chore/dca-resilience] Single failure handler for BOTH the no-route path and a
// thrown/reverted execution. The decision is the pure, unit-tested
// planFailureHandling() (retry-policy.js); this function only EXECUTES the plan:
//   (1) expiry wins — an expired order becomes 'expired' (its own status), never
//       a generic route 'failed';
//   (2) a PERMANENT cause (allowance/balance/nonce) fails NOW with that reason;
//   (3) a TRANSIENT miss keeps the order ACTIVE and retries a later cycle
//       (backoff), failing only after MAX_CYCLE_FAILURES consecutive misses with
//       no_route_after_retries + a one-shot #201 Telegram alert.
// Never double-executes: only status/error/updated_at are written here — never
// dca_executed — so completed DCA chunks are preserved.
// [FIX-RETRY-CAP-RESTART] The count is read from the ROW (dbOrder.consecutive_failures — fetched
// fresh every cycle by fetchActiveOrders' select=*), never from the in-memory Map, so a restart
// cannot reset the ladder. executorErrorName (revert-decode.js) is forwarded so the cap failure on
// the executor's own InsufficientOutput is named min_output_unreachable (Task 3), not no-route.
// [FIX-RETRY-FALLBACK-MIGRATION-LAGS] ...except in the ONE state where the row cannot hold a count
// (the migration has not been applied), where `prevFailuresForDecision` hands back the cached
// count so the cap still fires within this process instead of never firing at all. When the
// columns ARE available it returns 0, and since planFailureHandling takes max(persisted, prev),
// the decision provably follows the ROW — the Map cannot raise it. Do not inline this ternary:
// the two states are unit-tested through that one function.
// [ADR-026] The miss's EVIDENCE (noRouteCause / minedRevert / txSent / the paused state) reaches the
// plan so every miss is tagged `infra` or `order` (retry-policy.js classifyMissCause); the log line
// names the cause. Only an `order` miss advances consecutive_failures; an `infra` miss (kind
// "infra") keeps the order active, writes last_attempt_at + last_infra_miss_at/_reason and leaves the
// count untouched — the same-process cache mirrors that unchanged count.
async function handleExecutionFailure(dbOrder, { err = null, swapReason = null, executorErrorName = null, noRoute = false, noRouteCause = null, minedRevert = false, txSent = false } = {}, obsCtx = null) {
  const plan = planFailureHandling({
    dbOrder,
    err,
    swapReason,
    executorErrorName,
    noRoute,
    noRouteCause,
    minedRevert,
    txSent,
    paused: rpcAuthMonitor ? rpcAuthMonitor.state().paused : null,
    prevFailures: prevFailuresForDecision({
      columnsAvailable: retryStateAvailability.isAvailable(),
      cached: orderRetries.get(dbOrder.id),
    }),
    nowSec: Math.floor(Date.now() / 1000),
    nowIso: new Date().toISOString(),
  })

  // Apply the Supabase patch (status [+ error] + updated_at + consecutive_failures/last_attempt_at).
  const move = await moveOrderStatus(dbOrder.id, "executing", plan.patch) // [goal 184 C2] only out of the keeper's own lock: a status someone else wrote is kept

  // [goal 184b §5, audit A127 L-2] whose status the row has when the move did not land (null: it landed)
  const notMoved = move.moved
    ? null
    : !move.res.ok
      ? `the move was refused (HTTP ${move.res.status}), the row is not flagged`
      : move.now === null || move.now === undefined
        ? "the row's status after the move cannot be read, so it is not known to be the keeper's"
        : `the row keeps ${shownStatus(move.now)}, a status another party wrote`

  // [#201] One-shot Telegram alert at the cap.
  // [goal 184b §5, audit A127 L-2] AFTER the move, and only when the row moved to the keeper's FAILED. A row that kept another
  // party's status (or a move the database refused) gets no alert; the fail's line says whose status the row has. Before
  // (943e2bac): sent before the move, "flagging FAILED", whatever the move then found.
  if (plan.alert && move.moved) {
    try {
      await alertOps(
        {
          kind: "failed-exec",
          id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
          detail: `Order ${dbOrder.id.slice(0, 8)}… (${dbOrder.order_type}) hit ${plan.failures} consecutive transient failures — flagged FAILED (${plan.reason}). Completed chunks (dca_executed=${dbOrder.dca_executed ?? 0}) are kept.`,
        },
        scoreFromContext(obsCtx || {}),
      )
    } catch { /* alert is best-effort, never blocks the fail */ }
  }

  // [A73 S-1] An ORDER miss (retry / fail / expired) ends the run of consecutive infra misses.
  if (plan.kind !== "infra") clearInfraMisses(orderInfraMisses, dbOrder.id)

  // Refresh the same-process backoff cache (the row already carries the authoritative count).
  if (plan.clearRetries) {
    orderRetries.delete(dbOrder.id)
  } else {
    orderRetries.set(dbOrder.id, { count: plan.failures, lastAttempt: Date.now() })
  }

  if (plan.kind === "expired") {
    log(`  Order ${dbOrder.id.slice(0, 8)}... expired — recording 'expired', not a route failure`)
  } else if (plan.kind === "infra") {
    // [ADR-026 §2] Ours, not the order's: the ladder did not move. [A73 S-1] The in-memory infra
    // streak spaces the next attempt at the ladder's cadence (counts nothing, cleared by any order
    // miss or fill).
    stats.infraMisses++
    const infra = recordInfraMiss(orderInfraMisses, dbOrder.id, { reason: plan.causeReason, nowMs: Date.now() })
    log(`  Order ${dbOrder.id.slice(0, 8)}... infra miss (${plan.causeReason}) — NOT counted (${plan.failures}/${MAX_CYCLE_FAILURES}); order left active, infra streak ${infra.streak}, retry in ~${Math.round(infra.backoffMs / 1000)}s`)
    // [A73 C(3) / C(1)] A persistent run of UNRECOGNISED infra misses (unclassified / misroute /
    // keeper-config) is most likely our bug or config: page ops ONCE (critical tier), then at most
    // hourly while it persists. The order is still never burned.
    if (infra.alert) {
      try {
        await alertOps(
          {
            kind: "infra-miss-streak",
            id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
            detail: `Order ${dbOrder.id} (${dbOrder.order_type}) on chain ${CHAIN_ID} missed ${infra.unrecognisedStreak} consecutive cycles for an UNRECOGNISED infra reason (${plan.causeReason}) over ~${Math.max(1, Math.round((Date.now() - infra.unrecognisedSince) / 60_000))} min. NOT counted against the order (ADR-026) — this points at the keeper or /api/swap, not the order: read this order's "infra miss" log lines; docs/Runbooks/EXECUTOR-OPERATIONS.md § 8. Next reminder in ≥ 1 h while it persists.`,
          },
          TIER_CRITICAL_THRESHOLD,
        )
      } catch { /* alert is best-effort, never blocks the cycle */ }
    }
  } else if (plan.kind === "fail" && notMoved === null) {
    log(`  Order ${dbOrder.id.slice(0, 8)}... FAILED — reason=${plan.reason} cause=${plan.cause}:${plan.causeReason} (after ${plan.failures} attempt(s))`)
  } else if (plan.kind === "fail") {
    // [goal 184b §5, audit A127 L-2] FAILED only when the row moved to it
    log(`  Order ${dbOrder.id.slice(0, 8)}... not moved to failed (reason=${plan.reason} cause=${plan.cause}:${plan.causeReason}, after ${plan.failures} attempt(s))${plan.alert ? ", no failed-exec alert" : ""} -- ${notMoved}`)
  } else {
    log(`  Order ${dbOrder.id.slice(0, 8)}... transient miss ${plan.failures}/${MAX_CYCLE_FAILURES} cause=${plan.cause}:${plan.causeReason}, retry in ~${Math.round(plan.backoffMs / 1000)}s (left active)`)
  }
}

/**
 * [goal 184 C3] A cancel made on the chain becomes a cancelled row. Asked when canExecute refused the order: at the path
 * (any refusal, the row locked: `from` "executing") and in the scan (a refusal that says "Order cancelled", the row
 * `active`). The executor's OWN cancelled state for the order hash is READ (`cancelledOrders`, the public mapping of the v2
 * and v3 executors, within LEG_CHAIN_READ_TIMEOUT_MS); only `true` moves the row, from `from` to `cancelled` with `error`
 * FAILURE_REASON.CANCELLED (moveOrderStatus: a status someone else wrote is kept). A false, failed or timed-out read changes
 * nothing. One ops alert per order, when the keeper moved it. A basket leg so moved is a stopped leg (the coordinator's).
 * true when the row is no longer the keeper's to unlock (moved, or found in another status); false otherwise (the caller
 * goes on as before). Never throws.
 * [goal 184b §1, audit A127 S-1] The alert is no longer one best-effort send after the move: its entry is pending on disk
 * BEFORE the move (pendCancelAlert), settled when the database says the move changed one row, and sent by
 * flushCancelAlerts (at the path: at once; in the scan: once every read of the step is done, readScanCancels), retried
 * until Telegram answers OK.
 */
async function cancelledOnChain(publicClient, dbOrder, from, target) {
  const moved = await cancelReadAndMove(publicClient, dbOrder, from, target)
  await flushCancelAlerts() // [goal 184b §1] the path's alert at once (with any other due)
  return moved
}

/**
 * [goal 184b §1, audit A127 M-1] The scan's cancel step: the rows whose canExecute said "Order cancelled", read
 * CANCEL_READS_AT_ONCE at a time (each within LEG_CHAIN_READ_TIMEOUT_MS), and no new read is started once
 * CANCEL_READS_BUDGET_MS have passed (owner decision 2026-12-18: 5 at a time alone take 40 s for 38 reads that do not
 * answer; the ones left are read at their next refusal, next cycle). Then the alerts due. Before (943e2bac): one after
 * the other, each with its own alert send, 190 s for 38 reads that hang and 380 s for 38 sends that hang. Never throws.
 */
const CANCEL_READS_AT_ONCE = 5
const CANCEL_READS_BUDGET_MS = 15_000
async function readScanCancels(publicClient, saidCancelled) {
  let next = 0
  let over = false
  const budget = setTimeout(() => {
    over = true
  }, CANCEL_READS_BUDGET_MS) // a timer, not the clock: no new read once it fires
  const reader = async (atBlock) => {
    while (!over && next < saidCancelled.length) {
      const { row, call } = saidCancelled[next++]
      await cancelReadAndMove(publicClient, row, "active", orderTargetOfCall(call), atBlock)
    }
  }
  try {
    // [goal 184b §3] the block every read of the step is made at, read once (inside the step's 15 s)
    let atBlock = null
    try {
      atBlock = await cancelReadBlock(publicClient)
    } catch (err) {
      const kind = errorName(err)
      scanState.now.readErrors++
      log(`  Cancel reads: the latest block could not be read (${kind}) -- the ${saidCancelled.length} orders whose canExecute said "Order cancelled" are not read this cycle, nothing changed, read at their next refusal`)
      next = saidCancelled.length // none is read; none is "left" either (the line above says it)
    }
    if (atBlock !== null) await Promise.all(Array.from({ length: Math.min(CANCEL_READS_AT_ONCE, saidCancelled.length) }, () => reader(atBlock)))
  } finally {
    clearTimeout(budget)
  }
  const left = saidCancelled.length - next
  if (left > 0) log(`  ${left} of the ${saidCancelled.length} orders whose canExecute said "Order cancelled" were not read this cycle (its reads took ${CANCEL_READS_BUDGET_MS / 1000} s) -- read at their next refusal`)
  await flushCancelAlerts()
}

/**
 * [goal 184b §3, audit A127 S-3] cancelledOrders is read this many blocks behind the latest block the node gives, about two
 * minutes (Ethereum 12 s blocks, Base 2 s, Arbitrum One 0.25 s; the testnets as their mainnets; any other chain the deepest).
 * The keeper had no per-chain confirmation depth (its receipts are waited at viem's default of one confirmation). A cancel
 * newer than that is not seen yet, and one a reorg drops before then is never seen; meanwhile the contract refuses the order,
 * nothing is sent. Before (943e2bac): read at `latest`, a cancel later reorged out had already cancelled the row for good.
 */
const CANCEL_READ_DEPTH_BLOCKS = Object.freeze({ 1: 12, 8453: 60, 42161: 480, 11155111: 12, 84532: 60 })
const CANCEL_READ_DEPTH = BigInt(CANCEL_READ_DEPTH_BLOCKS[CHAIN_ID] ?? 480)
let cancelReadBlockOfCycle = null // this cycle's block (a promise: one getBlockNumber a cycle); executeCycle resets it
function cancelReadBlock(publicClient) {
  if (cancelReadBlockOfCycle === null) {
    cancelReadBlockOfCycle = withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () => publicClient.getBlockNumber()).then((latest) => {
      const head = BigInt(latest)
      return head > CANCEL_READ_DEPTH ? head - CANCEL_READ_DEPTH : 0n
    })
    cancelReadBlockOfCycle.catch(() => {}) // each caller reads the outcome; never an unhandled rejection
  }
  return cancelReadBlockOfCycle
}

/** cancelledOnChain's read and move, without the send. `atBlock`: the block to read at (the scan's); none: this cycle's. */
async function cancelReadAndMove(publicClient, dbOrder, from, target, atBlock = null) {
  const id8 = String(dbOrder.id).slice(0, 8)
  let cancelled = null
  try {
    if (!target) throw new Error("no order hash")
    const blockNumber = atBlock ?? (await cancelReadBlock(publicClient))
    const raw = await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
      publicClient.readContract({ address: target.address, abi: CANCELLED_ORDERS_ABI, functionName: "cancelledOrders", args: [target.orderHash], blockNumber }),
    )
    cancelled = typeof raw === "boolean" ? raw : null
  } catch (err) {
    const kind = errorName(err)
    scanState.now.readErrors++
    log(`  Order ${id8}... the executor's cancelled state could not be read (${kind}) -- nothing changed, asked again at its next refusal`)
    return false
  }
  if (cancelled === null) {
    log(`  Order ${id8}... the executor's cancelled state is not a yes or a no -- nothing changed`)
    return false
  }
  if (cancelled === false) return false
  const pending = pendCancelAlert(dbOrder, from, target) // [goal 184b §1] on disk BEFORE the move: a lost answer or a restart loses no alert
  let move
  try {
    move = await moveOrderStatus(dbOrder.id, from, { status: "cancelled", error: FAILURE_REASON.CANCELLED, updated_at: new Date().toISOString() })
  } catch (err) {
    const kind = errorName(err)
    log(`  Order ${id8}... is cancelled on the chain; the write that records it failed (${kind}) -- tried again at its next refusal`)
    return false // [goal 184b §1] its alert stays pending, not settled: the row is read before any send
  }
  if (!move.res.ok) {
    log(`  Order ${id8}... is cancelled on the chain; the write that records it was refused (HTTP ${move.res.status}) -- tried again at its next refusal`)
    return false
  }
  scanState.ready.remove(dbOrder.id)
  orderRetries.delete(dbOrder.id)
  quorumSkips.delete(dbOrder.id)
  clearInfraMisses(orderInfraMisses, dbOrder.id)
  // [goal 184b §1] Settled only when the database said ONE row changed; a move moveOrderStatus took from the status it read
  // after an answer it could not read stays "not known" (its row is read before the send).
  if (pending && move.moved && rowsChanged(move.res.headers.get("content-range")) === 1) {
    pending.settled = true
    saveLegAlertPending()
  }
  if (!move.moved) return true // its status was someone else's: kept (moveOrderStatus said which)
  log(`  Order ${id8}... is cancelled on the chain (the executor's cancelledOrders says so): the row is now cancelled (${FAILURE_REASON.CANCELLED}) and is not tried again`)
  return true
}

/**
 * Rows locked (`executing`) for more than LOCK_TIMEOUT_MS go back to `active`.
 * [goal 150b R3.6 / A114] Never throws: a network error or a refused write is a read error of the cycle (it returns
 * false), not the end of the cycle; the rows are released by a later cycle.
 * [goal 150b R3.5] Nothing is unlocked before the boot reconcile has read the rows the previous process left
 * `executing` (it returns true without a write), and the rows it still holds are left out, as the reconcile list's.
 * @returns {Promise<boolean>} false when the write failed
 */
/**
 * [goal 158 details B.3 to B.8] The basket step of one cycle (basket-wiring.js). `rows`: this cycle's read, active and
 * executing rows (an executing row may have a transaction in flight: B.4). Never throws: an unexpected error is a
 * basket read error of this cycle, with nothing picked.
 */
async function runBasketStep(publicClient, rows, { pricing = true } = {}) {
  try {
    return await basketStep.run({
      nowMs: Date.now(),
      executingIds: rows.filter((o) => o.status === "executing").map((o) => o.id),
      reconcileIds: scanState.reconcile.ids(),
      bootHeldIds: scanState.boot.heldIds(),
      batchIds: [],
      canDecide: Boolean(V3_CONTRACT_ADDRESS),
      // [goal 158b §4] off the list: the baskets are read and their legs held, none is decided (chain_not_listed)
      chainListed: BASKET_CHAIN_LISTED,
      // [goal 158b §5] `pricing: false` (the no-active-orders path): no price is ever asked, so nothing can be decided
      // (a decision needs its prices first) and the step makes no RPC call.
      priceResolverFor: pricing
        ? (tokens) => createBasketPriceResolver({ chainId: CHAIN_ID, publicClient, v3Address: V3_CONTRACT_ADDRESS, ethUsdFeed: ETH_USD_FEED, tokens })
        : () => refuseBasketPrice,
    })
  } catch (err) {
    // [goal 158c §3, audit A118b] An error out of the basket step (none of its own paths answered it) is a failed basket
    // read: counted for the clock rule (basket_capable false after 5 minutes of them) and for the alert, as any failed
    // read (round 2 logged it and counted nothing). The log keeps to its kind, the error's name: never its message.
    const kind = errorName(err)
    log(`  baskets: the basket step failed (${kind}) -- nothing picked this cycle; counted as a failed basket read`)
    return basketStep.thrown({ nowMs: Date.now(), why: `the basket step threw ${kind}` })
  }
}

/**
 * [goal 158c §1, audit A118b R2-1] A basket read at least every BASKET_READ_EVERY_MS on a chain with no active order. The
 * probe ticks are POLL_INTERVAL_MS apart start to start and the read comes after the tick's own two requests, so the read
 * a minute after the last one can measure 59.9 s: it is due from half a probe interval before, which makes it every
 * second probe tick (once a minute), never every one.
 */
const BASKET_READ_DUE_MS = BASKET_READ_EVERY_MS - POLL_INTERVAL_MS / 2

/**
 * [goal 158c §1, audit A118b R2-1] The idle probe tick's basket work (main()'s runTick). `stillIdle` (the probe found no
 * active order): the one cheap basket read when it is due (basket-wiring.js read: the baskets of this chain, or the
 * tables' probe while they are `unknown` or `drift`; no journal, no leg row, no price, no decision) and its alert. Then,
 * on every probe tick as since 158b §3, the capability's refresh, which writes `true` only on the evidence of a recent
 * good read. Nothing with the tables missing. Never throws.
 */
async function basketProbeTick(stillIdle) {
  try {
    if (stillIdle && basketTables.active() && basketStep.readDue(Date.now(), BASKET_READ_DUE_MS)) {
      const got = await basketStep.read({ nowMs: Date.now() })
      await basketAlerts(got.events, null)
    }
  } catch (err) {
    // basketStep.read never throws; kept so an idle tick can never end on the basket work. The kind only (the error's
    // name), never its message (redact.test.mjs source guard).
    const kind = errorName(err)
    log(`  baskets: the idle basket read failed (${kind})`)
  }
  basketCapability.update() // [goal 158c §2] never awaited
}

/** [goal 158b §5] The price resolver of the no-active-orders path: it refuses, without any call. */
async function refuseBasketPrice() {
  throw new Error("no basket price is asked while the chain has no active order")
}

/**
 * [goal 158 details B.1] The scan's input of this cycle: `orders` without the legs (basket-legs.js), except this cycle's
 * picks and the legs past their expiry. A leg that is not a pick leaves the ready list: never asked, never ready, never
 * struck, never counted. `allRows`: every row read (executing ones too), so a locked leg leaves the ready list as well.
 */
function keepLegsOutOfScan(orders, allRows, present) {
  basketLegs.prune(present)
  const answer = basketCycle
  const { rows, legIds, held } = scanInput(orders, answer, basketLegs, Math.floor(Date.now() / 1000))
  // [goal 158b §2] `held`: the rows kept out of the scan as legs this cycle (the line's `held=`, /health's `held`)
  if (answer.stats) answer.stats.held = held
  // [goal 158 details D.3] A leg is never announced as a DCA position: its basket is, once (basketAlerts).
  for (const id of legIds) seenDcaOrderIds.add(id)
  for (const row of allRows) {
    if (scanState.ready.has(row.id) && !answer.picks.has(row.id) && basketLegs.isLeg(row, answer.legHashes)) scanState.ready.remove(row.id)
  }
  return rows
}

/**
 * [goal 158 details B.2] The second check, at the execution path's entry, before the lock (basket-legs.js legRefusal),
 * with the basket clock read again. null: the row goes on (not a leg, or a pick of this cycle that may run now). Else
 * the reason it is skipped, logged here. Never throws: a check that fails is a refusal.
 */
async function basketRefusal(dbOrder) {
  let reason
  try {
    const ask = { answer: basketCycle, index: basketLegs, tables: basketTables }
    reason = legRefusal(dbOrder, { ...ask, nowSec: basketClock() })
    // The path's rows were read once, before its loop; another keeper process may have run this very pick since. A
    // pick's row is read again just before the lock: its executed count must still be the pick's. An ordinary row is
    // never a pick, so it costs nothing.
    if (reason === null && basketCycle !== null && basketCycle.picks.has(dbOrder.id)) {
      // [goal 184 C4] the pick's basket is read again with its row: a basket cancelled (or otherwise no longer active)
      // after the cycle's decision sends nothing. The decision journal stays as it was.
      const [again, basket] = await Promise.all([readPickRowAgain(dbOrder.id), readPickBasketAgain(basketCycle.picks.get(dbOrder.id).basketId)])
      reason = again.row === null ? again.reason : legRefusal(again.row, { ...ask, nowSec: basketClock() })
      if (reason === null && basket.status !== "active") reason = basket.reason
    }
  } catch {
    reason = "the check failed"
  }
  if (reason !== null) log(`  Order ${String(dbOrder.id).slice(0, 8)}... Split DCA leg NOT run: ${reason}`)
  return reason
}

/**
 * [goal 184 C4] A pick's basket, read again just before its leg's lock: { status } when it is active, else
 * { status, reason } (another status, or a failed read: status null). Never throws.
 */
async function readPickBasketAgain(basketId) {
  let status
  try {
    status = await basketDb.readBasketStatus(basketId)
  } catch (err) {
    const kind = errorName(err)
    return { status: null, reason: `its basket cannot be read again (${kind}): the pick is not sent` }
  }
  if (status === "active") return { status }
  return { status, reason: `its basket is ${/^[a-z_]{1,24}$/.test(status) ? status : "no longer active"} since the decision: the pick is not sent` }
}

/** [goal 158 details B.2] One active row of this chain, whole, by id: { row } or { row: null, reason }. Never throws. */
async function readPickRowAgain(id) {
  let res
  try {
    res = await supabaseFetch(`orders?id=eq.${id}&status=eq.active&chain_id=eq.${CHAIN_ID}&select=*`, { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })
  } catch (err) {
    const name = err instanceof Error ? err.name : "unknown"
    return { row: null, reason: `the row cannot be read again (${name})` }
  }
  if (!res.ok) return { row: null, reason: `the row cannot be read again (HTTP ${res.status})` }
  let rows
  try {
    rows = await jsonOf(res)
  } catch {
    rows = null
  }
  if (!Array.isArray(rows)) return { row: null, reason: "the row cannot be read again (the answer is not a list)" }
  const row = rows.find((r) => r && r.id === id)
  return row ? { row } : { row: null, reason: "the row is no longer active (another process holds it, or it has finished)" }
}

/**
 * [goal 158 details C.3] Ask once, at boot, whether the basket tables are there (one row of each). Missing: the one
 * line, and nothing else of the basket code runs. Then D.1: what this keeper publishes as basket_capable. Never throws.
 */
async function bootBaskets() {
  // [goal 158b §2] the probe reads the SAME column lists as the cycle's reads (basket-db.js BASKET_COLUMNS, JOURNAL_COLUMNS)
  basketTables.boot(await basketDb.probe())
  await basketCapability.boot(await basketConditions())
}

/**
 * [goal 158 details D.1] The keeper's own conditions for basket_capable on this chain: a V3 executor is configured and
 * the coordinator's self-check passed (basket-selfcheck.js: a fixture basket decided in memory). [goal 158b §3] Given
 * to basket-capability.js, which adds the tables' state and the failed reads, and writes (with the stamp) at boot and
 * after. Not asked while the tables are missing (nothing is ever written then). Never throws.
 * @returns {Promise<string[]>} the unmet conditions ([] = all met)
 */
async function basketConditions() {
  if (basketTables.state === "missing" || basketTables.state === "off") return []
  const why = []
  if (BASKET_CHAINS.problem) log(`  baskets: WARNING ${BASKET_CHAINS.problem}`)
  if (!BASKET_CHAIN_LISTED) why.push(`chain ${CHAIN_ID} is not in BASKET_CHAINS (${BASKET_CHAINS.chains.join(",")})`)
  if (!V3_CONTRACT_ADDRESS) why.push("no V3 executor is configured")
  const check = await basketSelfCheck({ chainId: CHAIN_ID })
  if (!check.ok) why.push(`the coordinator's self-check failed: ${check.reason}`)
  return why
}

/**
 * [goal 158 details D.3] The basket step's events, as alerts:
 *   new-basket               ONE Telegram alert per new basket (its legs are never announced one by one)
 *   basket-blocked           a basket blocked for 3 ticks in a row (the ops cooldown applies)
 *   basket-leg-without-pick  a leg executed with no stored pick (never held back: alert.js OPS_ALERT_NEVER_SUPPRESSED)
 *   basket-leg-stopped       [goal 162 C] a basket's first stopped leg (cancelled, expired or failed with chunks left): once
 *                            per basket and process (never held back: one held back would be lost)
 *   basket-read-failing      [goal 158b §2] the basket read failed in 10 cycles in a row, or a column is gone (drift),
 *                            [goal 158c §1] or no basket read has answered for 5 minutes (the clock): once per run of
 *                            failures, whichever comes first (the ops cooldown applies)
 *   basket-step-slow         [goal 162 D] the basket step has hit its deadline for 5 minutes, by the clock, with no due
 *                            basket decided: once per run, until a due basket is decided or none is due (the ops
 *                            cooldown applies)
 * Counts, ids and reason codes only. Never throws.
 */
async function basketAlerts(events, obsCtx) {
  const runbook = "Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11."
  for (const e of events) {
    try {
      const basket = `${String(e.basketId ?? e.basket?.id).slice(0, 8)}...`
      if (e.kind === "new-basket") await announceBasket(e, obsCtx)
      else if (e.kind === "basket-blocked") {
        await alertOps({ kind: "basket-blocked", id: e.basketId ?? e.basket?.id ?? null, detail: `Split DCA basket ${basket} on chain ${CHAIN_ID} has been blocked in ${e.ticks} ticks in a row (last reason: ${e.reason}); none of its legs executes while it is. ${runbook}` }, TIER_WARN_THRESHOLD)
      } else if (e.kind === "basket-read-failing") {
        // [goal 158b §2, A118 S-1 / S-3] once per run of failed reads (10 cycles in a row, or column drift at once)
        // [goal 158c §1] or 5 minutes of failed reads by the clock: the run's length is said when that is what raised it
        const since = basketStep.failingSince
        const forMs = since === null ? 0 : Date.now() - since
        const long = forMs >= BASKET_READ_FAILING_MS ? `; no basket read has answered for ${Math.floor(forMs / 60_000)} minute(s)` : ""
        await alertOps({ kind: "basket-read-failing", detail: `The Split DCA basket read on chain ${CHAIN_ID} has failed in ${e.cycles} cycle(s) in a row (last: ${e.reason})${long}${e.drift ? "; a column the keeper reads is not there (column drift)" : ""}. No basket is decided and no leg runs until it answers; ordinary orders go on. ${runbook}` }, TIER_WARN_THRESHOLD)
      } else if (e.kind === "basket-step-slow") {
        await alertOps({ kind: "basket-step-slow", detail: `The Split DCA basket step on chain ${CHAIN_ID} has hit its ${BASKET_STEP_DEADLINE_MS / 1000} s deadline for ${Math.floor(e.forMs / 60_000)} minute(s) with no due basket decided. basket_capable is not refreshed until a due basket is decided (or none is due): it expires by itself. ${runbook}` }, TIER_WARN_THRESHOLD)
      } else if (e.kind === "basket-leg-stopped") {
        // the basket, the leg and its order's status (the coordinator's three words): nothing else of the order
        const which = e.legs.map((l) => `leg ${l.leg} (${l.status})`).join(", ")
        // [goal 168 S-5, 168b S-2] once per basket across restarts too (the wiring's set says once per process); its mark
        // only once Telegram took it
        await sendLegAlert("basket-leg-stopped", e.basketId, `Split DCA basket ${basket} on chain ${CHAIN_ID} has ${e.legs.length === 1 ? "a stopped leg" : `${e.legs.length} stopped legs`}: ${which}. A stopped leg is not bought; the other legs go on. ${runbook}`)
      } else if (e.kind === "basket-leg-without-pick") {
        await alertOps({ kind: "basket-leg-without-pick", id: e.basketId ?? e.basket?.id ?? null, detail: `Split DCA basket ${basket} on chain ${CHAIN_ID}: leg ${e.leg} has ${e.fills} fill(s) and ${e.picks} stored pick(s) -- a leg executed with no stored pick. ${runbook}` }, TIER_WARN_THRESHOLD)
      }
    } catch { /* alerts are best-effort */ }
  }
}

/** [goal 158 details D.3] One alert for a new basket, from its three leg rows. Never throws. */
async function announceBasket({ basket, legs }, obsCtx) {
  try {
    const byHash = new Map(legs.map((r) => [String(r.order_hash).toLowerCase(), r]))
    const ordered = [0, 1, 2].map((i) => byHash.get(String(basket[`leg${i}_order_hash`]).toLowerCase())).filter(Boolean)
    if (ordered.length !== 3) return
    let capitalHuman = "?"
    try {
      capitalHuman = formatUnits(ordered.reduce((sum, r) => sum + BigInt(r.amount_in), 0n), Number(ordered[0].token_in_decimals ?? 18))
    } catch { /* the raw amounts are not readable: "?" */ }
    await alertNewSplitDcaBasket(
      {
        tokenInSymbol: ordered[0].token_in_symbol || "?",
        capitalHuman,
        legs: ordered.map((r) => ({ symbol: r.token_out_symbol || "?", parts: Number(r.dca_total) })),
        cadence: basket.cadence_s,
        cycles: basket.cycles,
        basketId: basket.id, // [ADR-028 / goal 168b S-2] named in a failed send's line (not in the alert's text)
      },
      scoreFromContext(obsCtx),
    )
  } catch { /* never throw */ }
}

async function unlockStaleOrders() {
  const bootHeld = scanState.boot.heldIds()
  if (bootHeld === null) return true
  const cutoff = new Date(Date.now() - LOCK_TIMEOUT_MS).toISOString()
  // [ADR-028 §4.7] An order whose fill is still to be reconciled is left as it is until the chain was read.
  const held = [...new Set([...scanState.reconcile.ids(), ...bootHeld, ...legBootSearches.keys()])] // [goal 168b S-1] and the leg boot searches
  try {
    const res = await supabaseFetch(
      // [CHORE-ORDER-API-CHAIN-AWARE] Chain-scope the stale-unlock so a per-chain keeper only releases
      // its OWN in-flight rows, never another chain's keeper's locked rows.
      `orders?status=eq.executing&chain_id=eq.${CHAIN_ID}&updated_at=lt.${cutoff}${held.length > 0 ? `&id=not.in.(${held.join(",")})` : ""}`,
      {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          status: "active",
          updated_at: new Date().toISOString(),
        }),
      }
    )
    if (!res.ok) {
      log(`  WARNING: stale locks NOT released (HTTP ${res.status}) -- tried again next cycle`)
      return false
    }
    return true
  } catch (err) {
    // [goal 187 §5] a write that timed out may have landed: its outcome is unknown, never "not released"
    if (outcomeUnknown(err)) log(`  WARNING: stale locks: the write releasing them timed out, its outcome unknown (${redactError(err, { max: 80 })}) -- read again next cycle`)
    else log(`  WARNING: stale locks NOT released (${redactError(err, { max: 80 })}) -- tried again next cycle`)
    return false
  }
}

/** [goal 150b R3.5] The order a row signs, as the executor hashes it (getOrderHash = EIP-712 hashStruct), and its executor. */
function orderTargetOf(row) {
  const od = row.order_data
  if (!od || typeof od !== "object") return null
  const route = resolveExecutorRouting({
    orderData: od,
    v2Address: CONTRACT_ADDRESS,
    v2Abi: ORDER_EXECUTOR_ABI,
    v3Address: V3_CONTRACT_ADDRESS,
    v3Abi: ORDER_EXECUTOR_V3_ABI,
  })
  if (!route.ok || (!route.isV3 && !CONTRACT_ADDRESS)) return null
  const fields = route.execAbi.find((f) => f.name === "canExecute").inputs[0].components.map(({ name, type }) => ({ name, type }))
  return {
    orderHash: hashStruct({ data: buildOrderStruct(od, route.isV3), primaryType: "Order", types: { Order: fields } }),
    address: route.execAddress,
  }
}

const bootLegRows = new Map() // [goal 168 S-2] the Split DCA legs among the rows the boot reconcile read `executing`

/**
 * [goal 168 S-2] A Split DCA leg the previous process left `executing`, whose fill the boot reconcile found (the LATEST
 * fill of the order since shortly before its lock). The reconcile records that fill as the executor's count, which is
 * right when the row misses one fill only; when the chain counts more than one fill beyond the row, the fills between
 * would never be recorded (the row would then equal the chain's count). So then the leg's own search (recordChainAhead:
 * from the block of the row's last recorded fill) records every missing fill, in chain order. True when it took the
 * fill: [goal 168b S-1] the search is registered (legBootSearches) and goes on every cycle until it records every fill
 * or gives up, the row held meanwhile; false: the plain reconcile records it, as before (one fill behind, or the count
 * not read). Never throws.
 * [goal 168c R2-1] One fill behind: a number, the found fill's own (the executor's count read now: it is the latest
 * fill), for the plain reconcile's entry. The reconcile numbers a fill without one by the count it reads when the write
 * lands; a leg's row is now `executing` at a restart also while a found fill is held (recordFoundFills, the not-ready
 * lock), and a fill made elsewhere before that write landed made the held fill the later one's number (the property's
 * seed 211: fill #1 recorded as #2, #2 never). The same number as before whenever nothing moved meanwhile.
 * [goal 168d R3-1, A123c] No number from here: the count read now is read AFTER the boot window, and a fill made by
 * another executor meanwhile is in it (the window's fill A took B's number; a later boot's B then had the same number and
 * A was dropped). Every boot-found fill of a leg (the plain reconcile's, the boot search's) is identified by its
 * transaction, placed by its block and log index, and numbered by the reconcile from the chain at its own block
 * (reconcile.js numberAtBlock). The count read here only DECIDES: two or more behind, the boot search; else (one
 * behind, equal, behind, not read) the plain reconcile.
 */
async function legBootFill(publicClient, row, f) {
  let target = null
  let chainCount = null
  try {
    target = orderTargetOf(row)
    if (!target) return false
    const raw = await withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS, () =>
      publicClient.readContract({ address: target.address, abi: DCA_EXECUTIONS_ABI, functionName: "dcaExecutions", args: [target.orderHash] }),
    )
    chainCount = typeof raw === "bigint" && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : null
  } catch {
    scanState.now.readErrors++
    return false
  }
  const rowCount = Number(row.dca_executed)
  if (legChainVerdict({ chainCount, pickCount: rowCount }) !== "ahead") return false
  if (chainCount <= rowCount + 1) return false // [goal 168d R3-1] the plain reconcile, its number from the chain at its block
  stats.bootReconciled++
  log(`  Boot reconcile: order ${String(row.id).slice(0, 8)}... was left executing and the chain counts ${chainCount} fill(s), the database ${rowCount} -- every missing fill is recorded from the chain (tx ${String(f.txHash).slice(0, 10)}... is the latest)`)
  // [goal 168b S-1] its first step runs this cycle, right after the reconcile list (continueLegBootSearches), then every cycle
  // [goal 168d R3-1] the window's fill by its transaction and place, never by the count read now
  // [goal 168e R4-4] `count`: this boot's count, the fill's number only when the node cannot serve its block (the give-up)
  legBootSearches.set(row.id, { row, target, execAddress: f.execAddress, chainCount, fill: { txHash: f.txHash, execAddress: f.execAddress, blockNumber: f.blockNumber, logIndex: f.logIndex, count: chainCount }, startedAt: Date.now() })
  return true
}

/**
 * [goal 168c R2-1, A123b] A Split DCA leg the previous process left `executing` that the boot reconcile RELEASES (its
 * window, from shortly before the row's last update, holds no fill of it). A found fill held for a failed write is older
 * than that update (the row stays `executing` until the last found fill is recorded: recordFoundFills), so it is not in
 * the window: its count is read (continueLegBootSearches, this cycle, before the stale-lock release) and, ahead, every
 * missing fill is searched for from the row's last recorded fill; equal or behind, the row is released as before. Held
 * meanwhile. Never throws.
 */
function legBootCount(row) {
  let target = null
  try {
    target = orderTargetOf(row)
  } catch {
    target = null
  }
  if (!target || legBootSearches.has(row.id)) return
  legBootSearches.set(row.id, { row, target, execAddress: target.address, chainCount: null, fill: null, startedAt: Date.now() })
}

/**
 * [goal 150b R3.5 / A114 S-1] The first cycles of a process: the rows the previous process left `executing` are looked
 * up on the chain (boot-reconcile.js). A fill found goes to the reconcile list and is recorded this same cycle, exactly
 * once; a row with no fill (and no transaction of ours still pending) is released to the normal flow. Until then those
 * rows are held: no unlock touches them. Never throws.
 */
/**
 * [goal 184b §2, audit A127 S-2] A row whose status is someone else's and whose last transaction's receipt could not be read
 * AFTER its last recorded fill: the keeper kept that status (moveOrderStatus) and wrote only its miss
 * (`last_infra_miss_reason` receipt-unavailable, `last_infra_miss_at`), and the fill lived only in that process's reconcile
 * list. A DCA row: the miss is later than `dca_last_exec` (catchUpLegFills' rule); any other row: no `tx_hash` yet (its one
 * fill would have written it). Existing fields only: no migration.
 */
function fillLostToReceipt(row) {
  if (row?.last_infra_miss_reason !== "receipt-unavailable") return false
  const missMs = Date.parse(row.last_infra_miss_at ?? "")
  if (!Number.isFinite(missMs)) return false
  if (row.order_type === "dca") {
    const lastMs = Date.parse(row.dca_last_exec ?? "")
    return !(Number.isFinite(lastMs) && missMs <= lastMs)
  }
  return !(typeof row.tx_hash === "string" && row.tx_hash.length > 0)
}
/**
 * [goal 184b §2] The bound of that read: ONE request, the rows marked in the last BOOT_MARKED_WINDOW_MS, newest first, at most
 * BOOT_MARKED_LIMIT. 48 hours: a keeper down for two days still finds them; in the S-2 seeds the new process boots 1 hour
 * (an ordinary order) or 24 hours (a Split DCA leg, at its basket's next daily tick) after the miss, half the window at most.
 * The logs are read back as far as the oldest one, as for an executing row (boot-reconcile.js). 100 rows: such a row needs a
 * lost receipt AND another party's write in the same seconds; a full answer is said in one line.
 */
const BOOT_MARKED_WINDOW_MS = 48 * 60 * 60_000
const BOOT_MARKED_LIMIT = 100
const bootMarkedRows = new Map() // [goal 184b §2] id -> the rows the boot reconcile read for a fill lost under another party's status

async function runBootReconcile(publicClient, walletAddress) {
  // [goal 184b §2] what both lookups read the chain with (origin/main's)
  const chain = {
    target: (row) => orderTargetOf(row),
    getBlockNumber: () => publicClient.getBlockNumber(),
    getLogs: ({ address, orderHashes, fromBlock, toBlock }) =>
      publicClient.getLogs({ address, event: ORDER_EXECUTED_EVENT, args: { orderHash: orderHashes }, fromBlock, toBlock }),
    pendingTransactions: async () => {
      if (!walletAddress) throw new Error("no keeper wallet")
      const [pending, latest] = await Promise.all([
        publicClient.getTransactionCount({ address: walletAddress, blockTag: "pending" }),
        publicClient.getTransactionCount({ address: walletAddress, blockTag: "latest" }),
      ])
      return Number(pending) - Number(latest)
    },
    nowSec: () => Math.floor(Date.now() / 1000),
  }
  let r = { fills: [], released: [], readErrors: 0, outcome: "done" }
  if (!scanState.boot.done()) {
    try {
      r = await scanState.boot.step({
        readExecuting: async () => {
          const res = await supabaseFetch(`orders?status=eq.executing&chain_id=eq.${CHAIN_ID}&select=*`, { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const rows = await jsonOf(res)
          if (Array.isArray(rows)) for (const row of rows) if (row && typeof row.id === "string" && basketLegs.isLeg(row, null)) bootLegRows.set(row.id, row) // [goal 168 S-2]
          return rows
        },
        ...chain,
      })
    } catch {
      r = { fills: [], released: [], readErrors: 1, outcome: "error" }
    }
  }
  // [goal 184b §2, audit A127 S-2] Then the rows with another party's status whose fill a lost receipt left unrecorded, in
  // their own lookup: read once the executing rows' read has answered (right after it), and looked up exactly as those are.
  // A read of theirs that fails holds nothing and delays nothing (the executing rows, the unlocks and the baskets go on); it
  // is made again next cycle, and given up after RECONCILE_MAX_CYCLES as the executing rows' is (the same alert).
  let m = { fills: [], released: [], readErrors: 0, outcome: "done" }
  if (!scanState.bootMarked.done() && scanState.boot.heldIds() !== null) {
    try {
      m = await scanState.bootMarked.step({ readExecuting: async () => [], readMarked: readBootMarked, ...chain })
    } catch {
      m = { fills: [], released: [], readErrors: 1, outcome: "error" }
    }
  }
  scanState.now.readErrors += r.readErrors + m.readErrors
  const atIso = new Date().toISOString()
  for (const f of r.fills) {
    if (settledFromHeldFile(f)) continue // [goal 187 §1]
    // [goal 168 S-2] a Split DCA leg more than one fill behind the chain: every missing fill through the leg's search
    const leg = bootLegRows.has(f.orderId) ? await legBootFill(publicClient, bootLegRows.get(f.orderId), f) : false
    if (leg === true) {
      // [goal 187 §1] the search records every missing fill of the leg from the logs: a hold of the order loaded from the
      // file is its to record (its state is stored, goal 168c), never this entry's too
      const h = storedHolds.get(f.orderId)
      if (h && scanState.reconcile.entries().some((e) => e.orderId === f.orderId && e.loaded === true)) {
        scanState.reconcile.remove(f.orderId)
        releaseStoredHold(f.orderId, h.txHash)
      }
      continue
    }
    // [goal 168d R3-1] a leg's fill (one behind, or its count not ahead or not read): numbered from the chain at its own block
    scanState.reconcile.add({ orderId: f.orderId, txHash: f.txHash, kind: RECONCILE_FILL, execAddress: f.execAddress, atIso, nextBestOut: null, nextBestSource: null, ...(bootLegRows.has(f.orderId) ? { numberAtBlock: true, recount: true } : {}) })
    stats.bootReconciled++
    log(`  Boot reconcile: order ${f.orderId.slice(0, 8)}... was left executing and the chain holds its fill (tx ${String(f.txHash).slice(0, 10)}...): it is recorded now`)
  }
  // [goal 168c R2-1] a Split DCA leg released with no fill in the window: its count is read before it is released
  for (const id of r.released) if (bootLegRows.has(id)) legBootCount(bootLegRows.get(id))
  // [goal 168c R2-2] rows handed out: each boot search takes its stored start before its first step
  if (r.fills.length > 0 || r.released.length > 0 || scanState.boot.done()) syncLegBootSearchStored(Date.now())
  const told = []
  if (r.outcome === "unresolved") {
    log(`  Boot reconcile: ${r.released.length} order(s) left executing could not be checked on the chain in ${RECONCILE_MAX_CYCLES} cycles -- released to the normal flow`)
    told[told.length] = `${r.released.length} order(s) the previous keeper process left executing (${r.released.map((id) => id.slice(0, 8)).join(", ")}) could not be checked for a fill on the chain in ${RECONCILE_MAX_CYCLES} cycles. They are released to the normal flow.`
  } else if (r.released.length > 0) {
    log(`  Boot reconcile: ${r.released.length} order(s) left executing have no fill on the chain -- released to the normal flow`)
  } else if (r.outcome === "error" || r.outcome === "pending" || r.outcome === "waiting") {
    log(`  Boot reconcile: ${r.outcome} -- the orders left executing stay held (tried again next cycle)`)
  }
  // [goal 184b §2] the marked rows' fills: recorded by the reconcile, which keeps the row's status (patchFillRow); a Split DCA
  // leg's numbered from the chain at its own block. Nothing of theirs is released (their status was never the keeper's).
  for (const f of m.fills) {
    const row = bootMarkedRows.get(f.orderId)
    if (!row) continue
    if (settledFromHeldFile(f)) continue // [goal 187 §1]
    scanState.reconcile.add({ orderId: f.orderId, txHash: f.txHash, kind: RECONCILE_FILL, execAddress: f.execAddress, atIso, nextBestOut: null, nextBestSource: null, ...(basketLegs.isLeg(row, null) ? { numberAtBlock: true } : {}) })
    stats.bootReconciled++
    log(`  Boot reconcile: order ${f.orderId.slice(0, 8)}... is ${shownStatus(row.status)} (not the keeper's status) and the chain holds the fill its lost receipt left unrecorded (tx ${String(f.txHash).slice(0, 10)}...): it is recorded now, the status kept`)
  }
  if (m.released.length > 0) {
    log(`  Boot reconcile: ${m.released.length} order(s) with another party's status after a lost receipt (${m.released.map((id) => id.slice(0, 8)).join(", ")}) ${m.outcome === "unresolved" ? `could not be checked on the chain in ${RECONCILE_MAX_CYCLES} cycles -- if one was filled, its record is missing: backfill-execution.mjs` : "have no fill on the chain in their window -- nothing to record"}`)
  }
  if (m.outcome === "unresolved") {
    told[told.length] =
      m.released.length > 0
        ? `${m.released.length} order(s) with another party's status after a lost receipt (${m.released.map((id) => id.slice(0, 8)).join(", ")}) could not be checked for a fill on the chain in ${RECONCILE_MAX_CYCLES} cycles; their status is kept.`
        : `The orders with another party's status after a lost receipt could not be read in ${RECONCILE_MAX_CYCLES} cycles; a fill of theirs may be unrecorded.`
    if (m.released.length === 0) log(`  Boot reconcile: the orders with another party's status after a lost receipt could not be read in ${RECONCILE_MAX_CYCLES} cycles -- not looked up; backfill-execution.mjs records a fill by its transaction`)
  } else if (m.outcome === "error" || m.outcome === "pending" || m.outcome === "waiting") {
    log(`  Boot reconcile: ${m.outcome} for the orders with another party's status after a lost receipt -- nothing is held for them (tried again next cycle)`)
  }
  if (told.length > 0) {
    try {
      await alertOps(
        {
          kind: "boot-reconcile-unresolved",
          detail: `On chain ${CHAIN_ID}, ${told.join(" ")} If one of them was filled, its record is missing: run list-missing-fills.mjs / backfill-execution.mjs. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
        },
        TIER_WARN_THRESHOLD,
      )
    } catch { /* alert is best-effort */ }
  }
}

/**
 * [goal 187 §1] A fill a boot lookup found that this process recorded already from the held-fills file (a hold loaded at
 * boot, settled before the lookup reached it): not handed to the reconcile again, so it is never recorded twice and its
 * row's dca_last_exec is never written again. One line.
 */
function settledFromHeldFile(f) {
  if (!settledFromFile.has(settledKey(f.orderId, f.txHash))) return false
  log(`  Boot reconcile: order ${f.orderId.slice(0, 8)}...'s fill (tx ${String(f.txHash).slice(0, 10)}...) was recorded already from the held fills an earlier keeper process left -- not again`)
  return true
}

/** [goal 184b §2, audit A127 S-2] The rows with another party's status whose fill a lost receipt left unrecorded (the bound above). */
async function readBootMarked() {
  const since = new Date(Date.now() - BOOT_MARKED_WINDOW_MS).toISOString()
  const res = await supabaseFetch(
    `orders?chain_id=eq.${CHAIN_ID}&status=not.in.(active,executing)&last_infra_miss_reason=eq.receipt-unavailable&last_infra_miss_at=gte.${since}&select=*&order=last_infra_miss_at.desc&limit=${BOOT_MARKED_LIMIT}`,
    { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) },
  )
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const rows = await jsonOf(res)
  if (!Array.isArray(rows)) throw new Error("the answer is not a list")
  if (rows.length >= BOOT_MARKED_LIMIT) log(`  Boot reconcile: ${rows.length} rows (the most read) carry another party's status after a lost receipt in the last ${BOOT_MARKED_WINDOW_MS / 3_600_000} h -- older ones are not looked up; backfill-execution.mjs records a fill by its transaction`)
  const lost = rows.filter((row) => row && typeof row.id === "string" && fillLostToReceipt(row))
  for (const row of lost) bootMarkedRows.set(row.id, row)
  return lost
}

// [CHORE-KEEPER-RECORD-EXECUTIONS] The per-fill order_executions write now lives in
// record-execution.js (recordExecutionRow): idempotent (keyed by tx_hash), schema-valid
// (writes execution_number + fee_amount, drops the phantom executed_at column), and it
// CHECKS res.ok instead of swallowing failures. See the confirmed-success block below.

// [DCA-OBS] Keeper-side freeze read. Reads the SAME circuit_breaker table the
// admin route + create-order API use (single fixed row id='dca').
// [ADR-028 §4.7 / details B.7, owner 2026-11-18] FAILS CLOSED (freeze-read.js): any error, a timeout, a
// missing row or a malformed value means FROZEN for this cycle. It used to read "not frozen" in every one of
// those cases, so a freeze the keeper could not see did not hold. Frozen DCA orders are delayed, never
// lost; non-DCA orders are not affected by the flag, readable or not. Never throws.
async function readFreezeFlag() {
  const flag = await readDcaFreeze({ supabaseFetch })
  if (flag.unreadable) log(`  WARNING: freeze read failed (${flag.why}) -- treating DCA as FROZEN this cycle`)
  return flag
}

// [FIX-KEEPER-ETH-USD-FEED-CHAINAWARE] Warn ONCE per process when this keeper's chain has no
// known ETH/USD aggregator — the condition is static for the run, and readEthUsd is called every
// cycle plus once per ETH leg, so repeating it would drown the log it needs to stand out in.
let ethUsdFeedMissingWarned = false

// [DCA-OBS] Read ETH/USD from the Chainlink aggregator (8 decimals). Returns a
// Number USD price, or null if the feed read fails (non-fatal; low-gas signal is
// simply skipped that cycle). Never throws.
// [FIX-KEEPER-ETH-USD-FEED-CHAINAWARE] A null feed (unknown chain, ETH_USD_FEED unset) returns
// null WITHOUT a read — fail-closed: the low-gas signal skips that cycle.
// [ADR-024] The DCA floor no longer calls this: the ETH leg's Chainlink quote comes from
// price-sources.js (V3 registry, else the SAME resolved ETH_USD_FEED handed to the quote context,
// else the chain mirror), alongside DefiLlama + CoinGecko, and the quorum decides.
async function readEthUsd(publicClient) {
  if (!ETH_USD_FEED) {
    if (!ethUsdFeedMissingWarned) {
      ethUsdFeedMissingWarned = true
      log(`  WARNING: no ETH/USD Chainlink read possible -- ${ETH_USD_FEED_RESOLUTION.reason}`)
    }
    return null
  }
  try {
    const [, answer] = await publicClient.readContract({
      address: getAddress(ETH_USD_FEED),
      abi: PRICE_FEED_ABI,
      functionName: "latestRoundData",
    })
    const usd = Number(answer) / 1e8
    return Number.isFinite(usd) && usd > 0 ? usd : null
  } catch (err) {
    log(`  WARNING: ETH/USD feed read failed (${redactError(err, { max: 80 })}) -- skipping low-gas signal`)
    return null
  }
}

// ---- Swap route fetcher ------------------------------------------------

// [chore/dca-router-chainaware] A conditional order is EIP-712-signed with a
// specific order.router; executeOrder approves + calls THAT router with the
// keeper's calldata. So the keeper must build calldata for order.router — it
// requests the /api/swap source that targets it (sourceForRouter), NOT an
// unconstrained "best source" (which would hand e.g. Augustus calldata to the
// 1inch router → SwapFailed). `amount` here is the per-chunk NET amount (after
// the contract's 0.1% tokenIn fee — see computeNetChunkAmount at the call site).
async function fetchSwapRoute(tokenIn, tokenOut, amount, from, chainId, srcDecimals, dstDecimals, router) {
  // [ADR-026] Every "no route" return says WHY, as a classified miss ({ miss: { cause, reason } }):
  // our API unreachable / 5xx / 429 / a keeper config gap is `infra` (never counted against the
  // order); the API answering with no acceptable route for this pair is `order`.
  if (!API_URL) {
    log("  TERASWAP_API_URL not configured -- skipping swap route")
    return { miss: classifySwapApiMiss({ configMissing: true }) }
  }

  const source = sourceForRouter(router)
  if (!source) {
    console.error(`  Swap route: no /api/swap source maps to order.router ${router} -- skipping (would mis-route)`)
    return { miss: classifySwapApiMiss({ configMissing: true }) }
  }

  try {
    // chainId is a BODY field (per /api/swap + the frontend useSwap contract) so
    // Base chunks route on Base; omitted on mainnet (CHAIN_ID=1) → byte-identical.
    // Token decimals are required so non-18-dec outputs aren't 422'd by the guard.
    const res = await fetch(`${API_URL}/api/swap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildSwapRoutePayload({ source, tokenIn, tokenOut, amount, from, srcDecimals, dstDecimals, chainId }),
      ),
    })

    if (!res.ok) {
      // Log the response BODY, not just the status — the status alone hid the
      // INVALID_SOURCE / priceGuard cause (chore/keeper-swap-payload-fix).
      const body = await res.text().catch(() => "")
      console.error(`  Swap API error: ${res.status} ${body.slice(0, 300)} (source=${source})`)
      // [A73 S-1] The body's `code` (NO_ROUTE / unpriced_ack_required / PRICE_GUARD / ORACLE_UNAVAILABLE /
      // …) decides whose miss this is; the status is only the fallback for a body without one.
      let code = null
      try {
        const parsed = JSON.parse(body)
        code = parsed?.code
        if (typeof code !== "string") code = null
      } catch { /* not JSON (a platform page): status-only classification */ }
      return { miss: classifySwapApiMiss({ status: res.status, code }) }
    }

    const data = await res.json()
    if (!data.tx?.data) {
      console.error("  Swap route: missing tx data")
      return { miss: classifySwapApiMiss({ missingData: true }) }
    }

    // [chore/dca-router-chainaware] FUND-FLOW GUARD: the calldata MUST target the
    // signed order.router (the contract approves + calls exactly that router). If
    // /api/swap returned calldata for a different router, refuse — sending it
    // would approve order.router but the call target would differ → SwapFailed.
    const target = data.tx.to
    if (!target || !router || target.toLowerCase() !== router.toLowerCase()) {
      console.error(`  Swap route: tx.to ${target} != order.router ${router} (source=${source}) -- refusing to mis-route`)
      return { miss: classifySwapApiMiss({ misroute: true }) }
    }

    // [chore/dca-deviation-guard] Also surface the committed router's expected out
    // (data.toAmount) so the DCA quality gate can compare it against the best
    // cross-agg quote. Callers keep using swapData.data unchanged; toAmount is null
    // when the API omits it (⇒ the gate treats the reference as unavailable ⇒
    // fail-open ⇒ execute).
    return { data: data.tx.data, toAmount: data.toAmount ?? null }
  } catch (err) {
    console.error("  fetchSwapRoute error:", redactError(err))
    return { miss: classifySwapApiMiss({ networkError: true }) }
  }
}

// [chore/dca-deviation-guard] Best-of-N cross-aggregator REFERENCE quote for the
// DCA quality gate. Unlike fetchSwapRoute (which is CONSTRAINED to the signed
// order.router) this GETs the UNCONSTRAINED /api/quote meta-quote — the same
// best-of-N the instant swap uses — purely as a yardstick to measure how far the
// committed route has drifted. It NEVER changes which router the fill uses. Fully
// fail-open: any missing config / error / timeout / missing field ⇒ null ⇒ the
// gate executes (we never block a DCA on our own uncertainty). Never throws.
//
// [CHORE-DCA-AGGREGATION-VALUE] Also returns the RUNNER-UP (second-best source)
// from this SAME response — one HTTP call, one quote round, so the runner-up is
// guaranteed to be from the identical round as `bestOut` (never a second,
// possibly-stale fetch). `all` is sorted best-first (src/lib/api.ts's
// fetchMetaQuote), so the runner-up is simply `all[1]`. `nextBestOut`/
// `nextBestSource` are null (never fabricated) when fewer than 2 sources quoted
// this round or the field is malformed — purely additive telemetry for the
// settlement receipt, never a routing input; the deviation-guard's existing
// `bestOut` behavior is unchanged byte-for-byte.
async function fetchBestQuote(tokenIn, tokenOut, amount, chainId, srcDecimals, dstDecimals) {
  if (!API_URL) return { bestOut: null, nextBestOut: null, nextBestSource: null }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000) // 5s cap — never stall a poll cycle
  try {
    const path = buildQuotePath({ tokenIn, tokenOut, amount: String(amount), srcDecimals, dstDecimals, chainId })
    const res = await fetch(`${API_URL}${path}`, { signal: controller.signal })
    if (!res.ok) return { bestOut: null, nextBestOut: null, nextBestSource: null }
    const json = await res.json()
    const best = json?.best?.toAmount
    const runnerUp = Array.isArray(json?.all) ? json.all[1] : null
    const hasRunnerUp = runnerUp && runnerUp.toAmount != null && runnerUp.source
    return {
      bestOut: best != null ? String(best) : null,
      nextBestOut: hasRunnerUp ? String(runnerUp.toAmount) : null,
      nextBestSource: hasRunnerUp ? String(runnerUp.source) : null,
    }
  } catch {
    return { bestOut: null, nextBestOut: null, nextBestSource: null } // fail-open: timeout/network/parse error
  } finally {
    clearTimeout(timer)
  }
}

// [ADR-024 / feat/keeper-price-quorum] fetchReferencePriceUsd ("Chainlink first, else DefiLlama"
// with the P1A-M-01 transient/feedless split) is REPLACED by price-sources.js
// createCycleQuoteContext: every DCA leg now gets up to three independent, age-gated quotes
// (Chainlink via the V3 registry or the chain mirror, DefiLlama, CoinGecko) and order-floor.js
// resolveFloorPrice decides quorum / single / skip. The same DefiLlama endpoint and 5 s cap live
// on in price-sources.js, batched once per cycle.

// ---- Logging -----------------------------------------------------------

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19)
  console.log(`[${ts}] ${msg}`)
}

// ── Gas Strategy: urgency classification + tier resolution ──────────

/**
 * Classify order urgency for gas tier filtering.
 * @param {object} dbOrder - Order from Supabase
 * @param {object} orderStruct - Parsed on-chain order struct
 * @returns {"URGENT" | "ELEVATED" | "NORMAL"}
 */
function classifyOrderUrgency(dbOrder, orderStruct) {
  const nowSec = Math.floor(Date.now() / 1000)

  // Stop-losses are always urgent (capital protection)
  // orderType 1 = STOP_LOSS, condition 1 = BELOW (price dropping)
  if (Number(orderStruct.orderType) === 1 && Number(orderStruct.condition) === 1) {
    return "URGENT"
  }

  // Orders expiring within EXPIRY_URGENCY_SECONDS are urgent
  const expiryTs = Number(orderStruct.expiry)
  if (expiryTs > 0 && expiryTs - nowSec < EXPIRY_URGENCY_SECONDS) {
    return "URGENT"
  }

  // DCA orders that missed at least one full interval are elevated
  if (dbOrder.order_type === "dca" && dbOrder.dca_last_exec) {
    const lastExec = Math.floor(new Date(dbOrder.dca_last_exec).getTime() / 1000)
    const interval = Number(orderStruct.dcaInterval)
    if (interval > 0 && nowSec - lastExec > interval * 2) {
      return "ELEVATED"
    }
  }

  // Stop-Loss with ABOVE condition (functionally a take-profit) — opportunity, not emergency
  if (Number(orderStruct.orderType) === 1 && Number(orderStruct.condition) === 0) {
    return "ELEVATED"
  }

  return "NORMAL"
}

/**
 * Determine if an order should execute at the current gas price, and return EIP-1559 parameters
 * if so. [FIX-KEEPER-GAS-TIER-BASE] Thin wrapper over gas-tier.js's pure, per-chain
 * resolveGasTier — this file's CHAIN_ID selects mainnet's original tiers or Base's calibrated
 * ones. Deferring (execute:false) is UNCHANGED behavior: the call site below unlocks the order
 * back to 'active' and retries next cycle — never routes through handleExecutionFailure, so a
 * gas-price defer can never mark an order 'failed' (consistent with the M-01 pinned-route-revert
 * pattern of "market/timing conditions aren't wrong, just not right yet").
 * @param {bigint} currentGasPrice
 * @param {bigint} baseFee
 * @param {"URGENT" | "ELEVATED" | "NORMAL"} urgency
 * @returns {{ execute: boolean, tier: string, maxFeePerGas?: bigint, maxPriorityFeePerGas?: bigint }}
 */
function resolveGasTier(currentGasPrice, baseFee, urgency) {
  return resolveGasTierForChain({
    chainId: CHAIN_ID,
    currentGasPriceWei: currentGasPrice,
    baseFeeWei: baseFee,
    urgency,
  })
}

// ---- Freeze-observability helpers (all NON-BLOCKING / fail-safe) --------
// These NEVER throw and NEVER alter the execution path. They only read state,
// compute the freeze-urgency score (computeFreezeScore) and emit Telegram alerts
// (no-ops unless Telegram is configured). The bot NEVER auto-freezes.

/**
 * Compute a cycle-level freeze-urgency score from the current observability
 * context. Outflow defaults to 0 (only known at cycle END). Never throws.
 * @param {{ethUsd:number|null, walletBalanceEth:number, unexplainedOutflowEth?:number}} ctx
 */
function scoreFromContext(ctx) {
  try {
    const gasUsdValue =
      ctx && typeof ctx.ethUsd === "number" && Number.isFinite(ctx.ethUsd)
        ? ctx.walletBalanceEth * ctx.ethUsd
        : undefined
    return computeFreezeScore({
      unexplainedOutflowEth: (ctx && ctx.unexplainedOutflowEth) || 0,
      outflowThresholdEth: OUTFLOW_THRESHOLD_ETH,
      gasUsdValue,
      consecutiveExecFailures,
      rpcDown,
    })
  } catch {
    return 0
  }
}

/**
 * Cycle START observability: capture the wallet ETH balance, read the freeze
 * flag ONCE, read ETH/USD ONCE, emit a one-shot freeze alert + a low-gas alert.
 * Returns a context object consumed at cycle end. Never throws. A balance or ETH/USD read that fails
 * leaves its field empty; a freeze flag that cannot be read is FROZEN (details B.7).
 */
async function beginCycleObservability(publicClient, walletAddress, monitor) {
  const ctx = {
    walletAddress,
    cycleStartBalanceWei: null,
    walletBalanceEth: 0,
    frozen: false,
    freezeReason: null,
    ethUsd: null,
  }

  try {
    ctx.cycleStartBalanceWei = await publicClient.getBalance({ address: walletAddress })
    ctx.walletBalanceEth = Number(formatEther(ctx.cycleStartBalanceWei))
    rpcDown = false
    if (rpcAuthMonitor) await rpcAuthMonitor.onRpcSuccess("balance-read") // never throws
    // [PERF-KEEPER-IDLE-BACKOFF] The previous cycle was IDLE and skipped its end read (nothing was
    // sent, so THIS read is its end read): close its outflow window now — same math, ownGas = 0.
    // Taken only after a SUCCESSFUL read, so a failed one leaves the window for the next cycle.
    const carried = idleBalanceCarry.take()
    if (carried !== null) {
      await checkUnexplainedOutflow(carried, ctx.cycleStartBalanceWei, 0n)
    }
  } catch (err) {
    // Could not read chain state ⇒ flag RPC down for the score; keep going.
    rpcDown = true
    // [fix/executor-alert-masking-rpc-auth] An auth/allowlist rejection is the monitor's: counted,
    // and alerted ONCE (rate-limited) at the threshold — during INC-2026-10-30-001 the per-cycle "rpc"
    // alert fired every cycle for ~20 h. [A71 M-1] It is muted ONLY while the monitor is paused; an
    // auth error below the threshold (or any transient one) keeps today's per-cycle alert.
    let verdict = null
    try {
      verdict = rpcAuthMonitor ? await rpcAuthMonitor.onRpcError("balance-read", err) : null
    } catch { /* never throw */ }
    log(`  WARNING: balance read failed (${redactError(err, { max: 80 })}) -- rpcDown=true${verdict?.kind === RPC_AUTH ? ` [rpc auth rejected: ${verdict.signal}]` : ""}`)
    if (verdict?.muted !== true) {
      try {
        // INC-2026-10-30-001: THIS line posted the full keyed RPC URL to Telegram (err.message).
        await alertOps({ kind: "rpc", detail: `balance read failed: ${redactError(err)}` }, scoreFromContext(ctx))
      } catch { /* never throw */ }
    }
  }

  // Freeze flag (fail-CLOSED, details B.7). Alert ONCE per state transition (frozen<->unfrozen).
  try {
    const flag = await readFreezeFlag()
    ctx.frozen = flag.frozen !== false // only a readable `frozen: false` lets DCA through
    ctx.freezeReason = flag.reason || null
  } catch {
    ctx.frozen = true
    ctx.freezeReason = "the freeze flag could not be read; treated as frozen for this cycle"
  }
  try {
    if (ctx.frozen !== freezeAlertedState) {
      freezeAlertedState = ctx.frozen
      if (ctx.frozen) {
        await alertOps(
          // [goal 150c R2-1(c) / A114b] its own kind, never held back by the cooldown (failed-exec, the ladder's, is)
          { kind: "dca-frozen", detail: `DCA execution is FROZEN (circuit_breaker). Reason: ${ctx.freezeReason || "n/a"}. Non-DCA orders still execute.` },
          scoreFromContext(ctx),
        )
      }
    }
  } catch { /* never throw */ }

  // ETH/USD for the low-gas signal (cached for the cycle; non-fatal on failure).
  // [fix/keeper-alert-cooldown-and-dca-debug-read] alertLowGas runs EVERY cycle the USD value is
  // known — breach or not — with the threshold passed in; it cools down (LOW_GAS_ALERT_COOLDOWN_MS)
  // and sends one recovery message itself (alert.js). A caller-side `if (< threshold)` here would
  // hide the healthy cycles from it, so the recovery could never fire.
  try {
    ctx.ethUsd = await readEthUsd(publicClient)
    if (typeof ctx.ethUsd === "number" && ctx.cycleStartBalanceWei !== null) {
      const gasUsdValue = ctx.walletBalanceEth * ctx.ethUsd
      await alertLowGas(
        { balanceEth: ctx.walletBalanceEth.toFixed(6), gasUsdValue, thresholdUsd: LOW_GAS_USD_THRESHOLD },
        scoreFromContext(ctx),
      )
    }
  } catch { /* never throw */ }

  return ctx
}

/**
 * Cycle END observability: capture the wallet balance again and compute
 * unexplainedOutflowEth = max(0, (start - end - ownGasSpentWei)/1e18). If it
 * exceeds OUTFLOW_THRESHOLD_ETH, emit alertUnexplainedOutflow with the score.
 * Never throws.
 * [PERF-KEEPER-IDLE-BACKOFF] An IDLE cycle (0 active orders) sent nothing, so its end read would
 * equal the next cycle's start read: it skips the read and holds ctx; beginCycleObservability
 * closes the window with its own read (same math, ownGas 0). Active cycles: unchanged, two reads.
 * @param {object} ctx — from beginCycleObservability
 * @param {bigint} ownGasSpentWei — gas this executor itself spent this cycle
 * @param {{ idle?: boolean }} [opts] — idle: the cycle found 0 active orders
 */
async function endCycleObservability(ctx, publicClient, ownGasSpentWei, { idle = false } = {}) {
  if (!ctx || ctx.cycleStartBalanceWei === null) return
  if (idle) {
    idleBalanceCarry.hold(ctx)
    return
  }
  try {
    const endBalanceWei = await publicClient.getBalance({ address: ctx.walletAddress })
    await checkUnexplainedOutflow(ctx, endBalanceWei, ownGasSpentWei)
  } catch { /* never throw */ }
}

/**
 * The unexplained-outflow check endCycleObservability always ran, unchanged: outflow =
 * max(0, start − end − ownGas) (unexplainedOutflowWei); above OUTFLOW_THRESHOLD_ETH ⇒ alert with
 * the score. Also closes a carried idle window from beginCycleObservability. Never throws.
 * @param {object} ctx — the cycle whose window is being closed (its start balance + score inputs)
 * @param {bigint} endBalanceWei — the read that closes the window
 * @param {bigint} ownGasSpentWei — gas the executor itself spent inside that window
 */
async function checkUnexplainedOutflow(ctx, endBalanceWei, ownGasSpentWei) {
  try {
    const outflowWei = unexplainedOutflowWei(ctx.cycleStartBalanceWei, endBalanceWei, ownGasSpentWei)
    const unexplainedOutflowEth = Number(formatEther(outflowWei))
    if (unexplainedOutflowEth > OUTFLOW_THRESHOLD_ETH) {
      const score = scoreFromContext({ ...ctx, unexplainedOutflowEth })
      await alertUnexplainedOutflow(
        {
          outflowEth: unexplainedOutflowEth.toFixed(6),
          thresholdEth: OUTFLOW_THRESHOLD_ETH,
          walletAddress: ctx.walletAddress,
        },
        score,
      )
    }
  } catch { /* never throw */ }
}

/**
 * Detect a never-before-seen DCA order and announce it ONCE. Tracks seen ids
 * in-memory (dca_executed===0 is the "new" signal). Never throws.
 * @param {object} dbOrder — the Supabase order row
 * @param {object} ctx — observability context (for the score)
 */
async function maybeAlertNewDca(dbOrder, ctx) {
  try {
    if (!dbOrder || dbOrder.order_type !== "dca") return
    if (seenDcaOrderIds.has(dbOrder.id)) return
    // dca_executed===0 ⇒ a fresh position; still mark any DCA id as seen so we
    // announce each one at most once for this process lifetime.
    seenDcaOrderIds.add(dbOrder.id)
    if (Number(dbOrder.dca_executed || 0) !== 0) return

    const od = dbOrder.order_data || {}
    const tokenInSymbol = dbOrder.token_in_symbol || od.tokenInSymbol || "?"
    const tokenOutSymbol = dbOrder.token_out_symbol || od.tokenOutSymbol || "?"
    const decimalsIn = Number(dbOrder.token_in_decimals ?? od.tokenInDecimals ?? 18)
    const dcaTotal = Number(dbOrder.dca_total || od.dcaTotal || 0)
    const dcaInterval = Number(dbOrder.dca_interval || od.dcaInterval || 0)

    let amountInHuman = String(dbOrder.amount_in ?? od.amountIn ?? "0")
    let perChunkHuman = "?"
    try {
      const amountInWei = BigInt(dbOrder.amount_in ?? od.amountIn ?? "0")
      amountInHuman = formatUnits(amountInWei, decimalsIn)
      if (dcaTotal > 0) {
        perChunkHuman = formatUnits(amountInWei / BigInt(dcaTotal), decimalsIn)
      }
    } catch { /* fall back to raw strings */ }

    await alertNewDcaPosition(
      { tokenInSymbol, tokenOutSymbol, amountInHuman, dcaInterval, dcaTotal, perChunkHuman },
      scoreFromContext(ctx),
    )
  } catch { /* never throw */ }
}

// ---- Main execution loop -----------------------------------------------

async function executeCycle(publicClient, walletClient, contract, flashbotsPublicClient, flashbotsWalletClient, monitor = null) {
  log("Starting execution cycle...")
  if (monitor) monitor.onCycleStart()

  // [DCA-OBS] Cycle-start observability: snapshot balance, freeze flag, ETH/USD.
  // Fully fail-open + non-blocking — never affects the execution path below.
  const walletAddress = walletClient?.account?.address
  const obsCtx = walletAddress
    ? await beginCycleObservability(publicClient, walletAddress, monitor)
    : null
  const cycleFrozen = obsCtx ? obsCtx.frozen === true : false
  // Gas this executor itself spends this cycle (sum of receipt.gasUsed*price).
  let ownGasSpentWei = 0n

  // [ADR-028 §4.8] This cycle's numbers start at zero; the `scan …` line is logged where the cycle ends.
  scanState.now = emptyScanStats(UNTRUSTED_POOL_MAX)
  cancelReadBlockOfCycle = null // [goal 184b §3] the cancel reads' block is read again, once, this cycle
  // [goal 158 details C.3] While the basket tables are missing: their one line, once an hour.
  basketTables.hourly()
  basketStatsNow = null
  legRowsNow = null
  // [goal 158b §3] The capability's refresh, on every tick whatever path the cycle takes (at most once a minute; never
  // throws): a keeper that is alive and capable keeps basket_capable_at under 5 minutes old.
  // [goal 158c §2, A118b R2-3] Sent, never awaited: a write that does not answer never holds the cycle.
  basketCapability.update()
  // [goal 150b R3.3] The memory the process holds after the previous cycle (resident memory does not shrink much).
  await checkProcessMemory()
  // [goal 168b S-2] A Split DCA leg alert Telegram did not take: again, once every 10 minutes at most.
  // [goal 168c R2-3] In a new process, first: the ones an earlier process left pending on disk (sent now).
  if (!legAlertPendingLoaded) loadLegAlertPending()
  if (legAlertRetry.size > 0) await retryLegAlerts()
  // [goal 187 §1] In a new process, before the boot reconcile, the reconcile, any unlock and any send: the fills an earlier
  // process held when it stopped (its held-fills file), back on the reconcile list below.
  if (!heldFillsLoaded) await loadHeldFills()

  // [ADR-028 §4.7 / details B.6] FIRST: the fills whose record is still owed (a write failed after a
  // transaction was sent, or its receipt could not be read). The chain is asked what happened, and that is
  // recorded before anything else (the stale-lock release below included) touches those rows.
  // [goal 150b R3.5 / A114 S-1] Before that, in a new process: the rows the previous process left `executing` are
  // looked up on the chain; a fill found joins the reconcile list just below. Until then no unlock touches them.
  if (!scanState.boot.done() || !scanState.bootMarked.done()) await runBootReconcile(publicClient, walletAddress) // [goal 184b §2] and the marked rows' lookup
  if (scanState.reconcile.size > 0) await reconcilePending(publicClient)
  // [goal 168b S-1] A Split DCA leg's boot search not finished yet: every cycle, whatever the picks or its status.
  if (legBootSearches.size > 0) await continueLegBootSearches(publicClient)

  // 0. Unlock stale orders [goal 150b R3.6: a failure is a read error of this cycle, never its end]
  if (!(await unlockStaleOrders())) scanState.now.readErrors++

  // 1. Read EVERY active order of this chain [ADR-028 §4.2]
  const scanRead = await readActiveOrders()
  // [goal 150b R4.1 / A114 S-4] The read holds the `executing` rows too: a locked order is still an order of the chain,
  // so it counts as PRESENT (the ready list, the streaks and the scan's state keep it). Only active rows are examined.
  const present = new Set(scanRead.rows.map((o) => o.id))
  const orders = scanRead.rows.filter((o) => o.status !== "executing")
  if (scanRead.error) {
    scanState.now.readErrors++
    log(`  Active-orders read FAILED after ${scanRead.pages} page(s) (${redactError(scanRead.error, { max: 80 })}) -- the ${orders.length} row(s) read are examined; nothing else is changed`)
    await scanAlert(
      "scan-read-failed",
      `The keeper on chain ${CHAIN_ID} could not read its active orders (the read failed after ${scanRead.pages} page(s) of ${SCAN_READ_TIMEOUT_MS / 1000} s each at most). The ${orders.length} order(s) it did read are examined; orders it did not read are not examined this cycle. No position, strike or ready order was changed by it.`,
    )
  }
  if (scanRead.error && orders.length === 0) {
    // Not "no orders": we do not know. Nothing is examined and the keeper stays in its ACTIVE cadence.
    await endCycleObservability(obsCtx, publicClient, ownGasSpentWei, { idle: true })
    reportScan(0)
    return Math.max(1, scanState.lastActiveCount)
  }

  if ((scanState.reconcile.size > 0 || !scanState.boot.done() || !scanState.bootMarked.done() || legBootSearches.size > 0) && orders.length === 0 && !scanRead.error) { // [goal 184b §2] and the marked rows' lookup
    // [ADR-028 §4.7] No active order, but a fill is still to be reconciled: the keeper stays in its ACTIVE
    // cadence (a full cycle every poll) until it is. [goal 150b R3.5] So while the boot reconcile is not done.
    await endCycleObservability(obsCtx, publicClient, ownGasSpentWei, { idle: true })
    reportScan(0)
    return Math.max(1, scanState.reconcile.size)
  }

  if (orders.length === 0) {
    log("  No active orders")
    // [goal 158b §5 / A118 S-4] The basket step runs here too, for its read and its status work: a basket whose legs
    // have all finished becomes completed (or expired) in this cycle, and a failed read is counted and alerted as on
    // the full path. No leg row is active here: no price is asked (`pricing: false`), so nothing is decided and the
    // step makes no RPC call. Ordinary work on this path is unchanged (one basket read more; none with the tables
    // missing).
    basketCycle = await runBasketStep(publicClient, scanRead.rows, { pricing: false })
    basketStatsNow = basketCycle.stats
    await basketAlerts(basketCycle.events ?? [], obsCtx)
    basketCapability.update() // [goal 158c §2] never awaited
    reportScan(0)
    // [DCA-OBS] Still close out observability (outflow check) even with no orders.
    // [PERF-KEEPER-IDLE-BACKOFF] …without a second balance read: nothing was sent, so the next
    // cycle's start read closes this window (idle-backoff.js).
    await endCycleObservability(obsCtx, publicClient, ownGasSpentWei, { idle: true })
    return 0
  }

  scanState.lastActiveCount = orders.length
  log(`  Found ${orders.length} active order(s)`)

  // [A73b S-9] An order that left the active set (cancelled / filled / failed elsewhere) takes its
  // in-memory infra streak with it — the keeper has no cancel path of its own, so absence from the
  // set just fetched is the signal (an empty set leaves the map alone: see pruneInfraMisses).
  // [ADR-028 / details B.8] Only when it was absent from TWO COMPLETE reads in a row. One absence proves
  // nothing (a row is `executing` between two reads); a read that failed part-way is not a read at all.
  if (scanRead.complete) {
    const keep = scanState.absence.infra.keep(orderInfraMisses.keys(), present)
    for (const id of [...orderInfraMisses.keys()]) if (!keep.has(id)) orderInfraMisses.delete(id)
  }

  // [ADR-026 §3] While the provider rejects our credentials nothing can execute: attempt NOTHING —
  // no lock, no tx, no retry count, no patch. The balance read above and the event watcher keep
  // probing, so the pause clears by itself (rpc-auth.js onRpcSuccess) and the next cycle attempts
  // again. Returning the order count keeps the idle cadence in ACTIVE mode (a full cycle every poll).
  const pausedState = rpcAuthMonitor ? rpcAuthMonitor.state().paused : null
  if (pausedState) {
    log(`  PAUSED (${pausedState}): ${orders.length} active order(s) NOT attempted — no lock, no tx, no retry count (ADR-026)`)
    stats.pausedCycles++
    await endCycleObservability(obsCtx, publicClient, ownGasSpentWei, { idle: true })
    reportScan(0)
    return orders.length
  }

  // [goal 158 details B.8] The order of work: the reconcile (above, first), THEN the baskets, then the scan, then the
  // execution path. The baskets are decided before anything of this cycle is asked or locked, and never around a row
  // the reconcile holds (it is in flight). An error here is the basket step's own: it never ends the cycle.
  // [goal 158 details B.2] Set every cycle, before the scan and the path (runBasketStep never throws): a pick is only
  // ever this cycle's.
  basketCycle = await runBasketStep(publicClient, scanRead.rows)
  basketStatsNow = basketCycle.stats
  await basketAlerts(basketCycle.events ?? [], obsCtx)
  // [goal 158b §3] What the step just learned (drift, the 5 minutes of failed reads, a good read again, unknown ->
  // present) is written at once. [goal 158c §2] Sent, never awaited.
  basketCapability.update()
  // [goal 158 details B.1] The legs leave the scan's input before anything is asked: only this cycle's picks (and
  // legs past their expiry, which the scan marks expired without asking) stay in. With no leg, `scanRows` IS `orders`.
  const scanRows = keepLegsOutOfScan(orders, scanRead.rows, present)

  // [ADR-028] The scan: which of these rows may go to the execution path this cycle. It asks canExecute
  // WITHOUT locking; the path below then locks each row it is given and asks canExecute again.
  // [goal 150b R3.1] The scan holds records, not rows: the rows the path gets are read again, whole, by id.
  const { batch: readyRecords } = await scanOrders(publicClient, scanRows, scanRead.complete, present)
  const readyBatch = await readRowsForPath(readyRecords)
  // [goal 167 A] A leg pick the scan did not find ready, whose last miss was a sent transaction with no readable receipt
  // after its last recorded fill: its fill may be on the chain unrecorded. One read of the executor's count.
  await catchUpLegFills(publicClient, legRowsNow ?? [], readyBatch)

  // [ADR-024 / feat/keeper-price-quorum] ONE price-quote context per cycle: the off-chain sources
  // are fetched once for every DCA token of the rows the path gets this cycle (one DefiLlama + one
  // CoinGecko batch per 50 tokens, cached for the cycle) and Chainlink reads are memoized per token. The
  // ETH leg's Chainlink feed is the SAME resolved ETH_USD_FEED the low-gas signal reads (env wins, verbatim).
  // [ADR-028] The rows of the path, not every active row: the cycle used to read 15 rows and register
  // their tokens; it now reads all of them, and anyone can create a DCA row naming any token.
  const quoteCtx = createCycleQuoteContext({
    chainId: CHAIN_ID,
    publicClient,
    v3Address: V3_CONTRACT_ADDRESS,
    ethUsdFeed: ETH_USD_FEED,
  })
  quoteCtx.registerTokens(
    readyBatch.filter((o) => o.order_type === "dca").flatMap((o) => [o.order_data?.tokenIn, o.order_data?.tokenOut]),
  )

  let executed = 0
  let skipped = 0
  let errors = 0
  // [ADR-028 §4.5] What the path did with each row it took, for the ready list. The loop below is the
  // execution path of before this change; the lines that feed these four are marked [ADR-028] in it.
  const pathTook = []
  const pathFilled = new Set()
  const pathNotReady = new Set()
  let pathStoppedAt = null

  for (const dbOrder of readyBatch) {
    if (executed >= MAX_BATCH) break
    if (shutdown.requested) break // [ADR-028 / goal 150b R3.4] a stop was asked: no new order is started (the one before finished)
    pathTook.push(dbOrder.id) // [ADR-028 §4.5] the ready list learns which rows the path took

    // [ADR-026] Set the moment writeContract returns a hash: the catch below needs to know whether
    // a tx was SENT (receipt unavailable ⇒ infra) or the attempt died before any tx (simulated
    // revert ⇒ order; RPC/transport ⇒ infra).
    let sentTxHash = null

    try {
      // Check if expired (off-chain pre-filter). [chore/dca-resilience] An order
      // that expires mid-retry is recorded 'expired' (its own status) — never a
      // generic route 'failed' — so the UI shows the real cause; drop any stale
      // retry-tracker entry so the Map does not leak.
      const expiryTs = Number(dbOrder.expiry)
      if (expiryTs < Math.floor(Date.now() / 1000)) {
        await updateOrderStatus(dbOrder.id, "expired")
        orderRetries.delete(dbOrder.id)
        quorumSkips.delete(dbOrder.id) // [ADR-024] drop the skip streak too (no Map leak)
        clearInfraMisses(orderInfraMisses, dbOrder.id) // [A73b S-9] and the infra streak (no Map leak)
        log(`  Order ${dbOrder.id.slice(0, 8)}... expired (expiry: ${dbOrder.expiry})`)
        continue
      }

      // [chore/dca-resilience] Honor the per-order backoff — skip until the
      // exponential (capped) window since the last transient miss has elapsed,
      // so a transient route/API outage has time to recover between retries.
      // [FIX-RETRY-CAP-RESTART] After a restart the cache is empty, so fall back to the
      // row's persisted count + last_attempt_at — a fresh process must not hammer an
      // order that was mid-ladder when the previous process died.
      const retryState = orderRetries.get(dbOrder.id) || readPersistedRetryState(dbOrder)
      if (isInBackoffWindow({ count: retryState.count, lastAttempt: retryState.lastAttempt, nowMs: Date.now() })) {
        continue // Still in backoff window — retry a later cycle
      }
      // [ADR-026 / A73 S-1] …and the infra floor: consecutive infra misses back off at the ladder's
      // cadence too (in-memory streak; counts nothing), so an outage never re-attempts every tick.
      const infraState = orderInfraMisses.get(dbOrder.id)
      if (infraState && isInBackoffWindow({ count: infraState.streak, lastAttempt: infraState.lastAttempt, nowMs: Date.now() })) {
        continue // Still inside the infra-miss window — retry a later cycle
      }

      if ((await basketRefusal(dbOrder)) !== null) { skipped++; continue } // [ADR-028 / goal 158 B.2] a Split DCA leg runs only on a pick of THIS cycle whose tick is still current and whose row, read again, has not run it: else skipped, with its reason
      // Atomic lock
      const lock = await lockOrder(dbOrder.id) // [goal 184 C1] { locked, why }: true only when the database changed this one row
      if (!lock.locked) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... not locked: ${lock.why}`) // [goal 184 C1] the reason, in the cycle's log
        skipped++
        continue
      }

      // Build order struct from order_data JSON (has all fields with correct types)
      const od = dbOrder.order_data
      if (!od) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... missing order_data, skipping`)
        await updateOrderStatus(dbOrder.id, "active")
        skipped++
        continue
      }

      // [DCA-OBS] Announce a never-before-seen DCA position (non-blocking).
      await maybeAlertNewDca(dbOrder, obsCtx)

      // [DCA-OBS] FREEZE-HONOR: if this cycle is frozen, DCA orders are delayed
      // (NOT lost) — return them to 'active' so they RESUME on a later cycle once
      // the operator unfreezes. Non-DCA (limit/stop_loss) are UNAFFECTED. The bot
      // never sets the freeze flag; this only honors a human's freeze.
      if (cycleFrozen && dbOrder.order_type === "dca") {
        log(`  Order ${dbOrder.id.slice(0, 8)}... DCA execution FROZEN -- delaying (left active)`)
        await updateOrderStatus(dbOrder.id, "active") // Unlock; resumes when unfrozen
        skipped++
        continue
      }

      // [SPRINT-V3-P2 / ADR-013 §1] Dual-executor routing: a v3-signed order carries
      // maxSlippageBps in its order_data (the frontend only sets it once v3 is configured for
      // the signing chain — useOrderEngine.ts). Select the CONTRACT + ABI for THIS order
      // independently of every other order in the batch: v2 orders (the overwhelming majority
      // until migration) keep executing against v2 exactly as before; a v3 order executes ONLY
      // when THIS keeper's V3_CONTRACT_ADDRESS is configured for its chain — otherwise it is
      // SKIPPED + FLAGGED (left active, retried later), NEVER mis-routed to v2 (wrong typehash
      // -> the v2 contract would either revert or, worse, silently ignore the intended
      // maxSlippageBps bound entirely).
      const routing = resolveExecutorRouting({
        orderData: od,
        v2Address: CONTRACT_ADDRESS,
        v2Abi: ORDER_EXECUTOR_ABI,
        v3Address: V3_CONTRACT_ADDRESS,
        v3Abi: ORDER_EXECUTOR_V3_ABI,
      })
      if (!routing.ok) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... -- ${routing.reason}`)
        try {
          await alertOps(
            { kind: "submission-blocked", id: dbOrder.id, detail: `v3 order ${dbOrder.id} received but ORDER_EXECUTOR_V3_ADDRESS is unset for chain ${CHAIN_ID} -- v3 not deployed/configured here yet` },
            TIER_WARN_THRESHOLD,
          )
        } catch {}
        await updateOrderStatus(dbOrder.id, "active") // unlock; retried once v3 is configured
        skipped++
        continue
      }
      // [A6-KEEPER-BOOT-GATE-OPTIONAL-V2] v2 counterpart of the v3 skip above, for a v3-only
      // keeper: with no ORDER_EXECUTOR_ADDRESS a v2 order has no contract to execute against —
      // leave it active (skip + flag), and never substitute the v3 address (wrong typehash, and
      // exactly the mis-routing the guard above exists to prevent in the other direction).
      if (!routing.isV3 && !CONTRACT_ADDRESS) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... -- v2 order but ORDER_EXECUTOR_ADDRESS is unset on this keeper -- skipping, never mis-routed to v3`)
        try {
          await alertOps(
            { kind: "submission-blocked", id: dbOrder.id, detail: `v2 order ${dbOrder.id} received but ORDER_EXECUTOR_ADDRESS is unset for chain ${CHAIN_ID} -- this keeper is v3-only` },
            TIER_WARN_THRESHOLD,
          )
        } catch {}
        await updateOrderStatus(dbOrder.id, "active") // unlock; a v2 order needs a v2 executor
        skipped++
        continue
      }
      const { isV3, execAddress, execAbi } = routing

      // Use order_data directly -- it has the exact values that were EIP-712 signed
      const orderStruct = {
        owner: getAddress(od.owner),                         // checksum address
        tokenIn: getAddress(od.tokenIn),
        tokenOut: getAddress(od.tokenOut),
        amountIn: BigInt(od.amountIn),                       // uint256
        minAmountOut: BigInt(od.minAmountOut),
        // [ADR-013 §1] Present ONLY for a v3 order — omitted entirely for v2 so the v2 tuple
        // shape (and its ABI-encoding) stays byte-identical to before this sprint.
        ...(isV3 ? { maxSlippageBps: Number(od.maxSlippageBps) } : {}),
        orderType: Number(od.orderType),                     // uint8
        condition: Number(od.condition),                     // uint8
        targetPrice: BigInt(od.targetPrice),                 // uint256
        priceFeed: getAddress(od.priceFeed),
        expiry: BigInt(od.expiry),                           // uint256
        nonce: BigInt(od.nonce),                             // uint256
        router: getAddress(od.router),
        routerDataHash: od.routerDataHash || zeroHash,       // [C-01] keccak256 of routerData
        dcaInterval: BigInt(od.dcaInterval),                 // uint256
        dcaTotal: BigInt(od.dcaTotal),                       // uint256
      }

      log(`  Order struct: owner=${orderStruct.owner?.slice(0,10)}, type=${orderStruct.orderType}, cond=${orderStruct.condition}, target=${orderStruct.targetPrice}, expiry=${orderStruct.expiry}, nonce=${orderStruct.nonce}, executor=${isV3 ? 'v3' : 'v2'}`)

      // Debug: read current Chainlink price
      // [fix/keeper-alert-cooldown-and-dca-debug-read] A DCA order has no feed (priceFeed = zero
      // address): skip the read — it logged `Could not read Chainlink price: … returned no data
      // ("0x")` on every DCA cycle, noise that reads like a feed outage. Limit / SL / TP orders
      // keep the read exactly as before (pinned by chainlink-debug-read.test.mjs).
      if (orderStruct.priceFeed === zeroAddress) {
        log(`  Price feed: none (DCA)`)
      } else {
        try {
          const [, answer] = await publicClient.readContract({
            address: orderStruct.priceFeed,
            abi: PRICE_FEED_ABI,
            functionName: "latestRoundData",
          })
          log(`  Chainlink price from ${orderStruct.priceFeed.slice(0,10)}...: ${answer.toString()} (=$${Number(answer) / 1e8})`)
          log(`  Target: ${orderStruct.targetPrice.toString()} (=$${Number(orderStruct.targetPrice) / 1e8}), Condition: ${orderStruct.condition === 0 ? 'ABOVE' : 'BELOW'}`)
        } catch (e) {
          log(`  Could not read Chainlink price: ${redactError(e, { max: 80 })}`)
        }
      }

      // Check via contract [SPRINT-V3-P2] execAddress/execAbi resolved per-order above.
      const [canExec, reason] = await publicClient.readContract({
        address: execAddress,
        abi: execAbi,
        functionName: "canExecute",
        args: [orderStruct, dbOrder.signature],
      })

      if (!canExec) {
        pathNotReady.add(dbOrder.id) // [ADR-028 §4.5] no longer executable: it leaves the ready list
        log(`  Order ${dbOrder.id.slice(0, 8)}... -- ${reason}`)
        if (await cancelledOnChain(publicClient, dbOrder, "executing", { orderHash: orderHashOf(execAbi, orderStruct), address: execAddress })) { skipped++; continue } // [ADR-028 / goal 184 C3] canExecute refused: the executor's own cancelled state is read; a cancel made on the chain becomes a cancelled row
        await updateOrderStatus(dbOrder.id, "active") // Unlock
        skipped++
        continue
      }

      // Fetch swap route. Token decimals (required so a non-18-dec output isn't
      // 422'd by the price guard) come from the order row, order_data + 18
      // fallbacks (same source as the DCA alert). [chore/keeper-swap-payload-fix]
      const odSwap = dbOrder.order_data || {}
      const srcDecimals = Number(dbOrder.token_in_decimals ?? odSwap.tokenInDecimals ?? 18)
      const dstDecimals = Number(dbOrder.token_out_decimals ?? odSwap.tokenOutDecimals ?? 18)
      // [chore/dca-router-chainaware] Build the route for the per-chunk NET amount
      // the contract will actually swap — it takes the 0.1% tokenIn fee first and,
      // for DCA, swaps only the cumulative per-chunk slice — and constrain it to the
      // SIGNED order.router (executeOrder approves + calls exactly that router). All
      // swap params come from orderStruct (the EIP-712-signed order), not the DB row.
      const isDca = dbOrder.order_type === "dca"
      // [CHORE-DCA-AGGREGATION-VALUE] Populated (best-effort) inside the deviation-guard block
      // below when it runs; read later at the POST-execution recording site, after the fill has
      // already confirmed. Stays null when the guard doesn't run (non-DCA) or the quote round
      // yields no comparison — additive telemetry only, never consulted for routing/execution.
      let dcaNextBestOut = null
      let dcaNextBestSource = null
      const netAmount = computeNetChunkAmount({
        amountIn: orderStruct.amountIn,
        dcaTotal: Number(orderStruct.dcaTotal),
        execCount: Number(dbOrder.dca_executed || 0),
        isDca,
      })
      // ── [SPRINT-P1B / ADR-014 (a)] Pinned route for non-DCA ───────────────────────────────
      // A non-DCA order committed to EXACT calldata at signing (V3:463-465). The keeper must
      // REPLAY those bytes verbatim and must NEVER rebuild a route: a rebuilt route hashes
      // differently and reverts RouterDataMismatch essentially always. (That was the latent
      // defect in the previous shape -- it hashed freshly-built calldata against the signed
      // hash, which could only match by luck.) DCA is unaffected and still builds per-chunk
      // calldata against its ZeroHash bypass.
      const pinned = resolvePinnedRouterData({
        orderType: dbOrder.order_type,
        orderData: dbOrder.order_data,
        signedRouterDataHash: orderStruct.routerDataHash,
      })

      let swapData
      if (pinned.pinned) {
        if (!pinned.ok) {
          // Refuse rather than burn gas on a guaranteed revert. Leave the order ACTIVE: this is
          // a data problem (or the P1c ZeroHash landmine), not a market outcome.
          log(`  Order ${dbOrder.id.slice(0, 8)}... pinned route unusable -- ${pinned.reason}`)
          try {
            await alertOps(
              { kind: "pinned-route-unusable", id: dbOrder.id, detail: `Order ${dbOrder.id}: ${pinned.reason}` },
              TIER_WARN_THRESHOLD,
            )
          } catch {}
          await handleExecutionFailure(dbOrder, { noRoute: true, noRouteCause: OWN_REFUSAL.pinnedRouteUnusable }, obsCtx) // [A114 R5.2] the order's own refusal: the retry ladder (backoff, then failed)
          skipped++
          continue
        }
        // toAmount is null by design: a pinned route is quote-free, so there is no expected-out
        // to compare. Only the DCA-gated blocks below read toAmount and they are unreachable
        // for a pinned order, so this keeps fetchSwapRoute's return shape.
        swapData = { data: pinned.routerData, toAmount: null }
        log(`  Order ${dbOrder.id.slice(0, 8)}... replaying pinned route (${pinned.routerData.slice(0, 10)}...)`)
      } else {
        swapData = await fetchSwapRoute(
          orderStruct.tokenIn,
          orderStruct.tokenOut,
          netAmount,
          execAddress, // [SPRINT-V3-P2] the contract that will actually hold + swap the funds
          CHAIN_ID, // keeper's chain (8453 on Base; 1 → omitted, mainnet byte-identical)
          srcDecimals,
          dstDecimals,
          orderStruct.router,
        )

        if (!swapData || swapData.miss) {
          // [chore/dca-resilience] No route THIS cycle is transient: keep the order
          // active and retry a later cycle (backoff). Only after MAX_CYCLE_FAILURES
          // consecutive misses does this fail with no_route_after_retries (+alert).
          // [ADR-026] The classified miss rides along: an unreachable /api/swap is OUR miss.
          log(`  Order ${dbOrder.id.slice(0, 8)}... -- no swap route this cycle`)
          await handleExecutionFailure(dbOrder, { noRoute: true, noRouteCause: swapData?.miss ?? null }, obsCtx)
          skipped++
          continue
        }

        // [C-01] Verify routerData hash for keeper-built routes. DCA signs ZeroHash (the
        // contract skips the check), so this stays as defence in depth on the built path.
        // IMPORTANT: Do NOT modify orderStruct.routerDataHash -- it must match the original
        // signed value or EIP-712 signature verification will fail.
        if (orderStruct.routerDataHash !== zeroHash) {
          const actualRouterDataHash = keccak256(swapData.data)
          if (actualRouterDataHash !== orderStruct.routerDataHash) {
            log(`  Order ${dbOrder.id.slice(0, 8)}... routerData hash mismatch, skipping`)
            await handleExecutionFailure(dbOrder, { noRoute: true, noRouteCause: OWN_REFUSAL.routerDataMismatch }, obsCtx) // [A114 R5.2] the order's own refusal: the retry ladder (backoff, then failed)
            skipped++
            continue
          }
        }
      }

      // ── DCA execution-QUALITY defer gate ── [chore/dca-deviation-guard]
      // A DCA fill goes through the ONE pinned order.router (best-of-N is not an
      // option for a signed order). This gate does NOT re-route and does NOT fail:
      // it compares the committed route's expected out (swapData.toAmount) to the
      // best UNCONSTRAINED cross-agg quote and, if the committed route has drifted
      // past DCA_DEVIATION_THRESHOLD, DEFERS the fill within a bounded window (a
      // fraction of the DCA interval). Fail-OPEN: a missing reference or a window
      // shorter than one poll cycle ⇒ execute. A DEFER is NOT a failure — it just
      // unlocks the order (active) and retries next cycle; it MUST NOT touch
      // orderRetries, call handleExecutionFailure, mark 'failed', or emit a failure
      // alert. DCA still buys regardless of market price — this guards execution
      // QUALITY, not market timing.
      if (isDca) {
        // ── Oracle-bounded per-fill floor + PRICE QUORUM ── [ADR-024 / feat/keeper-price-quorum,
        // on top of SPRINT-ORDER-ONCHAIN-FLOOR / P1a]. DCA's on-chain minOut is a 1-wei no-op, so
        // the keeper verifies the built output against an INDEPENDENT fair-value reference. That
        // reference now needs a QUORUM per leg (owner decisions 2026-10-11 — order-floor.js
        // resolveFloorPrice; sources in price-sources.js):
        //   - quorum  (>= 2 sources agree within QUORUM_TOLERANCE_BPS) → normal floor from the more
        //     conservative price; a fill grossly below reference × (1 − maxSlippage) is REJECTED
        //     (delayed, never forced — delay ≫ drain).
        //   - single  (exactly 1 source on a leg) → TIGHTER floor (half band) + the SAME no-price
        //     $ cap as before (getFailOpenMaxUsd, value unchanged) + flagged.
        //   - skip    (0 sources, or 2 that disagree beyond tolerance with no third to break the
        //     tie) → SKIP THIS CYCLE: no fill, order untouched (unlocked, retried next cycle),
        //     per-order consecutive-skip count, keeper alert at SKIP_ALERT_CYCLES, automatic
        //     resume when sources return. Never cancel the order, never fill blind.
        // This REPLACES the former "no reference ⇒ fill-and-flag" / transient-vs-feedless branch.
        const [quotesIn, quotesOut] = await Promise.all([
          quoteCtx.legQuotes(orderStruct.tokenIn),
          quoteCtx.legQuotes(orderStruct.tokenOut),
        ])
        const floorIn = resolveFloorPrice("in", quotesIn)
        const floorOut = resolveFloorPrice("out", quotesOut)
        const quorumMode = combineLegModes(floorIn.mode, floorOut.mode)
        log(
          `  Order ${dbOrder.id.slice(0, 8)}... DCA price quorum: in=${floorIn.mode}[${floorIn.sources.join("+") || "-"}] ` +
            `out=${floorOut.mode}[${floorOut.sources.join("+") || "-"}] -> ${quorumMode}`,
        )

        let skipReason = null
        let referenceExpectedOut = null
        if (quorumMode === "skip") {
          skipReason = `in: ${floorIn.reason}; out: ${floorOut.reason}`
        } else {
          referenceExpectedOut = computeReferenceExpectedOut({
            netAmountIn: netAmount,
            srcDecimals,
            dstDecimals,
            priceInUsd: floorIn.price,
            priceOutUsd: floorOut.price,
          })
          // Prices resolved but no usable reference (amount/decimals/sub-1e-8 price): a floor
          // cannot be computed, so this is a skip too — never fill blind.
          if (referenceExpectedOut === null || referenceExpectedOut <= 0n) {
            skipReason = `reference unusable from in=${floorIn.price} out=${floorOut.price} (amount/decimals/precision)`
          }
        }
        if (skipReason !== null) {
          const skip = recordQuorumSkip(quorumSkips, dbOrder.id)
          log(
            `  Order ${dbOrder.id.slice(0, 8)}... DCA fill SKIPPED (no price quorum) -- ${skipReason} ` +
              `-- consecutive skips=${skip.count}; order untouched, retry next cycle`,
          )
          if (skip.alert) {
            try {
              await alertOps(
                {
                  kind: "dca-price-quorum-skip",
                  id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
                  detail: `Order ${dbOrder.id} skipped ${skip.count} consecutive cycles: no price quorum on chain ${CHAIN_ID} (${skipReason}). Order untouched; resumes when sources return.`,
                },
                TIER_WARN_THRESHOLD,
              )
            } catch {}
          }
          // A SKIP is NOT a failure (no orderRetries / 'failed' / failure alert) and NEVER
          // executes: unlock and leave the order exactly as it was.
          await updateOrderStatus(dbOrder.id, "active")
          skipped++
          continue
        }
        // A price was resolved this cycle — but the streak is NOT reset yet. [Auditor round-1 M,
        // 2026-10-11] A single-source fill held back by the $ cap below is held back for the same
        // reason a skip is (no price the keeper trusts for THIS size), so it shares the streak; the
        // reset happens once the price machinery RELEASES the fill (after the cap check) and on a
        // successful fill. A floor breach in between is a route-quality rejection with its own
        // per-cycle WARN: it neither bumps nor resets the streak.

        const floorBps = quorumMode === "single" ? singleSourceFloorBps(getFloorMaxSlippageBps()) : getFloorMaxSlippageBps()
        const floorDecision = decideFloor({
          builtExpectedOut: swapData.toAmount,
          referenceExpectedOut,
          maxSlippageBps: floorBps,
          hasReference: true,
        })
        if (!floorDecision.ok) {
          log(
            `  Order ${dbOrder.id.slice(0, 8)}... DCA FLOOR BREACH -- ${floorDecision.reason} (built=${swapData.toAmount}, floor=${floorDecision.floorOut ?? "n/a"}, band=${floorBps} bps, mode=${quorumMode}) -- refusing to fill, retry next cycle`,
          )
          // Fund-adjacent: built output grossly below fair value. Page (warn).
          try {
            await alertOps(
              {
                kind: "dca-floor-breach",
                id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
                detail: `Order ${dbOrder.id} DCA fill rejected by oracle floor: ${floorDecision.reason}; built=${swapData.toAmount}, floor=${floorDecision.floorOut ?? "n/a"} (band ${floorBps} bps, ${quorumMode}: in ${floorIn.sources.join("+")}, out ${floorOut.sources.join("+")})`,
              },
              TIER_WARN_THRESHOLD,
            )
          } catch {}
          // DELAY, never drain. NOT a failure (no orderRetries/'failed'/failure
          // alert); and UNLIKE the deviation window-end path, NEVER executes-anyway.
          await updateOrderStatus(dbOrder.id, "active")
          skipped++
          continue
        }
        if (quorumMode === "single") {
          // Exactly one source on at least one leg: size the fill from the 'in' leg's price and
          // apply the SAME no-price $ cap as before (value unchanged). Above it / unsizable ⇒
          // DELAY (not a failure); within it ⇒ proceed FLAGGED so it is never silent.
          const notionalUsd = (Number(netAmount) / 10 ** srcDecimals) * floorIn.price
          const cap = decideSingleSourceCap({ notionalUsd, maxUsd: getFailOpenMaxUsd() })
          if (!cap.ok) {
            // [Auditor round-1 M] A cap-delay is a SKIP for streak purposes: bump the same per-order
            // streak, WARN at SKIP_ALERT_CYCLES (and every N), info (score 0) in between — never a
            // silent info forever. Reset on a released / successful fill, like a quorum skip.
            const skip = recordQuorumSkip(quorumSkips, dbOrder.id)
            log(
              `  Order ${dbOrder.id.slice(0, 8)}... DCA fill DELAYED -- ${cap.reason} ` +
                `-- consecutive skips=${skip.count}; order untouched, retry next cycle`,
            )
            try {
              await alertOps(
                {
                  kind: "dca-floor-delay",
                  id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
                  detail:
                    `Order ${dbOrder.id} DCA fill delayed: ${cap.reason}` +
                    (skip.alert
                      ? ` -- held back ${skip.count} consecutive cycles on chain ${CHAIN_ID} (single price source, chunk above the no-price cap). Order untouched; resumes when a second source returns or the cap is raised.`
                      : ""),
                },
                skip.alert ? TIER_WARN_THRESHOLD : 0,
              )
            } catch {}
            await updateOrderStatus(dbOrder.id, "active")
            skipped++
            continue
          }
          log(`  Order ${dbOrder.id.slice(0, 8)}... DCA fill on a SINGLE price source (floor band ${floorBps} bps) -- ${cap.reason}`)
          try {
            await alertOps(
              {
                kind: "dca-floor-single-source",
                id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
                detail: `Order ${dbOrder.id} DCA fill priced by a single source (in: ${floorIn.sources.join("+") || "-"}; out: ${floorOut.sources.join("+") || "-"}) on chain ${CHAIN_ID}; ${cap.reason}`,
              },
              0,
            )
          } catch {}
        }
        // else quorum pass → fall through to the deviation gate + execute.
        // The price machinery RELEASED the fill (quorum, or single within the cap) ⇒ the
        // consecutive-skip streak is broken (resume). [ADR-024; moved here from right after the skip
        // branch per Auditor round-1 M so a cap-delay can extend the streak.]
        clearQuorumSkips(quorumSkips, dbOrder.id)

        const dueSec = dcaDueSec(dbOrder)
        const { bestOut, nextBestOut, nextBestSource } = await fetchBestQuote(
          orderStruct.tokenIn,
          orderStruct.tokenOut,
          netAmount,
          CHAIN_ID,
          srcDecimals,
          dstDecimals,
        )
        // [CHORE-DCA-AGGREGATION-VALUE] Stash for the POST-execution recording site below —
        // read-only telemetry, never consulted by the deviation guard itself (which uses only
        // `bestOut`, unchanged from before this chore).
        dcaNextBestOut = nextBestOut
        dcaNextBestSource = nextBestSource
        // Reference is only usable when BOTH sides are present; otherwise fail-open.
        const referenceAvailable = bestOut != null && swapData.toAmount != null
        const deviation = referenceAvailable
          ? computeDeviation(bestOut, swapData.toAmount)
          : 0
        const decision = decideDcaExecution({
          deviation,
          threshold: DCA_DEVIATION_THRESHOLD,
          nowSec: Math.floor(Date.now() / 1000),
          dueSec,
          intervalSec: Number(orderStruct.dcaInterval),
          windowFraction: DCA_DEVIATION_WINDOW_FRACTION,
          pollIntervalSec: POLL_INTERVAL_MS / 1000,
          referenceAvailable,
        })

        if (decision.action === "defer") {
          const windowSec = DCA_DEVIATION_WINDOW_FRACTION * Number(orderStruct.dcaInterval)
          log(
            `  Order ${dbOrder.id.slice(0, 8)}... DCA DEFER -- committed route ${(deviation * 100).toFixed(2)}% below best cross-agg quote (threshold ${(DCA_DEVIATION_THRESHOLD * 100).toFixed(2)}%); waiting within ${Math.round(windowSec)}s window`,
          )
          // Unlock and retry a later cycle. NOT a failure: do NOT touch orderRetries,
          // do NOT call handleExecutionFailure, do NOT mark 'failed', no failure alert.
          await updateOrderStatus(dbOrder.id, "active")
          skipped++
          continue
        }

        if (decision.atWindowEnd) {
          log(
            `  Order ${dbOrder.id.slice(0, 8)}... DCA executing anyway at window end -- still ${(deviation * 100).toFixed(2)}% below best cross-agg quote`,
          )
          // ADVISORY, non-paging: score 0 ⇒ 'info' tier ⇒ no escalation tail.
          // alertOps never throws, but guard anyway so a monitoring hiccup can never
          // block the fill.
          try {
            await alertOps(
              {
                kind: "dca-deviation",
                id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
                detail: `Order ${dbOrder.id} executed at window-end still deviated ${(deviation * 100).toFixed(2)}% vs best cross-agg quote`,
              },
              0,
            )
          } catch {}
        }
        // else: route competitive / fail-open / sub-poll window ⇒ fall through and execute.
      }

      // ── Gas Strategy: tier-based execution ──
      const [gasPrice, latestBlock] = await Promise.all([
        publicClient.getGasPrice(),
        publicClient.getBlock({ blockTag: "latest" }),
      ])
      const baseFee = latestBlock.baseFeePerGas || 0n

      if (monitor) monitor.onGasObserved(gasPrice)

      const urgency = classifyOrderUrgency(dbOrder, orderStruct)
      const gasTier = resolveGasTier(gasPrice, baseFee, urgency)

      log(`  Gas: ${formatUnits(gasPrice, 9)} gwei | baseFee: ${formatUnits(baseFee, 9)} gwei | urgency: ${urgency} | tier: ${gasTier.tier}`)

      // [FIX-KEEPER-GAS-TIER-BASE / calibration rec 3] Cost-above-tier is a DEFER signal, never a
      // failure: unlock back to 'active' and retry a later cycle. This never touches
      // orderRetries or handleExecutionFailure, so a gas-price defer can never accumulate toward
      // MAX_CYCLE_FAILURES or mark an order 'failed' — the same "not wrong, just not yet" shape
      // as the M-01 pinned-route-revert handling.
      if (!gasTier.execute) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... skipped by gas tier (${gasTier.tier}, urgency: ${urgency})`)
        await updateOrderStatus(dbOrder.id, "active") // Unlock
        if (monitor) monitor.onGasSkip(gasTier.tier)
        if (gasTier.tier === "SKIP") pathStoppedAt = dbOrder.id // [ADR-028 §4.5] this row and the rows after it keep their place
        if (gasTier.tier === "SKIP") break  // Above max — skip remaining orders too
        continue  // ELEVATED/URGENT_ONLY — skip this order, try next
      }

      // Send transaction!
      log(`  Executing order ${dbOrder.id.slice(0, 8)}... (${dbOrder.order_type}, tier: ${gasTier.tier})`)

      // [SPRINT-ORDER-ONCHAIN-FLOOR / P1a step 2] Fail-closed submission policy.
      // Previously this SILENTLY fell back to the public mempool when
      // FLASHBOTS_RPC was unset — sandwichable on a public-mempool chain. Now the
      // choice is explicit: Base/OP-stack submit via their private sequencer
      // mempool; a public-mempool chain (mainnet) REQUIRES a private relay (or the
      // explicit ALLOW_PUBLIC_MEMPOOL override) or the fill is refused this cycle.
      const submission = resolveSubmissionPolicy({
        chainId: CHAIN_ID,
        hasPrivateRelay: !!FLASHBOTS_RPC,
        allowPublicOverride: ALLOW_PUBLIC_MEMPOOL,
      })
      if (!submission.ok) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... submission REFUSED -- ${submission.reason}`)
        try {
          await alertOps(
            { kind: "submission-blocked", id: dbOrder.id, detail: `Order ${dbOrder.id} not submitted: ${submission.reason}` },
            TIER_WARN_THRESHOLD,
          )
        } catch {}
        await updateOrderStatus(dbOrder.id, "active") // unlock; retry when a relay is configured
        skipped++
        continue
      }
      // [B-02] Route through the private relay only when the policy resolved to it;
      // 'sequencer-private' (Base 8453, Arbitrum One 42161) and the explicit 'public'
      // override both use the default clients (those chains' sequencer mempools are
      // themselves private, and neither has a Flashbots-equivalent relay to route to).
      const usePrivateRelay = submission.mode === "private"
      const txWalletClient = usePrivateRelay ? flashbotsWalletClient : walletClient
      const txPublicClient = usePrivateRelay ? flashbotsPublicClient : publicClient

      if ((await legSendRefusal(publicClient, dbOrder, execAddress, isV3)) !== null) { skipped++; continue } // [ADR-028 / goal 167 A] a Split DCA leg is sent only when the executor's own count, read now with the row locked, equals the pick's: else nothing is sent and nothing is counted
      const txHash = await txWalletClient.writeContract({
        address: execAddress,
        abi: execAbi,
        functionName: "executeOrder",
        args: [orderStruct, dbOrder.signature, swapData.data],
        maxFeePerGas: gasTier.maxFeePerGas,
        maxPriorityFeePerGas: gasTier.maxPriorityFeePerGas,
      })

      sentTxHash = txHash
      log(`  TX sent: ${txHash}`)

      // Wait for confirmation
      const receipt = await txPublicClient.waitForTransactionReceipt({ hash: txHash })

      if (shouldRecord(receipt)) {
        log(`  Order ${dbOrder.id.slice(0, 8)}... executed! Gas: ${receipt.gasUsed.toString()}`)

        // [EX-MON] Track gas spent
        if (receipt.gasUsed) {
          const effectiveGasPrice = receipt.effectiveGasPrice || 0n
          const txGasWei = receipt.gasUsed * effectiveGasPrice
          if (monitor) monitor.onGasSpent(txGasWei)
          // [DCA-OBS] Accumulate THIS executor's own gas spend so the cycle-end
          // outflow check can subtract it (legitimate spend, not a drain).
          ownGasSpentWei += txGasWei
        }
        // [DCA-OBS] A successful execution clears the consecutive-failure signal.
        consecutiveExecFailures = 0
        // [chore/dca-resilience] ...and resets THIS order's transient-miss count,
        // so a later isolated miss starts fresh (consecutive, not cumulative).
        orderRetries.delete(dbOrder.id)
        // [ADR-026 / A73 S-1] ...and the infra-miss streak (a fill proves the path works again).
        clearInfraMisses(orderInfraMisses, dbOrder.id)
        // [SPRINT-P1B] A fill also clears the pinned-route revert streak (consecutive, not
        // cumulative) so the ops alert only fires on a genuinely stuck route.
        pinnedRouteReverts.delete(dbOrder.id)
        // [ADR-024] ...and the price-quorum skip streak ("reset on success").
        clearQuorumSkips(quorumSkips, dbOrder.id)

        const now = new Date().toISOString()
        const fill = fillWrites() // [ADR-028 §4.7] the two writes below record this fill; no time limit; a failed one is reconciled from the chain

        // [CHORE-KEEPER-RECORD-EXECUTIONS] Advance the parent order's status / exec-count.
        // DCA cycles active⇄active until the final chunk, then 'executed' (UI "N of M" reads
        // orders.dca_executed); limit/stop-loss complete on their single fill.
        if (dbOrder.order_type === "dca") {
          const next = nextOrderStatus(dbOrder)
          const orderPatch = {
            status: next.status,
            dca_executed: next.dca_executed,
            dca_last_exec: now,
            tx_hash: txHash,
            updated_at: now,
            // [FIX-RETRY-CAP-RESTART] A fill resets the persisted ladder (consecutive, not cumulative).
            ...resetRetryStateFields(),
          }
          if (next.complete) orderPatch.executed_at = now
          await fill.patch(legRowFirst(dbOrder, fill, { txHash, receipt, execAddress, nextBestOut: dcaNextBestOut, nextBestSource: dcaNextBestSource }, () => patchFillRow(dbOrder.id, orderPatch)))
        } else {
          // Limit / Stop-Loss: single execution
          await fill.patch(patchFillRow(dbOrder.id, {
            status: "executed",
            executed_at: now,
            tx_hash: txHash,
            updated_at: now,
            ...resetRetryStateFields(),
          }))
        }

        // [CHORE-KEEPER-RECORD-EXECUTIONS] Record ONE order_executions row for this
        // confirmed fill (idempotent, keyed by tx_hash). Per-chunk amount_in/amount_out/fee
        // are decoded from the on-chain OrderExecuted event (authoritative); analytics (#228)
        // values the chunk from the parent order, so no USD is written here. Failures are
        // surfaced, not swallowed (the original silent-400 bug that left the table empty).
        const decoded = decodeOrderExecuted(receipt.logs, execAddress)
        if (!decoded) {
          log(`  WARNING: OrderExecuted event not found in tx ${txHash.slice(0, 10)}... — recording with fallback amounts`)
        }
        // [CHORE-DCA-AGGREGATION-VALUE] Additive, best-effort — dcaNextBestOut/Source are null
        // for non-DCA fills, a single-source quote round, or any quote-fetch failure; either way
        // buildExecutionRow only sets the columns when non-null, so they stay NULL in the row.
        const execRow = buildExecutionRow({
          dbOrder, txHash, receipt, decoded,
          nextBestOut: dcaNextBestOut,
          nextBestSource: dcaNextBestSource,
        })
        const rec = fill.legRec ?? (await fill.record(recordExecutionRow(supabaseFetch, execRow)))
        if (rec.recorded) {
          log(`  Recorded execution #${execRow.execution_number} for order ${dbOrder.id.slice(0, 8)}...`)
        } else if (rec.reason === "duplicate") {
          log(`  Execution for tx ${txHash.slice(0, 10)}... already recorded — skipping`)
        } else {
          console.error(`  Failed to record execution for ${dbOrder.id.slice(0, 8)}...: ${rec.error}`)
        }

        if (!fill.ok()) holdForReconcile(dbOrder, { txHash, kind: RECONCILE_FILL, execAddress, nextBestOut: dcaNextBestOut, nextBestSource: dcaNextBestSource }) // [ADR-028 §4.7]
        pathFilled.add(dbOrder.id) // [ADR-028 §4.5] executed: it leaves the ready list
        executed++
      } else {
        log(`  TX reverted: ${txHash}`)
        // [DCA-OBS] A reverted tx still burned gas — count it as own spend so it
        // is NOT mistaken for an unexplained outflow; and as a failure signal.
        try {
          if (receipt.gasUsed) {
            ownGasSpentWei += receipt.gasUsed * (receipt.effectiveGasPrice || 0n)
          }
        } catch { /* ignore */ }
        consecutiveExecFailures++
        // [chore/dca-resilience] A mined revert (no decodable reason here) is
        // treated as a transient miss: keep the order active and retry a later
        // cycle (backoff), capping at MAX_CYCLE_FAILURES so a persistently
        // reverting tx stops burning gas and fails with no_route_after_retries
        // (+alert) instead of re-sending forever.
        // [ADR-026] Sent and reverted: the chain judged the order ⇒ `order`, counted.
        await handleExecutionFailure(dbOrder, { minedRevert: true }, obsCtx)
      }
    } catch (err) {
      if (sentTxHash !== null) holdForReconcile(dbOrder, { txHash: sentTxHash, kind: RECONCILE_RECEIPT }) // [ADR-028 §4.7] sent, outcome unread: the chain is asked first next cycle (owner answer 4a)
      // [chore/dca-swapfailed] If the revert is SwapFailed(bytes), unwrap the
      // inner DEX-router reason so the log shows WHY the on-chain swap reverted
      // (e.g. allowance/amount mismatch, or an empty revert = order.router does
      // not match the calldata's target router). The unwrapped reason ALSO feeds
      // classifyFailure below so a permanent cause (allowance/balance/nonce) is
      // failed-with-reason immediately rather than retried to the cap.
      let swapReason = null
      // [FIX-P1B-M01] Set ONLY when the revert is one of the executor's OWN market/route errors
      // (InsufficientOutput / PriceConditionNotMet) — never for permanent-cause errors, which are
      // deliberately absent from decodeExecutorMarketRevert's table and must keep falling through
      // to the unchanged failure-ladder classification below.
      let executorErrorName = null
      try {
        const revertData = extractRevertData(err)
        const sf = decodeSwapFailed(revertData)
        if (sf) {
          swapReason = sf.reason
          // dbOrder (loop var) is in catch scope; orderStruct is not (declared in the try).
          const failedRouter = dbOrder.router ?? (dbOrder.order_data || {}).router ?? "?"
          console.error(`  Order ${dbOrder.id.slice(0, 8)}... SwapFailed → ${sf.reason} (router=${failedRouter}, inner=${sf.innerHex})`)
        } else {
          const marketErr = decodeExecutorMarketRevert(revertData)
          if (marketErr) {
            executorErrorName = marketErr.name
            console.error(`  Order ${dbOrder.id.slice(0, 8)}... ${marketErr.name} (executor revert — output below the signed/oracle floor, or the price condition slipped back before the tx landed)`)
          }
        }
      } catch { /* never let diagnostics mask the original error */ }
      console.error(`  Order ${dbOrder.id.slice(0, 8)}... error:`, redactError(err))
      errors++
      // [DCA-OBS] Execution threw (RPC/revert/timeout) — bump the failure signal.
      consecutiveExecFailures++
      stats.totalErrors++
      stats.lastError = { orderId: dbOrder.id, message: redactError(err), at: new Date().toISOString() }

      // ── [SPRINT-P1B / ADR-014 (a)] Pinned-route revert is NOT an order failure ──────────
      // Under option (a) the route is fixed at signing, so a thin/dislocated pool at trigger
      // makes the swap revert. The correct outcome is: leave the order ACTIVE so it can fill
      // on any later cycle within its expiry (for a Limit/TP "did not fill" is acceptable —
      // exactly why Stop-Loss was deferred to v4). Routing this through handleExecutionFailure
      // would mark it 'failed' and permanently kill a still-valid order. We do surface it: a
      // route that keeps reverting is a liveness signal, so ops gets paged at the threshold.
      // [FIX-P1B-M01] Branch on the CLASSIFICATION (SwapFailed OR the executor's own market
      // errors), not on swapReason truthiness alone — swapReason is null for InsufficientOutput
      // (the router call itself succeeded; the executor's OWN post-swap floor check reverted), so
      // gating on it alone let the common triggered-TP dislocation fall through to 'failed'.
      if (dbOrder.order_type !== "dca" && isMarketRevert({ swapReason, executorErrorName })) {
        const prior = pinnedRouteReverts.get(dbOrder.id) || 0
        const consecutiveReverts = prior + 1
        pinnedRouteReverts.set(dbOrder.id, consecutiveReverts)
        const plan = planPinnedRouteRevert({ consecutiveReverts })
        const observedReason = swapReason || executorErrorName
        log(`  Order ${dbOrder.id.slice(0, 8)}... ${plan.reason}`)
        if (plan.alert) {
          try {
            await alertOps(
              {
                kind: "pinned-route-revert",
                id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line
                detail:
                  `Order ${dbOrder.id} (${dbOrder.order_type}) pinned route reverted ` +
                  `${consecutiveReverts}x consecutively: ${observedReason}. The order remains ACTIVE ` +
                  `and will retry until expiry — the pinned pool may be dislocated.`,
              },
              TIER_WARN_THRESHOLD,
            )
          } catch {}
        }
        // Reuse the existing per-order backoff (the cycle's retry-skip reads exactly this map),
        // so a persistently-reverting order doesn't re-estimate gas every poll.
        orderRetries.set(dbOrder.id, { count: consecutiveReverts, lastAttempt: Date.now() })
        await updateOrderStatus(dbOrder.id, "active") // stays fillable
        continue
      }

      // [chore/dca-resilience] Classify transient vs permanent and decide retry
      // (keep active) vs fail-with-specific-reason — replaces the old blunt
      // MAX_RETRIES=3 → 'failed' (no reason), which permanently failed a routable
      // DCA on a single transient miss and masked the real cause.
      // [FIX-RETRY-CAP-RESTART] executorErrorName rides along: a DCA that trips the cap on the
      // executor's own InsufficientOutput (the incident's shape — DCA is excluded from the pinned
      // branch above by construction) is failed as min_output_unreachable, not no-route.
      // [ADR-026] txSent tells the plan whether this is a receipt we could not read (infra) or an
      // attempt that died before any tx (classified by what threw).
      if ((await legUnfundedMiss(dbOrder, { err, swapReason, executorErrorName, txSent: sentTxHash !== null })) !== null) continue // [ADR-028 / goal 167 B] a Split DCA leg short of balance or allowance before any transaction: not failed, not counted, the chunk stays due
      await handleExecutionFailure(dbOrder, { err, swapReason, executorErrorName, txSent: sentTxHash !== null }, obsCtx)
    }
  }

  // [ADR-028 §4.5] The ready list: executed rows and rows that are no longer executable leave it; a row
  // the path tried and did not execute goes to the back; rows it did not reach keep their place.
  scanState.ready.settle({ attempted: pathTook, filled: pathFilled, notReady: pathNotReady, stoppedAt: pathStoppedAt })
  // [goal 150b R4.2] An untrusted order kept its place in the untrusted line while it was ready; once the path filled
  // it or found it no longer executable, it goes to the back (a trusted order is not in that line: nothing happens).
  for (const id of pathTook) if (pathFilled.has(id) || pathNotReady.has(id)) scanState.rotation.sendToBack(id)

  // Update stats
  stats.totalCycles++
  stats.totalExecuted += executed
  stats.totalSkipped += skipped
  stats.lastCycleAt = new Date().toISOString()
  if (executed > 0) stats.lastExecutionAt = new Date().toISOString()

  if (monitor) monitor.onCycleEnd(executed, errors)

  // [DCA-OBS] Cycle-end observability: unexplained-outflow check (subtracting
  // this executor's own gas spend). Non-blocking + fail-safe.
  await endCycleObservability(obsCtx, publicClient, ownGasSpentWei)

  // [fix/unpriced-ack-paths / ADR-024] ONE line per cycle — `chainlink=n defillama=n coingecko=n` — so
  // a silently absent price source (the batched-CoinGecko HTTP 400 of 2026-10-26) shows in pm2 logs.
  // A cycle that asked no DCA token logs nothing here.
  const sourceLine = await quoteCtx.summaryLine()
  if (sourceLine) log(`  ${sourceLine}`)

  // [ADR-028 §4.8 / details B.9] ONE line per cycle with the scan's numbers; /health repeats them.
  reportScan(executed)
  log(`  Cycle done: ${executed} executed, ${skipped} skipped`)
  // [PERF-KEEPER-IDLE-BACKOFF] The count drives the loop's idle/active mode (main's runTick).
  return orders.length
}

// ---- Stats tracking ----------------------------------------------------

const stats = {
  startedAt: new Date().toISOString(),
  totalCycles: 0,
  totalExecuted: 0,
  totalSkipped: 0,
  totalErrors: 0,
  lastCycleAt: null,
  lastExecutionAt: null,
  lastError: null,
  // [fix/executor-alert-masking-rpc-auth] null | "rpc-auth" — and the monitor's state behind it.
  paused: null,
  rpcAuth: null,
  // [ADR-026] misses that were OURS (never counted against an order) and cycles that attempted
  // nothing because the keeper was paused — per process, for /health.
  infraMisses: 0,
  pausedCycles: 0,
  // [ADR-028 §4.6] cycles that ran longer than CYCLE_WATCHDOG_MS (each paged once), and the loop's own
  // state (set in main(): whether a cycle is running now and since when).
  longCycles: 0,
  cycleState: null,
  // [ADR-028 §4.3] untrusted rows this process marked failed / unexecutable_token
  failedUnexecutable: 0,
  // [ADR-028 §4.7] fills recorded from the chain after a failed write or an unreadable receipt, and
  // transactions that still had no receipt after RECONCILE_MAX_CYCLES cycles
  reconciled: 0,
  reconcileUnresolved: 0,
  // [goal 150b R3.5] fills found on the chain for rows a previous process left `executing` (then recorded by reconcile)
  bootReconciled: 0,
  // [goal 150b R5.1, 150c R2-1(b)] non-DCA orders with no usable stored route this process marked route_not_committed
  failedRouteNotCommitted: 0,
  // [ADR-028 §4.8] the last cycle's `scan …` line as numbers (null before the first cycle), and the reads
  // that failed since this process started
  scan: null,
  scanReadErrors: 0,
  // [goal 158 details D.2] the Split DCA numbers of the last cycle and the blocked baskets (null before the first cycle)
  baskets: null,
}

// ---- Health check HTTP server ------------------------------------------

const HEALTH_PORT = parseInt(process.env.HEALTH_PORT || "3001")

function startHealthServer() {
  // [Audit] Health endpoint access token (optional, set in .env.executor)
  const HEALTH_TOKEN = process.env.HEALTH_TOKEN || ""

  const server = createServer(async (req, res) => {
    if (req.url === "/health" || req.url?.startsWith("/health?")) {
      // [Audit B-05] Require auth token if configured
      if (HEALTH_TOKEN) {
        const url = new URL(req.url, `http://localhost:${HEALTH_PORT}`)
        const token = url.searchParams.get("token") || req.headers["x-health-token"]
        if (token !== HEALTH_TOKEN) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Unauthorized" }))
          return
        }
      }

      res.writeHead(200, { "Content-Type": "application/json" })
      // [Audit B-05] Sanitized response -- no executor address or sensitive data
      res.end(JSON.stringify({
        status: "ok",
        chainId: CHAIN_ID,
        // [fix/executor-alert-masking-rpc-auth] "ok" = the process answers; `paused` says whether it
        // can WORK. Additive: `status` keeps its meaning for any existing reader.
        paused: stats.paused,
        rpcAuth: stats.rpcAuth,
        uptime: Math.floor((Date.now() - new Date(stats.startedAt).getTime()) / 1000),
        stats: {
          totalCycles: stats.totalCycles,
          totalExecuted: stats.totalExecuted,
          totalSkipped: stats.totalSkipped,
          totalErrors: stats.totalErrors,
          lastCycleAt: stats.lastCycleAt,
          // [ADR-026] additive: misses that were ours (not counted) / cycles that attempted nothing
          infraMisses: stats.infraMisses,
          pausedCycles: stats.pausedCycles,
          // [ADR-028 §4.6] additive: cycles that passed the 5-minute watchdog; the cycle running now
          longCycles: stats.longCycles,
          cycleRunning: stats.cycleState ? stats.cycleState().running : false,
          cycleStartedAt: stats.cycleState && stats.cycleState().startedAt !== null ? new Date(stats.cycleState().startedAt).toISOString() : null,
          // [ADR-028 §4.8 / details B.9] additive: the last cycle's `scan …` line as numbers, and totals
          scan: stats.scan,
          scanReadErrors: stats.scanReadErrors,
          failedUnexecutable: stats.failedUnexecutable,
          reconciled: stats.reconciled,
          reconcileUnresolved: stats.reconcileUnresolved,
          reconcileHeld: scanState.reconcile.size,
          // [goal 158 details D.2] additive: the Split DCA numbers of the last cycle, the last blocked reason per basket
          baskets: stats.baskets,
        },
      }, null, 2))
    } else if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/plain" })
      res.end("TeraSwap Executor running")
    } else {
      res.writeHead(404)
      res.end("Not found")
    }
  })

  server.listen(HEALTH_PORT, () => {
    log(`Health check: http://localhost:${HEALTH_PORT}/health`)
  })

  server.on("error", (err) => {
    // Port in use -- health check is optional, don't crash
    if (err.code === "EADDRINUSE") {
      log(`Health check port ${HEALTH_PORT} in use -- skipping`)
    }
  })
}

// ---- Boot: RPC auth rejection ------------------------------------------

/**
 * [fix/executor-alert-masking-rpc-auth] Called on every path that is about to refuse the boot. If
 * the cause is an RPC auth/allowlist rejection (chain-verify tags its refusal; any other boot error
 * is classified here) print THE line, record `paused: rpc-auth` on keeper_runtime_config, and send
 * the high-urgency alert — rate-limited across pm2 restarts (rpc-auth.js createBootAlertGate). The
 * boot still exits non-zero afterwards: this only makes the refusal impossible to misread.
 * Never throws.
 * @returns {Promise<boolean>} whether the refusal was an auth rejection
 */
async function reportBootRpcAuth(err) {
  try {
    const signal =
      err?.name === "ChainVerificationError"
        ? (err.rpcAuth ? err.rpcAuthSignal : null)
        : (() => {
            const v = classifyRpcError(err)
            return v.kind === RPC_AUTH ? v.signal : null
          })()
    if (!signal) return false
    console.error(`rpc: AUTH REJECTED chain=${CHAIN_ID} source=RPC_URL — check provider allowlist/key`)
    console.error(`   signal: ${signal} — runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § Changing an RPC key`)
    const nowIso = new Date().toISOString()
    try {
      await publishPausedState({ supabaseFetch, chainId: CHAIN_ID, paused: PAUSED_RPC_AUTH, nowIso, log })
    } catch { /* reporting only */ }
    const gate = createBootAlertGate({ chainId: CHAIN_ID }).check()
    if (gate.send) {
      await alertRpcAuth({ phase: "boot", chainId: CHAIN_ID, source: "RPC_URL", signal, since: nowIso, suppressed: gate.suppressed })
    } else {
      console.error(
        `   (boot auth alert rate-limited: last sent ${gate.lastSentAt}; ${gate.suppressed} boot refusal(s) since — pm2 keeps restarting)`,
      )
    }
    return true
  } catch {
    return false
  }
}

// ---- Entrypoint --------------------------------------------------------

async function main() {
  validateConfig()

  // [FIX-KEEPER-GAS-TIER-BASE] Validate THIS chain's gas tier ordering (mainnet or Base — each
  // keeper instance runs a single CHAIN_ID, so only that chain's config need hold at boot).
  assertTierOrdering(CHAIN_ID)

  console.log("")
  console.log("+===========================================+")
  console.log("|   TeraSwap Order Executor v1.1 (viem)     |")
  console.log("|   Self-hosted keeper (replaces Gelato)     |")
  console.log("+===========================================+")
  console.log("")

  // Create public client for reading chain state
  const publicClient = createPublicClient({
    chain,
    transport: http(RPC_URL),
  })

  // [FIX-KEEPER-BOOT-CHAIN-VERIFICATION] ASK THE CHAIN before doing any work. Everything above is
  // config asserting what an address is; this is the first and only point where the keeper
  // verifies it against reality — the RPC's own chain id, real bytecode at the executor address on
  // THAT chain, and the contract self-identifying via ORDER_TYPEHASH() as the exact Order struct
  // this process encodes calldata for. Runs before the signer, the health server, the event
  // watcher and the first cycle, so a mis-bound keeper never touches an order. Any failure —
  // mismatch, empty code, unreachable RPC, timeout, malformed answer — exits non-zero after a
  // bounded retry; there is deliberately no warn-and-continue branch.
  // [A6-KEEPER-BOOT-GATE-OPTIONAL-V2] Built once, refused-if-empty BEFORE the gate touches the
  // network: a keeper with NEITHER executor address has nothing to verify and nothing to execute
  // against, and must never reach the work loop. verifyChainBinding would also refuse an empty
  // list, but as a generic config error — this is the distinct, named failure that tells the
  // operator exactly which two variables can fix it. (validateConfig enforces the same rule even
  // earlier; this check is the gate's own backstop, so a future validateConfig drift can never
  // hand the gate nothing to verify.)
  const gateContracts = [
    // v2 mirrors the v3 spread below: Arbitrum One has no v2 OrderExecutor, so an ABSENT
    // ORDER_EXECUTOR_ADDRESS skips the entry instead of bricking the boot. A CONFIGURED v2 is
    // still verified fail-closed exactly as before — wrong chain, no code, or a wrong
    // ORDER_TYPEHASH all still exit non-zero.
    ...(CONTRACT_ADDRESS
      ? [
          {
            label: "ORDER_EXECUTOR_ADDRESS (v2)",
            address: CONTRACT_ADDRESS,
            expectedOrderTypehash: EXPECTED_ORDER_TYPEHASH_V2,
          },
        ]
      : []),
    // v3 is optional (unset ⇒ v3 orders are skipped + flagged, see above), but when it IS set
    // the keeper submits fund-moving calldata to it too, so it gets the identical treatment —
    // with the v3 typehash, which also catches a v2/v3 address swap in the env.
    ...(V3_CONTRACT_ADDRESS
      ? [
          {
            label: "ORDER_EXECUTOR_V3_ADDRESS (v3)",
            address: V3_CONTRACT_ADDRESS,
            expectedOrderTypehash: EXPECTED_ORDER_TYPEHASH_V3,
          },
        ]
      : []),
  ]
  if (gateContracts.length === 0) {
    console.error(
      "FATAL: no executor contract configured — set ORDER_EXECUTOR_ADDRESS (v2) and/or " +
        "ORDER_EXECUTOR_V3_ADDRESS (v3). A keeper with neither has nothing to verify or execute. " +
        "Refusing to boot.",
    )
    process.exit(1)
  }
  try {
    await verifyChainBinding({
      provider: createRpcProbe(publicClient),
      chainId: CHAIN_ID,
      contracts: gateContracts,
      log,
    })
  } catch (err) {
    // chain-verify already redacts its refusals (stricter redactUrls); redactError is idempotent on them.
    console.error(redactError(err))
    // Name the RPC by HOST only — an RPC_URL routinely carries the provider API key in its path,
    // and a boot-refusal log is exactly the text an operator pastes into a ticket.
    let rpcHost = "unparseable RPC_URL"
    try {
      rpcHost = new URL(RPC_URL).host
    } catch {}
    console.error(
      `   Refusing to boot: the keeper will not execute orders against an unverified chain/contract ` +
        `binding (CHAIN_ID=${CHAIN_ID}, RPC host=${rpcHost}).`,
    )
    await reportBootRpcAuth(err) // [fix/executor-alert-masking-rpc-auth] same refusal, said loudly if it is auth
    process.exit(1)
  }

  // [C-02/B-01] Use KMS/Vault account if configured, otherwise plaintext key
  const account = await createExecutorAccount()

  // [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] PROVE THE INSTANCE. verifyChainBinding above proved the
  // contract is the right TYPE on the right CHAIN; nothing yet proves this process's key is one that
  // contract accepts — and executeOrder is gated on whitelistedExecutors[msg.sender]. Two keepers on
  // one host, each with its own KMS key, is exactly how the right contract meets the wrong key. Read
  // whitelistedExecutors(<our signer>) on every configured executor; anything but a literal true
  // exits here, before the wallet client, the balance read, the servers and the first cycle.
  try {
    await verifyExecutorWhitelist({
      provider: createRpcProbe(publicClient),
      chainId: CHAIN_ID,
      contracts: gateContracts.map(({ label, address }) => ({ label, address })),
      signer: account.address,
      log,
    })
  } catch (err) {
    console.error(redactError(err))
    console.error(
      `   Refusing to boot: this process's signer ${account.address} is not an executor the configured ` +
        `contract accepts on CHAIN_ID=${CHAIN_ID}. Check KMS_KEY_ID / KMS_REGION name the key whitelisted for ` +
        `THIS chain (docs/DEPLOYMENTS.md § Keeper registry), or execute the pending executor change on-chain.`,
    )
    await reportBootRpcAuth(err)
    process.exit(1)
  }

  // Create wallet client for sending transactions
  const walletClient = createWalletClient({
    account,
    chain,
    transport: http(RPC_URL),
  })

  // [B-02] Flashbots clients for MEV-protected transaction submission
  let flashbotsPublicClient = null
  let flashbotsWalletClient = null
  if (FLASHBOTS_RPC) {
    flashbotsPublicClient = createPublicClient({
      chain,
      transport: http(FLASHBOTS_RPC),
    })
    flashbotsWalletClient = createWalletClient({
      account,
      chain,
      transport: http(FLASHBOTS_RPC),
    })
    // Host only: a 40-char prefix of a keyed relay URL is a partial key. [fix/executor-alert-masking-rpc-auth]
    log(`Flashbots Protect RPC enabled: ${redactUrl(FLASHBOTS_RPC)}`)
  }

  const balance = await publicClient.getBalance({ address: account.address })

  log(`Env file: ${ENV_FILE}`)
  log(`Executor wallet: ${account.address}`)
  log(`Chain: ${CHAIN_ID}`)
  log(`Balance: ${formatEther(balance)} ETH`)
  // [A6-KEEPER-BOOT-GATE-OPTIONAL-V2] Same loud-when-absent style as the v3 line below.
  log(`Contract (v2): ${CONTRACT_ADDRESS || "not configured -- v2 orders will be skipped + flagged"}`)
  // [SPRINT-V3-P2] Loud about v3 state at boot: either the configured address, or an explicit
  // "disabled" so a v3 order silently piling up (skip+flag every cycle) is diagnosable from logs.
  log(`Contract (v3): ${V3_CONTRACT_ADDRESS || "not configured -- v3 orders will be skipped + flagged"}`)
  // [FIX-KEEPER-ETH-USD-FEED-CHAINAWARE] Loud about the resolved aggregator at boot: this feed
  // prices the ETH leg of the DCA oracle-floor reference, so "which address, and why that one"
  // must be diagnosable from the log rather than inferred from the chain id.
  log(
    `ETH/USD feed: ${ETH_USD_FEED ?? "NONE -- Chainlink reads disabled"} ` +
      `[${ETH_USD_FEED_RESOLUTION.source}] ${ETH_USD_FEED_RESOLUTION.reason}`,
  )
  log(`Poll interval: ${POLL_INTERVAL_MS / 1000}s (RPC work every ${IDLE_POLL_INTERVAL_MS / 1000}s while there are no active orders)`)
  log(`Max batch: ${MAX_BATCH}`)
  // [FIX-KEEPER-GAS-TIER-BASE] Log THIS chain's resolved config, not a hardcoded mainnet one.
  const gasTierCfg = getGasTierConfig(CHAIN_ID)
  log(`Gas tiers (chain ${CHAIN_ID}): NORMAL ≤${gasTierCfg.thresholdsGwei.NORMAL}gwei | ELEVATED ≤${gasTierCfg.thresholdsGwei.ELEVATED}gwei | URGENT ≤${gasTierCfg.thresholdsGwei.URGENT}gwei | >URGENT → SKIP`)
  log(`Priority fees (chain ${CHAIN_ID}): NORMAL ${gasTierCfg.priorityFeeGwei.NORMAL}gwei | ELEVATED ${gasTierCfg.priorityFeeGwei.ELEVATED}gwei | URGENT ${gasTierCfg.priorityFeeGwei.URGENT}gwei`)
  console.log("")

  if (balance === 0n) {
    console.warn("WARNING: Executor wallet has 0 ETH -- transactions will fail!")
    console.warn("   Fund the wallet before starting execution.\n")
  }

  // [ADR-024 scope addition 2026-10-11] The no-price (single-source) fill cap THIS instance
  // enforces: DCA_FAIL_OPEN_MAX_USD clamped to the hard ceiling DCA_NO_PRICE_FILL_CAP_MAX_USD —
  // never above it, and LOUD when the env asked for more. Then publish the effective value to
  // keeper_runtime_config so the web app shows the same number. Logged, never fatal: the table is
  // created by the 28b migration and may not exist yet.
  const capResolution = resolveFailOpenMaxUsd()
  if (capResolution.clamped) {
    console.warn(`WARNING: no-price fill cap CLAMPED -- ${capResolution.reason}`)
    log(`  WARNING: no-price fill cap CLAMPED -- ${capResolution.reason}`)
  }
  log(`No-price fill cap: $${capResolution.value} [${capResolution.source}] (ceiling $${DCA_NO_PRICE_FILL_CAP_MAX_USD}; ${capResolution.reason})`)
  try {
    const runtimeRow = buildRuntimeConfigRow({ chainId: CHAIN_ID, noPriceFillCapUsd: capResolution.value, keeperVersion: readKeeperVersion(), nowIso: new Date().toISOString() })
    if (!runtimeRow.ok) log(`  WARNING: keeper_runtime_config row not built (non-fatal): ${runtimeRow.reason}`)
    await publishRuntimeConfig({ supabaseFetch, row: runtimeRow.row, log })
    // [fix/executor-alert-masking-rpc-auth] The gates above just proved the RPC answers: clear a
    // `paused: rpc-auth` left by a previous process (only touches a row that IS paused).
    await publishPausedState({ supabaseFetch, chainId: CHAIN_ID, paused: null, nowIso: new Date().toISOString(), log })
  } catch (err) {
    log(`  WARNING: keeper_runtime_config publish error (non-fatal): ${redactError(err, { max: 120 })}`)
  }
  // [goal 158 details C.3] The basket tables: present, missing (production today) or not confirmed. Never throws.
  await bootBaskets()

  // [fix/executor-alert-masking-rpc-auth] ONE monitor for every RPC outcome this process observes
  // (event watcher, cycle-start balance read, a thrown cycle). Its state is mirrored to stats
  // (/health, /metrics, heartbeat) and to keeper_runtime_config; its alerts are alertRpcAuth.
  rpcAuthMonitor = createRpcAuthMonitor({
    chainId: CHAIN_ID,
    source: "RPC_URL",
    alert: alertRpcAuth,
    log,
    onStateChange: async (s) => {
      stats.paused = s.paused
      stats.rpcAuth = s
      await publishPausedState({ supabaseFetch, chainId: CHAIN_ID, paused: s.paused, nowIso: new Date().toISOString(), log })
    },
  })

  // Start health check server
  startHealthServer()

  // [EX-MON] Start monitoring & alerting
  const monitor = new ExecutorMonitor(stats)
  monitor.startMetricsServer()
  monitor.startHeartbeat()

  // [EX-WATCH] Start on-chain admin event watcher (L-02: monitor FeeCollector too)
  const watchedContracts = []
  // [A6-KEEPER-BOOT-GATE-OPTIONAL-V2] v2 is watched only when configured — an absent address is
  // not a contract to poll logs from, and an empty string would fail every getLogs call.
  if (CONTRACT_ADDRESS) {
    watchedContracts.push({ address: CONTRACT_ADDRESS, label: 'OrderExecutor' })
  }
  if (FEE_COLLECTOR_ADDRESS) {
    watchedContracts.push({ address: FEE_COLLECTOR_ADDRESS, label: 'FeeCollector' })
  }
  // [SPRINT-V3-P2] Admin-event monitoring parity for v3, once configured (timelock queue/execute,
  // pause/unpause, router/oracle-config changes are the same event shapes as v2).
  if (V3_CONTRACT_ADDRESS) {
    watchedContracts.push({ address: V3_CONTRACT_ADDRESS, label: 'OrderExecutorV3' })
  }
  const watcher = startEventWatcher(publicClient, watchedContracts, monitor, rpcAuthMonitor)

  // [PERF-KEEPER-IDLE-BACKOFF] Every POLL_INTERVAL_MS tick runs runTick. ACTIVE (the last cycle
  // found ≥1 order): the tick IS a full cycle — today's behaviour. IDLE (0 orders): the tick is a
  // DB-only probe — the same two Supabase calls a cycle makes, zero RPC — and the full cycle
  // (balance/freeze/ETH-USD reads + the event-watcher poll) runs once every IDLE_POLL_INTERVAL_MS.
  // A probe that finds a row promotes the keeper to a full cycle on that same tick, so a new order
  // is noticed within one POLL_INTERVAL_MS regardless of the idle cadence.
  const cadence = createIdleCadence()

  async function runTick() {
    if (cadence.tick() === "probe") {
      await unlockStaleOrders()
      const probe = await fetchActiveOrders()
      // [goal 158b §3] An idle chain stays capable: the probe tick refreshes the stamp too (one PATCH a minute, no RPC).
      // [goal 158c §1, A118b R2-1] On evidence: while the chain stays idle the tick first makes the basket read when it is
      // due (one GET a minute), and `true` is refreshed only after a recent one answered.
      await basketProbeTick(probe.length === 0)
      if (probe.length === 0) return
      log("  Active order(s) appeared while idle -- running the full cycle now")
    }
    const pausedCyclesBefore = stats.pausedCycles
    const activeOrders = await executeCycle(publicClient, walletClient, null, flashbotsPublicClient, flashbotsWalletClient, monitor)
    // [A71 M-1] A full cycle that did not throw ends the "cycle" origin's auth streak (a probe tick,
    // which makes no RPC call, is not evidence and never gets here). Never throws (rpc-auth.js).
    // [A74 S-11] …unless the cycle took the PAUSED branch (stats.pausedCycles moved): it attempted nothing,
    // so it proves nothing about the "cycle" origin and must not wipe the streak that paused it. The streak
    // ends by a cycle that really ran, or ages out (rpc-auth.js RPC_AUTH_STREAK_TTL_MS, S-10) — no deadlock.
    if (rpcAuthMonitor && stats.pausedCycles === pausedCyclesBefore) await rpcAuthMonitor.onRpcSuccess("cycle")
    cadence.record(activeOrders)
    watcher.setIdle(cadence.isIdle())
    if (cadence.isIdle()) log(`  Idle: next RPC cycle in ${IDLE_POLL_INTERVAL_MS / 1000}s (Supabase probe every ${POLL_INTERVAL_MS / 1000}s)`)
  }

  // [ADR-028 §4.6 / details B.1] ONE cycle at a time. setInterval started a tick every POLL_INTERVAL_MS
  // whether or not the previous one had ended; two overlapping cycles deleted ADR-026 streaks of orders
  // that were still active (audit A88 S-3). The loop schedules the next tick when the previous has ended
  // (same 30 s start-to-start cadence when ticks are short). A tick that passes CYCLE_WATCHDOG_MS pages
  // ops and is NEVER ended: it may be waiting for a transaction it has already sent.
  const cycleLoop = createCycleLoop({
    runTick,
    intervalMs: POLL_INTERVAL_MS,
    onTickError: async (err) => {
      console.error("Cycle error:", redactError(err))
      // [fix/executor-alert-masking-rpc-auth] An auth rejection is alerted once by rpcAuthMonitor.
      // [A71 M-1] The monitor's 5-min "consecutive errors" alert is muted ONLY while it is paused;
      // every other cycle error (transient, or auth below the threshold) still reaches it.
      const verdict = rpcAuthMonitor ? await rpcAuthMonitor.onRpcError("cycle", err) : null
      if (monitor && verdict?.muted !== true) monitor.onCycleError(err)
    },
    onLongCycle: async ({ elapsedMs, reminder }) => {
      const minutes = Math.floor(elapsedMs / 60_000)
      if (reminder === 0) stats.longCycles++
      log(`  WATCHDOG: this cycle has been running for ${minutes} min (limit ${CYCLE_WATCHDOG_MS / 60_000} min) -- not ended; no other cycle starts until it ends`)
      await alertOps(
        {
          kind: "long-cycle",
          detail:
            `A keeper cycle on chain ${CHAIN_ID} has been running for ${minutes} min (limit ${CYCLE_WATCHDOG_MS / 60_000} min). ` +
            `It is not ended (it may be waiting for a transaction it sent) and no other cycle starts until it ends, so no other order is examined meanwhile. ` +
            `Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.`,
        },
        TIER_WARN_THRESHOLD,
      )
    },
  })
  stats.cycleState = () => cycleLoop.state()
  // [goal 150b R3.4] A stop signal waits for the running cycle to end, then exits.
  shutdown.attach(cycleLoop)

  // Run immediately (a throw here is fatal, as before), then one tick after another
  await cycleLoop.runFirst()
  cycleLoop.start()

  log("Executor running. Press Ctrl+C to stop.")
}

// Handle graceful shutdown
// [goal 150b R3.4 / A114 S-1] It used to exit at once, so a stop between a send and its writes left a fill unrecorded.
// The first signal lets the running cycle (and the order in flight) finish, then exits 0; a second one exits at once
// (shutdown.js). ecosystem.config.cjs gives the process 200 s (kill_timeout) before it is killed.
process.on("SIGINT", () => {
  void shutdown.onSignal("SIGINT")
})

process.on("SIGTERM", () => {
  void shutdown.onSignal("SIGTERM")
})

main().catch(async (err) => {
  // The raw error object printed viem's message — URL and key included. Keep the stack frames
  // (redactUrl leaves file:// alone), lose the endpoint path. [fix/executor-alert-masking-rpc-auth]
  console.error("Fatal error:", redactUrl(err?.stack || redactError(err)))
  // e.g. the boot balance read after the gates: an auth rejection there is said as loudly.
  await reportBootRpcAuth(err)
  process.exit(1)
})
