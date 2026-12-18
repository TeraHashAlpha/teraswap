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
vi.mock('@/lib/wallet-activity-server', () => ({ trackWalletAction: vi.fn() }))
vi.mock('@/lib/security-tracker', () => ({ trackLargeTrade: vi.fn(), trackSwapFailed: vi.fn(), trackOracleDeviation: vi.fn(), trackOracleUnavailable: vi.fn() }))

import { computeTokenAmountUsd } from '@/lib/chainlink'
import { getWrappedNative } from '@/lib/chains/registry'
import { A107_RECEIPTS, SWAP_RECEIPTS as R, recordedChainRead, type SwapReceiptFixture } from '@/lib/__fixtures__/swap-receipts'
import { trackLargeTrade, trackOracleDeviation, trackOracleUnavailable } from '@/lib/security-tracker'
import { createFakeSwapsDb, type FakeSwapsDb } from '@/test-utils/fake-swaps-db'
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

  it('trackers: the large-trade alert sees the stored (capped) value; the deviation alert sees the two values as priced, before the cap', async () => {
    const { wallet } = await priceBoth(60_000, 100)
    expect(trackLargeTrade).not.toHaveBeenCalled()
    expect(vi.mocked(trackOracleDeviation).mock.calls).toEqual([
      [expect.objectContaining({ wallet, deviation: (60_000 - 100) / 60_000, amountUsd: 100, blocked: false })],
    ])
  })

  it('a priced second-source side is held to the same rule as a Chainlink one (10 times the other side: capped)', async () => {
    const d = await derived(receipt)
    oracles({ [priced(42161, d.tokenOut)]: 100 }, { [d.tokenIn.toLowerCase()]: 1000 })
    const { row } = await confirm(receipt)
    expect(row).toMatchObject({ amount_in_usd: 100, amount_out_usd: 100 })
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
