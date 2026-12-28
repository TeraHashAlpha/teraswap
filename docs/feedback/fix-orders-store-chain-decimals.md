# fix/orders-store-chain-decimals (goal 201). Auditor required

- [ ] R1 the route stores both tokens' on-chain decimals, refuses a different claim, refuses when unreadable
- [ ] R2 every panel order stored exactly as on main
- [ ] R3 the keeper's fallback to 18: measured
- [ ] R4 read-only report of stored rows that differ
- [ ] `scripts/agent-verify.sh --codeql`
