import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('@/lib/kv', () => ({ kv: { get: async () => null, set: async () => 'OK' } }))

import { getCircuitBreaker, resetAllCircuitBreakers } from './adapters/circuit-breaker'
import type { MetaQuoteResult, NormalizedQuote } from './adapters/types'
import { leaveOutOpenSources } from './open-breaker'

const q = (source: NormalizedQuote['source'], toAmount: string): NormalizedQuote => ({ source, toAmount, estimatedGas: 1, gasUsd: 0, routes: [] })
const all = [q('velora', '2'), q('kyberswap', '1')]
const meta: MetaQuoteResult = { best: all[0], all, fetchedAt: 1 }
const open = (source: string) => { for (let i = 0; i < 3; i++) getCircuitBreaker(`${source}:8453`).onFailure(new Error('400')) }

beforeEach(() => {
  resetAllCircuitBreakers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

it('[goal 199 R2-4] one open: left out. Every one open: the quote as it was, never an empty one', async () => {
  open('velora')
  expect(await leaveOutOpenSources(meta, 8453)).toMatchObject({ best: all[1], all: [all[1]] })
  open('kyberswap')
  expect(await leaveOutOpenSources(meta, 8453)).toEqual(meta)
})
