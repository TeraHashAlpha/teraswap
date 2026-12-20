// @vitest-environment node
/**
 * [goal 189, commit 3] scripts/swaps/backfill-usd.ts itself: it runs the swaps pass AND the executions pass. The database,
 * the price read and the chain read are stand-ins; nothing reaches a network.
 */
import { describe, it, expect, vi, afterAll } from 'vitest'

const state = vi.hoisted(() => {
  process.env.SUPABASE_URL = 'https://backfill-main.invalid'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'backfill-main-not-a-key'
  delete process.env.APPLY
  delete process.env.SWAPS_PUBLIC_VERIFIED_ONLY
  return { db: null as unknown as import('@/test-utils/fake-swaps-db').FakeSwapsDb }
})

vi.mock('@supabase/supabase-js', () => ({ createClient: () => state.db.service }))
vi.mock('@/lib/swap-log/second-price', () => ({ secondSourceUsdRead: async () => ({ answered: true, usd: 12 }) }))
vi.mock('@/lib/chainlink', () => ({ readErc20Decimals: async () => 18 }))

import { createFakeSwapsDb } from '@/test-utils/fake-swaps-db'

const exitCodeBefore = process.exitCode
afterAll(() => {
  process.exitCode = exitCodeBefore
  vi.restoreAllMocks()
})

describe('the script', () => {
  it('prints the swaps report and then the order executions report, and writes nothing without APPLY=1', async () => {
    const token = `0x${'11'.repeat(20)}`
    const row = { created_at: '2026-12-10T10:00:00.000Z', status: 'confirmed', amount_in: '1000000000000000000', amount_out: '1000000000000000000', amount_in_usd: null }
    const side = { token_in: token, token_in_symbol: 'AAA', token_out: token, token_out_symbol: 'BBB', chain_id: 8453 }
    state.db = createFakeSwapsDb({
      swaps: [{ ...row, ...side, id: 'swap-row', tx_hash: '0xswap', amount_out_usd: null, verified_kind: null, verified_at: null }],
      tables: { order_executions: [{ ...row, id: 'exec-row', tx_hash: '0xexec', orders: { ...side, dca_total: 1, amount_in: row.amount_in } }] },
    })
    const printed: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      printed.push(String(chunk))
      return true
    })

    await import('./backfill-usd')
    await vi.waitFor(() => expect(printed.join('')).toContain('order executions difference:'), { timeout: 4000 })

    const text = printed.join('')
    expect(text).toContain('rows priced: 1')
    expect(text).toContain('| execution id=exec-row |')
    expect(text).toContain('order executions priced: 1')
    expect(text.indexOf('page total today (swaps only')).toBeLessThan(text.indexOf('order executions (DCA'))
    expect(state.db.ops.filter((o) => o.kind === 'update')).toEqual([])
  })
})
