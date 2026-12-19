// @vitest-environment node
/**
 * [goal 183, commit 3] secondSourceUsd: the USD of a swap's side by the second source. The module is mocked for every test
 * file by src/test-utils/setup.ts (no test reaches DefiLlama by accident), so the real one is imported here and its two
 * dependencies are handed in.
 */
import { describe, it, expect, vi } from 'vitest'
import type { SecondPriceDeps, SecondPriceReadDeps } from './second-price'

const { secondSourceUsd, secondSourceUsdRead } = await vi.importActual<typeof import('./second-price')>('./second-price')

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' // gitleaks:allow — public USDC ERC-20 address, not a secret
const coin = (over: Record<string, unknown> = {}) => ({ price: 1.0002, timestamp: 1, confidence: 0.99, decimals: 6, ...over })

function deps(over: Partial<{ coin: unknown; decimals: unknown }> = {}): SecondPriceDeps & { calls: Array<unknown[]> } {
  const calls: Array<unknown[]> = []
  return {
    calls,
    coin: vi.fn(async (...args: unknown[]) => {
      calls.push(['coin', ...args])
      return ('coin' in over ? over.coin : coin()) as never
    }),
    decimals: vi.fn(async (...args: unknown[]) => {
      calls.push(['decimals', ...args])
      return ('decimals' in over ? over.decimals : 6) as never
    }),
  }
}

describe('secondSourceUsd', () => {
  it('amount over 10^decimals times the price: 250.5 USDC at 1.0002', async () => {
    const d = deps()
    const usd = await secondSourceUsd(1, USDC, '250500000', undefined, d)
    expect(usd).toBeCloseTo(250.5 * 1.0002, 8)
  })

  it('asks the chain\'s slug (not the id) by the address, and the chain\'s own decimals; a time is passed through', async () => {
    const d = deps()
    await secondSourceUsd(8453, USDC, '1000000', 1_700_000_000, d)
    expect(d.calls).toContainEqual(['coin', USDC, 'base', 1_700_000_000])
    expect(d.calls).toContainEqual(['decimals', USDC, 8453])
    const e = deps()
    await secondSourceUsd(1, USDC, '1000000', undefined, e)
    expect(e.calls).toContainEqual(['coin', USDC, 'ethereum', undefined])
  })

  it('precision: an 18-decimal amount of 10 000 000 tokens keeps its integer part exactly', async () => {
    const d = deps({ coin: coin({ price: 2, decimals: 18 }), decimals: 18 })
    expect(await secondSourceUsd(1, USDC, '10000000000000000000000000', undefined, d)).toBe(20_000_000)
  })

  it('no price from the second source: null', async () => {
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: null }))).toBeNull()
  })

  it('decimals the chain cannot give, or out of 1 to 30: null (no guess)', async () => {
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ decimals: null }))).toBeNull()
    // The answer states no decimals here, so only the range check can refuse them.
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: coin({ decimals: null }), decimals: 0 }))).toBeNull()
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: coin({ decimals: null }), decimals: 31 }))).toBeNull()
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: coin({ decimals: null }), decimals: 30 }))).not.toBeNull()
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: coin({ decimals: null }), decimals: 1 }))).not.toBeNull()
  })

  it('an answer that states decimals different from the chain\'s: null; the same decimals, or none stated: priced', async () => {
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: coin({ decimals: 18 }) }))).toBeNull()
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ coin: coin({ decimals: null }) }))).not.toBeNull()
  })

  it('an address that is not 40 hex digits, or an amount that is not a plain non-negative integer: null, and nothing is asked', async () => {
    const d = deps()
    expect(await secondSourceUsd(1, '0x123', '1000000', undefined, d)).toBeNull()
    expect(await secondSourceUsd(1, `${USDC}00`, '1000000', undefined, d)).toBeNull()
    expect(await secondSourceUsd(1, USDC, '-1', undefined, d)).toBeNull()
    expect(await secondSourceUsd(1, USDC, '1.5', undefined, d)).toBeNull()
    expect(await secondSourceUsd(1, USDC, '', undefined, d)).toBeNull()
    expect(await secondSourceUsd(1, USDC, '1'.repeat(79), undefined, d)).toBeNull()
    expect(d.calls).toEqual([])
  })

  it('a chain the registry does not know: null, and nothing is asked', async () => {
    const d = deps()
    expect(await secondSourceUsd(999_999, USDC, '1000000', undefined, d)).toBeNull()
    expect(d.calls).toEqual([])
  })

  it('a dependency that throws: null, never a throw', async () => {
    const d: SecondPriceDeps = { coin: async () => { throw new Error('x') }, decimals: async () => 6 }
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, d)).toBeNull()
  })

  it('a zero amount is worth 0 (priced, not missing)', async () => {
    expect(await secondSourceUsd(1, USDC, '0', undefined, deps())).toBe(0)
  })
})

// [goal 186, commit 1] secondSourceUsdRead: a FAILED read is not "no price".
const answeredCoin = (over: Record<string, unknown> = {}) => ({ answered: true as const, price: coin(over) })

function readDeps(over: Partial<{ coin: unknown; decimals: unknown }> = {}): SecondPriceReadDeps & { calls: Array<unknown[]> } {
  const calls: Array<unknown[]> = []
  return {
    calls,
    coin: vi.fn(async (...args: unknown[]) => {
      calls.push(['coin', ...args])
      return ('coin' in over ? over.coin : answeredCoin()) as never
    }),
    decimals: vi.fn(async (...args: unknown[]) => {
      calls.push(['decimals', ...args])
      return ('decimals' in over ? over.decimals : 6) as never
    }),
  }
}

describe('[goal 186, commit 1] secondSourceUsdRead: a failed read is not "no price"', () => {
  it('both reads answered: the same USD as secondSourceUsd, as an answer', async () => {
    const read = await secondSourceUsdRead(1, USDC, '250500000', undefined, readDeps())
    expect(read.answered).toBe(true)
    expect((read as { usd: number }).usd).toBeCloseTo(250.5 * 1.0002, 8)
    expect((read as { usd: number }).usd).toBe(await secondSourceUsd(1, USDC, '250500000', undefined, deps()))
  })

  it('the price read FAILED (answered: false) is a failed read; the price source ANSWERED with none is an answered "no price"', async () => {
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: { answered: false } }))).toEqual({ answered: false })
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: { answered: true, price: null } }))).toEqual({ answered: true, usd: null })
  })

  it('the chain\'s decimals() read FAILED (null: no RPC_URL_1 and a public endpoint that did not answer) is a failed read, not "no price"', async () => {
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ decimals: null }))).toEqual({ answered: false })
    // The old function says null for the very same input: this is the difference the script needs.
    expect(await secondSourceUsd(1, USDC, '1000000', undefined, deps({ decimals: null }))).toBeNull()
  })

  it('decimals the chain ANSWERED but outside 1 to 30, or that the price answer disagrees with: answered, no price (the refusals of secondSourceUsd)', async () => {
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: answeredCoin({ decimals: null }), decimals: 0 }))).toEqual({ answered: true, usd: null })
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: answeredCoin({ decimals: null }), decimals: 31 }))).toEqual({ answered: true, usd: null })
    expect((await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: answeredCoin({ decimals: null }), decimals: 30 }))).answered).toBe(true)
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: answeredCoin({ decimals: 18 }) }))).toEqual({ answered: true, usd: null })
  })

  it('a failed read wins over an answered "no price" on the other read (nothing is known), and a dependency that throws is a failed read', async () => {
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, readDeps({ coin: { answered: true, price: null }, decimals: null }))).toEqual({ answered: false })
    const throws: SecondPriceReadDeps = { coin: async () => { throw new Error('SECRET-ERROR-TEXT') }, decimals: async () => 6 }
    expect(await secondSourceUsdRead(1, USDC, '1000000', undefined, throws)).toEqual({ answered: false })
  })

  it('a malformed address or amount, or a chain the registry does not know, asks nothing and is not a failed read', async () => {
    const d = readDeps()
    expect(await secondSourceUsdRead(1, '0x123', '1000000', undefined, d)).toEqual({ answered: true, usd: null })
    expect(await secondSourceUsdRead(1, USDC, '1.5', undefined, d)).toEqual({ answered: true, usd: null })
    expect(await secondSourceUsdRead(999_999, USDC, '1000000', undefined, d)).toEqual({ answered: true, usd: null })
    expect(d.calls).toEqual([])
  })

  it('asks the chain\'s slug by the address and the chain\'s decimals; the time is passed through', async () => {
    const d = readDeps()
    await secondSourceUsdRead(8453, USDC, '1000000', 1_700_000_000, d)
    expect(d.calls).toContainEqual(['coin', USDC, 'base', 1_700_000_000])
    expect(d.calls).toContainEqual(['decimals', USDC, 8453])
  })
})
