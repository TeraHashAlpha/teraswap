/**
 * [chore/production-schema-drift-guard] Every `orders` column the code names, read from the code with the TypeScript
 * parser. Used by production-columns.test.ts; nothing at runtime imports it.
 *
 * Two kinds of request are read:
 *   - supabase-js chains (`.from(<table>)`): select lists, `orders(...)` embeds, filters (also those added later to a
 *     query kept in a variable or returned by a local function), insert / update / upsert bodies, the row handed
 *     to createOrderWithinCeilings and [goal 188] the three leg rows handed to createBasketWithinCeilings;
 *   - the keeper's PostgREST paths (`supabaseFetch(path, options)`): every query-string column and every PATCH / POST
 *     body, followed through builder functions, parameters, spreads and later assignments.
 *
 * Fail closed: a request on `orders` (or one whose table cannot be told) that cannot be read is returned in
 * `unresolved`, which the test requires to be empty. Over-approximates on purpose: a body is the UNION of every value
 * it can take. Not read: row properties used after a `select=*`, and SQL function bodies other than the creation
 * function's INSERT.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { parseSelect } from '../../src/test-utils/fake-postgrest'

export interface SourceFile { file: string; text: string }
export type Op = 'select' | 'insert' | 'update' | 'delete'
export interface Site { file: string; line: number; op: Op; columns: string[] }

const KEEPER_DIR = 'contracts/order-engine/executor'
const TABLE = 'orders'
const CHILD_TABLE = 'order_executions'
const FILTERS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains', 'containedBy', 'overlaps', 'order', 'not', 'filter'])
const NO_COLUMNS = new Set(['limit', 'single', 'maybeSingle', 'range', 'abortSignal', 'then', 'catch', 'finally', 'returns', 'throwOnError', 'csv', 'overrideTypes'])
const OPS: Record<string, Op> = { select: 'select', insert: 'insert', upsert: 'insert', update: 'update', delete: 'delete' }
const PATH_OPERATOR = /(?:^|[(,])\s*([a-z_]+)\.(?:not\.)?(?:eq|neq|gt|gte|lt|lte|like|ilike|is|in|cs|cd)\./g
const HOLE = '\u0000'

class Unreadable extends Error {}

// ── Files ───────────────────────────────────────────────────────────────────────────────────────────────────────
export function repoSources(root: string): SourceFile[] {
  const read = (file: string): SourceFile => ({ file, text: fs.readFileSync(path.join(root, file), 'utf8') })
  const src: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const p = `${dir}/${e.name}`
      if (e.isDirectory()) {
        if (!['node_modules', '__tests__', 'test-utils'].includes(e.name)) walk(p)
      } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) src.push(p)
    }
  }
  walk('src')
  const keeper = fs.readdirSync(path.join(root, KEEPER_DIR))
    .filter((f) => /\.(js|mjs)$/.test(f) && !/\.(test|fixture|child)\.|-mutants\./.test(f))
    .map((f) => `${KEEPER_DIR}/${f}`)
  return [...src, ...keeper].sort().map(read)
}

/** The column list of the INSERT in the newest migration that defines create_order_within_ceilings. */
export function creationFunctionInsert(root: string): Site {
  const dir = 'supabase/migrations'
  const defining = fs.readdirSync(path.join(root, dir)).sort()
    .map((f) => ({ file: `${dir}/${f}`, sql: fs.readFileSync(path.join(root, dir, f), 'utf8').replace(/--[^\n]*/g, '') }))
    .filter((m) => /FUNCTION\s+public\.create_order_within_ceilings\s*\(/i.test(m.sql))
  const newest = defining[defining.length - 1]
  const insert = newest && /INSERT\s+INTO\s+orders\s*\(([^)]*)\)/i.exec(newest.sql)
  if (!insert) throw new Error('no INSERT INTO orders found in a migration defining create_order_within_ceilings')
  return {
    file: newest.file,
    line: newest.sql.slice(0, insert.index).split('\n').length,
    op: 'insert',
    columns: insert[1].split(',').map((c) => c.trim()).filter(Boolean),
  }
}

// ── The parsed program ──────────────────────────────────────────────────────────────────────────────────────────
interface Parsed { file: string; ast: ts.SourceFile }

function parse({ file, text }: SourceFile): Parsed {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  return { file, ast: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind) }
}

function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node)
  node.forEachChild((c) => each(c, visit))
}

const lineOf = (n: ts.Node) => n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1
const at = (n: ts.Node) => `${n.getSourceFile().fileName}:${lineOf(n)}`

function unwrap(n: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression
  return n
}

const isText = (n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)

function enclosingFunction(n: ts.Node): ts.Node {
  let p = n.parent
  while (p && !ts.isFunctionLike(p) && !ts.isSourceFile(p)) p = p.parent
  return p
}

type Declaration = ts.VariableDeclaration | ts.ParameterDeclaration | ts.FunctionDeclaration | ts.ImportSpecifier | ts.BindingElement

/** The declaration `id` refers to, by walking the lexical scopes outwards. */
function declarationOf(id: ts.Identifier): Declaration | null {
  const name = id.text
  const named = (n: { name?: ts.Node }) => !!n.name && ts.isIdentifier(n.name) && n.name.text === name
  const fromList = (list: ts.VariableDeclarationList) => list.declarations.find(named) ?? null
  for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope)) {
      for (const p of scope.parameters) {
        if (named(p)) return p
        if (ts.isObjectBindingPattern(p.name) || ts.isArrayBindingPattern(p.name)) {
          const el = p.name.elements.find((e) => ts.isBindingElement(e) && named(e))
          if (el) return el as ts.BindingElement
        }
      }
    }
    if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
      const d = fromList(scope.initializer)
      if (d) return d
    }
    if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
      for (const s of scope.statements) {
        if (ts.isVariableStatement(s)) {
          const d = fromList(s.declarationList)
          if (d) return d
        }
        if (ts.isFunctionDeclaration(s) && named(s)) return s
        if (ts.isImportDeclaration(s) && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)) {
          const spec = s.importClause.namedBindings.elements.find(named)
          if (spec) return spec
        }
      }
    }
  }
  return null
}

class Program {
  constructor(readonly files: Parsed[]) {}

  moduleFile(from: string, spec: string): Parsed | null {
    const base = spec.startsWith('@/') ? `src/${spec.slice(2)}` : spec.startsWith('.') ? path.posix.join(path.posix.dirname(from), spec) : null
    if (base === null) return null
    const tries = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`]
    return this.files.find((f) => tries.includes(f.file)) ?? null
  }

  /** The declaration behind `id`, following one named import into its module. */
  resolve(id: ts.Identifier): Declaration | null {
    const d = declarationOf(id)
    if (!d || !ts.isImportSpecifier(d)) return d
    const spec = d.parent.parent.parent.moduleSpecifier as ts.StringLiteral
    const target = this.moduleFile(d.getSourceFile().fileName, spec.text)
    const wanted = (d.propertyName ?? d.name).text
    for (const s of target?.ast.statements ?? []) {
      if (ts.isFunctionDeclaration(s) && s.name?.text === wanted) return s
      if (ts.isVariableStatement(s)) {
        const v = s.declarationList.declarations.find((x) => ts.isIdentifier(x.name) && x.name.text === wanted)
        if (v) return v
      }
    }
    return null
  }

  /** A string literal, or a `const` bound to one (local or imported); null when it cannot be told. */
  constantString(e: ts.Expression): string | null {
    const n = unwrap(e)
    if (isText(n)) return n.text
    if (!ts.isIdentifier(n)) return null
    const d = this.resolve(n)
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer || !(d.parent.flags & ts.NodeFlags.Const)) return null
    const init = unwrap(d.initializer)
    return isText(init) ? init.text : null
  }

  functionOf(callee: ts.Expression): ts.SignatureDeclaration | null {
    if (!ts.isIdentifier(callee)) return null
    const d = this.resolve(callee)
    if (d && ts.isFunctionDeclaration(d)) return d
    if (d && ts.isVariableDeclaration(d) && d.initializer) {
      const init = unwrap(d.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init
    }
    return null
  }

  returnsOf(fn: ts.SignatureDeclaration): ts.Expression[] {
    const body = (fn as ts.FunctionLikeDeclaration).body
    if (!body) return []
    if (!ts.isBlock(body)) return [body]
    const out: ts.Expression[] = []
    const visit = (n: ts.Node) => {
      if (ts.isFunctionLike(n)) return
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression)
      n.forEachChild(visit)
    }
    body.forEachChild(visit)
    return out
  }

  /** The argument expressions every call site passes for a parameter. */
  argumentsFor(param: ts.ParameterDeclaration): ts.Expression[] {
    const fn = param.parent
    const index = fn.parameters.indexOf(param)
    const owner = fn.parent
    const out: ts.Expression[] = []
    const calls = (scope: ts.Node, matches: (call: ts.CallExpression) => boolean) =>
      each(scope, (n) => {
        if (ts.isCallExpression(n) && matches(n) && n.arguments[index]) out.push(n.arguments[index])
      })
    const byName = (name: ts.Identifier | undefined, declaration: ts.Node) => {
      if (!name) throw new Unreadable(`parameter of an unnamed function at ${at(param)}`)
      const scope = enclosingFunction(declaration)
      const files = ts.isSourceFile(scope) ? this.files.map((f) => f.ast) : [scope]
      for (const s of files) calls(s, (c) => ts.isIdentifier(c.expression) && c.expression.text === name.text && this.resolve(c.expression) === declaration)
    }
    if (ts.isFunctionDeclaration(fn)) byName(fn.name, fn)
    else if (ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name)) byName(owner.name, owner)
    else if (ts.isPropertyAssignment(owner) && ts.isIdentifier(owner.name)) {
      // `{ patchOrder: (id, patch) => ... }` handed to another module: every `.patchOrder(` call of the same directory.
      const name = owner.name.text
      const dir = path.posix.dirname(fn.getSourceFile().fileName)
      for (const f of this.files) {
        if (path.posix.dirname(f.file) === dir) calls(f.ast, (c) => ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === name)
      }
    }
    if (out.length === 0) throw new Unreadable(`no call site found for parameter ${param.name.getText()} at ${at(param)}`)
    return out
  }

  /** The keys an expression's value can have: the union over every branch, assignment and call site. */
  keys(e: ts.Expression, seen: Set<ts.Node> = new Set()): Set<string> {
    const n = unwrap(e)
    const out = new Set<string>()
    const add = (more: Set<string>) => more.forEach((k) => out.add(k))
    if (n.kind === ts.SyntaxKind.NullKeyword || n.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(n) && n.text === 'undefined')) return out
    if (ts.isObjectLiteralExpression(n)) {
      for (const p of n.properties) {
        if (ts.isSpreadAssignment(p)) add(this.keys(p.expression, seen))
        else if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) out.add(p.name.text)
        else throw new Unreadable(`computed key at ${at(p)}`)
      }
      return out
    }
    if (ts.isArrayLiteralExpression(n)) {
      for (const el of n.elements) add(this.keys(el, seen))
      return out
    }
    if (ts.isConditionalExpression(n)) {
      add(this.keys(n.whenTrue, seen))
      add(this.keys(n.whenFalse, seen))
      return out
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return this.keys(n.right, seen)
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        add(this.keys(n.left, seen))
        add(this.keys(n.right, seen))
        return out
      }
    }
    if (ts.isCallExpression(n)) {
      // [goal 188] `rows.map((x) => row(x))`: an element's keys are those of what the callback returns.
      const mapped = ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'map' && n.arguments[0]
        ? unwrap(n.arguments[0])
        : null
      const fn = mapped && (ts.isArrowFunction(mapped) || ts.isFunctionExpression(mapped)) ? mapped : this.functionOf(n.expression)
      if (!fn) throw new Unreadable(`call ${n.expression.getText()} at ${at(n)}`)
      for (const r of this.returnsOf(fn)) add(this.keys(r, seen))
      return out
    }
    if (ts.isPropertyAccessExpression(n)) {
      for (const v of this.propertyValues(n.expression, n.name.text, new Set())) add(this.keys(v, seen))
      return out
    }
    if (ts.isIdentifier(n)) {
      const d = this.resolve(n)
      if (!d) throw new Unreadable(`${n.text} has no declaration at ${at(n)}`)
      if (seen.has(d)) return out // already being added up
      seen.add(d)
      if (ts.isParameter(d)) {
        for (const a of this.argumentsFor(d)) add(this.keys(a, seen))
      } else if (ts.isVariableDeclaration(d) && d.initializer) {
        add(this.keys(d.initializer, seen))
      } else throw new Unreadable(`${n.text} cannot be followed at ${at(n)}`)
      // Later `name = x`, `name.key = x` and `Object.assign(name, x)` in the declaring function.
      each(enclosingFunction(d), (m) => {
        const isIt = (x: ts.Expression) => ts.isIdentifier(x) && x.text === n.text && declarationOf(x) === d
        if (ts.isBinaryExpression(m) && m.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const left = m.left
          if (isIt(left)) add(this.keys(m.right, seen))
          else if (ts.isPropertyAccessExpression(left) && isIt(left.expression)) out.add(left.name.text)
          else if (ts.isElementAccessExpression(left) && isIt(left.expression)) {
            const key = this.constantString(left.argumentExpression)
            if (key === null) throw new Unreadable(`computed key at ${at(m)}`)
            out.add(key)
          }
        }
        if (ts.isCallExpression(m) && m.expression.getText() === 'Object.assign' && m.arguments[0] && isIt(m.arguments[0])) {
          for (const a of m.arguments.slice(1)) add(this.keys(a, seen))
        }
      })
      seen.delete(d)
      return out
    }
    throw new Unreadable(`${n.getText().slice(0, 60)} at ${at(n)}`)
  }

  /** The expressions property `name` of `e` can hold (`plan.patch`: every `patch:` the planner returns). */
  propertyValues(e: ts.Expression, name: string, seen: Set<ts.Node>): ts.Expression[] {
    const n = unwrap(e)
    let out: ts.Expression[] = []
    if (ts.isObjectLiteralExpression(n)) {
      for (const p of n.properties) {
        if (ts.isSpreadAssignment(p)) out.push(...this.propertyValues(p.expression, name, seen))
        else if (ts.isPropertyAssignment(p) && p.name.getText() === name) out.push(p.initializer)
        else if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) out.push(p.name)
      }
      return out
    }
    if (ts.isConditionalExpression(n)) out = [...this.propertyValues(n.whenTrue, name, seen), ...this.propertyValues(n.whenFalse, name, seen)]
    else if (ts.isCallExpression(n)) {
      const fn = this.functionOf(n.expression)
      if (fn) out = this.returnsOf(fn).flatMap((r) => this.propertyValues(r, name, seen))
    } else if (ts.isIdentifier(n)) {
      const d = this.resolve(n)
      if (d && ts.isVariableDeclaration(d) && d.initializer && !seen.has(d)) {
        seen.add(d)
        out = this.propertyValues(d.initializer, name, seen)
      }
    }
    if (out.length === 0) throw new Unreadable(`.${name} of ${n.getText().slice(0, 60)} at ${at(n)}`)
    return out
  }

  /** A PostgREST path with every unknown value as a hole; literal fragments of conditions and helpers included. */
  pathText(e: ts.Expression, used: Set<ts.Node>, seen: Set<ts.Node> = new Set()): string {
    const n = unwrap(e)
    used.add(n)
    if (isText(n)) return n.text
    if (ts.isTemplateExpression(n)) {
      return n.head.text + n.templateSpans.map((s) => this.pathText(s.expression, used, seen) + s.literal.text).join('')
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return this.pathText(n.left, used, seen) + this.pathText(n.right, used, seen)
    if (ts.isConditionalExpression(n)) return this.pathText(n.whenTrue, used, seen) + this.pathText(n.whenFalse, used, seen)
    if (ts.isCallExpression(n)) {
      const fn = this.functionOf(n.expression)
      return fn ? this.returnsOf(fn).map((r) => this.pathText(r, used, seen)).join('') : HOLE
    }
    if (ts.isIdentifier(n)) {
      const d = this.resolve(n)
      if (!d || !ts.isVariableDeclaration(d) || !d.initializer || seen.has(d)) return HOLE
      seen.add(d)
      let text = this.pathText(d.initializer, used, seen)
      each(enclosingFunction(d), (m) => {
        if (ts.isBinaryExpression(m) && m.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(m.left) && declarationOf(m.left) === d) {
          text += this.pathText(m.right, used, seen)
        }
      })
      seen.delete(d)
      return text
    }
    return HOLE
  }
}

// ── Select lists ────────────────────────────────────────────────────────────────────────────────────────────────
const plainColumn = (item: string) => item.replace(/::.*$/, '').replace(/^.*:/, '').replace(/->.*$/, '').trim()

/** The orders columns a select list names: its own columns when it selects from orders, and those of orders embeds. */
function selectColumns(list: string, ofOrders: boolean, target: string = TABLE): string[] {
  const out: string[] = []
  const walk = (items: ReturnType<typeof parseSelect>, own: boolean) => {
    for (const item of items) {
      if (item.kind === 'embed') walk(item.children ?? [], item.name === target)
      else if (item.kind === 'column' && own) out.push(plainColumn(item.name))
    }
  }
  walk(parseSelect(list), ofOrders)
  return out
}

// ── The keeper's PostgREST requests ─────────────────────────────────────────────────────────────────────────────
function queryColumns(query: string, table: string, where: ts.Node, target: string = TABLE): string[] {
  const out: string[] = []
  for (const segment of query.split('&')) {
    if (segment === '') continue
    const eq = segment.indexOf('=')
    const key = segment.slice(0, eq)
    const value = segment.slice(eq + 1)
    if (eq < 0 || key.includes(HOLE)) throw new Unreadable(`query part that is not written out at ${at(where)}`)
    if (key === 'limit' || key === 'offset') continue
    if (key === 'select') {
      if (value.includes(HOLE)) throw new Unreadable(`select list that is not written out at ${at(where)}`)
      out.push(...selectColumns(value, table === target, target))
    } else if (table !== target) {
      if (key.startsWith(`${target}.`)) out.push(key.slice(target.length + 1))
    } else if (key === 'order' || key === 'on_conflict') out.push(...value.split(',').map((v) => v.split('.')[0]))
    else if (key === 'or' || key === 'and') out.push(...[...value.matchAll(PATH_OPERATOR)].map((m) => m[1]))
    else out.push(key)
  }
  return out
}

/**
 * One keeper `supabaseFetch(path, options)`: the columns it names on `target` (default `orders`, whose child table
 * order_executions is read for `orders.` filters too). [goal 158 details C.4] `target` may be another table.
 */
function keeperRequest(program: Program, call: ts.CallExpression, used: Set<ts.Node>, target: string = TABLE): Site | null {
  const [pathArg, options] = call.arguments
  const text = program.pathText(pathArg, used)
  const match = /^([a-z_]+)(?:\?(.*))?$/s.exec(text)
  if (!match) throw new Unreadable(`supabaseFetch path whose table cannot be told at ${at(call)}`)
  const [, table, query = ''] = match
  if (target === TABLE ? table !== TABLE && table !== CHILD_TABLE : table !== target) return null

  const columns = queryColumns(query, table, call, target)
  let method = 'GET'
  let body: ts.Expression | undefined
  if (options) {
    if (!ts.isObjectLiteralExpression(options)) throw new Unreadable(`request options that are not written out at ${at(call)}`)
    for (const p of options.properties) {
      const name = p.name && ts.isIdentifier(p.name) ? p.name.text : null
      if (!name) throw new Unreadable(`request options that are not written out at ${at(call)}`)
      if (name === 'method') {
        const value = ts.isPropertyAssignment(p) ? program.constantString(p.initializer) : null
        if (value === null) throw new Unreadable(`request method that is not written out at ${at(call)}`)
        method = value
      }
      if (name === 'body') body = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined
    }
  }
  const op: Op = method === 'PATCH' ? 'update' : method === 'POST' || method === 'PUT' ? 'insert' : method === 'DELETE' ? 'delete' : 'select'
  if (table === target && (op === 'update' || op === 'insert')) {
    const json = body && ts.isCallExpression(body) && body.expression.getText() === 'JSON.stringify' ? body.arguments[0] : null
    if (!json) throw new Unreadable(`write whose body is not JSON.stringify(...) at ${at(call)}`)
    columns.push(...program.keys(json))
  }
  if (table !== target && columns.length === 0) return null
  return { file: call.getSourceFile().fileName, line: lineOf(call), op, columns: [...new Set(columns)] }
}

// ── supabase-js chains ──────────────────────────────────────────────────────────────────────────────────────────
/** The calls chained on `start`, and the outermost expression of the chain. */
function climb(start: ts.Expression): { calls: ts.CallExpression[]; top: ts.Expression } {
  const calls: ts.CallExpression[] = []
  let top = start
  for (;;) {
    let p: ts.Node = top.parent
    while (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p)) {
      top = p
      p = p.parent
    }
    if (ts.isPropertyAccessExpression(p) && p.expression === top && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      calls.push(p.parent)
      top = p.parent
    } else return { calls, top }
  }
}

/** Every call made on the builder `from` returns, also through a variable or a function that returns it. */
function chainCalls(from: ts.CallExpression): ts.CallExpression[] {
  const out: ts.CallExpression[] = []
  const seen = new Set<ts.Node>()
  const follow = (start: ts.Expression) => {
    if (seen.has(start)) return
    seen.add(start)
    const { calls, top } = climb(start)
    out.push(...calls)
    let value: ts.Node = top
    while (ts.isConditionalExpression(value.parent)) value = value.parent
    const p = value.parent
    const variable =
      ts.isVariableDeclaration(p) && p.initializer === value && ts.isIdentifier(p.name) ? p.name
        : ts.isBinaryExpression(p) && p.right === value && ts.isIdentifier(p.left) ? p.left
          : null
    if (variable) followName(variable)
    if (ts.isReturnStatement(p)) followReturn(enclosingFunction(p))
  }
  const followName = (name: ts.Identifier) => {
    const declaration = ts.isVariableDeclaration(name.parent) ? name.parent : declarationOf(name)
    if (!declaration || seen.has(declaration)) return
    seen.add(declaration)
    each(enclosingFunction(declaration), (n) => {
      if (!ts.isIdentifier(n) || n.text !== name.text || declarationOf(n) !== declaration) return
      follow(n)
      if (ts.isReturnStatement(n.parent)) followReturn(enclosingFunction(n))
    })
  }
  const followReturn = (fn: ts.Node) => {
    if (!ts.isFunctionDeclaration(fn) || !fn.name || seen.has(fn)) return
    seen.add(fn)
    const name = fn.name.text
    each(fn.getSourceFile(), (n) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) follow(n)
    })
  }
  follow(from)
  return [...new Set(out)]
}

/** True when `arg` is the columns parameter of the withOrderReadColumns callback around it (its list is the read list). */
function isReadListParameter(arg: ts.Expression): boolean {
  if (!ts.isIdentifier(arg)) return false
  const d = declarationOf(arg)
  if (!d || !ts.isParameter(d)) return false
  const call = d.parent.parent
  return ts.isCallExpression(call) && call.expression.getText() === 'withOrderReadColumns'
}

/** `col.op.` names of every literal a `.or(...)` argument is built from. */
function orColumns(program: Program, e: ts.Expression): string[] {
  const out: string[] = []
  const seen = new Set<ts.Node>()
  const visit = (node: ts.Node) => {
    each(node, (n) => {
      if (isText(n)) out.push(...[...n.text.matchAll(PATH_OPERATOR)].map((m) => m[1]))
      if (ts.isTemplateExpression(n)) {
        const text = n.head.text + n.templateSpans.map((s) => HOLE + s.literal.text).join('')
        out.push(...[...text.matchAll(PATH_OPERATOR)].map((m) => m[1]))
      }
      if (ts.isIdentifier(n)) {
        const d = program.resolve(n)
        if (d && ts.isVariableDeclaration(d) && d.initializer && !seen.has(d)) {
          seen.add(d)
          visit(d.initializer)
        }
      }
    })
  }
  visit(e)
  if (out.length === 0) throw new Unreadable(`.or() filter that is not written out at ${at(e)}`)
  return out
}

/**
 * One supabase-js chain, read for the columns it names on `target` (`orders` by default; [goal 188] also `baskets` and
 * `basket_ticks`). On another table it gives only what names `target` (an embed, a `target.column` filter).
 */
function chainSite(program: Program, from: ts.CallExpression, target: string = TABLE): Site[] {
  const table = program.constantString(from.arguments[0])
  const calls = chainCalls(from)
  const method = (c: ts.CallExpression) => (c.expression as ts.PropertyAccessExpression).name.text
  const writes = calls.find((c) => ['insert', 'upsert', 'update', 'delete'].includes(method(c)))
  const op = writes ? OPS[method(writes)] : 'select'
  if (table === null) {
    // `Array.from(x)` is not a database call: only a chain that reads or writes counts.
    if (calls.some((c) => Object.hasOwn(OPS, method(c)))) throw new Unreadable(`.from(${from.arguments[0].getText()}): the table cannot be told at ${at(from)}`)
    return []
  }
  const ofOrders = table === target
  const columns: string[] = []
  for (const call of calls) {
    const name = method(call)
    const first = call.arguments[0] as ts.Expression | undefined
    if (name === 'select') {
      if (!first || (target === TABLE && isReadListParameter(first))) continue
      const list = literalList(program, first)
      if (list !== null) columns.push(...selectColumns(list, ofOrders, target))
      else if (ofOrders || (target === TABLE && table === CHILD_TABLE)) throw new Unreadable(`select list that is not written out at ${at(call)}`)
    } else if (!ofOrders) {
      const column = first && FILTERS.has(name) ? program.constantString(first) : null
      if (column?.startsWith(`${target}.`)) columns.push(column.slice(target.length + 1))
    } else if (name === 'insert' || name === 'upsert' || name === 'update' || name === 'match') {
      columns.push(...program.keys(first as ts.Expression))
    } else if (name === 'or') {
      columns.push(...orColumns(program, first as ts.Expression))
    } else if (FILTERS.has(name)) {
      const column = first ? program.constantString(first) : null
      if (column === null) throw new Unreadable(`.${name}() column that is not written out at ${at(call)}`)
      if (!column.includes('.')) columns.push(column)
    } else if (name !== 'delete' && !NO_COLUMNS.has(name)) {
      throw new Unreadable(`.${name}() is not a method the collector knows at ${at(call)}`)
    }
  }
  if (!ofOrders && columns.length === 0) return []
  return [{ file: from.getSourceFile().fileName, line: lineOf(from), op, columns: [...new Set(columns)] }]
}

/** A string literal, or literals and constants joined by `+`; null otherwise. */
function literalList(program: Program, e: ts.Expression): string | null {
  const n = unwrap(e)
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literalList(program, n.left)
    const right = literalList(program, n.right)
    return left === null || right === null ? null : left + right
  }
  return program.constantString(n)
}

export function collectOrdersColumns(sources: SourceFile[]): { sites: Site[]; unresolved: string[] } {
  const program = new Program(sources.map(parse))
  const sites: Site[] = []
  const unresolved: string[] = []
  const guard = (read: () => void) => {
    try {
      read()
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err
      unresolved.push(err.message)
    }
  }
  const usedPaths = new Set<ts.Node>()
  for (const { ast } of program.files) {
    each(ast, (n) => {
      if (!ts.isCallExpression(n)) return
      const callee = n.expression
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'from' && n.arguments.length === 1) {
        guard(() => sites.push(...chainSite(program, n)))
      } else if (ts.isIdentifier(callee) && callee.text === 'supabaseFetch') {
        guard(() => {
          const site = keeperRequest(program, n, usedPaths)
          if (site) sites.push(site)
        })
      } else if (ts.isIdentifier(callee) && callee.text === 'createOrderWithinCeilings') {
        // The row the creation function inserts, as the route builds it.
        guard(() => sites.push(rowsHandedTo(program, n, 'row')))
      } else if (ts.isIdentifier(callee) && callee.text === CREATE_BASKET_CALL) {
        // [goal 188] The three leg rows the basket creation function inserts, as POST /api/baskets builds them.
        guard(() => sites.push(rowsHandedTo(program, n, 'orders')))
      }
    })
  }
  // A keeper path on orders that no supabaseFetch was seen to send (another wrapper, a direct fetch) is not skipped.
  for (const { file, ast } of program.files) {
    if (!file.startsWith(`${KEEPER_DIR}/`)) continue
    each(ast, (n) => {
      const text = isText(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text + HOLE : null
      if (text === null) return
      if (new RegExp(`^(${TABLE}|${CHILD_TABLE})\\?`).test(text) && !usedPaths.has(n)) unresolved.push(`path not sent through supabaseFetch at ${at(n)}`)
      if (new RegExp(`rest/v1/(${TABLE}|${CHILD_TABLE})`).test(text)) unresolved.push(`direct REST address at ${at(n)}`)
    })
  }
  return { sites, unresolved }
}

/** [goal 188] The keys of the rows handed to a creation function under `property`, as one insert site. */
function rowsHandedTo(program: Program, call: ts.CallExpression, property: string): Site {
  if (!call.arguments[1]) throw new Unreadable(`${call.expression.getText()} without its rows at ${at(call)}`)
  const rows = program.propertyValues(call.arguments[1], property, new Set())
  const columns = [...new Set(rows.flatMap((r) => [...program.keys(r)]))]
  if (columns.length === 0) throw new Unreadable(`no column in the rows handed to ${call.expression.getText()} at ${at(call)}`)
  return { file: call.getSourceFile().fileName, line: lineOf(call), op: 'insert', columns }
}

/** [goal 188] The site's call that hands POST /api/baskets' rows to create_basket_within_ceilings (src/lib/basket/store.ts). */
const CREATE_BASKET_CALL = 'createBasketWithinCeilings'

/**
 * [goal 158 details C.4] The columns the code names on one of the Split DCA tables (`baskets`, `basket_ticks`): the
 * KEEPER's PostgREST paths and bodies, read exactly as the `orders` ones are, and [goal 188] the SITE's supabase-js
 * chains on that table (read as the `orders` chains are) and, for `baskets`, the row POST /api/baskets hands to the
 * creation function. Fail closed the same way: a request on that table that cannot be read (a select list, a filter
 * column or a body that is not written out, a method the collector does not know), a chain whose table cannot be told,
 * a path on it not sent through supabaseFetch, or a direct REST address is returned in `unresolved`.
 */
export function collectKeeperTableColumns(sources: SourceFile[], table: string): { sites: Site[]; unresolved: string[] } {
  if (!/^[a-z_]+$/.test(table) || table === TABLE || table === CHILD_TABLE) throw new Error(`collectKeeperTableColumns: not a basket table: ${table}`)
  const program = new Program(sources.map(parse))
  const sites: Site[] = []
  const unresolved: string[] = []
  const guard = (read: () => void) => {
    try {
      read()
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err
      unresolved.push(err.message)
    }
  }
  const usedPaths = new Set<ts.Node>()
  for (const { ast } of program.files) {
    each(ast, (n) => {
      if (!ts.isCallExpression(n)) return
      const callee = n.expression
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'from' && n.arguments.length === 1) {
        guard(() => sites.push(...chainSite(program, n, table)))
      } else if (ts.isIdentifier(callee) && callee.text === 'supabaseFetch') {
        guard(() => {
          const site = keeperRequest(program, n, usedPaths, table)
          if (site) sites.push(site)
        })
      } else if (ts.isIdentifier(callee) && callee.text === CREATE_BASKET_CALL && table === 'baskets') {
        guard(() => sites.push(rowsHandedTo(program, n, 'basket')))
      }
    })
  }
  for (const { file, ast } of program.files) {
    if (!file.startsWith(`${KEEPER_DIR}/`)) continue
    each(ast, (n) => {
      const text = isText(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text + HOLE : null
      if (text === null) return
      if (new RegExp(`^${table}\\?`).test(text) && !usedPaths.has(n)) unresolved.push(`path not sent through supabaseFetch at ${at(n)}`)
      if (new RegExp(`rest/v1/${table}\\b`).test(text)) unresolved.push(`direct REST address at ${at(n)}`)
    })
  }
  return { sites, unresolved }
}

/**
 * [goal 188] The column list of one INSERT (`INSERT INTO baskets` or `INSERT INTO orders`) in the newest migration that
 * defines create_basket_within_ceilings: the columns production must have for POST /api/baskets to write.
 */
export function basketFunctionInsert(root: string, table: 'baskets' | 'orders'): Site {
  const dir = 'supabase/migrations'
  const defining = fs.readdirSync(path.join(root, dir)).sort()
    .map((f) => ({ file: `${dir}/${f}`, sql: fs.readFileSync(path.join(root, dir, f), 'utf8').replace(/--[^\n]*/g, '') }))
    .filter((m) => /FUNCTION\s+public\.create_basket_within_ceilings\s*\(/i.test(m.sql))
  const newest = defining[defining.length - 1]
  const inserts = newest ? [...newest.sql.matchAll(new RegExp(`INSERT\\s+INTO\\s+${table}\\s*\\(([^)]*)\\)`, 'gi'))] : []
  if (inserts.length !== 1) {
    throw new Error(`expected one INSERT INTO ${table} in the newest migration defining create_basket_within_ceilings, found ${inserts.length}`)
  }
  const insert = inserts[0]
  return {
    file: newest.file,
    line: newest.sql.slice(0, insert.index).split('\n').length,
    op: 'insert',
    columns: insert[1].split(',').map((c) => c.trim()).filter(Boolean),
  }
}

/** [goal 158 details C.4] The column names of one CREATE TABLE of a migration file, in order (comments removed). */
export function migrationTableColumns(root: string, file: string, table: string): string[] {
  const sql = fs.readFileSync(path.join(root, file), 'utf8').replace(/--[^\n]*/g, '')
  const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`)
  if (start < 0) throw new Error(`no CREATE TABLE IF NOT EXISTS ${table} in ${file}`)
  const body = sql.slice(start, sql.indexOf('\n);', start)).split('\n').slice(1)
  return body.map((line) => /^\s{2}([a-z][a-z0-9_]*)\s+[A-Z]/.exec(line)?.[1]).filter((c): c is string => !!c && c !== 'constraint')
}
