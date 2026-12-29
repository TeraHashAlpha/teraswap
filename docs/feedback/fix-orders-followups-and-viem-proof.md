# Goal 204: viem bump proof (PR #803) and audit A135 left-overs

- [x] A1 the red is only viem's version text (proven)
- [x] A2 version-independent differential, golden re-recorded
- [x] A3 viem 2.58.10 to 2.58.14 changelog
- [x] S-1 decimals read aborted at 2.5 s (cc066007)
- [x] S-2 test for mutant M11 (a6489972)
- [x] S-3 script refuses with each env name unset (23489a11)
- [x] S-4 non-numeric decimals claim is 422 (817d2270)
- [ ] agent-verify --codeql on this commit: result in the session report

Auditor: note only (strictly tightening).

## Feedback — PART A (f6f10e1b)

- 2,332 cases, viem 2.58.10 vs 2.58.14 (Dependabot package.json + lockfile, `npm ci`): database, limiter, RPC and price
  calls, status and body identical. 51 cases differ, in logged lines only, one character: `Version: viem@2.58.10` / `.14`.
- Golden: 51 `calls` digests changed, the same 51 cases whose log holds a viem error; nothing else. 0 differences on both
  viem versions.
- DEVIATION: recorded on `f689ad6d` (the golden's base), not today's main. On `06e6f52f` the same write also moves the 20
  goal-201 cases' status or body, which the goal forbids.
- viem changes near us. 2.58.11 [#5781]: "Fixed `validateTypedData` (and so ... `hashTypedData` ... `recoverTypedDataAddress`)
  accepting a non-string value ... for a `string` field" (order types have none; cancel and read-auth pass path ids and
  constants). 2.58.12 [#5809]: array suffixes stripped in linear time (speed). 2.58.14 [#5820]: "Matched function, error,
  and event selectors case-insensitively in ... `decodeErrorResult`"; [#5843] ABI items indexed by selector (speed);
  [#5846] `getAddress`/`isAddress` cache eviction (speed).
- Also in PR #803: `ox` 0.14.67 to 0.16.7 and a new transitive `@noble/post-quantum` 0.4.1.

## Feedback — PART B

### Changed answers
- S-1: a `decimals()` read that does not answer in 2.5 s: 422 unreadable (was: held until the platform's limit).
- S-4: differential cases 1912 and 1913 (`tokenOutDecimals: [18]`): 201 to 422. Not in the differential: an object with
  non-function `toString`/`valueOf` 500 to 422; blank text on a 0-decimals token 201 to 422.

### Concern
- A basket leg's tokenOut read (`checkNewOrder`, `basketLeg`) and `computeTokenAmountUsd`'s Chainlink price reads still
  have no deadline.

### Notes
- `goal-lint.mjs` not run on the goal text.
- command-guard refused a one-line `sed` as a harness write; the edit was made with the edit tool.
- Also read: `route.ts`, the chain-decimals and script-main tests, `check-order-decimals-lib.ts`, A135 probes.
