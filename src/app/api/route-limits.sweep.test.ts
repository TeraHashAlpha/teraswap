/**
 * [goal 144 §1 / A85 SEC-6, A110 P-12] Every handler of every route file under src/app/api is limited per CLIENT, read as
 * TypeScript source (no route is imported).
 *
 * A handler is limited when its body, or a function of the same file it calls (followed transitively), calls:
 *  - a helper that keys by client: limitClient / limitAdminClient / refuseFailedSecret / verifyApiKeyLimited
 *    (src/lib/route-limits.ts) or cowRateLimitGate (src/lib/cow-proxy.ts); or
 *  - checkRateLimitWithin / checkRateLimit with a key built from clientIpKey(req) or clientIp(req), directly or through a
 *    variable of the file initialised from one of them.
 * A key built from anything else the caller writes (the wallet in the query: SEC-6) does not count.
 *
 * Exempt, each with the property that makes it safe checked here: an OPTIONS preflight (static, no await), the closed
 * /api/monitor/validate-execution (goal 139: a static 404 taking no argument), and /api/admin/kill-switch (its own per-client
 * limit, isRateLimited, before the secret; pre-existing).
 *
 * The sweep first proves it can see what it looks for, on planted sources, so an empty result is not a blind one.
 * ROUTE_LIMITS_TABLE=1 prints the route table (route, method, limiter call) for the branch's FEEDBACK.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const API_DIR = path.join(process.cwd(), 'src/app/api')
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const CLIENT_LIMIT_HELPERS = new Set(['limitClient', 'limitAdminClient', 'refuseFailedSecret', 'verifyApiKeyLimited', 'cowRateLimitGate'])
const RAW_LIMITERS = new Set(['checkRateLimitWithin', 'checkRateLimit'])
const CLIENT_KEY_CALL = /\bclientIp(Key)?\(/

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

function calleeName(call: ts.CallExpression): string {
  const e = call.expression
  if (ts.isIdentifier(e)) return e.text
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  return ''
}

const isExported = (st: ts.Statement) => (ts.canHaveModifiers(st) ? ts.getModifiers(st) ?? [] : []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

export interface Handler {
  file: string
  method: string
  /** Every limiter call reached, as written (`limitClient(req, 'stats')`, `checkRateLimit(\`history:${wallet}\`, …)`). */
  limiters: string[]
  /** At least one of them keys by client. */
  clientLimited: boolean
  /** Names of every function called in the reached code. */
  calls: Set<string>
  awaits: boolean
  params: number
}

export function sweepSource(file: string, src: string): Handler[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const localFns = new Map<string, ts.Node>()
  const clientVars = new Set<string>()
  visit(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && CLIENT_KEY_CALL.test(n.initializer.getText(sf))) clientVars.add(n.name.text)
  })
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) localFns.set(st.name.text, st)
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) localFns.set(d.name.text, d.initializer)
      }
    }
  }
  const handlers: Array<[string, ts.Node]> = []
  for (const st of sf.statements) {
    if (!isExported(st)) continue
    if (ts.isFunctionDeclaration(st) && st.name && METHODS.has(st.name.text)) handlers.push([st.name.text, st])
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !METHODS.has(d.name.text) || !d.initializer) continue
        const target = ts.isIdentifier(d.initializer) ? localFns.get(d.initializer.text) : d.initializer
        if (target) handlers.push([d.name.text, target])
      }
    }
  }
  const perClient = (key: string) => CLIENT_KEY_CALL.test(key) || [...key.matchAll(/[A-Za-z_$][\w$]*/g)].some((m) => clientVars.has(m[0]))
  return handlers.map(([method, node]) => {
    const seen = new Set<ts.Node>()
    const calls: ts.CallExpression[] = []
    let awaits = false
    const walk = (fn: ts.Node) => {
      if (seen.has(fn)) return
      seen.add(fn)
      visit(fn, (n) => {
        if (ts.isAwaitExpression(n)) awaits = true
        if (!ts.isCallExpression(n)) return
        calls.push(n)
        const local = localFns.get(calleeName(n))
        if (local) walk(local)
      })
    }
    walk(node)
    const limiters: string[] = []
    let clientLimited = false
    for (const c of calls) {
      const name = calleeName(c)
      if (CLIENT_LIMIT_HELPERS.has(name)) {
        limiters.push(`${name}(${c.arguments.map((a) => a.getText(sf)).join(', ')})`)
        clientLimited = true
      } else if (RAW_LIMITERS.has(name)) {
        const key = c.arguments[0]?.getText(sf) ?? ''
        limiters.push(`${name}(${key}, …)`)
        if (perClient(key)) clientLimited = true
      }
    }
    const params = ts.isFunctionLike(node) ? node.parameters.length : -1
    return { file, method, limiters, clientLimited, calls: new Set(calls.map(calleeName)), awaits, params }
  })
}

/** Why a handler may have no per-client limit, and the property that must hold for it. */
const EXEMPT: Array<{ match: (h: Handler) => boolean; reason: string; holds: (h: Handler) => boolean }> = [
  { match: (h) => h.method === 'OPTIONS', reason: 'CORS preflight: static headers, no I/O', holds: (h) => !h.awaits },
  {
    match: (h) => h.file === 'monitor/validate-execution/route.ts',
    reason: 'closed (goal 139): every method a static 404 that takes no argument',
    holds: (h) => h.params === 0 && !h.awaits,
  },
  {
    match: (h) => h.file === 'admin/kill-switch/route.ts' && h.method === 'POST',
    reason: 'own per-client limit (isRateLimited, 10 a minute per instance) before the secret, pre-existing',
    holds: (h) => h.calls.has('isRateLimited'),
  },
]

/**
 * Fixed by a later commit of this branch (goal 144 §2: wallet-keyed limits; §3: admin and monitor routes, A110 P-12). Each
 * entry must still be unlimited: one whose handler is now limited per client fails below, so this list only shrinks. It is
 * empty at the end of the branch.
 */
const PENDING = new Set<string>([
  'GET analytics/export/route.ts',
  'GET analytics/personal/route.ts',
  'GET history/route.ts',
  'POST admin/api-keys/route.ts',
  'GET admin/api-keys/route.ts',
  'DELETE admin/api-keys/route.ts',
  'POST admin/dca-freeze/route.ts',
  'GET admin/dca-freeze/route.ts',
  'POST admin/ui-version/route.ts',
  'GET monitor/alerts/route.ts',
  'POST monitor/alerts/route.ts',
  'GET monitor/heartbeat/admin/route.ts',
  'GET monitor/route.ts',
  'POST monitor/tick/route.ts',
  'POST telegram/webhook/route.ts',
])
const pending = (h: Handler) => PENDING.has(`${h.method} ${h.file}`)

function sweepRepo(): Handler[] {
  return routeFiles().flatMap((full) => sweepSource(path.relative(API_DIR, full), readFileSync(full, 'utf8')))
}

describe('the limiter sweep sees what it looks for (planted sources)', () => {
  const planted = (body: string) => sweepSource('planted/route.ts', body)

  it('flags a handler with no limiter, and one keyed by the wallet in the query', () => {
    const [bare] = planted(`export async function GET(req: Request) { return Response.json(await read(req)) }`)
    expect(bare.clientLimited).toBe(false)
    const [wallet] = planted(
      'export async function GET(req: NextRequest) { const wallet = req.nextUrl.searchParams.get("wallet")\n' +
        '  const rate = await checkRateLimit(`history:${wallet}`, 30, 60_000); return Response.json({}) }',
    )
    expect(wallet.limiters).toEqual(['checkRateLimit(`history:${wallet}`, …)'])
    expect(wallet.clientLimited).toBe(false)
  })

  it('finds a client limit through a helper, a variable, and a function of the same file', () => {
    expect(planted(`export async function GET(req: Request) { const l = await limitClient(req, 'stats'); return l ?? new Response() }`)[0].clientLimited).toBe(true)
    expect(planted('export async function POST(req: Request) { const ip = clientIpKey(req); await checkRateLimitWithin(`swap:${ip}`, 1, 1) }')[0].clientLimited).toBe(true)
    const viaLocal = planted(
      'async function gate(req: Request) { return checkRateLimitWithin(`x:${clientIp(req)}`, 1, 1) }\n' +
        'async function inner(req: Request) { return gate(req) }\n' +
        'export async function GET(req: Request) { return inner(req) }\nexport const POST = inner',
    )
    expect(viaLocal.map((h) => [h.method, h.clientLimited])).toEqual([['GET', true], ['POST', true]])
  })
})

describe('every API route handler is limited per client (A85 SEC-6, A110 P-12)', () => {
  const handlers = sweepRepo()

  it('reads every route file (the sweep is not empty)', () => {
    expect(routeFiles().length).toBeGreaterThanOrEqual(45)
    expect(handlers.length).toBeGreaterThanOrEqual(60)
  })

  it('no handler is without a per-client limit, unless exempt', () => {
    const offenders = handlers
      .filter((h) => !h.clientLimited && !EXEMPT.some((e) => e.match(h)) && !pending(h))
      .map((h) => `${h.method} /api/${path.dirname(h.file)}  ${h.limiters.join(' ') || '(no limiter)'}`)
    expect(offenders).toEqual([])
  })

  it('the pending list only names handlers that are still unlimited (it only shrinks)', () => {
    const named = handlers.filter(pending)
    expect(named.length, 'every pending entry names a real handler').toBe(PENDING.size)
    expect(named.filter((h) => h.clientLimited).map((h) => `${h.method} ${h.file}`)).toEqual([])
  })

  it('every exemption still holds', () => {
    const broken = handlers.flatMap((h) => EXEMPT.filter((e) => e.match(h) && !h.clientLimited && !e.holds(h)).map((e) => `${h.method} ${h.file}: ${e.reason}`))
    expect(broken).toEqual([])
  })

  it.runIf(process.env.ROUTE_LIMITS_TABLE === '1')('prints the route table', () => {
    for (const h of handlers) {
      const exempt = EXEMPT.find((e) => e.match(h) && !h.clientLimited)
      console.log(`| /api/${path.dirname(h.file)} | ${h.method} | ${exempt ? `exempt: ${exempt.reason}` : h.limiters.join('; ')} |`)
    }
  })
})
