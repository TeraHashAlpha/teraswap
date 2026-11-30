# fix/remove-permit2

Owner decision 2026-11-29: TeraSwap does not use Permit2. Base: origin/main `03308a89`.

## Checklist
- [ ] New tests, red on origin/main first
- [ ] Remove the `permit2` approval method and what only served it (v1 + v2)
- [ ] Archive Permit2EducationModal / Permit2Sheet (and their tests)
- [ ] Remove visible text that says or implies TeraSwap uses Permit2
- [ ] Remove Permit2-only constants and helpers; replace the caps guard
- [ ] CLAUDE.md line, parity and state block
- [ ] Differential: approval plans + swap lifecycle states, v1 and v2
- [ ] Real browser, production build, v1 and v2
- [ ] `scripts/agent-verify.sh --codeql` once on the last code commit

## Owner answers (asked once, 2026-11-29/30; they supersede the goal text)
1. Mixed sentences: delete the whole Help sentence and the whole Docs parenthetical.
2. `approving_permit2` is also the exact flow's in-flight status (premise correction): rename it to `approving`;
   remove the never-set `signing` approval status and its `Signing...` branches.
3. Dead EIP-2612 code goes too: `planApproval`, method `eip2612`, the `nonces()` read and its ABI.
4. Keep the approvals-list record method `permit2` and its `Permit2` label (reads an existing allowance record).
