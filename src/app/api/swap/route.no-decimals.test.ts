/**
 * [goal 145b / A116 S-1] /api/swap when the server has NO decimals for a side: the Auditor's five scenarios, end to end through the
 * real price check (swap-checks.ts, token-decimals.ts, chainlink.ts, defillama.ts). Only the transport is stubbed: DefiLlama's
 * price API, and the JSON-RPC node, which answers the off-catalog token's decimals() as each scenario says and refuses every
 * other eth_call (so the server's Chainlink leg prices nothing and DefiLlama is the reference). Requests carry TRUTHFUL decimals.
 *
 * The rule (owner's answer 2026-12-04, FEEDBACK round 2): a side that has a reference price but no server decimals cannot be
 * valued, so its size is unknown and taken as above 10,000 USD: 422 ORACLE_UNAVAILABLE, whatever `unpricedAck` says. An
 * on-chain 0 is a real answer (bounds 0 to 36), so that token is priced and its deviation checked.
 *
 * Every test here fails on 2e10c6c6 (round 1), where a side without decimals went to the oracle-error branch, which refuses only
 * above 10,000 USD of the side it could value: each of these swaps came back executable (or 409 where it is now 422).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { encodeFunctionResult, parseAbi } from 'viem'

vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 1 }),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))
const swapAnswer = { toAmount: '0' }
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  // [goal 174] CHANGED FIXTURE: THE SEEDED `tx.to` WAS 1INCH V5 (0x1111111254EE…0582), A LEGACY ENTRY OF THE MAINNET LIST THAT NO
  // HONEST 1INCH QUOTE RETURNS TODAY AND THE SERVER NOW REFUSES FOR 1INCH; IT IS NOW 1INCH'S PRIMARY ROUTER, READ FROM THE TABLE.
  const { ROUTER_WHITELIST_BY_CHAIN } = await import('@/lib/chains/routers')
  return {
    ...actual,
    usesFeeCollector: () => true,
    fetchSwapFromSource: async () => ({
      toAmount: swapAnswer.toAmount,
      tx: { to: ROUTER_WHITELIST_BY_CHAIN[1]['1inch'], data: '0x12aa3caf00', value: '0' },
    }),
  }
})
vi.mock('@/lib/swap-selectors', () => ({ isKnownSwapSelector: () => true, getSelector: (d: string) => d.slice(0, 10) }))
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => ({ valid: true, extracted: null, implicitRecipient: true }),
  validateCallDataRecipientAsync: async () => ({ valid: true, extracted: null, implicitRecipient: true }),
}))
vi.mock('@/lib/chains/activation', () => ({ getChainStatus: () => 'active' }))
vi.mock('@/lib/chains/sequencer-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/sequencer-check')>()
  return { ...actual, isSequencerUp: async () => true }
})

import { POST } from './route'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'
import { getChainlinkFeed, resolveFeed } from '@/lib/chains/chainlink-feeds'

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' // catalog 6, DefiLlama 1 USD
const FROM = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
/** A mainnet catalog token with no Chainlink feed (and, below, no DefiLlama price): its decimals are known, its price is not. */
const UNPRICED = GENERATED_TOKEN_CATALOG[1].find((r) =>
  r.address.toLowerCase() !== NATIVE.toLowerCase() && !getChainlinkFeed(r.address, 1) && !resolveFeed(r.address, 1))!
/** A fresh off-catalog address per scenario, so neither the decimals cache nor DefiLlama's cache carries over. */
let offN = 0
const offCatalog = () => `0x00000000000000000000000000000000dEC${(++offN).toString(16).padStart(5, '0')}`

type DecimalsAnswer = { kind: 'value'; value: number } | { kind: 'rpc-error' } | { kind: 'slow'; value: number; ms: number }
const node: { decimals: Record<string, DecimalsAnswer>; llama: Record<string, number> } = { decimals: {}, llama: {} }
const DECIMALS_SELECTOR = '0x313ce567'
const ERC20 = parseAbi(['function decimals() view returns (uint8)'])

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

beforeEach(() => {
  node.decimals = {}
  node.llama = { [USDC.toLowerCase()]: 1 }
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { body?: string; signal?: AbortSignal }) => {
    const u = String(url)
    if (u.startsWith('https://coins.llama.fi/prices/current/')) {
      const key = u.slice('https://coins.llama.fi/prices/current/'.length)
      const token = key.split(':')[1]
      const price = node.llama[token]
      return jsonResponse({ coins: price == null ? {} : { [key]: { price, symbol: 'T', timestamp: 1, confidence: 0.99 } } })
    }
    const body = JSON.parse(String(init?.body ?? '{}'))
    const to = String(body.params?.[0]?.to ?? '').toLowerCase()
    const data = String(body.params?.[0]?.data ?? '')
    const answer = node.decimals[to]
    if (body.method !== 'eth_call' || data !== DECIMALS_SELECTOR || !answer) {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted' } })
    }
    if (answer.kind === 'rpc-error') return { ok: false, status: 503, json: async () => ({}) }
    const result = encodeFunctionResult({ abi: ERC20, functionName: 'decimals', result: answer.value })
    if (answer.kind === 'value') return jsonResponse({ jsonrpc: '2.0', id: body.id, result })
    // A slow node: answers after `ms`, unless the caller aborts first (as fetch does).
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse({ jsonrpc: '2.0', id: body.id, result })), answer.ms)
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')) })
    })
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function post(body: Record<string, unknown>) {
  return POST(new NextRequest('http://localhost/api/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
}
async function answer(body: Record<string, unknown>, toAmount: string) {
  swapAnswer.toAmount = toAmount
  const res = await post(body)
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}
/** Drive fake timers until the request settles (the slow-node scenario). */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false
  void p.then(() => { done = true }, () => { done = true })
  for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(100)
  return p
}
const ORACLE_UNAVAILABLE = { status: 422, code: 'ORACLE_UNAVAILABLE', blocked: true }
const pick = (r: { status: number; body: Record<string, unknown> }) => ({ status: r.status, code: r.body.code, blocked: r.body.blocked })

describe('/api/swap, a side with a price but no server decimals is refused (S-1, the Auditor\'s five scenarios)', () => {
  it('1. RPC error on decimals() at 5,000 USD: 422 ORACLE_UNAVAILABLE, with or without unpricedAck (2e10c6c6: 200)', async () => {
    const OFF = offCatalog()
    node.llama[OFF.toLowerCase()] = 2
    node.decimals[OFF.toLowerCase()] = { kind: 'rpc-error' }
    // 2,500 tokens x 2 USD = 5,000 USD in; 4,990 USDC out (a fair quote).
    const req = { source: '1inch', src: OFF, dst: USDC, amount: (2_500n * 10n ** 18n).toString(), from: FROM, srcDecimals: 18, dstDecimals: 6 }
    expect(pick(await answer(req, '4990000000'))).toEqual(ORACLE_UNAVAILABLE)
    expect(pick(await answer({ ...req, unpricedAck: true }, '4990000000'))).toEqual(ORACLE_UNAVAILABLE)
  })

  it('2. decimals() returns 0: the token is priced and its deviation checked (30% of fair: 422 PRICE_GUARD; fair: 200 with the deviation)', async () => {
    const OFF = offCatalog()
    node.llama[OFF.toLowerCase()] = 100
    node.decimals[OFF.toLowerCase()] = { kind: 'value', value: 0 }
    // 50 whole tokens (0 decimals) x 100 USD = 5,000 USD in.
    const req = { source: '1inch', src: OFF, dst: USDC, amount: '50', from: FROM, srcDecimals: 0, dstDecimals: 6 }
    const bad = await answer(req, '1500000000') // 1,500 USDC: 70% below fair
    expect(pick(bad)).toEqual({ status: 422, code: 'PRICE_GUARD', blocked: true })
    expect(bad.body.deviation as number).toBeCloseTo(-0.7, 6)
    const fair = await answer(req, '4990000000')
    expect(fair.status).toBe(200)
    expect(fair.body.oracleDeviation as number).toBeCloseTo(-0.002, 6)
  })

  it('3. a node answering decimals() in 3 s, at 5,000 USD: past the 2.5 s deadline, 422 ORACLE_UNAVAILABLE (2e10c6c6: 200)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const OFF = offCatalog()
    node.llama[OFF.toLowerCase()] = 2
    node.decimals[OFF.toLowerCase()] = { kind: 'slow', value: 18, ms: 3_000 }
    swapAnswer.toAmount = '4990000000'
    const res = await settle(post({ source: '1inch', src: OFF, dst: USDC, amount: (2_500n * 10n ** 18n).toString(), from: FROM, srcDecimals: 18, dstDecimals: 6 }))
    const body = await res.json() as Record<string, unknown>
    expect({ status: res.status, code: body.code, blocked: body.blocked }).toEqual(ORACLE_UNAVAILABLE)
  })

  it('4. a 30,000 USD input with a quote at 30% of fair is never valued from the output alone: 422, with or without unpricedAck (2e10c6c6: 200)', async () => {
    const OFF = offCatalog()
    node.llama[OFF.toLowerCase()] = 3
    node.decimals[OFF.toLowerCase()] = { kind: 'rpc-error' }
    // 10,000 tokens x 3 USD = 30,000 USD in; 9,000 USDC out (30% of fair, under 10,000 USD on its own).
    const req = { source: '1inch', src: OFF, dst: USDC, amount: (10_000n * 10n ** 18n).toString(), from: FROM, srcDecimals: 18, dstDecimals: 6 }
    expect(pick(await answer(req, '9000000000'))).toEqual(ORACLE_UNAVAILABLE)
    expect(pick(await answer({ ...req, unpricedAck: true }, '9000000000'))).toEqual(ORACLE_UNAVAILABLE)
  })

  it('5. RPC error at 50,000 USD into an unpriced token: 422 ORACLE_UNAVAILABLE, and unpricedAck does not open it (2e10c6c6: 409, then 200 with the ack)', async () => {
    const OFF = offCatalog()
    node.llama[OFF.toLowerCase()] = 5
    node.decimals[OFF.toLowerCase()] = { kind: 'rpc-error' }
    expect(node.llama[UNPRICED.address.toLowerCase()]).toBeUndefined()
    // 10,000 tokens x 5 USD = 50,000 USD in; the output has decimals (catalog) but no price on either source.
    const req = { source: '1inch', src: OFF, dst: UNPRICED.address, amount: (10_000n * 10n ** 18n).toString(), from: FROM, srcDecimals: 18, dstDecimals: UNPRICED.decimals }
    expect(pick(await answer(req, '123456789'))).toEqual(ORACLE_UNAVAILABLE)
    expect(pick(await answer({ ...req, unpricedAck: true }, '123456789'))).toEqual(ORACLE_UNAVAILABLE)
  })
})
