import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FAILED_SOURCE_TTL_MS, failedSources, markSourceFailed, nextFailedSourceExpiry, resetFailedSources, scopeToAvailable, sourcesToAsk, subscribeFailedSources } from './failed-sources'
import type { MetaQuoteResult, NormalizedQuote } from './adapters/types'

const trade = { chainId: 8453, tokenIn: '0xAA', tokenOut: '0xBB', amount: '100', slippage: 0.5 }
const q = (source: NormalizedQuote['source'], toAmount: string): NormalizedQuote => ({ source, toAmount, estimatedGas: 1, gasUsd: 0, routes: [] })
const meta = (...all: NormalizedQuote[]): MetaQuoteResult => ({ best: all[0], all, fetchedAt: 1 })

beforeEach(() => { vi.useFakeTimers(); resetFailedSources() })
afterEach(() => { vi.useRealTimers() })

describe('[goal 199 R2] the failed sources of a trade', () => {
  it('lasts 5 minutes, then the source is available again', () => {
    expect(FAILED_SOURCE_TTL_MS).toBe(300_000)
    markSourceFailed(trade, 'velora')
    vi.advanceTimersByTime(299_999)
    expect([...failedSources(trade)]).toEqual(['velora'])
    vi.advanceTimersByTime(1)
    expect([...failedSources(trade)]).toEqual([])
    expect(nextFailedSourceExpiry(trade)).toBeNull()
  })

  it('is per chain and per direction of the pair, whatever the case of the address', () => {
    markSourceFailed(trade, 'velora')
    expect(failedSources({ ...trade, tokenIn: '0xaa' }).has('velora')).toBe(true)
    expect(failedSources({ ...trade, chainId: 1 }).size).toBe(0)
    expect(failedSources({ ...trade, tokenIn: '0xBB', tokenOut: '0xAA' }).size).toBe(0)
  })

  it('returns the same object until something changes, and tells its subscribers', () => {
    const heard = vi.fn()
    const stop = subscribeFailedSources(heard)
    markSourceFailed(trade, 'velora')
    const first = failedSources(trade)
    expect(failedSources(trade)).toBe(first)
    markSourceFailed(trade, 'kyberswap')
    expect([...failedSources(trade)].sort()).toEqual(['kyberswap', 'velora'])
    expect(heard).toHaveBeenCalledTimes(2)
    stop()
  })

  it('selects the best source that has not failed, and keeps the failed one in the list', () => {
    const m = meta(q('velora', '30'), q('curve', '29'), q('kyberswap', '28'), q('0x', '27'))
    const out = scopeToAvailable(m, new Set(['velora']), 8453)
    expect(out?.best.source).toBe('kyberswap') // curve is quote-only on Base
    expect(out?.all[0]).toBe(out?.best)
    expect(out?.all.map((x) => x.source).sort()).toEqual(['0x', 'curve', 'kyberswap', 'velora'])
  })

  it('leaves the quote untouched when best has not failed, or when nothing else can settle', () => {
    const m = meta(q('velora', '30'), q('kyberswap', '28'))
    expect(scopeToAvailable(m, new Set(['kyberswap']), 8453)).toBe(m)
    expect(scopeToAvailable(m, new Set(['kyberswap', 'velora']), 8453)).toBe(m)
    expect(scopeToAvailable(null, new Set(['velora']), 8453)).toBeNull()
  })

  it('[R2-2] another amount or another slippage starts clean, for one route or for all of them', () => {
    markSourceFailed(trade, 'velora')
    expect(sourcesToAsk(trade, ['velora', 'kyberswap'])).toEqual(['kyberswap'])
    markSourceFailed(trade, 'kyberswap')
    expect(sourcesToAsk(trade, ['velora', 'kyberswap'])).toEqual([])
    for (const other of [{ ...trade, amount: '200' }, { ...trade, slippage: 3 }]) {
      expect(failedSources(other).size).toBe(0)
      expect(nextFailedSourceExpiry(other)).toBeNull()
      expect(sourcesToAsk(other, ['velora', 'kyberswap'])).toEqual(['velora', 'kyberswap'])
    }
  })
})
