# feat/ui-v2-light-mode-phase-2 (goal 192: UI v2 light mode, phase 2 of 2)

Base: `origin/main` f689ad6d (PR #801); main moved to ce962804 (PR #799: baskets API, lib, tests, one migration; nothing under `src/ui`, `src/components` or a page) and was merged in before the last verify.
Spec: `192-details.md` (BINDING) + the pack `teraswap-light-mode/` (component-spec 0, 1, 3, 7, 8, 9, 10; README-ARCHITECT 5; mockups 01, 05, 06, 07, 08, 09, 11, 12).
Phase 1 record: `docs/feedback/feat-ui-v2-light-mode-phase-1.md`. Everything stays behind `NEXT_PUBLIC_THEME_TOGGLE` (off in production); every light selector is `html.light[data-theme='light']`.

## Tasks

- [x] 1a. Landing (mockup 01)
- [x] 1b. Portfolio (05): palette from phase 1 already matched; no code change (see evidence 1)
- [x] 1c. DCA, including the review sheet (06)
- [x] 1d. Orders and History (07)
- [x] 1e. Analytics and charts (08), chart colours follow the theme without a reload
- [x] 1f. Limit and SL/TP "Soon" (12)
- [x] 1g. Docs, Privacy, Terms (11); `/status`: UI v2 renders no status page, nothing to do
- [ ] 2a. Phone notice banner (dark before PR #801 vs now): STOPPED AT THIS ITEM, it was already narrow in dark before PR #801 (evidence 4a)
- [x] 2b. Phone header with the toggle, widths before and after
- [x] 2c. The "paper wash": every place needs it; ratios without it
- [x] 3. Proof, run again after the last code commit
- [x] 4. Verify and this file

## Evidence

### 1. Per page: states captured, what still differs from the mockup, and why

Light shots: `~/Desktop/teraswap-light-mode-shots/phase-2/light/`, 176 files (88 states × 1440x800 and 390x844), named `<state>--<mockup>-<W>x<H>.png`. Dark and phase-1-style baselines beside them (`baseline/`, `r1/`, `r2/` are working rounds).
Mockups 05, 07 and 12 are composites (two panels side by side, with invented headers such as "ORDERS · WALLET NOT CONNECTED"); the live app is one panel, so live copy is kept everywhere.

| Page | States | Remaining differences from the mockup |
|---|---|---|
| Landing (01) | hero; performance, why-teraswap, security, experience, features, roadmap, cta, docs sections; full route; at both sizes | The footer contact link is the live lowercase bronze email (mockup: uppercase muted): copy not changed. The photo credit keeps its paper chip (see 5). "VERIFICATION CHECKS" still wraps to two lines at 390 (12 px floor). |
| Portfolio (05) | disconnected, loading, empty, with tokens, small tokens, error, rate-limited | No code change: phase 1's tokens already draw it. The live Portfolio has no $/EUR switch (`CurrencySwitch` is mounted only on Swap), so that state of the spec does not exist. |
| DCA (06) | gate on a non-live chain (disconnected, connected), form on Base, filled, with the notice, review sheet, active and finished positions, cancel sheet, receipt | Review sheet: the signed-floor row wraps inside the value column (3 lines of label at 390); in dark that row runs out of the sheet (a dark defect, see Feedback). |
| Orders, History (07) | disconnected, empty, active/completed/cancelled rows, row expanded (DCA, limit), cancel in progress, history rows, empty, error | The 🔗 emoji tint is the platform font's. |
| Analytics (08) | all time, 24h, empty, disconnected; three top figures and the "counted at a real price" line; best routes, popular pairs, volume trend, activity | The bars' tooltip is the browser's native `title`: it cannot be styled. Best routes: leader bronze, second teal, third ink (my reading of README-ARCHITECT 5, see 5). |
| Limit, SL/TP "Soon" (12) | disconnected, on Ethereum, on Base, both tabs | The pane is v1's `ComingSoonPanel`, restyled by CSS only. v1 and UNTOUCHED: its markup, copy, behaviour, the ◇ icon, the tag's colour classes, the `bg-cream-gold` button (`src/components/ComingSoonPanel.tsx`). |
| Docs, Privacy, Terms (11) | docs overview, liquidity sources, privacy, fee structure, roadmap; privacy; terms | Mockup 11's nav entry has its rule inside; mine is drawn outside the entry so it never sits under a glyph. |
| Mobile (09) | every state above at 390x844, bottom sheets included | Real phone not tried (see 6). |

Charts: SVG/div charts only (Analytics bars and tracks, the landing route race); no canvas chart exists in v2. `light-charts.pw.ts` toggles the theme without a reload and compares each chart element's painted colour with its `--lm-chart-*` token (light), a different colour (dark), and back; 7 charts, all pass.

### 2. Dark unchanged (pixel counts)

Same 88 states (8 routes + 80 states) × 2 sizes = 176 captures per build, fixed clock, `animations: 'disabled'`, 1500 ms wait, compared pixel-exact (pngjs) with a build of main f689ad6d (flag off). Scroll states (cancel sheets, receipt, split review) are captured from the top with smooth scroll off: their fixed overlay follows the scroll offset, which differed between runs of the SAME build (1.2 M px "differences" with identical content). Shots: `~/Desktop/teraswap-light-mode-shots/phase-2/dark/{main,branch-off,branch-on}/`.

- **Flag OFF (production's setting): 168 of 176 identical; 8 differ by 4 to 17 pixels**, all in two corners (629,266 to 650,270 and the ♫ button at 37,661 to 1419,691). Main against main differs in the same two boxes (`main` vs `main2`/`main3`/`main4`: the same files, 8 to 17 px): an animation that `animations: 'disabled'` does not stop. Total 96 px.
- **Flag ON, stored dark: 152 of 176 differ, and every difference is the toggle's region**: the header band (desktop x 875 to 1160, y 13 to 71; phone x 176 to 369, y 28 to 59) = the 44x44 toggle and what it pushes left (chain selector, address, the banner's Enable / Not now). Outside the band: `overlay-chain-menu` at 390 (7,923 px, the dropdown under the shifted selector) and the same 7 noise files. 24 captures are identical.

### 3. Contrast (light, every state)

`light-contrast.pw.ts` over all 176 captures: 152 measured (24 are shot-only landing sections), **21,962 elements, 0 failures, 0 under 12 px** (the 11 px footer excepted). Three lowest ratios: **4.52** ("DCA Buy" on Analytics 1440; also "Failed" on DCA positions 1440), **4.56** ("+0.7423 USDC vs Uniswap V3", split offer 1440), **4.60** ("Notice", SL/TP 1440).

### 4. The three section-2 items

**4a. Phone notice banner: STOPPED AT THIS ITEM, nothing changed.** On main before PR #801 (62f4a73d, dark, 390x844) the notice text already wraps in a column of a few words ("Enable / notifications / to know / when your / orders fill, / even in / background."); with the toggle on, in dark and in light, it is the same column. Not made narrower by the toggle, so no room to restore, and a dark change is out of scope. Shots: before `~/Desktop/teraswap-light-mode-shots/phase-2/section2/pre801-dark/route-swap-disconnected-390x844.png`; now `.../branch-dark/route-swap-disconnected-390x844.png` (and `.../branch-light/`).

**4b. Phone header with the toggle (connected, banner on).** Widths in px, before = main before #801 (no toggle), after = toggle build (identical in dark and light). Nothing clipped or overlapping; no page overflow; at 390 and 375.

| | logo | toggle | chain | address | Launch app / Menu (landing) |
|---|---|---|---|---|---|
| before 390 | 130.9 | none | 44.4 | 126.3 (x 247.7) | 95 / 44 (x 227 / 330) |
| after 390 | 130.9 | 44 (x 163) | 44.4 (x 209) | 112.6 (x 261.4) | toggle 44 (x 181), 95 / 44 unchanged |
| before 375 | 130.9 | none | 44.4 | 126.3 (x 232.7) | 95 / 44 (x 212 / 315) |
| after 375 | 103.4 (steps down below 390) | 44 (x 148) | 44.4 (x 194) | 112.6 (x 246.4) | toggle 44 (x 166), 95 / 44 unchanged |

`light-header.pw.ts` now also runs at 375 (1440 / 390 / 375 / 360 all pass). Shots: `section2/header/{before,dark,light}/`.

**4c. The paper wash: every place needs it; none removed.** Without it (measured with the wash set to nothing, same states):

| Place | Without the wash | Verdict |
|---|---|---|
| Landing (`--nar-veil` 35%) | lowest 4.34 ("BEST · ROUTE A", 1440), 4.38 at 390; 5 / 8 failing (performance, features, docs sections, hero "Swap →" 4.47) | kept |
| Docs | lowest 4.22 ("Non-custodial", 1440), 4.21 at 390; 33 / 40 failing | kept |
| Privacy | lowest 4.12 (contact email, 1440), 4.21 at 390; 7 / 9 failing | kept |
| Terms | lowest 4.12 (contact email, 1440), 4.25 at 390; 6 / 9 failing | kept |
| Phone notice (45%) | the "Notice" label at 4.31 to 4.40 in 10 phone states (13 failed that run; 3 History states were my own glyph bug, fixed since) | kept |

### 5. Chosen without the pack (each with a screenshot in `light/`)

1. Header "Connect Wallet" is bronze, not ink: mockups 02, 05, 07, 12 draw it bronze (sampled 117,89,31), component-spec 2.2 says `--lm-text`. Mockups win; phase 1's ink override removed. `limit-disconnected--12-limit-sltp-soon-1440x800.png`.
2. Review sheet floor row wraps in light only. `dca-review--06-dca-390x844.png`.
3. Photo credit keeps its paper chip (it hides body text it overlaps). `landing--01-landing-hero-1440x800.png`.
4. The Orders empty-list emoji is lifted from 40% to 75% (it was 2.5:1). `orders-empty--07-orders-history-1440x800.png`.
5. Docs nav rule drawn outside the entry (a box-shadow). `docs--11-docs-1440x800.png`.
6. DCA ring label ("Buying now") and the hero figure labels get tighter letter-spacing so they stay on a line at 12 px. `dca-positions--06-dca-1440x800.png`, `landing--01-landing-hero-390x844.png`.
7. Soon pane: tag is a bronze mono label with a 2 px left rule (by shadow: design-review-1 allows no other `border-left`), buttons square, outlined / filled as the mockup. `limit--12-limit-sltp-soon-1440x800.png`.
8. Analytics: best-route ranks leader bronze (`--lm-chart-2`), second teal (`-1`), third ink (`-3`); the activity arrow takes the strong bronze for 4.5:1. `analytics--08-analytics-1440x800.png`.
9. DCA gate: second network outlined, "Swap Now" ghost, from component-spec 2.5. `dca-gate-disconnected--06-dca-1440x800.png`.

### 6. Verify, SHAs, compare, NOT verified

- Node: `v22.23.5` first on PATH (`/opt/homebrew/opt/node@22/bin`); load gate `LC_ALL=C sysctl -n vm.loadavg`, second field tested with 15.66 (WAIT) and 9.5 (START) first.
- **Verify run 1** (`caffeinate -i scripts/agent-verify.sh --codeql`, 45137488, load1 1.56): FAIL, suite 1 failed: `design-review-1.test.ts` (no `border-left` in another colour): my Soon-tag rule. Fixed in ad7d6651 (box-shadow). Nothing else red.
- **Verify run 2** (same command, 9911c336, base ce962804, load1 under 10, nothing else of mine running): **PASS**: suite 14131 passed, 0 failed, 671 files; lint-delta +0/+0; tsc 0; build ok; v1-css OK; v1v2-parity 126; rpc-budget 36; codeql head 4 / base 4 / new 0.
- Proofs run on the final code (rebuilt, toggle on): light contrast 176 passed; charts + header 20 passed; fit suites `fit`, `mobile`, `intro`, `sheets-above-fabs` 102 passed, 13 skipped in dark and the same in light (`V2_THEME=light`); `e2e/third-party-hosts` 15 passed, 1 skipped as is and with light stored (a temporary line in its rig, reverted). Dark captures above, flag off and on.
- Commits (signed): cfa98c8a checklist; 01348910 states + rig; 1ac66fea header wallet; d28027f6 landing; f37b25b6 DCA; 5dfdb07b Orders/History; 9fccb215 Analytics + charts; 680917c8 Limit/SL-TP; 1edc27e6 Docs/legal; b6bc7bff header at 375; 45137488 empty-mark fix; ad7d6651 Soon-tag rule fix; eacae412 merge of main; 9911c336 test notes (comments only); this file.
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/ui-v2-light-mode-phase-2 (no PR opened).
- **NOT verified**: a real wallet with real data (all states are the rig's fixtures, `/api/*` answered locally); a real phone; Safari (Chromium only); the flag turned on anywhere; hover and focus states beyond what the suites exercise.

## Feedback

### Edge case
- The phase 1 rig answered `/api/analytics` with the bare dashboard, but `useAnalytics` reads `json.dashboard`: the Analytics dashboard (KPIs, best routes, pairs, volume chart, activity) never rendered in any earlier capture or contrast run. Fixed in `rig.ts` (CHANGED IN PHASE 2, in capitals there); it is a test-rig fix, no shipped code.
- The contrast gate now clips a scrolling element at its padding box instead of its border box (CHANGED IN PHASE 2, in capitals in `light-contrast.pw.ts`); no expectation was loosened: a sheet's hairline no longer counts as covered text.
- My own regression, caught by the gate: a rule lifting the empty-mark opacity matched History's muted glyph and took it to 3.3:1. Narrowed to the one 40% emoji (45137488).
- Mockup against spec conflict on the disconnected wallet link: see 5.1.

### Concern
- **Dark defect found, not touched (dark must not change):** the DCA review sheet's "Signed floor per order (total)" row runs out of the sheet at 390 in dark (the label wraps to several short lines, the value spills over it); `dark/main/dca-review-390x844.png`. Light wraps it. A dark fix belongs to an owner-approved goal.
- The phone notice column is a few words wide in dark already (4a): needs a design decision (owner / Architect).
- Captures of the SAME build differ by 4 to 17 px at two animated spots even with `animations: 'disabled'` (a ♫ ring, a spinner); and fixed overlays depend on the scroll offset of the click. Any future "0 differing pixels" proof must scroll to the top and tolerate those two boxes.

### Test gap
- No automated check of the pixel-equality of dark; it is a manual capture run (scripts were throwaway and are not committed).
- The native `title` tooltip on volume bars is untested and unstyled.
