// @vitest-environment node
/**
 * [goal 183, commit 3] confirmSwap on recorded real transactions, with the two price sources stubbed:
 *   - a side the first source (Chainlink) cannot price is priced by the second (DefiLlama, second-price.ts) and stored;
 *   - a side the first source priced never asks the second; a first-source value that is refused is not "fixed" by it;
 *   - both sides priced, by any source: the stored in side never exceeds 3 times the smaller side, with one log line without a wallet;
 *   - an ETH-in router row keeps its own rule; what makes the swap confirmed is untouched.
 * `secondSourceUsd` is replaced for every test file by src/test-utils/setup.ts; here its answers are set per test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.hoisted(() => {
  delete process.env.NEXT_PUBLIC_FEE_COLLECTOR
  process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130'
  process.env.NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR = '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130'
})
vi.mock('@/lib/chainlink', () => ({ computeTokenAmountUsd: vi.fn(async () => null) }))
vi.mock('@/lib/supabase', () => ({ getSupabase: () => null, getSupabaseLogger: () => null, isSupabaseEnabled: () => false }))
vi.mock('@/lib/wallet-activity-server', () => ({ trackWalletAction: vi.fn() }))
vi.mock('@/lib/security-tracker', () => ({ trackLargeTrade: vi.fn(), trackSwapFailed: vi.fn(), trackOracleDeviation: vi.fn(), trackOracleUnavailable: vi.fn() }))

import { computeTokenAmountUsd } from '@/lib/chainlink'
import { getWrappedNative } from '@/lib/chains/registry'
import { A107_RECEIPTS, SWAP_RECEIPTS as R, recordedChainRead, type SwapReceiptFixture } from '@/lib/__fixtures__/swap-receipts'
import { trackLargeTrade, trackOracleDeviation, trackOracleUnavailable } from '@/lib/security-tracker'
import { createFakeSwapsDb, type FakeSwapsDb } from '@/test-utils/fake-swaps-db'
import { computeDashboard } from '@/app/api/analytics/route'
import { confirmSwap } from './confirm'
import { secondSourceUsd } from './second-price'

const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
let db: FakeSwapsDb
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

const senderOf = (receipt: SwapReceiptFixture) => String(receipt.tx.from).toLowerCase()

/** The tokens and amounts the chain read derives for a receipt (a probe confirmation on a scratch database). */
async function derived(receipt: SwapReceiptFixture) {
  const probe = createFakeSwapsDb()
  await confirmSwap({ db: probe.service as never, wallet: senderOf(receipt), txHash: receipt.hash, chainId: receipt.chainId }, { read: recordedChainRead([receipt]).read, trackers: false })
  const row = probe.rows()[0]
  return { tokenIn: row.token_in as string, tokenOut: row.token_out as string, amountIn: row.amount_in as string, amountOut: row.amount_out as string }
}

/** The price token of a side: native is priced as the chain's wrapped native. */
const priced = (chainId: number, token: string) => (token === NATIVE ? getWrappedNative(chainId) : token).toLowerCase()

type Answers = Record<string, number | null>

/** First source: USD by price token (missing = no price). Second source: the same. */
function oracles(first: Answers, second: Answers) {
  // Clears the calls too: the probe confirmation of `derived` must not count as a call the test is about.
  vi.mocked(computeTokenAmountUsd).mockReset()
  vi.mocked(secondSourceUsd).mockReset()
  vi.mocked(computeTokenAmountUsd).mockImplementation(async (token: string) => {
    const usd = first[token.toLowerCase()]
    return usd === undefined || usd === null ? null : { usd, price: 1, decimals: 18 }
  })
  vi.mocked(secondSourceUsd).mockImplementation(async (_chain: number, token: string) => second[token.toLowerCase()] ?? null)
}

async function confirm(receipt: SwapReceiptFixture) {
  const wallet = senderOf(receipt)
  const result = await confirmSwap({ db: db.service as never, wallet, txHash: receipt.hash, chainId: receipt.chainId }, { read: recordedChainRead([receipt]).read })
  expect(result).toEqual({ result: 'verified' })
  expect(db.rows()).toHaveLength(1)
  return { wallet, row: db.rows()[0] }
}

beforeEach(() => {
  db = createFakeSwapsDb()
  for (const fn of [computeTokenAmountUsd, secondSourceUsd, trackLargeTrade, trackOracleDeviation, trackOracleUnavailable]) vi.mocked(fn).mockReset()
  warn.mockClear()
  oracles({}, {})
})

describe('a side the first source cannot price is priced by the second (FeeCollector row, token sold for ETH on Arbitrum)', () => {
  const receipt = R.arbitrumFcTokenToEth

  it('the sold token has no Chainlink price: the second source prices it, by chain and token address; the ETH received is priced by the first', async () => {
    const d = await derived(receipt)
    const weth = priced(42161, d.tokenOut)
    oracles({ [weth]: 100 }, { [d.tokenIn.toLowerCase()]: 250 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ status: 'confirmed', verified_kind: 'fee_collector', amount_in_usd: 250, amount_out_usd: 100 })
    expect(vi.mocked(secondSourceUsd).mock.calls).toEqual([[42161, d.tokenIn, d.amountIn]])
    // Settled: nothing is unavailable any more.
    expect(trackOracleUnavailable).not.toHaveBeenCalled()
  })

  it('native ETH the first source cannot price is asked of the second as the chain\'s wrapped native, never as the placeholder', async () => {
    const d = await derived(receipt)
    expect(d.tokenOut).toBe(NATIVE)
    oracles({ [d.tokenIn.toLowerCase()]: 100 }, { [priced(42161, d.tokenOut)]: 90 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ amount_in_usd: 100, amount_out_usd: 90 })
    expect(vi.mocked(secondSourceUsd).mock.calls).toEqual([[42161, getWrappedNative(42161), d.amountOut]])
  })

  it('both sides priced by the first source: the second is never asked', async () => {
    const d = await derived(receipt)
    oracles({ [d.tokenIn.toLowerCase()]: 100, [priced(42161, d.tokenOut)]: 95 }, { [d.tokenIn.toLowerCase()]: 1, [priced(42161, d.tokenOut)]: 1 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ amount_in_usd: 100, amount_out_usd: 95 })
    expect(secondSourceUsd).not.toHaveBeenCalled()
  })

  it('a first-source value that is refused (1e15 or more) is a refused price, not a missing one: the second source is not asked and the side stays null', async () => {
    const d = await derived(receipt)
    oracles({ [d.tokenIn.toLowerCase()]: 1e15, [priced(42161, d.tokenOut)]: 100 }, { [d.tokenIn.toLowerCase()]: 250 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ amount_in_usd: null, amount_out_usd: 100 })
    expect(secondSourceUsd).not.toHaveBeenCalled()
  })

  it('nobody prices the sold token: it stays null, the row is still confirmed, and the "oracle unavailable" alert still fires', async () => {
    const d = await derived(receipt)
    oracles({ [priced(42161, d.tokenOut)]: 100 }, {})
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ status: 'confirmed', amount_in_usd: null, amount_out_usd: 100 })
    expect(trackOracleUnavailable).toHaveBeenCalledTimes(1)
  })

  it('A126 S-6: a first source that THROWS is a missing price, not a refused one: the second source is asked and its value is stored', async () => {
    const d = await derived(receipt)
    oracles({ [priced(42161, d.tokenOut)]: 100 }, { [d.tokenIn.toLowerCase()]: 250 })
    const answers = vi.mocked(computeTokenAmountUsd).getMockImplementation() as (token: string, amount: string, chainId?: number) => Promise<{ usd: number; price: number; decimals: number } | null>
    vi.mocked(computeTokenAmountUsd).mockImplementation(async (token: string, amount: string, chainId?: number) => {
      if (token.toLowerCase() === d.tokenIn.toLowerCase()) throw new Error('rpc down')
      return answers(token, amount, chainId)
    })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ status: 'confirmed', amount_in_usd: 250, amount_out_usd: 100 })
    expect(vi.mocked(secondSourceUsd).mock.calls).toEqual([[42161, d.tokenIn, d.amountIn]])
  })

  it('a second source that throws is no price: the confirmation still completes', async () => {
    const d = await derived(receipt)
    oracles({ [priced(42161, d.tokenOut)]: 100 }, {})
    vi.mocked(secondSourceUsd).mockRejectedValue(new Error('boom'))
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ status: 'confirmed', amount_in_usd: null, amount_out_usd: 100 })
  })

  it('a second-source value that is not usable (negative, infinite, 1e15) is not stored', async () => {
    const d = await derived(receipt)
    for (const bad of [-1, Number.POSITIVE_INFINITY, 1e15]) {
      db = createFakeSwapsDb()
      oracles({ [priced(42161, d.tokenOut)]: 100 }, { [d.tokenIn.toLowerCase()]: bad })
      const { row } = await confirm(receipt)
      expect(row.amount_in_usd, String(bad)).toBeNull()
    }
  })
})

describe('both sides priced, by any source: the stored in side never exceeds 3 times the smaller side', () => {
  const receipt = R.arbitrumFcTokenToEth

  async function priceBoth(inUsd: number, outUsd: number) {
    const d = await derived(receipt)
    oracles({ [d.tokenIn.toLowerCase()]: inUsd, [priced(42161, d.tokenOut)]: outUsd }, {})
    return confirm(receipt)
  }

  it('the in side 10 times the out side: the smaller one is the trade\'s value; one line says so, with the chain and no wallet or hash', async () => {
    const { wallet, row } = await priceBoth(1000, 100)
    expect(row).toMatchObject({ amount_in_usd: 100, amount_out_usd: 100 })
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('usd_capped_to_smaller_side'))
    expect(lines).toEqual(['[log-swap] usd_capped_to_smaller_side chain=42161'])
    expect(lines[0]).not.toContain(wallet)
    expect(lines[0]).not.toContain(receipt.hash.toLowerCase())
  })

  it('exactly 3 times is allowed (no cap, no line); a cent over is capped', async () => {
    const equal = await priceBoth(300, 100)
    expect(equal.row).toMatchObject({ amount_in_usd: 300, amount_out_usd: 100 })
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('usd_capped'))).toEqual([])
    db = createFakeSwapsDb()
    const over = await priceBoth(300.01, 100)
    expect(over.row).toMatchObject({ amount_in_usd: 100, amount_out_usd: 100 })
  })

  it('the OUT side larger: the in side is already the smaller one and is stored as priced', async () => {
    const { row } = await priceBoth(10, 1000)
    expect(row).toMatchObject({ amount_in_usd: 10, amount_out_usd: 1000 })
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('usd_capped'))).toEqual([])
  })

  it('trackers: CHANGED (goal 183b S-3; was "no large trade, deviation amount 100"): both alerts see the sold side as priced, before the cap', async () => {
    const { wallet } = await priceBoth(60_000, 100)
    expect(vi.mocked(trackLargeTrade).mock.calls).toEqual([[expect.objectContaining({ wallet, amountUsd: 60_000 })]])
    expect(vi.mocked(trackOracleDeviation).mock.calls).toEqual([
      [expect.objectContaining({ wallet, deviation: (60_000 - 100) / 60_000, amountUsd: 60_000, blocked: false })],
    ])
  })

  it('CHANGED (goal 183b; was 100): a second-source SOLD side 10 times the bought side counts 3 times the bought side (300), not the bought value', async () => {
    const d = await derived(receipt)
    oracles({ [priced(42161, d.tokenOut)]: 100 }, { [d.tokenIn.toLowerCase()]: 1000 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ amount_in_usd: 300, amount_out_usd: 100 })
  })
})

describe('goal 183b: a swap counts ONLY by what it sold, decided once when it is stored (the real confirmation path)', () => {
  const receipt = R.arbitrumFcTokenToEth

  /** First and second source answers, by role: `sold` and `bought` are the price token's USD (undefined = no price). */
  async function stored(a: { firstSold?: number; firstBought?: number; secondSold?: number; secondBought?: number }) {
    const d = await derived(receipt)
    const sold = d.tokenIn.toLowerCase()
    const bought = priced(42161, d.tokenOut)
    const first: Answers = {}
    const second: Answers = {}
    if (a.firstSold !== undefined) first[sold] = a.firstSold
    if (a.firstBought !== undefined) first[bought] = a.firstBought
    if (a.secondSold !== undefined) second[sold] = a.secondSold
    if (a.secondBought !== undefined) second[bought] = a.secondBought
    oracles(first, second)
    const { row } = await confirm(receipt)
    return { in: row.amount_in_usd, out: row.amount_out_usd }
  }

  it('S-1, the Auditor\'s attack: what was sold has no price at all, what was bought is worth 13 680 000: the sold value is null, the bought one is kept beside it', async () => {
    expect(await stored({ firstBought: 13_680_000 })).toEqual({ in: null, out: 13_680_000 })
  })

  it('S-1: what was sold is priced 0.004 (stored as 0.00) and what was bought 13 680 000: the stored sold value is 0.00, "no value"', async () => {
    expect(await stored({ firstSold: 0.004, firstBought: 13_680_000 })).toEqual({ in: 0, out: 13_680_000 })
  })

  it('S-1: the bought side priced only by the second source changes nothing for a sold side nobody prices', async () => {
    expect(await stored({ secondBought: 13_680_000 })).toEqual({ in: null, out: 13_680_000 })
  })

  it('first-source sold side with the bought side unpriced: the sold value', async () => {
    expect(await stored({ firstSold: 1000 })).toEqual({ in: 1000, out: null })
  })

  it('second-source sold side with the bought side unpriced: no value', async () => {
    expect(await stored({ secondSold: 250 })).toEqual({ in: null, out: null })
  })

  it('second-source sold side, bought side priced by the first source: the smaller of the sold value and 3 times the bought value', async () => {
    expect(await stored({ secondSold: 250, firstBought: 100 })).toEqual({ in: 250, out: 100 })
  })

  it('CHANGED (goal 183c, R2-1; was { in: 100 000 }): second-source sold side and a first-source bought side above 10 000: the 10 000 ceiling holds', async () => {
    expect(await stored({ secondSold: 100_000, firstBought: 50_000 })).toEqual({ in: 10_000, out: 50_000 })
  })

  it('R2-1, the Auditor\'s row: second-source sold 1e12, first-source bought 13 680 000: stores 10 000, the bought side beside it', async () => {
    expect(await stored({ secondSold: 1e12, firstBought: 13_680_000 })).toEqual({ in: 10_000, out: 13_680_000 })
  })

  it('nothing priced by the first source: the highest one swap adds is 10 000, however large both second-source values are', async () => {
    expect(await stored({ secondSold: 1e12, secondBought: 1e12 })).toEqual({ in: 10_000, out: 1e12 })
    db = createFakeSwapsDb()
    expect(await stored({ secondSold: 8000, secondBought: 4000 })).toEqual({ in: 8000, out: 4000 })
  })

  it('both sides priced by the first source keep the cap: a sold side 10 times the bought side counts the bought value', async () => {
    expect(await stored({ firstSold: 1000, firstBought: 100 })).toEqual({ in: 100, out: 100 })
  })
})

describe('goal 183c, R2-1: the most one swap adds with no first-source SOLD price is 10 000, whoever priced the bought side (confirmation, then the real route)', () => {
  const receipt = R.arbitrumFcTokenToEth

  /** One confirmation on the stubbed sources, then what the page adds for the stored row. */
  async function added(a: { firstSold?: number; firstBought?: number; secondSold?: number; secondBought?: number }) {
    const d = await derived(receipt)
    const sold = d.tokenIn.toLowerCase()
    const bought = priced(42161, d.tokenOut)
    const first: Answers = {}
    const second: Answers = {}
    if (a.firstSold !== undefined) first[sold] = a.firstSold
    if (a.firstBought !== undefined) first[bought] = a.firstBought
    if (a.secondSold !== undefined) second[sold] = a.secondSold
    if (a.secondBought !== undefined) second[bought] = a.secondBought
    oracles(first, second)
    const { row } = await confirm(receipt)
    const dash = computeDashboard([row], [])
    return { row, volume: dash.allTime.totalVolume, fees: dash.allTime.totalFees, unpriced: dash.unpricedTradeCount }
  }

  it('the Auditor\'s row: sold 1e12 by the second source, bought 13 680 000 by the first: stored 10 000, the page adds 10 000 and a fee figure of 10 (was 41 040 000 and 41 040)', async () => {
    const r = await added({ secondSold: 1e12, firstBought: 13_680_000 })
    expect(r.row).toMatchObject({ amount_in_usd: 10_000, amount_out_usd: 13_680_000, fee_collected: true })
    expect(r.volume).toBe(10_000)
    expect(r.fees).toBeCloseTo(10, 10)
    expect(r.unpriced).toBe(0)
  })

  it('the same with the bought side priced by the second source (unchanged): 10 000', async () => {
    const r = await added({ secondSold: 1e12, secondBought: 13_680_000 })
    expect(r.row).toMatchObject({ amount_in_usd: 10_000, amount_out_usd: 13_680_000 })
    expect(r.volume).toBe(10_000)
    expect(r.fees).toBeCloseTo(10, 10)
  })

  it('a first-source sold side is untouched by this change: 5 000 sold with the bought side unpriced adds 5 000; 60 000 sold for 59 000 adds 60 000', async () => {
    expect((await added({ firstSold: 5000 })).volume).toBe(5000)
    db = createFakeSwapsDb()
    expect((await added({ firstSold: 60_000, firstBought: 59_000 })).volume).toBe(60_000)
  })

  it('a second-source sold side under the ceiling still counts as before: 8 000 sold for 50 000 (first source) adds 8 000', async () => {
    expect((await added({ secondSold: 8000, firstBought: 50_000 })).volume).toBe(8000)
  })
})

describe('A126 S-3: the security trackers are fed the sold side as priced, before any cap (thresholds unchanged)', () => {
  const receipt = R.arbitrumFcTokenToEth

  async function run(a: { firstSold?: number; firstBought?: number; secondSold?: number; secondBought?: number }) {
    const d = await derived(receipt)
    const sold = d.tokenIn.toLowerCase()
    const bought = priced(42161, d.tokenOut)
    const first: Answers = {}
    const second: Answers = {}
    if (a.firstSold !== undefined) first[sold] = a.firstSold
    if (a.firstBought !== undefined) first[bought] = a.firstBought
    if (a.secondSold !== undefined) second[sold] = a.secondSold
    if (a.secondBought !== undefined) second[bought] = a.secondBought
    oracles(first, second)
    return confirm(receipt)
  }

  it('a sale of 60 000 that received 15 000 (stored as 15 000, the smaller side) fires large_trade at 60 000, and the deviation event reports 60 000', async () => {
    const { wallet, row } = await run({ firstSold: 60_000, firstBought: 15_000 })
    expect(row).toMatchObject({ amount_in_usd: 15_000, amount_out_usd: 15_000 })
    expect(vi.mocked(trackLargeTrade).mock.calls).toEqual([[expect.objectContaining({ wallet, amountUsd: 60_000 })]])
    expect(vi.mocked(trackOracleDeviation).mock.calls).toEqual([[expect.objectContaining({ wallet, deviation: 0.75, amountUsd: 60_000 })]])
  })

  it('the threshold is unchanged: 49 999.99 sold fires nothing, 50 000 fires', async () => {
    await run({ firstSold: 49_999.99, firstBought: 49_999.99 })
    expect(trackLargeTrade).not.toHaveBeenCalled()
    db = createFakeSwapsDb()
    await run({ firstSold: 50_000, firstBought: 50_000 })
    expect(trackLargeTrade).toHaveBeenCalledTimes(1)
  })

  it('a second-source sold side of 80 000 stored as 300 (3 times the 100 bought, second source) still fires large_trade at 80 000, before the cap', async () => {
    const { row } = await run({ secondSold: 80_000, secondBought: 100 })
    expect(row).toMatchObject({ amount_in_usd: 300 })
    expect(vi.mocked(trackLargeTrade).mock.calls).toEqual([[expect.objectContaining({ amountUsd: 80_000 })]])
  })

  it('a second-source sold side with the bought side unpriced is stored as no value, is still a large trade at its price, and does NOT raise "oracle unavailable" for the sold side it did price', async () => {
    const { row } = await run({ secondSold: 80_000 })
    expect(row).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(vi.mocked(trackLargeTrade).mock.calls).toEqual([[expect.objectContaining({ amountUsd: 80_000 })]])
    // The bought side (ETH) has no price: that is the one the alert names.
    expect(vi.mocked(trackOracleUnavailable).mock.calls).toEqual([[expect.objectContaining({ amountUsd: 80_000, blocked: false })]])
  })

  it('a sold side nobody prices: the monitoring event still reports what it received, as before goal 183 (the page counts 0 for it)', async () => {
    const { row } = await run({ firstBought: 13_680_000 })
    expect(row).toMatchObject({ amount_in_usd: null, amount_out_usd: 13_680_000 })
    expect(vi.mocked(trackLargeTrade).mock.calls).toEqual([[expect.objectContaining({ amountUsd: 13_680_000 })]])
    expect(trackOracleUnavailable).toHaveBeenCalledTimes(1)
  })
})

describe('an ETH-in router row keeps its own rule (ADR-029 8.2 and 9.2), now with the second source for a side the first cannot price', () => {
  const receipt = A107_RECEIPTS.mainnetRouterEthToUsdt
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
  const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7'

  it('USDT priced only by the second source, within a factor of two of the ETH: both stored, the in side as the smaller one; no cap line', async () => {
    oracles({ [WETH]: 10.8 }, { [USDT]: 10.36 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ verified_kind: 'router', token_in: NATIVE, amount_in_usd: 10.36, amount_out_usd: 10.36 })
    expect(vi.mocked(secondSourceUsd).mock.calls).toEqual([[1, USDT, '10357597']])
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('usd_capped'))).toEqual([])
  })

  it('the second source\'s value more than a factor of two away from the ETH: neither side carries USD, as before, and no alert is raised', async () => {
    oracles({ [WETH]: 10.8 }, { [USDT]: 2 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ verified_kind: 'router', amount_in_usd: null, amount_out_usd: null })
    expect(trackLargeTrade).not.toHaveBeenCalled()
    expect(trackOracleDeviation).not.toHaveBeenCalled()
    expect(trackOracleUnavailable).not.toHaveBeenCalled()
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('usd_capped'))).toEqual([])
  })

  it('the first source cannot price the ETH and the second can: the ETH side is asked of the second as WETH, with the chain read\'s own amount', async () => {
    oracles({ [USDT]: 10.36 }, { [WETH]: 10.5 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ amount_in_usd: 10.36, amount_out_usd: 10.36 })
    expect(vi.mocked(secondSourceUsd).mock.calls).toEqual([[1, getWrappedNative(1), '6000000000000000']])
  })
})
