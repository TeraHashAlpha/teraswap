/**
 * [goal 143] Sweeps over EVERY route file under src/app/api, read as TypeScript source (no route is imported).
 *
 * §1 (A110 P-3): no route reads a request body itself. The one reader is readJsonBody / readJsonObject
 *    (src/lib/body-limit.ts): it never throws, answers 413 past the cap and lets the route answer 400 for a body that
 *    is not JSON or not an object. A `req.json()` in a route throws a SyntaxError on `{` and hands back `null` as a
 *    body, the two 500s the outside probes found.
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
