// @vitest-environment node
/**
 * [goal 183b] soldValueUsd: the rule of a swap's USD value as a table of cases. A swap counts by what it SOLD; what it bought
 * is never its value and can only lower it. Each row of the table is one case of the rule (see the header of usd-rules.ts).
 */
import { describe, it, expect } from 'vitest'
import { SECOND_SOURCE_ONLY_MAX_USD, soldValueUsd, type PriceSource, type PricedSide } from './usd-rules'

const side = (usd: number | null, source: PriceSource | null): PricedSide => ({ usd, source })
const first = (usd: number) => side(usd, 'first')
const second = (usd: number) => side(usd, 'second')
const none = side(null, null)

describe('soldValueUsd: what the swap adds, by the source that priced what it sold', () => {
  const cases: Array<[string, PricedSide, PricedSide, number | null]> = [
    ['sold by the first source, bought unpriced: the sold value', first(1000), none, 1000],
    ['sold by the first source, bought by the first, in range: the sold value', first(300), first(100), 300],
    ['sold by the first source, bought 10 times smaller: the smaller side (the bought value)', first(1000), first(100), 100],
    ['sold by the first source, bought by the second, 10 times smaller: the smaller side', first(1000), second(100), 100],
    ['sold by the first source, above 10 000, bought unpriced: no 10 000 limit, a first-source price is trusted', first(250_000), none, 250_000],
    ['sold by the first source, bought larger: the sold value, never the bought one', first(10), first(1000), 10],
    ['sold by the first source at 0.00: 0 (no value), whatever the bought side is', first(0), first(13_680_000), 0],
    ['the Auditor\'s attack: nothing prices what was sold, 13 680 000 bought: no value', none, first(13_680_000), null],
    ['nothing prices what was sold, bought by the second source: no value', none, second(13_680_000), null],
    ['nothing prices either side: no value', none, none, null],
    ['sold by the second source only, bought unpriced: no value', second(250), none, null],
    ['sold by the second source, bought by the first, in range: the sold value', second(250), first(100), 250],
    ['sold by the second source, bought by the first, 10 times smaller: 3 times the bought value', second(1000), first(100), 300],
    ['CHANGED (goal 183c, R2-1; was 100 000): sold by the second source, bought by the first, 100 000 against 50 000: 10 000, the ceiling of every second-source sold side', second(100_000), first(50_000), 10_000],
    ['R2-1, the Auditor\'s row: sold by the second source at 1e12, bought by the first at 13 680 000: 10 000 (was 41 040 000)', second(1e12), first(13_680_000), 10_000],
    ['sold by the second source at 9 000, bought by the first at 50 000: the sold value, under the ceiling', second(9000), first(50_000), 9000],
    ['sold by the first source at 60 000, bought by the first at 59 000: 60 000, no ceiling for a first-source sold side', first(60_000), first(59_000), 60_000],
    ['sold by the first source at 5 000, bought unpriced: 5 000', first(5000), none, 5000],
    ['sold by the second source, bought by the second, in range: the sold value', second(8000), second(4000), 8000],
    ['sold by the second source, bought by the second, 5 times smaller: 3 times the bought value', second(5000), second(1000), 3000],
    ['sold and bought both by the second source above 10 000: 10 000', second(50_000), second(40_000), SECOND_SOURCE_ONLY_MAX_USD],
    ['the highest one swap adds with no first-source price on either side: 10 000, however large both sides are priced', second(1e12), second(1e12), 10_000],
    ['sold by the second source, bought by the second at 0.00: 0', second(1000), second(0), 0],
    ['sold by the second source at 0.00: 0', second(0), second(500), 0],
  ]
  for (const [name, sold, bought, expected] of cases) {
    it(name, () => {
      expect(soldValueUsd(sold, bought).in).toBe(expected)
    })
  }

  it('the bought side is stored as priced, whatever the sold side counts', () => {
    expect(soldValueUsd(second(1000), first(100))).toEqual({ in: 300, out: 100, capped: true })
    expect(soldValueUsd(none, first(13_680_000))).toEqual({ in: null, out: 13_680_000, capped: false })
  })

  it('"capped" says the stored sold value is below the sold side as priced', () => {
    expect(soldValueUsd(first(300), first(100)).capped).toBe(false)
    expect(soldValueUsd(first(300.01), first(100)).capped).toBe(true)
    expect(soldValueUsd(second(9000), second(9000)).capped).toBe(false)
    expect(soldValueUsd(second(10_001), second(9000)).capped).toBe(true)
  })

  it('exactly 3 times the bought side is allowed; a cent over is not (first source)', () => {
    expect(soldValueUsd(first(300), first(100)).in).toBe(300)
    expect(soldValueUsd(first(300.01), first(100)).in).toBe(100)
  })

  it('CHANGED (goal 183c; was "when no side has a first-source price"): exactly 10 000 is allowed; above it is 10 000 for every second-source sold side, whichever source priced the bought side', () => {
    expect(soldValueUsd(second(10_000), second(10_000)).in).toBe(10_000)
    expect(soldValueUsd(second(10_000.01), second(20_000)).in).toBe(10_000)
    expect(soldValueUsd(second(10_000.01), first(20_000)).in).toBe(10_000)
    expect(soldValueUsd(second(10_000), first(20_000)).in).toBe(10_000)
    expect(soldValueUsd(second(10_000.01), first(20_000)).capped).toBe(true)
  })

  it('a side whose source is missing is no value (a value with no source is not trusted)', () => {
    expect(soldValueUsd({ usd: 500, source: null }, first(500)).in).toBeNull()
  })
})
