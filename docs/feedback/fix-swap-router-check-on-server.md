# Feedback — fix/swap-router-check-on-server (goal 174)

**Auditor required** (swap-data fund flow: the server's router check, the browser's router check, the pre-swap simulation).
Specification: `~/Desktop/teraswap-architect-pack/goals/174-details.md` (BINDING). Base: origin/main `afc025c0`.

## Evidence (one screen)

1. **Commit 1 (what an honest quote returns today; full generated table under "Commit 1" below).** velora, kyberswap and
   uniswapv3 were built on 1, 8453 and 42161, an ERC-20 sold and native ETH sold each time. Every `tx.to` was **that source's
   primary router on that chain** (on today's list; today's browser check passes). Nothing was outside the list, so the goal did
   not stop. NOT MEASURED: 1inch (no key), 0x (401, no key), CoW (no tx on 1/8453, 404 on 42161), sushiswap 42161 (amount, no
   tx), curve 42161 (null).
2. **The new table** (`src/lib/chains/source-routers.ts`). Each source accepts only its primary on the chain: 12 sources x 3
   chains, one address each. **No address was added** (`EXTRA_SEEN_ROUTERS` is empty: commit 1 saw no second router). It no
   longer accepts any other source's router (11 per source per chain), nor these, which no source may now target (generated):
   ```
   chain 1: today's list 20 addresses (any of them passed for any source); table 12 distinct addresses, one per source (12 sources); no longer any swap target: 8
     - 0x000000000022d473030f116ddee9f6b43ac78ba3 (len 42): Permit2
     - 0x9008d19f58aabd9ed0d60971565aa8510560ab41 (len 42): CoW GPv2Settlement
     - 0x1111111254eeb25477b68fb85ed929f73a960582 (len 42): 1inch AggregationRouter v5 (legacy)
     - 0xdef1c0ded9bec7f1a1670819833240f027b25eff (len 42): 0x Exchange Proxy v1 (mainnet)
     - 0xdef171fe48cf0115b1d80b88dc8eab59176fee57 (len 42): ParaSwap Augustus V5 (legacy)
     - 0x216b4b4ba9f3e719726886d34a177484278bfcae (len 42): ParaSwap Augustus V6.2
     - 0x47f24068932ac49bcbed3ad105af57c6ecdf7459 (len 42): FeeCollector (chain config)
     - 0xc5a350853e4e36b73eb0c24aaa4b8816c9a3579a (len 42): Bebop Balance Manager (BEBOP_BALANCE_MANAGER, constants.ts:132, approval spender)
   chain 8453: today's list 14 addresses (any of them passed for any source); table 12 distinct addresses, one per source (12 sources); no longer any swap target: 2
     - 0x000000000022d473030f116ddee9f6b43ac78ba3 (len 42): Permit2
     - 0xc5a350853e4e36b73eb0c24aaa4b8816c9a3579a (len 42): Bebop Balance Manager (BEBOP_BALANCE_MANAGER, constants.ts:132, approval spender)
   chain 42161: today's list 14 addresses (any of them passed for any source); table 12 distinct addresses, one per source (12 sources); no longer any swap target: 2
     - 0x000000000022d473030f116ddee9f6b43ac78ba3 (len 42): Permit2
     - 0xc5a350853e4e36b73eb0c24aaa4b8816c9a3579a (len 42): Bebop Balance Manager (BEBOP_BALANCE_MANAGER, constants.ts:132, approval spender)
   ```
   On 8453 and 42161 the chain's FeeCollector(s) are on today's list when `NEXT_PUBLIC_{BASE,ARBITRUM}_FEE_COLLECTOR` is set
   (production); they are not swap targets either. A source with no entry ('uniswap', 'teraswap_order_engine': no adapter) has
   an empty set.
3. **Per commit** (file:line; failing-first; mutants: tables below). Commit 2: `source-routers.ts:26-63`, tested by
   `source-routers.test.ts` (on main: suite error, no module). Commit 3: `swap-checks.ts:97-110` (first, before SC-04),
   `api/swap/route.ts:225-232`, `v1/swap/route.ts:357` + `:523-530`; tests `route.router-check.test.ts` x2 (on main 63 + 14
   fail; every control and every (c) passes there). Commit 4: `api.ts:815-833`; tests `use{,Split}Swap.router-and-simulation`
   (b), `swap-validations`, `zerox.v2-execution-path` (fail on main). Commit 5: `swap-simulation-gate.ts:16-42`,
   `useSwap.ts:627-634` + `:803`, `useSplitSwap.ts:395-406`; 10 browser tests fail on main. **23 of 23 mutants killed.**
   **Differentials:** `/api/swap` 761 of 800 seeds byte-identical to main's golden; the other 39 are answers carrying a tx from
   'uniswap' or 'teraswap_order_engine' (no adapter, no router): now 400, pinned by their own test. no-decimals: its three assertions hold unchanged against main's golden (the 671 seeds with server
   decimals byte-identical; the counted classes the same).
   `/api/v1/swap`: 400/400 byte-identical (golden written on main `afc025c0`; the branch's own output has the same sha256,
   `d4275872694daab1…`).
4. **Direct routes:** 0x on every chain (fee-incompatible), plus any source on a chain whose FeeCollector env is unset. CoW is a
   signed order (no simulation, unchanged). **What a person sees** when a direct route's simulation stays inconclusive after one
   retry: v1, the red error line above the button (`SwapBox.tsx:936`) and the "Swap failed" toast; v2, the swap's error state
   (`use-swap-lifecycle.ts:73`). Both say "Simulation unavailable. Swap stopped for safety. Try again.", the review step never
   opens and the wallet is never asked. Neither "proceed with caution" nor "caught a revert" shows. Split: that leg reads
   "Skipped: will NOT be signed. Simulation unavailable. Swap stopped for safety. Try again."; if every leg is skipped, today's
   "No split leg can execute". Fee-routed: unchanged, including the "Simulation unavailable: proceed with caution" text.
5. **Verify.** `caffeinate -i scripts/agent-verify.sh --codeql`, ONE run, on `0880f53e` (the last code commit), `node -v` = v22.23.5
   (Node 22 first on PATH); origin/main fetched just before = `afc025c0` (no merge). Load gate: `LC_ALL=C sysctl -n vm.loadavg`
   field 2 = 4.02, under 10 (awk `$2+0 < 10`, tested first: 15.66 → FAIL, 9.5 → PASS). **RESULT: PASS**: suite 13406 passed,
   0 failed (638 files); lint-delta +0/+0; tsc 0; build ok; v1-css; v1v2-parity 126/0; rpc-budget 36/0; CodeQL head 4 = base 4,
   0 new. Code SHA `0880f53e`; feedback SHA = the docs-only commit on top of it (the push names it). Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...fix/swap-router-check-on-server. NOT verified: see the last sections.

## Owner answers (asked once, 2026-12-15; they supersede the goal text)

1. **v1 chain.** `/api/v1/swap` has no chain field: it quotes, checks and wraps on `CHAIN_ID` (1) only. Answer: v1 passes
   `CHAIN_ID` explicitly to both router checks (chain 1 byte-identical); the "router only on the mainnet list, on Base" request
   is tested through `/api/swap` (chainId 8453), and through v1 a body carrying `chainId: 8453` is shown to be checked on chain 1.
2. **Old fixtures.** `route.test.ts`, `route.decimals.test.ts`, `route.no-decimals.test.ts` and both `/api/swap` differentials
   seed 1inch's `tx.to` as the LEGACY v5 router; v5 does not enter 1inch's set (commit 1 could not observe 1inch). Answer: the
   seeded `tx.to` becomes the source's primary for the chain (CAPITALS below); the differentials keep main's golden and compare
   with main's echoed 200-body `tx.to` replaced by that primary, proven by the changed files passing on origin/main too.
3. **Commit 5 stop.** A direct route still inconclusive after its one retry stops: no 9O walk to the next source (like the
   price guard and the stale-quote refusal).

## Goal checklist

- [x] Worktree `~/ts-worktrees/swap-router-check-on-server` from origin/main `afc025c0`, Node 22 first on PATH, `npm ci` exit 0.
- [x] Spec read first; goal text linted (`scripts/goal-lint.mjs`: OK 3800 bytes).
- [x] 1. Measure, change nothing (`9cf0a260`).
- [x] 2. One table, imported by server and browser, never wider than today (`9cfc7bff`).
- [x] 3. The server refuses: `runSwapChecks` gets `tx.to` + chain; both routes pass them; wrong router = 400 (`39f404ed`).
- [x] 4. The browser uses the same table, single swap and every split leg (`f8fd61a1`).
- [x] 5. A direct route whose simulation stays inconclusive does not go to the wallet (`a17166fc`).
- [x] 6. Docs: the Arbitrum row: **no row, no commit** (the script cannot prove it; see "Commit 6").
- [x] 7. Tests, each failing on origin/main first (`0880f53e`).
- [x] `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit (load gate tested first).
- [x] This file final, pushed, compare link.

## Commit 2 — one table

`src/lib/chains/source-routers.ts` builds `SOURCE_ROUTERS_BY_CHAIN` from `ROUTER_WHITELIST_BY_CHAIN` (the primary per source
per chain) plus `EXTRA_SEEN_ROUTERS`, which is **empty**: commit 1 saw no honest second address, so none is added. Frozen,
lowercase. `getSourceRouters` (own keys only: '__proto__' etc. give the empty set), `isSourceRouter` (a string, a 20-byte hex
address with a lowercase `0x`, in the set). Imported by `swap-checks.ts` (server, both routes) and `api.ts`
`validateRouterAddress` (browser, single swap and split legs). `source-routers.test.ts` proves every entry is on today's
`getRouterWhitelist(chainId)` (and `ROUTER_WHITELIST` on 1), that each set is exactly the primary, and that it is frozen.

Observation, kept as specified ("start from the primary"): CoW's primary is its VaultRelayer (an approval spender, never a
`tx.to`); CoW returns no transaction, so the check never runs for it.

## Commit 3 — the server refuses

`swap-checks.ts:97-110`: when the adapter returned a transaction, `tx.to` is checked FIRST against the source's set on the swap
chain; missing, not an address, or not in the set → 400 `{ error: 'Swap target is not the router for this source', source,
chainId }`, no address in the body, one `console.warn` line `[ROUTER] … ${source} on chain ${chainId}: ${forLog(to, 64)}`. The
selector check, R1, the price check, their order and their answers are unchanged (the differentials). `/api/swap` passes
`tx` and its own chain (`route.ts:225-232`); `/api/v1/swap` passes `tx` with `CHAIN_ID` (`:523-530`) and its existing
`validateRouterAddress` now names `CHAIN_ID` too (`:357`; chain 1 was already its default, so byte-identical).

## Commit 4 — the browser uses the same table

`api.ts:815-833` `validateRouterAddress(txTo, source, chainId)`: same signature, same thrown/returned message; it now tests
`isSourceRouter`. Call sites unchanged: `useSwap.ts:426`, `useSplitSwap.ts:328` (every leg), `v1/swap/route.ts:357`.
**Left on the wider list, named (spender/approval or other checks, not a swap target):** `src/lib/trusted-addresses.ts:19-55`
(the approval spender allowlist: `ROUTER_WHITELIST`, `getRouterWhitelist`); `src/lib/adapters/bebop.ts:150` and
`src/lib/adapters/balancer.ts:83` (their own `getRouterWhitelist` gates; both sources disabled); `fetchApproveSpender`
(`api.ts:718`, approval spender); `/api/orders` (`route.ts:627`, the order-engine's own `isWhitelistedRouter`, a different
list); `ROUTER_WHITELIST` itself is kept (`api.ts:780`).

## Commit 5 — a direct route does not go to the wallet unsimulated

`src/lib/swap-simulation-gate.ts`: `simulateBeforeWallet(tx, routeViaFeeCollector)`. Fee-routed: one simulation, returned as
today. Direct and `simulated: false`: one retry; still `simulated: false` → `stopped`. Single swap (`useSwap.ts:627-634`):
`simulationPassed` back to null, `SimulationUnavailableError` thrown before the pending swap is built, so the error state shows
the message; excluded from the 9O walk (`:803`, owner answer 3). Split (`useSplitSwap.ts:395-406`): the leg is skipped with
the message (`simulated: false`), the other legs go on. A separate module so the existing `vi.mock('@/lib/swap-simulation')`
of every test still reaches the simulation.

## Commit 6 — the Arbitrum row: not added

`scripts/verify-deployed-sources.mjs` has no Arbitrum support: its `RPCS` has chains 1 and 8453 only and its `TARGETS` only
`chainId: 1` and `chainId: 8453` (0 occurrences of `42161`, 0 of "Arbitrum"). It cannot prove the FeeCollector on 42161, so
no row was written by hand and there is no commit 6. `docs/security/DEPLOYED-SOURCES.md` is unchanged.

## Commit 7 — tests

New: `src/lib/chains/source-routers.test.ts`; `src/app/api/swap/route.router-check.test.ts` and
`src/app/api/v1/swap/route.router-check.test.ts` (real handlers; only the vendor answer and infrastructure stubbed; for every
executable source on each chain: own router 200 in any letter case, (a) no-list router, (b) another source's router on the
list, (c) recipient changed → R1 as today, (d) missing/null/empty/number/object/short/long/no-0x/not-hex/padded `tx.to`; the
router check runs first even with a bad selector or recipient; Base with a mainnet-only router; uniswapv3's Base router on 1;
v1 body `chainId: 8453` checked on 1; no tx → not checked); `src/app/api/v1/swap/route.differential.test.ts` + golden;
`src/hooks/useSwap.router-and-simulation.test.ts`, `src/hooks/useSplitSwap.router-and-simulation.test.ts`. Addresses in
tests come from the tables or are derived (`keccak256` of a label); none typed.

**Changed expectations (CAPITALS in each file):**
- `route.test.ts`, `route.decimals.test.ts`, `route.no-decimals.test.ts`: THE SEEDED `tx.to` WAS 1INCH V5 (LEGACY), NOW
  1INCH'S PRIMARY FROM THE TABLE; every expectation unchanged.
- `route.differential.test.ts`: THE SEED IS THE SOURCE'S PRIMARY ON THE REQUEST'S CHAIN (no new random draw); MAIN'S 200-BODY
  `tx.to` IS REPLACED BY IT IN THE COMPARISON; THE 39 SEEDS OF SOURCES WITH NO ROUTER ARE COMPARED BY A NEW TEST (400) INSTEAD;
  both counts pinned (761 / 39).
- `route.no-decimals.differential.test.ts`: THE SEED IS 1INCH'S PRIMARY ON THE SEED'S CHAIN; MAIN'S 200-BODY `tx.to` REPLACED.
- `v1/swap/route.test.ts`: VELORA'S ANSWER CARRIED 1INCH'S ROUTER; NOW VELORA'S.
- `swap-validations.test.ts`: THE FEECOLLECTOR WAS ACCEPTED AS 'cowswap''S ROUTER; NOW REFUSED FOR EVERY SOURCE.
- `zerox.v2-execution-path.test.ts`: THE 0x V1 EXCHANGE PROXY WAS ACCEPTED AS 0x'S `tx.to`; NOW REFUSED (it stays on the list).
- `useSwap.test.ts` P209: THE TWO FAIL-OPEN TESTS RAN DIRECT; THEY NOW RUN FEE-ROUTED (a direct one now stops).

**Failing first.** Every new and changed test file was copied into a detached worktree of origin/main `afc025c0` (the
`node_modules` of this worktree linked in) and run with Node v22.23.5:

| test file | on origin/main afc025c0 | on the branch |
|---|---|---|
| `src/app/api/swap/route.decimals.test.ts` | 9 passed, 0 failed | all pass |
| `src/app/api/swap/route.differential.test.ts` | 2 passed, 1 failed | all pass |
| `src/app/api/swap/route.no-decimals.differential.test.ts` | 3 passed, 0 failed | all pass |
| `src/app/api/swap/route.no-decimals.test.ts` | 5 passed, 0 failed | all pass |
| `src/app/api/swap/route.router-check.test.ts` | 43 passed, 63 failed | all pass |
| `src/app/api/swap/route.test.ts` | 53 passed, 0 failed | all pass |
| `src/app/api/v1/swap/route.differential.test.ts` | 2 passed, 0 failed | all pass |
| `src/app/api/v1/swap/route.router-check.test.ts` | 9 passed, 14 failed | all pass |
| `src/app/api/v1/swap/route.test.ts` | 38 passed, 0 failed | all pass |
| `src/hooks/__tests__/swap-validations.test.ts` | 45 passed, 1 failed | all pass |
| `src/hooks/useSplitSwap.router-and-simulation.test.ts` | 2 passed, 4 failed | all pass |
| `src/hooks/useSwap.router-and-simulation.test.ts` | 3 passed, 6 failed | all pass |
| `src/hooks/useSwap.test.ts` | 75 passed, 0 failed | all pass |
| `src/lib/adapters/zerox.v2-execution-path.test.ts` | 11 passed, 1 failed | all pass |
| `src/lib/chains/source-routers.test.ts` | suite error: Cannot find module './source-routers' imported from src/lib/chains/source-routers.test.ts | all pass |

On main, every new-behaviour test fails and every control passes, including each (c) and the fee-routed cases. The changed
fixture files and both `/api/swap` differentials pass on main as well, which proves that their golden and their expectations
still describe main. One test failed on main for the wrong reason (a queued simulation answer from the previous test, which
`clearAllMocks` keeps). The browser files now reset that mock; the numbers above are after the fix.

**Mutants** (planted one at a time in that probe worktree, moved to `0880f53e` and clean; the named tests run, the file restored
byte for byte; the probe was removed before the verify):

| mutant | commit | planted | result | tests failed |
|---|---|---|---|---|
| M1 | 3 | runSwapChecks: the router check removed (`src/lib/swap-checks.ts`) | killed | 78 |
| M2 | 3 | runSwapChecks: the router check moved after SC-04 and R1 (`src/lib/swap-checks.ts`) | killed | 2 |
| M3 | 3 | runSwapChecks: the router check reads chain 1 whatever the swap chain (`src/lib/swap-checks.ts`) | killed | 6 |
| M4 | 3 | /api/swap does not pass tx to runSwapChecks (`src/app/api/swap/route.ts`) | killed | 64 |
| M5 | 3 | /api/v1/swap does not pass tx to runSwapChecks (`src/app/api/v1/swap/route.ts`) | killed | 14 |
| M6 | 3 | /api/v1/swap existing router check on chain 8453 instead of CHAIN_ID (`src/app/api/v1/swap/route.ts`) | killed | 3 |
| M7 | 4 | validateRouterAddress accepts any source's router on the chain (today's behaviour) (`src/lib/api.ts`) | killed | 2 |
| M8 | 2 | the table gains an address on no list (`src/lib/chains/source-routers.ts`) | killed | 2 |
| M9 | 2 | isSourceRouter accepts every source's router on the chain (`src/lib/chains/source-routers.ts`) | killed | 22 |
| M10 | 2 | isSourceRouter without the address shape check (`src/lib/chains/source-routers.ts`) | killed | 1 |
| M11 | 2 | getSourceRouters reads inherited keys (no own-property guard) (`src/lib/chains/source-routers.ts`) | killed | 1 |
| M12 | 5 | no retry: a direct inconclusive simulation stops at once (`src/lib/swap-simulation-gate.ts`) | killed | 7 |
| M13 | 5 | the retry and the stop apply to fee-routed swaps too (`src/lib/swap-simulation-gate.ts`) | killed | 2 |
| M14 | 5 | still inconclusive after the retry: proceeds (fail-open) (`src/lib/swap-simulation-gate.ts`) | killed | 5 |
| M15 | 5 | useSwap: the stop is walked to the next source (`src/hooks/useSwap.ts`) | killed | 1 |
| M16 | 5 | useSwap: simulationPassed not cleared on a stop (`src/hooks/useSwap.ts`) | killed | 1 |
| M17 | 5 | useSplitSwap: a stopped leg is not skipped (`src/hooks/useSplitSwap.ts`) | killed | 2 |
| M18 | 5 | the stop message changed (`src/lib/swap-simulation-gate.ts`) | killed | 5 |
| M19 | 7 | (c) teeth: /api/swap's R1 refusal removed (`src/app/api/swap/route.ts`) | killed | 21 |
| M20 | 7 | (c) teeth: /api/v1/swap's R1 refusal removed (`src/app/api/v1/swap/route.ts`) | killed | 5 |
| M21 | 7 | differential teeth: /api/swap 200 Cache-Control changed (`src/app/api/swap/route.ts`) | killed | 1 |
| M22 | 7 | differential teeth: /api/swap 200 oraclePriceIn changed (`src/app/api/swap/route.ts`) | killed | 3 |
| M23 | 7 | differential teeth: /api/v1/swap meta.routedVia changed (`src/app/api/v1/swap/route.ts`) | killed | 1 |

## Commit 1 — measurement (change nothing)

**Method.** A scratch script (outside the repo) imported the repo's own adapters (`ADAPTER_REGISTRY`) and called
`adapter.fetchSwapData` directly — no route, no stub — for every source that is not in `DISABLED_SOURCES` and that
`isExecutableSource(source, chainId)` lets settle, on chains 1, 8453 and 42161, with two pairs each (USDC sold for WETH,
1000 USDC; native ETH sold for USDC, 0.5 ETH). Request shape = what `useSwap` sends: a FeeCollector-routed source is built with
`from` = the chain's FeeCollector and `recipient` = the user, at the net amount (−10 bps); a direct one with `from` = the user.
The user is a script-derived address with no history (`keccak256("teraswap-goal-174-measure")`, last 20 bytes). The Base and
Arbitrum FeeCollectors (`NEXT_PUBLIC_BASE_FEE_COLLECTOR` / `NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR`, unset in the worktree) were
extracted by `awk` from `docs/DEPLOYMENTS.md` rows 22 and 27 (len 42 each), so "browser sends" is production's routing.
`tx.to`, its length and its place on today's lists were computed by the script (`ROUTER_WHITELIST_BY_CHAIN` primary;
`ROUTER_WHITELIST` on 1, `getRouterWhitelist(chainId)` elsewhere; `validateRouterAddress` = today's browser check). The table
below is generated from the script's log, not typed.

**Keys (names only).** `ONEINCH_API_KEY`: unset → 1inch "API key not configured". `ZEROX_API_KEY`: unset → 0x answered 401.
No `RPC_URL*` set → the server's public default RPCs. Run 2026-12-15T19:15:09Z; second pass 19:15:40Z (uniswapv3 on chain 1
with `RPC_URL_1` = a second public RPC, after the first pass's public default answered "no pool found"; sushiswap's answer shape).

| source | chain | pair | browser sends | `tx.to` (len) | where on today's list | browser check today |
|---|---|---|---|---|---|---|
| 1inch | 1 | ERC-20 sold (USDC->WETH) | FeeCollector | error: 1inch API key not configured | - | - |
| 1inch | 1 | native sold (ETH->USDC) | FeeCollector | error: 1inch API key not configured | - | - |
| 0x | 1 | ERC-20 sold (USDC->WETH) | direct | error: 0x swap 401 | - | - |
| 0x | 1 | native sold (ETH->USDC) | direct | error: 0x swap 401 | - | - |
| velora | 1 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x6a000f20005980200259b80c5102003040001068` (42) | primary | passes |
| velora | 1 | native sold (ETH->USDC) | FeeCollector | `0x6a000f20005980200259b80c5102003040001068` (42) | primary | passes |
| kyberswap | 1 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (42) | primary | passes |
| kyberswap | 1 | native sold (ETH->USDC) | FeeCollector | `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (42) | primary | passes |
| cowswap | 1 | ERC-20 sold (USDC->WETH) | signed order (no tx) | no tx (signature-only / no calldata) | - | - |
| cowswap | 1 | native sold (ETH->USDC) | signed order (no tx) | no tx (signature-only / no calldata) | - | - |
| uniswapv3 | 1 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` (42) · 1st pass: error: Uniswap V3: no pool found for this pair | primary | passes |
| uniswapv3 | 1 | native sold (ETH->USDC) | FeeCollector | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` (42) · 1st pass: error: Uniswap V3: no pool found for this pair | primary | passes |
| 1inch | 8453 | ERC-20 sold (USDC->WETH) | FeeCollector | error: 1inch API key not configured | - | - |
| 1inch | 8453 | native sold (ETH->USDC) | FeeCollector | error: 1inch API key not configured | - | - |
| 0x | 8453 | ERC-20 sold (USDC->WETH) | direct | error: 0x swap 401 | - | - |
| 0x | 8453 | native sold (ETH->USDC) | direct | error: 0x swap 401 | - | - |
| velora | 8453 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x6a000f20005980200259b80c5102003040001068` (42) | primary | passes |
| velora | 8453 | native sold (ETH->USDC) | FeeCollector | `0x6a000f20005980200259b80c5102003040001068` (42) | primary | passes |
| kyberswap | 8453 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (42) | primary | passes |
| kyberswap | 8453 | native sold (ETH->USDC) | FeeCollector | `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (42) | primary | passes |
| cowswap | 8453 | ERC-20 sold (USDC->WETH) | signed order (no tx) | no tx (signature-only / no calldata) | - | - |
| cowswap | 8453 | native sold (ETH->USDC) | signed order (no tx) | no tx (signature-only / no calldata) | - | - |
| uniswapv3 | 8453 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x2626664c2603336E57B271c5C0b26F421741e481` (42) | primary | passes |
| uniswapv3 | 8453 | native sold (ETH->USDC) | FeeCollector | `0x2626664c2603336E57B271c5C0b26F421741e481` (42) | primary | passes |
| 1inch | 42161 | ERC-20 sold (USDC->WETH) | FeeCollector | error: 1inch API key not configured | - | - |
| 1inch | 42161 | native sold (ETH->USDC) | FeeCollector | error: 1inch API key not configured | - | - |
| 0x | 42161 | ERC-20 sold (USDC->WETH) | direct | error: 0x swap 401 | - | - |
| 0x | 42161 | native sold (ETH->USDC) | direct | error: 0x swap 401 | - | - |
| velora | 42161 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x6a000f20005980200259b80c5102003040001068` (42) | primary | passes |
| velora | 42161 | native sold (ETH->USDC) | FeeCollector | `0x6a000f20005980200259b80c5102003040001068` (42) | primary | passes |
| kyberswap | 42161 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (42) | primary | passes |
| kyberswap | 42161 | native sold (ETH->USDC) | FeeCollector | `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (42) | primary | passes |
| cowswap | 42161 | ERC-20 sold (USDC->WETH) | signed order (no tx) | error: CoW quote 404: quote failed | - | - |
| cowswap | 42161 | native sold (ETH->USDC) | signed order (no tx) | error: CoW quote 404: quote failed | - | - |
| uniswapv3 | 42161 | ERC-20 sold (USDC->WETH) | FeeCollector | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` (42) | primary | passes |
| uniswapv3 | 42161 | native sold (ETH->USDC) | FeeCollector | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` (42) | primary | passes |
| sushiswap | 42161 | ERC-20 sold (USDC->WETH) | FeeCollector | answered (toAmount present), no tx · 1st pass: no tx (signature-only / no calldata) | - | - |
| sushiswap | 42161 | native sold (ETH->USDC) | FeeCollector | answered (toAmount present), no tx · 1st pass: no tx (signature-only / no calldata) | - | - |
| curve | 42161 | ERC-20 sold (USDC->WETH) | FeeCollector | adapter returned null (no answer) | - | - |
| curve | 42161 | native sold (ETH->USDC) | FeeCollector | adapter returned null (no answer) | - | - |

**Reading.** Every `tx.to` an honest build returned is that source's PRIMARY router on that chain (velora and kyberswap on all
three chains, uniswapv3 on all three). No honest `tx.to` is outside today's list, so the goal does not stop at commit 1. No source
was seen returning a second address, so commit 2 adds none. NOT MEASURED (say so, do not guess): 1inch and 0x on every chain (no
key); CoW returns no transaction (1, 8453) or no quote (42161, 404); sushiswap on 42161 answered an amount but no transaction
(no `routeProcessorArgs`); curve on 42161 returns null (the adapter is mainnet-only). Direct routes (no contract of ours in the
path): **0x** on every chain (and CoW, which is a signed order, not a transaction). Every other executable source is wrapped by
the FeeCollector on all three chains (`usesFeeCollector` true with the production FeeCollector env).

## Verify runs

Run 1 of 1 (2026-12-15, ~20:04–20:15Z), `caffeinate -i scripts/agent-verify.sh --codeql` on `0880f53e`, `node -v` v22.23.5.
Gate self-test (the same awk, fed a line with 15.66, then 9.5, as field 2): 15.66 → FAIL (exit 1, wanted 1); 9.5 → PASS (exit 0,
wanted 0). Live: `{ 4.28 5.06 5.90 }` at 20:03:40Z; the run's own gate printed PASS 4.02 just before it started.

```
=== EVIDENCE ===
branch: fix/swap-router-check-on-server @ 0880f53e (base origin/main @ afc025c0)
suite:       PASS 13406 tests passed, 0 failed, 638 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1340 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      SKIP not requested (--keeper)
diff --stat origin/main...HEAD:
 docs/feedback/fix-swap-router-check-on-server.md        | 111 +++++++++++++++++
 src/app/api/swap/route.decimals.test.ts                 |  11 +-
 src/app/api/swap/route.differential.test.ts             |  60 +++++++++-
 src/app/api/swap/route.no-decimals.differential.test.ts |  24 +++-
 src/app/api/swap/route.no-decimals.test.ts              |   5 +-
 src/app/api/swap/route.router-check.test.ts             | 231 ++++++++++++++++++++++++++++++++++++
 src/app/api/swap/route.test.ts                          |  10 +-
 src/app/api/swap/route.ts                               |   2 +
 src/app/api/v1/swap/route.differential.golden.json      |   1 +
 src/app/api/v1/swap/route.differential.test.ts          | 224 ++++++++++++++++++++++++++++++++++
 src/app/api/v1/swap/route.router-check.test.ts          | 169 ++++++++++++++++++++++++++
 src/app/api/v1/swap/route.test.ts                       |   4 +
 src/app/api/v1/swap/route.ts                            |   8 +-
 src/hooks/__tests__/swap-validations.test.ts            |  18 ++-
 src/hooks/useSplitSwap.router-and-simulation.test.ts    | 172 +++++++++++++++++++++++++++
 src/hooks/useSplitSwap.ts                               |  17 ++-
 src/hooks/useSwap.router-and-simulation.test.ts         | 178 +++++++++++++++++++++++++++
 src/hooks/useSwap.test.ts                               |  11 +-
 src/hooks/useSwap.ts                                    |  14 ++-
 src/lib/adapters/zerox.v2-execution-path.test.ts        |  14 ++-
 src/lib/api.ts                                          |  22 ++--
 src/lib/chains/source-routers.test.ts                   | 108 +++++++++++++++++
 src/lib/chains/source-routers.ts                        |  63 ++++++++++
 src/lib/swap-checks.ts                                  |  29 ++++-
 src/lib/swap-simulation-gate.ts                         |  42 +++++++
 25 files changed, 1508 insertions(+), 40 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/swap-router-check-on-server
RESULT: PASS
=== END EVIDENCE ===
```

## NOT verified

- 1inch and 0x live `tx.to` (no `ONEINCH_API_KEY` / `ZEROX_API_KEY` here): their set is the primary only (1inch
  AggregationRouterV6; 0x AllowanceHolder, which `zerox.v2-execution-path.test.ts` pins as the v2 adapter's `tx.to` from a
  fixture). If production ever answers with another address for them, that swap is now refused (400) until the owner adds it.
- No UI render test or browser run of the stop message in v1 `SwapBox` / v2: it flows through the existing `errorMessage` →
  error display path (`SwapBox.tsx:936`, `use-swap-lifecycle.ts:73`) that the price guard and the stale-quote refusal use; the
  hook tests pin the state that path reads.
- Base and Arbitrum FeeCollector env is unset in this worktree: fee-routed vs direct on 8453/42161 is production's routing
  only in the commit 1 measurement (FeeCollector addresses taken from `docs/DEPLOYMENTS.md` rows 22 and 27); the tests set the
  routing through mocks.
- The FeeCollector row for Arbitrum in `docs/security/DEPLOYED-SOURCES.md` (commit 6): the script has no Arbitrum support.
- The keeper (`executor.js:2445`) is out of scope (accepted in the spec). No production, no transaction, no key. CI not polled.

## Further reads (beyond the goal's list)

- `src/lib/swap-fallback.ts` (that a thrown build error walks to the next source: owner answer 3).
- `src/lib/adapters/*.ts` `fetchSwapData`, `src/lib/adapters/index.ts` (commit 1: which key each adapter reads, where `tx.to`
  comes from; `ADAPTER_REGISTRY`).
- `src/lib/chains/registry.ts`, `types.ts`, `uniswap-v3.ts`, `clients.ts`, `activation.ts` (token addresses, FeeCollector env,
  RPC choice, the activation exports the router-check test must keep).
- `docs/DEPLOYMENTS.md` rows 22/27 (FeeCollector per chain, extracted by `awk`).
- `src/lib/constants.ts` (`DISABLED_SOURCES`, `FEE_INCOMPATIBLE_SOURCES`, `BEBOP_BALANCE_MANAGER`), `src/lib/calldata-recipient.ts`
  (`validateCallDataRecipientAsync`: R1 without an RPC for a non-exec selector), `src/lib/route-limits.ts`
  (`verifyApiKeyLimited`), `src/lib/order-engine/config.ts:415` (the orders route's own router list).
- `src/ui/v2/swap/lifecycle/use-swap-lifecycle.ts` (v2 reads the hook's `errorMessage`), `vitest.config.ts` (jsdom per file).
- `src/app/api/swap/route*.test.ts`, `src/app/api/v1/swap/route.test.ts`, `src/hooks/useSwap.test.ts`, `useSplitSwap.test.ts`,
  `src/hooks/__tests__/swap-validations.test.ts`, `src/lib/adapters/zerox.v2-execution-path.test.ts`, the two goldens.
