# feat/dca-feed-batch-2026-12 — FEEDBACK (no PR, NO tx, no key; open as Draft, **Auditor required**)
Goal 160 (owner decision 2026-12-09): register VVV, cbXRP and SOL in the Base OrderExecutorV3 `0x686b…60a0`, each as a named
exception of the batch tool. Specification: `teraswap-architect-pack/goals/160-details.md` (BINDING). Branch off origin/main `6b48d036`.

## Checklist
- [x] Commit 1: premise check per token (details §1), this file (`4a011150`)
- [x] Owner answers to the premise differences (asked once, below)
- [x] Commit 2: named exceptions in the batch tool (§2) + A79 S-2 and S-3 (§3), tests fail first on origin/main
- [ ] Commit 3: the batch run 2026-12 and the config (§4)
- [ ] Commit 4: behaviour changes before / after the execute (§5), runbook "Exceptions" paragraph
- [ ] `scripts/agent-verify.sh --codeql` on the last code commit (Node 22, load gate), result here, docs-only commit, push

## 1 Premise (2026-12-09, read-only)
Sources: `https://mainnet.base.org` at block **68189897** (2026-12-09T14:59:15Z) and `https://base-rpc.publicnode.com` at block
**68189918** (14:59:19Z), both chainId 8453, equal on every value below; Chainlink directory
`https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json` (202 entries, read 14:58Z); our catalog
`src/config/generated/token-catalog.8453.json` at origin/main; executor parsed from `docs/DEPLOYMENTS.md`. Every address below was read
from one of those, none typed. Probe scripts: scratchpad only (eth_call / eth_getCode / eth_getStorageAt).

| | VVV | cbXRP | SOL |
|---|---|---|---|
| Token (catalog) | `0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf` "Venice Token", 18 dp, verified | `0xcb585250f852C6c6bf90434AB21A00f02833a4af` "Coinbase Wrapped XRP", 6 dp, verified | `0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82` "Base Bridged SOL (Base)", 9 dp, verified |
| On-chain token | code 2968 B; `name()` "Venice Token", `decimals()` 18 | code 1550 B; "Coinbase Wrapped XRP", 6; supply 164,528,218.9 | code 82 B (proxy); `name()` "Solana", 9; supply 367,695.82 |
| `tokenUsdFeeds(token)` on `0x686b…60a0` | unregistered (both RPCs) | unregistered | unregistered |
| Feed named in details | VVV / USD `0xaABc55Ca55D70B034e4daA2551A224239890282F` | XRP / USD `0xF35059FB4471333F81E4F39fA40260FF53Dc340b` | SOL / USD `0xDa5Fd22F9382e57534fEdA4fF544878aa1cf401f` |
| Directory entry of that feed | `vvv-usd`, ens `vvv-usd`, plain, **category "new"**, heartbeat 86400, 18 dp, **no secondary (SVR) proxy**, no other VVV entry | `xrp-usd-shared-svr`, ens null, **`svrDisplayLabel` "Compound SVR"**, secondary `0x2938…FF05`, low, 86400 | `sol-usd-shared-svr`, ens null, **"Compound SVR"**, secondary `0xB221…67b0`, low, 86400 |
| Live read of that feed | "VVV / USD", **decimals 18**, answer 23.682986, round age 320 s | "XRP / USD", 8, 0.83136446, 301 s | "SOL / USD", 8, 63.10018397, 584 s |
| ENS-named proxy of the pair | the same (`vvv-usd`) | **`0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34`** = `secondaryProxyAddress` of `xrp-usd-shared-svr-2`, `secondaryProxyEns` **"xrp-usd"**, label "Shared SVR"; "XRP / USD", 8, 0.83147428, 299 s | **`0x975043adBb80fc32276CbF9Bbcfd4A601a12462D`** = secondary of `sol-usd-shared-svr-2`, `secondaryProxyEns` **"sol-usd"**, "Shared SVR"; "SOL / USD", 8, 62.95365914, 595 s |
| Own feed of the wrapped token | n/a | CBXRP / USD `0xEEe1…9160` (`cbxrp-usd`, plain, **high**, `dex_state_price`): 0.83008615, 327 s; vs XRP / USD **0.154 %** (0xF350) / **0.167 %** (0x9f0C) | n/a |
| Issuer | n/a | Coinbase's own pages (help.coinbase.com "loan backup" and coinbase.com/campaigns/wrapped-assets) list this address per search-engine snippets; **a direct fetch of both returns HTTP 403, so I could not read the issuer page myself**. CoinDesk and Phantom token pages list the same address. On-chain: same FiatToken role set as Coinbase's cbBTC (`owner`, `masterMinter`, `pauser`, `blacklister`; block 68190385), different holders: shape, not proof | Base's own docs, "Contract Addresses / Base Mainnet": `"SOL": "0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82"` next to `"Bridge": "0x3eff…5188"` (https://docs.base.org/base-chain/network-information/base-solana-bridge.md, fetched; the page's sample code also shows `0xC5b9…85AD` as "SOL on Base", outside the Mainnet block) |
| Liquidity on Base (DexScreener `api.dexscreener.com/token-pairs/v1/base/<token>`, 2026-12-09 ~15:00Z) | deepest Aerodrome VVV/WETH `0x0178…A5Ce` **$6.44 M**; 30 pairs $14.8 M; 24 h vol $7.2 M | deepest Uniswap v3 cbXRP/RLUSD `0x2Db4…0066` **$1.66 M**; 30 pairs $2.79 M; 24 h vol $4.0 M | deepest PancakeSwap SOL/WETH `0xab07…0670` **$0.78 M**; 30 pairs $2.21 M; 24 h vol $15.0 M |

### Why two SOL / USD (and two XRP / USD) entries
Neither has a plain (ENS-named, no secondary) entry on Base: every SOL / USD and XRP / USD entry is a shared-SVR one. They are two
different aggregators (SOL: `0x4315…3243` and `0x57B8…4AD9`, answers 0.23 % apart), told apart by `svrDisplayLabel`:
`-shared-svr` is **"Compound SVR"** (the details file's two addresses are its `proxyAddress`), `-shared-svr-2` is **"Shared SVR"** and its
`secondaryProxyAddress` carries the pair's canonical ENS name (`sol-usd`, `xrp-usd`). In each entry `proxyAddress` and
`secondaryProxyAddress` read the same aggregator (same answer and `updatedAt` at the block above; only the phase in `roundId` differs).
Precedent: Base WETH (phase 0, registered on-chain) uses `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70`, the `secondaryProxyAddress` of
`eth-usd-shared-svr-2` with `secondaryProxyEns` "eth-usd". The tool's `isPlainProxy` (`batch-lib.ts:75-79`) refuses every one of these.

### VVV: who reads an 18-decimal feed
- **Contract, DCA floor: scales by the stored decimals.** `executeTokenUsdFeed` reads `decimals()` and accepts 8 or 18
  (`TeraSwapOrderExecutorV3.sol:1006-1007`), stores it (`:1013-1019`); `_readFeedUsd` returns `cfg.feedDecimals` (`:1060`);
  `_fairValueOut` normalises `p × 10^(18 − dec)` (`:1088-1089`). `queueTokenUsdFeed` takes no decimals (`:962-984`).
- **Swap validation, server:** `chainlink.ts:385` divides by the ON-CHAIN `decimals()`; the identity gate requires it to equal the row's
  `decimals` through `FEED_EXPECTATIONS` (`chainlink-feeds.ts:609-610`). **Client:** `useChainlinkPrice.ts:418` by on-chain decimals.
  `/api/swap` and `/api/swap-price-tier` go through `chainlink.ts`. `price-monitor.ts:99-100` on-chain decimals.
- **`dca-floor-tier.ts`, `executor-feed-registry.ts`:** read registration status only, no answer.
- **Keeper:** `price-sources.js` v3-registry path uses `tokenUsdFeeds().feedDecimals`, the Chainlink mirror uses the entry's `decimals`
  (row value), both divide at `:344`. The fixed 8 at `:325` and `executor.js:1791` are ETH / USD only; `executor.js:2489` is a log line.
- **Monitor:** no feed reads (`src/app/api/monitor/*`, `api/health`, `workers/monitor-tick-cron`, daily-health-report).
- **Limit / SL-TP trigger: ASSUMES 8.** `price-feed.ts:41-44` makes every enabled Base row a signable trigger feed; the contract compares
  the RAW answer with `targetPrice` (`TeraSwapOrderExecutorV3.sol:1134-1141`, struct comment `:99` "8 decimals"); the app writes and reads
  `targetPrice` at 8 dp in seven places: `LimitOrderPanel.tsx:443, 919`, `ConditionalOrderPanel.tsx:346, 866`, `OrderReviewModal.tsx:108`,
  `OrderDashboard.tsx:247`, `ui/v2/orders/orders-model.ts:77`. A VVV take-profit signed at 8 dp against an 18-dp answer is met at
  once (ABOVE) or never (BELOW). Today no enabled feed has decimals ≠ 8 (18-dp rows MOG, JITOSOL, HOME are disabled), so this has never
  been reachable. Giving those seven sites the row's decimals is not a small change (v1 and v2 signing and display).

### Differences from the details file
1. **cbXRP and SOL: the named feeds are the "Compound SVR" proxies**, refused by the tool's plain-proxy rule; no §2 exception kind
   allows them. The ENS-named proxies are the "Shared SVR" secondaries above (same shape as WETH's registered feed).
2. **VVV: the Limit / SL-TP trigger path assumes 8 decimals** (seven sites) and cannot take the row's decimals in a small change.
   Details §1: VVV is then not registered without the owner's word.
3. **SOL is already in our catalog** (`token-catalog.8453.json` at origin/main, sources curated, coingecko, oneinch, defillama): no catalog
   commit is needed.
4. VVV category is "new" as assumed; it has no SVR proxy. cbXRP vs XRP within 2 % today. All three unregistered.

## Owner answers (asked once, 2026-12-09; they supersede the goal text)
1. **cbXRP and SOL: "ENS-named proxies".** A fourth named exception kind, `ensSecondaryProxy`, for these two symbols only: the tool
   takes the directory's `secondaryProxyAddress` whose `secondaryProxyEns` is the named ENS (`xrp-usd`, `sol-usd`). Addresses come from
   the directory, none typed; every other symbol keeps the plain-proxy rule. This replaces the details file's two Compound SVR addresses.
2. **VVV: "Register, no 18-dp triggers".** Register VVV; one guarded line in `resolveOrderPriceFeed` keeps a feed whose declared decimals
   are not 8 out of the Limit / SL-TP trigger set, with a test. VVV keeps the DCA floor and swap validation; Limit / TP on VVV shows no feed.

## 2 The tool: named exceptions, A79 S-2, A79 S-3 (commit 2)
- **One mechanism**: the config's `exceptions` list, each entry exactly `{ chain, symbol, token, kind, value, reason, decidedBy: "owner",
  decidedOn }`, kinds `category`, `underlyingFeed`, `feedDecimals` and (owner answer 1) `ensSecondaryProxy` (`batch-lib.ts`, header).
  An exception applies to one symbol on one chain, is refused when its token is not the row's, and an entry no row uses fails the whole
  batch. `underlyingFeed` reads the wrapped token's own feed (the one plain directory entry whose base asset is the symbol) on both RPCs
  and refuses beyond 2 % (inclusive), never registering it. `lib.ts` (plan.ts / verify.ts) accepts a non-low/medium tier, decimals ≠ 8
  or a `feedAsset` only with the matching exception in the CURRENT config (`rowExceptionProblems`).
- **Strictness without an entry, proven on the recorded fixtures** (`batch-exceptions.test.ts`, "the list empty"): VVV
  `directory category "new" is not low or medium` + `directory feed decimals 18 is not 8 (a feedDecimals exception is needed)`;
  cbXRP `the directory has no "cbXRP / USD" feed on this chain`; SOL `"SOL / USD": 0 plain proxies among 2 directory entries`.
- **TIGHTER FOR EVERY SYMBOL (new rule, not an exception): a directory feed whose decimals are not 8 is now refused without a
  `feedDecimals` exception.** Before, the tool took any directory decimals. It affects no enabled row (all are 8); the disabled 18-dp
  rows MOG, JITOSOL, HOME would now need the exception. The details file assumed this rule already existed ("the usual feed shape").
- **A79 S-2** (`batch-lib.ts`, `selectBatch`): an existing row is held to the directory's base asset too (case ignored only there:
  row cbETH, directory CBETH); a created row keeps the exact join. **A79 S-3**: a phase-2 row is a batch row only if the replay of its
  recorded fixture (`__fixtures__/batch-<label>/`, `meta.json` added to batch-2026-11) produces it byte for byte (`isBatchRow`,
  `lib.ts`); `buildContext` refuses when any label has no fixture or two, a fixture has no rows, or a replay differs (`provenanceProblems`).
  `inPlanScope` now takes the chain (`plan.ts`, `verify.ts`, `plan.pipe.test.ts` call it as `inPlanScope(chainId)`; no expectation changed).
- **Fail first on origin/main** (tests written before the code): `batch-exceptions.test.ts` 37 of 39 failed (the two that passed are
  the strictness checks "an exception applies to its chain only" and "...its symbol only", which must hold on both), the two S-2 tests failed
  (`expected '' to be 'directory base asset "LINK" of "LINK …'`: origin/main switched AERO on with LINK's feed); `batch-provenance.test.ts`
  failed at collection, and origin/main's own `lib.ts` answered `isBatchRow=true inPlanScope=true` for DEGEN switched on by hand with
  labels 2026-11, 2026-10 and 2027-01. After the code: `scripts/dca-feeds/` 6 files, 136 tests, 0 failed; `tsc --noEmit` 0; eslint 0.
- Fixtures `__fixtures__/exceptions-2026-12/` were recorded by a scratch script (not committed) that calls the same `fetchDirectory`,
  `readFeedReading`, `readTokenDecimals` as `batch.ts`, at block 68196919 on both RPCs, 2026-12-09T15:22Z; `config.before.json` is
  origin/main's config plus the five exceptions, whose token addresses were taken from the catalog by symbol.

## Further reads (beyond the goal's list)
`contracts/order-engine/TeraSwapOrderExecutorV3.sol` (`_checkPriceCondition`, struct `Order`), `src/lib/chainlink.ts`,
`src/hooks/useChainlinkPrice.ts`, `src/lib/order-engine/price-feed.ts`, `LimitOrderPanel.tsx`, `ConditionalOrderPanel.tsx`,
`OrderReviewModal.tsx`, `OrderDashboard.tsx`, `ui/v2/orders/orders-model.ts`, keeper `executor.js` (targetPrice uses), the Base docs page
above, DexScreener's API; one read-only recon subagent for the decimals sweep (its claims spot-checked at `chainlink.ts:385`,
`useChainlinkPrice.ts:418`, `price-sources.js:298-344`, `price-feed.ts:41-44`).
