# Feedback: fix/ui-v2-dca-fits-with-notice

## Checklist
- [x] 1. Measure, change nothing
- [x] 2. DCA page fits at 1440x800 and larger with the banner showing
- [x] 3. Fit test: banner-showing case at 1440x800 and 1864x855, red on origin/main first
- [x] agent-verify --codeql on the last code commit: PASS
- [x] Evidence, push, compare link

## What changed
From 1280 px wide the banner sits in the header's row, between the logo and the network menu, instead of on a row of its own. So it adds
no height. No word, action, hook or control size changed. Below 1280 px, and once dismissed, the layout is as before. The banner is the
shared frame's, so **every v2 tab** gets the same change.

## Evidence 1: `document.scrollHeight` in px, banner showing, **before → after**

Before `8057f21c`, after `37b13e41`; production build, v2 rig, Chromium headless shell 1248. After, banner and dismissed are equal on
every row, and no dismissed value moved. `c` connected, `n` not; one value where they are equal. DCA is on Base (empty form and amount
typed are equal); the rest on Ethereum. The banner was 64 px plus a 16 px margin.

| Page | 1440x800 | 1864x855 | 1280x720 |
|------|----------|----------|----------|
| DCA | 858 → **800** | 858 → **855** | 858 → 778 (scrolls 58, as dismissed) |
| Swap | 800 → 800 | 855 → 855 | c 764 → 720, n 757 → 720 |
| Portfolio | c 852 → 800, n 800 | 855 → 855 | c 852 → 772, n 720 |
| Orders | c 978 → 898, n 800 | c 978 → 898, n 855 | c 978 → 898, n 720 |
| History | c 1005 → 925, n 800 | c 1005 → 925, n 855 | c 1005 → 925, n 720 |
| Analytics | c 1428 → 1348, n 864 → 800 | c 1428 → 1348, n 864 → 855 | c 1428 → 1348, n 864 → 784 |
| Limit | 823 → 800 | 855 → 855 | 823 → 743 |
| SL/TP | 803 → 800 | 855 → 855 | 803 → 723 |

Commit 1's question: **yes**, the banner alone made other pages scroll: Swap (1280x720), Portfolio connected (1440x800), Limit and SL/TP
(1440x800), Analytics not connected (1440x800, 1864x855). Those all fit now. History, Analytics, Limit and SL/TP are beyond the pages asked
for; they are here because the frame change reaches them.

## Evidence 2: screenshots, `~/ts-worktrees/ui-v2-notice.shots/`
- DCA 1440x800: `before-dca-1440x800-connected-banner.png`, `after-dca-1440x800-connected-banner.png` (also `-not-connected-`, other sizes and pages).
- Tightest header (1280, unsupported chain, network menu open): `edge-1280x720-137-connected-menu.png`. Phone, unchanged: `edge-375x812-8453-connected.png`.

## Evidence 3: runs
Base `8057f21c`, last code commit and verified head `af714a80`, `node -v` v22.23.5. `origin/main` was still `8057f21c` after the run.
Commits: `bd904c4a` (measure), `37b13e41` (fix), `af714a80` (test).
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/ui-v2-dca-fits-with-notice

- Load gate self-test: 15.66 blocked, 9.5 passes.
- `vitest run src/ui/v2` on the fix, before commit 2, load 39 (other sessions): 1667 passed, **5 failed**, all `Test timed out in 5000ms`, in `token-sheet.test.tsx`, `token-sheet.arrows-stocks.test.tsx` and `position-prices-one-read.test.tsx`, none changed here. Not rerun on their own; the verify's full suite below includes them.
- `fit.pw.ts` over `8057f21c`'s three source files: 4 failed (the banner cases, 858), 8 passed. On the fix: 12 passed.
- Whole v2 browser suite on the fix: 90 passed, 13 skipped (screenshot cases).
- Verify, start 19:58: the load gate refused (27.83); nothing ran.
- Verify run 1, start 20:00:19, load 8.93: **no result**. Claude Code stopped it because the system was critically low on memory. Its leftover temporary base worktree was removed.
- Verify run 2, 20:24:00 to 20:36:12, load 6.83, 77% memory free: **RESULT PASS**. suite 13525 passed, 0 failed, 645 files; lint-delta +0/+0, tsc 0 errors, build, v1-css, v1v2-parity 126, rpc-budget 36, codeql 0 new: all PASS; keeper not requested. Another session's verify ran beside it.

**NOT verified:** the owner's screen; any browser but Chromium headless shell 1248 (Playwright wants 1255, not installed), so not Safari or
Firefox; Linux CI's font metrics (1440x800 has 22 px to spare); pressing ENABLE and the browser's own permission prompt; a real wallet;
DCA with a warning, custom mode or ADVANCED SETTINGS open (may scroll).

## Feedback, P1–P3 (`bd904c4a`, `37b13e41`, `af714a80`)

### Edge case
- Headless Chromium does not show the banner by itself. The test forces `Notification.permission` to `default` and asserts the banner is on screen before it measures.
- A browser without CSS subgrid or `:has` (before Safari 16, Chrome 117, Firefox 121) keeps the banner on its own row, so DCA still scrolls there.

### Concern
- **Owner to judge by eye:** the banner now reads as part of the header from 1280 px.
- Keyboard order is unchanged (logo, network, wallet, Enable, Not now), so from 1280 px focus reaches the banner after the wallet button although it shows to its left.
- Found, not changed (mobile is out of scope): at 375 px the banner's words are squeezed into a 66 px column and the banner is 160 px tall.
- Reads beyond the goal's list: `Header.tsx`, `shell.css`, `Surface.tsx`, `src/ui/v2/CLAUDE.md`, `rig.ts`, `playwright.config.ts`, `useNotificationPrompt` (in `useOrderNotifications.ts`), the `v2-mobile-parity` job in `e2e.yml`, `design-review-1.test.ts` (to see what it pins on the banner), a `grep` of `Button.tsx`, and the contract rows of `DEPLOYMENTS.md` (read by the build script, for the DCA build variables).
