# Runbook — DCA fair-value feed registration, phase 1 (Chainlink "low" tier)

**Scope:** register the phase-1 token → USD feeds in each chain's `TeraSwapOrderExecutorV3.tokenUsdFeeds`, so a
DCA between two registered tokens classifies as `onchain-feed` (the contract enforces `max(oracleFloor, scaledMin)`).
Base first (register USDT, cbBTC, EURC, COMP, VIRTUAL; **replace** USDC's SVR feed with the plain proxy), then Arbitrum
(USDT, DAI, WBTC, LINK, ARB, AAVE, COMP, CRV, LDO, MAGIC, PENDLE, SUSHI, UNI). Phase 2 (medium tier) and MOG are
`enabled: false` in the config and are NOT in scope. **ONE CHAIN AT A TIME.**
Since 2026-11-13 phase-2 rows are switched on in monthly batches: start at **§9 Monthly batch**, which leads back into §1–§6.

**Who/what:** the admin is a plain EOA (`admin()` == the `Contract admin` row of `docs/DEPLOYMENTS.md`). There is **no external
Timelock/Safe**: the 48 h delay is inside the executor (`TIMELOCK_ORACLE_CHANGE`). Registration is two admin calls:
`queueTokenUsdFeed(token, feed, tokenDecimals, maxStaleness)` → wait 48 h → `executeTokenUsdFeed(actionId, token, feed, tokenDecimals, maxStaleness)`
within the 7-day grace. (There is no `setTokenUsdFeed` function; that string is only the action-hash tag.)

> No script in this repo holds, reads or accepts a private key, and none sends a transaction. `plan.ts` / `verify.ts` use only
> `eth_call` / `eth_getCode` / `eth_chainId` on public RPCs. The `cast send` lines below are for the **owner**, after Auditor sign-off
> (this sets the on-chain output floor of every DCA fill; `docs/security/AUDIT-TOTAL.md` rule applies).

## 0. Inputs (all derived, never typed)
`src/config/dca-feed-registrations.json` ← `scripts/dca-feeds/build-config.mjs <inventory.csv>` (Chainlink directory export + each token's `decimals()`).
`maxStaleness` per chain, as already registered: **Arbitrum `2×(heartbeat+13)+60`**, **Base `heartbeat+3600`**.
Executor/admin are parsed from `docs/DEPLOYMENTS.md`; the scripts refuse to run on any sentinel failure (42-char + EIP-55 on every address,
RPC chainId, executor has code, on-chain `admin()` == DEPLOYMENTS admin, a computed dead address MUST fail the feed check, and every
phase-0 control row, e.g. Base WETH, must read back registered/equal/live).

## 1. Plan (read-only)
```
node --no-warnings scripts/dca-feeds/plan.ts --chain base > plan-base.json    # diff table on stderr, calldata JSON on stdout
```
Review the table: `current → target`; `unchanged (skipped)` rows emit nothing; any `BLOCKED` row (live-check failure: description not `… / USD`,
decimals mismatch, answer ≤ 0, age > 2× heartbeat, or age ≥ 86400 s; or the feed proxy's `owner()` is not a contract, or the two RPCs disagree on
its `aggregator()` or `owner()`, §9.a) exits 1 and gets **no calldata**; its reasons are printed under the table. The last two columns are
`aggregator()` and `owner()` of each row's feed proxy, read on both RPCs at that run. Run `plan.ts` again right before queueing AND right before
executing (§9.c).

## 2. Queue (owner wallet, admin EOA) — one tx per token
For each item in `plan-base.json`, send `queue.data` to `queue.to` from the admin. Example (Foundry):
```
cast send <queue.to> <queue.data> --from <admin> --ledger      # or your usual hardware-wallet flow
```
Record each tx's block timestamp `T` and the `TimelockQueued(actionId, actionHash, readyAt)` event: it carries the `actionId`.
Cross-check: `actionHash` in the event == `actionHash` in the plan JSON, and `actionId == keccak256(abi.encode(actionHash, T))`.
Base USDC is a **replace**: the old SVR registration stays active until the execute lands.

## 3. Wait the delay
`readyAt = T + 172800 s` (48 h). Execute only inside `[readyAt, readyAt + 604800 s]`; after that the action expires and must be re-queued.
Do not change `maxStaleness` or any parameter in between: the execute must reproduce the queued parameters exactly (hash mismatch reverts).

## 4. Execute (owner wallet)
Take `execute.dataTemplate` from the plan JSON and replace the first 32-byte argument (the zero placeholder) with the real `actionId`
(or re-encode: `cast calldata "executeTokenUsdFeed(bytes32,address,address,uint8,uint256)" <actionId> <token> <feed> <tokenDecimals> <maxStaleness>`).
Known revert: execute requires the feed's `updatedAt` to be < 86400 s old *at that moment*. 17 of the 18 phase-1 feeds have an 86400 s heartbeat
(Base USDC was 72 909 s old in the 2026-10-11 dry-run), so a feed close to its heartbeat can revert `Feed seems dead`; wait for the next Chainlink round and retry inside the grace window.

## 5. Verify (read-only)
```
node --no-warnings scripts/dca-feeds/verify.ts --chain base
```
Prints `PASS`/`FAIL` per token (on-chain `tokenUsdFeeds` == config on two RPCs, token `decimals()`, live feed, and the feed proxy's `aggregator()`
and `owner()`, printed beside the row and held to §9.a's owner rule). Exit 1 on any FAIL.

## 6. Product check
On the chain just finished, open the DCA panel with a phase-1 pair (e.g. Base WETH → USDT): the pair must classify `onchain-feed` (no consent
dialog, no tier badge on the resulting order). A pair with an unregistered leg still shows the consent dialog. Arbitrum DCA is additionally gated by
`ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS` / the keeper whitelist (`docs/DEPLOYMENTS.md`); registering feeds does not open it.
Only then start the next chain (Arbitrum), repeating §1–§6.

## 7. Side effect to know about
`src/lib/chains/chainlink-feeds.ts` mirrors every enabled config row, so the swap-side Chainlink validation and the limit/SL signable price-feed set now cover
these tokens too, and Base USDC validates against the plain proxy instead of the SVR proxy. That is intentional (owner decision 2026-10-11) and pinned in tests.

## 8. Rollback
Before execute: `cancelTimelockAction(actionId)` (admin). After execute: queue a new registration with the previous feed (another 48 h).

## 9. Monthly batch (owner decision 2026-11-13)
One named list of symbols, one chain, one PR per month. Batch 1 is `2026-11` on Base: MORPHO, AAVE, LINK, USDS, AERO, cbETH, ZRO, YFI.

**0. Choose the symbols from the weekly candidates PR.** `.github/workflows/dca-feed-candidates.yml` runs every Monday 06:30 UTC (or by hand:
Actions, "DCA feed candidates", Run workflow), one job per chain. It runs `scripts/dca-feeds/candidates.ts`, which uses the same directory, catalog and
live checks as `batch.ts` (plus `tokenUsdFeeds()` on both RPCs), and when it finds feeds that are not in the config yet it opens ONE PR per chain, titled
`DCA feed candidates: CHAIN, DATE`, whose body is the table. The PR only appends rows with `enabled: false`, `action: "none"`, `phase: 2`; an
existing row is never modified. No new rows means no PR (the run summary still shows the table). The job never merges, enables or registers
anything and holds no wallet key; a failed directory fetch fails the job, so a red run is the signal and there is no empty PR. The same list on
demand: `node --no-warnings scripts/dca-feeds/candidates.ts --chain base` (table on stderr, JSON report on stdout; add `--write-config` to append the rows).

Before you pick a symbol, check what the table cannot prove:
1. **The token.** The directory carries no token address, so a feed is joined to a catalog token on the exact symbol, and only when exactly one verified
   token has it; anything else prints `needs manual match` and is never a candidate. A lookalike can still carry a real symbol: open the token address
   in the explorer and confirm it is the asset the feed prices, on this chain (bridged or native, e.g. Base WBTC).
2. **The volume.** `24h volume` is the catalog's asset-wide CoinGecko figure, not liquidity on this chain. A tiny figure (Base SHIB, PEPE) means a thin token:
   look at a DEX pool on this chain before choosing it.
3. **The verdict and its reasons.** Only `CANDIDATE` rows can be chosen; every other row names why (already registered on-chain, already enabled,
   category not low/medium, the two RPCs disagree, a stablecoin outside 0.98 to 1.02, a config row that differs from the directory, ...).
4. **Heartbeat.** Short heartbeats are fine (they set `maxStaleness` by the §0 rule), but a feed that updates every few minutes is a different risk
   profile from one that updates daily: pick knowingly.

Merge the candidates PR first (disabled rows change nothing at runtime), then run **a.** with the symbols you chose: it turns an existing row on,
re-checks everything live, and fills `maxStaleness`, `action: "register"` and `batch`.

**a. Build the batch** (read-only: one HTTPS GET of Chainlink's feed directory, then `eth_call` on two RPCs; no key, no transaction):
```
node --no-warnings scripts/dca-feeds/batch.ts --chain base --batch 2026-12 --symbols SYM1,SYM2 > "$TMPDIR/dca-batch.json" \
  && mv "$TMPDIR/dca-batch.json" src/config/dca-feed-registrations.json    # never redirect straight onto the config
```
It creates a missing row from the directory joined to our token catalog (the plain proxy, or under a `standardProxyOfSvrEntry` exception
the Standard proxy of one named SVR entry; NEVER an address the directory lists as any entry's SVR (secondary) proxy, for every symbol; no
address is typed) and sets `enabled`, `action: "register"`, `maxStaleness` (§0 rule), `tier` (the
directory category) and `batch`. It refuses the WHOLE batch (exit 1, nothing on stdout) when any symbol is not low/medium, has a feed whose
decimals are not 8 (each without its exception, below), is already enabled, is not the directory feed of its own asset (A79 S-2), fails a
live check on either RPC (description, feed decimals, answer > 0, age ≤ 2× heartbeat and < 86400 s, both RPCs equal, token `decimals()`),
or is a stablecoin outside 0.98 to 1.02. A token with no `SYMBOL / USD` feed cannot be built (Base wstETH has only `WSTETH / ETH`); do not
build a composite.

**The owner of the feed proxy (owner decision 2026-12-10, A119b R2-1).** `owner()` of the feed proxy must be a CONTRACT on BOTH RPCs (its
`eth_getCode` is not empty, and is not an EIP-7702 delegation, which is still one key). The owner of a Chainlink proxy can point it at another
aggregator at once (`proposeAggregator`, then `confirmAggregator`, no delay), which would move a registered floor price without the
executor's 48 h timelock. `batch.ts` refuses the WHOLE batch and names the owner; the weekly candidates list excludes the row. No exception
lifts this and there is no kind for it: the pair waits until a contract (Chainlink's multisig) owns the proxy. Read 2026-12-11 on two
RPCs: every enabled Base and Arbitrum row passes; Base `XRP / USD` at the Standard proxy of `xrp-usd-shared-svr-2` does not, which is why
cbXRP left batch 2026-12.

**Exceptions (owner decision 2026-12-09).** A rule of **a.**, other than the owner rule above, is lifted for ONE symbol on ONE chain only by a named entry in the config's
top-level `exceptions` list, `{ chain, symbol, token, kind, value, reason, decidedBy: "owner", decidedOn }` in that key order. Four kinds:
`category` (a directory category other than low/medium, e.g. Base VVV `new`); `feedDecimals` (a feed answering with 18 decimals, the only
other value the executor accepts; such a feed is never a Limit/TP trigger); `underlyingFeed` (the row registers the feed of the asset a
wrapped token holds, `"ASSET / USD"`, and carries `feedAsset`; the token's own feed must exist and answer within 2 % of it on both RPCs when
the batch is built); `standardProxyOfSvrEntry` (owner decision 2026-12-09, goal 160b: the pair has no
plain proxy on this chain, and the row takes the PRIMARY `proxyAddress`, Chainlink's "Standard" proxy, of the one directory entry whose
`path` is the exception's value, an entry that also lists an SVR proxy). No row uses the last two today: Base cbXRP (on `XRP / USD`, entry
`xrp-usd-shared-svr-2`) was built with them and left batch 2026-12 before any transaction (owner decision 2026-12-10, goal 160c). Through the SVR proxy
a public round shows only after the aggregator's cutoff (30 s on Base, A119 S-1); through the Standard proxy it shows at once. The tool
refuses unless, on BOTH RPCs, `aggregator()` of the row's proxy and of the entry's SVR proxy is the same contract and that contract's
runtime code (`eth_getCode`) pushes the SVR proxy exactly once as an immutable address (the positive control: Chainlink's DualAggregator
keeps it in `i_secondaryProxy`, which has no getter) and the row's proxy never. Round 1's `ensSecondaryProxy` (the SVR proxy itself) is
gone: the tool refuses it as an unknown kind. Only the
owner decides an exception and gives its reason; it is added to the config before **a.** runs, its token copied from the catalog. The tool
refuses an entry whose token is not the row's, a second entry of one kind, and an entry no row uses; without an entry every rule stays as
strict as it is, and `plan.ts` / `verify.ts` refuse an enabled row whose tier, decimals or `feedAsset` has no matching entry. The Auditor
reads every entry, its reason and the behaviour changes the PR's FEEDBACK lists for it, before 0C/0H.

**Record the run's inputs (A79 S-3).** `plan.ts` and `verify.ts` accept an enabled batch row only if the replay of exactly ONE recorded fixture
for its label produces it byte for byte: `scripts/dca-feeds/__fixtures__/batch-<label>/` with `meta.json` (`chainId`, `batch`, `date`,
`symbols`), `config.before.json` (the config **a.** read) and the directory, catalog and live reads of that chain (`directory.base.json`,
`catalog.base.json`, `live.base.json`). There is no recorder command yet: 2026-11 and 2026-12 were recorded beside their run by a script
calling `batch.ts`'s own reads (`fetchDirectory`, `readFeedReading`, `readFeedProxy`, `readTokenDecimals`, and for a `standardProxyOfSvrEntry` row
`readSvrAggregator`, whose aggregator code goes into `live.base.json` under `codes`), and the committed rows equal their replay.

**When the directory drops or renames a field an exception names (A119 S-4).** A later batch on that chain reads the live directory again
and re-checks every exception of the chain (`deadExceptionProblems`). A `standardProxyOfSvrEntry` exception names a directory entry by its
`path`; if the entry is gone or renamed, no longer lists an SVR proxy, or no longer has the row's feed as its `proxyAddress`, the exception
reads as dead and the tool refuses the WHOLE batch, every symbol with the reason
`exception standardProxyOfSvrEntry for SYMBOL on chain N: the row does not use it (dead)`; nothing is written (it fails closed). The
on-chain registration and `plan.ts` / `verify.ts` are unaffected: their replay reads the directory recorded with the batch. Do not edit the
exception or the row by hand to get past it (A79 S-3). The owner reads the entry and decides, in the next batch's PR, with a reason the
Auditor reads: a new path for the same proxies replaces the exception's `value`; a changed Standard proxy is a feed replacement (`plan.ts`
shows `replace`, its own queue and delay); a pair that now has a plain proxy drops the exception and moves the row to that proxy (also a
replace). The other kinds name row fields (`tier`, `decimals`, `description` / `feedAsset`), not directory fields.

**b. Same PR, copied from the config and never typed:** the keeper mirror `contracts/order-engine/executor/price-sources.js` (its drift guard
fails until it equals the enabled rows), the batch pin in `src/lib/chains/chainlink-feeds.test.ts`, and `BASE_SIGNABLE` in
`src/lib/order-engine/price-feed.test.ts`. Each new row's directory entry also goes into the heartbeat slice
`scripts/chainlink-heartbeats/__fixtures__/directory-2026-12-04.json`; the heartbeat check matches a feed by its `proxyAddress` (or, for
the one listed exception, its aggregator), never as an entry's SVR proxy. A token with a preferred-direct feed (Base cbETH) is registered like any row but stays out of the
swap-side terminal map. Run `scripts/agent-verify.sh --codeql --keeper`.

**c. Draft PR + Auditor (0C/0H), then queue, execute and verify FROM THE BRANCH, THEN merge (A119 S-2, goal 160b).** In this order:
1. the Auditor's 0C/0H on the Draft PR;
2. §1 `plan.ts` immediately before the queue, run on the PR's branch (its config holds the batch rows, main's does not): STOP on any `BLOCKED`.
   SAVE its output outside the repo, where it survives the delay and the grace window (the table is the `.txt`; `CHAIN` is `base` or
   `arbitrum`, `LABEL` the batch):
   `node --no-warnings scripts/dca-feeds/plan.ts --chain CHAIN > "$HOME/dca-plan-LABEL-queue.json" 2> "$HOME/dca-plan-LABEL-queue.txt"`;
3. §2 queue, with the calldata of that run;
4. §3 wait the delay;
5. `plan.ts` again immediately before the execute, on the branch: STOP on any `BLOCKED` (do not execute; cancel the queued action, §8, or let
   it expire, and report). COMPARE the `aggregator()` and `owner()` columns of every line with the table saved at step 2, before you execute;
6. §4 execute;
7. §5 `verify.ts` on the branch: `PASS` for every batch row;
8. THEN merge (it deploys), and redeploy the keeper (owner terminal);
9. §6 product check.

Why `plan.ts` twice (A119b R2-3): the batch run reads the feed proxy once, and whoever owns the proxy can re-point it or hand it over at any
moment of the 48 h that follow. Each run re-reads the chain and, on both RPCs, prints `aggregator()` and `owner()` of every row's feed proxy
IN ITS SCOPE, which is not every row of the config, and judges them. Its scope is the chain's enabled phase-1 rows and enabled monthly-batch
rows. It does not show or judge the phase-0 control row (Base `WETH`) or any disabled row; `verify.ts` (§5) judges every enabled row, `WETH`
included. A new aggregator, or a new owner that is also a contract, is not `BLOCKED`: only your comparison with the saved table shows it.

Batch `2026-12`: the Auditor read VVV's `aggregator()` on 2026-12-11 as `0xe18a8d430d611e79d978cf7396fDa01018b1102b`.
Compare the execute run's VVV line with it, as well as with any table saved at the queue.

Why: the §7 mirror (`chainlink-feeds.ts`) and the keeper mirror (`price-sources.js`) take effect at the merge's deploy, not at the execute.
Merged first, they are live for the 172 800 s delay at least, and up to the 7-day grace, while the executor does not know the tokens: from
the deploy an unreadable or stale feed hard-blocks swaps and DCA creation for each token, and a token on an 8-decimal feed becomes a
Limit/TP trigger feed; an action that then expires or is cancelled leaves main describing a registration that never happened. Executed
first, the reverse window (registered, not merged) changes nothing users see: the DCA tier reads the chain, the trust class counts the tokens
as untrusted until the file names them, and the keeper reads `tokenUsdFeeds` with no redeploy (batch 2026-12 FEEDBACK, READ FIRST). If the
execute fails or the action expires, the PR is not merged and main has nothing to revert (§8).

**d. What `plan.ts` and `verify.ts` must show (on the branch, step c).** `plan.ts` must show exactly the batch as `register` with status
`plan`, zero `BLOCKED`, and every earlier row `unchanged (skipped)`; its last stderr line is the summary. `verify.ts` covers the batch rows
after the execute.
