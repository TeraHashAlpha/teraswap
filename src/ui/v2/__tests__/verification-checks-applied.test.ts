// @vitest-environment node
/**
 * [fix/remove-post-execution-claim round 2, A112 S-3] product-claims.ts says each VERIFICATION_CHECKS entry gates the
 * v1 and v2 swap screens before the wallet is asked to sign. That holds only while each check's threshold reaches both
 * swap screens, so each check's path is written down here, link by link, and every link is read from the code:
 * `[file, name]` means that file USES `name` in code (an import line, a declaration, a comment, a string or a name inside a
 * type such as `ReturnType<typeof X>` does not count).
 * A check added to the list without a path, or a link that stops existing, turns this red.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { VERIFICATION_CHECKS } from '@/config/product-claims'

type Link = readonly [file: string, name: string]

const V1_SWAP = 'src/components/SwapBox.tsx'
const V2_SWAP = 'src/ui/v2/swap/SwapCard.tsx'
const V2_GATES_HOOK = 'src/ui/v2/swap/lifecycle/use-swap-gates.ts'
const V2_GATES = 'src/ui/v2/swap/lifecycle/gates.ts'

const APPLIED: Record<string, readonly Link[]> = {
  // threshold -> evaluateDeviation -> the price hook both swap screens call, and the pair verdict both compute
  'chainlink-deviation': [
    ['src/lib/chainlink.ts', 'PRICE_DEVIATION_BLOCK'],
    ['src/lib/chainlink.ts', 'PRICE_DEVIATION_WARN'],
    ['src/hooks/useChainlinkPrice.ts', 'evaluateDeviation'],
    [V1_SWAP, 'useChainlinkPrice'],
    [V1_SWAP, 'evaluatePairOracle'],
    [V2_SWAP, 'useChainlinkPrice'],
    [V2_SWAP, 'evaluatePairOracle'],
  ],
  // [goal 145] the one price-age rule: getFeedStalenessSec (HEARTBEAT_STALENESS_FACTOR x the feed's heartbeat, else
  // CHAINLINK_MAX_STALENESS_SEC) inside evaluateFeedLeg -> the price hook -> both swap screens. The server reader in
  // chainlink.ts calls the same evaluateFeedLeg; the caller no longer passes a fallback of its own.
  'chainlink-staleness': [
    ['src/lib/chains/chainlink-feeds.ts', 'HEARTBEAT_STALENESS_FACTOR'],
    ['src/lib/chains/chainlink-feeds.ts', 'CHAINLINK_MAX_STALENESS_SEC'],
    ['src/lib/chainlink.ts', 'getFeedStalenessSec'],
    ['src/hooks/useChainlinkPrice.ts', 'evaluateFeedLeg'],
    [V1_SWAP, 'useChainlinkPrice'],
    [V2_SWAP, 'useChainlinkPrice'],
  ],
  // thresholds -> evaluateDepeg -> useDepegCheck -> v1 swap screen, and v2's gates hook (which the v2 swap screen calls)
  'lst-depeg': [
    ['src/lib/depeg-gate.ts', 'DEPEG_DIVERGENCE_BLOCK'],
    ['src/lib/depeg-gate.ts', 'DEPEG_DIVERGENCE_WARN'],
    ['src/hooks/useDepegCheck.ts', 'evaluateDepeg'],
    [V1_SWAP, 'useDepegCheck'],
    [V2_GATES_HOOK, 'useDepegCheck'],
    [V2_SWAP, 'useSwapGates'],
  ],
  // both thresholds are read by the swap screen's own gate: v1 inline, v2 in computeGates (called by the gates hook)
  'unverified-swap-gate': [
    [V1_SWAP, 'UNVERIFIED_SWAP_WARN_USD'],
    [V1_SWAP, 'UNVERIFIED_SWAP_BLOCK_USD'],
    [V2_GATES, 'UNVERIFIED_SWAP_WARN_USD'],
    [V2_GATES, 'UNVERIFIED_SWAP_BLOCK_USD'],
    [V2_GATES_HOOK, 'computeGates'],
    [V2_SWAP, 'useSwapGates'],
  ],
}

const ROOT = process.cwd()

/** `class C extends X {}` evaluates X when it runs, though the parser files the clause under type nodes. */
const isRunningExtends = (node: ts.Node) =>
  ts.isExpressionWithTypeArguments(node) &&
  ts.isHeritageClause(node.parent) &&
  node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
  ts.isClassLike(node.parent.parent)

/** Types are erased: a type node (`ReturnType<typeof X>`), an interface or a type alias runs nothing. */
const isTypeOnly = (node: ts.Node) =>
  ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || (ts.isTypeNode(node) && !isRunningExtends(node))

/** True when `name` is used in code: not in a type, not in an import / export specifier, not as the name being declared. */
function usesName(source: string, fileName: string, name: string): boolean {
  const kind = /\.[tj]sx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
  let found = false
  const visit = (node: ts.Node) => {
    if (found || isTypeOnly(node)) return
    if (ts.isIdentifier(node) && node.text === name) {
      const p = node.parent
      const declaring =
        ts.isImportSpecifier(p) ||
        ts.isImportClause(p) ||
        ts.isExportSpecifier(p) ||
        ((ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === node)
      if (!declaring) found = true
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

describe('each verification check gates the v1 and v2 swap screens', () => {
  it('every listed check has a path, and every path belongs to a listed check', () => {
    expect(Object.keys(APPLIED).sort()).toEqual(VERIFICATION_CHECKS.map((c) => c.id).sort())
  })

  it.each(Object.entries(APPLIED))('%s: every link is in the code, and the path reaches both swap screens', (_id, links) => {
    const missing = links.filter(([file, name]) => !usesName(readFileSync(join(ROOT, file), 'utf8'), file, name))
    expect(missing).toEqual([])
    expect(links.some(([file]) => file === V1_SWAP)).toBe(true)
    expect(links.some(([file]) => file === V2_SWAP)).toBe(true)
  })

  it('a link counts only as code: an import line, a declaration, a comment or a string is not a use', () => {
    expect(usesName("import { X } from 'y'\nconst a = X + 1", 'a.ts', 'X')).toBe(true)
    expect(usesName("import { X } from 'y'\nexport {}", 'a.ts', 'X')).toBe(false)
    expect(usesName('export const X = 1', 'a.ts', 'X')).toBe(false)
    expect(usesName('export function X() {}', 'a.ts', 'X')).toBe(false)
    expect(usesName("// X()\nexport const s = 'X'", 'a.ts', 'X')).toBe(false)
    expect(usesName("export { X } from 'y'", 'a.ts', 'X')).toBe(false)
    expect(usesName('const v = <C value={X} />', 'a.tsx', 'X')).toBe(true)
  })

  it('a name inside a type is not a use: `typeof X` in a type position runs nothing', () => {
    for (const typeOnly of [
      "import { X } from 'y'\nlet d: ReturnType<typeof X>",
      'function f(a: typeof X) {}',
      'type R = Awaited<ReturnType<typeof X>>',
      'const v = w as unknown as ReturnType<typeof X>',
      'interface Args { d: ReturnType<typeof X> }',
      'let a: X',
      'class C implements X {}',
      'interface I extends X {}',
      'export type X = string',
      'export interface X { a: string }',
    ]) {
      expect(usesName(typeOnly, 'a.ts', 'X'), typeOnly).toBe(false)
    }
  })

  it('code next to a type still counts', () => {
    for (const runtime of [
      'let d: ReturnType<typeof X> = X()',
      'const a = X as number',
      'const a = X satisfies number',
      'const a = X<string>()',
      'class C extends X {}',
      'class C extends X<string> {}',
    ]) {
      expect(usesName(runtime, 'a.ts', 'X'), runtime).toBe(true)
    }
  })
})
