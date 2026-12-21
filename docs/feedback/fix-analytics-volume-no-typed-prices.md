# Feedback: fix/analytics-volume-no-typed-prices (goal 191)

Spec: `~/Desktop/teraswap-architect-pack/goals/191-details.md` (binding). Audit behind it: A130.

## Task checklist

- [ ] Commit 1: `APPROX_PRICES` leaves the volume path; no trade is valued by symbol; no stored value adds 0 and is unpriced.
- [ ] Commit 2: a stored EXECUTION value counts only as a JSON number from 0 to 10 000 (A130 S-1); above it counts 10 000 and one warn line.
- [ ] Commit 3: MEASURE ONLY, every other place under src/ that trusts an order's symbol from the request.
- [ ] Commit 4: runbook and product-claims words.
- [ ] Evidence 1 to 5 below.
- [ ] ONE `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit (every run listed).
- [ ] Push, compare link, stop (no PR action).
