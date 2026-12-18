# Feedback — fix/ui-v2-sheets-above-floating-buttons

Goal: on a phone the two floating buttons (sound ♫, help ?) are drawn on top of every v2 sheet. Base: origin/main 20e1d1a5 (PR #792 merged).

## Task checklist

- [x] 1. Measure, change nothing (this section's table)
- [ ] 2. While a sheet is open nothing of the page is above it or reachable through it
- [ ] 3. Tests, each failing on origin/main first; PR #792 fit cases unchanged + an 8 px margin check
- [ ] Verify (`scripts/agent-verify.sh --codeql`), push, compare link

## Commit 1 — measurement (before; production build of origin/main, real Chromium, the repo's rig)

How: `next start` on a build of origin/main, the mocked wallet and network of `rig.ts`; for each sheet open, `document.elementFromPoint` at the
centre of each floating button and at the centre and 4 px inside the left edge of every control of the sheet (controls clipped by a scroller
or below the window are skipped); then one real mouse tap 4 px inside the left edge of "Details". The measuring spec was scratch, not committed.

### Layers today

| Thing | Own z-index / position | Stacking context it lives in | Effective rank |
|---|---|---|---|
| Sheets (`.ts-sheet-root`, modals.css) | 80, fixed | the shell's `div.relative.z-10` (AppShell.tsx:95, ContentShell.tsx:37) | **10** |
| Help drawer (a `Sheet` rendered by `HelpFab`, outside that div) | 80, fixed | root | 80 |
| Floating buttons ♫ ? (Fabs.tsx `FAB`) | 50, fixed | root | 50 |
| Toasts region (toasts.tsx:95) | 200, fixed | root | 200 |
| Account and network menus | 50, absolute | the same `z-10` div | 10 |
| Notice banner, header | auto, static | the same `z-10` div | 10 |

So a sheet (10) is under the buttons (50); the toasts (200) are above both.

### Who receives a tap, before

| Sheet open | 390x844 | 360x740 | 1440x800 |
|---|---|---|---|
| none (control) | each button takes its own centre | same | same |
| review (ready to sign) | both fab centres → the fabs. "Details" left+4 (24,715) → **Mute sound**; a real tap there muted the sound (aria-pressed true→false) and left Details closed | both fab centres → the fabs. No sheet control on screen under a fab (Details is below the fold, the sheet scrolls) | both fab centres → the fabs; no control under a fab |
| slippage | both fab centres → the fabs. "OK" centre (348,749) → **Open help** | both fab centres → the fabs. "OK" centre (318,645) → **Open help** | both fab centres → the fabs; no control under a fab |
| token picker | both fab centres → the fabs; no control under a fab | both fab centres → the fabs. Row "FRAX" left+4 (24,622) → **Mute sound** | both fab centres → the fabs; no control under a fab |
| help drawer (own layer) | both fab centres → the sheet | both → the sheet | ♫ centre → the veil, ? centre → the sheet |

18 of 18 fab-centre taps under review/slippage/token land on a button, not on the sheet or its veil. Token sheet "Scroll … left" arrows
report a miss on every size (4 each): the chip row sits over them, unrelated to the buttons and untouched here.

Sheets not reached in the browser: split review, CoW order review, consent, and the DCA sheets (DcaReview, DcaSign, DcaCancel, Receipt). They are
opened by SwapCard's lifecycle state and the DCA build env, outside the files this goal allows reading; they render through the same `Sheet` →
the same `.ts-sheet-root` in the same `z-10` layer, so the layer table above holds for them.

Screenshots: `~/ts-worktrees/ui-v2-fabs.shots/before-<size>-<sheet>.png`.
