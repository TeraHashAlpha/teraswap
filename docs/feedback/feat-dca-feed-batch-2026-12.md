# feat/dca-feed-batch-2026-12 — FEEDBACK (no PR, NO tx, no key; open as Draft, **Auditor required**)
Goal 160 (owner decision 2026-12-09): register VVV, cbXRP and SOL in the Base OrderExecutorV3 `0x686b…60a0`, each as a named
exception of the batch tool. Specification: `teraswap-architect-pack/goals/160-details.md` (BINDING). Branch off origin/main `6b48d036`.

> **Round 3 (goal 160c, owner decision 2026-12-10): this batch registers VVV ONLY.** cbXRP left it, as SOL did in round 2. See "Round 3" below.

## READ FIRST: IN EFFECT FROM THE MERGE'S DEPLOY (~~VVV, cbXRP; SOL LEFT THE BATCH IN ROUND 2~~ **[Round 3] VVV ONLY**)
> **Round 3 corrections (goal 160c, after A119b).** cbXRP left the batch (owner decision 2026-12-10): nothing below applies to cbXRP. It keeps
> today's behaviour, as on origin/main: no Chainlink feed, no trigger feed, no registry floor. Its items are struck, not deleted. "The three" (round 1)
> and "VVV and cbXRP" (round 2) now mean VVV.
>
> **Round 2 corrections (goal 160b, after A119).** The struck text is round 1's, kept as written. (a) SOL left the batch (owner decision
> 2026-12-09): "the three" below now means VVV and cbXRP, and nothing below applies to SOL. (b) Runbook §9.c now says queue, execute and
> verify from the branch, THEN merge (A119 S-2). Items 1 to 4 therefore start at the merge, after the execute, and the window of the
> next paragraph no longer opens. (c) Item 4 is corrected in place: cbXRP is now on the Standard proxy. (d) §1's sentence that the two
> proxies of a Shared SVR entry answer the same is corrected there (A119 S-1).

~~Runbook §9.c merges (deploys) before the queue, so the mirror is live for at least the delay (172 800 s) and up to the 7-day grace while
the executor does not know the three tokens. In that window:~~ **[Round 2]** With the §9.c order, from the merge's deploy:
1. **SWAP (v1 + v2): A SWAP TOUCHING ONE OF THE THREE IS HARD-BLOCKED AT ANY SIZE WHILE ITS FEED CANNOT BE READ OR VERIFIED** (read
   failure, round older than 129 600 s, description or decimals mismatch; `price-gate.ts:62-64`, `useChainlinkPrice.ts:131, 151`). Today it
   passes with the "No Chainlink oracle" warning below $10 000. The same as batch 2026-11 for its seven.
2. ~~**A cbXRP SWAP IS CHECKED AGAINST XRP / USD: FROM 2 % APART THE SCREEN SAYS IT "DEVIATES ... FROM MARKET PRICE (CHAINLINK). POSSIBLE PRICE
   MANIPULATION OR LOW LIQUIDITY", FROM 3 % TO 25 % IT ASKS CONSENT, ABOVE 25 % IT BLOCKS** (`chainlink.ts:105-127`, `price-gate.ts:70-76`,
   `constants.ts:306, 492-493`). The cause can be cbXRP's own discount or premium to XRP (0.22 % in the recorded fixture, 15:22Z). This one is
   not cured by the execute: it lasts as long as cbXRP's row prices it on XRP / USD.~~ **[Round 3] Does not apply: cbXRP left the batch.**
3. **DCA CREATION (v1 + v2): THE SAME FEED FAILURE BLOCKS CREATING A DCA WITH ONE OF THE THREE, AND DEFILLAMA MAY NOT SUBSTITUTE**
   (`DCAPanel.tsx:533-549`, `ui/v2/dca/use-dca-form.ts:186-190`). ~~From the deploy a cbXRP DCA's SIGNED minimum is priced on XRP / USD
   (fair value x (1 - 300 bps) by default, `types.ts:63`); before, on DefiLlama's cbXRP price.~~ **[Round 3]** The struck sentence does not
   apply: cbXRP left the batch. From the deploy a VVV DCA's signed minimum is priced on VVV / USD by the same rule.
4. ~~**LIMIT / TAKE-PROFIT (v1, where `NEXT_PUBLIC_LIMIT_ENABLED=true`): cbXRP AND SOL BECOME TRIGGER FEEDS, JUDGED BY THE CONTRACT WITH 300 s
   STALENESS** (`TeraSwapOrderExecutorV3.sol:133, 1121-1125`; no Base feed has an `oracleConfigs` entry, batch 2026-11) **SO ON THESE 24 h FEEDS
   AN ORDER FILLS ONLY WITHIN 5 MIN OF A ROUND, AND A cbXRP TRIGGER FIRES ON XRP'S PRICE.** VVV never becomes one (owner answer 2: an 18-decimal
   feed is not a trigger, `price-feed.ts`). Not cured by the execute either (`tokenUsdFeeds` is not `oracleConfigs`).~~
   ~~**[Round 2] LIMIT / TAKE-PROFIT (v1, where `NEXT_PUBLIC_LIMIT_ENABLED=true`): cbXRP BECOMES A TRIGGER FEED, JUDGED BY THE CONTRACT WITH
   300 s STALENESS** (`TeraSwapOrderExecutorV3.sol:133, 1121-1125`; no Base feed has an `oracleConfigs` entry) **SO A cbXRP ORDER CAN FILL
   ONLY WHILE THE LATEST XRP / USD ROUND IS AT MOST 300 s OLD, AND IT FIRES ON XRP'S PRICE.** Through the Standard proxy the row now holds,
   a round counts from the moment it lands, so the window is 0 s to 300 s after each round. Round 1 did not say this: through its SVR
   proxy a public round showed only after the aggregator's 30 s cutoff, so the window was 30 s to 300 s. The window is not once a day:
   XRP / USD rounds also land on price deviation, not only on the 86 400 s heartbeat. Rounds 4099 and 4100 landed 1 861 s apart on
   2026-12-09 (Round 2, evidence 1).~~ VVV never becomes a trigger feed (owner answer 2: an 18-decimal feed is not a trigger,
   `price-feed.ts`). SOL left the batch. ~~The execute does not cure this either (`tokenUsdFeeds` is not `oracleConfigs`). It starts at the
   merge.~~ **[Round 3] cbXRP left the batch, so this batch adds NO trigger feed.**

**Order of operations that removes the window (items 1 and 3):** after the Auditor's 0C/0H, queue the three FROM THIS BRANCH
(`plan.ts --chain base` on the branch prints the calldata of evidence 2), wait the delay, execute, run `verify.ts --chain base` on the branch,
and only then merge; redeploy the keeper after the merge. The reverse window (executed, not merged) is harmless and stricter: the DCA tier is
already `onchain-feed` (it reads the chain), the trust class counts the three as untrusted until the file names them (`trust-class.ts:16-18`),
and the keeper reads them through `tokenUsdFeeds` with no redeploy. ~~Items 2 and 4 come with the mirror whatever the order: no code fix here.
For item 2, pricing cbXRP's swaps on its own `CBXRP / USD` feed would be a separate change, and that feed's directory category is `high`.~~
**[Round 2]** This order is now runbook §9.c (A119 S-2), and it applies to ~~two tokens (VVV, cbXRP)~~ **[Round 3] one token (VVV)**.
`plan.ts --chain base` on the branch prints ~~round 2's calldata (Round 2, evidence 2)~~ **[Round 3]** one queue call (Round 3, evidence 2).

## Checklist
- [x] Commit 1: premise check per token (details §1), this file (`4a011150`)
- [x] Owner answers to the premise differences (asked once, below)
- [x] Commit 2: named exceptions in the batch tool (§2) + A79 S-2 and S-3 (§3), tests fail first on origin/main
- [x] Commit 3: the batch run 2026-12 and the config (§4)
- [x] Commit 4: behaviour changes before / after the execute (§5), runbook "Exceptions" paragraph
- [x] `scripts/agent-verify.sh --codeql` on the last code commit (Node 22, load gate), result here, docs-only commit, push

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
`secondaryProxyAddress` read the same aggregator ~~(same answer and `updatedAt` at the block above; only the phase in `roundId` differs)~~.
**[Round 2 correction, A119 S-1: the two proxies do NOT always answer the same.]** They read one aggregator, Chainlink's DualAggregator.
Through its SVR (secondary) proxy, a public round shows only after `s_cutoffTime` (30 s), and for those 30 s that proxy still answers the
previous round. At the round-1 block both proxies showed one round only because the latest round was more than 30 s old. Measured in
round 2: `0x9f0C…6D34` (SVR) answered round 4099 at age 1 866 s while `0x281F…2e3b` (Standard) answered round 4100 at age 5 s, at the
same block (Round 2, evidence 1).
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

## 3 The batch run 2026-12 and the config (commit 3)
The five exceptions were added to `src/config/dca-feed-registrations.json` as its last key (the file then equalled the fixture's
`config.before.json` byte for byte), then the real run, stdout to a temp file, then `mv` (runbook):
`node --no-warnings scripts/dca-feeds/batch.ts --chain base --batch 2026-12 --symbols VVV,cbXRP,SOL` at 2026-12-09T15:31:52Z, exit 0:
```
== Base (8453) batch 2026-12: directory https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json (202 entries), 2 RPCs ==
symbol   status   token                                        feed                                         description    category heartbeat maxStaleness age(s)
VVV      create   0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf   0xaABc55Ca55D70B034e4daA2551A224239890282F   VVV / USD      new      86400     90000        534      EXCEPTIONS: category=new, feedDecimals=18
cbXRP    create   0xcb585250f852C6c6bf90434AB21A00f02833a4af   0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34   XRP / USD      low      86400     90000        1414     EXCEPTIONS: underlyingFeed=XRP / USD, ensSecondaryProxy=xrp-usd
SOL      create   0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82   0x975043adBb80fc32276CbF9Bbcfd4A601a12462D   SOL / USD      low      86400     90000        1019     EXCEPTIONS: ensSecondaryProxy=sol-usd
batch: 3 row(s) switched on; review the diff, then run plan.ts --chain base
```
The fixture `__fixtures__/exceptions-2026-12/` became `__fixtures__/batch-2026-12/` with `meta.json`
`{ chainId 8453, batch "2026-12", date "2026-12-09", symbols [VVV, cbXRP, SOL] }`; its replay produces the three committed rows byte
for byte (the `buildContext` sentinel and `batch-provenance.test.ts` both replay it, as for 2026-11, whose fixture was also recorded
beside its run: `batch.ts` does not write its inputs).

### Evidence 2: `node --no-warnings scripts/dca-feeds/plan.ts --chain base` (2026-12-09T15:39:49Z, exit 0)
```
== Base (8453) executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0 admin 0x9A387f681a7674F10d255f5b2651EBc4c672C73C (EOA, no external timelock) delay 172800s grace 604800s ==
symbol   action   current feed                                 target feed                                  status
USDC     replace  0x7e860098F58bBFC8648a4311b374B1D669a2bc6B   0x7e860098F58bBFC8648a4311b374B1D669a2bc6B   unchanged (skipped)
AERO     register 0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0   0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0   unchanged (skipped)
COMP     register 0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428   0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428   unchanged (skipped)
EURC     register 0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250   0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250   unchanged (skipped)
MORPHO   register 0xe95e258bb6615d47515Fc849f8542dA651f12bF6   0xe95e258bb6615d47515Fc849f8542dA651f12bF6   unchanged (skipped)
USDT     register 0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9   0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9   unchanged (skipped)
VIRTUAL  register 0xEaf310161c9eF7c813A14f8FEF6Fb271434019F7   0xEaf310161c9eF7c813A14f8FEF6Fb271434019F7   unchanged (skipped)
YFI      register 0xD40e758b5eC80820B68DFC302fc5Ce1239083548   0xD40e758b5eC80820B68DFC302fc5Ce1239083548   unchanged (skipped)
ZRO      register 0xdc31a4CCfCA039BeC6222e20BE7770E12581bfEB   0xdc31a4CCfCA039BeC6222e20BE7770E12581bfEB   unchanged (skipped)
cbBTC    register 0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D   0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D   unchanged (skipped)
cbETH    register 0xd7818272B9e248357d13057AAb0B417aF31E817d   0xd7818272B9e248357d13057AAb0B417aF31E817d   unchanged (skipped)
AAVE     register 0x3d6774EF702A10b20FCa8Ed40FC022f7E4938e07   0x3d6774EF702A10b20FCa8Ed40FC022f7E4938e07   unchanged (skipped)
LINK     register 0x17CAb8FE31E32f08326e5E27412894e49B0f9D65   0x17CAb8FE31E32f08326e5E27412894e49B0f9D65   unchanged (skipped)
USDS     register 0x2330aaE3bca5F05169d5f4597964D44522F62930   0x2330aaE3bca5F05169d5f4597964D44522F62930   unchanged (skipped)
VVV      register (unregistered)                               0xaABc55Ca55D70B034e4daA2551A224239890282F   plan
cbXRP    register (unregistered)                               0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34   plan
SOL      register (unregistered)                               0x975043adBb80fc32276CbF9Bbcfd4A601a12462D   plan
summary: 3 register, 0 replace, 0 BLOCKED, 14 unchanged (skipped)
```
Exactly three `register`, zero BLOCKED, every older row `unchanged`. The queue calldata (`queueTokenUsdFeed(token, feed, tokenDecimals,
maxStaleness)`, selector `0x05a1ce8a`) carries tokenDecimals 0x12 / 0x06 / 0x09 and maxStaleness 0x15f90 (90000) for the three; the
executor reads the feed's own `decimals()` at execute and accepts 8 or 18 (`TeraSwapOrderExecutorV3.sol:1006-1007`). NO tx was sent.

### Evidence 3: per token (live values from the plan run above, two RPCs agreeing; batch-run ages in brackets)
| | VVV | cbXRP | SOL |
|---|---|---|---|
| token (catalog) | `0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf`, 18 dp | `0xcb585250f852C6c6bf90434AB21A00f02833a4af`, 6 dp | `0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82`, 9 dp |
| feed | `0xaABc55Ca55D70B034e4daA2551A224239890282F` (`vvv-usd`, plain proxy) | `0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34` (ENS `xrp-usd`, secondary of `xrp-usd-shared-svr-2`) | `0x975043adBb80fc32276CbF9Bbcfd4A601a12462D` (ENS `sol-usd`, secondary of `sol-usd-shared-svr-2`) |
| description | VVV / USD | XRP / USD (feedAsset XRP) | SOL / USD |
| feed decimals | 18 | 8 | 8 |
| category | new | low | low |
| heartbeat / maxStaleness | 86400 / 90000 | 86400 / 90000 | 86400 / 90000 |
| answer | 24147254003271070000 (24.147 USD) | 82721781 (0.82721781 USD) | 6263243533 (62.63243533 USD) |
| age | 471 s [534 s] | 1892 s [1414 s] | 1498 s [1019 s] |
| exceptions used | category=new, feedDecimals=18 | underlyingFeed=XRP / USD, ensSecondaryProxy=xrp-usd | ensSecondaryProxy=sol-usd |

cbXRP's own feed `CBXRP / USD` is read only to compare: the run passed the 2 % check (it refuses otherwise); in the recorded fixture
(15:22Z) XRP / USD 0.82721781 against CBXRP / USD 0.82538114, 0.22 % apart.

### Evidence 5: config diff against origin/main
`git diff --numstat origin/main -- src/config/dca-feed-registrations.json`: 102 insertions, 1 deletion (the deleted line is the `}`
that closes the last earlier Base row, now `},`). Checked by script: Base 29 rows then 32, Arbitrum 34 and 34, every earlier row
byte-identical and in place, the three rows appended last on Base, top-level keys `schema, source, chains, exceptions` (the list
appended last), `schema` and `source` unchanged.

### What the three rows change in the mirror, and the pins that moved (commit 3)
- `price-feed.ts` (`resolveOrderPriceFeed`, non-mainnet branch): owner answer 2. A feed whose declared decimals are not 8 resolves '' (no
  Limit / SL-TP trigger). Test first: `price-feed.test.ts` "BASE batch 2026-12" failed on the config alone
  (`expected [ 'VVV', 'cbXRP', 'SOL' ] to deeply equal [ 'cbXRP', 'SOL' ]`), passed with the guard; the Base 13 and Arbitrum 16 pins
  are unchanged (the guard removes nothing else: every feed a Base or Arbitrum catalog token signs declares 8, asserted).
- Keeper `price-sources.js`: three data entries GENERATED from the config rows (as for 2026-11); no code. Drift guard green.
- Heartbeat checker (`scripts/chainlink-heartbeats/lib.ts`): it found a directory entry by `proxyAddress` (or a hand-typed aggregator
  for Base ETH/USD, which is itself the `eth-usd` secondary of `eth-usd-shared-svr-2`). cbXRP's and SOL's feeds are secondary proxies, so
  the live report-only CI job would have called them `unpublished`. It now also matches an entry's own `secondaryProxyAddress`, last,
  and only when exactly ONE entry names it (no typed address). The recorded slice `directory-2026-12-04.json` gained the three Base
  entries (read 2026-12-09, same URL, its `$comment` says so). `docs/Reports/CHAINLINK-FEED-HEARTBEATS.md` is NOT regenerated: its
  command is `npx --yes tsx ...` and `tsx` is not in node_modules, so it would download software (goal: never install). Owner step:
  `npx --yes tsx --tsconfig tsconfig.json scripts/chainlink-heartbeats/check.ts > docs/Reports/CHAINLINK-FEED-HEARTBEATS.md`.
- CHANGED EXPECTATIONS (each marked in CAPITALS in its test): `chainlink-feeds.test.ts` TIER low|medium OR A NAMED category EXCEPTION
  (+ a new test pinning the five exceptions), BATCH ROSTER + 2026-12, '8453:batch' 8 → 11; `price-age-agreement.test.ts` the oracle
  reads a single entry's `secondaryProxyAddress` (no earlier limit moves); `scripts/chainlink-heartbeats/lib.test.ts` 65 → 68 feeds,
  64 → 67 ok and recorded (+ a test: two entries or none naming a secondary = `unpublished`).
- `src/ui/v2/isolation.test.ts` refused my first comment wording (the text `ui/v2` in a `src/lib` comment); reworded, no code change.
- Keeper suite: run from the worktree with no `contracts/order-engine/executor/node_modules`, viem resolved to the root's 2.58.8 (the
  executor pins 2.47.10) and 10 boot / rpc-auth tests failed; the SAME 10 (same set, A/B by swapping in origin/main's
  `price-sources.js`) fail on origin/main code, so not this diff. After `npm ci --ignore-scripts` in the executor (what
  `agent-verify --keeper` does): 2926 / 2926 on Node 22.23.5 and on Node 20.20.2.
- Targeted runs after commit 3's changes: `scripts/chainlink-heartbeats/ src/lib/chains/ src/lib/order-engine/ src/lib/chainlink.test.ts
  src/hooks/useChainlinkPrice.test.ts src/config/product-claims.test.ts src/app/api/orders/orders-ceilings.test.ts src/components/
  scripts/dca-feeds/ src/ui/v2/`, rerun after the reword: 238 files passed + 1 skipped file, 3565 passed + 7 skipped (the 7 are
  `create-order-within-ceilings.pg.test.ts`, `describe.skipIf(!RUN)` without Postgres; this branch does not touch it), 0 failed; `tsc --noEmit` 0; eslint 0 errors;
  `node scripts/gen-claude-state.mjs --check` current.

## 4 What changes, and when (commit 4; details §5), besides READ FIRST
At deploy, read from the code (the deploy itself is the owner's):
- **Swap tier** (`/api/swap-price-tier`, `api/swap-price-tier/route.ts:87`, advisory): Chainlink joins the three as the first source when its
  round is <= 600 s old (`price-quorum.ts:40`), rare on 24 h feeds (ages 471 to 1892 s at the plan run). With three sources an agreeing pair
  decides and an outlier is dropped (`price-quorum.ts:101-136`), so cbXRP's XRP-priced read only matters when one off-chain source is absent
  and the two left are more than 300 bps apart: `unpriced` instead of `single-source`.
- **Swap value estimate** (`/api/swap`) and the server's quote reference (`quote-quorum.ts:318-327`): a Chainlink candidate for both legs,
  as for batch 2026-11.
- **Copy "N token price feeds on Base"** (`chainlinkFeedCountFor`, `product-claims.ts:282`): 16 then 19 (measured on both configs).
- **Price age**: 129 600 s (1.5 x 86 400) for the three, screen and server alike.
- **Limit / TP signable**: the curated Base pin stays 13 (none of the three is curated); through search cbXRP and SOL sign their row feed,
  VVV nothing (pinned, `price-feed.test.ts` "BASE batch 2026-12").
- **Trust class** (`trust-class.ts:76-78`): the three are nominated from the file at deploy; an order spending one stays UNTRUSTED until the
  execute (the chain answers "not registered"), TRUSTED after it with `priceFeed` zero or the registered feed. Three more on-chain reads per
  server instance per hour.

**DCA floor tier before the execute: unchanged** (it reads `tokenUsdFeeds`, `dca-floor-tier.ts:90-137`, never the mirror). One sample,
2026-12-09T15:50:20Z, the keyless endpoints the quorum uses: VVV DefiLlama 24.167 (9 s old) and CoinGecko 24.06 (28 s), 45 bps apart:
`offchain-price`. cbXRP and SOL: DefiLlama's quote 1637 s old (more than 600 s is ABSENT, `price-quorum.ts:40`, `order-floor.js:53`), CoinGecko
fresh: one source, `unpriced` at that instant (consent, keeper fill-and-flag capped at $250 per fill, `dca-floor-tier.ts:41`).
**After the execute:** a pair whose two legs are registered is `onchain-feed`: no consent, and the contract enforces
`max(fairValue x (1 - maxSlippageBps), scaledMin)` on every fill (`TeraSwapOrderExecutorV3.sol:531-553`), no deploy needed. VVV's 18 decimals:
`_fairValueOut` normalises with `10^(18 - feedDecimals)` (`:1088-1089`); the keeper's registry path divides by `10^feedDecimals`
(`price-sources.js:348`).

**cbXRP against XRP (the floor treats one cbXRP as one XRP).** The signed minimum (from the deploy) and the on-chain oracle floor (from the
execute) are both priced on XRP / USD. With maxSlippageBps `s` (300 by default) and price impact `i`:
- cbXRP **below** XRP by `d`: a SALE of cbXRP fills only while `d + i <= s` (about); beyond, the fill reverts `InsufficientOutput`. A PURCHASE
  of cbXRP gets more cbXRP than XRP's value and fills: the floor is looser in the buyer's favour.
- cbXRP **above** XRP by `p`: a PURCHASE fills only while `p + i <= s`; a SALE gets more than XRP's value and fills.
- Eight consecutive `InsufficientOutput` misses mark the order failed `min_output_unreachable` (`retry-policy.js:31-35`, `MAX_CYCLE_FAILURES`
  8, `:563-566`): it never cancels and never moves funds; the user re-creates. So a basis wider than the order's slippage stops fills in the
  disadvantaged direction; it never fills below XRP's value minus `s` on a sale, nor above it plus `s` on a purchase.

**Keeper quorum** (ADR-024, `order-floor.js:101-210`, `resolveFloorPrice` at `:131`): after the owner redeploys it (mirror) or after the execute (`v3-registry`, no redeploy),
Chainlink is a third source for the three when its round is <= 600 s old. Tolerance 300 bps; an agreeing pair decides, an outlier is
dropped. For cbXRP, Chainlink is XRP's price and DefiLlama / CoinGecko are cbXRP's.

**Split DCA legs** (ADR-027 §5, `SPEC-BASKET-DCA.md:19, 56, 132`): the leg list is read from the executor, so a registered token appears by
itself once Split DCA's creation path exists (it is not built: no app code reads basket legs yet). Beyond registration each token needs:
(1) a usable price at every tick, Chainlink <= 600 s or else the DefiLlama + CoinGecko quorum (spec line 56); at the sample above cbXRP and
SOL had one fresh source only, so that tick would be "no price" for them: measure DefiLlama's freshness for the two over days before
offering them; (2) a route from the token sold to the leg on Base at chunk size that meets the floor (liquidity: premise table); (3) none of
the three can be the stable leg (USDT or DAI only, spec line 19); (4) for cbXRP, its variation (rule 4) is read on XRP when Chainlink is fresh
and on cbXRP's quorum otherwise; (5) the analyst's runs (v3.2) modelled WETH, cbBTC and a stable; none modelled a "new"-category token
like VVV.

## Findings
- **Follow-up (process, from A79 S-3):** every batch label now needs exactly one recorded fixture, and the repo has no recorder.
  2026-11 and 2026-12 were recorded by a second read beside the run (here 15:22Z, run 15:31Z, so the live values differ while the rows
  do not). A `batch.ts --record DIR` that writes the four inputs it actually read would make the fixture the run itself.
- **Owner step:** `docs/Reports/CHAINLINK-FEED-HEARTBEATS.md` lacks the three new rows. Its command downloads `tsx` (`npx --yes`), which
  the goal forbids here. The CI job `chainlink-heartbeats` reads the live directory and does not diff the file.
- **Concern (READ FIRST item 2):** cbXRP's swap check compares cbXRP with XRP. Its copy blames manipulation or low liquidity when the cause
  can be the basis. A swap-side price for cbXRP from its own `CBXRP / USD` feed (category `high`) would be a separate owner decision.
- **Concern (carried from batch 2026-11, unchanged):** a trigger feed is judged at 300 s staleness unless `oracleConfigs[feed]` is set.
  On the 24 h SOL and XRP feeds, a Limit / TP fills only within 5 min of a round. The fix is `setOracleConfig` (ADR-019), outside this runbook.
  **[Round 2]** The XRP feed only (SOL left the batch). On the Standard proxy the window is 0 s to 300 s after each round, and rounds also
  land on price deviation (READ FIRST item 4).
- **Tighter for every symbol:** a directory feed whose decimals are not 8 now needs a `feedDecimals` exception (section 2). It affects no
  enabled row.
- **Edge:** the dead-exception check reads the directory only for the batch's own chain. An `ensSecondaryProxy` entry for another chain is
  checked for row use, not against that chain's directory, until a batch runs there.
- **Test gap (as in batch 2026-11):** `batch.ts`, the I/O shell, has no test. Its new own-feed read (underlyingFeed) ran live once, in
  the real run.
- **Measured once, not over time:** DefiLlama's quote for cbXRP and SOL was 1637 s old at 15:50Z (more than 600 s is absent). Their DCA
  tier before the execute and their Split DCA ticks depend on how often DefiLlama refreshes them.

## 5 Verify (evidence 6)
**One run, RESULT: PASS.** `scripts/agent-verify.sh --codeql --keeper` (the goal's `--codeql`, plus `--keeper` because the keeper mirror
changed, runbook §9.b) on the last code commit `bd49192011022077cb94a4c67bc19968e8033b60`, checked out detached, base origin/main
`6b48d036` (fetched just before the run: unchanged, nothing to merge). `node -v` **v22.23.5** (`/opt/homebrew/opt/node@22/bin/node`, first on
PATH), npm 10.9.9. Executor dependencies restored beforehand with `npm ci --ignore-scripts` in `contracts/order-engine/executor`.
- Load gate: field 2 of `LC_ALL=C sysctl -n vm.loadavg`, commas made dots, `($2 + 0) < 10`. Self-test before launch: `{ 15.66 3 3 }` gave
  `WAIT field2=15.66`, `{ 9.5 3 3 }` gave `GO field2=9.5` (and `{ 9,5 3 3 }` GO). The waiter needed two quiet checks 30 s apart with no
  other agent-verify or CodeQL process running. It started 15:55:16Z at 16.68 and took 51 readings in all: 9.71 and 8.79 at 16:03Z, then
  5.23 at 16:19:19Z were reset because another verify / CodeQL run was active. It opened 2026-12-09T16:20:19Z at `{ 3.40 5.97 7.56 }`. The run
  ended 16:32:06Z, exit 0, and the worktree went back to the branch head `6541e0da`.
```
=== EVIDENCE ===
branch: HEAD @ bd491920 (base origin/main @ 6b48d036)
suite:       PASS 12882 tests passed, 0 failed, 614 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1304 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:2926-pass/0-fail/0-cancelled node22:2926-pass/0-fail/0-cancelled
diff --stat origin/main...HEAD: 25 files changed, 2631 insertions(+), 55 deletions(-)
RESULT: PASS
=== END EVIDENCE ===
```
Runs listed (the goal's rule): this is the only `agent-verify` run. The earlier runs were targeted (sections 2 and 3): `scripts/dca-feeds/` 136 / 0
after commit 2; the config-and-mirror set 3565 passed, 7 skipped, 0 failed after commit 3; the keeper suite twice by hand (10 failures on
the root's viem, the same on origin/main code, then 2926 / 2926 on Node 22 and 20 after the executor's `npm ci`).
`node scripts/gen-claude-state.mjs --check`: current (the CLAUDE.md block counts no feed).

**SHAs:** last code commit (verified) `bd49192011022077cb94a4c67bc19968e8033b60`; the branch head pushed is this docs-only commit, whose
SHA is in the final report (a file cannot hold its own commit's hash). Commits: `4a011150` premise, `6c0203ab` tool, `bd491920` run + mirror,
`6541e0da` behaviour + runbook, then this one.
**Compare:** https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12
No PR was opened. The owner opens it as **Draft, Auditor required**: it sets the on-chain price floor of future DCA fills.

### NOT verified
- No transaction was sent and no key was touched. The queue, the 48 h delay, the execute and `verify.ts` after it are the owner's.
- The deploy behaviour in READ FIRST and section 4 is read from code and pinned by tests. It was not observed on a deployed site.
  Whether `NEXT_PUBLIC_LIMIT_ENABLED` is set in production cannot be read from the repo.
- The keeper reads its new mirror entries only after the owner redeploys it (owner terminal). That was not run.
- Split DCA's creation path does not exist yet, so "appears as a leg by itself" is the spec's statement, not a measurement.
- cbXRP's issuer page (Coinbase) answered HTTP 403 to curl (section 1).

## Further reads (beyond the goal's list)
`contracts/order-engine/TeraSwapOrderExecutorV3.sol` (`_checkPriceCondition`, struct `Order`), `src/lib/chainlink.ts`,
`src/hooks/useChainlinkPrice.ts`, `src/lib/order-engine/price-feed.ts`, `LimitOrderPanel.tsx`, `ConditionalOrderPanel.tsx`,
`OrderReviewModal.tsx`, `OrderDashboard.tsx`, `ui/v2/orders/orders-model.ts`, keeper `executor.js` (targetPrice uses), the Base docs page
above, DexScreener's API; one read-only recon subagent for the decimals sweep (its claims spot-checked at `chainlink.ts:385`,
`useChainlinkPrice.ts:418`, `price-sources.js:298-344`, `price-feed.ts:41-44`).

---

# Round 2 (goal 160b, after audit A119 0C/0H conditional on S-1)
Specification: `teraswap-architect-pack/goals/160b-details.md` (BINDING), re-read from disk at 18:57Z after the owner's mid-session message.

## Owner decisions 2026-12-09 (they supersede owner answer 1 of round 1)
- **(a) SOL LEAVES this batch:** its row, its exception and its keeper mirror entry are removed; the config has no SOL row, as on
  origin/main. It may come back in a later batch. (Given mid-session at 18:57Z; the first reading of the goal still had SOL.)
- **(b) cbXRP is registered on Chainlink's STANDARD proxy**, not on the SVR read path (A119 S-1: through the round-1 address, the
  ENS-named SECONDARY proxy of the "Shared SVR" entry, a public round shows 30 s after it lands).
- The owner confirmed the token addresses of VVV and cbXRP against the issuers' pages (round 1 could not read them: HTTP 403 / 404).

## Checklist (round 2)
- [x] Commit 1: signed merge of origin/main 79ed6657 (PR #766), its own commit (`06a6a6c6`); no conflict (one file in common,
      `price-sources.js`, merged cleanly); `npm ci` at the root and in the executor on Node 22.23.5, both exit 0
- [x] Commit 2 (`b18ae322`): SOL out (row, exception, mirror entry); `ensSecondaryProxy` removed; `standardProxyOfSvrEntry` for cbXRP
      only; fixture re-recorded. Alone it fails the provenance tests (7, in `batch-provenance` and `plan.pipe`): the committed cbXRP
      row is round 1's until commit 3 replays the batch. Every other targeted test passed on it.
- [x] Commit 3 (`8fa63bdf`): batch re-run at 19:09:10Z (VVV byte-identical, cbXRP on the Standard proxy), keeper mirror, heartbeat
      checker back to main's code; `plan.ts --chain base` at 19:12:10Z = 2 register, 0 BLOCKED, 14 unchanged
- [x] Commit 4: S-2 (runbook §9.c), S-3 (test), S-4 (runbook paragraph + test), a runbook test; READ FIRST, item 4 and §1's
      "same answer" sentence corrected in place (round 1's words struck, not deleted)
- [x] `scripts/agent-verify.sh --codeql --keeper` on the last code commit `d923c25e` (Node 22, load gate): PASS, one run (R2.8),
      result here, docs-only commit, push

## R2.1 How the tool reads the aggregator's SVR proxy (details item 2)
The DualAggregator keeps its SVR proxy as `address internal immutable i_secondaryProxy` (`DualAggregator.sol:476`, set in the constructor
at `:121`, compared with `msg.sender` at `:559`). Source and ABI come from Sourcify for `0xfa9ebD1FC381C5Babb495BB53664ae9B6665E4E4`; the
verified ABI has 49 functions and none returns that value. So the tool reads the runtime code. solc writes an address immutable at each
use as `PUSH32` (`0x7f`) of the address left-padded with 12 zero bytes. Scratch probe, before the tool was written: Sourcify's
`immutableReferences` for `0xfa9e…E4E4` put AST id 1829, the only address-typed immutable, at byte 12702 after a `0x7f`, holding
`0x9f0C…6D34`, the entry's `secondaryProxyAddress`. The same holds for `sol-usd-shared-svr-2`: its SVR proxy is at the same offset.

The calls, on each of the two RPCs (`https://mainnet.base.org`, `https://base-rpc.publicnode.com`), in `readSvrAggregator` (`lib.ts`):
1. `eth_call` `aggregator()` (selector `0x245a7bfc`, computed) on the row's proxy, the entry's `proxyAddress`;
2. `eth_call` `aggregator()` on the entry's `secondaryProxyAddress`;
3. `eth_getCode` of the aggregator from call 1, and its keccak256.

`svrAggregatorProblems` (`batch-lib.ts`) refuses unless all of these hold: there are two readings and neither failed; the RPCs agree on
both aggregators and on the code hash; the two proxies have ONE aggregator; the recorded code hashes to that hash;
`pushWordCount(code, SVR proxy) === 1` (the positive control: the immutable is found where it must be); and
`pushWordCount(code, row's proxy) === 0` (the check itself). `pushWordCount` walks the opcodes and skips PUSH data, so an address that
only appears inside other data is never counted (unit test `never reads PUSH data or an odd nibble as an instruction`). The live tool
run of 19:09:10Z passed this on both RPCs. The fixture holds the code (23 186 B) under its hash, so replays and tests read no network.
The three calls read each RPC's latest block and are not pinned to one block. A proxy re-pointed between the calls shows up as a
disagreement and is refused (fails closed).

**"Any address the directory labels SVR"** is read as any entry's `secondaryProxyAddress`, on this chain's directory, for every symbol.
The entry label (`svrDisplayLabel`) cannot be the test, because the owner chose the Standard proxy of an entry labelled "Shared SVR".
The Compound SVR entry's Standard proxy is a different entry and a different aggregator (`0x440A…344e`). The tool takes only the named
entry's proxy, and a test shows it never takes that other one.

## R2.2 Evidence 1: cbXRP, the Standard proxy beside the old SVR proxy (both RPCs)
Entry `xrp-usd-shared-svr-2` ("Shared SVR"): Standard `0x281F1D237Fa1382d96f7A4fd190500D182042e3b`, SVR `0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34`
(both 42 chars, from the directory). Through each proxy, `aggregator()` returns `0xfa9ebD1FC381C5Babb495BB53664ae9B6665E4E4`, the
directory's `contractAddress`. The aggregator's code is 23 186 B, and it holds the SVR proxy once as PUSH32 and the Standard proxy never.
A round id is `phase × 2^64 + round`: phase 1 through the Standard proxy, phase 3 through the SVR proxy.

| RPC, block (UTC) | Standard `0x281F…`: description, dec, answer, round, age | SVR `0x9f0C…`: round, age | lags |
|---|---|---|---|
| mainnet.base.org 68260296 (18:53:54) | "XRP / USD", 8, 0.81720734, 4099, 1 471 s | 4099, 1 471 s | none (round > 30 s old) |
| publicnode 68260330 (18:54:01) | "XRP / USD", 8, 0.81720734, 4099, 1 478 s | 4099, 1 478 s | none |
| publicnode 68262271 (19:00:29) | 0.81154834, **4100, 5 s** | **4099, 1 866 s** | **SVR proxy** |
| mainnet.base.org 68262302 (19:00:36) | 0.81154834, **4100, 12 s** | **4099, 1 873 s** | **SVR proxy** |
| publicnode 68262328 (19:00:41) | 0.81154834, **4100, 17 s** | **4099, 1 878 s** | **SVR proxy** |

The first two rows are the probe; the last three come from a sampler run 18:55:00Z to 19:00:46Z, 68 samples with 3 lag samples for XRP.
Some block-pinned reads on mainnet.base.org answered "Requested resource not found" for a block just produced. Those samples were logged
and skipped after viem's single transport retry (`retryCount: 1`). The sampler ended before the SVR proxy showed round 4100: catching up at 30 s is what the source says
(`:541`, `:562`) and what A119 measured, not observed here. The fixture recording at 19:02:53Z (blocks 68262985 and 68262987) read the
Standard proxy at "XRP / USD", 8, 0.81154834, `updatedAt` 1796842824 (149 s), equal on both RPCs, with both aggregator readings as
above (code keccak256 `0x0bd5ed50207fee3f79b1d307bbfe81265729ebf159b7affe17dd29a591e83f48`, PUSH32 SVR 1 / Standard 0, recomputed with the
tool's `pushWordCount`). The batch run (19:09:10Z) read age 170 s and `plan.ts` (19:12:10Z) read 0.80053220 at 375 s. Rounds 4099 and
4100 landed 1 861 s apart.

## R2.3 Evidence 2: `plan.ts --chain base` (19:12:10Z, exit 0) and cbXRP's queue call
```
== Base (8453) executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0 admin 0x9A387f681a7674F10d255f5b2651EBc4c672C73C (EOA, no external timelock) delay 172800s grace 604800s ==
USDC     replace  0x7e86…2bc6B -> same   unchanged (skipped)
AERO COMP EURC MORPHO USDT VIRTUAL YFI ZRO cbBTC cbETH AAVE LINK USDS   register, current == target   unchanged (skipped)
VVV      register (unregistered) -> 0xaABc55Ca55D70B034e4daA2551A224239890282F   plan
cbXRP    register (unregistered) -> 0x281F1D237Fa1382d96f7A4fd190500D182042e3b   plan
summary: 2 register, 0 replace, 0 BLOCKED, 14 unchanged (skipped)
```
(The 13 unchanged register rows are condensed onto one line here. The full table, with every current and target feed, is in
`plan.base.stderr.txt` in the scratchpad.) cbXRP's `queue.data` (266 chars) was decoded with viem against a signature read from the
contract source text (`queueTokenUsdFeed(address,address,uint8,uint256)`, selector `0x05a1ce8a`). It is independent of `lib.ts`'s ABI:
- token `0xcb585250f852C6c6bf90434AB21A00f02833a4af`, feed `0x281F1D237Fa1382d96f7A4fd190500D182042e3b`, tokenDecimals 6, maxStaleness
  90000. All equal the config row, computed; there are no trailing bytes.
- `to` equals the Base V3 row of `docs/DEPLOYMENTS.md`, `from` equals the admin `plan.ts` read, and `value` is 0.
- The decoded feed is the entry's `proxyAddress` (true), not its `secondaryProxyAddress` (false). Round 1's feed (read from 8e4fa86d by
  git) appears nowhere in the call.
- Negative control: the same call checked against VVV's row mismatches on token, feed and tokenDecimals.

## R2.4 Evidence 3: the config, computed (not by eye)
Against 8e4fa86d (round 1):
```
chain 8453 row CHANGED cbXRP feed: "0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34" -> "0x281F1D237Fa1382d96f7A4fd190500D182042e3b"
chain 8453 row REMOVED SOL feed 0x975043adBb80fc32276CbF9Bbcfd4A601a12462D
exception REMOVED 8453/cbXRP/ensSecondaryProxy value "xrp-usd"
exception REMOVED 8453/SOL/ensSecondaryProxy value "sol-usd"
exception ADDED 8453/cbXRP/standardProxyOfSvrEntry value "xrp-usd-shared-svr-2"
top-level keys other than chains/exceptions identical: true | chain meta identical: true
```
Against origin/main 79ed6657:
```
chain 8453 row ADDED VVV feed 0xaABc55Ca55D70B034e4daA2551A224239890282F
chain 8453 row ADDED cbXRP feed 0x281F1D237Fa1382d96f7A4fd190500D182042e3b
exception ADDED 8453/VVV/category value "new"
exception ADDED 8453/VVV/feedDecimals value 18
exception ADDED 8453/cbXRP/underlyingFeed value "XRP / USD"
exception ADDED 8453/cbXRP/standardProxyOfSvrEntry value "xrp-usd-shared-svr-2"
top-level keys other than chains/exceptions identical: true | chain meta identical: true
```
VVV's row is byte-identical to 8e4fa86d's (computed). cbXRP's row differs only in `feed`. The order of kept rows is unchanged. The
keeper mirror lines are generated from the rows and match them (computed). Round 1's cbXRP feed is not in the mirror, and neither is
SOL's entry. `scripts/chainlink-heartbeats/lib.ts` and `src/lib/chains/price-age-agreement.test.ts` are byte-identical to origin/main again.

## R2.5 Evidence 4: the REAL tool, refusing (live, public RPCs, a scratch worktree at `8fa63bdf`)
The config was the fixture's `config.before.json`, and the 2026-12 fixture was moved aside in that worktree. With the fixture present
and no 2026-12 row, the tool stops first, exit 2: `REFUSING (base): SENTINEL: batch provenance: fixture batch-2026-12: no row of chain 8453 carries batch 2026-12`.
- **List empty (19:20:25Z), exit 1, nothing on stdout:** VVV `REFUSED: directory category "new" is not low or medium; directory feed
  decimals 18 is not 8 (a feedDecimals exception is needed)`. cbXRP `REFUSED: the directory has no "cbXRP / USD" feed on this chain`.
  Then `batch: at least one symbol was refused; no config produced (all or nothing)`.
- **The old kind (19:20:35Z), round 1's own cbXRP entry read from 8e4fa86d by git, exit 1, nothing on stdout:** both symbols are refused
  with `exception 4 (cbXRP ensSecondaryProxy): kind must be one of category, underlyingFeed, feedDecimals, standardProxyOfSvrEntry`.
  cbXRP is also refused with `"XRP / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)`.

## R2.6 Tests first (each against 8e4fa86d, in a scratch worktree)
| Change | Test | Result on 8e4fa86d |
|---|---|---|
| Commit 2: new kind, old kind removed, SOL out | `batch-exceptions.test.ts` (rewritten), `chainlink-feeds.test.ts`, `price-feed.test.ts` | 39 of 93 fail. The 16 `batch-exceptions` tests that pass check things no change touched: 12 list shapes (bad date, extra key, two tokens for one symbol, ...), the empty and absent list (already as strict), a wrong token, and one fixture-only read of the named entry |
| Commit 3: heartbeat checker back to main | `lib.test.ts` "a feed the directory lists only as an entry's SVR (secondary) proxy is ... unpublished" | With 8e4fa86d's `lib.ts` and round 2's config and slice, exactly this test fails (1 of 10). With 8e4fa86d's config as well, 4 fail |
| Commit 3: keeper mirror | `price-sources.test.mjs` drift guard | 8e4fa86d's mirror against round 2's config: 2 fail, `token key set drifted` |
| Commit 4: S-3 | `batch-exceptions.test.ts` "underlyingFeed, EXISTING row (A119 S-3)" | Fails on 8e4fa86d's `batch-lib.ts`. On the branch's code with M11 (`batch-lib.ts:306`, the check, deleted) exactly this test fails, and the other 147 of `scripts/dca-feeds/` pass, which is A119's finding |
| Commit 4: S-4 | `batch-exceptions.test.ts` "a later batch after the directory renames the entry ..." | Fails on 8e4fa86d's `batch-lib.ts` |
| Commit 4: S-2, S-4 runbook | `runbook.test.ts` (4 tests; S-4's refusal text comes from the code) | All 4 fail on 8e4fa86d's runbook |

## R2.7 Findings (round 2)
### Edge case
- Through the Standard proxy, a round transmitted only by the SVR (auction) path shows from the NEXT block: in its own block the
  Standard proxy answers the previous round (`DualAggregator.sol:569-573`, Sourcify source of `0xfa9e…E4E4`). That is one block, against 30 s the other way.
- `s_cutoffTime` is storage, not code (`setCutoffTime`, `:489`). The 30 s figure is a measurement (A119), not a constant. It no longer
  matters for cbXRP, but it still does for WETH (below).
- Commit 2 alone fails the provenance tests, by design of A79 S-3 (its row is round 1's until commit 3 replays the batch). The PR is
  meant to be squash-merged, so the merged state is commit 3 or later.
### Interpretations (recorded, since the goal could be read another way)
- Details item 3 asks for the heartbeat checker's EXPECTATION to change. The checker's code was also restored to main's, because its
  only round-1 addition matched an SVR proxy, and that now contradicts the every-symbol rule. A test pins that an SVR-only feed is unpublished.
- READ FIRST item 4 ("the trigger window") was corrected in both its subject (cbXRP only) and its window (0 s to 300 s on the Standard
  proxy, against round 1's unstated 30 s to 300 s), and its start (the merge, in the §9.c order).
### For the owner (changed nothing)
- **Base WETH is registered on its SVR proxy.** Its config row (phase 0, `action: "none"`) has feed `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70`.
  The live directory lists that address only as the `secondaryProxyAddress` of `eth-usd-shared-svr-2` ("Shared SVR", Standard proxy
  `0x50015f8b17fb2C290Dde41fDc246ed0dcEE93a8b`), computed. The aggregator `0x05c8…7bB0` holds it once as its SVR proxy (probe, both RPCs).
  The same 30 s rule applies to it (A119 S-1). The goal names it as on its SVR proxy since phase 1; the config row says phase 0. Nothing
  here proposes or makes a change to it. The every-symbol SVR rule applies only to rows the batch tool builds, and WETH is not one.

## R2.8 Evidence 5: verify (round 2)
**Runs: one.** It ran on the last code commit `d923c25e`, with `/opt/homebrew/opt/node@22/bin` first on PATH: **`node -v` v22.23.5**,
npm 10.9.9. Before it, `git fetch origin main` showed origin/main at `79ed6657`, already merged, and my scratch worktree was removed
(worktree listing 3 254 B). Load gate: `LC_ALL=C sysctl -n vm.loadavg`, commas to dots, `($2+0) < 10`. Self-test first:
`{ 15.66 3 3 }` gave `WAIT field2=15.66`, `{ 9.5 3 3 }` gave `GO field2=9.5`, and `{ 10,0 3 3 }` gave `WAIT field2=10.0`. Live: 11.51
at 19:24:23Z (WAIT); a 15 s loop then said `GO field2=9.98` at 19:25:52Z, and a recheck at the start read 9.42. The run went from
19:26:00Z to 19:42:25Z, exit 0.
```
=== EVIDENCE ===
branch: feat/dca-feed-batch-2026-12 @ d923c25e (base origin/main @ 79ed6657)
suite:       PASS 12911 tests passed, 0 failed, 615 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1305 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3151-pass/0-fail/0-cancelled node22:3151-pass/0-fail/0-cancelled
diff --stat origin/main...HEAD: 25 files changed, 3287 insertions(+), 65 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12
RESULT: PASS
=== END EVIDENCE ===
```
(The diff --stat is condensed to its total line; the 25 files are the ones R2.4 and the commits name.)

**SHAs:** last code commit `d923c25e`. The docs-only commit holding this section is the branch head after the push; a commit cannot
name its own hash, so the report gives it.
**Compare:** https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12

## R2.9 NOT verified (round 2)
- No transaction was sent, no key was touched, and production was never called. The queue, execute and `verify.ts --chain base` after
  the execute are owner steps (runbook §9.c, in the new order).
- The SVR proxy was not observed catching up 30 s after round 4100 (the sampler stopped at 19:00:46Z). The 30 s rule rests on the
  verified source and on A119's measurement.
- The live trigger window (0 s to 300 s on the Standard proxy) was read from code (`TeraSwapOrderExecutorV3.sol:1121-1125`), not run
  through a fork in round 2. A119 ran the forge fork in round 1.
- The deploy behaviour (READ FIRST) was read from code and pinned by tests, never observed on a deployed site, as in round 1.
- `docs/Reports/CHAINLINK-FEED-HEARTBEATS.md` was not regenerated (owner step, round 1 finding). It still lacks VVV and cbXRP.
- CI was not polled. The PR is the owner's to open, as a Draft, **Auditor required**.

---

# Round 3 (goal 160c, after re-check A119b: 0C/0H, owner decision on R2-1)
Specification: `teraswap-architect-pack/goals/160c-details.md` (BINDING). Started at `c4daa291`; origin/main is still `79ed6657`, already merged
in round 2, so there is no merge commit in this round.

## Owner decision 2026-12-10
**This batch registers VVV ONLY.** cbXRP leaves the batch, as SOL did in round 2, and waits until Chainlink's multisig owns its Standard proxy.

## Checklist (round 3)
- [x] Premise: `owner()` on two RPCs (R3.1)
- [x] Commit 1: cbXRP out (row, two exceptions, keeper mirror, heartbeat slice); VVV byte-identical; READ FIRST struck in place
- [x] Commit 2, R2-1: a feed proxy whose `owner()` has no code is refused, for every row, with no exception kind
- [x] Commit 3, R2-3: `plan.ts` and `verify.ts` re-read and print `aggregator()` and `owner()`; runbook §9.c
- [x] Commit 4, R2-2: a test that expects the "row feed is not the Standard proxy" refusal itself
- [x] `scripts/agent-verify.sh --codeql --keeper` on the last code commit `170c919c`: PASS, one run (R3.8); evidence 1 to 4 here, docs-only commit, push

## R3.1 Evidence 1: who owns each feed proxy (Base, both RPCs)
`owner()` and `aggregator()` of the feed proxy, then `eth_getCode` of the owner, read https://mainnet.base.org at blocks 68965245 to 68965290 and
https://base-rpc.publicnode.com at blocks 68965293 to 68965324 (2026-12-11, 10:03:53Z and 10:04:00Z). Addresses come from the config and the recorded directory, none typed.

| Row | Feed proxy | aggregator() | owner() | Owner's code (both RPCs) | RPCs agree |
|---|---|---|---|---|---|
| VVV (phase 2 2026-12) | `0xaABc55Ca55D70B034e4daA2551A224239890282F` | `0xe18a8d430d611e79d978cf7396fDa01018b1102b` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| **XRP / USD Standard proxy** (cbXRP at c4daa291; NOT a row any more) | `0x281F1D237Fa1382d96f7A4fd190500D182042e3b` | `0xfa9ebD1FC381C5Babb495BB53664ae9B6665E4E4` | `0xFaE42741dB0e9719279DA3985245e630981e8A83` | **0 B, NO CODE** | yes |
| its SVR proxy (never a row) | `0x9f0C1dD78C4CBdF5b9cf923a549A201EdC676D34` | `0xfa9ebD1FC381C5Babb495BB53664ae9B6665E4E4` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| USDC (phase 1) | `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B` | `0x68bE4C50235205Ede361ac8244B1ee221CDDA5E2` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| WETH (phase 0) | `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` | `0x05c84a58FE042275b37db038bAAcD15F410c7bB0` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| AERO (phase 2 2026-11) | `0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0` | `0xFCDdfb2294beBa43987516371fEBb2E677EB403e` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| COMP (phase 1) | `0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428` | `0xf4Faa0370d24Cf7307F91af89381C569AF17F900` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| EURC (phase 1) | `0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250` | `0x9b3d0cCdeD2343CF7FfbAEC5a7ed1DB00B09F996` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| MORPHO (phase 2 2026-11) | `0xe95e258bb6615d47515Fc849f8542dA651f12bF6` | `0xdFc69e4fcd4C17d14417ce986DF949A8320FB767` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| USDT (phase 1) | `0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9` | `0x84640bB7b71B0963E8EB57AD379A0B204eb2fdc8` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| VIRTUAL (phase 1) | `0xEaf310161c9eF7c813A14f8FEF6Fb271434019F7` | `0xf9036c275a07f5Ce669416CA1108388E071d6AB2` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| YFI (phase 2 2026-11) | `0xD40e758b5eC80820B68DFC302fc5Ce1239083548` | `0x9e086506F7e6c84d6D5EBf59b089E2F819023153` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| ZRO (phase 2 2026-11) | `0xdc31a4CCfCA039BeC6222e20BE7770E12581bfEB` | `0xC1174E6BB6Bb68a7Bf003f170Fb13b2EfCC7907b` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| cbBTC (phase 1) | `0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D` | `0x51cE3091Cf646587E02Cad83b580992f8723e718` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| cbETH (phase 2 2026-11) | `0xd7818272B9e248357d13057AAb0B417aF31E817d` | `0x71E021bc2e8a709B72aC7b6036e5B2Bf30F263d0` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| AAVE (phase 2 2026-11) | `0x3d6774EF702A10b20FCa8Ed40FC022f7E4938e07` | `0xD2035378489BB590a87a5D74aC2a820621B49043` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| LINK (phase 2 2026-11) | `0x17CAb8FE31E32f08326e5E27412894e49B0f9D65` | `0x6B29CEd17Bd1Fc3e1dA6D82aCA5963e9111660d2` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |
| USDS (phase 2 2026-11) | `0x2330aaE3bca5F05169d5f4597964D44522F62930` | `0x4a42c94ac72879954c91d8958d933D70eaE83F35` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` | 171 B | yes |

- **The Architect's four reads are confirmed, with no difference** (compared by script, case ignored, on each RPC): `owner()` of `0x281F1D237Fa1382d96f7A4fd190500D182042e3b`
  is `0xFaE42741dB0e9719279DA3985245e630981e8A83`, an address with no code; `owner()` of its SVR proxy, of VVV's feed and of WETH's feed is
  `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b`, a contract.
- **ENABLED BASE ROWS WHOSE FEED OWNER HAS NO CODE: NONE, OF 16.** The only such feed was cbXRP's, and it left the batch.
- Arbitrum, read the same way because the rule now holds there too: its 13 enabled rows are all owned by one contract, `0x2F3b388EB017613eb51F06843DFEF12Db1fDD3c5`
  (171 B), on both RPCs (blocks 532322067 to 532322093 and 532322097 to 532322128).

## R3.2 Evidence 2: `plan.ts --chain base` and VVV's queue call
Run 2026-12-11T10:40:18Z on `170c919c`, exit 0. Exactly ONE `register`, zero BLOCKED, fourteen `unchanged`:
```
== Base (8453) executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0 admin 0x9A387f681a7674F10d255f5b2651EBc4c672C73C (EOA, no external timelock) delay 172800s grace 604800s ==
symbol   action   current feed                                 target feed                                  status               aggregator() now                             owner() now (its code)
USDC     replace  0x7e860098F58bBFC8648a4311b374B1D669a2bc6B   0x7e860098F58bBFC8648a4311b374B1D669a2bc6B   unchanged (skipped)  0x68bE4C50235205Ede361ac8244B1ee221CDDA5E2   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
AERO     register 0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0   0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0   unchanged (skipped)  0xFCDdfb2294beBa43987516371fEBb2E677EB403e   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
COMP     register 0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428   0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428   unchanged (skipped)  0xf4Faa0370d24Cf7307F91af89381C569AF17F900   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
EURC     register 0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250   0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250   unchanged (skipped)  0x9b3d0cCdeD2343CF7FfbAEC5a7ed1DB00B09F996   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
MORPHO   register 0xe95e258bb6615d47515Fc849f8542dA651f12bF6   0xe95e258bb6615d47515Fc849f8542dA651f12bF6   unchanged (skipped)  0xdFc69e4fcd4C17d14417ce986DF949A8320FB767   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
USDT     register 0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9   0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9   unchanged (skipped)  0x84640bB7b71B0963E8EB57AD379A0B204eb2fdc8   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
VIRTUAL  register 0xEaf310161c9eF7c813A14f8FEF6Fb271434019F7   0xEaf310161c9eF7c813A14f8FEF6Fb271434019F7   unchanged (skipped)  0xf9036c275a07f5Ce669416CA1108388E071d6AB2   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
YFI      register 0xD40e758b5eC80820B68DFC302fc5Ce1239083548   0xD40e758b5eC80820B68DFC302fc5Ce1239083548   unchanged (skipped)  0x9e086506F7e6c84d6D5EBf59b089E2F819023153   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
ZRO      register 0xdc31a4CCfCA039BeC6222e20BE7770E12581bfEB   0xdc31a4CCfCA039BeC6222e20BE7770E12581bfEB   unchanged (skipped)  0xC1174E6BB6Bb68a7Bf003f170Fb13b2EfCC7907b   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
cbBTC    register 0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D   0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D   unchanged (skipped)  0x51cE3091Cf646587E02Cad83b580992f8723e718   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
cbETH    register 0xd7818272B9e248357d13057AAb0B417aF31E817d   0xd7818272B9e248357d13057AAb0B417aF31E817d   unchanged (skipped)  0x71E021bc2e8a709B72aC7b6036e5B2Bf30F263d0   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
AAVE     register 0x3d6774EF702A10b20FCa8Ed40FC022f7E4938e07   0x3d6774EF702A10b20FCa8Ed40FC022f7E4938e07   unchanged (skipped)  0xD2035378489BB590a87a5D74aC2a820621B49043   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
LINK     register 0x17CAb8FE31E32f08326e5E27412894e49B0f9D65   0x17CAb8FE31E32f08326e5E27412894e49B0f9D65   unchanged (skipped)  0x6B29CEd17Bd1Fc3e1dA6D82aCA5963e9111660d2   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
USDS     register 0x2330aaE3bca5F05169d5f4597964D44522F62930   0x2330aaE3bca5F05169d5f4597964D44522F62930   unchanged (skipped)  0x4a42c94ac72879954c91d8958d933D70eaE83F35   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
VVV      register (unregistered)                               0xaABc55Ca55D70B034e4daA2551A224239890282F   plan                 0xe18a8d430d611e79d978cf7396fDa01018b1102b   0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
summary: 1 register, 0 replace, 0 BLOCKED, 14 unchanged (skipped)
```
VVV's `queue.data`, decoded with viem against the signature read from the contract's source text, not `lib.ts`'s ABI (`true` = equals the config row, computed):
```
signature from the contract source: function queueTokenUsdFeed(address token,address feed,uint8 tokenDecimals,uint256 maxStaleness) selector 0x05a1ce8a
items with a queue call: VVV | statuses: {"unchanged (skipped)":14,"plan":1}
queueTokenUsdFeed data 266 chars selector 0x05a1ce8a
  token 0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf 42 true
  feed 0xaABc55Ca55D70B034e4daA2551A224239890282F 42 true
  tokenDecimals 18 true | maxStaleness 90000 true
  re-encodes to the same bytes (no trailing data): true
  to == DEPLOYMENTS Base V3: true 0x686b4f812291F4De238E59ED00BA6dD6129e60a0 | from == plan admin: true 0x9A387f681a7674F10d255f5b2651EBc4c672C73C | value 0
  NEGATIVE CONTROL, same call against USDC's row: token false feed false decimals false
  proxy readings of VVV: [{"aggregator":"0xe18a8d430d611e79d978cf7396fDa01018b1102b","owner":"0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b","ownerCodeSize":171,"ownerCodeHead":"0x608060"},{"aggregator":"0xe18a8d430d611e79d978cf7396fDa01018b1102b","owner":"0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b","ownerCodeSize":171,"ownerCodeHead":"0x608060"}]
```
`verify.ts --chain base` (10:14Z): PASS for the 15 registered rows, each with its aggregator and owner; FAIL for VVV with `not registered`, which is
right before the execute. `plan.ts --chain arbitrum`: 0 register, 0 BLOCKED, 13 unchanged.

## R3.3 Evidence 3: the config, computed (not by eye)
```
config against c4daa291 c4daa291
  chain 8453 row REMOVED cbXRP feed 0x281F1D237Fa1382d96f7A4fd190500D182042e3b
  chain 8453: rows 31 -> 30, order of kept rows unchanged: true
  chain 42161: rows 34 -> 34, order of kept rows unchanged: true
  exception byte-identical 8453/VVV/category value "new"
  exception byte-identical 8453/VVV/feedDecimals value 18
  exception REMOVED 8453/cbXRP/underlyingFeed value "XRP / USD"
  exception REMOVED 8453/cbXRP/standardProxyOfSvrEntry value "xrp-usd-shared-svr-2"
  everything else identical: true
  VVV row byte-identical: true

config against origin/main 79ed6657
  chain 8453 row ADDED VVV feed 0xaABc55Ca55D70B034e4daA2551A224239890282F
  chain 8453: rows 29 -> 30, order of kept rows unchanged: true
  chain 42161: rows 34 -> 34, order of kept rows unchanged: true
  exception ADDED 8453/VVV/category value "new"
  exception ADDED 8453/VVV/feedDecimals value 18
  everything else identical: true

cbXRP or its feed anywhere in the config: false | in the keeper mirror: false
scripts/chainlink-heartbeats/lib.ts identical to origin/main: true
contracts/order-engine/executor/executor.js identical to origin/main: true
src/lib/order-engine/price-feed.ts identical to c4daa291 (trigger guard): true
.sol, executor files changed since c4daa291: contracts/order-engine/executor/price-sources.js
package files changed since origin/main: none
```

## R3.4 What changed, and the interpretations to check
- **The rule (R2-1)** is one function, `feedProxyProblems` (`batch-lib.ts`), used by the batch, by the replay of every recorded fixture (so
  by `buildContext` and `isBatchRow`), by the weekly candidates list, by `plan.ts` and by `verify.ts`. It refuses when there are fewer than two
  readings, a read failed, the RPCs disagree on the aggregator, the owner or the owner's code, an address is not EIP-55, or the owner is not a
  contract on EVERY RPC. No exception kind was added; a test pins the four kinds.
- **"Contract" excludes an EIP-7702 account** (my reading of "must be a CONTRACT"). Such an account has 23 bytes of code (`0xef0100` and an
  address) and is still controlled by one key, so "has code" alone would have let it through.
- **`verify.ts` gives FAIL, not only a printed owner.** Details item 3 names BLOCKED for `plan.ts` only; item 2 covers every row the tool
  re-reads, so `verify.ts` applies the rule too, to the phase-0 row as well.
- **The weekly candidates list applies it too** (`candidates.ts`), because it offers what the batch would accept. Live, without writing: Base 15
  candidates and Arbitrum 21, none excluded for its owner.
- **Fixtures.** cbXRP's recording is now `__fixtures__/exceptions-2026-12/` (no batch label, nothing replays it), and `batch-2026-12/` is
  the same recording cut to what a VVV-only run reads. As VVV's row must stay byte-identical, the batch was not re-run into the config: a
  run today writes `chainlink-directory 2026-12-11` in `source`. The owner readings were added to all four fixtures by archive calls at each
  recording's own blocks (57046757, 57377827, 68262985 and 68262987), and `lib.ts`'s `readFeedProxy` at those blocks gives the same values.
- **CHANGED TEST INPUT (batch-exceptions.test.ts):** AS RECORDED, cbXRP IS NOW REFUSED. To keep covering its two exception kinds, `input()` gives the XRP
  proxy the recorded owner of VVV's feed; `recorded()` is the recording untouched, and its test expects the refusal.

## R3.5 The REAL batch tool, live and read-only (scratch worktree at `08d9b50c`, the 2026-12 fixture moved aside)
- **VVV alone (10:18:12Z), exit 0.** Its config differs from the committed one in one line: `source`, `2026-12-11` against `2026-12-09`.
- **VVV and cbXRP with cbXRP's two exceptions put back (10:18:15Z), exit 1, nothing on stdout.** VVV passes. cbXRP: `REFUSED: feed owner: owner() of
  0x281F1D237Fa1382d96f7A4fd190500D182042e3b is 0xFaE42741dB0e9719279DA3985245e630981e8A83, which has no code (both RPCs): the owner of a feed proxy can re-point it at once,
  so it must be a contract; no exception lifts this`.

## R3.6 Tests first, and mutants
Round 3's tests and fixtures on `c4daa291`'s code and config (scratch worktree): 40 of 228 fail.
| Change | Red before the change |
|---|---|
| Commit 1 `6b7407ff`, cbXRP out | 16 tests on `c4daa291`'s config (exceptions, provenance, plan pipe, heartbeats, chainlink-feeds, price-feed) |
| Commit 2 `b56fdc3c`, R2-1 | 9 tests (the code accepted every case), and the runbook pin |
| Commit 3 `f82d6dc1`, R2-3 | 7 of the 9 tests of `plan-verify.proxy.test.ts` (8) and `plan.pipe.test.ts` (1) with `plan.ts` and `verify.ts` unchanged, and the runbook pin |
| Commit 4 `08d9b50c`, R2-2 | **This test passes on `c4daa291`**: the check already existed, untested. With the check deleted it is the ONLY one of 175 that fails |
| Commit 5 `170c919c`, the one-reading text | 1 test |

Mutants of this round's code: 24, each removing or weakening one piece (the rule's call, each clause, each RPC, the prints, the JSON, the reader), all 24
caught by `scripts/dca-feeds/`.

## R3.7 Findings (round 3)
### Edge case
- **The rule proves "a contract", not "Chainlink's multisig".** A one-key smart wallet would pass. The owner is printed beside every row so that
  a person can see it; on Base all 16 enabled rows show the same address.
- **A changed aggregator is printed, not BLOCKED**, when the owner is a contract and the RPCs agree (the details ask to print it). To notice a
  re-point between the queue and the execute, compare the two runs' `aggregator() now` column; runbook §9.c says so.
- A BLOCKED older row does not remove VVV's calldata from the JSON: `plan.ts` still exits 1, and the runbook says to stop on ANY BLOCKED.
- The reads use each RPC's latest block and are not pinned to one block. A re-point between the two reads shows as a disagreement (fails closed).
### Test gap (fixed)
- The offline stub `plan-rpc-stub.mjs` keyed rows by token only. ZRO has one address on Base and Arbitrum, so Arbitrum's disabled row hid Base's
  enabled one. It is keyed per chain now. Test code only.
### For the owner (changed nothing)
- **Base WETH stays on its SVR proxy** (round 2 finding, A119b P-1). Its owner is the same contract as the other rows.
- **cbXRP can come back** when `owner()` of `0x281F1D237Fa1382d96f7A4fd190500D182042e3b` reads a contract: add its two exceptions
  (kept in `exceptions-2026-12/exceptions.json`) to a later batch. The tool re-checks everything live.
- `docs/Reports/CHAINLINK-FEED-HEARTBEATS.md` still lacks VVV (owner step, as in rounds 1 and 2).

## R3.8 Evidence 4: verify (round 3)
**Runs: one.** On the last code commit `170c919cbb7d0bd9eb28bbd2dbd8b887a6d9d37d`, with `/opt/homebrew/opt/node@22/bin` first on PATH: **node -v v22.23.5**,
npm 10.9.9. `npm ci` exited 0 at the root and in the executor before any change. origin/main was fetched just before: still `79ed6657`, so no merge.
Load gate: `LC_ALL=C sysctl -n vm.loadavg`, commas to dots, `$2+0 < 10`. Self-test first: `{ 15.66 3 3 }` gave `WAIT`, `{ 9.5 3 3 }` gave `GO`, `{ 10,0 3 3 }` gave
`WAIT`. Live: 3 reading(s), the last `2026-12-11T10:22:42Z GO field2=8.97`. START 2026-12-11T10:22:42Z, END 2026-12-11T10:39:59Z exit 0.
```
=== EVIDENCE ===
branch: feat/dca-feed-batch-2026-12 @ 170c919c (base origin/main @ 79ed6657)
suite:       PASS 12933 tests passed, 0 failed, 616 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1306 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3151-pass/0-fail/0-cancelled node22:3151-pass/0-fail/0-cancelled
diff --stat origin/main...HEAD:
 ... 13 more files
 33 files changed, 4145 insertions(+), 96 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12
RESULT: PASS
=== END EVIDENCE ===
```
(The `diff --stat` is condensed to its total line.)

**SHAs:** last code commit (verified) `170c919cbb7d0bd9eb28bbd2dbd8b887a6d9d37d`. The docs-only commit that holds this section is the branch head after the push; a commit
cannot name its own hash, so the report gives it. Commits: `6b7407ff` cbXRP out, `b56fdc3c` R2-1, `f82d6dc1` R2-3, `08d9b50c` R2-2, `170c919c` test budget and
one text, then this one.
**Compare:** https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12

## R3.9 NOT verified (round 3)
- No transaction was sent, no key was touched and production was never called. The queue, the 48 h delay, the execute and `verify.ts` after it are
  the owner's (runbook §9.c). VVV's queue call was decoded, not simulated, in this round (A119b simulated the same call).
- Who controls the contract that owns the feeds (threshold, signers) was not read here; A119b reports a 4-of-9 Safe.
- Whether and when Chainlink hands the XRP / USD Standard proxy to that contract is unknown. A119b reports the Safe as its `pendingOwner`; not re-read here.
- The deploy behaviour in READ FIRST was read from code and pinned by tests, never observed on a deployed site, as in rounds 1 and 2.
- The real `plan.ts` was not seen BLOCKING on a live chain: no row has such an owner now. The offline tests run the real scripts, and the real
  `batch.ts` refused the live case (R3.5).
- CI was not polled. The PR stays a Draft, **Auditor required**.

# Round 4 (after A119c, 0C/0H; tests and runbook only)

- [x] R3-1 (M): the two tests compare only the 2026-12 rows and VVV's exceptions; counts derived from the config
- [x] R3-2, R3-3 (L): runbook §9
- [x] Evidence 1: the three proofs
- [x] Evidence 2: `git diff --stat` against 887e39d5
- [x] Evidence 3: verify, `node -v`, SHAs, compare link

## R4.1 Evidence 1: the three proofs
Scratch copies (`git archive HEAD`, outside the repo), Node v22.23.5, `npx vitest run scripts/dca-feeds/`. The tracked config was never edited.

**Proof 1, a candidate row appended: green.** The real weekly script, `candidates.ts --chain base --write-config` (read-only: directory GET and
`eth_call`), run 2026-12-11, appended exactly one row, `RLUSD` (disabled, 18-decimal feed).
```
887e39d5 tests:  Test Files 1 failed | 7 passed (8)   Tests 1 failed | 174 passed (175)
   x batch-exceptions.test.ts > its fixture creates exactly one row, VVV, and equals the committed config byte for byte
0abd8db4 tests:  Test Files 8 passed (8)              Tests 175 passed (175)
```
**Proof 2, a later batch recorded in a scratch fixture: green.** A SYNTHETIC offline recording, `__fixtures__/batch-2027-01`, that switches on the
existing disabled `WELL` row through the real `applyBatch` (`WELL:enable`, no reason): the row's own feed, VVV's recorded owner, an invented
aggregator, answer and date. It is not a live reading of WELL.
```
887e39d5 tests:  Test Files 2 failed | 6 passed (8)   Tests 4 failed | 171 passed (175)
   x batch-exceptions.test.ts > its fixture creates exactly one row, VVV, and equals the committed config byte for byte
   x plan-verify.proxy.test.ts > exactly ONE register (VVV), zero BLOCKED, fourteen unchanged; exit 0
   x plan-verify.proxy.test.ts > prints aggregator() and owner(), ... beside every row
   x plan-verify.proxy.test.ts > VVV: the owner has no code, named in the problem and in the table
0abd8db4 tests:  Test Files 8 passed (8)              Tests 175 passed (175)
```
**Proof 3, hand edits: red.** One edit at a time on the config of `0abd8db4`, rewritten with `serializeConfig` so the format check is not what
fails. "This test" is `its fixture creates exactly one row, VVV; the COMMITTED config carries that row and VVV's exceptions as the replay has them`.
Control without an edit: the two changed files, 68/68.

| # | edit | this test | failed in `scripts/dca-feeds/` (of 175) |
|---|---|---|---|
| M1 | VVV row, `maxStaleness` + 1 | red | 17 |
| M2 | VVV row, another feed address | red | 17 |
| M3 | VVV row, same values, key order changed | red | 17 |
| M4 | VVV row, batch label removed | red | 17 |
| M5 | VVV row, `enabled: false` | red | 16 |
| M6 | VVV `category` exception, reason edited | red | 1 (only this test) |
| M7 | VVV `category` exception, token changed | red | 11 |
| M8 | VVV `feedDecimals` exception removed | red | 11 |
| M9 | a third VVV exception added | red | 1 (only this test) |
| M10 | label `2026-12` added to Arbitrum's ARB row | red | 16 |

**Also changed in `plan-verify.proxy.test.ts`:** `not.toContain('cbXRP')` turned red once any later batch added cbXRP, which the runbook says may
happen. It is now "the rows labelled 2026-12 are VVV alone", and the printed symbols must equal the config-derived list, in order (stronger than
the old count of 15).

## R4.2 Findings (round 4)
### Concern
- **A hand edit to a row with NO batch label is no longer caught by any test.** M11, USDC `maxStaleness` + 1: `scripts/dca-feeds/` 175/175;
  `npx vitest run src/ scripts/` fails the same 4 files with and without the edit (the copy has no `.git` and no build); the keeper suite is 3151
  pass, 0 fail. The 887e39d5 test caught it only because it compared the whole file; `origin/main` has no such compare (it holds the 2026-11
  rows only; M12, an AAVE edit, is still red). `plan.ts` would show it as `replace` and `verify.ts` as `FAIL` against the chain. Not fixed: the
  goal limits the compare to 2026-12. A guard would need its own recorded baseline for the unlabelled rows.
- **`plan.ts`'s own header comment still says "Every row's feed proxy is re-read"** (line 12). It is not a test, so this round does not touch it.
- **The runbook keeps the words "every row's feed proxy".** `runbook.test.ts:46` pins them and is outside this round. The same sentence now bounds
  them ("IN ITS SCOPE, which is not every row of the config") and the next names what is left out.
- **§1 of the runbook** ("`aggregator()` and `owner()` of each row's feed proxy", of the table's rows) was left: the goal names §9.
- **Batch 2026-12 was queued before this step 2 existed.** Unless that run's table was kept, the execute run is compared with the reading in §9.c
  (`aggregator()` only). Live `plan.ts --chain base` on 2026-12-11 read the same aggregator for VVV, owner the contract of the other rows, VVV
  still unregistered, 1 register, 0 BLOCKED.

## R4.3 Evidence 2: the round's diff
`git diff --stat 887e39d5` at the verified commit `4d633fc0` (this docs-only commit adds lines to the feedback file alone):
```
 docs/Runbooks/dca-feed-registration.md       | 16 +++++--
 docs/feedback/feat-dca-feed-batch-2026-12.md | 66 ++++++++++++++++++++++++++++
 scripts/dca-feeds/batch-exceptions.test.ts   | 18 ++++++--
 scripts/dca-feeds/plan-verify.proxy.test.ts  | 17 ++++---
 4 files changed, 105 insertions(+), 12 deletions(-)
```
Not one byte of `src/`, `contracts/`, the config or a non-test file under `scripts/dca-feeds/`.

## R4.4 Evidence 3: verify (round 4)
**Runs: one.** `scripts/agent-verify.sh --codeql --keeper` on `4d633fc0655396b47d48172580b8fee7866b56f4`, `/opt/homebrew/opt/node@22/bin` first on
PATH: **node -v v22.23.5**. `npm ci` exited 0 at the root before any change and in the executor before the verify. origin/main fetched before and
after: `79ed6657`, already contained, so no merge. Load gate `$2+0 < 10`, self-test first (`{ 15.66 3 3 }` WAIT, `{ 9.5 3 3 }` GO); 5 readings,
GO at `2026-12-11T14:02:33Z` on `{ 7.10 17.56 16.76 }`. START 14:02:33Z, END 14:19:17Z, exit 0.
```
=== EVIDENCE ===
branch: feat/dca-feed-batch-2026-12 @ 4d633fc0 (base origin/main @ 79ed6657)
suite:       PASS 12933 tests passed, 0 failed, 616 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1306 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3151-pass/0-fail/0-cancelled node22:3151-pass/0-fail/0-cancelled
diff --stat origin/main...HEAD:
 33 files changed, 4432 insertions(+), 96 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12
RESULT: PASS
=== END EVIDENCE ===
```
(The `diff --stat` against origin/main is condensed to its total line.)

**SHAs:** verified `4d633fc0655396b47d48172580b8fee7866b56f4`; the branch head is the docs-only commit that holds this section (a commit cannot
name its own hash, so the report gives it). Round commits: `0abd8db4` R3-1, `92c154f8` R3-2/R3-3, `4d633fc0` proofs, then this one.
**Compare:** https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12

## R4.5 NOT verified (round 4)
- No transaction was sent and production was never called. The VVV execute and `verify.ts` after it are the owner's (runbook §9.c).
- CI was not polled. The PR stays a Draft; it was not touched.


---

# Round 5 (2026-12-14): origin/main merged, and the on-chain check after the owner's execute

The owner executed VVV's registration before this round (Base block 70428174, as the goal states; the receipt was not re-read here).
This round is one ordinary merge and this section. No file was edited by hand except the conflicted feed table.

## Checklist (round 5)
- [x] Signed merge of origin/main, its own commit
- [x] The audited paths are unchanged
- [x] `verify.ts --chain base` passes
- [x] Batch tests and keeper suite on Node 22 and 20 (on Node 20, two batch-tool test files cannot run: R5.4)
- [x] `agent-verify --keeper` on the merge commit

## R5.1 The merge
Merge commit `401d0f733d884e0b54b00f90f13380a7599a8a21`, parents `deb1dd98` (branch) and `27a9f607` (origin/main). Signature check `%G?` = `G`.
One conflict, in `contracts/order-engine/executor/price-sources.js`: main's USDS row (now with `deviationBps: 50`) and the branch's two VVV lines
below the old USDS row. Both sides kept: main's line, then the branch's two lines. The drift test `price-sources.test.mjs` passed 40/40 on the
resolved file. CLAUDE.md and AGENTS.md did not conflict.

## R5.2 Evidence 1: the audited paths
```
$ git diff deb1dd98 HEAD -- scripts/dca-feeds src/config/dca-feed-registrations.json src/lib/order-engine docs/Runbooks/dca-feed-registration.md
(no output)
```
Main has no commits touching those paths since the merge base. Control, a path main did change
(`price-sources.js`): `1 file changed, 9 insertions(+), 3 deletions(-)`.

## R5.3 Evidence 2: `node --no-warnings scripts/dca-feeds/verify.ts --chain base` (Node v22.23.5, public RPCs, on the merge commit, exit 0)
```

== Base (8453) executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0 ==
control  FAIL as required negative: dead address
control  PASS             positive: Base WETH registered feed == config, live ok, left unchanged
PASS  USDC     aggregator 0x68bE4C50235205Ede361ac8244B1ee221CDDA5E2 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  WETH     aggregator 0x05c84a58FE042275b37db038bAAcD15F410c7bB0 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  AERO     aggregator 0xFCDdfb2294beBa43987516371fEBb2E677EB403e owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  COMP     aggregator 0xf4Faa0370d24Cf7307F91af89381C569AF17F900 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  EURC     aggregator 0x9b3d0cCdeD2343CF7FfbAEC5a7ed1DB00B09F996 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  MORPHO   aggregator 0xdFc69e4fcd4C17d14417ce986DF949A8320FB767 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  USDT     aggregator 0x84640bB7b71B0963E8EB57AD379A0B204eb2fdc8 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  VIRTUAL  aggregator 0xf9036c275a07f5Ce669416CA1108388E071d6AB2 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  YFI      aggregator 0x9e086506F7e6c84d6D5EBf59b089E2F819023153 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  ZRO      aggregator 0xC1174E6BB6Bb68a7Bf003f170Fb13b2EfCC7907b owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  cbBTC    aggregator 0x51cE3091Cf646587E02Cad83b580992f8723e718 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  cbETH    aggregator 0x71E021bc2e8a709B72aC7b6036e5B2Bf30F263d0 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  AAVE     aggregator 0xD2035378489BB590a87a5D74aC2a820621B49043 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  LINK     aggregator 0x6B29CEd17Bd1Fc3e1dA6D82aCA5963e9111660d2 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  USDS     aggregator 0x4a42c94ac72879954c91d8958d933D70eaE83F35 owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
PASS  VVV      aggregator 0xe18a8d430d611e79d978cf7396fDa01018b1102b owner 0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b (171 B)
```
- **16 token rows, 0 FAIL.** The goal says 17 tokens. The config has 16 enabled Base rows and all 16 are printed, VVV included.
  With the `control PASS` line for WETH the output has 17 lines that say PASS.
- The keeper table has 17 Base entries. The seventeenth is DAI, which has no row in the config, so `verify.ts` does not judge it. It was read
  directly (`tokenUsdFeeds`, read-only, both RPCs; addresses taken from the keeper table by script; the fields after the feed are feed
  decimals, token decimals, maxStaleness, registered):
```
executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0 (len 42) selector 0xdd719ac2
-- https://mainnet.base.org chainId 8453
positive control VVV: words=5 feed=0xaABc55Ca55D70B034e4daA2551A224239890282F rest=[18, 18, 90000, 1] feedEqualsTable=true
DAI: words=5 feed=0x591e79239a7d679378eC8c847e5038150364C78F rest=[8, 18, 90000, 1] feedEqualsTable=true
negative control dead: words=5 feed=0x0000000000000000000000000000000000000000 rest=[0, 0, 0, 0] feedEqualsTable=null
-- https://base-rpc.publicnode.com chainId 8453
positive control VVV: words=5 feed=0xaABc55Ca55D70B034e4daA2551A224239890282F rest=[18, 18, 90000, 1] feedEqualsTable=true
DAI: words=5 feed=0x591e79239a7d679378eC8c847e5038150364C78F rest=[8, 18, 90000, 1] feedEqualsTable=true
negative control dead: words=5 feed=0x0000000000000000000000000000000000000000 rest=[0, 0, 0, 0] feedEqualsTable=null
```
- VVV's `aggregator()` above equals the value the runbook §9 says to compare it with (compared by script: 0xe18a8d430d611e79d978cf7396fDa01018b1102b).

## R5.4 Evidence 3: the batch's tests and the keeper suite
Batch tests: `CI=true npx vitest run scripts/dca-feeds scripts/chainlink-heartbeats/lib.test.ts src/lib/chains/chainlink-feeds.test.ts src/lib/order-engine/price-feed.test.ts`.
Keeper: `node --test` in `contracts/order-engine/executor`.

| Suite | Node 22.23.5 | Node 20.20.2 |
|---|---|---|
| Batch tests | 11 passed (11); tests 228 passed (228) | 2 failed, 9 passed (11); tests 9 failed, 219 passed (228) |
| Keeper | 3301 tests, 3299 pass, 0 fail, 0 cancelled, 2 skipped | 3301 tests, 3299 pass, 0 fail, 0 cancelled, 2 skipped |

- **The 9 failures on Node 20** are all of `plan-verify.proxy.test.ts` (8) and `plan.pipe.test.ts` (1). Both start `plan.ts` / `verify.ts` with plain
  `node`, and Node 20 cannot load a `.ts` file (`ERR_UNKNOWN_FILE_EXTENSION`). Not from the merge: exported copies of `deb1dd98` fail the same
  9 on Node 20 and pass 9/9 on Node 22; main `27a9f607` fails its `plan.pipe` test on Node 20 and passes it on Node 22. Nothing was changed or skipped.
- The 2 keeper skips need `BASKET_DOUBLES_DSN` and `BASE_FORK_RPC_URL`, unset here.

## R5.5 Evidence 4: verify
Load gate `$2+0 < 10` on `LC_ALL=C sysctl -n vm.loadavg`, started once. `node -v` = `v22.23.5`.
```
gate self-test ok: 15.66 refused, 9.5 passed
start 2026-12-14T19:35:42Z load { 4.74 9.95 7.62 }
node v22.23.5 HEAD 401d0f733d884e0b54b00f90f13380a7599a8a21
tree: 0 changed paths
agent-verify exit 0 end 2026-12-14T19:45:35Z load { 3.54 7.19 7.71 }

=== EVIDENCE ===
branch: feat/dca-feed-batch-2026-12 @ 401d0f73 (base origin/main @ 27a9f607)
suite:       PASS 13242 tests passed, 0 failed, 632 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1332 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      SKIP not requested (--codeql)
keeper:      PASS node20:3299-pass/0-fail/0-cancelled node22:3299-pass/0-fail/0-cancelled
diff --stat origin/main...HEAD:
 33 files changed, 4476 insertions(+), 96 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/dca-feed-batch-2026-12
RESULT: PASS
=== END EVIDENCE ===
```

## R5.6 Findings (round 5)
### Test gap
- `plan.pipe.test.ts` and `plan-verify.proxy.test.ts` cannot run on Node 20. CI runs vitest on Node 22, so CI is not affected.

### Edge case
- Base DAI is in the keeper's feed table with no row in `dca-feed-registrations.json`, so `verify.ts` never re-checks its registration.

## R5.7 NOT verified (round 5)
- CodeQL was not run: the goal's command is `--keeper` only (runbook §9.b names `--codeql --keeper` for the batch build).
- No transaction was sent, production was never called, CI was not polled and the PR was not touched.

## R5.8 Two goal requirements NOT met as written (owner decision needed)
This corrects the round 5 checklist: the ticks for `verify.ts` and for the Node 22 and 20 suites do not mean these two requirements were met.
1. **"PASS for all 17 tokens": 16 passed.** `verify.ts` judges config rows, and enabled Base rows number 16 at the audited head, 15 on main and
   16 after the merge (main's 15 plus VVV). Reaching 17 would need a new config row, which the goal forbids. DAI (R5.3) was read by hand and is
   not a `verify.ts` PASS. The goal says to stop if the check fails; the run had no FAIL and the work went on, on that reading.
2. **"Batch tests on Node 20 and 22": 9 of 228 fail on Node 20** (R5.4). Node 20.20.2 refuses `--experimental-strip-types` (`bad option`), so it
   has no built-in way to load the `.ts` tools these tests start. A pass would need a changed test or tool, or an added loader; none was tried.
