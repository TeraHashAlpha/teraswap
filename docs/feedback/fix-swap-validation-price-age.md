# fix/swap-validation-price-age

Goal 145: SEC-11 and SEC-12 from A85 (`audits/A85-security-checklist-2026-11-17-main-4a4129ef.txt`), and the price-age rule of
`goals/145-details.md` (owner's decision 2026-11-30). Branch from origin/main `f34f8632` (PR #746).

## Checklist
- [ ] 0. Confirm SEC-11 and SEC-12 on origin/main
- [ ] 1. SEC-11: one shared check function for `/api/swap` and `/api/v1/swap` (selector allow-list + oracle price check)
- [ ] 1b. `/api/swap` differential: seeded requests and upstream answers, every outcome and status, main vs branch
- [ ] 2. SEC-12: decimals from the catalog, else an on-chain read (cached, bounded, chain-aware); request value ignored and logged without it
- [ ] 3. Price age: every feed's published heartbeat recorded, one rule on screen and server (1.5 x heartbeat, else 60 min), visible sentence
- [ ] 3b. Generated feed table with a source per feed, and a report-only check against Chainlink's list
- [ ] 3c. Effect: per feed old and new limit on each side, tokens that gain or lose a server price (one public read)
- [ ] Tests fail on origin/main first; mutants (v1 selector skipped, request decimals trusted, fallback back to 25 h, heartbeat ignored)
- [ ] Verify run (`agent-verify.sh --codeql`, once, load gate), both SHAs, compare link
