// @vitest-environment node
/**
 * [goal 144c §1 / A120b R2-1, R2-2] Guard: no limiter key is built from a wallet, an address, an API key or anything else that
 * names a person in clear. The privacy page, Docs and Help say "our rate limiter only ever sees a one-way hash"
 * (PRIVACY_IP_STORAGE_NOTE, src/config/product-claims.ts); this is what keeps the sentence true for every limiter, on every route.
 *
 * Read as TypeScript source: every call of checkRateLimit / checkRateLimitWithin / reserveRateLimitWithin under src, and what its
 * key is made of. A part of a key may be text written in the code, or the result of a one-way hash ({@link ONE_WAY}). A variable
 * is followed to its initialiser, and a parameter to the argument of every call of its function anywhere in src. Anything else
 * (a query parameter, a body field, a header, the result of any other call) is an offender.
 *
 * What the keys look like in Redis, through the routes: src/app/api/wallet-bucket.routes.test.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = join(__dirname, '..')
const LIMITERS = new Set(['checkRateLimit', 'checkRateLimitWithin', 'reserveRateLimitWithin'])
/** HMAC of the client's IP or of a wallet (client-ip-key.ts; body-limit.ts clientIp is the same), SHA-256 of an API key (api-auth.ts). */
const ONE_WAY = new Set(['clientIpKey', 'clientIp', 'hashClientIp', 'presentedKeyHash'])
/** Text of the code that is itself an address or an API key. */
const ADDRESS_OR_KEY = /[0-9a-f]{40}|tsk_/i
/** The limiter itself passes the caller's key on. */
const LIMITER_FILE = 'lib/kv-rate-limiter.ts'

type Source = { rel: string; sf: ts.SourceFile }
const parse = (rel: string, text: string): Source => ({ rel, sf: ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS) })

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return name === 'node_modules' || name === 'test-utils' ? [] : walk(p)
    return /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) ? [p] : []
  })
}

const calleeName = (call: ts.CallExpression) =>
  ts.isIdentifier(call.expression) ? call.expression.text : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ''

function callsIn(sources: Source[]): Array<{ source: Source; call: ts.CallExpression }> {
  const found: Array<{ source: Source; call: ts.CallExpression }> = []
  for (const source of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) found.push({ source, call: n })
      n.forEachChild(visit)
    }
    visit(source.sf)
  }
  return found
}

/** `file: key`, and the part of it that is neither text of the code nor a one-way hash, for every limiter call of `sources`. */
function offenders(sources: Source[]): { limiterCalls: number; offenders: string[] } {
  const calls = callsIn(sources)
  const out: string[] = []

  /** The part of `e`, a piece of a key, that is in clear: null when there is none. */
  const inClear = (e: ts.Expression | undefined, followed: ReadonlySet<ts.Node>): string | null => {
    if (!e) return null // an argument not given is no text at all
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return ADDRESS_OR_KEY.test(e.text) ? e.text : null
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return inClear(e.expression, followed)
    if (ts.isTemplateExpression(e)) {
      const written = [e.head, ...e.templateSpans.map((s) => s.literal)].map((part) => part.text).find((text) => ADDRESS_OR_KEY.test(text))
      return written ?? e.templateSpans.map((s) => inClear(s.expression, followed)).find((p) => p !== null) ?? null
    }
    if (ts.isCallExpression(e) && ONE_WAY.has(calleeName(e))) return null
    if (!ts.isIdentifier(e)) return e.getText()
    for (let scope: ts.Node | undefined = e.parent; scope; scope = scope.parent) {
      if (ts.isFunctionLike(scope)) {
        const index = scope.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === e.text)
        if (index >= 0) {
          const named = scope.name ?? (ts.isVariableDeclaration(scope.parent) ? scope.parent.name : undefined)
          if (!named || followed.has(scope)) return e.text
          const given = calls.filter(({ call }) => calleeName(call) === named.getText())
          if (given.length === 0) return `${e.text} (${named.getText()} is never called by name)`
          return given.map(({ call }) => inClear(call.arguments[index], new Set([...followed, scope]))).find((p) => p !== null) ?? null
        }
      }
      if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
        for (const st of scope.statements) {
          if (!ts.isVariableStatement(st)) continue
          for (const d of st.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || d.name.text !== e.text) continue
            return st.declarationList.flags & ts.NodeFlags.Const && d.initializer ? inClear(d.initializer, followed) : e.text
          }
        }
      }
    }
    return e.text
  }

  const limiterCalls = calls.filter(({ source, call }) => LIMITERS.has(calleeName(call)) && source.rel !== LIMITER_FILE)
  for (const { source, call } of limiterCalls) {
    const problem = inClear(call.arguments[0], new Set())
    if (problem !== null) out.push(`${source.rel}: ${call.arguments[0].getText()} holds ${problem}`)
  }
  return { limiterCalls: limiterCalls.length, offenders: out }
}

describe('the guard sees a key that names a person (planted sources)', () => {
  const planted = (body: string) => offenders([parse('planted.ts', body)]).offenders

  it.each([
    ['a wallet from the query', 'async function GET(req) { const wallet = req.nextUrl.searchParams.get("wallet"); await checkRateLimit(`history:${wallet}`, 1, 1) }'],
    ['a wallet beside the client', 'async function GET(req, wallet) { await checkRateLimitWithin(`x:${clientIpKey(req)}:${wallet.toLowerCase()}`, 1, 1) }'],
    ['a wallet through a helper', 'async function gate(who) { return reserveRateLimitWithin(`x:${who}`, 1, 1) }\nasync function GET(req) { await gate(req.headers.get("x-wallet")) }'],
    ['an API key', 'async function GET(req) { const raw = req.headers.get("x-api-key"); await checkRateLimit(`api:${raw}:min`, 1, 1) }'],
    ['a body field', 'async function POST(req) { const body = await req.json(); await checkRateLimitWithin(`orders:${body.wallet}`, 1, 1) }'],
    ['an address written in the code', `async function GET(req) { await checkRateLimit(\`x:0x${'ab'.repeat(20)}:\${clientIpKey(req)}\`, 1, 1) }`],
    ['a variable that can be reassigned', 'async function GET(req) { let id = clientIpKey(req); id = req.url; await checkRateLimit(`x:${id}`, 1, 1) }'],
  ])('%s', (_what, body) => {
    expect(planted(body)).toHaveLength(1)
  })

  it('and accepts the code\'s own text and one-way hashes, directly or through a variable or a helper', () => {
    expect(
      planted(
        'async function gate(name, req, who) { const client = `${name}:${clientIpKey(req)}`; await checkRateLimitWithin(`${client}:${who}`, 1, 1) }\n' +
          'async function GET(req) { const wallet = req.url; await gate("history", req, hashClientIp(wallet)); await gate("stats", req) }',
      ),
    ).toEqual([])
  })
})

describe('our rate limiter only ever sees a one-way hash', () => {
  const { limiterCalls, offenders: found } = offenders(walk(SRC).map((p) => parse(relative(SRC, p), readFileSync(p, 'utf8'))))

  it('reads every limiter call of the app (the sweep is not empty)', () => {
    expect(limiterCalls).toBeGreaterThanOrEqual(30)
  })

  it('no limiter key holds a wallet, an address, an API key or anything else a request says, in clear', () => {
    expect(found).toEqual([])
  })
})
