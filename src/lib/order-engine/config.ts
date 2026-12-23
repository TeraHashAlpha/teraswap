/**
 * TeraSwapOrderExecutor v2 — Contract addresses & config
 */

// ── Contract addresses (per-chain) ───────────────────────
// [CHORE-ORDER-EXEC-PREP A] The OrderExecutor is chain-specific, and the same address means
// DIFFERENT contracts on different chains: 0xeFC31ADb…f130 is the OrderExecutor on MAINNET (has
// executeOrder) but a FeeCollector on BASE (swapTokenWithFee, NO executeOrder — different bytecode,
// same address). So the order engine MUST resolve per-chain and FAIL-CLOSED where no real
// OrderExecutor exists, or it would EIP-712-sign / execute / monitor against the wrong contract.
// Add a chain's address here ONLY after a real OrderExecutor is deployed + verified there.
export const ORDER_EXECUTOR_BY_CHAIN: Record<number, `0x${string}` | null> = {
  // Mainnet OrderExecutor (verified: has executeOrder). Env override kept for mainnet upgrades only.
  1: (process.env.NEXT_PUBLIC_ORDER_EXECUTOR_ADDRESS ??
    '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130') as `0x${string}`,
  // Base (8453): OrderExecutor deployed + verified (its own contract with executeOrder — a DIFFERENT
  // deployment from the Base FeeCollector at 0xeFC3…f130). Wired in CHORE-BASE-ORDER-EXECUTOR-WIRE.
  8453: '0x135B339902Ea4E0fB4CF059961dc8856bA1D2598' as `0x${string}`,
}

/** Resolve the OrderExecutor for a chain, or null when none is deployed (caller must fail-closed). */
export function getOrderExecutor(chainId: number): `0x${string}` | null {
  return ORDER_EXECUTOR_BY_CHAIN[chainId] ?? null
}

/**
 * @deprecated Mainnet-only convenience alias = ORDER_EXECUTOR_BY_CHAIN[1]. New / chain-variant code
 * MUST use getOrderExecutor(chainId) and fail-closed on null. Retained only for mainnet-static
 * contexts (the on-chain monitor's mainnet target + tests).
 */
export const ORDER_EXECUTOR_ADDRESS = ORDER_EXECUTOR_BY_CHAIN[1] as `0x${string}`

// ── EIP-712 domain ───────────────────────────────────────
// [H-05] chainId must NOT be `as const` — it's set dynamically from the connected wallet's chain to
// match the contract's deployment chain. [CHORE-ORDER-EXEC-PREP A] verifyingContract is resolved
// per-chain and THROWS when the chain has no OrderExecutor — never sign/verify EIP-712 against a
// non-existent (or wrong-bytecode) executor. Mainnet (chainId 1) result is unchanged.
export function getOrderExecutorDomain(chainId: number) {
  const verifyingContract = getOrderExecutor(chainId)
  if (!verifyingContract) {
    throw new Error(
      `No OrderExecutor deployed on chain ${chainId}: conditional orders are unavailable there`,
    )
  }
  return {
    name: 'TeraSwapOrderExecutor' as const,
    version: '2' as const,
    chainId,
    verifyingContract,
  }
}

// ── v3 executor addresses (per chain) — the RAW env view ─
// [SPRINT-V3-P2] TeraSwapOrderExecutorV3 (ADR-013 §1–§3, audit-approved SHA 954c415) is a
// NEW, separately-deployed contract per chain — v2 is not upgradeable. null = v3 signing is
// DISABLED on that chain and the v2 flow above is completely untouched. "v3 enabled" means an
// EXPLICIT non-null address here, never implied by anything else (never "v2 configured ⇒ v3
// configured").
//
// [INC-2026-08-26-001] This map is ONLY what the environment says. It is NOT the eligibility
// decision — that is ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS below, and a populated slot on a chain
// that is not eligible resolves to null through getOrderExecutorV3, by design. Never read this
// map directly for a signing / execution / API decision; every consumer goes through
// getOrderExecutorV3(chainId). Reads stay static `process.env.NEXT_PUBLIC_*` member accesses
// because Next.js only inlines those into the client bundle (a dynamic process.env[name] would be
// undefined in the browser and silently turn every chain dark).
export const ORDER_EXECUTOR_V3_BY_CHAIN: Record<number, `0x${string}` | null> = {
  1: (process.env.NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS || null) as `0x${string}` | null,
  8453: (process.env.NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE || null) as `0x${string}` | null,
  // [SPRINT-48-ARBITRUM-DCA-PREP] Env slot reserved for Arbitrum One. Populating it is NOT enough
  // to enable v3 there — see ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS. (An earlier comment here asserted
  // "no OrderExecutorV3 is deployed on Arbitrum yet" — a claim about the world on the day it was
  // written, never revalidated; INC-2026-08-26-001. Deployment status lives in docs/DEPLOYMENTS.md.)
  42161: (process.env.NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM || null) as `0x${string}` | null,
}

// Invariant: "no two chains share a verifyingContract" — catches a config typo where the
// same v3 address is pasted for two chains (each chain's domain still includes its own
// chainId, so signatures can't actually cross-execute, but a shared address is a smell that
// almost certainly means the wrong address was configured for one of the chains).
{
  const configured = Object.values(ORDER_EXECUTOR_V3_BY_CHAIN).filter(
    (a): a is `0x${string}` => a !== null,
  )
  const unique = new Set(configured.map(a => a.toLowerCase()))
  if (unique.size !== configured.length) {
    throw new Error('ORDER_EXECUTOR_V3_BY_CHAIN: the same v3 address is configured on two chains')
  }
}

// ── v3 chain eligibility — a CODE decision, never env alone ──────────────────────────────
// [INC-2026-08-26-001] DCA was live and reachable on Arbitrum One (42161) for 22 days
// (2026-08-04 → 2026-08-26) on a chain with no keeper. Nobody decided that: one Vercel env var
// (NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM, scoped All Environments) made
// ORDER_EXECUTOR_V3_BY_CHAIN[42161] non-null, getOrderExecutorV3(42161) went non-null, DCAPanel's
// v3Enabled went true and the DCA tab rendered. Zero orders were created — the only thing in the
// way was a client-side oracle gate failing for an unrelated reason. Protection by accident.
//
// This list is the decision. getOrderExecutorV3(chainId) resolves non-null ONLY when the chain is
// listed here AND its env slot is set. Env keeps the power to DISABLE a chain (unset its var ⇒ null
// — the documented rollback in docs/Runbooks/V3-EXECUTOR-DEPLOY.md §Rollback) and loses the power
// to ENABLE one: enabling is a reviewed, Auditor-gated code change to this list.
//
// To add a chain, ALL of the following must hold, in the same PR that adds the id:
//   1. A TeraSwapOrderExecutorV3 is DEPLOYED + VERIFIED on that chain — the chain's deploy runbook
//      run end to end (Foundry verifier script passed, explorer source-verified) and a row recorded
//      in docs/DEPLOYMENTS.md.
//   2. A keeper instance ACTUALLY POLLS that chain id. The keeper scopes its active-orders query by
//      (status, chain_id) — contracts/order-engine/schema.sql:125 (idx_orders_chain_status /
//      idx_orders_chain_active) and executor.js `orders?status=eq.active&chain_id=eq.${CHAIN_ID}` —
//      so a chain with no keeper ACCEPTS orders nobody executes. executor.js is single-chain
//      (one instance per CHAIN_ID; every keeper runbook configures CHAIN_ID=8453), so a new chain
//      means a new keeper instance, boot-gated by chain-verify.js against that chain's executor.
//   3. Only then: the chain's env slot exists in ORDER_EXECUTOR_V3_BY_CHAIN and its Vercel var is
//      set for Production.
// Removing an id here is the code-level kill-switch; unsetting the env var is the ops-level one.
export const ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS: readonly number[] = [
  // Base (8453): OrderExecutor V3 deployed + verified, LIVE since the 2026-07-21 cutover
  // (docs/DEPLOYMENTS.md, README); the one chain a keeper polls (CHAIN_ID=8453).
  8453,
  // Arbitrum One (42161) [feat/arbitrum-dca-gates]. Against the three criteria above:
  //   1. OrderExecutorV3 at the docs/DEPLOYMENTS.md "OrderExecutor V3 · Arbitrum One" row — byte-proven
  //      (INC-2026-08-26-001 §11.3) and re-read 2026-09-11 on arb1.arbitrum.io/rpc + publicnode:
  //      18,247 B, keccak 0x363faecf…e0426d, ORDER_TYPEHASH() equal to the Base V3's (positive
  //      control), TIMELOCK_DELAY() reverts and ORDER_TYPEHASH() on the Arbitrum FeeCollector
  //      sibling reverts (negative controls); bootstrapped() true, paused() false.
  //   2. Keeper: PR #494 adds the `teraswap-keeper-arbitrum` pm2 app (CHAIN_ID=42161, own env
  //      file/KMS key, boot-gated on whitelistedExecutors(signer)); the DEPLOYMENTS.md keeper-registry
  //      signer reads whitelistedExecutors = true on both RPCs. Whether the process is RUNNING is an
  //      ops fact the repo cannot prove — owner attests at merge (docs/Runbooks/EC2-EXECUTOR-HOST.md
  //      §Second process).
  //   3. Env slot exists below; NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM is set for Production
  //      only at go-live (unset ⇒ null: the ops kill-switch INC §2 already used once).
  // Eligibility is NOT "DCA works": the FIX-DCA-NOFEED-FAIL-CLOSED gate (executor-feed-registry.ts)
  // refuses every DCA whose legs the executor cannot price — tokenUsdFeeds(WETH/USDC) read
  // registered=false on 2026-09-11 (registrations queued on-chain, executable 2026-09-13T14:53Z),
  // so the panel refuses until those execute. Limit/TP stay Base-only (limit-launch.ts).
  42161,
]

/** True when `chainId` may resolve a v3 executor at all — the code-level allowlist above. */
export function isOrderExecutorV3EligibleChain(chainId: number): boolean {
  return ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS.includes(chainId)
}

/**
 * Resolve the OrderExecutorV3 for a chain, or null (fail-closed) when EITHER the chain is not in
 * ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS OR its env slot is unset. This is the single gate every v3
 * consumer goes through (isDcaLive, isLimitLive, DCAPanel's v3Enabled, useOrderEngine,
 * /api/orders, settlement-receipt, resolveSigningExecutor) — a chain that is not eligible is null
 * here no matter what the environment says.
 */
export function getOrderExecutorV3(chainId: number): `0x${string}` | null {
  if (!isOrderExecutorV3EligibleChain(chainId)) return null
  return ORDER_EXECUTOR_V3_BY_CHAIN[chainId] ?? null
}

/**
 * [BUG-DCA-APPROVE-SPENDER-V3] Resolve the executor a caller must trust for a given order, using
 * the EXACT branch the signing path (useOrderEngine confirmOrder) uses: `order.maxSlippageBps !==
 * undefined` ⇒ v3, else v2. This is the SINGLE SOURCE OF TRUTH for "who is the spender/verifying
 * contract for this order" — callers that need to independently resolve the executor (e.g. the
 * pre-sign ERC-20 approval gate) MUST go through this function instead of re-deriving the v2/v3
 * branch themselves, so the approve() spender and the EIP-712 verifyingContract can never diverge
 * by construction. (Divergence bug: the approval flow called getOrderExecutor(chainId) directly —
 * always v2 — while signing correctly branched to v3, so a v3 DCA order's funds were approved to
 * the v2 executor and the v3 executor was left at zero allowance; the keeper then skipped every
 * cycle with "Insufficient allowance".)
 */
export function resolveSigningExecutor(chainId: number, isV3Order: boolean): `0x${string}` | null {
  return isV3Order ? getOrderExecutorV3(chainId) : getOrderExecutor(chainId)
}

/**
 * [SPRINT-V3-P2] v3 EIP-712 domain: version "3" (vs v2's "2"), so a v2 signature can never be
 * replayed against v3 and vice-versa — mirrors the contract's EIP712("TeraSwapOrderExecutor","3")
 * constructor. Throws when v3 has no address on this chain — callers MUST check
 * getOrderExecutorV3(chainId) first and take the v2 path instead (fail-closed while null).
 */
export function getOrderExecutorV3Domain(chainId: number) {
  const verifyingContract = getOrderExecutorV3(chainId)
  if (!verifyingContract) {
    throw new Error(
      `No OrderExecutorV3 deployed on chain ${chainId}: v3 conditional orders are unavailable there`,
    )
  }
  return {
    name: 'TeraSwapOrderExecutor' as const,
    version: '3' as const,
    chainId,
    verifyingContract,
  }
}

/**
 * [feat/arbitrum-dca-gates — third gate] The EIP-712 domain the CancelOrder OWNERSHIP PROOF
 * (CANCEL_ORDER_TYPES below) is signed under by the client (useOrderEngine confirmCancel) and
 * recovered under by PATCH /api/orders/[id]. That proof never reaches a contract: its domain is a
 * per-chain namespace that binds the signature to (chainId, executor), not a call target. So it is
 * resolved per CHAIN, not per order version, by ONE rule shared by both sides:
 *   the chain's v2 executor where one exists (Mainnet, Base — byte-identical to before: the same
 *   getOrderExecutorDomain object, so every deployed client/server pair keeps agreeing),
 *   else the chain's v3 executor (Arbitrum One is v3-only — ORDER_EXECUTOR_BY_CHAIN has no 42161),
 *   else throw — fail-closed: with no executor no order can exist there, so there is nothing to
 *   prove ownership of (callers catch: the API answers 400, the client swallows in
 *   cancelOrderInSupabase).
 * Before this helper the client and the API both hard-coded getOrderExecutorDomain (v2), which
 * throws on Arbitrum: a v3 DCA there could be cancelled on-chain but never marked cancelled in
 * Supabase. The ORDER's executor (approve spender, signing domain, on-chain cancel target) is a
 * different question with a different answer — resolveSigningExecutor, by version — never this.
 */
export function getCancelOrderDomain(chainId: number) {
  if (getOrderExecutor(chainId)) return getOrderExecutorDomain(chainId)
  if (getOrderExecutorV3(chainId)) return getOrderExecutorV3Domain(chainId)
  throw new Error(
    `No OrderExecutor deployed on chain ${chainId}: conditional orders are unavailable there`,
  )
}

// ── EIP-712 cancel-order types [FULL-H-01] ───────────────
// The PATCH /api/orders/[id] cancel endpoint requires a cryptographic
// proof of ownership. The frontend signs this typed-data message and the
// server recovers the signer via recoverTypedDataAddress, comparing it to
// the order owner. Both sides use getCancelOrderDomain(chainId) — the same
// chain binding as order creation (v2's domain where v2 exists, else v3's).
export const CANCEL_ORDER_TYPES = {
  CancelOrder: [
    { name: 'id', type: 'string' },     // Supabase order UUID
    { name: 'action', type: 'string' }, // Always "cancel" — prevents type collision
  ],
} as const

/**
 * [goal 193 A.2] The proof of ownership of POST /api/baskets/[id]/cancel: one signature that cancels a Split DCA basket
 * and its live legs in the database. Signed and recovered under getCancelOrderDomain(chainId), the domain rule of a single
 * order's cancel. Its primary type is its own, so a CancelOrder signature over the same id is not one of these, nor the
 * other way round. `id` is the basket's id exactly as it stands in the URL.
 */
export const CANCEL_BASKET_TYPES = {
  CancelBasket: [
    { name: 'id', type: 'string' },     // baskets.id
    { name: 'action', type: 'string' }, // Always "cancel"
  ],
} as const

// ── Default whitelisted routers ──────────────────────────
// These are the DEX routers whitelisted in the OrderExecutor CONTRACT
// (0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130) — verified on-chain via
// whitelistedRouters(address) (E-1, REVIEW-QUALITY-2026-06-11). Users must
// select one when creating an order; the selection flows into the SIGNED
// order, so this map must mirror the contract exactly.
//
// NOT the same set as the FeeCollector/swap path: the instant-swap fee flow
// routes through Augustus V6 (0x6A000F20005980200259B80c5102003040001068,
// ADR-011), which the OrderExecutor does NOT whitelist. Do not "upgrade" the
// paraswap entry here to V6 — conditional orders would revert until an owner
// whitelist tx landed on the OrderExecutor.
// [H-01] Mainnet only — Sepolia routers removed for production.

type RouterEntry = { address: `0x${string}`; label: string }

const MAINNET_ROUTERS: Record<string, RouterEntry> = {
  '1inch': {
    address: '0x111111125421cA6dc452d289314280a0f8842A65' as `0x${string}`,
    label: '1inch v6',
  },
  '0x': {
    address: '0xDef1C0ded9bec7F1a1670819833240f027b25EfF' as `0x${string}`,
    label: '0x Exchange Proxy',
  },
  paraswap: {
    // Augustus V5 — the address was always V5 and is whitelisted on the
    // OrderExecutor; only the LABEL wrongly said v6 (fixed, E-1).
    address: '0xDEF171Fe48CF0115B1d80b88dc8eAB59176FEe57' as `0x${string}`,
    label: 'Paraswap Augustus v5',
  },
  uniswapV3: {
    // Uniswap V3 protocol's original SwapRouter (not SwapRouter02 — that one
    // is the swap path's router; the OrderExecutor whitelists this one).
    address: '0xE592427A0AEce92De3Edee1F18E0157C05861564' as `0x${string}`,
    label: 'Uniswap V3 SwapRouter',
  },
}

// ── Base (8453) whitelisted routers ──────────────────────
// [chore/dca-router-chainaware] Conditional orders sign `order.router`, and the
// keeper must build calldata for THAT router (executeOrder approves + calls it).
// These are the routers that are BOTH (a) whitelisted on the Base OrderExecutor
// (0x135B339902Ea4E0fB4CF059961dc8856bA1D2598 — verified on-chain via
// whitelistedRouters()) AND (b) serveable by /api/swap (so the keeper can fetch
// matching calldata): Augustus V6 ← source `velora`, SwapRouter02 ← source
// `uniswapv3`. 1inch v6 is also whitelisted on-chain but /api/swap CANNOT build
// 1inch calldata on Base (HTTP 502) — deliberately EXCLUDED so orders never
// commit an unserveable router (the original SwapFailed root cause, PR #225).
const BASE_ROUTERS: Record<string, RouterEntry> = {
  augustusV6: {
    address: '0x6A000F20005980200259B80c5102003040001068' as `0x${string}`,
    label: 'ParaSwap Augustus v6',
  },
  uniswapV3: {
    address: '0x2626664c2603336E57B271c5C0b26F421741e481' as `0x${string}`,
    label: 'Uniswap SwapRouter02',
  },
}

// ── Arbitrum One (42161) whitelisted routers ─────────────
// [feat/arbitrum-dca-gates / ADR-020 (b)] Derived, not typed. On 2026-09-11 every address in the
// swap-path whitelist `chains/routers.ts` ROUTER_WHITELIST_BY_CHAIN[42161] was probed with
// `whitelistedRouters(addr)` on the deployed Arbitrum OrderExecutorV3 (docs/DEPLOYMENTS.md row) on
// TWO RPCs (arb1.arbitrum.io/rpc + arbitrum-one-rpc.publicnode.com; the chain's WETH read `false`
// on both as the negative control, curve read `false` with no code) and intersected with what the
// keeper can actually build calldata for — `contracts/order-engine/executor/swap-route.js`
// ROUTER_SOURCE, the same intersection Base uses. Only two survive both halves:
//   augustusV6  ← source `velora`     whitelisted true/true · served in production on 42161
//                                     (FeeCollector SwapWithFee router=0x6A00…1068, event-derived)
//   uniswapV3   ← source `uniswapv3`  whitelisted true/true · served in production on 42161 (×2)
// Reported, NOT added: 1inch v6 (whitelisted, keeper maps it by its cross-chain address, but
// /api/swap serveability on 42161 is unrecorded and Base excluded it for exactly that — PR #225);
// kyberswap (whitelisted AND served in production, but the keeper has no ROUTER_SOURCE entry for it
// — adding one is a keeper change, out of scope); 0x, cowswap, sushiswap, bebop (whitelisted, no
// keeper source); odos/balancer/openocean (DISABLED_SOURCES). The on-chain surplus stays whitelisted
// on the contract (INC-2026-08-26-001 §11.7.7 / B1) and unreachable from this signing map.
// Same key names as BASE_ROUTERS so CANONICAL_ROUTE_ROUTER_KEY resolves — that does NOT open
// Limit/TP here: isLimitLive pins chainId === LIMIT_TP_CHAIN_ID (8453) and /api/orders refuses
// non-DCA v3 orders off that chain.
const ARBITRUM_ROUTERS: Record<string, RouterEntry> = {
  augustusV6: {
    address: '0x6A000F20005980200259B80c5102003040001068' as `0x${string}`,
    label: 'ParaSwap Augustus v6',
  },
  uniswapV3: {
    address: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45' as `0x${string}`,
    label: 'Uniswap SwapRouter02',
  },
}

// [ADR-020] A chain is present here ONLY when its set has been derived from that chain's DEPLOYED
// executor whitelist (the executor's own Bootstrap / RouterChanged events) AND intersected with
// what /api/swap can actually serve there. Entries are never typed from a runbook, from a sibling
// chain, or from an address that "looks the same everywhere" — a cross-chain address collision is
// a coincidence, not a whitelist. Absence from this map is a decision, and it means "we do not
// know this chain", which fails closed everywhere below.
const ROUTERS_BY_CHAIN: Record<number, Record<string, RouterEntry>> = {
  1: MAINNET_ROUTERS,
  8453: BASE_ROUTERS,
  42161: ARBITRUM_ROUTERS, // [feat/arbitrum-dca-gates] derivation above; ADR-020 table updated
}

// The router-map key whose entry is committed by default at order creation. A chain absent here
// has no default — there is deliberately no cross-chain fallback key (ADR-020).
const DEFAULT_ROUTER_KEY_BY_CHAIN: Record<number, string> = {
  1: '1inch',          // mainnet unchanged
  8453: 'augustusV6',  // Base → Augustus V6 (serveable via /api/swap `velora`)
  42161: 'augustusV6', // Arbitrum → Augustus V6 (same source path the Base keeper fills through)
}

// [ADR-020] The single fail-closed answer for a chain ROUTERS_BY_CHAIN does not know. Frozen and
// shared: a caller cannot mutate it into a non-empty map, and every unknown chain gets the same
// object, so there is exactly one "we don't know this chain" state to reason about.
const NO_ROUTERS = Object.freeze({}) as Record<string, RouterEntry>

/**
 * [ADR-020] The refusal reason every order-creation path shows when the connected chain has no
 * order-engine router set. Exported (and pinned verbatim by tests) so the panels cannot drift
 * apart, and so a reviewer can grep ONE string to find every refusal site.
 */
export const NO_ROUTER_FOR_CHAIN_REASON =
  'Conditional orders are unavailable on this network: no whitelisted router is configured for it.'

/**
 * Get whitelisted routers for a given chainId. [ADR-020 / finding B6] A chain this file does not
 * know gets an EMPTY map, never a sibling chain's. This used to fall back to MAINNET_ROUTERS,
 * which on Arbitrum One (42161) offered mainnet routers the deployed Arbitrum OrderExecutorV3
 * does not whitelist — and made `isWhitelistedRouter` validate against the wrong chain's set into
 * the bargain, so the whole loop agreed with itself and was wrong. Mainnet (1) and Base (8453)
 * are byte-identical to before. [chore/dca-router-chainaware]
 */
export function getWhitelistedRouters(chainId: number): Record<string, RouterEntry> {
  return ROUTERS_BY_CHAIN[chainId] ?? NO_ROUTERS
}

/**
 * Default router for a given chainId (the one order creation commits), or null when this chain
 * has no order-engine router set. [ADR-020] Null is the fail-closed answer and every caller MUST
 * refuse on it — the nullable return type is what makes that a compile error rather than a
 * convention. This previously fell back TWICE (unknown chain ⇒ mainnet map, unknown key ⇒ mainnet
 * '1inch'), so an unknown chain silently committed a mainnet router into a signed order.
 */
export function getDefaultRouter(chainId: number): RouterEntry | null {
  const key = DEFAULT_ROUTER_KEY_BY_CHAIN[chainId]
  if (!key) return null
  return getWhitelistedRouters(chainId)[key] ?? null
}

/**
 * [SPRINT-P1B / ADR-014 option (a)] The router key used for PINNED canonical routes (non-DCA
 * Limit/Take-Profit on v3). Deliberately NOT `getDefaultRouter` — that resolves to Augustus V6 on
 * Base, whose calldata embeds quoted amounts and deadlines and therefore cannot be pinned at
 * signing. Only a canonical Uniswap V3 route is quote-free (see canonical-route.ts).
 */
export const CANONICAL_ROUTE_ROUTER_KEY = 'uniswapV3'

/**
 * Resolve the SwapRouter02 entry a pinned route must commit to, or null when this chain has no
 * canonical router in its whitelisted set.
 *
 * Fail-closed by construction: the entry is looked up FROM the chain's already-whitelisted router
 * map, so this can never widen the whitelist — it can only select a router the executor already
 * accepts. [ADR-020] That construction only holds once the map itself fails closed: while unknown
 * chains fell back to MAINNET_ROUTERS this returned mainnet's SwapRouter for Arbitrum, an address
 * the Arbitrum executor does not whitelist (finding B6). It is now null there, as it always
 * should have been for a chain with no set of its own.
 */
export function getCanonicalRouteRouter(chainId: number): RouterEntry | null {
  const routers = getWhitelistedRouters(chainId)
  return routers[CANONICAL_ROUTE_ROUTER_KEY] ?? null
}

/**
 * True when `router` is a member of this chain's whitelisted set. Used as an assertion before
 * signing a pinned route — never as a way to add a router.
 *
 * [ADR-020] "This chain's" is load-bearing. An unknown chain now has an EMPTY set, so this is
 * false for every address there — including addresses that are genuinely whitelisted on mainnet.
 * Before the fix it validated an unknown chain against the MAINNET map, so it answered true for
 * routers the actual executor would reject, and could never have caught finding B6.
 */
export function isWhitelistedRouter(chainId: number, router: string): boolean {
  const routers = getWhitelistedRouters(chainId)
  return Object.values(routers).some(r => r.address.toLowerCase() === router.toLowerCase())
}

// Legacy export for backward compatibility — the MAINNET set, statically. [ADR-020] Unchanged and
// deliberately NOT chain-aware: it is `ROUTERS_BY_CHAIN[1]` under an old name, pinned by
// src/lib/chains/routers.test.ts against the mainnet executor's on-chain whitelist. Never read it
// as "the routers" for a connected chain — that is getWhitelistedRouters(chainId), which returns
// {} for a chain we do not know.
export const WHITELISTED_ROUTERS = MAINNET_ROUTERS

// ── Chainlink price feeds ────────────────────────────────
type FeedEntry = { address: `0x${string}`; label: string; decimals: number }

const MAINNET_FEEDS: Record<string, FeedEntry> = {
  'ETH/USD':  { address: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', label: 'ETH / USD',  decimals: 8 },
  'BTC/USD':  { address: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c', label: 'BTC / USD',  decimals: 8 },
  'LINK/USD': { address: '0x2c1d072e956AFFC0D435Cb7AC38EF18d24d9127c', label: 'LINK / USD', decimals: 8 },
  'UNI/USD':  { address: '0x553303d460EE0afB37EdFf9bE42922D8FF63220e', label: 'UNI / USD',  decimals: 8 },
  'AAVE/USD': { address: '0x547a514d5e3769680Ce22B2361c10Ea13619e8a9', label: 'AAVE / USD', decimals: 8 },
  'DAI/USD':  { address: '0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9', label: 'DAI / USD',  decimals: 8 },
  'USDC/USD': { address: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6', label: 'USDC / USD', decimals: 8 },
}

// [H-01] Sepolia Chainlink feeds removed for mainnet deployment.

// [ADR-020 shape] The single fail-closed answer for a chain this MAINNET table does not describe.
// Frozen and shared, like NO_ROUTERS above: one "we have no feeds for this chain" object, which a
// caller cannot mutate into a non-empty map.
const NO_FEEDS = Object.freeze({}) as Record<string, FeedEntry>

/**
 * Chainlink feeds for a given chainId — SYMBOL-keyed, and MAINNET IS THE ONLY CHAIN THIS TABLE
 * DESCRIBES.
 *
 * [fix/limit-sltp-chain-aware-price-feed — Auditor H2 on merge 227a7f2] This function used to take
 * `_chainId` and DISCARD it, returning MAINNET_FEEDS for every chain. The signature promised
 * chain-awareness the body did not deliver, which is precisely why the defect survived review: at
 * both call sites `getChainlinkFeeds(chainId)` READS as chain-correct. Limit/TP are Base-only
 * (limit-launch.ts:45), so every Base order signed a MAINNET aggregator into `order.priceFeed` — an
 * address with no code on Base, so `_checkPriceCondition` reverts on Solidity's extcodesize guard
 * (TeraSwapOrderExecutorV3.sol:1117, from the call site at :504) and EVERY fill reverts.
 *
 * The chainId is now load-bearing and the answer is fail-closed: an unknown chain gets NO feeds
 * rather than another chain's. This table is NOT extended per chain — the per-chain,
 * ADDRESS-keyed registry `getChainlinkFeed(token, chainId)` (chains/chainlink-feeds.ts:100) is the
 * single source of truth for every OTHER chain. Growing a second, symbol-keyed per-chain map here
 * is the duplication that bred this bug.
 *
 * [NARROWED — owner's SPLIT decision] On MAINNET this table is still the ONLY feed source the order
 * panels sign from (order-engine/price-feed.ts), exactly as at origin/main. The first cut of this
 * branch resolved mainnet through the address-keyed registry too, which silently widened the
 * mainnet signable set from these 7 symbols to 26 — the registry is the swap READ path's table,
 * guarded there by ADR-018, and nothing on the signing path consults that guard. The 7-symbol set
 * below is pinned by price-feed.test.ts; widening it is a deliberate, rule-#9-verified PR.
 */
export function getChainlinkFeeds(chainId: number): Record<string, FeedEntry> {
  return chainId === 1 ? MAINNET_FEEDS : NO_FEEDS
}

// Legacy export (mainnet default). Named for its key space (symbol, e.g. 'ETH/USD') and its scope
// (mainnet only) — distinct from the address-keyed, multi-chain `CHAINLINK_FEEDS` in
// `lib/constants.ts`, which this is not an alias of and must never be confused with.
export const MAINNET_FEEDS_BY_SYMBOL = MAINNET_FEEDS

// ── Supabase config ──────────────────────────────────────
export const SUPABASE_ORDERS_TABLE = 'orders'
export const SUPABASE_EXECUTIONS_TABLE = 'order_executions'

// ── Order constraints ────────────────────────────────────
export const MAX_EXPIRY_DAYS = 90
export const MAX_ACTIVE_ORDERS = 20
export const ORDER_POLL_INTERVAL_MS = 10_000  // poll Supabase every 10s

// [CHORE-DCA-PRELAUNCH-FIXES] Minimum order amount, in token base units — the SINGLE
// SOURCE OF TRUTH mirroring the on-chain constant
//   TeraSwapOrderExecutor.sol:126  `uint256 public constant MIN_ORDER_AMOUNT = 10_000;`
// (pinned by contracts/order-engine/test-run.js: "MIN_ORDER_AMOUNT is 10000"). Used by the
// client pre-sign guard (useOrderEngine) AND the server create-order API so the client floor
// and the contract floor can't drift. For DCA this applies PER EXECUTION
// (floor(amountIn / dcaTotal)); below it the contract reverts DCAChunkTooSmall / OrderTooSmall.
export const MIN_ORDER_AMOUNT = 10_000n

// ── Presets for expiry ───────────────────────────────────
export const EXPIRY_PRESETS = [
  { label: '1h',  seconds: 3600 },
  { label: '24h', seconds: 86400 },
  { label: '7d',  seconds: 604800 },
  { label: '30d', seconds: 2592000 },
  { label: '90d', seconds: 7776000 },
] as const

// ── DCA interval presets ─────────────────────────────────
// [chore/dca-ux-tweaks] 1h (3600s) added as the first option (server accepts
// dcaInterval ≥ 60s). Prepending shifts indices — DCAPanel's default intervalIdx
// is bumped to keep 1d the default.
export const DCA_INTERVAL_PRESETS = [
  { label: '1h',  seconds: 3600 },
  { label: '4h',  seconds: 14400 },
  { label: '8h',  seconds: 28800 },
  { label: '12h', seconds: 43200 },
  { label: '1d',  seconds: 86400 },
  { label: '3d',  seconds: 259200 },
  { label: '7d',  seconds: 604800 },
] as const

// ── DCA total presets ────────────────────────────────────
// [chore/dca-ux-tweaks] dropped 7 + 14, added 15 + 20. The per-chunk
// MIN_ORDER_AMOUNT floor (DCAPanel) still gates 20/30 on a small total.
export const DCA_TOTAL_PRESETS = [3, 5, 10, 15, 20, 30] as const
