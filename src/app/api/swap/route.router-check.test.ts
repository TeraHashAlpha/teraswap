/**
 * [goal 174] /api/swap refuses a swap target that is not the source's own router, through the REAL route handler.
 *
 * Only the vendor's answer (fetchSwapFromSource) and the route's infrastructure (circuit breaker, rate limit, chain
 * activation, sequencer, RPC client, DefiLlama and Chainlink prices) are stubbed. The router table, the selector check (SC-04)
 * and the recipient check (R1) are real. For every executable source on chains 1, 8453 and 42161:
 *   (a) a router on no list                                  -> 400, the router error;
 *   (b) a router on the chain's list that belongs to another source -> 400, the router error;
 *   (c) the right router with the recipient changed          -> 400, R1's error, as today;
 *   (d) `tx.to` missing or malformed                         -> 400, the router error;
 * plus the control: the source's own router (any letter case) answers 200 with the vendor's tx untouched.
 * And one request on Base whose router is only on the mainnet list -> 400.
 *
 * Every address is read from the tables or derived (keccak of a label); none is typed by hand.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { encodeFunctionData, getAddress, keccak256, toHex, parseAbi } from 'viem'

let answer: { toAmount: string; tx?: Record<string, unknown> } = { toAmount: '0' }
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, fetchSwapFromSource: async () => JSON.parse(JSON.stringify(answer)) }
})
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 41, resetAt: 1_800_000_000_000 }),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))
vi.mock('@/lib/chains/activation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chains/activation')>()),
  getChainStatus: () => 'active',
}))
vi.mock('@/lib/chains/sequencer-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/sequencer-check')>()
  return { ...actual, isSequencerUp: async () => true }
})
vi.mock('@/lib/chains/clients', () => ({ getPublicClientForChain: () => ({}) }))
// Both sides priced at 1 USD by DefiLlama, no deviation verdict, no Chainlink leg: a small, priced trade (no 409, no 422).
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
import { ROUTER_WHITELIST } from '@/lib/api'
import { ADAPTER_REGISTRY } from '@/lib/adapters'
import { DISABLED_SOURCES } from '@/lib/constants'
import { isExecutableSource } from '@/lib/executable-sources'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'

const CHAINS = [1, 8453, 42161] as const
const ROUTER_ERROR = 'Swap target is not the router for this source'
const R1_ERROR = 'Swap calldata recipient does not match your wallet. Possible API compromise.'

/** A 20-byte address derived from a label (keccak256, last 20 bytes), checksummed. */
const derived = (label: string) => getAddress(`0x${keccak256(toHex(label)).slice(-40)}`)
const FROM = derived('goal 174: the wallet that asks for the swap')
const ATTACKER = derived('goal 174: a recipient that is not the wallet')
const NO_LIST_ROUTER = derived('goal 174: a router on no list')

const executableSources = (chainId: number) =>
  ADAPTER_REGISTRY.map((a) => a.name).filter((s) => !DISABLED_SOURCES[s] && isExecutableSource(s, chainId))
const primary = (source: string, chainId: number) => ROUTER_WHITELIST_BY_CHAIN[chainId][source]
/** Another source's primary on the same chain, at a different address, on that chain's list. */
function otherSourcesRouter(source: string, chainId: number): { owner: string; address: string } {
  const mine = primary(source, chainId).toLowerCase()
  const [owner, address] = Object.entries(ROUTER_WHITELIST_BY_CHAIN[chainId]).find(([s, a]) => s !== source && a.toLowerCase() !== mine)!
  return { owner, address }
}
function token(chainId: number, symbol: string): string {
  const row = GENERATED_TOKEN_CATALOG[chainId].find((r) => r.symbol === symbol)
  if (!row) throw new Error(`${symbol} not in the ${chainId} catalog`)
  return row.address
}

const EXACT_INPUT_SINGLE = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
])
/** Router calldata whose recipient R1 decodes (Uniswap SwapRouter02 exactInputSingle, a known SC-04 selector). */
function calldata(chainId: number, recipient: string): `0x${string}` {
  return encodeFunctionData({
    abi: EXACT_INPUT_SINGLE,
    functionName: 'exactInputSingle',
    args: [{
      tokenIn: getAddress(token(chainId, 'WETH')), tokenOut: getAddress(token(chainId, 'USDC')), fee: 500,
      recipient: getAddress(recipient), amountIn: 10n ** 18n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }],
  })
}

async function swap(source: string, chainId: number, tx: Record<string, unknown> | undefined) {
  answer = { toAmount: '1000000', ...(tx ? { tx } : {}) }
  const body = { source, src: token(chainId, 'WETH'), dst: token(chainId, 'USDC'), amount: '1000000000000000000', from: FROM, slippage: 0.5, chainId }
  const res = await POST(new NextRequest('http://localhost/api/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}
const honestTx = (source: string, chainId: number, to: unknown = primary(source, chainId)) =>
  ({ to, data: calldata(chainId, FROM), value: '0' })

let warn: { mock: { calls: unknown[][] } }
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('[goal 174] the fixtures are what they claim (controls)', () => {
  it('the executable sources per chain', () => {
    expect(executableSources(1)).toEqual(['1inch', '0x', 'velora', 'kyberswap', 'cowswap', 'uniswapv3'])
    expect(executableSources(8453)).toEqual(['1inch', '0x', 'velora', 'kyberswap', 'cowswap', 'uniswapv3'])
    expect(executableSources(42161)).toEqual(['1inch', '0x', 'velora', 'kyberswap', 'cowswap', 'uniswapv3', 'sushiswap', 'curve'])
  })
  it('the no-list router is on no list; each "other source" router is on its chain list and is not the source\'s', () => {
    expect(NO_LIST_ROUTER).toHaveLength(42)
    for (const c of CHAINS) expect(getRouterWhitelist(c)).not.toContain(NO_LIST_ROUTER.toLowerCase())
    expect([...ROUTER_WHITELIST].map((a) => a.toLowerCase())).not.toContain(NO_LIST_ROUTER.toLowerCase())
    for (const c of CHAINS) {
      for (const s of executableSources(c)) {
        const other = otherSourcesRouter(s, c)
        expect(getRouterWhitelist(c)).toContain(other.address.toLowerCase())
        expect(other.address.toLowerCase()).not.toBe(primary(s, c).toLowerCase())
        expect(getRouterWhitelist(c)).toContain(primary(s, c).toLowerCase())
      }
    }
  })
})

for (const chainId of CHAINS) {
  describe(`[goal 174] /api/swap on chain ${chainId}`, () => {
    for (const source of executableSources(chainId)) {
      it(`${source}: its own router answers 200 with the vendor's tx untouched, in any letter case (control)`, async () => {
        for (const to of [primary(source, chainId), primary(source, chainId).toLowerCase(), getAddress(primary(source, chainId))]) {
          const tx = honestTx(source, chainId, to)
          const r = await swap(source, chainId, tx)
          expect(r.status, `${source} ${to}`).toBe(200)
          expect(r.body.tx).toEqual(tx)
        }
        expect(warn.mock.calls.filter((c) => String(c[0]).includes('[ROUTER]'))).toEqual([])
      })

      it(`${source}: (a) a router on no list is refused: 400, the router error, one warn line, no address in the body`, async () => {
        const r = await swap(source, chainId, honestTx(source, chainId, NO_LIST_ROUTER))
        expect(r).toEqual({ status: 400, body: { error: ROUTER_ERROR, source, chainId } })
        const lines = warn.mock.calls.filter((c) => String(c[0]).includes('[ROUTER]')).map((c) => String(c[0]))
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain(source)
        expect(lines[0]).toContain(String(chainId))
        expect(lines[0]).toContain(NO_LIST_ROUTER)
      })

      it(`${source}: (b) another source's router on this chain's list is refused: 400, the router error`, async () => {
        const other = otherSourcesRouter(source, chainId)
        const r = await swap(source, chainId, honestTx(source, chainId, other.address))
        expect(r, `${source} given ${other.owner}'s router`).toEqual({ status: 400, body: { error: ROUTER_ERROR, source, chainId } })
      })

      it(`${source}: (c) its own router with the recipient changed is still refused by R1, as today`, async () => {
        const r = await swap(source, chainId, { to: primary(source, chainId), data: calldata(chainId, ATTACKER), value: '0' })
        expect(r).toEqual({ status: 400, body: { error: R1_ERROR } })
      })

      it(`${source}: (d) a missing or malformed tx.to is refused: 400, the router error`, async () => {
        const good = primary(source, chainId)
        const bad: Array<[string, Record<string, unknown>]> = [
          ['missing', { data: calldata(chainId, FROM), value: '0' }],
          ['null', honestTx(source, chainId, null)],
          ['empty', honestTx(source, chainId, '')],
          ['a number', honestTx(source, chainId, 42)],
          ['an object', honestTx(source, chainId, { address: good })],
          ['short', honestTx(source, chainId, good.slice(0, 40))],
          ['long', honestTx(source, chainId, `${good}00`)],
          ['no 0x', honestTx(source, chainId, good.slice(2))],
          ['not hex', honestTx(source, chainId, `0x${'g'.repeat(40)}`)],
          ['padded', honestTx(source, chainId, ` ${good}`)],
        ]
        for (const [why, tx] of bad) {
          const r = await swap(source, chainId, tx)
          expect(r, `${source}: tx.to ${why}`).toEqual({ status: 400, body: { error: ROUTER_ERROR, source, chainId } })
        }
      })
    }
  })
}

describe('[goal 174] /api/swap: the chain of the request decides', () => {
  it('a request on Base whose router is only on the mainnet list is refused (400, the router error)', async () => {
    const mainnetOnly = getRouterWhitelist(1).find((a) => !getRouterWhitelist(8453).includes(a))!
    expect(mainnetOnly).toHaveLength(42)
    expect(getRouterWhitelist(1)).toContain(mainnetOnly)
    expect(getRouterWhitelist(8453)).not.toContain(mainnetOnly)
    const r = await swap('1inch', 8453, honestTx('1inch', 8453, mainnetOnly))
    expect(r).toEqual({ status: 400, body: { error: ROUTER_ERROR, source: '1inch', chainId: 8453 } })
  })

  it("a source's router on another chain is refused on this one (uniswapv3's Base router, asked on mainnet)", async () => {
    const baseRouter = primary('uniswapv3', 8453)
    expect(baseRouter.toLowerCase()).not.toBe(primary('uniswapv3', 1).toLowerCase())
    const r = await swap('uniswapv3', 1, honestTx('uniswapv3', 1, baseRouter))
    expect(r).toEqual({ status: 400, body: { error: ROUTER_ERROR, source: 'uniswapv3', chainId: 1 } })
  })

  it('the router check runs first: a wrong router answers the router error even when the selector or the recipient is wrong too', async () => {
    const unknownSelector = `${keccak256(toHex('goal 174: no such function')).slice(0, 10)}${'00'.repeat(64)}`
    for (const chainId of CHAINS) {
      const wrong = otherSourcesRouter('1inch', chainId).address
      expect(await swap('1inch', chainId, { to: wrong, data: unknownSelector, value: '0' }))
        .toEqual({ status: 400, body: { error: ROUTER_ERROR, source: '1inch', chainId } })
      expect(await swap('1inch', chainId, { to: wrong, data: calldata(chainId, ATTACKER), value: '0' }))
        .toEqual({ status: 400, body: { error: ROUTER_ERROR, source: '1inch', chainId } })
    }
    // Control: with the right router, the same calldata gets today's answers.
    expect((await swap('1inch', 1, { to: primary('1inch', 1), data: unknownSelector, value: '0' })).body.error).toBe('Unknown swap function selector')
    expect((await swap('1inch', 1, { to: primary('1inch', 1), data: calldata(1, ATTACKER), value: '0' })).body.error).toBe(R1_ERROR)
  })

  it('an answer without a transaction is not checked (CoW, signature-only): 200 as today', async () => {
    const r = await swap('cowswap', 1, undefined)
    expect(r).toEqual({ status: 200, body: { toAmount: '1000000' } })
  })
})
