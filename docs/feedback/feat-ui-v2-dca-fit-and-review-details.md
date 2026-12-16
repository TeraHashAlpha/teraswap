# Feedback: feat/ui-v2-dca-fit-and-review-details (goal 175)

## Checklist
- [x] 1. Measure, change nothing
- [x] 2. DCA page fits at 1440x800 and larger
- [x] 3. Review sheet: Details toggle
- [x] 4. Label "ParaSwap V6" to "Velora V6.2"
- [x] 5. Tests (each red on origin/main first)
- [ ] agent-verify --codeql on the last code commit: run 1 red (2 timeouts outside the diff), run 2 (owner approved) **PASS**
- [ ] Evidence, push, compare link: done

## Commit 1: measurement on unchanged `c0c03428` (production build, v2 rig, Chromium headless shell 1248)

DCA page, `document.scrollHeight` (px). Identical connected / not connected (Base picked), empty / amount typed.

| Viewport | Document | Over |
|----------|----------|------|
| 1440x800 | 1004 | 204 |
| 1864x855 | 1004 | 149 |
| 1280x720 | 1004 | 284 |

Parts: header 77, tab strip 60, `main` 756 (card form 631, summary 442), footer 112.

Review sheet (single swap ETH to USDC): bottom of CONFIRM & SIGN against the bottom of the sheet's visible area (y, px).

| Viewport | Just opened, no step line: button / visible | With "1. Approve → 2. Swap" and calldata: button / visible | Content height |
|----------|---------------------------------------------|------------------------------------------------------------|----------------|
| 1440x800 | 600 / 674 (fits) | 870 / 736 (134 below) | 847 |
| 1864x855 | 606 / 681 (fits) | 876 / 787 (89 below) | 847 |
| 1280x720 | 590 / 662 (fits) | 860 / 662 (198 below) | 847 |

## Evidence 1: after (head `2d5cd5e1`, same rig, CI's `v2-mobile-parity` build variables)

| Viewport | DCA document before / after | Review button / visible edge, with calldata: before | after (Details closed) |
|----------|-----------------------------|------------------------------------------------------|------------------------|
| 1440x800 | 1004 / 800 (fits) | 870 / 736 | 527 / 601 (fits) |
| 1864x855 | 1004 / 855 (fits) | 876 / 787 | 529 / 603 (fits) |
| 1280x720 | 1004 / 778 (scrolls 58, allowed) | 860 / 662 | 523 / 598 (fits) |

Unpriced pair (consent on the sheet) with calldata, 1440x800: 758 / 768 (fits, 10 px to spare). DCA parts: `main` 756 to 529, card 631 to 452.
Just opened, no step line: 600 to 400 at 1440x800. Details open: the sheet scrolls (content 791, visible 735).

## Evidence 2: screenshots, `~/ts-worktrees/ui-v2-fit.shots/`
- DCA 1440x800: `before-dca-1440x800-in-typed.png`, `after-dca-1440x800-in-typed.png` (also `-in`, `-out`, other sizes).
- Review closed: `before-review-1440x800-frozen.png`, `after-review-1440x800-frozen.png`. Open: `after-review-1440x800-details-open.png`.
- Consent: `after-review-1440x800-unpriced.png`. Single source: `after-review-1440x800-single.png`.

## Evidence 3: never hidden (outside Details, shown while it is closed)
| State | Where it shows now |
|-------|--------------------|
| Calldata could not be decoded (banner) | top of the sheet, unchanged |
| Selector not validated (unknown, or zero recipient) | **Validation** and **Selector** rows, under Recipient |
| Recipient not the wallet ("Unknown"; also Implicit, FeeCollector) | Recipient row, always on the sheet |
| Deadline, including "Expired" | under Recipient |
| Price from one source only | notice above the Details toggle |
| Unpriced-pair consent (server tier, or a 409) | block above the Details toggle; still gates Confirm |
| Error line (simulation or build failure) | between Details and the button |
| "1. Approve → 2. Swap" and the exact-approval note | between Details and the button |
| Price gate or other block | the button's own words, disabled |
| Minimum output still being frozen | skeleton in its own row |

The sheet has no separate stale-quote or simulation-warning element: a gate on the card disables Confirm with its words.

## Evidence 4: runs
Base `c0c03428`, last code commit `2d5cd5e1`, verified head `8a63fa49` (that code plus this file), `node -v` v22.23.5.
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/ui-v2-dca-fit-and-review-details

- Red first, unchanged code: 6/6 browser and 12/12 component tests failed; label test failed (`Received: "ParaSwap V6"`).
- Red again, final tests over `c0c03428`'s six source files: 13 unit failed (of 42), 8/8 browser failed.
- v2 + decoder vitest after commit 3, before the existing tests were updated: 10 failed (9 read a moved row, 1 bug in a new test); after: 1680/1680.
- v2 browser suite: run 1 did not start (type error in my new test, `open` shadowed, so the build failed); run 2 86 passed, 13 skipped; run 3 (`2d5cd5e1`) 86 passed, 13 skipped (the skips are screenshot cases).
- agent-verify: run 1, 13:02 to 13:18, load 9.02 at the start: **RESULT FAIL (1 check)**. suite 13418 passed, **2 failed**, both `Test timed out in 5000ms`, neither file changed here: `useQuote.log-quote.callers.test.ts` (5078 ms) and `token-sheet.arrows-stocks.test.tsx` (5342 ms). lint-delta +0/+0, tsc 0 errors, build, v1-css, v1v2-parity 126, rpc-budget 36, codeql 0 new: all PASS; keeper not requested. Compared against `origin/main` `ab13c1a0`. Another session's suite (worktree `a123e-head`, none of this diff) timed out the same `useQuote` test (5055 ms) at 13:06. Not pushed at that point; the owner was asked and chose one more verify, pushing only if green.
- agent-verify: run 2, 14:52 to 15:04, started with no other verify or CodeQL run active, load 5.26: **RESULT PASS**. suite 13420 passed, 0 failed, 639 files; lint-delta +0/+0, tsc 0 errors, build, v1-css, v1v2-parity 126, rpc-budget 36, codeql 0 new: all PASS; keeper not requested. Compared against `origin/main` `c93ee2a9`.

**NOT verified:** the owner's screen and any browser but Chromium headless shell 1248 (Playwright 1.65.2 wants 1255, not installed); Linux CI (tightest margin 10 px); a real wallet; CoW review sheet; DCA with a warning, custom mode or a long hint showing (may scroll); long error or route on the sheet (scrolls).

## Feedback, P175 (`1f4d6ce3`, `248b99be`, `4c43ebf9`, `2d5cd5e1`)

### Edge case
- **The notification banner is not covered.** With it showing, the DCA page is 858 px at 1440x800 (58 over). It is the shell's, shown until answered or dismissed. Owner call.
- Deadline and the CoW "Gas fee" row are in neither of the owner's lists, so they stay on the sheet.

### Concern
- DCA spacing applies from 1280 px wide: chips and presets are 32 px high there instead of 44 (a touch laptop that wide gets them too). Below 1280 nothing changed.
- The review sheet stands taller and tighter from 601 px up. The phone sheet changes only by the Details toggle.
- The label is shared, so the old design's preview now reads "Velora V6.2" too (intended).
- EXISTING TESTS CHANGED, ASSERTIONS UNCHANGED, DETAILS OPENED FIRST: `review-sheet.test.tsx` (4 TESTS), `swap-card.test.tsx` (2), `swap-card.fiat.test.tsx` (1), `executing-press.lifecycle.test.tsx` (ITS `sheet()` HELPER).
- ONE EXPECTED VALUE CHANGED: `calldata-decoder.test.ts`, 'ParaSwap V6' IS NOW 'Velora V6.2'.
- Reads beyond the goal's list, to drive the rig: `SwapCard.tsx` (sheet mount, confirm), `ApprovalStep.tsx`, the swap fetch in `useSwap.ts`, the tier parser, the Velora fixtures.
- `origin/main` moved during the goal (up to `c93ee2a9`: PRs #779, #780, #782, #784). None changes a file this branch changes. Not merged in, so the merged result is **not verified** locally.
