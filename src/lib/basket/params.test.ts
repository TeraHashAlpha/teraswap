/**
 * [goal 180] The Split DCA numbers, each held to the line of docs/Prompts/SPEC-BASKET-DCA.md that sets it. The line is
 * quoted here and must still be in the spec: a number or a sentence changed on one side only fails.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_EXPIRY_DAYS } from '@/lib/order-engine/config'
// the keeper's own modules: the site's re-export must be these very functions and agree with the keeper's timeline
import * as scheduler from '../../../contracts/order-engine/executor/basket-scheduler.js'
import { basketTimeline } from '../../../contracts/order-engine/executor/basket-coordinator.js'
import {
  BAND_DEFAULT_BPS,
  BAND_WARNING_BPS,
  CADENCES_S,
  EXPIRY_MARGIN_S,
  MIN_CYCLES,
  MIN_FILL_USD,
  PEG_BY_SYMBOL,
  RULE9_DEFAULT_MODE,
  RULE9_DEFAULT_THRESHOLD_BPS,
  SPLITS,
  chooseN,
  dcaIntervalOf,
  legAmounts,
  legExpiry,
  type FirstBuy,
} from './params'

const SPEC = fs.readFileSync(path.resolve(__dirname, '../../../docs/Prompts/SPEC-BASKET-DCA.md'), 'utf8')
/** The spec's one line containing `text`; the test fails if the sentence moved, changed or appears twice. */
function specLine(text: string): string {
  const lines = SPEC.split('\n').filter((l) => l.includes(text))
  expect(lines, text).toHaveLength(1)
  return lines[0]
}

const DAY = 86_400
const MODES: FirstBuy[] = ['reference', 'now']

describe('each number is the spec\'s', () => {
  it('§3.3 minFill: 3 USD on the canonical route, 16 otherwise', () => {
    const line = specLine('3. `minFill` = 3 USD when the leg\'s signed router is the canonical route, 16 USD otherwise.')
    const [, canonical, other] = /= (\d+) USD when .* canonical route, (\d+) USD otherwise/.exec(line)!
    expect(MIN_FILL_USD).toEqual({ canonicalRoute: Number(canonical), otherRoute: Number(other) })
  })

  it('§2 the four splits, as integer weights that sum to exactly 1; 33-33-33 is thirds', () => {
    const line = specLine('| Splits | 25-25-50, 40-40-20, 33-33-33, 30-30-40 (shown as numbers) |')
    const shown = line.match(/\d+-\d+-\d+/g)!
    expect(SPLITS.map((s) => s.map(([num, den]) => Math.floor((100 * num) / den)).join('-'))).toEqual(shown)
    for (const split of SPLITS) {
      const [[a, b], [c, d], [e, f]] = split
      expect(split.flat().every((x) => Number.isInteger(x) && x > 0)).toBe(true)
      expect(a * d * f + c * b * f + e * b * d).toBe(b * d * f)
    }
    expect(SPLITS[2]).toEqual([[1, 3], [1, 3], [1, 3]])
  })

  it('§2 the three cadences: daily, every 3 days, weekly, in seconds', () => {
    specLine('| Cadence `T` | daily, every 3 days, weekly |')
    expect(CADENCES_S).toEqual([DAY, 3 * DAY, 7 * DAY])
  })

  it('§2 minimum 6 cycles', () => {
    const line = specLine('| Cycles `N` | minimum 6; maximum by the 90-day order limit')
    expect(MIN_CYCLES).toBe(Number(/minimum (\d+);/.exec(line)![1]))
  })

  it('§4a band 1% by default, one warning above 10%', () => {
    const line = specLine('Band 1% by default; the user may widen it up to 10% without a warning; above 10% one warning')
    expect(BAND_DEFAULT_BPS).toBe(100 * Number(/Band (\d+)% by default/.exec(line)![1]))
    expect(BAND_WARNING_BPS).toBe(100 * Number(/above (\d+)% one warning/.exec(line)![1]))
  })

  it('§2 rule 9: 25% by default, soft mode by default', () => {
    const line = specLine('| Rule 9 | per leg, threshold 25% by default, user-configurable; soft mode by default;')
    expect(RULE9_DEFAULT_THRESHOLD_BPS).toBe(100 * Number(/threshold (\d+)% by default/.exec(line)![1]))
    expect(RULE9_DEFAULT_MODE).toBe(/; (\w+) mode by default;/.exec(line)![1])
  })

  it('§3.4 dcaInterval = T ÷ 2', () => {
    specLine('4. `dcaInterval = T ÷ 2` for every leg.')
    for (const t of CADENCES_S) expect(dcaIntervalOf(t)).toBe(t / 2)
    for (const bad of [0, -2, 3, 1.5, Number.NaN]) expect(() => dcaIntervalOf(bad), String(bad)).toThrow(RangeError)
  })

  it('§3.5 expiry = t0 + (N + 4) × T + 3 600 s, or (N + 3) in "buy now" mode', () => {
    const line = specLine('5. `expiry = t0 + (N + 4) × T + 3 600 s` in the default mode')
    expect(line).toContain('`t0 + (N + 3) × T + 3 600 s` in "buy now" mode')
    expect(EXPIRY_MARGIN_S).toBe(3_600)
    const t0 = 1_800_000_000
    for (const T of CADENCES_S) {
      for (const N of [6, 25, 86]) {
        expect(legExpiry(t0, N, T, 'reference')).toBe(t0 + (N + 4) * T + 3_600)
        expect(legExpiry(t0, N, T, 'now')).toBe(t0 + (N + 3) * T + 3_600)
        // the keeper's own end of the basket, one margin later: a second grace count anywhere would part them
        for (const first_buy of MODES) {
          const { end } = basketTimeline({ t0, cadence_s: T, cycles: N, first_buy })
          expect(legExpiry(t0, N, T, first_buy)).toBe(end + EXPIRY_MARGIN_S)
        }
      }
    }
  })

  it('legExpiry refuses what it cannot compute, never the "now" formula by default', () => {
    expect(() => legExpiry(1_800_000_000, 6, DAY, 'later' as FirstBuy)).toThrow(RangeError)
    for (const [t0, n, t] of [[0, 6, DAY], [1.5, 6, DAY], [1_800_000_000, 0, DAY], [1_800_000_000, 6, 0], [Number.NaN, 6, DAY]]) {
      expect(() => legExpiry(t0, n, t, 'reference'), `${t0} ${n} ${t}`).toThrow(RangeError)
    }
  })

  it('§2 the maximum cycles (85, 25, 8 and 86, 26, 9) follow from legExpiry and MAX_EXPIRY_DAYS', () => {
    const line = specLine('| Cycles `N` | minimum 6; maximum by the 90-day order limit')
    expect(line).toContain('(85 daily, 25 every 3 days, 8 weekly)')
    expect(line).toContain('(86, 26, 9)')
    expect(line).toContain(`${MAX_EXPIRY_DAYS}-day order limit`)
    const t0 = 1_800_000_000
    const most = (T: number, mode: FirstBuy) => {
      let n = 0
      while (legExpiry(t0, n + 1, T, mode) - t0 <= MAX_EXPIRY_DAYS * DAY) n += 1
      return n
    }
    expect(CADENCES_S.map((T) => most(T, 'reference'))).toEqual([85, 25, 8])
    expect(CADENCES_S.map((T) => most(T, 'now'))).toEqual([86, 26, 9])
  })

  it('§4a the peg list by symbol: three dollar stables and EURC on the euro', () => {
    specLine('**The peg (owner, 2026-12-11).** USDT, DAI and USDS are pegged to the dollar, EURC to the euro.')
    expect(PEG_BY_SYMBOL).toEqual({ USDT: 'usd', DAI: 'usd', USDS: 'usd', EURC: 'eur' })
  })

  it('the shared values cannot be changed by a caller', () => {
    for (const value of [MIN_FILL_USD, SPLITS, SPLITS[0], SPLITS[0][0], CADENCES_S, PEG_BY_SYMBOL]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
  })
})

describe('the allocation functions are the scheduler\'s own', () => {
  it('chooseN and legAmounts are re-exported, not rewritten', () => {
    expect(chooseN).toBe(scheduler.chooseN)
    expect(legAmounts).toBe(scheduler.legAmounts)
  })

  it('they take the splits above', () => {
    expect(chooseN(SPLITS[0], 1_000, 8, MIN_FILL_USD.canonicalRoute)).toEqual([2, 2, 4])
    expect(legAmounts(1_000_000_000n, SPLITS[2])).toEqual([333_333_333n, 333_333_333n, 333_333_334n])
  })
})
