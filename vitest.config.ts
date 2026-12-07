import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    globals: true,
    // [P115/M-01] Default environment is node — fast, no DOM overhead.
    // React hook + component tests that need a DOM declare
    // `// @vitest-environment jsdom` at the top of their file so we
    // don't penalise the pure-logic suite with a JSDOM bootstrap.
    environment: 'node',
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      '__tests__/**/*.test.ts',
      '__tests__/**/*.test.tsx',
      // [CHORE-TOKEN-CATALOG-PIPELINE] build-time catalog pipeline logic is pure + unit-tested.
      'scripts/token-catalog/**/*.test.ts',
      // [feat/dependabot-auto-merge] Dependabot auto-merge eligibility rules + workflow safety assertions.
      'scripts/dependabot/**/*.test.ts',
      // [feat/dca-feed-batch] the monthly feed-batch rules, on recorded fixtures (no network).
      'scripts/dca-feeds/**/*.test.ts',
      // [goal 145] recorded Chainlink heartbeats vs the published directory, on fixtures (no network).
      'scripts/chainlink-heartbeats/**/*.test.ts',
      // [fix/orders-server-side-order-hash] order-hash vectors drift guard + check-order-hashes on fixtures.
      'scripts/orders/**/*.test.ts',
      // [ADR-029 / fix/swap-log-verified-on-chain] verify-stored-swaps on recorded real receipts (no network).
      'scripts/swaps/**/*.test.ts',
      // [CHORE-GROK-DISPATCH] repo-hygiene scripts get the same coverage as source.
      // [CHORE-COLOR-CONTRAST-CHECK] CIEDE2000 + CVD tests live next to the checker.
      // [CHORE-PRODUCT-CLAIMS-TRUTH] hard-coded source-count / live-chain claims.
      'scripts/*.test.mjs',
    ],
    // jsdom shim for tests that touch `localStorage`/`window` via the
    // jsdom env. happy-dom would be faster but jsdom has wider parity
    // with libraries like @testing-library/react.
    setupFiles: ['./src/test-utils/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/lib/alert-wrapper.ts', 'src/lib/alert-channels/**'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
