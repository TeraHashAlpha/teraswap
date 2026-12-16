/**
 * [fix/dca-position-prices-one-read] GUARD: the prices the DCA cards read are DISPLAY ONLY. They go from the shared client module to
 * `computePositionPnl` to the "P&L vs spot" line of a card, and nowhere else: not to a gate, a floor, a minimum, a consent or a signature.
 *
 * Three facts, each read from the source tree: who imports the module and what they take from it; that the two cards hand the prices to
 * `computePositionPnl` and to nothing else; and that nobody but the two cards computes with that result.
 *
 * DETECTOR SCOPE: a syntactic match over import specifiers, as in usd-scope-guard.test.ts. A specifier assembled at runtime is not seen.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = join(__dirname, '../../..')
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(n) ? [relative(SRC, p).split(sep).join('/')] : []
  })
const FILES = walk(SRC).filter((f) => !/\.test\.tsx?$/.test(f))
const read = (f: string) => readFileSync(join(SRC, f), 'utf8')

/** file → names it imports from a module whose path ends in `name` ('*' for anything that is not a brace list). */
function importersOf(name: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const f of FILES) {
    for (const m of read(f).matchAll(new RegExp(`(?:import|export)\\s+([^'";]*?)\\s*from\\s*['"][^'"]*/${name}['"]|import\\(\\s*['"][^'"]*/${name}['"]`, 'g'))) {
      const list = /^(?:type\s+)?\{([^}]*)\}$/.exec((m[1] ?? '').trim())
      out[f] = [...(out[f] ?? []), ...(list ? list[1].split(',').map((x) => x.trim().replace(/^type\s+/, '')).filter(Boolean) : ['*'])].sort()
    }
  }
  return out
}

const CARDS = ['components/dca/DCAPositionStats.tsx', 'ui/v2/dca/PositionSummary.tsx']

describe('the DCA cards\' prices are display only', () => {
  it('the scan reaches the tree', () => {
    expect(FILES.length).toBeGreaterThan(300)
  })

  it('only the two cards read prices from the module; usePortfolio takes the page read (peekPrices, readPrices) and nothing else', () => {
    expect(importersOf('portfolio-prices-client')).toEqual({
      [CARDS[0]]: ['usePairPrices'],
      [CARDS[1]]: ['usePairPrices'],
      // [goal 171] CHANGED EXPECTATION: was ['PORTFOLIO_PRICES_MAX_TOKENS']. The Portfolio page now shares this module's book (batches, 60 s keep,
      // one read per chain) instead of its own loop. It takes the page's two functions, never `usePairPrices`; the cards' facts below are unchanged.
      'hooks/usePortfolio.ts': ['peekPrices', 'readPrices'],
    })
  })

  it('a card hands the prices to computePositionPnl and to nothing else', () => {
    for (const f of CARDS) {
      const uses = read(f).split('\n').filter((l) => /\bprices\b/.test(l) && !/^\s*(\/\/|\*|\/\*|import\b)/.test(l)).map((l) => l.trim())
      expect(uses.filter((l) => l.includes('usePairPrices(')), f).toHaveLength(1)
      for (const l of uses) expect(l, f).toMatch(/usePairPrices\(|computePositionPnl\(stats, \{ priceIn: prices\.in, priceOut: prices\.out \}\)|^\[stats, prices\],?$/)
    }
  })

  it('only the two cards compute that P&L', () => {
    const users = Object.entries(importersOf('position-stats')).filter(([, names]) => names.includes('computePositionPnl') || names.includes('*')).map(([f]) => f)
    expect(users.sort()).toEqual([...CARDS].sort())
  })
})
