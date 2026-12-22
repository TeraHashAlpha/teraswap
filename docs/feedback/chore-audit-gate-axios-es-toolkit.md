# chore/audit-gate-axios-es-toolkit — axios GHSA-6746-99mh-37fc, es-toolkit GHSA-mc5p-3gj7-h877 (HIGH)

## Checklist

- [ ] 1. `npm ci`, gate on origin/main, advisory ranges and publish dates
- [ ] 2. Resolve each advisory (pin or allowlist) and one dated `$comment` line each
- [ ] 3. `npm ls`, exposure (source, installed code, `next build` output)
- [ ] 4. Tests of wallet paths, build, chunk sizes (only if a version moves)
- [ ] 5. Verify, FEEDBACK, push
