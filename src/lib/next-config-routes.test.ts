// @vitest-environment node
/**
 * [chore/remove-sentry-package] Removing `withSentryConfig` from next.config.js must not change what
 * the site serves: the security headers (CSP included), the apex → www redirect, and the (absent)
 * rewrites. The fixture was captured from origin/main BEFORE the removal, by calling the exported
 * config's headers(), redirects() and rewrites() (see its `$comment`). This test calls the same three
 * on the config next.config.js exports now and demands the same values, deep-equal.
 *
 * The CSP value depends on NODE_ENV ('unsafe-eval' only in development); the fixture was taken with
 * NODE_ENV=production and vitest runs with NODE_ENV=test, and both give isDev = false.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')

type Routes = { headers: unknown; redirects: unknown; rewrites: unknown }
const BEFORE = JSON.parse(
  readFileSync(join(__dirname, '__fixtures__', 'next-config', 'routes-before-sentry-removal.json'), 'utf8'),
) as Routes

type NextConfigLike = {
  headers?: () => Promise<unknown>
  redirects?: () => Promise<unknown>
  rewrites?: () => Promise<unknown>
}

async function served(): Promise<Routes> {
  // next.config.js is CommonJS
  const cfg = require(join(ROOT, 'next.config.js')) as NextConfigLike
  return {
    headers: cfg.headers ? await cfg.headers() : null,
    redirects: cfg.redirects ? await cfg.redirects() : null,
    rewrites: cfg.rewrites ? await cfg.rewrites() : null,
  }
}

describe('next.config.js serves the same headers, redirects and rewrites as before the Sentry removal', () => {
  it('the NODE_ENV this runs under is not development (the fixture has no unsafe-eval)', () => {
    expect(process.env.NODE_ENV).not.toBe('development')
  })

  it.each(['headers', 'redirects', 'rewrites'] as const)('%s() is deep-equal to the recorded value', async (key) => {
    expect((await served())[key]).toEqual(BEFORE[key])
  })

  it('a webpack() callback comes with a turbopack config, or a default (Turbopack) `next build` stops', () => {
    // Mirrors next/dist/lib/turbopack-warning.js: TURBOPACK === 'auto' && config.webpack && !config.turbopack → error.
    const cfg = require(join(ROOT, 'next.config.js')) as { webpack?: unknown; turbopack?: unknown }
    expect(typeof cfg.webpack).toBe('function')
    expect(cfg.turbopack).toEqual({})
  })

  it('the fixture is not empty: 9 headers on one rule, one redirect, no rewrites', () => {
    const rules = BEFORE.headers as Array<{ source: string; headers: Array<{ key: string }> }>
    expect(rules.map((r) => [r.source, r.headers.length])).toEqual([['/(.*)', 9]])
    expect((BEFORE.redirects as unknown[]).length).toBe(1)
    expect(BEFORE.rewrites).toBeNull()
  })
})
