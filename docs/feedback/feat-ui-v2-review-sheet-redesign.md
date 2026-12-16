# Feedback: feat/ui-v2-review-sheet-redesign (goal 181)

**STOPPED after commit 1: the unpriced-consent sheet cannot fit at 1440x800 or 1864x855 with the new header and amounts. Owner decision needed (below). No source file is changed on this branch.**

## Checklist
- [x] 1. Measure, change nothing
- [ ] 2. Header and surface (prototyped, not committed)
- [ ] 3. Amounts as the hero (prototyped, not committed)
- [ ] 4. Details, toggle and buttons
- [ ] 5. Tests and fit checks

## Owner decision
The new design adds 187 px to the unpriced-consent sheet, which had 10 px to spare. PR #785's fit test asserts that this sheet does not scroll, at both sizes, and the goal keeps those assertions unchanged.

- **A (recommended):** let this one sheet scroll, and change PR #785's two unpriced assertions. Confirm stays disabled until the box is ticked, so nobody signs without scrolling to it.
- **B:** a second layout while the consent is on the sheet: today's header and Send / Receive rows. The new header alone (+49 px) already breaks the fit, so both must stay as today (block arithmetic, not measured).
- **C:** pin CONFIRM & SIGN and CANCEL to the foot of the sheet. No assertion changes, but a warning or error line could sit below the fold while the button is enabled.

**Phone too:** at 390x844 the frozen swap fits today (68 px spare) and needed scrolling in the prototype (-29; with a Deadline row -64). The prototype lacked the mockup's 90vh and phone padding, which should recover some of it (not measured).

## 1. Sheet height / button, Details closed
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

## 2. Screenshots, `~/ts-worktrees/ui-v2-review.shots/`
The final screenshots are NOT made. What exists, beside the mockup's renders in `~/Desktop/teraswap-architect-pack/design/swap-review-modal/`:
- before: `before-1440x900-frozen.png`, `before-390x844-frozen.png`, `before-1440x800-unpriced.png` (every size and state, closed and `-details`);
- prototype: `proto-1440x900-frozen.png`, `proto-1440x900-frozen-details.png`, `proto-390x844-frozen.png`, `proto-1440x800-unpriced.png`;
- `prototype-header-and-hero.patch` (applies to `8057f21c`), the measuring specs `zz-*.pw.ts`, the measure logs.

The prototype differs from the mockup: no backdrop veil or blur, Details and Cancel not restyled (Cancel keeps its underline), eyebrow is the site's primitive (teal bar, 11 px; mockup: cream, 12 px), Minimum output and Recipient visible (the goal), Source keeps today's style.

## 3. "Never hidden" (today's sheet, unchanged by this branch)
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

## 4. Runs
- `node -v` v22.23.5, `npm ci` at the root. Base `8057f21c` (origin/main). Last code commit: none; this file's commit is the only one.
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/ui-v2-review-sheet-redesign
- Measure runs: before 16 passed, 4 failed (my stub: the rig's quote fixtures price only ETH to USDC, so the USDC sale was price-blocked; fixed in the temporary spec, 4 passed); the per-block run passed, once before and once on the prototype; prototype 20 passed.
- **agent-verify: NOT run.** Stopped at commit 1, which changes no code.
- **NOT verified:** every test suite; PR #785's fit tests; DCA page fit; any browser but headless shell 1248; a real wallet.

## Feedback, P181 (commit 1)

### Edge case
- "No text under 12 px" already fails today: `Mark` is 10 px (Enforced on-chain, Your wallet), the approval note 11 px, raw calldata 10 px. The eyebrow primitive is 11 px.
- A receive fiat line and a "vs" line belong to the quoted amount. After a source fallback they would describe another route; the prototype drops both then.
- A EUR visitor would see euro fiat lines beside the dollar gas and fee the sheet already shows.

### Concern
- **Command guard refused one command** and it was not reworded: an in-place `sed` on my own scratch build script, meant to read two public addresses from `docs/DEPLOYMENTS.md` ("sed could write or delete … the harness"). I built with `UI_V2_ENABLED` and the WalletConnect placeholder only, so the four DCA page fit cases cannot run on this build.
- The teal box on Cancel in the owner's screenshot is probably the focus ring: the sheet gives Cancel the initial focus (an existing test asserts it).

### Test gap
- No browser fit test covers the approval note or a Deadline row.

### Reads beyond the goal's list
`SwapCard.tsx`, v2 primitives, `tokens.css`, `tailwind.v2.config.ts`, `TokenButton.tsx`, `use-fiat-value.ts`, `TierNotice.tsx`, `ApprovalStep.tsx`, the mobile rig and configs, `e2e.yml` build env, `DEPLOYMENTS.md`, fee routing and source routers, the decoder's deadline paths.
