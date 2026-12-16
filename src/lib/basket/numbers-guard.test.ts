/**
 * [goal 180] The Split DCA numbers have ONE definition (contracts/order-engine/executor/basket-params.js, read on the
 * site through ./params.ts). This fails when one of them is typed again under src/ or the keeper folder.
 *
 * What it can see, and what it cannot: 3, 6 or 100 are typed everywhere for other reasons, so a bare number is only
 * judged inside BASKET CODE (a path with "basket"). Elsewhere it is judged by what it is called (minFill, minCycles,
 * a band default, a cadence list...) or by its shape (a split, the peg list). A basket number typed under an unrelated
 * name in a file that does not say basket is not seen.
 */
import { describe, it, expect } from 'vitest'
import path from 'node:path'
import ts from 'typescript'
import { repoSources, type SourceFile } from '../../../scripts/orders/orders-columns'

const ROOT = path.resolve(__dirname, '../../..')
const DEFINITION = 'contracts/order-engine/executor/basket-params.js'
const SITE_DOOR = 'src/lib/basket/params.ts'

/** The values that mean something for a basket (minFill, minimum cycles, band, rule 9, cadences, expiry margin). */
const VALUES = new Set([3, 16, 6, 100, 1_000, 2_500, 3_600, 86_400, 259_200, 604_800])

/**
 * The numbers basket code already typed before this goal, each with a meaning that is not one of the shared numbers:
 * `file → value → how many`. A new one in any of these files raises its count and fails.
 */
const KEEPER = 'contracts/order-engine/executor'
const ALREADY_THERE: Record<string, Record<number, number>> = {
  // three legs (lengths and distinct checks) and one seconds → ms
  [`${KEEPER}/basket-coordinator.js`]: { 3: 5, 1000: 1 },
  // the two one-hour price ages, and one ms → seconds
  [`${KEEPER}/basket-prices.js`]: { 3600: 2, 1000: 1 },
  // LEGS and GRACE_TICKS, the scheduler's own constants
  [`${KEEPER}/basket-scheduler.js`]: { 3: 2 },
  // the boot self-check's INPUT basket (a fixed fixture row and prices, not a product default)
  [`${KEEPER}/basket-selfcheck.js`]: { 3: 3, 100: 1, 2500: 1, 86400: 1 },
  // ms ↔ seconds, BLOCKED_TICKS_TO_ALERT and one row count
  [`${KEEPER}/basket-wiring.js`]: { 3: 2, 1000: 4 },
}
/** Names the same self-check input row uses; its counts above still catch a second number. */
const KNOWN_NAMES = [
  `cadence typed as CADENCE (${KEEPER}/basket-selfcheck.js:`,
  `rule 9 default typed as threshold_bps (${KEEPER}/basket-selfcheck.js:`,
]

const SPLIT_PERCENTS = ['25,25,50', '40,40,20', '33,33,33', '30,30,40']
const PEG_SYMBOLS = ['USDT', 'DAI', 'USDS', 'EURC']
const CADENCES = [86_400, 259_200, 604_800]

/** Names under which a shared number would be typed again. `values` null: any number typed under that name. */
const NAMED: { what: string; name: RegExp; values: number[] | null }[] = [
  { what: 'minFill', name: /min_?fill/i, values: null },
  { what: 'minimum cycles', name: /min(imum)?_?cycles/i, values: null },
  { what: 'band default or warning', name: /band\w*(default|warn)|(default|warn)\w*band/i, values: null },
  { what: 'rule 9 default', name: /rule_?9|protect\w*threshold|threshold_?bps/i, values: [2_500] },
  { what: 'cadence', name: /cadence/i, values: CADENCES },
]

const isBasketCode = (file: string) => /basket/i.test(file)

function findings(files: SourceFile[], allowed: Record<string, Record<number, number>> = ALREADY_THERE): string[] {
  const out: string[] = []
  for (const { file, text } of files) {
    if (file === DEFINITION) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const counts = new Map<number, number>()
    const at = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
    const numberOf = (node: ts.Node | undefined) => (node && ts.isNumericLiteral(node) ? Number(node.text) : null)

    const visit = (node: ts.Node) => {
      const n = numberOf(node)
      if (n !== null && isBasketCode(file) && VALUES.has(n)) counts.set(n, (counts.get(n) ?? 0) + 1)

      if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) && node.initializer) {
        const name = node.name.getText(source)
        for (const rule of NAMED) {
          if (!rule.name.test(name)) continue
          const typed: number[] = []
          const walk = (x: ts.Node) => {
            const value = numberOf(x)
            if (value !== null) typed.push(value)
            ts.forEachChild(x, walk)
          }
          walk(node.initializer)
          if (typed.some((v) => rule.values === null || rule.values.includes(v))) out.push(`${rule.what} typed as ${name} (${at(node)})`)
        }
        if (name.replace(/['"]/g, '') === 'EURC' && ts.isStringLiteral(node.initializer) && node.initializer.text === 'eur') {
          out.push(`the peg list (${at(node)})`)
        }
      }

      if (ts.isArrayLiteralExpression(node)) {
        const items = node.elements
        const plain = items.map((e) => numberOf(e))
        // percents only in basket code: the swap router's own split list has [40, 40, 20] and is not a basket split
        if (isBasketCode(file) && SPLIT_PERCENTS.includes(plain.join(','))) out.push(`a split (${at(node)})`)
        const pairs = items.map((e) => (ts.isArrayLiteralExpression(e) && e.elements.length === 2 ? e.elements.map((x) => numberOf(x)) : null))
        if (pairs.length === 3 && pairs.every((p) => p !== null && p[0] !== null && p[1] !== null)) {
          const sum = pairs.reduce((s, p) => s + p![0]! / p![1]!, 0)
          if (Math.abs(sum - 1) < 1e-9) out.push(`a split (${at(node)})`)
        }
        if (CADENCES.every((c) => plain.includes(c))) out.push(`the cadence list (${at(node)})`)
        const strings = items.flatMap((e) => (ts.isStringLiteral(e) ? [e.text] : []))
        if (PEG_SYMBOLS.every((s) => strings.includes(s))) out.push(`the peg list (${at(node)})`)
      }
      if (ts.isStringLiteral(node) && /^(25-25-50|40-40-20|33-33-33|30-30-40)$/.test(node.text)) out.push(`a split (${at(node)})`)

      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) &&
        file.startsWith('src/') && file !== SITE_DOOR && /contracts\/order-engine\/executor\/basket-(params|scheduler)/.test(node.moduleSpecifier.text)
      ) {
        out.push(`keeper basket module imported outside ${SITE_DOOR} (${at(node)})`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)

    for (const value of new Set([...counts.keys(), ...Object.keys(allowed[file] ?? {}).map(Number)])) {
      const found = counts.get(value) ?? 0
      const known = allowed[file]?.[value] ?? 0
      if (found !== known) out.push(`${value} typed ${found} time(s) in ${file}, ${known} known`)
    }
  }
  return out.filter((f) => !KNOWN_NAMES.some((known) => f.includes(known)))
}

const file =(name: string, text: string): SourceFile => ({ file: name, text })

describe('the Split DCA numbers are typed once', () => {
  const sources = repoSources(ROOT)

  it('nothing under src/ or the keeper folder types one of them again', () => {
    expect(findings(sources)).toEqual([])
  })

  it('not vacuous: the definition, the site door and the keeper basket files are in what was read', () => {
    const names = sources.map((s) => s.file)
    expect(names).toContain(DEFINITION)
    expect(names).toContain(SITE_DOOR)
    expect(names).toContain('contracts/order-engine/executor/basket-scheduler.js')
    expect(names.filter(isBasketCode).length).toBeGreaterThan(8)
    // the definition read as if it were any other file is full of findings: the detectors do see these numbers
    const copy = sources.find((s) => s.file === DEFINITION)!
    const seen = findings([file('src/lib/basket/copy.ts', copy.text)], {}).join('\n')
    for (const what of ['minFill', 'minimum cycles', 'band default or warning', 'rule 9 default', 'a split', 'the cadence list', 'the peg list', '3600']) {
      expect(seen, what).toContain(what)
    }
  })

  it.each([
    ['src/app/api/baskets/x/route.ts', 'if (cycles < 6) return', /6 typed 1 time/],
    ['src/lib/basket/x.ts', 'const due = t0 + (n + 3) * T', /3 typed 1 time/],
    ['contracts/order-engine/executor/basket-x.js', 'const fee = 16', /16 typed 1 time/],
    ['src/lib/x.ts', 'export const minFillUsd = 3', /minFill/],
    ['src/lib/x.ts', 'const a = { MIN_FILL_CANONICAL: 3 }', /minFill/],
    ['src/lib/x.ts', 'const MIN_CYCLES = 6', /minimum cycles/],
    ['src/lib/x.ts', 'const BAND_DEFAULT_BPS = 100', /band default/],
    ['src/lib/x.ts', 'const thresholdBps = 2_500', /rule 9/],
    ['src/lib/x.ts', 'const CADENCE_OPTIONS = [{ s: 259200 }]', /cadence/],
    ['src/lib/x.ts', 'const w = [[1, 4], [1, 4], [1, 2]]', /a split/],
    ['src/lib/basket/x.ts', 'const w = [30, 30, 40]', /a split/],
    ['src/lib/x.ts', "const label = '40-40-20'", /a split/],
    ['src/lib/x.ts', 'const T = [86_400, 259_200, 604_800]', /cadence list/],
    ['src/lib/x.ts', "const peg = { EURC: 'eur' }", /peg list/],
    ['src/lib/x.ts', "const stables = new Set(['USDT', 'DAI', 'USDS', 'EURC'])", /peg list/],
    ['src/lib/x.ts', "import { chooseN } from '../../contracts/order-engine/executor/basket-scheduler.js'", /imported outside/],
  ])('planted in %s: %s', (name, text, expected) => {
    expect(findings([file(name, text)], {}).join('\n')).toMatch(expected)
  })

  it('control: the same numbers under other names, outside basket code, are left alone', () => {
    const other = 'const retries = 3; const pageSize = 100; const day = 86_400; const list = [1, 3, 6]; const lists = [\'USDT\', \'DAI\']'
    expect(findings([file('src/lib/x.ts', other)], {})).toEqual([])
    // the swap router's split percentages are not a basket split
    expect(findings([file('src/lib/split-routing-types.ts', 'const s = [[50, 30, 20], [40, 40, 20]]')], {})).toEqual([])
    // comments and strings are not typed numbers
    expect(findings([file('src/lib/basket/x.ts', "// 6 cycles, 3 USD\nconst m = 'minimum 6'")], {})).toEqual([])
  })

  it('an allowed number that is gone fails too, so the list cannot go stale', () => {
    expect(findings([file('src/lib/basket/x.ts', 'const a = 1')], { 'src/lib/basket/x.ts': { 3: 1 } })).toEqual([
      '3 typed 0 time(s) in src/lib/basket/x.ts, 1 known',
    ])
  })
})
