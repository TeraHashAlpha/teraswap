/**
 * [goal 188 G] GET /api/baskets' `unfunded` is the keeper's rule, written a second time because the site cannot import
 * the keeper's module (leg-unfunded.js imports retry-policy.js, which imports rpc-auth.js, which imports node:fs and
 * node:os). This test holds the two equal: the same prefix, and the same answer on every generated row (each reason the
 * keeper stores and some it never does, times at, before and after the last fill, missing and malformed times).
 * A test may import the keeper folder; production code under src/ reaches it only through src/lib/basket/params.ts.
 */
import { describe, expect, it } from 'vitest'
import { UNFUNDED_PREFIX as KEEPER_PREFIX, unfundedReasonOf } from '../../../contracts/order-engine/executor/leg-unfunded.js'
import { UNFUNDED_PREFIX, unfundedOf } from './read'

const REASONS = [
  'unfunded:balance', 'unfunded:allowance', 'unfunded:', 'unfunded:gas', 'unfunded:balance ', 'UNFUNDED:balance',
  'receipt-unavailable', 'rpc-unavailable', '', null, undefined, 7,
]
const AT = '2026-12-20T12:00:00.000Z'
const TIMES = [
  AT, '2026-12-20T11:59:59.999Z', '2026-12-20T12:00:00.001Z', '2026-12-20T12:00:00Z', '2026-12-20 12:00:00+00',
  'not a time', '', null, undefined, 1_797_768_000_000,
]

describe('unfundedOf equals the keeper\'s unfundedReasonOf', () => {
  it('the prefix is the keeper\'s', () => {
    expect(UNFUNDED_PREFIX).toBe(KEEPER_PREFIX)
  })

  it('on every row: reason × miss time × last fill', () => {
    let rows = 0
    let unfunded = 0
    for (const reason of REASONS) {
      for (const missAt of TIMES) {
        for (const lastExec of TIMES) {
          const row = { last_infra_miss_reason: reason, last_infra_miss_at: missAt, dca_last_exec: lastExec }
          const keeper = unfundedReasonOf(row as never)
          expect([row, unfundedOf(row as never)]).toEqual([row, keeper])
          rows++
          if (keeper !== null) unfunded++
        }
      }
    }
    // not vacuous: both answers happen
    expect(rows).toBe(REASONS.length * TIMES.length * TIMES.length)
    expect(unfunded).toBeGreaterThan(0)
    expect(unfunded).toBeLessThan(rows)
  })

  it('a null row and a row without the columns', () => {
    expect(unfundedOf(null)).toBe(unfundedReasonOf(null as never))
    expect(unfundedOf({})).toBe(unfundedReasonOf({} as never))
  })

  it('how a mark ends: a fill recorded at or after the miss ends it; one before does not', () => {
    const miss = { last_infra_miss_reason: 'unfunded:balance', last_infra_miss_at: AT }
    expect(unfundedOf({ ...miss, dca_last_exec: null })).toBe('balance')
    expect(unfundedOf({ ...miss, dca_last_exec: '2026-12-20T11:00:00.000Z' })).toBe('balance')
    expect(unfundedOf({ ...miss, dca_last_exec: AT })).toBeNull()
    expect(unfundedOf({ ...miss, dca_last_exec: '2026-12-20T13:00:00.000Z' })).toBeNull()
    // a later miss of another kind replaces the reason
    expect(unfundedOf({ last_infra_miss_reason: 'rpc-unavailable', last_infra_miss_at: AT, dca_last_exec: null })).toBeNull()
  })
})
