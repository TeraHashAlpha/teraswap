/**
 * [goal 143] Sweeps over EVERY route file under src/app/api, read as TypeScript source (no route is imported).
 *
 * §1 (A110 P-3): no route reads a request body itself. The one reader is readJsonBody / readJsonObject
 *    (src/lib/body-limit.ts): it never throws, answers 413 past the cap and lets the route answer 400 for a body that
 *    is not JSON or not an object. A `req.json()` in a route throws a SyntaxError on `{` and hands back `null` as a
 *    body, the two 500s the outside probes found.
 *
 * §2 (A85 SEC-7, A110 P-11): no response is built from an error's text. A response is `NextResponse.json`,
 *    `Response.json`, `new (Next)Response` and any function of the same file that builds one. Its arguments may not hold
 *    an error's `.message` / `.stack` / `.cause` / `.details` / `.hint`, a caught error or a destructured `error` itself,
 *    or a variable or object that one of those flowed into (followed through declarations and assignments). The detail
 *    goes to the server log (errorDetailForLog); the caller gets a fixed text per case.
 *
 * Each sweep first proves it can see what it looks for, on planted sources, so an empty result is not a blind one.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const API_DIR = path.join(process.cwd(), 'src/app/api')

function routeFiles(dir = API_DIR): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...routeFiles(full))
    else if (name === 'route.ts') out.push(full)
  }
  return out.sort()
}

function parse(name: string, src: string): ts.SourceFile {
  return ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node)
  node.forEachChild((child) => visit(child, fn))
}

const where = (sf: ts.SourceFile, node: ts.Node) => `${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`

// ── §1: request body reads ──────────────────────────────────────────────────────────────────────────────────────────

const BODY_METHODS = new Set(['json', 'text', 'formData', 'arrayBuffer', 'blob', 'bytes'])

/** Names of the parameters typed Request / NextRequest anywhere in the file: the request objects. */
function requestNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  visit(sf, (n) => {
    if (ts.isParameter(n) && n.type && ts.isIdentifier(n.name) && /^(Next)?Request$/.test(n.type.getText(sf))) names.add(n.name.text)
  })
  return names
}

/** The identifier a receiver chain starts from: `req`, `req.clone()`, `(await req)`, `req as X`. */
function rootIdentifier(expr: ts.Expression): ts.Identifier | null {
  let e: ts.Expression = expr
  for (;;) {
    if (ts.isIdentifier(e)) return e
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = e.expression
    else if (ts.isCallExpression(e)) e = e.expression
    else if (ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) e = e.expression
    else return null
  }
}

/** Every read of a request body in the source: `<request>.json()` and its kin, and `<request>.body`. */
function bodyReads(sf: ts.SourceFile): string[] {
  const reqs = requestNames(sf)
  const found: string[] = []
  visit(sf, (n) => {
    if (!ts.isPropertyAccessExpression(n)) return
    const member = n.name.text
    const isCall = ts.isCallExpression(n.parent) && n.parent.expression === n
    if (!(isCall && BODY_METHODS.has(member)) && member !== 'body') return
    const root = rootIdentifier(n.expression)
    if (root && reqs.has(root.text)) found.push(`${where(sf, n)} ${n.getText(sf)}${isCall ? '()' : ''}`)
  })
  return found
}

describe('goal 143 §1 sweep: no route reads a request body outside readJsonBody / readJsonObject', () => {
  it('the scan sees the reads it is looking for (planted sources)', () => {
    const planted = parse('planted.ts', [
      "import { NextRequest } from 'next/server'",
      'export async function POST(req: NextRequest) { const a = await req.json(); return a }',
      'export async function PUT(request: Request) { return (await request.clone()).text() }',
      'export async function PATCH(r: NextRequest) { return r.body }',
      'export async function DELETE(req: NextRequest) { const res = await fetch("x"); return res.json() }',
    ].join('\n'))
    expect(bodyReads(planted).map((s) => s.split(' ').slice(1).join(' '))).toEqual([
      'req.json()',
      '(await request.clone()).text()',
      'r.body',
    ])
    const guarded = parse('guarded.ts', [
      "import { readJsonObject } from '@/lib/body-limit'",
      'export async function POST(req: NextRequest) { const read = await readJsonObject(req); return read }',
    ].join('\n'))
    expect(bodyReads(guarded)).toEqual([])
  })

  it('every route file under src/app/api', () => {
    const files = routeFiles()
    expect(files.length).toBeGreaterThanOrEqual(46)
    const reads = files.flatMap((f) => bodyReads(parse(path.relative(process.cwd(), f), readFileSync(f, 'utf8'))))
    expect(reads).toEqual([])
  })

  it('the routes that take a JSON body read it through the guarded reader', () => {
    const readers = routeFiles()
      .filter((f) => /\bread(JsonBody|JsonObject)\(/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(API_DIR, f))
    expect(readers).toEqual([
      'admin/api-keys/route.ts',
      'admin/dca-freeze/route.ts',
      'admin/kill-switch/route.ts',
      'admin/ui-version/route.ts',
      // EXPECTATION CHANGED IN GOAL 193: THE NEW ROUTE POST /api/baskets/[id]/cancel READS ITS BODY THROUGH readJsonObject.
      'baskets/[id]/cancel/route.ts',
      // EXPECTATION CHANGED IN GOAL 188: THE NEW ROUTE POST /api/baskets READS ITS BODY THROUGH readJsonObject.
      'baskets/route.ts',
      'log-activity/route.ts',
      'log-quote/route.ts',
      'log-swap/route.ts',
      'orders/[id]/route.ts',
      'orders/route.ts',
      'quote/route.ts',
      'rpc/route.ts',
      'swap/route.ts',
      'telegram/webhook/route.ts',
      'v1/swap/route.ts',
    ])
  })
})

// ── §2: error text in a response ────────────────────────────────────────────────────────────────────────────────────

/** Members of an error (or of a Supabase / PostgREST error) that carry its internal text. */
const LEAKY_MEMBERS = new Set(['message', 'stack', 'cause', 'details', 'hint'])
/** Calls whose result is one of a fixed set of texts whatever their argument (their own tests prove it). */
const SANITIZERS = new Set(['publicQuoteError'])
/**
 * A `.message` that is not an error's, by file and exact expression: a reviewed list.
 * - rpc: `identity.message` is chainIdentityMismatchMessage(expected, reported), a sentence built from two chain ids.
 * - monitor: `e.message` is a column of a stored security_events row, behind MONITOR_SECRET; no exception reaches it.
 */
const NOT_AN_ERROR: Record<string, string[]> = {
  'rpc/route.ts': ['identity.message'],
  'monitor/route.ts': ['e.message'],
}
/** Owner answer, goal 143, 2026-12-08: /api/swap keeps its redacted adapter text (sanitizeUpstreamError) for now. */
const OWNER_EXCEPTIONS: Record<string, string> = {
  'swap/route.ts': 'owner 2026-12-08: /api/swap keeps sanitizeUpstreamError(adapter text); a follow-up may take it',
}

function isResponseConstruction(n: ts.Node): boolean {
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
    const target = n.expression.expression
    return n.expression.name.text === 'json' && ts.isIdentifier(target) && /^(Next)?Response$/.test(target.text)
  }
  return ts.isNewExpression(n) && ts.isIdentifier(n.expression) && /^(Next)?Response$/.test(n.expression.text)
}

function containsNode(root: ts.Node, pred: (n: ts.Node) => boolean): boolean {
  let hit = false
  visit(root, (n) => { if (!hit && pred(n)) hit = true })
  return hit
}

/** Functions of the file that build a response: a call to one is a response too. */
function localBuilders(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  visit(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body && containsNode(n.body, isResponseConstruction)) names.add(n.name.text)
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer
      && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
      && containsNode(n.initializer, isResponseConstruction)) names.add(n.name.text)
  })
  return names
}

function boundNames(name: ts.BindingName, out: string[] = []): string[] {
  if (ts.isIdentifier(name)) out.push(name.text)
  else for (const el of name.elements) if (!ts.isOmittedExpression(el)) boundNames(el.name, out)
  return out
}

/** Names bound to an error: a `catch (x)` variable, or a destructured `error` property (`{ error }`, `{ error: e }`). */
function errorNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  visit(sf, (n) => {
    if (ts.isCatchClause(n) && n.variableDeclaration) boundNames(n.variableDeclaration.name).forEach((x) => names.add(x))
    if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) {
      const prop = n.propertyName && ts.isIdentifier(n.propertyName) ? n.propertyName.text : n.name.text
      if (prop === 'error' && ts.isObjectBindingPattern(n.parent)) names.add(n.name.text)
    }
  })
  return names
}

function rootOf(e: ts.Expression): ts.Identifier | null {
  return rootIdentifier(e)
}

/** The expressions under `root` that carry an error's text, given the error-bound and the tainted names. */
function leaksIn(root: ts.Node, sf: ts.SourceFile, file: string, errs: Set<string>, tainted: Set<string>): ts.Node[] {
  const allowed = new Set(NOT_AN_ERROR[file] ?? [])
  const found: ts.Node[] = []
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && SANITIZERS.has(n.expression.text)) return
    if (ts.isPropertyAccessExpression(n) && LEAKY_MEMBERS.has(n.name.text) && !allowed.has(n.getText(sf))) {
      found.push(n)
      return
    }
    if (ts.isIdentifier(n) && (errs.has(n.text) || tainted.has(n.text))) {
      const p = n.parent
      const isDeclName = (ts.isPropertyAssignment(p) && p.name === n) || (ts.isPropertyAccessExpression(p) && p.name === n)
        || ts.isBindingElement(p) || ts.isVariableDeclaration(p) || ts.isParameter(p)
      const isObjectOfMember = ts.isPropertyAccessExpression(p) && p.expression === n
      // `!error` is a boolean (did the read fail?), not the error's text.
      const isNegated = ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken
      // A caught error's other members (`err.chainId`, `err.status`) are not its text; a tainted value's are.
      if (!isDeclName && !isNegated && !(isObjectOfMember && errs.has(n.text) && !tainted.has(n.text))) found.push(n)
    }
    n.forEachChild(walk)
  }
  walk(root)
  return found
}

/** Every response argument that carries an error's text, as `file:line expression`. */
function errorTextResponses(sf: ts.SourceFile, file: string): string[] {
  const errs = errorNames(sf)
  const builders = localBuilders(sf)
  // Taint: a variable whose value, or an object whose member, was given an error's text.
  const tainted = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    visit(sf, (n) => {
      const mark = (name: string) => { if (!tainted.has(name)) { tainted.add(name); grew = true } }
      // A function is not a value that holds text: its body is checked where it builds a response.
      const isFunction = (e: ts.Expression) => ts.isArrowFunction(e) || ts.isFunctionExpression(e)
      if (ts.isVariableDeclaration(n) && n.initializer && !isFunction(n.initializer)
        && leaksIn(n.initializer, sf, file, errs, tainted).length > 0) {
        boundNames(n.name).forEach(mark)
      }
      if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
        && leaksIn(n.right, sf, file, errs, tainted).length > 0) {
        const r = rootOf(n.left)
        if (r) mark(r.text)
      }
    })
  }
  const found: string[] = []
  visit(sf, (n) => {
    const isBuilderCall = ts.isCallExpression(n) && ts.isIdentifier(n.expression) && builders.has(n.expression.text)
    if (!isResponseConstruction(n) && !isBuilderCall) return
    const args = (n as ts.CallExpression | ts.NewExpression).arguments ?? []
    for (const arg of args) for (const leak of leaksIn(arg, sf, file, errs, tainted)) found.push(`${where(sf, leak)} ${leak.getText(sf)}`)
  })
  return [...new Set(found)]
}

describe('goal 143 §2 sweep: no response is built from an error\'s text', () => {
  const scan = (src: string, file = 'planted/route.ts') => errorTextResponses(parse(file, src), file).map((s) => s.split(' ').slice(1).join(' '))

  it('the scan sees the leaks it is looking for (planted sources)', () => {
    expect(scan([
      'export async function GET() {',
      '  const { data, error } = await db.from("t").select()',
      '  if (error) return NextResponse.json({ rows: [], error: error.message })',
      '  try { await work() } catch (err) {',
      '    const msg = err instanceof Error ? err.message : "x"',
      '    return NextResponse.json({ error: msg }, { status: 500 })',
      '  }',
      '}',
      'function fail(e: unknown) { return NextResponse.json({ error: String(e) }) }',
      'export async function POST() { try { await work() } catch (e) { return fail(e) } }',
      'export async function PUT() { const checks: Record<string, unknown> = {}; const { error: dbErr } = await q();',
      '  if (dbErr) checks.tableError = dbErr.message; return NextResponse.json(checks) }',
      'export async function DELETE() { const created = await insert(); return new Response(created.message) }',
    ].join('\n'))).toEqual([
      'error.message', // a destructured database error's text
      'msg', // a caught error's text, through a variable
      'e', // String(e) inside a builder of the file
      'e', // the caught error handed to that builder
      'checks', // an object a database error's text was assigned into
      'created.message', // any `.message`, whatever object holds it
    ])
  })

  it('what the scan lets through (planted sources)', () => {
    expect(scan([
      'export async function GET() {',
      '  try { await work() } catch (err) {',
      '    console.error("[x] failed:", errorDetailForLog(err))',
      '    if (err instanceof SequencerDownError) return NextResponse.json({ error: sequencerDownMessage(err.chainId) })',
      '    return NextResponse.json({ error: publicQuoteError(err) }, { status: 502 })',
      '  }',
      '  const { error } = await q(); if (error) return NextResponse.json({ error: "Could not read." })',
      '  const checks: Record<string, unknown> = {}; checks.tableExists = !error; return NextResponse.json(checks)',
      '}',
    ].join('\n'))).toEqual([])
  })

  it('every route file under src/app/api, but the owner\'s named exception', () => {
    const files = routeFiles()
    expect(files.length).toBeGreaterThanOrEqual(46)
    const leaks = files
      .map((f) => path.relative(API_DIR, f))
      .filter((rel) => !(rel in OWNER_EXCEPTIONS))
      .flatMap((rel) => errorTextResponses(parse(rel, readFileSync(path.join(API_DIR, rel), 'utf8')), rel))
    expect(leaks).toEqual([])
  })

  it('the named exception is real: the scan does see /api/swap\'s redacted adapter text', () => {
    for (const rel of Object.keys(OWNER_EXCEPTIONS)) {
      expect(errorTextResponses(parse(rel, readFileSync(path.join(API_DIR, rel), 'utf8')), rel)).not.toEqual([])
    }
  })

  it('each reviewed non-error `.message` is still in its file (a stale entry fails)', () => {
    for (const [rel, exprs] of Object.entries(NOT_AN_ERROR)) {
      const src = readFileSync(path.join(API_DIR, rel), 'utf8')
      for (const e of exprs) expect(src, `${rel}: ${e}`).toContain(e)
    }
  })
})
