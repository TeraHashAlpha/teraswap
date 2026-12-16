# Feedback: fix/ui-v2-dca-fits-with-notice

## Checklist
- [x] 1. Measure, change nothing
- [ ] 2. DCA page fits at 1440x800 and larger with the banner showing
- [ ] 3. Fit test: banner-showing case at 1440x800 and 1864x855, red on origin/main first
- [ ] agent-verify --codeql on the last code commit
- [ ] Evidence, push, compare link

## Evidence 1: before (`8057f21c`, production build, v2 rig, Chromium headless shell 1248)

`document.scrollHeight` in px, **banner / dismissed**. One value pair covers connected and not; where they differ: `c` connected, `n` not.
Bold = the banner alone makes the page scroll. DCA is on Base (empty form and amount typed are equal); the rest on Ethereum.
The banner is 64 px plus a 16 px margin.

| Page | 1440x800 | 1864x855 | 1280x720 |
|------|----------|----------|----------|
| DCA | **858** / 800 | **858** / 855 | 858 / 778 |
| Swap | 800 / 800 | 855 / 855 | c **764** / 720, n **757** / 720 |
| Portfolio | c **852** / 800, n 800 / 800 | 855 / 855 | c 852 / 772, n 720 / 720 |
| Orders | c 978 / 898, n 800 / 800 | c 978 / 898, n 855 / 855 | c 978 / 898, n 720 / 720 |
| History | c 1005 / 925, n 800 / 800 | c 1005 / 925, n 855 / 855 | c 1005 / 925, n 720 / 720 |
| Analytics | c 1428 / 1348, n **864** / 800 | c 1428 / 1348, n **864** / 855 | c 1428 / 1348, n 864 / 784 |
| Limit | **823** / 800 | 855 / 855 | 823 / 743 |
| SL/TP | **803** / 800 | 855 / 855 | 803 / 723 |

History, Analytics, Limit and SL/TP were not asked for. They are here because one frame change reaches every tab.
