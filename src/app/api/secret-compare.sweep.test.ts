/**
 * [goal 143 §5 / A85 SEC-16, A110 P-7] One constant-time comparison, header only: a sweep over every route file.
 *
 * In every src/app/api route.ts:
 *  1. no `safeCompare` (it short-circuited on a length mismatch; routes compare through verifyBearerToken);
 *  2. no `timingSafeEqual` of the route's own, except the Telegram webhook (its own SHA-256 constant-time compare of a
 *     secret outside this goal's list, owner answer 2 "Telegram left");
 *  3. none of the guarded secrets read as `process.env.NAME`: only through configuredSecret('NAME') (lib/auth.ts), which
 *     treats unset and weak alike (goal 143 §3/§4), and every configuredSecret(...) goes into verifyBearerToken;
 *  4. no credential taken from the query string (`searchParams.get('token' | 'key' | 'secret' | ...)`), except
 *     oracle-coverage, whose `token` is an ERC-20 address checked by isValidAddress, not a secret.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const API_DIR = path.join(process.cwd(), 'src/app/api')

/** The secrets lib/auth.ts and lib/validation.ts guard (goal 143 §4 list), by NAME. */
const GUARDED = new Set([
  'KILL_SWITCH_SECRET', 'DCA_FREEZE_SECRET', 'UI_V2_ADMIN_SECRET', 'ADMIN_API_KEYS_SECRET',
  'MONITOR_CRON_SECRET', 'MONITOR_SECRET', 'DEBUG_QUOTE_TOKEN', 'HEALTH_TOKEN',
])
const CREDENTIAL_PARAMS = new Set(['token', 'key', 'secret', 'apikey', 'api_key', 'password', 'auth', 'access_token'])
/** Route files (relative to src/app/api) with their own constant-time compare. */
const OWN_COMPARE = new Set(['telegram/webhook/route.ts'])
/** Query parameters that look like a credential and are not one. */
const QUERY_NOT_A_CREDENTIAL: Record<string, string[]> = { 'oracle-coverage/route.ts': ['token'] }

function routeFiles(dir = API_DIR): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...routeFiles(full))
    else if (name === 'route.ts') out.push(full)
  }
  return out.sort()
}

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node)
  node.forEachChild((child) => visit(child, fn))
}

const isProcessEnv = (n: ts.Expression): boolean =>
  ts.isPropertyAccessExpression(n) && n.name.text === 'env' && ts.isIdentifier(n.expression) && n.expression.text === 'process'
const calleeName = (n: ts.CallExpression): string | undefined =>
  ts.isIdentifier(n.expression) ? n.expression.text : undefined

/** Every rule this sweep holds a route to; one line per breach. `rel` is the path under src/app/api. */
function findings(rel: string, src: string): string[] {
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const out: string[] = []
  const at = (n: ts.Node) => `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`
  let configuredCalls = 0
  let verifyCalls = 0
  visit(sf, (n) => {
    if (ts.isIdentifier(n) && n.text === 'safeCompare') out.push(`${at(n)} safeCompare`)
    if (ts.isIdentifier(n) && n.text === 'timingSafeEqual' && !OWN_COMPARE.has(rel)) out.push(`${at(n)} timingSafeEqual`)
    if (ts.isPropertyAccessExpression(n) && isProcessEnv(n.expression) && GUARDED.has(n.name.text)) {
      out.push(`${at(n)} process.env.${n.name.text}`)
    }
    if (ts.isElementAccessExpression(n) && isProcessEnv(n.expression) && ts.isStringLiteralLike(n.argumentExpression)
      && GUARDED.has(n.argumentExpression.text)) {
      out.push(`${at(n)} process.env['${n.argumentExpression.text}']`)
    }
    if (ts.isCallExpression(n)) {
      const name = calleeName(n)
      if (name === 'configuredSecret') {
        configuredCalls++
        const arg = n.arguments[0]
        if (!arg || !ts.isStringLiteralLike(arg) || !GUARDED.has(arg.text)) out.push(`${at(n)} configuredSecret(not a guarded NAME)`)
      }
      if (name === 'verifyBearerToken') {
        verifyCalls++
        const secret = n.arguments[1]
        if (!secret || !ts.isCallExpression(secret) || calleeName(secret) !== 'configuredSecret') {
          out.push(`${at(n)} verifyBearerToken(…, not configuredSecret(NAME))`)
        }
      }
      if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'get'
        && n.expression.expression.getText(sf).endsWith('searchParams')) {
        const arg = n.arguments[0]
        if (arg && ts.isStringLiteralLike(arg) && CREDENTIAL_PARAMS.has(arg.text.toLowerCase())
          && !(QUERY_NOT_A_CREDENTIAL[rel] ?? []).includes(arg.text)) {
          out.push(`${at(n)} searchParams.get('${arg.text}')`)
        }
      }
    }
  })
  if (configuredCalls > verifyCalls) out.push(`${rel} configuredSecret read ${configuredCalls}× but verifyBearerToken called ${verifyCalls}×`)
  return out
}

const FILES = routeFiles().map((full) => ({ rel: path.relative(API_DIR, full).split(path.sep).join('/'), src: readFileSync(full, 'utf8') }))

describe('goal 143 §5: the sweep catches what it claims to (planted breaches)', () => {
  it('flags each breach', () => {
    const planted = [
      "import { safeCompare } from '@/lib/validation'",
      "import { timingSafeEqual } from 'node:crypto'",
      'export async function GET(req) {',
      '  const a = process.env.HEALTH_TOKEN',
      "  const b = process.env['MONITOR_SECRET']",
      "  const t = req.nextUrl.searchParams.get('token')",
      "  const { searchParams } = req.nextUrl; const k = searchParams.get('key')",
      '  if (!verifyBearerToken(req.headers.get("authorization"), a)) return null',
      "  configuredSecret('SOMETHING_ELSE')",
      '}',
    ].join('\n')
    const got = findings('planted/route.ts', planted).map((f) => f.replace(/^planted\/route\.ts:\d+ /, ''))
    expect(got).toEqual(expect.arrayContaining([
      'safeCompare', 'timingSafeEqual', 'process.env.HEALTH_TOKEN', "process.env['MONITOR_SECRET']",
      "searchParams.get('token')", "searchParams.get('key')", 'verifyBearerToken(…, not configuredSecret(NAME))',
      'configuredSecret(not a guarded NAME)',
    ]))
  })

  it('passes the shape every guarded route now has', () => {
    const clean = [
      "import { configuredSecret, verifyBearerToken } from '@/lib/auth'",
      'export async function GET(req) {',
      "  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('HEALTH_TOKEN'))) return null",
      "  const chainId = req.nextUrl.searchParams.get('chainId')",
      '  const other = process.env.SUPABASE_URL',
      '}',
    ].join('\n')
    expect(findings('clean/route.ts', clean)).toEqual([])
  })
})

describe('goal 143 §5: every route file', () => {
  it('reads every route file (46 or more)', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(46)
  })

  it('no route breaks the rules', () => {
    expect(FILES.flatMap(({ rel, src }) => findings(rel, src))).toEqual([])
  })

  it('every guarded NAME is read by at least one route, through configuredSecret', () => {
    const read = new Set<string>()
    for (const { src } of FILES) for (const m of src.matchAll(/configuredSecret\('([A-Z0-9_]+)'\)/g)) read.add(m[1])
    expect([...GUARDED].filter((name) => !read.has(name))).toEqual([])
  })

  it('each exception is still real (an exception for nothing hides nothing and goes)', () => {
    const byRel = new Map(FILES.map((f) => [f.rel, f.src]))
    for (const rel of OWN_COMPARE) expect(byRel.get(rel), rel).toMatch(/timingSafeEqual\(/)
    for (const [rel, params] of Object.entries(QUERY_NOT_A_CREDENTIAL)) {
      for (const p of params) expect(byRel.get(rel), `${rel} ${p}`).toContain(`searchParams.get('${p}')`)
    }
  })
})
