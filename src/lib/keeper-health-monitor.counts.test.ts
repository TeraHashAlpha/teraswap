/**
 * [goal 180] The daily report's two counts, over rows:
 *  - an unfunded Split DCA leg is the wallet's, not our infrastructure;
 *  - a DCA is overdue from its last FILL (`dca_last_exec`, written by the keeper at every fill; `executed_at` only when
 *    the order completes), and a basket leg is never overdue by its interval: it buys only when picked.
 * The table applies the real filters and returns only the selected columns, as PostgREST does.
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./chains/clients', () => ({ getPublicClientForChain: () => ({ getBalance: async () => 10n ** 18n }) }))
vi.mock('./chains/activation', () => ({ isChainActive: (chainId: number) => chainId === 8453 }))
vi.mock('./alert-wrapper', () => ({ emitTransitionAlert: async () => {} }))

type Row = Record<string, unknown>
const table = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }))
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => ({
    from: (name: string) => {
      if (name !== 'orders') return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }
      let out = table.rows.slice()
      let columns: string[] = []
      let head = false
      const query = {
        select(cols: string, opts?: { head?: boolean }) { columns = cols.split(',').map((c) => c.trim()); head = opts?.head === true; return query },
        eq(column: string, value: unknown) { out = out.filter((r) => r[column] === value); return query },
        in(column: string, values: unknown[]) { out = out.filter((r) => values.includes(r[column])); return query },
        gte(column: string, value: string) { out = out.filter((r) => typeof r[column] === 'string' && Date.parse(r[column] as string) >= Date.parse(value)); return query },
        like(column: string, pattern: string) {
          if (!pattern.endsWith('%') || pattern.slice(0, -1).includes('%')) throw new Error(`only a prefix pattern is modelled: ${pattern}`)
          out = out.filter((r) => typeof r[column] === 'string' && (r[column] as string).startsWith(pattern.slice(0, -1)))
          return query
        },
        then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
          const data = head ? null : out.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] ?? null])))
          return Promise.resolve({ data, count: head ? out.length : null, error: null }).then(resolve, reject)
        },
      }
      return query
    },
  }),
}))

import { checkKeeperChain, countInfraMissOrders24h, readAllKeeperPausedStates, KEEPER_CHAINS, UNFUNDED_REASON_PREFIX } from './keeper-health-monitor'
import { UNFUNDED_PREFIX } from '../../contracts/order-engine/executor/leg-unfunded.js'

const NOW = Date.parse('2026-12-16T12:00:00.000Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(NOW - ms).toISOString()

const order = (over: Row): Row => ({
  chain_id: 8453, order_type: 'dca', status: 'active', created_at: ago(5 * DAY), dca_interval: 86_400,
  dca_last_exec: null, executed_at: null, basket_id: null, last_infra_miss_at: null, last_infra_miss_reason: null, ...over,
})

const ROWS: Record<string, Row> = {
  'an ordinary DCA mid-way and on time': order({ dca_last_exec: ago(HOUR) }),
  'an ordinary DCA truly late': order({ dca_last_exec: ago(3 * DAY) }),
  'an ordinary DCA with no fill yet, just created': order({ created_at: ago(HOUR) }),
  'an ordinary DCA with no fill yet, two days old': order({ created_at: ago(2 * DAY) }),
  'a basket leg not picked for three days': order({ basket_id: 'b1', dca_interval: 43_200, dca_last_exec: ago(3 * DAY) }),
  'an unfunded leg (balance)': order({ basket_id: 'b1', dca_interval: 43_200, last_infra_miss_at: ago(HOUR), last_infra_miss_reason: 'unfunded:balance' }),
  'an unfunded leg (allowance)': order({ basket_id: 'b1', dca_interval: 43_200, last_infra_miss_at: ago(HOUR), last_infra_miss_reason: 'unfunded:allowance' }),
  'an infrastructure miss': order({ dca_last_exec: ago(HOUR), last_infra_miss_at: ago(HOUR), last_infra_miss_reason: 'rpc-transport' }),
}

async function counts(rows: Row[]) {
  table.rows = rows
  const health = await checkKeeperChain(KEEPER_CHAINS[0])
  const infra = await countInfraMissOrders24h(8453, NOW)
  return { overdue: health.overdueOrderCount, infra: infra.count, unfunded: infra.unfunded }
}

const ENV0 = { ...process.env }
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  process.env.KEEPER_ADDRESS_BASE = '0x71f5AC191587AE132D966a719569b2468e0Aa2E5'
})
afterEach(() => {
  vi.useRealTimers()
  process.env = { ...ENV0 }
})

describe('the daily report counts, one row at a time', () => {
  it.each([
    ['an ordinary DCA mid-way and on time', { overdue: 0, infra: 0, unfunded: 0 }],
    ['an ordinary DCA truly late', { overdue: 1, infra: 0, unfunded: 0 }],
    ['an ordinary DCA with no fill yet, just created', { overdue: 0, infra: 0, unfunded: 0 }],
    ['an ordinary DCA with no fill yet, two days old', { overdue: 1, infra: 0, unfunded: 0 }],
    ['a basket leg not picked for three days', { overdue: 0, infra: 0, unfunded: 0 }],
    ['an unfunded leg (balance)', { overdue: 0, infra: 0, unfunded: 1 }],
    ['an unfunded leg (allowance)', { overdue: 0, infra: 0, unfunded: 1 }],
    ['an infrastructure miss', { overdue: 0, infra: 1, unfunded: 0 }],
  ] as [string, { overdue: number; infra: number; unfunded: number }][])('%s', async (name, expected) => {
    expect(await counts([ROWS[name]])).toEqual(expected)
  })

  it('all of them together', async () => {
    expect(await counts(Object.values(ROWS))).toEqual({ overdue: 2, infra: 1, unfunded: 2 })
  })

  it('GET /api/monitor/keepers\' read carries unfundedLegs24h beside infraMissOrders24h', async () => {
    table.rows = Object.values(ROWS)
    const base = (await readAllKeeperPausedStates()).find((c) => c.chainId === 8453)!
    expect([base.infraMissOrders24h, base.unfundedLegs24h, base.infraMissStatus]).toEqual([1, 2, 'ok'])
  })

  it('the prefix is the keeper\'s own', () => {
    expect(UNFUNDED_REASON_PREFIX).toBe(UNFUNDED_PREFIX)
  })
})
