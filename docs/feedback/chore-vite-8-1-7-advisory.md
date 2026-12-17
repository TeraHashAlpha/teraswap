# chore/vite-8-1-7-advisory — GHSA-p4f5-76q4-ffq7 (vite, CRITICAL)

## Checklist

- [x] 1. `npm ci` and the gate on origin/main, advisory range read, nothing changed
- [ ] 2. `overrides.vite` 8.1.6 -> 8.1.7 and the lockfile
- [ ] 3. One dated `$comment` line in `audit-allowlist.json`
- [ ] 4. Verify, FEEDBACK, push

## Gate on origin/main (`8057f21c`), exit 1

```
[package-lock.json] audit-gate: 2 high/critical advisories present, 1 allowlisted, 1 blocking.
[package-lock.json]   ALLOWLISTED  HIGH     zod (GHSA-mrhx-c7xc-m3w5) — fix none for 3.x (4.6.6 only), expires 2027-01-21
[package-lock.json] audit-gate FAILED — 1 problem:
[package-lock.json]   NOT allowlisted:
[package-lock.json]   CRITICAL  vite (GHSA-p4f5-76q4-ffq7) — Vite: Network-exposed development server permits remote code execution
[contracts/order-engine/executor/package-lock.json] audit-gate: 0 high/critical advisories present, 0 allowlisted, 0 blocking.
```
