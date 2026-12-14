# Evidence: feat/split-dca-keeper-owner-decisions (goal 162)

The tables behind `feat-split-dca-keeper-owner-decisions.md`. Addresses and feed numbers below were written by scripts from
the directory and the chain. Executor = `contracts/order-engine/executor/`.

## 1. Failing first, per commit

| Commit | On the code before it | With it |
|---|---|---|
| 66a0fc9f A | `basket-peg` 6 of 8 fail; `basket-prices` does not load (no `readPegFeed`); `basket-scheduler` 5 of 328 fail | 8/8, 21/21, 328/328; `basket-coordinator` 482/482, `price-sources` 40/40 |
| a55ef032 B | `basket-decision-age` 5 of 6 fail (the ordinary context's control passes) | 6/6 |
| a0d40633 C | `basket-scheduler` 7 of 336 fail, `basket-coordinator` 8 of 490, the property file 4 of 12 (P3 with 67 544 violations, P5 with 14, both "is not vacuous" tests), `basket-stopped-leg` 7 of 8 | all pass; whole suite 3 212 pass, 0 fail |
| 0f61d60d D | `basket-step-slow` 19 of 21 fail (the two controls pass) | 21/21; whole suite 3 234 pass, 0 fail |
| f26e7c8b docs | `basket-spec-numbers` 5 of 5 fail on the old documents | 5/5 |

"Before" for C is the scheduler and the coordinator of origin/main (property file), or the previous commit's wiring.

## 2. Feeds: the directory and the chain (A.1 to A.3)

Chainlink's reference directory for Base, read through `scripts/dca-feeds/directory.ts` (202 entries, 2026-12-11T16:21:35Z). The
plain entry is the one `batch-lib.ts isPlainProxy` accepts; none of these proxies is listed as another entry's secondary
(SVR) proxy.

| Name | Path | Plain proxy | Deviation threshold | Heartbeat (s) | Decimals | Entries of that name |
|---|---|---|---|---|---|---|
| USDS / USD | `usds-usd` | `0x2330aaE3bca5F05169d5f4597964D44522F62930` | 0.5 % | 86400 | 8 | 1 (1 plain) |
| EURC / USD | `eurc-usd` | `0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250` | 0.3 % | 86400 | 8 | 3 (1 plain) |
| EUR / USD | `eur-usd` | `0xc91D87E81faB8f93699ECf7Ee9B44D11e1D53F0F` | 0.1 % | 3600 | 8 | 1 (1 plain) |
| USDT / USD | `usdt-usd` | `0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9` | 0.3 % | 86400 | 8 | 3 (1 plain) |
| DAI / USD | `dai-usd` | `0x591e79239a7d679378eC8c847e5038150364C78F` | 0.3 % | 86400 | 8 | 1 (1 plain) |

On-chain, `mainnet.base.org` block 69078601; `base-rpc.publicnode.com` block 69078633 answered the same:

| Proxy of | description() | decimals() | owner() | Latest answer |
|---|---|---|---|---|
| USDS / USD | "USDS / USD" | 8 | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` (171 bytes of code) | 0.99987261 at 2026-12-11T14:44:14.000Z |
| EURC / USD | "EURC / USD" | 8 | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` (171 bytes of code) | 1.07917748 at 2026-12-11T14:52:48.000Z |
| EUR / USD | "EUR / USD" | 8 | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` (171 bytes of code) | 1.07859 at 2026-12-11T15:47:02.000Z |
| USDT / USD | "USDT / USD" | 8 | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` (171 bytes of code) | 0.99932152 at 2026-12-11T13:07:00.000Z |
| DAI / USD | "DAI / USD" | 8 | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` (171 bytes of code) | 0.999649 at 2026-12-10T21:35:35.000Z |

Registered on the Base V3 executor (`tokenUsdFeeds`, both RPCs):

| Pair | Token | Registered | maxStaleness | Feed equals the keeper's table |
|---|---|---|---|---|
| DAI / USD | `0x50c5725949a6f0c72e6c4a641f24049a917db0cb` | true | 90000 s | true |
| EURC / USD | `0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42` | true | 90000 s | true |
| USDT / USD | `0xfde4c96c8593536e31f229ea8f37b2ada2699bb2` | true | 90000 s | true |
| USDS / USD | `0x820c137fa70c8691f0e44dc420a5e53c168921dc` | true | 90000 s | true |

The shipped table checked again at 16:54Z (`price-sources.js` has not changed since a55ef032), the same function on broken copies
as the negative control:

```
directory: 202 entries at 2026-12-11T16:54:48.479Z; 5 table entries checked: DAI / USD, EURC / USD, USDT / USD, USDS / USD, EUR / USD

mainnet.base.org block 69088567
  DAI / USD 0x591e79239a7d679378eC8c847e5038150364C78F (len 42) 30 bps: matches
  EURC / USD 0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250 (len 42) 30 bps: matches
  USDT / USD 0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9 (len 42) 30 bps: matches
  USDS / USD 0x2330aaE3bca5F05169d5f4597964D44522F62930 (len 42) 50 bps: matches
  EUR / USD 0xc91D87E81faB8f93699ECf7Ee9B44D11e1D53F0F (len 42) 10 bps heartbeat 3600: matches
  control, EURC on an SVR-enabled proxy: caught (feed is not the plain proxy)
  control, EURC with 0.5 %: caught (deviation 50 bps, directory 0.3 %)
  control, the peg with a 86 400 s heartbeat: caught (heartbeat 86400, directory 3600)
  control, the peg pointing at EURC / USD: caught (feed is not the plain proxy; description "EURC / USD")
  control, the peg with 18 decimals: caught (decimals 8)

base-rpc.publicnode.com block 69088602
  DAI / USD 0x591e79239a7d679378eC8c847e5038150364C78F (len 42) 30 bps: matches
  EURC / USD 0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250 (len 42) 30 bps: matches
  USDT / USD 0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9 (len 42) 30 bps: matches
  USDS / USD 0x2330aaE3bca5F05169d5f4597964D44522F62930 (len 42) 50 bps: matches
  EUR / USD 0xc91D87E81faB8f93699ECf7Ee9B44D11e1D53F0F (len 42) 10 bps heartbeat 3600: matches
  control, EURC on an SVR-enabled proxy: caught (feed is not the plain proxy)
  control, EURC with 0.5 %: caught (deviation 50 bps, directory 0.3 %)
  control, the peg with a 86 400 s heartbeat: caught (heartbeat 86400, directory 3600)
  control, the peg pointing at EURC / USD: caught (feed is not the plain proxy; description "EURC / USD")
  control, the peg with 18 decimals: caught (decimals 8)
```

## 3. The weekend report (A.7)

Every EUR / USD and EURC / USD round on Base from 27 Nov to 11 Dec 12:00 UTC, identical on the two RPCs.

```
EUR / USD mainnet.base.org: 401 rounds from 2026-11-27T00:58Z to 2026-12-11T11:57Z
EUR / USD base-rpc.publicnode.com: 401 rounds from 2026-11-27T00:58Z to 2026-12-11T11:57Z same as the first RPC: true
EURC / USD mainnet.base.org: 30 rounds from 2026-11-27T15:16Z to 2026-12-11T08:43Z
EURC / USD base-rpc.publicnode.com: 30 rounds from 2026-11-27T15:16Z to 2026-12-11T08:43Z same as the first RPC: true

EUR / USD gaps over 7200 s between two rounds:
EUR / USD largest gap: 3631 s

weekend 27-29 Nov (2026-11-27T22:00:00Z to 2026-11-29T22:00:00Z): EUR / USD 48 rounds, 2 distinct answers; EURC / USD 2 rounds
  largest age of the peg round inside it: 3603 s (limit 7200 s)

weekend 4-6 Dec (2026-12-04T22:00:00Z to 2026-12-06T22:00:00Z): EUR / USD 48 rounds, 5 distinct answers; EURC / USD 7 rounds
  largest age of the peg round inside it: 3601 s (limit 7200 s)

Daily EURC leg, 14 ticks (both weekends inside), tick at each of the 1440 minutes of the day: ticks with no usable peg -> minutes [[0,1440]]
worst minute: none (0 skipped)
largest |EURC / EUR - 1| at those ticks: 0.5523 % at 2026-12-09T19:40Z; with bandAdd 0.4 % against a 1 % band: in
largest |EURC - 1 USD| over the same rounds: 9.37 %
```

The feed did not go quiet at weekends: it kept its one-hour heartbeat and barely moved (2 and 5 distinct answers).
A daily EURC leg would have skipped **0 ticks of 14**, at any minute of the day. The detector's positive control, the same
script with a limit just under the heartbeat (3 590 s in place of 7 200 s):

```
Daily EURC leg, 14 ticks (both weekends inside), tick at each of the 1440 minutes of the day: ticks with no usable peg -> minutes [[0,1385],[1,55]]
worst minute: 0h23 after 12:00 UTC (1 skipped)
```

What it does not show: a weekend on which the feed stops. Then the leg has no price and skips those ticks (point A.4).

## 4. C.1: can an order leave `failed`

| Where `failed` is written | Condition |
|---|---|
| `executor.js:1620` `handleExecutionFailure` | a permanent cause (allowance, balance, nonce) at once, or the 8th order miss in a row |
| `executor.js:1288` `failUnexecutable` | an order that can never execute; only from `active` |
| `executor.js:900` `failRouteNotCommitted` | a route that does not match the signed hash; only from `active` |

Nothing takes an order out of `failed` on purpose: `lockOrder` (1474) starts from `active` only, `unlockStaleOrders` (1928) goes
from `executing` only, the API's cancel (`src/app/api/orders/[id]/route.ts:167`) starts from `active` only, and no migration,
trigger or SQL function writes it. Two writes do not filter on the status: `updateOrderStatus(id, "active")` (1494) and the
patch of a fill found on-chain (`reconcile.js:133`). So only a race between two keeper processes, a late reconcile or a manual
edit brings one back; the property P5 covers that case.

What follows for the user: a USDC balance or allowance short for a moment fails the leg at once, and the basket goes on without
that leg for good.

## 5. C.8: the pace when a leg stays `active` and reverts at every tick

`makeScenario` of the property harness, 300 baskets, soft mode, no stable leg, a price at every tick, N from 6 to 86.

```
300 baskets (soft, no stable leg, a price at every tick); leg r = seed mod 3
tick at which the other two are complete / N, healthy: median 1.00, p10 0.78, p90 1.00, min 0.35, max 1.00
tick at which the other two are complete / N, leg r reverting: median 0.78, p10 0.62, p90 0.90, min 0.35, max 1.00
tick at which the other two are complete / N, leg r stopped: median 0.98, p10 0.91, p90 0.99, min 0.52, max 0.99
chunks ahead of their own calendar at the worst tick, reverting (share of their chunks): median 0.23, p10 0.08, p90 0.37, min 0.00, max 0.50
chunks ahead of their own calendar at the worst tick, stopped: median 0.00, p10 0.00, p90 0.00, min 0.00, max 0.00
chunks ahead of the healthy life at the worst tick (share of their chunks): median 0.24, p10 0.08, p90 0.35, min 0.00, max 0.50
chunks of the other two bought in one tick, the most: median 2.00, p10 1.00, p90 3.00, min 1.00, max 4.00
sends of leg r that revert, if every pick is sent once (per basket): median 72.00, p10 24.00, p90 148.00, min 10.00, max 176.00
baskets where the other two are complete by the last grace tick: healthy 300, reverting 300, stopped 300
{"seed":2,"N":32,"nr":6,"M":26,"healthyDone":26,"revertingDone":26,"stoppedDone":30,"aheadHealthy":0,"aheadOwnCalendar":4,"stoppedAheadOwnCalendar":0,"attempts":22,"maxPerTick":1}
{"seed":4,"N":32,"nr":8,"M":24,"healthyDone":31,"revertingDone":25,"stoppedDone":30,"aheadHealthy":6,"aheadOwnCalendar":4,"stoppedAheadOwnCalendar":0,"attempts":68,"maxPerTick":1}
{"seed":19,"N":32,"nr":13,"M":19,"healthyDone":23,"revertingDone":19,"stoppedDone":30,"aheadHealthy":4,"aheadOwnCalendar":7,"stoppedAheadOwnCalendar":0,"attempts":54,"maxPerTick":2}
```

Reading: the reverting leg stays in the calendar, so its missing chunks stay due and the catch-up gives them to the other two.
Those finish early (median 78 % of the order, against 100 % healthy) and run ahead of their own calendar by a median of 23 % of
their chunks, 50 % at worst. They never buy more than their own count, and all 300 baskets complete both. With the leg stopped,
the other two follow their own calendar exactly. In the shipped keeper a mined revert is an `order` miss
(`retry-policy.js:337`), so eight in a row mark the order `failed`; from there the leg is stopped and the pace is the stopped one.
Nothing was changed for this.

## 6. Properties (`basket-coordinator.property.test.mjs`, 300 seeds per family)

| Family | Decisions | With a stopped leg | Of them with something due | Notes |
|---|---|---|---|---|
| stop: a leg stops at a random tick | 14 673 | 6 945 | 4 090 | 95 polls with a stored pick on the stopped leg: none returned |
| return: it comes back later | 14 192 | 3 590 | 2 217 | 198 legs returned, 141 inside a decided tick, 198 picked again |
| storm: random stops, returns and faults | 14 403 | 6 269 | 3 718 | 2 047 polls with a stored pick on a stopped leg: none returned |

P1 to P5 hold in all of them. P5's precondition: a leg that returns after the decision of the LAST grace tick has no tick left,
so it cannot be picked again; the property asks it of a leg that returns with a tick still to decide. The shipped-cycle property
test (12 seeds, faults, two processes) gained check (f), a stopped leg is never sent: 30 decisions and 11 fills beside one.

All vectors of `fixtures/basket-dca` match pick for pick (`basket-scheduler.test.mjs`).

## 7. Mutants (`node adr028-mutants.mjs D1 D2 D3 D4 D5 D6 D7 D8 D9`)

D1 to D7 are the goal's seven, in its order; D8 and D9 are two more. Control: 942 pass, 0 fail.

| Id | Fault | File | Result | One test that kills it |
|---|---|---|---|---|
| D1 | 162 A the band tested against 1 for EURC | `basket-scheduler.js` | KILLED (5 failing) | in band: 1.0790 USD with the euro at 1.0785; the journal holds the USD price, both thresholds added, the peg and the verdict |
| D2 | 162 A bandAdd without the peg's own deviation | `basket-prices.js` | KILLED (6 failing) | out of band on each side of the peg: 0.7% under and 0.7% over, with bandAdd 0.4% against a 1% band |
| D3 | 162 B the decision's 3 600 s leaking into the ordinary quote context | `price-sources.js` | KILLED (5 failing) | the ordinary context on the same quotes: 600 s, not one second more |
| D4 | 162 C a stopped leg picked | `basket-scheduler.js` | KILLED (9 failing) | P1: a stopped leg is never picked, and never returned as executable |
| D5 | 162 C a stopped leg still counted in the calendar | `basket-scheduler.js` | KILLED (4 failing) | the calendar is the other legs': M and the done count leave the stopped leg out, at every tick |
| D6 | 162 C a stopped leg refusing the basket | `basket-coordinator.js` | KILLED (16 failing) | P3: after a stop at any tick, in soft mode with a price at every tick, both other legs are complete by the last grace tick; a stopped leg never refuses the basket |
| D7 | 162 D the R3-1 clock replaced by a count (11 hits: the same as 5 minutes at one cycle every 30 s) | `basket-wiring.js` | KILLED (14 failing) | cycles 60000 ms apart, each at its deadline with nothing decided: one event, in the first cycle at least 5 minutes after the first (cycle 6), and no other |
| D8 | 162 C a pick stored before its leg stopped is still offered | `basket-coordinator.js` | KILLED (3 failing) | a pick stored before the leg stopped is not returned, and the other legs' picks of the same tick are |
| D9 | 162 D basket_capable refreshed while the basket step is slow | `basket-capability.js` | KILLED (3 failing) | good reads, a slow step: `true` is not refreshed; no `false` is written (the stamp ages out); refreshed again once it is over |

The 36 older basket mutants (B1 to B24, C1 to C6c) on this code: 36 of 36 killed.

## 8. Changed expectations (in CAPITALS in the tests)

| Test | Change | Decision |
|---|---|---|
| `basket-prices.test.mjs:57` | four Base stables have a threshold, not two | A.1, A.2 |
| `basket-coordinator.test.mjs:1581` | one more reason, `leg_stopped` | C.2 |
| `basket-coordinator.test.mjs:1844`, `basket-coordinator.property.test.mjs:261` | `cancelled`, `expired`, `failed` no longer refuse the basket | C.2 |
| `basket-scheduler.test.mjs:187` | the vectors show every reason but `stopped`, which the engine does not have | C.4 |
| `basket-visibility.test.mjs:171, 189, 204` | blocked baskets are made with `executed` and chunks left, not `cancelled` | C.3 |
| `basket-visibility.test.mjs:127, 151`, `basket-idle-path.test.mjs:66`, `basket-scale.test.mjs:162`, `basket-read-failing.fixture.mjs:267`, `runbook-basket-section.test.mjs:48, 76` | `stopped=N` on the line and in `/health` | C.7 |
| `ops-alert-cooldown.test.mjs:53`, `runbook-basket-section.test.mjs:62` | two more alert kinds; `basket-leg-stopped` is never held back | C.7, D |

## 9. Verification

One run, on the last code commit, started 2026-12-11T16:59:42Z with load1 at 1.40, ended 17:14:46Z, exit 0.

```
=== EVIDENCE ===
branch: feat/split-dca-keeper-owner-decisions @ f26e7c8b (base origin/main @ 79ed6657)
suite:       PASS 12836 tests passed, 0 failed, 612 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1302 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3239-pass/0-fail/0-cancelled node22:3239-pass/0-fail/0-cancelled
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-owner-decisions
RESULT: PASS
```

By hand before it: the whole keeper suite on Node 22.23.5 and 20.20.2 (3 239 pass, 0 fail, 2 skipped on 20.20.2); `gitleaks` on the
branch's commits, no leaks. The 2 skipped tests need a database and a fork RPC that this machine does not give them.
