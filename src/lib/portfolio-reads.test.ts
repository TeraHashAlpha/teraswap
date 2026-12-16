// @vitest-environment node
/**
 * [fix/portfolio-limits-and-message, goal 171] The Portfolio page's shared read of /api/portfolio/tokens: one read per wallet and chain,
 * a good answer kept for 60 s, a failed one not kept, the page's own timer always asking, and nothing sent while a 429 says to wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PORTFOLIO_KEEP_MS, _resetPortfolioReads, discoveryWaitUntil, peekDiscovery, readDiscovery, waitSecondsOf } from './portfolio-reads'

const WALLET = '0x1111111111111111111111111111111111111111'
const TOKEN = { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: null, balance: '5000000', isDefault: true }

const NOW = Date.parse('2026-12-15T10:00:00Z')
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

let fetchMock: ReturnType<typeof vi.fn>
const urls = () => fetchMock.mock.calls.map((c) => String(c[0]))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  _resetPortfolioReads()
  fetchMock = vi.fn(async () => json(200, { tokens: [TOKEN], truncated: false }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('waitSecondsOf: how long the route asked the client to wait', () => {
  const res = (headers: Record<string, string>) => new Response('{}', { status: 429, headers })

  it('reads X-RateLimit-Reset as milliseconds since the epoch, against the server\'s own Date', () => {
    // The visitor's clock is an hour fast; the server's Date says 10:00:00, the window ends 41 s later.
    const wrongNow = NOW + 3_600_000
    expect(waitSecondsOf(res({ 'X-RateLimit-Reset': String(NOW + 41_000), Date: new Date(NOW).toUTCString() }), wrongNow)).toBe(41)
  })
  it('rounds up, and is never less than 1', () => {
    expect(waitSecondsOf(res({ 'X-RateLimit-Reset': String(NOW + 40_100) }), NOW)).toBe(41)
    expect(waitSecondsOf(res({ 'X-RateLimit-Reset': String(NOW - 5_000) }), NOW)).toBe(1)
  })
  it('understands a reset in seconds', () => {
    expect(waitSecondsOf(res({ 'X-RateLimit-Reset': String(Math.floor(NOW / 1000) + 30) }), NOW)).toBe(30)
  })
  it('asks for the whole window when the header is missing or unreadable', () => {
    expect(waitSecondsOf(res({}), NOW)).toBe(60)
    expect(waitSecondsOf(res({ 'X-RateLimit-Reset': 'soon' }), NOW)).toBe(60)
  })
})

describe('readDiscovery: one read per wallet and chain, kept for 60 s', () => {
  it('answers a second ask under 60 s old from the kept read, with no request', async () => {
    const first = await readDiscovery(WALLET, 1)
    vi.setSystemTime(NOW + PORTFOLIO_KEEP_MS - 1)
    const second = await readDiscovery(WALLET, 1)
    expect(urls()).toHaveLength(1)
    expect(second).toBe(first)
    expect(first).toMatchObject({ kind: 'ok', tokens: [TOKEN], truncated: false })
  })

  it('asks again once the answer is 60 s old', async () => {
    await readDiscovery(WALLET, 1)
    vi.setSystemTime(NOW + PORTFOLIO_KEEP_MS)
    await readDiscovery(WALLET, 1)
    expect(urls()).toHaveLength(2)
  })

  it('keeps one answer per wallet and chain, the wallet in any case', async () => {
    await readDiscovery(WALLET, 1)
    await readDiscovery(WALLET.toUpperCase().replace('0X', '0x'), 1)
    expect(urls()).toHaveLength(1)
    await readDiscovery(WALLET, 8453)
    await readDiscovery('0x2222222222222222222222222222222222222222', 1)
    expect(urls()).toHaveLength(3)
    expect(urls()[1]).toContain('chainId=8453')
  })

  it('a chain switched away from and back inside the minute is not asked again', async () => {
    for (const chain of [1, 42161, 8453, 1]) await readDiscovery(WALLET, chain)
    expect(urls()).toHaveLength(3)
    expect(peekDiscovery(WALLET, 1)).toMatchObject({ kind: 'ok' })
  })

  it('two asks while one read is on its way share it', async () => {
    const [a, b] = await Promise.all([readDiscovery(WALLET, 1), readDiscovery(WALLET, 1, { fresh: true })])
    expect(urls()).toHaveLength(1)
    expect(a).toBe(b)
  })

  it('the page\'s own timer (fresh) asks even when an answer is kept, so it never skips a tick', async () => {
    await readDiscovery(WALLET, 1)
    vi.setSystemTime(NOW + 59_000)
    await readDiscovery(WALLET, 1, { fresh: true })
    expect(urls()).toHaveLength(2)
  })

  it('does not keep a failed read: the next ask goes out', async () => {
    fetchMock.mockResolvedValueOnce(json(502, { error: 'down' }))
    expect(await readDiscovery(WALLET, 1)).toEqual({ kind: 'failed', status: 502, waitSeconds: null })
    expect(peekDiscovery(WALLET, 1)).toBeNull()
    expect(await readDiscovery(WALLET, 1)).toMatchObject({ kind: 'ok' })
    expect(urls()).toHaveLength(2)
  })

  it('a network failure is a failed read, and never rejects', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await readDiscovery(WALLET, 1)).toEqual({ kind: 'failed', status: null, waitSeconds: null })
  })

  it('keeps a 503 (discovery not configured) for 60 s as well', async () => {
    fetchMock.mockResolvedValueOnce(json(503, { error: 'unavailable' }))
    expect(await readDiscovery(WALLET, 1)).toMatchObject({ kind: 'unavailable' })
    await readDiscovery(WALLET, 1)
    expect(urls()).toHaveLength(1)
  })
})

describe('a 429 says when to ask again', () => {
  const refuse = () => json(429, { error: 'Rate limit exceeded. Try again in a minute.' }, { 'X-RateLimit-Reset': String(NOW + 41_000), 'X-RateLimit-Remaining': '0' })

  it('carries the wait, and nothing more is sent until it has passed (fresh or not)', async () => {
    fetchMock.mockResolvedValueOnce(refuse())
    expect(await readDiscovery(WALLET, 1)).toEqual({ kind: 'failed', status: 429, waitSeconds: 41 })
    expect(discoveryWaitUntil()).toBe(NOW + 41_000)

    vi.setSystemTime(NOW + 10_000)
    expect(await readDiscovery(WALLET, 1)).toEqual({ kind: 'failed', status: 429, waitSeconds: 31 })
    expect(await readDiscovery(WALLET, 8453, { fresh: true })).toEqual({ kind: 'failed', status: 429, waitSeconds: 31 })
    expect(urls()).toHaveLength(1)

    vi.setSystemTime(NOW + 41_000)
    expect(await readDiscovery(WALLET, 1)).toMatchObject({ kind: 'ok' })
    expect(urls()).toHaveLength(2)
  })

  it('still hands out a good answer kept before the refusal', async () => {
    await readDiscovery(WALLET, 1)
    fetchMock.mockResolvedValueOnce(refuse())
    await readDiscovery(WALLET, 8453)
    expect(await readDiscovery(WALLET, 1)).toMatchObject({ kind: 'ok' })
    expect(urls()).toHaveLength(2)
  })
})

describe('a request that never answers ends at 20 s [goal 176]', () => {
  /** Like the browser's `fetch`: it ends only when the caller's signal aborts it. */
  const hung = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
    })
  const FAILED = { kind: 'failed', status: null, waitSeconds: null }
  /** What the read came to so far: undefined while it is still out. */
  const track = (read: Promise<unknown>) => {
    const seen: { answer?: unknown } = {}
    void read.then((answer) => { seen.answer = answer })
    return seen
  }

  it('is a failed read at 20 s, not before; it is not kept, and the next ask sends a new request', async () => {
    fetchMock.mockImplementationOnce(hung)
    const seen = track(readDiscovery(WALLET, 1))
    await vi.advanceTimersByTimeAsync(19_999)
    expect(seen.answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(seen.answer).toEqual(FAILED)
    expect(peekDiscovery(WALLET, 1)).toBeNull()
    expect(await readDiscovery(WALLET, 1)).toMatchObject({ kind: 'ok' })
    expect(urls()).toHaveLength(2)
  })

  it('the limit covers the body too: headers in time and a body that never ends fail the same way', async () => {
    fetchMock.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => hung(_url, init),
    }))
    const seen = track(readDiscovery(WALLET, 1))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(seen.answer).toEqual(FAILED)
  })

  it('an answer at 19 s is served, and leaves no timer behind', async () => {
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(json(200, { tokens: [TOKEN], truncated: false })), 19_000)))
    const seen = track(readDiscovery(WALLET, 1))
    await vi.advanceTimersByTimeAsync(19_000)
    expect(seen.answer).toMatchObject({ kind: 'ok', tokens: [TOKEN] })
    expect(vi.getTimerCount()).toBe(0)
  })
})
