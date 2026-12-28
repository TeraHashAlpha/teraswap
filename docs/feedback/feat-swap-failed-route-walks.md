# feat/swap-failed-route-walks (goal 199)

Auditor required (swap path). Base: origin/main 4ab2dd3c. Node 22.23.5.

- [x] R1 diagnosis, tests only · [x] R2 5-minute memory · [x] R3 open breaker · [x] R4 question or straight on · [x] R5 stop texts · [x] R6 v1

**Owner's answers (2026-12-22), after R1 met the first stop condition.** (1) Build R2 to R6 here; the stuck DCA order is a separate goal;
R3's "walk now" goes only to requests that say they have another source, so the keeper does not change. (2) The accepted figure is
compared net of the 0.1% fee, so the question appears only when the new route really pays less.

## R1. Findings

**The four logged requests fit the keeper, not a visitor.** A DCA order was stored at 22:13:23. The keeper asks `/api/swap` for the
source the order was signed for (Base: Velora), never walks, and waits 30, 60, 120, 240 s after a 502. Its real retry functions give
22:14:26, 22:15:56, 22:18:26 and 22:22:56, the logged times (`velora-build-failure-cadence.test.mjs`). The site's walk works: with
another source quoted, the logs would show a second build per try.
To settle it: `quote_build_attempts.wallet` for Velora on 8453 after 22:13; the order's `last_infra_miss_reason`; a request at 22:31:26.

## Concerns

- R3: a good quote closes a breaker although the build may still fail, and the breaker is per server instance. Not changed (thresholds).
- An error text from a vendor containing "Insufficient allowance" stops the walk as if the visitor's approval were missing. As on main.
- CoW: an order still being built when the person closes the review opens the CoW review when it is ready. As on main; the CoW flow was
  out of bounds. Nothing is signed without a press.
- `/api/v1/quote` can still rank a source whose breaker is open. Not a path of this site.
- The automated review found that v1 did not re-check the depeg block before the automatic send. Fixed in d9fa13a4, with tests.

## Round 2 (goal 199b, audit A134: 1C / 3H). Auditor re-check required

- [x] R2-1 figure on screen (a987fd02) · [x] R2-2 what marks (94ac99a3) · [x] R2-3 v1 light (f05a2fdc; unpriced dialog c46059bb)
- [x] R2-4 five tests, each red on its mutant (f025ccf7) · [x] R2-5 CoW offer (b7f5c591) · [x] R2-6 rounding, focus (735fd96c)

**R2-1.** 400 generated sequences per interface, 1 561 wallet requests: the lowest was 0.0004% under the figure on screen (rounding).

**R2-2, which stops mark.** Decided by exact sentences, `SIMULATION_TEXT` in simulation.ts, or by our own status and code.

| Stop | Marks | Decided by |
|---|---|---|
| Vendor cannot build | yes | 502 |
| No route · quota used · breaker open | yes | `NO_ROUTE` · `ZEROX_QUOTE_CAP_EXCEEDED` · `SOURCE_UNAVAILABLE` |
| Its transaction fails our router, selector or recipient check | yes | 400, no code, those words |
| Its router fails or its transaction reverts, no reason we can name | yes | `routerFailed` · `reverted` · `routerNotWhitelisted` |
| Slippage | **no (was yes)** | `belowMinimum` · `slippage` |
| Balance, gas money, amount | **no (was yes)** | `noEthForGas` · `tokenTransfer` · `zeroAmount` · "exceeds balance" from the node |
| Approval missing | no | the allowance, read on chain |
| Price guard, consent, stale quote, no simulation, 429, pause, connection, wallet refusal | no | error class or status, as in round 1 |

### Edge case
- viem keeps a revert's data out of the message, so the FeeCollector's `InsufficientOutput` was read as "Simulation reverted" and would
  still have marked. The parser now reads the data, and the router's reason inside `SwapFailed`. The 1inch, Velora, SushiSwap and 0x
  error names come from their public contracts and were not replayed from chain: an unknown one marks, for this slippage only.
- CoW is not offered for native ETH (it cannot settle it) nor when the price check refuses its amount.
- v1 has no review before CoW's order is built: with an approval missing, "Use CoW Swap" selects CoW and the card shows "Approve & Swap".

### Concern
- The Review rounds to nearest, so under 1 token it can show up to 0.05% more than the quote. Not changed: the Review was out of bounds.
- `NoFeedConsentModal` (v1) has the same dark-on-dark colours. Not touched.

## Round 3 (goal 199c, re-check A134b: 0C / 1H). Auditor re-check required

- [x] R3-1 CoW that just failed (a9c688af, test only) · [x] R3-2 balance revert (dd9c2abd) · [x] R3-3 end of the CoW choice (f1f1e323, b2f06d82)
- [x] R3-4 four guards, a test each, none removed (6120cb1c) · [x] R3-5 one order per press (446dd109)

Each test was red first: R3-2, R3-3 and R3-5 on the code before the fix, R3-1 and R3-4 on the auditor's mutants. The tests press real
buttons on both cards: `src/ui/v2/swap/after-cow.swap.test.tsx`.

**R3-2.** Recognised, each read in its published contract (file and line in simulation.ts): OpenZeppelin 4 and Circle (USDC, EURC),
OpenZeppelin 5, DAI, UNI, COMP. Only as the outermost revert: inside `SwapFailed` the balance is a router's or a pool's, and still marks.

### Edge case
- R3-3, "sent": the choice ends when the success screen is left, not when it opens. The Share button there computes "saved X%" from the
  selected route, so ending it earlier would put another route's figure in the text. The swap button is disabled until then.
- R3-3: v1 also kept the choice after Cancel on the consent dialog and on the ordinary review. Both now clear it, as v2 did.
- R3-4: the missing-figure check matters for dust. The card shows `<0.00000001`, there is no accepted amount to compare with, and
  without the check a switched route goes to the wallet with no review.

### Concern
- A direct route (0x) whose own contract runs out of the token with one of those exact sentences reads as the person's balance, so it
  would not be marked. The revert does not say whose balance it was.
