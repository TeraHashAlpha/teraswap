# Feedback: feat/ui-v2-review-sheet-redesign (goal 181)

**BUILT. The stop after commit 1 was answered by the owner on 2026-12-16: the unpriced-consent sheet may scroll (option A); on a phone, trim spacing until the ordinary swap fits (no trim was needed). The record of the stop is kept at the end.**

## Checklist
- [x] 1. Measure, change nothing (673709f8)
- [x] 2. Header and surface (c9c26efa)
- [x] 3. Amounts as the hero (783a8136)
- [x] 4. Details, toggle and buttons (2f7ac248)
- [x] 5. Tests and fit checks (5f2e0cf7)

## 1. Sheet height, button bottom (y), spare; Details closed
`spare` below 0 = the sheet must scroll. "FeeCollector" is also the ordinary swap ready to sign.

| State | 1440x800 before → after | 1864x855 | 1440x900 | 390x844 |
|---|---|---|---|---|
| Plain | 442,400,75 → 625,583,74 | 442,402,75 → 625,585,74 | 442,404,75 → 638,600,74 | 490,776,68 → 625,776,68 |
| Approval | 470,428,74 → 655,613,74 | 470,430,74 → 655,615,74 | 470,432,74 → 668,630,74 | 522,776,68 → 677,776,68 |
| FeeCollector | 569,527,75 → 736,710,58 | 569,529,75 → 752,712,74 | 569,531,75 → 765,727,74 | 677,776,68 → 760,839,**5** |
| Deadline | 598,556,75 → 736,739,29 | 598,558,75 → 781,741,74 | 598,560,75 → 794,756,74 | 712,776,68 → 760,874,**-30** |
| Unpriced consent | 736,758,10 → 736,941,**-173** | 787,760,61 → 787,944,**-122** | 800,762,74 → 828,959,**-95** | 743,942,-98 → 760,1071,**-227** |

## 2. Screenshots, `~/ts-worktrees/ui-v2-review.shots/` (built left, mockup right)
`side-1440x900-closed.png`, `side-1440x900-details.png` (before the first press, as the mockup is drawn), `side-390x844-closed.png`. All states: `after-<size>-<state>[-details].png`.

Differences from the mockup, and why:
- Ethereum, Velora and other amounts: the rig's data.
- Minimum output, Recipient, step line, FeeCollector line: the owner's rule and today's text. No "Min. output" row in Details; Validation, Selector, Raw calldata are there (spec).
- Source keeps today's bold name and method: its text and style are not part of the redesign.
- Eyebrow bar is the platform green, not cream: the site's eyebrow primitive.
- Padding 26 px (site) not 28; row spacing is PR #785's tighter one.
- Under 860 px of height: 36 px title and 28 px amounts (the spec's levers).
- Phone: the sheet is taller (more rows), and the page's sound and help buttons sit ON it (see Concern).

## 3. "Never hidden", with Details closed (its never-hidden cases in `review-sheet.details.test.tsx` pass unchanged)
| State | Where |
|---|---|
| Calldata not decoded | banner under the header |
| Selector not validated | Validation and Selector under Recipient |
| Recipient not the wallet | Recipient row |
| Deadline, Expired | under Recipient |
| Single-source price | notice above the Details toggle |
| Unpriced consent (tier or 409) | block above the toggle; gates Confirm |
| Simulation / build error, approval step and note | between Details and the button |
| Price gate or other block | the button's words, disabled |
| Minimum output still freezing | skeleton in its row |

## 4. Verification
- `caffeinate -i scripts/agent-verify.sh --codeql`, **one run, PASS**, on `5f2e0cf7`, `node -v` v22.23.5, load 1.30 at start (gate `$2+0 < 10`, self-tested: 15.66 waits, 9.5 starts). suite 13543/646 files; lint-delta +0/+0; tsc 0; build, v1-css, v1v2-parity 126, rpc-budget 36, codeql new 0.
- Base `8057f21c` (origin/main, unmoved at verify time). Last code commit `5f2e0cf7`.
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/ui-v2-review-sheet-redesign
- v2 browser suite (before commit 5 was committed, same files): **84 passed, 9 failed, 13 skipped**. All 9 failures are `/dca` cases; this build had no DCA env (refused step, below). CI's `v2-mobile-parity` job sets it. Review sheet cases: 11 passed.
- Other runs: new tests against unchanged source 14 failed / 24 passed; v2 vitest after commit 2: 10 failed (not yet built); after 3: 4, two of them a lost space between amount and symbol (source fixed), then 2; after 4: 1688 passed. Review sheet fit first run 9 passed, 2 failed (my approve-step case looked for the stepper before the press; test fixed). Measure and probe specs were temporary and are not committed.
- **NOT verified:** DCA page browser cases; a real phone or wallet; any browser but Chromium headless shell 1248; whether the 3 px blur stutters (headless cannot show it); CI.

## Changed expectations (in capitals in the tests)
- `review-sheet.details.test.tsx`: row order is Send, Receive, Source, Route, Minimum output.
- `swap-card.fiat.test.tsx`: the sheet now repeats the card's fiat lines, euros included. Gas and fee stay in dollars.
- `fit.pw.ts`: the unpriced sheet may scroll to CONFIRM & SIGN (owner). Added there: the button is disabled until the box is ticked.

## Feedback, P181 (commits 2 to 5)

### Concern
- **The page's floating buttons cover the sheet.** `AppShell.tsx:95` (`relative z-10`) traps every sheet under the z-50 sound and help buttons. On a 390x844 phone ready to sign, the sound button takes a tap on the left part of "Details"; after scrolling, the help button covers the right end of Confirm. It affects all sheets and is shell code, so it is not changed here. Suggested follow-up: render `Sheet` through a portal.
- The phone fit has 5 px to spare. A phone with less than 844 px of viewport will scroll to the button.
- The fiat line is the card's, for the quoted amount. If the frozen amount differs from the quote, the line does not follow it (nothing is computed in the sheet). After a source fallback the receive line and the "vs" line are dropped.

### Edge case
- `ApprovalStep.tsx` and `Mark` were changed to 12 px on this sheet (spec: nothing under 12 px).

---

## Record of the stop after commit 1 (superseded by the sections above)

**STOPPED after commit 1: the unpriced-consent sheet cannot fit at 1440x800 or 1864x855 with the new header and amounts. Owner decision needed (below). No source file is changed on this branch.**

### Checklist
- [x] 1. Measure, change nothing
- [ ] 2. Header and surface (prototyped, not committed)
- [ ] 3. Amounts as the hero (prototyped, not committed)
- [ ] 4. Details, toggle and buttons
- [ ] 5. Tests and fit checks

### Owner decision
The new design adds 187 px to the unpriced-consent sheet, which had 10 px to spare. PR #785's fit test asserts that this sheet does not scroll, at both sizes, and the goal keeps those assertions unchanged.

- **A (recommended):** let this one sheet scroll, and change PR #785's two unpriced assertions. Confirm stays disabled until the box is ticked, so nobody signs without scrolling to it.
- **B:** a second layout while the consent is on the sheet: today's header and Send / Receive rows. The new header alone (+49 px) already breaks the fit, so both must stay as today (block arithmetic, not measured).
- **C:** pin CONFIRM & SIGN and CANCEL to the foot of the sheet. No assertion changes, but a warning or error line could sit below the fold while the button is enabled.

**Phone too:** at 390x844 the frozen swap fits today (68 px spare) and needed scrolling in the prototype (-29; with a Deadline row -64). The prototype lacked the mockup's 90vh and phone padding, which should recover some of it (not measured).

### 1. Sheet height / button, Details closed
`spare` = visible bottom of the sheet minus the bottom of CONFIRM & SIGN (px); negative means it must scroll. Cells: **sheet height, button bottom (y), spare**. Production build, v2 rig, Chromium headless shell 1248. "Plain" = as opened; "Approval" = USDC sale needing approval, as opened; "FeeCollector" = frozen Velora calldata with recipient and step line; "Deadline" = frozen Uniswap V3 multicall.

**Before** (`8057f21c`):

| State | 1440x800 | 1864x855 | 1440x900 | 390x844 |
|---|---|---|---|---|
| Plain | 442, 400, 75 | 442, 402, 75 | 442, 404, 75 | 490, 776, 68 |
| Approval | 470, 428, 74 | 470, 430, 74 | 470, 432, 74 | 522, 776, 68 |
| FeeCollector | 569, 527, 75 | 569, 529, 75 | 569, 531, 75 | 677, 776, 68 |
| Deadline | 598, 556, 75 | 598, 558, 75 | 598, 560, 75 | 712, 776, 68 |
| Unpriced consent | 736, 758, **10** | 787, 760, 61 | 800, 762, 74 | 743, 942, **-98** |

**After, header and amounts only** (uncommitted prototype; 28 px amounts and 36 px title below 860 px of height):

| State | 1440x800 | 1864x855 | 1440x900 | 390x844 |
|---|---|---|---|---|
| Plain | 629, 587, 74 | 629, 589, 74 | 642, 604, 74 | 645, 776, 68 |
| Approval | 657, 615, 74 | 657, 617, 74 | 670, 632, 74 | 677, 776, 68 |
| FeeCollector | 736, 714, 54 | 756, 716, 74 | 769, 731, 74 | 743, 873, **-29** |
| Deadline | 736, 743, 25 | 785, 745, 74 | 798, 760, 74 | 743, 908, **-64** |
| Unpriced consent | 736, 945, **-177** | 787, 948, **-126** | 828, 963, **-99** | 743, 1105, **-261** |

The four states the goal lists for the fit do fit at 1440x800 and 1864x855.

### 2. Screenshots, `~/ts-worktrees/ui-v2-review.shots/`
The final screenshots are NOT made. What exists, beside the mockup's renders in `~/Desktop/teraswap-architect-pack/design/swap-review-modal/`:
- before: `before-1440x900-frozen.png`, `before-390x844-frozen.png`, `before-1440x800-unpriced.png` (every size and state, closed and `-details`);
- prototype: `proto-1440x900-frozen.png`, `proto-1440x900-frozen-details.png`, `proto-390x844-frozen.png`, `proto-1440x800-unpriced.png`;
- `prototype-header-and-hero.patch` (applies to `8057f21c`), the measuring specs `zz-*.pw.ts`, the measure logs.

The prototype differs from the mockup: no backdrop veil or blur, Details and Cancel not restyled (Cancel keeps its underline), eyebrow is the site's primitive (teal bar, 11 px; mockup: cream, 12 px), Minimum output and Recipient visible (the goal), Source keeps today's style.

### 3. "Never hidden" (today's sheet, unchanged by this branch)
| State | Where it shows with Details closed |
|---|---|
| Calldata could not be decoded | banner at the top |
| Selector not validated | Validation and Selector rows under Recipient |
| Recipient not the wallet (Unknown, Implicit, FeeCollector) | Recipient row |
| Deadline, including Expired | under Recipient |
| Price from one source only | notice above the Details toggle |
| Unpriced consent (server tier or a 409) | block above the toggle; gates Confirm |
| Simulation or build error line | between Details and the button |
| Approval step line and exact-approval note | between Details and the button |
| Price gate or other block | the button's words, disabled |
| Minimum output still freezing | skeleton in its own row |

There is no separate stale-quote element: a gate on the card disables Confirm with its own words.

### 4. Runs
- `node -v` v22.23.5, `npm ci` at the root. Base `8057f21c` (origin/main). Last code commit: none; this file's commit is the only one.
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/ui-v2-review-sheet-redesign
- Measure runs: before 16 passed, 4 failed (my stub: the rig's quote fixtures price only ETH to USDC, so the USDC sale was price-blocked; fixed in the temporary spec, 4 passed); the per-block run passed, once before and once on the prototype; prototype 20 passed.
- **agent-verify: NOT run.** Stopped at commit 1, which changes no code.
- **NOT verified:** every test suite; PR #785's fit tests; DCA page fit; any browser but headless shell 1248; a real wallet.

### Feedback, P181 (commit 1)

#### Edge case
- "No text under 12 px" already fails today: `Mark` is 10 px (Enforced on-chain, Your wallet), the approval note 11 px, raw calldata 10 px. The eyebrow primitive is 11 px.
- A receive fiat line and a "vs" line belong to the quoted amount. After a source fallback they would describe another route; the prototype drops both then.
- A EUR visitor would see euro fiat lines beside the dollar gas and fee the sheet already shows.

#### Concern
- **Command guard refused one command** and it was not reworded: an in-place `sed` on my own scratch build script, meant to read two public addresses from `docs/DEPLOYMENTS.md` ("sed could write or delete … the harness"). I built with `UI_V2_ENABLED` and the WalletConnect placeholder only, so the four DCA page fit cases cannot run on this build.
- The teal box on Cancel in the owner's screenshot is probably the focus ring: the sheet gives Cancel the initial focus (an existing test asserts it).

#### Test gap
- No browser fit test covers the approval note or a Deadline row.

#### Reads beyond the goal's list
`SwapCard.tsx`, v2 primitives, `tokens.css`, `tailwind.v2.config.ts`, `TokenButton.tsx`, `use-fiat-value.ts`, `TierNotice.tsx`, `ApprovalStep.tsx`, the mobile rig and configs, `e2e.yml` build env, `DEPLOYMENTS.md`, fee routing and source routers, the decoder's deadline paths.
