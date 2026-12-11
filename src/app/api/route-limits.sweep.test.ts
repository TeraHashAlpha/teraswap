/**
 * [goal 144 §1 / A85 SEC-6, A110 P-12] Every handler of every route file under src/app/api is limited per CLIENT, read as
 * TypeScript source (no route is imported).
 *
 * A handler is limited when its body, or a function of the same file it calls (followed transitively), calls:
 *  - a helper that keys by client: limitClient / limitClientAndWallet / limitAdminClient / refuseFailedSecret /
 *    verifyApiKeyLimited (src/lib/route-limits.ts) or cowRateLimitGate (src/lib/cow-proxy.ts); or
 *  - checkRateLimitWithin / checkRateLimit with a key built from clientIpKey(req) or clientIp(req), directly or through a
 *    variable of the file initialised from one of them.
 * A key built from anything else the caller writes (the wallet in the query: SEC-6) does not count.
 *
 * Exempt, each with the property that makes it safe checked here: an OPTIONS preflight (static, no await), the closed
 * /api/monitor/validate-execution (goal 139: a static 404 taking no argument), and /api/admin/kill-switch (its own per-client
 * limit, isRateLimited, before the secret; pre-existing).
 *
 * The sweep first proves it can see what it looks for, on planted sources, so an empty result is not a blind one.
 * ROUTE_LIMITS_TABLE=<file> writes the route table (route, method, limiter call) there, for the branch's FEEDBACK.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const API_DIR = path.join(process.cwd(), 'src/app/api')
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const CLIENT_LIMIT_HELPERS = new Set(['limitClient', 'limitClientAndWallet', 'limitAdminClient', 'refuseFailedSecret', 'verifyApiKeyLimited', 'cowRateLimitGate'])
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
  /** A raw limiter's limit and window arguments, as written (`HISTORY_RATE_LIMIT.limit, HISTORY_RATE_LIMIT.windowMs`), for the table. */
  rawLimits: string[]
  /** The source file's text (the table resolves a constant named in `rawLimits` there). */
  source: ts.SourceFile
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
    const rawLimits: string[] = []
    let clientLimited = false
    for (const c of calls) {
      const name = calleeName(c)
      if (CLIENT_LIMIT_HELPERS.has(name)) {
        limiters.push(`${name}(${c.arguments.map((a) => a.getText(sf)).join(', ')})`)
        clientLimited = true
      } else if (RAW_LIMITERS.has(name)) {
        const key = c.arguments[0]?.getText(sf) ?? ''
        limiters.push(`${name}(${key}, …)`)
        rawLimits.push(c.arguments.slice(1, 3).map((a) => a.getText(sf)).join(', '))
        if (perClient(key)) clientLimited = true
      }
    }
    const params = ts.isFunctionLike(node) ? node.parameters.length : -1
    return { file, method, limiters, rawLimits, source: sf, clientLimited, calls: new Set(calls.map(calleeName)), awaits, params }
  })
}

/** Why a handler may have no per-client limit, and the property that must hold for it. */
interface Exemption {
  match: (h: Handler) => boolean
  reason: string
  holds: (h: Handler) => boolean
}

/**
 * [goal 144b §4 / A120 S-4] What is wrong with an exemption list itself: a reason that says nothing (fewer than three words),
 * and a stale entry, one that no handler without a limit needs any more.
 */
function exemptionProblems(exemptions: Exemption[], handlers: Handler[]): string[] {
  return exemptions.flatMap((e, i) => {
    const problems: string[] = []
    if ((e.reason.match(/[A-Za-z]{2,}/g) ?? []).length < 3) problems.push('its reason is not a sentence')
    if (!handlers.some((h) => e.match(h) && !h.clientLimited)) problems.push('it matches no handler that lacks a limit')
    return problems.map((p) => `exemption ${i + 1} "${e.reason}": ${p}`)
  })
}

const EXEMPT: Exemption[] = [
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

  it('an exemption with no real reason, or that no handler needs, is a problem (A120 S-4)', () => {
    const handlers = [
      ...planted(`export async function GET() { return new Response(null, { status: 404 }) }`),
      ...sweepSource('limited/route.ts', `export async function GET(req: Request) { return await limitClient(req, 'stats') }`),
    ]
    const entry = (over: Partial<Exemption>): Exemption => ({ match: (h) => h.file === 'planted/route.ts', reason: 'a static 404 that reads nothing', holds: () => true, ...over })
    expect(exemptionProblems([entry({})], handlers)).toEqual([])
    for (const reason of ['', '   ', 'legacy', 'TODO: later', '- - - -']) {
      expect(exemptionProblems([entry({ reason })], handlers), JSON.stringify(reason)).toEqual([`exemption 1 "${reason}": its reason is not a sentence`])
    }
    for (const file of ['gone/route.ts', 'limited/route.ts']) {
      expect(exemptionProblems([entry({ match: (h) => h.file === file })], handlers), file).toEqual(['exemption 1 "a static 404 that reads nothing": it matches no handler that lacks a limit'])
    }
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
      .filter((h) => !h.clientLimited && !EXEMPT.some((e) => e.match(h)))
      .map((h) => `${h.method} /api/${path.dirname(h.file)}  ${h.limiters.join(' ') || '(no limiter)'}`)
    expect(offenders).toEqual([])
  })

  it('every exemption still holds', () => {
    const broken = handlers.flatMap((h) => EXEMPT.filter((e) => e.match(h) && !h.clientLimited && !e.holds(h)).map((e) => `${h.method} ${h.file}: ${e.reason}`))
    expect(broken).toEqual([])
  })

  it('every exemption says why, and a handler still needs it (A120 S-4)', () => {
    expect(exemptionProblems(EXEMPT, handlers)).toEqual([])
  })

  it('the routes that check the secret first are the owner\'s two, and src/app/api/CLAUDE.md names them (A120 S-5)', () => {
    const secretFirst = handlers.filter((h) => h.calls.has('refuseFailedSecret')).map((h) => path.dirname(h.file))
    expect(secretFirst).toEqual(['monitor/tick', 'telegram/webhook'])
    const doc = readFileSync(path.join(API_DIR, 'CLAUDE.md'), 'utf8')
    const rule = doc.split(/\n(?=- |## )/).find((item) => item.includes('refuseFailedSecret')) ?? ''
    for (const said of [...secretFirst, 'FIRST', 'owner decision 2026-12-09', 'regression']) expect(rule, said).toContain(said)
  })

  it('src/app/api/CLAUDE.md states the owner\'s rule for /api/v1 (A120 S-1)', () => {
    const doc = readFileSync(path.join(API_DIR, 'CLAUDE.md'), 'utf8').replace(/\s+/g, ' ')
    expect(doc).toContain('a key that authenticated in the last 24 hours never sees a 429 from the failed-key gate')
  })

  it.runIf(!!process.env.ROUTE_LIMITS_TABLE)('writes the route table', async () => {
    const { ROUTE_LIMITS } = await import('@/lib/route-limits')
    const kvLimiter = ts.createSourceFile('kv-rate-limiter.ts', readFileSync(path.join(process.cwd(), 'src/lib/kv-rate-limiter.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
    /** `{ limit: 30, windowMs: 60_000 }` property `prop` of the constant `name` in `sf`, as written. */
    const constProp = (sf: ts.SourceFile, name: string, prop: string): string | undefined => {
      let found: string | undefined
      const visit = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && n.name.getText(sf) === name && n.initializer) {
          let init: ts.Expression = n.initializer
          while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression
          if (ts.isObjectLiteralExpression(init)) {
            for (const p of init.properties) if (ts.isPropertyAssignment(p) && p.name.getText(sf) === prop) found = p.initializer.getText(sf)
          }
        } else ts.forEachChild(n, visit)
      }
      visit(sf)
      return found
    }
    const resolve = (text: string, sf: ts.SourceFile) => {
      const m = /^([A-Za-z_$][\w$]*)\.(limit|windowMs)$/.exec(text.trim())
      return m ? constProp(sf, m[1], m[2]) ?? constProp(kvLimiter, m[1], m[2]) ?? text : text
    }
    const HELPER_BUCKET: Record<string, string> = { limitAdminClient: 'admin', refuseFailedSecret: 'admin', verifyApiKeyLimited: 'v1-failed-key' }
    const limitOf = (h: Handler): string => {
      const out = new Set<string>()
      for (const l of h.limiters) {
        const helper = /^(\w+)\(/.exec(l)?.[1] ?? ''
        const bucket = helper === 'limitClient' ? /'([\w-]+)'/.exec(l)?.[1] : HELPER_BUCKET[helper]
        if (bucket && bucket in ROUTE_LIMITS) {
          const cfg = ROUTE_LIMITS[bucket as keyof typeof ROUTE_LIMITS]
          out.add(`${cfg.limit} / ${cfg.windowMs} ms (${bucket})`)
        } else if (helper === 'cowRateLimitGate') out.add('cow-proxy.ts, per path')
        else if (helper === 'limitClientAndWallet') {
          const [, route, cfg] = /'([\w-]+)', \w+, (\w+)\)$/.exec(l)!
          const [limit, windowMs] = ['limit', 'windowMs'].map((prop) => constProp(h.source, cfg, prop))
          out.add(`5 x ${limit} / ${windowMs} ms (${route}:<client>)`)
          out.add(`${limit} / ${windowMs} ms (${route}:<client>:<wallet's hash>)`)
        }
      }
      for (const raw of h.rawLimits) {
        const [limit, windowMs] = raw.split(',').map((t) => resolve(t, h.source))
        out.add(`${limit} / ${windowMs} ms`)
      }
      return [...out].join('; ')
    }
    const rows = handlers.map((h) => {
      const exempt = EXEMPT.find((e) => e.match(h) && !h.clientLimited)
      return exempt
        ? `| /api/${path.dirname(h.file)} | ${h.method} | exempt: ${exempt.reason} | |`
        : `| /api/${path.dirname(h.file)} | ${h.method} | ${h.limiters.join('; ')} | ${limitOf(h)} |`
    })
    writeFileSync(process.env.ROUTE_LIMITS_TABLE!, `| route | method | limiter (key) | limit |\n|---|---|---|---|\n${rows.sort().join('\n')}\n`)
  })
})
