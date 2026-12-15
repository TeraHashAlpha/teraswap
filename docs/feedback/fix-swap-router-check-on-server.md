# Feedback — fix/swap-router-check-on-server (goal 174)

**Auditor required** (swap-data fund flow: the server's router check, the browser's router check, the pre-swap simulation).
Specification: `~/Desktop/teraswap-architect-pack/goals/174-details.md` (BINDING). Base: origin/main `afc025c0`.

## Evidence (one screen)

_Filled in by the last commit of this branch._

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
- [x] 1. Measure, change nothing (this commit).
- [ ] 2. One table, imported by server and browser, never wider than today.
- [ ] 3. The server refuses (`runSwapChecks` gets `tx.to` + chain; both routes pass them; wrong router = 400).
- [ ] 4. The browser uses the same table (single swap and every split leg).
- [ ] 5. A direct route whose simulation stays inconclusive does not go to the wallet.
- [ ] 6. Docs: the Arbitrum row, only what the script proves.
- [ ] 7. Tests, each failing on origin/main first.
- [ ] `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit (load gate tested first).
- [ ] This file final, pushed, compare link.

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

## Further reads (beyond the goal's list)

- `src/lib/swap-fallback.ts` (to see that a thrown build error walks to the next source — owner answer 3).
- `src/lib/adapters/*.ts` `fetchSwapData` (commit 1: which key each adapter reads, where `tx.to` comes from).
- `src/lib/chains/registry.ts`, `types.ts`, `uniswap-v3.ts`, `clients.ts` (token addresses, FeeCollector env, RPC choice).
- `docs/DEPLOYMENTS.md` rows 22/27 (FeeCollector per chain, extracted by `awk`).
- `src/app/api/swap/route*.test.ts`, `src/app/api/v1/swap/route.test.ts`, `src/hooks/useSwap.test.ts`, `useSplitSwap.test.ts`.
