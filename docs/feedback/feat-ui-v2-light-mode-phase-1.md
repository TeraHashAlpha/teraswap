# feat/ui-v2-light-mode-phase-1 (goal 190: UI v2 light mode, phase 1 of 2)

Base: `origin/main` 3db4a653. Spec: `190-details.md` + the pack `teraswap-light-mode/`.

## Tasks

- [x] 0. Measure first (no change)
- [x] 1. Foundations: tokens, `data-theme`, `theme-color`, no flash, flag gate, the eight light photos
- [ ] 2. Toggle in the app and landing headers
- [ ] 3. Shell, Swap, Review Transaction and overlays in light
- [ ] 4. Proof: dark unchanged, light screenshots, contrast, fit, no new external request, tests
- [ ] 5. FEEDBACK (evidence 1 to 6)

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
