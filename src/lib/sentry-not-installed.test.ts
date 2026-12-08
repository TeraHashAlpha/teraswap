// @vitest-environment node
/**
 * [chore/remove-sentry-package] Sentry is NOT installed. Before this branch it was a dependency that was
 * never initialised ([fix/user-ip-privacy], this file was `sentry-not-initialised.test.ts`); the owner
 * decided to remove it (docs/security/SENTRY-STATUS.md). This pins that it stays gone:
 *
 *  1. no `@sentry/*` package in package.json (any dependency field, or overrides);
 *  2. no `@sentry/*` package in the web app's lockfile (the root package-lock.json; the keeper's own
 *     lockfile under contracts/order-engine/ is a different app and is not read here);
 *  3. no import / require of `@sentry/` in any code file under src/ or at the repo root;
 *  4. no `instrumentation.*` / `instrumentation-client.*` file (the init hooks Next.js runs) at the root or in src/;
 *  5. no `sentry.*.config.*` file at the root or anywhere under src/;
 *  6. next.config.js sets no Sentry `tunnelRoute`.
 *
 * If Sentry is ever wanted, this test changes together with the Privacy Policy and the CSP (see the
 * "If Sentry is wanted later" section of SENTRY-STATUS.md). Unchanged on purpose: the CSP still refuses a
 * Sentry ingest host (src/lib/security-headers.test.ts) and the e2e capture still builds with a marker DSN
 * (.github/workflows/e2e.yml), so a re-added SDK would be caught there too.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const SRC = join(ROOT, 'src')
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return name === 'node_modules' ? [] : walk(p)
    return [p]
  })
}

/** Files directly in the repo root (not recursive). */
const rootFiles = (): string[] => readdirSync(ROOT).map((n) => join(ROOT, n)).filter((p) => statSync(p).isFile())

/** An import, re-export, require() or dynamic import() of a module whose specifier starts with `@sentry/`. */
const SENTRY_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"`]@sentry\//m

const isSentryPackage = (name: string): boolean => name.startsWith('@sentry/')

describe('Sentry is not installed', () => {
  it('package.json names no @sentry/* package in any dependency field or in overrides', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
    const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'overrides']
    const offenders = fields.flatMap((f) => {
      const v = pkg[f]
      const names = Array.isArray(v) ? (v as string[]) : v && typeof v === 'object' ? Object.keys(v) : []
      return names.filter(isSentryPackage).map((n) => `${f}: ${n}`)
    })
    expect(offenders).toEqual([])
    // the read is real: the fields this app does have were seen
    expect(Object.keys(pkg.dependencies as object)).toContain('next')
  })

  it("the web app's lockfile (root package-lock.json) holds no @sentry/* package", () => {
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>
    }
    const paths = Object.keys(lock.packages)
    expect(paths.length).toBeGreaterThan(500)
    expect(paths.filter((p) => /(^|\/)node_modules\/@sentry\//.test(p))).toEqual([])
    const root = lock.packages['']
    expect(Object.keys({ ...root.dependencies, ...root.devDependencies }).filter(isSentryPackage)).toEqual([])
  })

  it('no code file under src/ or at the repo root imports or requires @sentry/', () => {
    const files = [...walk(SRC), ...rootFiles()].filter((p) => CODE.test(p))
    expect(files.length).toBeGreaterThan(300)
    // the scan includes the root configs
    expect(files.map((p) => relative(ROOT, p))).toEqual(expect.arrayContaining(['next.config.js', 'csp-policy.js', 'vitest.config.ts']))
    const offenders = files.filter((p) => SENTRY_IMPORT.test(readFileSync(p, 'utf8')))
    expect(offenders.map((p) => relative(ROOT, p))).toEqual([])
  })

  // Built from a split prefix so this file's own source never holds a quoted `@sentry/` specifier
  // (the scan above reads this file too).
  const S = '@' + 'sentry/'
  it.each([
    [`import * as Sentry from '${S}nextjs'`, true],
    [`const { withSentryConfig } = require("${S}nextjs")`, true],
    [`export { captureException } from '${S}react'`, true],
    [`await import('${S}browser')`, true],
    [`import '${S}nextjs'`, true],
    [`// the old wrapper came from ${S}nextjs`, false],
  ])('the import pattern: %s → %s', (line, expected) => {
    expect(SENTRY_IMPORT.test(line)).toBe(expected)
  })

  it('no instrumentation.* or instrumentation-client.* file at the repo root or in src/', () => {
    const candidates = [...rootFiles(), ...readdirSync(SRC).map((n) => join(SRC, n))]
    const offenders = candidates.filter((p) => /^instrumentation(-client)?\.[a-z]+$/.test(p.split('/').pop()!))
    expect(offenders.map((p) => relative(ROOT, p))).toEqual([])
  })

  it('no sentry.*.config.* file at the repo root or anywhere under src/', () => {
    const offenders = [...rootFiles(), ...walk(SRC)].filter((p) => /^sentry\..*config\.[a-z]+$/i.test(p.split('/').pop()!))
    expect(offenders.map((p) => relative(ROOT, p))).toEqual([])
  })

  it('next.config.js configures no Sentry tunnel route', () => {
    expect(existsSync(join(ROOT, 'next.config.js'))).toBe(true)
    expect(readFileSync(join(ROOT, 'next.config.js'), 'utf8')).not.toMatch(/tunnelRoute/)
  })

  it('the status is written down where the next person will look', () => {
    const doc = readFileSync(join(ROOT, 'docs/security/SENTRY-STATUS.md'), 'utf8')
    expect(doc).toMatch(/Sentry sends nothing from production today/)
  })
})
