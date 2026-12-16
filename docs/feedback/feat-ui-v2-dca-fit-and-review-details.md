# Feedback: feat/ui-v2-dca-fit-and-review-details (goal 175)

## Checklist
- [ ] 1. Measure, change nothing
- [ ] 2. DCA page fits at 1440x800 and larger
- [ ] 3. Review sheet: Details toggle
- [ ] 4. Label "ParaSwap V6" to "Velora V6.2"
- [ ] 5. Tests (each red on origin/main first)
- [ ] agent-verify --codeql on the last code commit
- [ ] Evidence, push, compare link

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
