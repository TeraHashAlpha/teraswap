## fix/swap-validation-price-age: long tables (companion of `fix-swap-validation-price-age.md`)

### E3. Every feed: published heartbeat, source, old and new age limit on each side
Source: the Chainlink directory entry (`path`) in `https://reference-data-directory.vercel.app/feeds-mainnet.json`,
`feeds-ethereum-mainnet-base-1.json`, `feeds-ethereum-mainnet-arbitrum-1.json`, read 2026-12-04 (per-feed citations, generated:
`docs/Reports/CHAINLINK-FEED-HEARTBEATS.md`). Old = origin/main f34f8632: screen = `getFeedStalenessSec(feed, 90_000)`,
server = `getFeedStalenessSec(feed, 3600)`. New = `getFeedStalenessSec(feed)`, the same on both sides. Age = one read of
`latestRoundData` from public nodes (ethereum-rpc.publicnode.com, mainnet.base.org, arb1.arbitrum.io/rpc) at
`blocks {"1":26556875,"8453":65989923,"42161":530107106} times {"1":"2026-12-04T12:45:47.000Z","8453":"2026-12-04T12:46:00.000Z","42161":"2026-12-04T12:45:59.000Z"}`.

| Chain | Feed | Proxy | Published | Directory entry | Old screen | Old server | New (both) | Age at read |
|---|---|---|---|---|---|---|---|---|
| Ethereum | 1INCH / USD | `0xc929…61D9` | 24 h | `1inch-usd` | **25 h** | **1 h** | **36 h** | 2 min |
| Ethereum | AAVE / USD | `0x547a…e8a9` | 1 h | `aave-usd` | **25 h** | **1 h** | **1.5 h** | 24 min |
| Ethereum | BAL / USD | `0xdF29…2b5F` | 24 h | `bal-usd` | **25 h** | **1 h** | **36 h** | 3 h 58 min |
| Ethereum | BTC / USD | `0xF403…E88c` | 1 h | `btc-usd` | **25 h** | **1 h** | **1.5 h** | 3 min |
| Ethereum | COMP / USD | `0xdbd0…8bd5` | 1 h | `comp-usd` | **25 h** | **1 h** | **1.5 h** | 21 min |
| Ethereum | CRV / USD | `0xCd62…f33f` | 24 h | `crv-usd` | **25 h** | **1 h** | **36 h** | 3 min |
| Ethereum | DAI / USD | `0xAed0…1ee9` | 1 h | `dai-usd` | **25 h** | **1 h** | **1.5 h** | 39 min |
| Ethereum | ENS / USD | `0x5C00…6E16` | 24 h | `ens-usd` | **25 h** | **1 h** | **36 h** | 21 min |
| Ethereum | ETH / USD | `0x5f4e…8419` | 1 h | `eth-usd` | **25 h** | **1 h** | **1.5 h** | 22 min |
| Ethereum | FRAX / USD | `0xB9E1…BcfD` | 1 h | `frax-usd` | **25 h** | **1 h** | **1.5 h** | 21 min |
| Ethereum | FXS / USD | `0x6Ebc…233f` | 24 h | `fxs-usd` | **25 h** | **1 h** | **36 h** | 15 min |
| Ethereum | LINK / USD | `0x2c1d…127c` | 1 h | `link-usd` | **25 h** | **1 h** | **1.5 h** | 8 min |
| Ethereum | LUSD / USD | `0x3D7a…a3a0` | 24 h | `lusd-usd` | **25 h** | **1 h** | **36 h** | 16 h 32 min |
| Ethereum | MATIC / USD | `0x7bAC…7676` | 24 h | `matic-usd` | **25 h** | **1 h** | **36 h** | 26 min |
| Ethereum | MKR / USD | `0xec1D…84Aa` | 1 h | `mkr-usd` | **25 h** | **1 h** | **1.5 h** | 22 min |
| Ethereum | PEPE / USD | `0x02DE…0f35` | not listed | none | **25 h** | **1 h** | **1 h** | no read |
| Ethereum | RPL / USD | `0x4E15…aA9d` | 24 h | `rpl-usd` | **25 h** | **1 h** | **36 h** | 23 min |
| Ethereum | SNX / USD | `0xDC3E…3699` | 24 h | `snx-usd` | **25 h** | **1 h** | **36 h** | 22 min |
| Ethereum | STETH / USD | `0xCfE5…b4a8` | 1 h | `steth-usd` | **25 h** | **1 h** | **1.5 h** | 22 min |
| Ethereum | SUSHI / USD | `0xCc70…01f7` | 24 h | `sushi-usd` | **25 h** | **1 h** | **36 h** | 5 min |
| Ethereum | UNI / USD | `0x5533…220e` | 1 h | `uni-usd` | **25 h** | **1 h** | **1.5 h** | 16 min |
| Ethereum | USDC / USD | `0x8fFf…18f6` | 23 h | `usdc-usd` | **25 h** | **1 h** | **34.5 h** | 7 h 42 min |
| Ethereum | USDT / USD | `0x3E7d…e32D` | 24 h | `usdt-usd` | **25 h** | **1 h** | **36 h** | 21 h 44 min |
| Ethereum | USDe / USD | `0xa569…F961` | 23 h | `usde-usd` | **25 h** | **1 h** | **34.5 h** | 1 h 14 min |
| Ethereum | YFI / USD | `0xA027…b0E1` | 24 h | `yfi-usd` | **25 h** | **1 h** | **36 h** | 15 min |
| Ethereum | APE / USD | `0xD10a…7056` | 24 h | `ape-usd` | 36 h | 36 h | 36 h | 2 min |
| Ethereum | GRT / ETH | `0x17D0…F1C1` | 24 h | `grt-eth` | 36 h | 36 h | 36 h | no read |
| Ethereum | LDO / ETH | `0x4e84…18dB` | 24 h | `ldo-eth` | 36 h | 36 h | 36 h | 55 min |
| Ethereum | PAXG / USD | `0x9944…f8C3` | 24 h | `paxg-usd` | 36 h | 36 h | 36 h | 1 h 04 min |
| Ethereum | SHIB / ETH | `0x8dD1…7C61` | 24 h | `shib-eth` | 36 h | 36 h | 36 h | 1 h 28 min |
| Ethereum | WBTC / BTC | `0xfdFD…BB23` | 24 h | `wbtc-btc` | 36 h | 36 h | 36 h | 15 h 02 min |
| Base | AAVE / USD | `0x3d67…8e07` | 24 h | `aave-usd` | 36 h | 36 h | 36 h | 9 min |
| Base | AERO / USD | `0x4EC5…cfF0` | 24 h | `aero-usd` | 36 h | 36 h | 36 h | 3 min |
| Base | CBETH / ETH | `0x806b…440b` | 24 h | `cbeth-eth` | 36 h | 36 h | 36 h | 22 h 05 min |
| Base | CBETH / USD | `0xd781…817d` | 20 min | `cbeth-usd` | 30 min | 30 min | 30 min | 3 min |
| Base | COMP / USD | `0x9DDa…A428` | 24 h | `comp-usd` | 36 h | 36 h | 36 h | 22 min |
| Base | DAI / USD | `0x591e…C78F` | 24 h | `dai-usd` | 36 h | 36 h | 36 h | 15 h 12 min |
| Base | ETH / USD | `0x7104…Bb70` | 20 min | `eth-usd-shared-svr-2 (by aggregator)` | 30 min | 30 min | 30 min | 2 min |
| Base | EURC / USD | `0xDAe3…8250` | 24 h | `eurc-usd` | 36 h | 36 h | 36 h | 9 h 24 min |
| Base | LINK / USD | `0x17CA…9D65` | 24 h | `link-usd` | 36 h | 36 h | 36 h | 8 min |
| Base | MORPHO / USD | `0xe95e…2bF6` | 24 h | `morpho-usd` | 36 h | 36 h | 36 h | 15 min |
| Base | USDC / USD | `0x7e86…bc6B` | 24 h | `usdc-usd` | 36 h | 36 h | 36 h | 23 h 41 min |
| Base | USDS / USD | `0x2330…2930` | 24 h | `usds-usd` | 36 h | 36 h | 36 h | 22 h 04 min |
| Base | USDT / USD | `0xf19d…21F9` | 24 h | `usdt-usd` | 36 h | 36 h | 36 h | 23 h 41 min |
| Base | VIRTUAL / USD | `0xEaf3…19F7` | 24 h | `virtual-usd` | 36 h | 36 h | 36 h | 3 min |
| Base | YFI / USD | `0xD40e…3548` | 24 h | `yfi-usd` | 36 h | 36 h | 36 h | 22 min |
| Base | ZRO / USD | `0xdc31…bfEB` | 24 h | `zro-usd` | 36 h | 36 h | 36 h | 25 min |
| Base | cbBTC / USD | `0x07DA…9f9D` | 20 min | `cbbtc-usd` | 30 min | 30 min | 30 min | 2 min |
| Base | cbETH-ETH Exchange Rate | `0x868a…5F04` | 24 h | `cbeth-eth-exchange` | 36 h | 36 h | 36 h | 22 h 03 min |
| Arbitrum | AAVE / USD | `0xaD1d…D034` | 24 h | `aave-usd` | 36 h | 36 h | 36 h | 9 min |
| Arbitrum | ARB / USD | `0xb2A8…48D6` | 24 h | `arb-usd` | 36 h | 36 h | 36 h | 0 min |
| Arbitrum | COMP / USD | `0xe7C5…5884` | 1 h | `comp-usd` | 1.5 h | 1.5 h | 1.5 h | 22 min |
| Arbitrum | CRV / USD | `0xaebD…9325` | 1 h | `crv-usd` | 1.5 h | 1.5 h | 1.5 h | 3 min |
| Arbitrum | DAI / USD | `0xc5C8…eCfB` | 24 h | `dai-usd` | 36 h | 36 h | 36 h | 19 h 07 min |
| Arbitrum | ETH / USD | `0x639F…a612` | 1755 s | `eth-usd` | 2633 s | 2633 s | 2633 s | 0 min |
| Arbitrum | LDO / USD | `0xA43A…fE64` | 24 h | `ldo-usd` | 36 h | 36 h | 36 h | 22 min |
| Arbitrum | LINK / USD | `0x86E5…12CB` | 1755 s | `link-usd` | 2633 s | 2633 s | 2633 s | 25 min |
| Arbitrum | MAGIC / USD | `0x47E5…202d` | 24 h | `magic-usd` | 36 h | 36 h | 36 h | 3 min |
| Arbitrum | PENDLE / USD | `0x6685…3433` | 24 h | `pendle-usd` | 36 h | 36 h | 36 h | 22 min |
| Arbitrum | SUSHI / USD | `0xb2A8…147C` | 24 h | `sushi-usd` | 36 h | 36 h | 36 h | 3 min |
| Arbitrum | UNI / USD | `0x9C91…2720` | 24 h | `uni-usd` | 36 h | 36 h | 36 h | 0 min |
| Arbitrum | USDC / USD | `0x5083…4aD3` | 255 s | `usdc-usd` | 383 s | 383 s | 383 s | 0 min |
| Arbitrum | USDT / USD | `0x3f3f…DdE7` | 255 s | `usdt-usd` | 383 s | 383 s | 383 s | 2 min |
| Arbitrum | WBTC / USD | `0xd0C7…6d57` | 24 h | `wbtc-usd` | 36 h | 36 h | 36 h | 0 min |

64 feeds; 25 change (bold, all on mainnet: the 24 newly recorded and PEPE/USD), 39 keep the same limit on both
sides. "no read": PEPE/USD has no contract code (unresolved, ADR-018); GRT/ETH failed once on the public node at that block and
answered on a re-read minutes later. Plus one recorded heartbeat no price path reads: Base USDC/USD `usdc-usd-svr`
`0x4581…9061` (the feed the Base OrderExecutor registers), 24 h published = 24 h recorded, unchanged.

### E3b. Tokens that gain or lose a price at that moment (same read)
60 configured tokens on the three chains. Each leg judged by its own age against its own limit (composition: both legs;
direct-preferred: the direct feed, else the composition).

| Token (chain 1) | Feed age | Old screen | Old server | New, screen and server |
|---|---|---|---|---|
| USDC `0xA0b8…eB48` | 7 h 42 min | priced | **refused** | priced |
| USDT `0xdAC1…1ec7` | 21 h 44 min | priced | **refused** | priced |
| USDe `0x4c9E…68b3` | 1 h 14 min | priced | **refused** | priced |
| LUSD `0x5f98…a5A0` | 16 h 32 min | priced | **refused** | priced |
| BAL `0xba10…4E3D` | 3 h 58 min | priced | **refused** | priced |

5 tokens gain a server price; no token loses a price on either side; the other 55 keep their verdict. What would lose a screen
price under the new rule: a token on one of the 10 hourly mainnet feeds (ETH/USD, BTC/USD and 8 more) whose round is between
1.5 h and 25 h old; none was at this read (oldest hourly round: DAI/USD, 39 min).

### E4. Visible text, before and after
One sentence, `CHAINLINK_STALENESS_CLAIM` (`src/config/product-claims.ts:355`), read by all four surfaces: v1 landing
(`src/components/LandingBelowFold.tsx:639`), v1 Docs (`src/components/DocsPage.tsx:420`), v2 landing
(`src/ui/v2/landing/Sections.tsx:123`), v2 Docs (`src/ui/v2/docs-legal/DocsTabV2.tsx:386`). No surface file changed.

| | Sentence |
|---|---|
| Before | Prices older than 60 min are rejected (feeds with a published heartbeat use a per-feed limit). |
| After | Prices are rejected when older than 1.5 times their feed's published heartbeat, or 60 minutes for a feed with no recorded heartbeat. |

Its only numbers are `HEARTBEAT_STALENESS_FACTOR` and `NO_HEARTBEAT_STALENESS_SEC / 60` (pinned: `product-claims.test.ts`); no em
dash. Not visible, changed with it: `VERIFICATION_CHECKS` `chainlink-staleness.provedBy` → `src/lib/chains/chainlink-feeds.ts`.

## Round 2 (goal 145b, A116): tables

### R1. S-1, how each side is decided (`swap-checks.ts:180-226`)
"Price" = a server reference price for that token (DefiLlama, or the server Chainlink leg); "decimals" = server decimals
(`resolveTokenDecimals`: native 18, the chain's catalog, else one aborted-at-2.5 s `decimals()` read answering 0 to 36).
The worst row of the two sides decides; the input side is never dropped to value the trade from the output alone.

| This side: price | This side: decimals | Decision |
|---|---|---|
| yes | yes | as origin/main: `validateSwapPrice` with the server decimals (deviation below -8% → 422 PRICE_GUARD; above 10,000 USD with a price missing or of low confidence → 422) |
| yes | no | 422 ORACLE_UNAVAILABLE whatever the value and `unpricedAck` (`:184`): its value is unknown, so it is taken as above 10,000 USD (owner, 2026-12-04). A116's 30,000 USD input with a quote at 30% of fair lands here |
| no | yes | as origin/main: the no-price consent path (409 `unpriced_ack_required` unless `unpricedAck === true`) and the price check as before |
| no | no | other side valued above 10,000 USD → 422 ORACLE_UNAVAILABLE (`:188`); else 409 `unpriced_ack_required` unless `unpricedAck === true` (`:207`); with the ack, 200 with no deviation check (`:226`), as main's consent path |

### R2. S-1 differential: 1,200 seeds, origin/main 4bc9967e (golden) against this branch, truthful request decimals
`src/app/api/swap/route.no-decimals.differential.test.ts`, seed 0x145b; golden sha1 e747fb96, written on 4bc9967e with `SWAP_S1_DIFFERENTIAL_WRITE=1`.

| main → branch | Seeds | Why it is intended |
|---|---:|---|
| refused on main → executable here | **0** | the S-1 rule (on 2e10c6c6: 40 seeds, all 422 PRICE_GUARD → 200) |
| identical, decimals on both sides | 671 | the path round 1 already proved byte-identical |
| 200 → 422 ORACLE_UNAVAILABLE, a priced side without decimals | 142 | main valued that side with the request's decimals; the server cannot, so its value is unknown |
| 422 PRICE_GUARD → 422 ORACLE_UNAVAILABLE, a priced side without decimals | 108 | refused on both; here before the deviation or the high-value rule can be computed |
| 200 → 409 unpriced_ack_required, a side without price or decimals | 48 | main let a small trade through with one side unpriced (fail-open); the pair is unpriceable, so consent first |
| 422 PRICE_GUARD → 422 ORACLE_UNAVAILABLE, a side without price or decimals | 58 | refused on both above 10,000 USD: main "DefiLlama is unreachable", here 145b §1 |
| same: 200, a side without price or decimals | 81 | `unpricedAck: true` on a pair whose side without decimals has no price: the consent path, as main |
| same: 409, a side without price or decimals | 92 | neither side valued: today's no-price rule, as main |
| total | 1,200 | |

### R3. S-2, every reader of a Chainlink round's age in `src/` (grep `latestRoundData` / `updatedAt`, 2026-12-04)

| Reader | file:line | Rule | Status |
|---|---|---|---|
| Server legs (`evaluateFeedLeg`, used by `fetchChainlinkPriceRaw` and the swap check) | `chainlink.ts:380`, `:461` | `getFeedStalenessSec(feed)` | the one rule; agreement test |
| Swap screens (`useChainlinkPrice`) | `useChainlinkPrice.ts:402-409` | `getFeedStalenessSec` per leg | the one rule; agreement test |
| Depeg legs (`useDepegCheck` → `priceFromValidRound`) | `useDepegCheck.ts:127-128`, `depeg-gate.ts:167` | `getFeedStalenessSec` per leg | the one rule |
| v1 conditional-order monitor (`getChainlinkPriceUSD`) | `price-monitor.ts:91` | WAS a flat 3600 s; NOW `getFeedStalenessSec(feedAddress)` | CHANGED (e7d587db); third reader of the agreement test |
| Historical round search (`fetchHistoricalPrice`) | `chainlink.ts:679` | integrity only; it looks for a PAST round at a target age | outside: not the age of a current price |
| Swap price tier quorum (`freshQuote`) | `price-quorum.ts:84-89` (600 s, `:40`), fed by `fetchChainlinkPriceRaw` (`api/swap-price-tier/route.ts:87`) | the one rule first, then a quote at most 600 s old, for every source alike | outside: mirrors the keeper's quorum freshness (`order-floor.js:53`, ADR-024); changing it breaks keeper parity |
| v1 `OrderDashboard` LivePrice | `OrderDashboard.tsx:186-195` | no age check (answer > 0) | outside (owner): display only |
| v2 `OrdersTab` LivePrice | `OrdersTab.tsx:57` | no age check | outside (owner): display only |
| `useEthGasCost` | `useEthGasCost.ts:34-52` | no age check | outside (owner): gas-cost estimate |
| EUR/USD display | `api/fiat/eur-usd/route.ts:66`, `eur-usd-feed.ts:97-103` | the feed row's `maxStaleness` (90,000 s for a 86,400 s heartbeat), plus the FX-weekend window | outside (owner): its own rule |
| L2 sequencer uptime | `sequencer-check.ts:117` | grace `SEQUENCER_GRACE_PERIOD_SEC` (3600 s) since `startedAt` | outside: not a price |
| Keeper (reported, not changed) | `executor/price-sources.js:340-344`, `order-floor.js:53-59` | answer > 0, complete round, quote age ≤ `MAX_PRICE_AGE_SEC` 600 s (env, clamped 30 to 86,400) | Do NOT: keeper |
| OrderExecutor V3 on chain (reported) | `TeraSwapOrderExecutorV3.sol:133`, `:1057-1058`, `:1122-1125` | per-feed `maxStaleness`, else `MAX_STALENESS` 300 s | Do NOT: contracts |

The monitor's 55 direct feeds (`getChainlinkFeed`, every configured token): mainnet 24 longer / 1 same; Base 13 longer / 2 shorter
(1800 s); Arbitrum 11 longer / 4 shorter (382 s, 2632 s); the longest 129,600 s. Its consumer, `ConditionalOrderPanel.tsx:267-285`,
shows the price and pre-fills the default trigger (stop loss 90%, take profit 120%); nothing is enforced on it.

### R4. Mutants (each applied, run, reverted with `git checkout`; logs in the evidence folder)

| Mutant | Where | Red |
|---|---|---|
| no decimals treated as fine (`sideWithoutDecimals = false`) | `swap-checks.ts:180` | 9: Auditor scenarios 1, 3, 4, 5; `route.decimals.test.ts` 3; the differential 2. Scenario 2 (decimals 0) stays green: 0 is a real answer, no side lacks decimals |
| flat 60 minutes back | `price-monitor.ts:91` | 5: agreement 4, `price-monitor.test.ts` 1 |
| `Math.round` back | `chainlink-feeds.ts:295` | 5: `chainlink-feeds.test.ts` 2, `scripts/chainlink-heartbeats/lib.test.ts` 1, agreement 2 |
| the deadline does not abort (S-3) | `token-decimals.ts:67` | 1: `token-decimals.test.ts` |

### R5. Changed expectations (each in CAPITALS in its file)

| File:line | Was | Now | Item |
|---|---|---|---|
| `src/app/api/swap/route.decimals.test.ts:148` (round 1's :139) | 200, executable below 10,000 USD with no deviation check | 409 unless `unpricedAck === true` (non-boolean acks 409 too) | S-1 |
| `src/app/api/swap/route.decimals.test.ts:133` | 409, both sides off-catalog and DefiLlama-priced | 422 ORACLE_UNAVAILABLE, with or without the ack | S-1, owner |
| `src/lib/price-monitor.test.ts:86` | stale = older than 3600 s | older than the feed's own limit (mainnet ETH/USD 5400 s) | S-2 |
| `src/lib/chains/chainlink-feeds.test.ts:96`, `:421` | `Math.round(hb * 1.5)` | `Math.floor(hb * 1.5)` | floor |
| `src/lib/chains/price-age-agreement.test.ts:80` | `Math.round(hb * 1.5)` | `Math.floor(hb * 1.5)` | floor |
| `scripts/chainlink-heartbeats/lib.test.ts:52` | `Math.round` | `Math.floor` | floor |

Not expectations, recorded: the decimals mock now stands for `readErc20Decimals` (the raw read) in `route.test.ts`,
`swap-checks.parity.test.ts`, `route.differential.test.ts` (golden unchanged), `v1/swap/route.test.ts`, `route.decimals.test.ts`,
`token-decimals.test.ts`; two call-argument checks gained `expect.any(AbortSignal)` (S-3). The E3 table above is round 1's
measurement: since e1a00eaf the four Arbitrum limits it lists as 383 s and 2633 s are 382 s and 2632 s
(`docs/Reports/CHAINLINK-FEED-HEARTBEATS.md` regenerated by its script; those four cells are the whole diff).
