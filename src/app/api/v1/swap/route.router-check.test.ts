/**
 * [goal 174] /api/v1/swap refuses a swap target that is not the source's own router, through the REAL route handler.
 *
 * v1 has no chain field and builds only on CHAIN_ID (owner 2026-12-15): the new server check and v1's existing router check
 * (validateRouterAddress in buildFeeCollectorTx) both use it. Only the vendor's answer (fetchSwapFromSource), the API-key
 * lookup, the circuit breaker and the DefiLlama / Chainlink prices are stubbed; the router table, SC-04 and R1 are real.
 * For every source v1 can build on CHAIN_ID (executable and fee-collectable):
 *   (a) a router on no list -> 400; (b) another source's router on the list -> 400; (c) the right router with the recipient
 *   changed -> R1's 400, as today; (d) `tx.to` missing or malformed -> 400; control: its own router -> 200.
 * And a body that says chainId 8453 is checked on chain 1: the source's Base router is refused there.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { encodeFunctionData, getAddress, keccak256, toHex, parseAbi } from 'viem'

let answer: { source: string; toAmount: string; estimatedGas: number; gasUsd: number; routes: string[]; tx?: Record<string, unknown> }
let fetched = 0
vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  verifyApiKey: async () => ({
    ok: true, keyId: 'fixture-key-id', keyName: 'test', tier: 'free' as const,
    rateLimitHeaders: { 'X-RateLimit-Limit': '10', 'X-RateLimit-Remaining': '9', 'X-RateLimit-Reset': '1700000060' },
  }),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, fetchSwapFromSource: async () => { fetched++; return JSON.parse(JSON.stringify(answer)) } }
})
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/defillama', () => ({
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  fetchDefiLlamaPrice: async () => ({ price: 1, confidence: 0.99 }),
  validateSwapPrice: async () => null,
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: async () => null,
  fetchErc20Decimals: async () => null,
  readErc20Decimals: async () => null,
}))

import { POST } from './route'
import { ROUTER_WHITELIST_BY_CHAIN, getRouterWhitelist } from '@/lib/chains/routers'
import { ADAPTER_REGISTRY } from '@/lib/adapters'
import { CHAIN_ID, DISABLED_SOURCES, FEE_COLLECTOR_ADDRESS, FEE_INCOMPATIBLE_SOURCES } from '@/lib/constants'
import { isExecutableSource } from '@/lib/executable-sources'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'

const ROUTER_ERROR = 'Swap target is not the router for this source'
const R1_ERROR = 'Swap calldata recipient does not match the requested recipient.'
const derived = (label: string) => getAddress(`0x${keccak256(toHex(label)).slice(-40)}`)
const SENDER = derived('goal 174: the wallet that asks for the swap')
const ATTACKER = derived('goal 174: a recipient that is not the wallet')
const NO_LIST_ROUTER = derived('goal 174: a router on no list')

const token = (symbol: string) => GENERATED_TOKEN_CATALOG[CHAIN_ID].find((r) => r.symbol === symbol)!.address
const primary = (source: string, chainId: number = CHAIN_ID) => ROUTER_WHITELIST_BY_CHAIN[chainId][source]
const v1Sources = () => ADAPTER_REGISTRY.map((a) => a.name)
  .filter((s) => !DISABLED_SOURCES[s] && isExecutableSource(s, CHAIN_ID) && !FEE_INCOMPATIBLE_SOURCES.includes(s))
function otherSourcesRouter(source: string): string {
  const mine = primary(source).toLowerCase()
  return Object.entries(ROUTER_WHITELIST_BY_CHAIN[CHAIN_ID]).find(([s, a]) => s !== source && a.toLowerCase() !== mine)![1]
}
const EXACT_INPUT_SINGLE = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
])
const calldata = (recipient: string) => encodeFunctionData({
  abi: EXACT_INPUT_SINGLE,
  functionName: 'exactInputSingle',
  args: [{
    tokenIn: getAddress(token('WETH')), tokenOut: getAddress(token('USDC')), fee: 500, recipient: getAddress(recipient),
    amountIn: 10n ** 18n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }],
})

async function swap(source: string, tx: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  answer = { source, toAmount: '1000000', estimatedGas: 150000, gasUsd: 1, routes: ['WETH → USDC'], tx }
  const body = { tokenIn: token('WETH'), tokenOut: token('USDC'), amount: '1000000000000000000', sender: SENDER, source, ...extra }
  const res = await POST(new NextRequest('http://localhost/api/v1/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'tsk_test' }, body: JSON.stringify(body),
  }))
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}
const tx = (to: unknown, recipient: string = SENDER) => ({ to, data: calldata(recipient), value: '0', gas: 180000 })

let warn: { mock: { calls: unknown[][] } }
beforeEach(() => {
  fetched = 0
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('[goal 174] /api/v1/swap: the fixtures (controls)', () => {
  it('v1 builds on chain 1 only, for these sources; 0x and CoW are refused before any adapter call', async () => {
    expect(CHAIN_ID).toBe(1)
    expect(v1Sources()).toEqual(['1inch', 'velora', 'kyberswap', 'uniswapv3'])
    for (const s of ['0x', 'cowswap']) {
      const r = await swap(s, tx(primary(s)))
      expect(r.status).toBe(400)
      expect(String(r.body.error)).toContain('cannot route through FeeCollector')
    }
    expect(fetched).toBe(0)
    expect(getRouterWhitelist(1)).not.toContain(NO_LIST_ROUTER.toLowerCase())
  })
})

describe('[goal 174] /api/v1/swap on chain 1', () => {
  for (const source of v1Sources()) {
    it(`${source}: its own router answers 200, wrapped in the FeeCollector (control)`, async () => {
      const r = await swap(source, tx(primary(source)))
      expect(r.status).toBe(200)
      expect((r.body.tx as { to: string }).to).toBe(FEE_COLLECTOR_ADDRESS)
      expect((r.body.meta as { router: string }).router).toBe(primary(source))
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('[ROUTER]'))).toEqual([])
    })

    it(`${source}: (a) a router on no list is refused: 400, the router error, one warn line`, async () => {
      const r = await swap(source, tx(NO_LIST_ROUTER))
      expect(r).toEqual({ status: 400, body: { error: ROUTER_ERROR, source, chainId: 1 } })
      const lines = warn.mock.calls.filter((c) => String(c[0]).includes('[ROUTER]')).map((c) => String(c[0]))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(NO_LIST_ROUTER)
    })

    it(`${source}: (b) another source's router on the chain's list is refused: 400, the router error`, async () => {
      const other = otherSourcesRouter(source)
      expect(getRouterWhitelist(1)).toContain(other.toLowerCase())
      expect(await swap(source, tx(other))).toEqual({ status: 400, body: { error: ROUTER_ERROR, source, chainId: 1 } })
    })

    it(`${source}: (c) its own router with the recipient changed is still refused by R1, as today`, async () => {
      expect(await swap(source, tx(primary(source), ATTACKER))).toEqual({ status: 400, body: { error: R1_ERROR } })
    })

    it(`${source}: (d) a missing or malformed tx.to is refused: 400, the router error`, async () => {
      const good = primary(source)
      const { to: _omit, ...missing } = tx(good)
      const bad: Array<[string, Record<string, unknown>]> = [
        ['missing', missing], ['null', tx(null)], ['empty', tx('')], ['a number', tx(42)], ['short', tx(good.slice(0, 40))],
        ['long', tx(`${good}00`)], ['no 0x', tx(good.slice(2))], ['not hex', tx(`0x${'g'.repeat(40)}`)],
      ]
      for (const [why, t] of bad) {
        expect(await swap(source, t), `${source}: tx.to ${why}`).toEqual({ status: 400, body: { error: ROUTER_ERROR, source, chainId: 1 } })
      }
    })
  }

  it('the router check runs first: a wrong router answers the router error even when the selector or the recipient is wrong too', async () => {
    const unknownSelector = `${keccak256(toHex('goal 174: no such function')).slice(0, 10)}${'00'.repeat(64)}`
    const wrong = otherSourcesRouter('1inch')
    expect(await swap('1inch', { to: wrong, data: unknownSelector, value: '0', gas: 180000 }))
      .toEqual({ status: 400, body: { error: ROUTER_ERROR, source: '1inch', chainId: 1 } })
    expect(await swap('1inch', tx(wrong, ATTACKER))).toEqual({ status: 400, body: { error: ROUTER_ERROR, source: '1inch', chainId: 1 } })
    // Control: with the right router, the same calldata gets today's answers.
    expect((await swap('1inch', { to: primary('1inch'), data: unknownSelector, value: '0', gas: 180000 })).body.error).toBe('Unknown swap function selector')
    expect((await swap('1inch', tx(primary('1inch'), ATTACKER))).body.error).toBe(R1_ERROR)
  })

  it('a body that says chainId 8453 is checked on chain 1: the source\'s Base router is refused, its mainnet router is not', async () => {
    const baseRouter = primary('uniswapv3', 8453)
    expect(baseRouter.toLowerCase()).not.toBe(primary('uniswapv3', 1).toLowerCase())
    expect(await swap('uniswapv3', tx(baseRouter), { chainId: 8453 }))
      .toEqual({ status: 400, body: { error: ROUTER_ERROR, source: 'uniswapv3', chainId: 1 } })
    const ok = await swap('uniswapv3', tx(primary('uniswapv3', 1)), { chainId: 8453 })
    expect(ok.status).toBe(200)
    expect((ok.body.meta as { chainId: number }).chainId).toBe(1)
  })
})
