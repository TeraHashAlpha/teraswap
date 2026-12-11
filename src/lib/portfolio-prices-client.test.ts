/**
 * [fix/dca-position-prices-one-read] The shared browser read of /api/portfolio/prices: batching, the 60 s memory, joining a request in
 * flight, and which tokens ride along. What the DCA cards do with it, v1 and v2: position-prices-one-read.test.tsx.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PORTFOLIO_PRICES_MAX_TOKENS, _resetPortfolioPricesClient, readPairPrices, watchPrices } from './portfolio-prices-client'

const BASE = 8453
const ARB = 42161
const t = (k: number) => `0x${(0xd00000 + k).toString(16).padStart(40, '0')}`
const T0 = Date.UTC(2026, 11, 11, 12)

interface Call { chainId: number; tokens: string[] }
let calls: Call[] = []
/** What the next answers are: a price per token number (chain-dependent), or a failure. */
let status = 200
let unpriced = new Set<string>()
const price = (chainId: number, a: string) => parseInt(a.slice(-5), 16) + chainId / 100_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  _resetPortfolioPricesClient()
  calls = []
  status = 200
  unpriced = new Set()
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    const url = new URL(input, 'http://localhost')
    const call = { chainId: Number(url.searchParams.get('chainId')), tokens: (url.searchParams.get('tokens') ?? '').split(',') }
    calls.push(call)
    const s = status
    return new Promise<Response>((resolve) => setTimeout(() => resolve(
      s === 200
        ? Response.json({ prices: Object.fromEntries(call.tokens.filter((a) => !unpriced.has(a)).map((a) => [a, price(call.chainId, a)])) })
        : Response.json({ error: 'x' }, { status: s }),
    ), 100))
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const answered = async <T,>(p: Promise<T>) => {
  await vi.advanceTimersByTimeAsync(100)
  return p
}
const pair = (a: number, b: number, chainId = BASE) => ({ in: price(chainId, t(a)), out: price(chainId, t(b)) })

describe('one request', () => {
  it('asks of the same tick go out together, each distinct address once, lower-cased', async () => {
    const all = Promise.all([readPairPrices(BASE, t(0), t(1)), readPairPrices(BASE, t(0), t(2)), readPairPrices(BASE, t(0).toUpperCase().replace('0X', '0x'), t(1))])
    expect(calls).toHaveLength(0) // collected until the tick ends
    expect(await answered(all)).toEqual([pair(0, 1), pair(0, 2), pair(0, 1)])
    expect(calls).toEqual([{ chainId: BASE, tokens: [t(0), t(1), t(2)] }])
  })

  it('one request per chain: the same address on two chains keeps two prices', async () => {
    const got = await answered(Promise.all([readPairPrices(BASE, t(0), t(1)), readPairPrices(ARB, t(0), t(1))]))
    expect(got).toEqual([pair(0, 1, BASE), pair(0, 1, ARB)])
    expect(got[0]).not.toEqual(got[1])
    expect(calls.map((c) => c.chainId)).toEqual([BASE, ARB])
  })

  it('a caller that asks while the request is in flight joins it; only a token nobody asked for goes out', async () => {
    const first = readPairPrices(BASE, t(0), t(1))
    await vi.advanceTimersByTimeAsync(50)
    const joined = readPairPrices(BASE, t(1), t(0))
    const partly = readPairPrices(BASE, t(0), t(9))
    await vi.advanceTimersByTimeAsync(100)
    expect(await Promise.all([first, joined, partly])).toEqual([pair(0, 1), pair(1, 0), pair(0, 9)])
    expect(calls.map((c) => c.tokens)).toEqual([[t(0), t(1)], [t(9)]])
  })
})

describe('the route\'s cap', () => {
  it.each([[100, [100]], [102, [100, 2]], [150, [100, 50]], [250, [100, 100, 50]]])('%i distinct tokens in one tick: batches of %j', async (n, sizes) => {
    const asks = Array.from({ length: n / 2 }, (_, i) => readPairPrices(BASE, t(2 * i), t(2 * i + 1)))
    const got = await answered(Promise.all(asks))
    expect(calls.map((c) => c.tokens.length)).toEqual(sizes)
    expect(new Set(calls.flatMap((c) => c.tokens)).size).toBe(n)
    expect(got).toEqual(asks.map((_, i) => pair(2 * i, 2 * i + 1))) // a pair split over two batches still gets both
  })

  it('the constant is the cap the route enforces', () => {
    const route = readFileSync(join(__dirname, '../app/api/portfolio/prices/route.ts'), 'utf8')
    const cap = /const MAX_TOKENS_PER_REQUEST = (\d+)\n/.exec(route)
    expect(cap).not.toBeNull()
    expect(PORTFOLIO_PRICES_MAX_TOKENS).toBe(Number(cap![1]))
    expect(route).toContain('if (raw.length > MAX_TOKENS_PER_REQUEST)')
  })
})

describe('tokens the page is watching ride along', () => {
  it('the first ask takes every watched token of its chain, so a card that asks later costs nothing', async () => {
    watchPrices(BASE, [t(0), t(1)])
    watchPrices(BASE, [t(0), t(2)])
    watchPrices(ARB, [t(5)])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(0) // watching alone asks nothing
    await answered(readPairPrices(BASE, t(0), t(1)))
    expect(calls).toEqual([{ chainId: BASE, tokens: [t(0), t(1), t(2)] }])
    expect(await readPairPrices(BASE, t(0), t(2))).toEqual(pair(0, 2))
    expect(calls).toHaveLength(1)
  })

  it('they only fill the room left: never over the cap, never a request of their own', async () => {
    watchPrices(BASE, Array.from({ length: 150 }, (_, i) => t(i)))
    await answered(readPairPrices(BASE, t(148), t(149)))
    expect(calls).toHaveLength(1)
    expect(calls[0].tokens).toHaveLength(100)
    expect(calls[0].tokens).toEqual(expect.arrayContaining([t(148), t(149)]))
  })

  it('a token is let go when its last watcher leaves', async () => {
    const a = watchPrices(BASE, [t(7), t(8)])
    const b = watchPrices(BASE, [t(8)])
    a()
    a() // a second call changes nothing
    await answered(readPairPrices(BASE, t(0), t(1)))
    expect(calls[0].tokens).toEqual([t(0), t(1), t(8)])
    b()
    vi.setSystemTime(T0 + 3_600_000)
    await answered(readPairPrices(BASE, t(0), t(1)))
    expect(calls[1].tokens).toEqual([t(0), t(1)])
  })
})

describe('the 60 s memory', () => {
  it('an answer is kept for 60 s, then asked again', async () => {
    await answered(readPairPrices(BASE, t(0), t(1)))
    await vi.advanceTimersByTimeAsync(59_999)
    expect(await readPairPrices(BASE, t(0), t(1))).toEqual(pair(0, 1))
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await answered(readPairPrices(BASE, t(0), t(1)))
    expect(calls).toHaveLength(2)
  })

  it('"no price" is an answer too: null, and not asked again inside 60 s', async () => {
    unpriced.add(t(1))
    expect(await answered(readPairPrices(BASE, t(0), t(1)))).toEqual({ in: price(BASE, t(0)), out: null })
    expect(await readPairPrices(BASE, t(0), t(1))).toEqual({ in: price(BASE, t(0)), out: null })
    expect(calls).toHaveLength(1)
  })

  it.each([[429], [500]])('a %i gives no answer (null) to every caller, and is not asked again before 60 s', async (s) => {
    status = s
    expect(await answered(Promise.all([readPairPrices(BASE, t(0), t(1)), readPairPrices(BASE, t(0), t(2))]))).toEqual([null, null])
    status = 200
    await vi.advanceTimersByTimeAsync(59_999)
    expect(await readPairPrices(BASE, t(0), t(1))).toBeNull()
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await answered(readPairPrices(BASE, t(0), t(1)))).toEqual(pair(0, 1))
    expect(calls).toHaveLength(2)
  })

  it('one side without an answer: the pair has none, never half a pair', async () => {
    await answered(readPairPrices(BASE, t(0), t(1)))
    status = 500
    expect(await answered(readPairPrices(BASE, t(0), t(2)))).toBeNull()
    expect(calls[1].tokens).toEqual([t(2)])
  })

  it('a request that never comes back blocks nobody for longer than 60 s', async () => {
    const real = fetch
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    void readPairPrices(BASE, t(0), t(1))
    await vi.advanceTimersByTimeAsync(59_999)
    vi.stubGlobal('fetch', real)
    void readPairPrices(BASE, t(0), t(1))
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(0) // still waiting for the first one
    await vi.advanceTimersByTimeAsync(1)
    expect(await answered(readPairPrices(BASE, t(0), t(1)))).toEqual(pair(0, 1))
    expect(calls).toHaveLength(1)
  })

  it('a clock set back does not freeze the memory', async () => {
    await answered(readPairPrices(BASE, t(0), t(1)))
    vi.setSystemTime(T0 - 3_600_000)
    await answered(readPairPrices(BASE, t(0), t(1)))
    expect(calls).toHaveLength(2)
  })
})

describe('addresses the route would refuse', () => {
  it.each([['0x1234'], [''], ['0xzz'.padEnd(42, 'z')], [`${t(1)}00`], ['a,b']])('%j is never sent, and has no answer', async (bad) => {
    watchPrices(BASE, [bad, t(3)])
    const got = await answered(Promise.all([readPairPrices(BASE, t(0), t(1)), readPairPrices(BASE, t(0), bad), readPairPrices(BASE, bad, t(0))]))
    expect(got).toEqual([pair(0, 1), null, null])
    expect(calls).toEqual([{ chainId: BASE, tokens: [t(0), t(1), t(3)] }])
  })

  it('a pair with nothing valid in it sends nothing', async () => {
    expect(await readPairPrices(BASE, '0x1', '0x2')).toBeNull()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(0)
  })
})
