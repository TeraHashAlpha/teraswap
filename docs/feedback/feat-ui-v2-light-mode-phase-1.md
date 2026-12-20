# feat/ui-v2-light-mode-phase-1 (goal 190: UI v2 light mode, phase 1 of 2)

Base: `origin/main` 3db4a653. Spec: `190-details.md` + the pack `teraswap-light-mode/`.

## Tasks

- [x] 0. Measure first (no change)
- [x] 1. Foundations: tokens, `data-theme`, `theme-color`, no flash, flag gate, the eight light photos
- [x] 2. Toggle in the app and landing headers
- [x] 3. Shell, Swap, Review Transaction and overlays in light
- [x] 4. Proof: dark unchanged, light screenshots, contrast, fit, no new external request, tests
- [x] 5. FEEDBACK (evidence 1 to 6)

## Measurement (commit 0, `origin/main` production build on loopback, every `/api/*` from fixtures, `/swap` 1440x800)

| Visitor | `<html>` | `theme-color` | `body` | UI v2 (`.ts-v2`) |
|---|---|---|---|---|
| default | `dark` | `#080B10` | `rgb(8,11,16)` | dark |
| stored `teraswap-theme=light` | `light` | `#F5F0E8` | `rgb(245,240,232)` | **still dark** |
| stored `system`, light OS | `light` | `#F5F0E8` | `rgb(245,240,232)` | **still dark** |

So a light preference today changes the browser chrome and the body behind the opaque app, nothing inside it (8 of 1 152 000 pixels differ from dark,
in the header; the two light shots are identical). Shots: `~/Desktop/teraswap-light-mode-shots/before/`.

- Photos: static `import` of AVIF/WebP from `src/ui/v2/photos/`, served hashed from `/_next/static/media/` (same origin). The four tab stills and the
  narrative set have "baked" dark variants; `PhotoBackground.tsx` draws them as `<picture>` with veil, scrim, fade and band layers from `photo.css`.
- CSP (`csp-policy.js`): `script-src 'self' 'unsafe-inline'` and `img-src 'self' data: blob:` already. A pre-paint inline script and same-origin
  photos need **no** policy change (no nonce, hash or host).

## Evidence

Shots are outside the repo, in `~/Desktop/teraswap-light-mode-shots/` (`S/` below).

1. **Measurement:** the table above.
2. **Dark unchanged** (toggle off, `main` vs branch, same machine and fixtures, fixed clock, animations off): 90 screenshots (the 8 routes plus Swap, Review,
   overlay and page states, 1440x800 and 390x844). **Every one matches a capture of `main` at 0 differing pixels.** First pass: 83 of 90; the other 7
   (431 px) were spots that also differ between two captures of `main`, or were 0 px on recapture (3 states). Stored `light` with the toggle off: 16 route
   shots, 0 px against `main`. A first attempt at that last comparison was wrong (the `main` worktree had an older capture script and shot dark); redone.
3. **Light:** `S/light-final/`, 92 files, `<state>--<mockup>-<size>.png`, both sizes: swap idle (disconnected, connected), quoting, quoted, compare open and
   closed, insufficient, EUR, unpriced and single-source warnings, unverified token, blocked without oracle, split offered, error; review collapsed, details,
   warnings, unpriced consent, split, CoW; token selector, connect wallet, chain menu, wallet menu, help, slippage; landing, portfolio, DCA (gate and Base
   form), Limit, SL/TP, Orders, History, Analytics, Docs, Privacy, Terms; 8 disconnected routes.
4. **Contrast** (`__tests__/mobile/light-contrast.pw.ts`): 14 219 text elements on those 92 screens, **0 failures, 0 under 12 px**. Three lowest:
   4.56 (split, "+0.7423 USDC vs Uniswap V3"), 4.60 ("+0.000654 USDC vs KyberSwap"), 4.60 ("+0.6547 USDC vs KyberSwap"). Not judged: disabled
   controls, what a modal backdrop covers, the generated token initials (a logo stand-in); floating buttons are judged over the bare background.
   - **Header** (`light-header.pw.ts`, 1440 / 390 / 360, banner + connected wallet): fits, same positions in both themes. Keyboard order, app: logo,
     **theme toggle**, chain selector, wallet. Landing: nav links, **theme toggle**, Launch app, Menu.
   - **Fit suites** (`fit`, `mobile`, `intro`, `sheets-above-fabs`): 102 passed, 13 skipped in dark, the same in light (`V2_THEME=light`, toggle build).
   - **Requests:** `e2e/third-party-hosts` 15 passed, 1 skipped, as is and with `light` stored (temporary line in its rig, reverted). Light asks no host
     dark does not, and downloads only `light-*` photos; dark only the dark ones.
   - **First paint** with every app script blocked, under the real CSP header: stored light / system+light OS paint light, stored dark / nothing paint dark;
     no CSP violation. `csp-policy.js` is unchanged.
   - **Typed colours** in `src/ui/v2` (hex or numeric `rgb`): `.tsx` 9 → 4 (the speaker icon's 3 `var()` fallbacks, 1 on the dev kit page); `.css` 60 → 62
     (+4 in `tokens.css`, +2 in `tokens.light.css`, component literals moved there); `.ts` 15 → 15.

## Chosen without the pack

1. **A paper wash where text sits on the open photo** (landing, docs, legal; `--nar-veil`, 35%). The pack's veils alone left bronze and dim text at
   4.12 to 4.47. `S/light-final/privacy--11-docs-1440x800.png`
2. **Notice strip:** no fill (mockup) on desktop; on phones a 45% wash, without which "NOTICE" read 4.31. `.../swap-idle-connected--02-swap-active-390x844.png`
3. **Phone header with the toggle, in BOTH themes of a toggle build:** the toggle's margin reaches 6 px into each gap, the wallet address is tracked
   0.25 px (one line), and below 390 px the logo steps down to 21 px. A toggle-off build is untouched. Same shot.
4. **"Get a Wallet"** (RainbowKit) is the ink primary; the whole modal reads the light tokens. `.../overlay-connect-wallet--10-overlays-1440x800.png`
5. **12 px floor** is a class list in `light.css`: a few tiny labels are 1 to 3 px larger in light than in dark. `.../review-details--04-review-modal-390x844.png`
6. **Docs sections for features not live** are full strength in light (dark prints them at 50%, which on paper is 2:1). `.../docs--11-docs-1440x800.png`
7. **Floating buttons** keep no fill (component-spec 2.8), so page text can pass under them, as in dark. `.../route-swap-disconnected--09-mobile-390x844.png`
8. **Token selector:** live rows have no selected state, so mockup 10's bronze rule on the chosen token is not added. `.../overlay-token-selector--10-overlays-1440x800.png`

**Where the live code wins over the pack:** light `/docs` uses the zakim photo (README §4) while dark `/docs` uses overpass; UI v2 has no status page;
calldata that cannot be validated never reaches Review (blocked before), so there is no such Review state; the generated token initials are 2.2:1 at 11 px in
both themes and were left alone.

**Old `html.light` rules that reached UI v2, neutralised for v2 only:** `.text-cream` and `.text-cream-50` (`!important`) on the Limit, SL/TP and DCA
not-live panes (a v1 component): 1.9:1 before.

## Left for phase 2

Palette, photo and shell are in; contrast passes on fixture data; none was compared element by element with its mockup.
Portfolio `portfolio--05-portfolio-*` · DCA `dca-base--06-dca-*` (its review sheet was not captured) · Limit, SL/TP `limit--12-*`, `sltp--12-*` (made
readable only, still the v1 panel) · Orders, History `orders--07-*`, `history--07-*` · Analytics and charts `analytics--08-*` · Docs `docs--11-*` ·
Privacy, Terms `privacy--11-*`, `terms--11-*` · Landing `landing--01-landing-full-*`.

## 6. Verify, SHAs, what is not verified

`scripts/agent-verify.sh --codeql` under `caffeinate -i`, Node **v22.23.5**, nothing else of mine running; logs in `~/ts-worktrees/ui-v2-light-mode-phase-1.verify/`.

| Run | Head | Load at start | Result |
|---|---|---|---|
| 1 (13:32) | `68d402b8` | 1.53 | **FAIL, 1 check:** `v1-css`. The other checks passed (13 889 tests). My defect, fixed in `89972545`. |
| 2 (13:44) | `89972545` | 1.49 | **PASS:** 13 890 tests, 0 failed; lint +0/+0; tsc 0; build; v1-css; parity; rpc-budget; CodeQL 0 new. Keeper not run (untouched). |

The defect: the light tokens re-pointed `--particle-color` (from the pack), the variable by which `scripts/check-v1-css.mjs` recognises v1's stylesheet.
UI v2 draws no particles, so the line is gone and `photos/light.test.tsx` keeps the marker out of v2 stylesheets.

Proofs 2 to 4 ran on the build before the last two commits, which add one test state and remove that unused variable; they were not repeated.

Commits (all signed): `55ff1815` measure · `8f5fb667` foundations · `a745d546` toggle · `bc0e5be6` screens · `f0434970`, `68d402b8` proofs · `89972545` fix.
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/ui-v2-light-mode-phase-1

**NOT verified:** a real wallet (the rig's stub only), a real phone, Safari or Firefox (Chromium only), a Vercel Preview, data beyond the fixtures.

## Changed expectation and other notes

- **CHANGED EXPECTATION:** `src/ui/v2/tokens.test.ts`, `v2.colors` now expects `rgb(var(--v2-<name>-rgb, R G B) / <alpha-value>)`, not the hex.
- **For the owner:** the toggle-on build adds one inline pre-paint script in `src/app/layout.tsx`, and `ThemeContext`'s light `theme-color` (`#F4F1EA`)
  also applies to v1 pages. Turning the flag on needs a rebuild (`NEXT_PUBLIC_`). Nothing here turns it on.
- The test rig gained optional `balanceWei` / `allowance` and `V2_THEME=light`.
- **Command guard:** it refused one commit command because the command's text held a remote-shell word (in a `grep` pattern for the signature header).
  That check was dropped and signatures confirmed with `git log --format=%G?`. No file edit was refused.
- The new browser suites skip on a build without the toggle, so CI's `v2-mobile-parity` job does not run them.
