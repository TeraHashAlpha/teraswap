/**
 * [SEC-12 / goal 145] resolveTokenDecimals: native 18, the chain's catalog first, else one bounded on-chain read (cached,
 * chain-aware), else null. The request is never an input.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// [goal 145b] The on-chain read is readErc20Decimals (no range check of its own: this module applies 0 to 36).
const mockReadErc20Decimals = vi.fn()
vi.mock('./chainlink', () => ({
  readErc20Decimals: (...args: unknown[]) => mockReadErc20Decimals(...args),
}))

import {
  resolveTokenDecimals,
  noteRequestDecimals,
  _clearTokenDecimalsCache,
  DECIMALS_CACHE_MAX,
  DECIMALS_READ_TIMEOUT_MS,
  DECIMALS_MIN,
  DECIMALS_MAX,
} from './token-decimals'
import { GENERATED_TOKEN_CATALOG } from './chains/token-catalog.generated'

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
const MAINNET_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const NOT_IN_ANY_CATALOG = '0x00000000000000000000000000000000DeaDBeef'

beforeEach(() => {
  _clearTokenDecimalsCache()
  mockReadErc20Decimals.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('resolveTokenDecimals', () => {
  it('native ETH is 18 on every supported chain, with no read', async () => {
    for (const chainId of [1, 8453, 42161]) {
      expect(await resolveTokenDecimals(NATIVE, chainId)).toEqual({ decimals: 18, source: 'native' })
    }
    expect(mockReadErc20Decimals).not.toHaveBeenCalled()
  })

  it('takes every catalog row of the chain from the catalog, with no read', async () => {
    for (const [chain, rows] of Object.entries(GENERATED_TOKEN_CATALOG)) {
      for (const row of rows) {
        const got = await resolveTokenDecimals(row.address, Number(chain))
        expect(got.decimals, `${chain} ${row.symbol}`).toBe(row.address.toLowerCase() === NATIVE.toLowerCase() ? 18 : row.decimals)
      }
    }
    expect(mockReadErc20Decimals).not.toHaveBeenCalled()
  })

  it('is chain-aware: the catalog of the swap chain, else a read on that chain', async () => {
    expect(await resolveTokenDecimals(MAINNET_USDC, 1)).toEqual({ decimals: 6, source: 'catalog' })
    expect(await resolveTokenDecimals(BASE_USDC, 8453)).toEqual({ decimals: 6, source: 'catalog' })
    mockReadErc20Decimals.mockResolvedValueOnce(9)
    expect(await resolveTokenDecimals(BASE_USDC, 42161)).toEqual({ decimals: 9, source: 'chain' })
    expect(mockReadErc20Decimals).toHaveBeenCalledTimes(1)
    expect(mockReadErc20Decimals).toHaveBeenCalledWith(BASE_USDC.toLowerCase(), 42161, expect.any(AbortSignal))
  })

  it('reads a token outside the catalog on-chain once, then serves it from the cache', async () => {
    mockReadErc20Decimals.mockResolvedValue(8)
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)).toEqual({ decimals: 8, source: 'chain' })
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG.toUpperCase().replace('0X', '0x'), 1)).toEqual({ decimals: 8, source: 'chain' })
    expect(mockReadErc20Decimals).toHaveBeenCalledTimes(1)
    // Another chain is another key.
    await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 8453)
    expect(mockReadErc20Decimals).toHaveBeenCalledTimes(2)
  })

  it('[goal 145b] takes an on-chain answer from 0 to 36 (0 is real); anything else is unavailable and is not cached', async () => {
    expect([DECIMALS_MIN, DECIMALS_MAX]).toEqual([0, 36])
    const addr = (i: number) => `0x${(0xd0c000 + i).toString(16).padStart(40, '0')}`
    const answers: Array<[unknown, number | null]> = [[0, 0], [1, 1], [18, 18], [30, 30], [31, 31], [36, 36], [37, null], [255, null], [-1, null], [1.5, null], [Number.NaN, null], ['18', null], [null, null]]
    for (const [i, [answer, expected]] of answers.entries()) {
      mockReadErc20Decimals.mockResolvedValueOnce(answer)
      const got = await resolveTokenDecimals(addr(i), 1)
      expect(got, `on-chain answer ${String(answer)}`).toEqual(expected === null ? { decimals: null, source: 'unavailable' } : { decimals: expected, source: 'chain' })
    }
    // An out-of-range answer was not cached: the next request reads again.
    mockReadErc20Decimals.mockResolvedValueOnce(6)
    expect(await resolveTokenDecimals(addr(6), 1)).toEqual({ decimals: 6, source: 'chain' })
  })

  it('does not cache a failed read', async () => {
    mockReadErc20Decimals.mockResolvedValueOnce(null).mockResolvedValueOnce(12)
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)).toEqual({ decimals: null, source: 'unavailable' })
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)).toEqual({ decimals: 12, source: 'chain' })
  })

  it('a read that rejects or throws is unavailable, never an exception', async () => {
    mockReadErc20Decimals.mockRejectedValueOnce(new Error('rpc down'))
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)).toEqual({ decimals: null, source: 'unavailable' })
    mockReadErc20Decimals.mockImplementationOnce(() => { throw new Error('sync throw') })
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)).toEqual({ decimals: null, source: 'unavailable' })
  })

  it('is bounded in time: a read past the deadline is unavailable', async () => {
    vi.useFakeTimers()
    mockReadErc20Decimals.mockReturnValueOnce(new Promise(() => {}))
    const pending = resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)
    await vi.advanceTimersByTimeAsync(DECIMALS_READ_TIMEOUT_MS + 1)
    expect(await pending).toEqual({ decimals: null, source: 'unavailable' })
  })

  it('[goal 145b S-3] the read is ABORTED at its deadline, not just abandoned: its signal fires at 2.5 s, not before', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    mockReadErc20Decimals.mockImplementationOnce((_addr: string, _chain: number, s?: AbortSignal) => {
      signal = s
      return new Promise(() => {})
    })
    const pending = resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)
    await vi.advanceTimersByTimeAsync(DECIMALS_READ_TIMEOUT_MS - 1)
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal!.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal!.aborted).toBe(true)
    expect(await pending).toEqual({ decimals: null, source: 'unavailable' })
  })

  it('[goal 145b S-3] a read that answers in time is not aborted', async () => {
    let signal: AbortSignal | undefined
    mockReadErc20Decimals.mockImplementationOnce(async (_addr: string, _chain: number, s?: AbortSignal) => {
      signal = s
      return 8
    })
    expect(await resolveTokenDecimals(NOT_IN_ANY_CATALOG, 1)).toEqual({ decimals: 8, source: 'chain' })
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal!.aborted).toBe(false)
  })

  it('is bounded in size: the oldest read leaves when the cache is full', async () => {
    mockReadErc20Decimals.mockResolvedValue(18)
    const addr = (i: number) => `0x${i.toString(16).padStart(40, '0')}`
    for (let i = 1; i <= DECIMALS_CACHE_MAX + 1; i++) await resolveTokenDecimals(addr(i), 1)
    expect(mockReadErc20Decimals).toHaveBeenCalledTimes(DECIMALS_CACHE_MAX + 1)
    await resolveTokenDecimals(addr(DECIMALS_CACHE_MAX + 1), 1) // newest: cached
    expect(mockReadErc20Decimals).toHaveBeenCalledTimes(DECIMALS_CACHE_MAX + 1)
    await resolveTokenDecimals(addr(1), 1) // oldest: evicted, read again
    expect(mockReadErc20Decimals).toHaveBeenCalledTimes(DECIMALS_CACHE_MAX + 2)
  })
})

describe('noteRequestDecimals', () => {
  it('logs a disagreeing request value without the value, and stays quiet when it agrees or is absent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    noteRequestDecimals('src', 27, { decimals: 6, source: 'catalog' }, 1)
    expect(warn).toHaveBeenCalledTimes(1)
    const line = String(warn.mock.calls[0][0])
    expect(line).toContain('[SEC-12]')
    expect(line).not.toContain('27')
    noteRequestDecimals('dst', 6, { decimals: 6, source: 'catalog' }, 1)
    noteRequestDecimals('dst', undefined, { decimals: 6, source: 'catalog' }, 1)
    noteRequestDecimals('dst', null, { decimals: null, source: 'unavailable' }, 1)
    expect(warn).toHaveBeenCalledTimes(1)
    noteRequestDecimals('dst', 23, { decimals: null, source: 'unavailable' }, 999)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[1][0])).not.toMatch(/23|999/)
  })
})
