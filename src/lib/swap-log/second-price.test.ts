// @vitest-environment node
/**
 * [goal 183, commit 3] secondSourceUsd: the USD of a swap's side by the second source. The module is mocked for every test
 * file by src/test-utils/setup.ts (no test reaches DefiLlama by accident), so the real one is imported here and its two
 * dependencies are handed in.
 */
import { describe, it, expect, vi } from 'vitest'
import type { SecondPriceDeps } from './second-price'

const { secondSourceUsd } = await vi.importActual<typeof import('./second-price')>('./second-price')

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
