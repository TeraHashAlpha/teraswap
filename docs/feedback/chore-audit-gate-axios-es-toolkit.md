# chore/audit-gate-axios-es-toolkit — axios GHSA-6746-99mh-37fc, es-toolkit GHSA-mc5p-3gj7-h877 (HIGH)

## Checklist

- [x] 1. `npm ci`, gate on origin/main (`4ab2dd3c`), advisory ranges and publish dates
- [x] 2. Both pinned (rule 1), one dated `$comment` line each
- [x] 3. `npm ls`, exposure (source, installed code, `next build` output)
- [x] 4. Wallet tests, build, chunk sizes
- [x] 5. Verify (FAIL, one timeout) and push (owner approved on 2026-12-22)

## Versions (no allowlist entry; only these two lockfile entries changed, compared by script)

| package | from -> to | published | advisory range | path |
|---|---|---|---|---|
| axios | 1.20.0 -> 1.21.1 | 2026-11-09 (1.21.0: 2026-10-27) | `>= 1.7.6, < 1.21.0` | production: wagmi > @wagmi/connectors > @base-org/account > @coinbase/cdp-sdk (and axios-retry) |
| es-toolkit | 1.33.0 -> 1.53.1 | 2026-10-30 | `>= 1.26.0, < 1.53.1` | production: wagmi > @wagmi/connectors > @walletconnect/ethereum-provider > sign-client > core, and > universal-provider |

`npm ls --all`: no dev path for either. Lockfile written with npm 11.20.0 (`install --package-lock-only`), installed with `npm ci` on npm 10.9.9.

## Gate

Before (exit 1): root 3 high, zod allowlisted, 2 blocking; keeper 0. After (exit 0): root 1 high, zod allowlisted, 0 blocking; keeper 0.

## Exposure

- **Proved:** nothing in `src`, keeper, `scripts`, `workers` names either package (`git grep`). No file in `node_modules` imports or
  requires `es-toolkit` (the same search finds axios's importers). WalletConnect's `dist` has `new Function` 0 times.
- **Proved:** WalletConnect core and universal-provider compile parts of es-toolkit 1.33.0 into their own `dist` (source maps: isEqual,
  merge, cloneDeep, helpers; no `template`). The pin does not change that copy.
- **Proved:** cdp-sdk's `Axios.create` sets no adapter and passes no signal; axios's default order is `xhr`, `http`, `fetch`.
- **Proved:** only `@base-org/account`'s Node entry imports cdp-sdk (`charge.js`, `getOrCreateSubscriptionOwnerWallet.js`); the browser
  entry's 83 files never do. `next build`: axios and CDP markers 0 in browser output, axios 0 in server output (the marker is 93 times
  in axios's own file). Browser JS before and after: 266 files, 9280578 bytes, **identical by sha256**; the WalletConnect chunk is 383570.
- **Inferred:** no visitor or third party can reach either function. es-toolkit `template` is in no shipped code; axios is in no bundle
  (markers, not a runtime trace; a caller's own signal through other cdp-sdk calls was found by grep only).

## Verify

- `CI=true npx vitest run` on connect-modal-qr, lazy-walletconnect, wagmiConfig (3 files), WalletSessionGuard,
  portfolio-wallet-switch, audit-gate (2 files): 9 files, 131 passed.
- `npm run build` before and after: exit 0.
- `scripts/agent-verify.sh`, one run, on `4c75ed7c`, Node v22.23.5, start load 9.61 (5-minute 14.60): **FAIL**, suite 14129 passed,
  1 failed: `scripts/token-catalog/lib/growth-and-cap.test.ts`, chain 1, "WITH the breaker ...", seed `rng(1)`, timed out at 5000 ms
  (5195 ms). lint +0/+0, tsc, build, v1-css, parity 126, rpc-budget 36 PASS. Not rerun. The owner chose "push now" on 2026-12-22.
  The commit after `4c75ed7c` changes only this file.
- **NOT verified:** a real wallet, CI, CodeQL, `npm ci` on Linux.

## Notes

- A newer copy of the vulnerable code would be invisible to `npm audit` inside WalletConnect's `dist`: today only isEqual, merge and
  cloneDeep are there.
- axios 1.23.0 and es-toolkit 1.54.0 exist; the smaller move was taken.
