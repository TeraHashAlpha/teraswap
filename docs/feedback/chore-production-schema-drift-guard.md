# chore/production-schema-drift-guard (goal 156)

## Checklist
- [x] 1. Production snapshot of `orders` and the test that reads the names from the code
- [x] 2. Declared-vs-production lists
- [x] 3. Migration recording the manual `error` column
- [x] 4. `order_executions`: no usable production read in the repo; SQL printed for the owner
- [x] 5. Runbook section
- [ ] `scripts/agent-verify.sh --keeper` once, push
