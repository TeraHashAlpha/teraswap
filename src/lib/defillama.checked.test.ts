// @vitest-environment node
/**
 * [goal 183, commit 3] The strict DefiLlama read behind the second price of a swap's side: every clause of the acceptance
 * rule has a case that fails without it. Recorded-shape answers, no network: fetch is a stub.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  SECOND_SOURCE_MAX_AGE_SEC,
  SECOND_SOURCE_MIN_CONFIDENCE,
  acceptDefiLlamaCoin,
  fetchDefiLlamaPriceChecked,
  fetchDefiLlamaPriceCheckedRead,
} from './defillama'

const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' // gitleaks:allow — public USDC ERC-20 address, not a secret
const OTHER = '0xdac17f958d2ee523a2206206994597c13d831ec7' // gitleaks:allow — public USDT ERC-20 address, not a secret
const NOW = 1_800_000_000

const coin = (over: Record<string, unknown> = {}) => ({ decimals: 6, symbol: 'USDC', price: 1.0002, timestamp: NOW - 60, confidence: 0.99, ...over })
const answer = (key: string, over: Record<string, unknown> = {}) => ({ coins: { [key]: coin(over) } })
const key = `ethereum:${TOKEN}`

describe('acceptDefiLlamaCoin: what counts as a price for a swap\'s side', () => {
  it('a good answer is accepted, with its own decimals', () => {
    expect(acceptDefiLlamaCoin(answer(key), 'ethereum', TOKEN, NOW)).toEqual({ price: 1.0002, timestamp: NOW - 60, confidence: 0.99, decimals: 6 })
  })

  it('the thresholds are the goal\'s: confidence 0.9 and 1 hour', () => {
    expect(SECOND_SOURCE_MIN_CONFIDENCE).toBe(0.9)
    expect(SECOND_SOURCE_MAX_AGE_SEC).toBe(3600)
  })

  it('the key is compared whole and case-insensitively: the checksummed key of the answer matches the lowercase request', () => {
    expect(acceptDefiLlamaCoin(answer(`ethereum:${TOKEN}`), 'ethereum', TOKEN.toLowerCase(), NOW)).not.toBeNull()
    expect(acceptDefiLlamaCoin(answer(`ETHEREUM:${TOKEN.toLowerCase()}`), 'ethereum', TOKEN, NOW)).not.toBeNull()
  })

  it('an answer for ANOTHER address, or the same address on ANOTHER chain, is refused', () => {
    expect(acceptDefiLlamaCoin(answer(`ethereum:${OTHER}`), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(`base:${TOKEN}`), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(`coingecko:usd-coin`), 'ethereum', TOKEN, NOW)).toBeNull()
  })

  it('two keys that are the same address in different case are ambiguous: refused (exactly one)', () => {
    const json = { coins: { [`ethereum:${TOKEN}`]: coin(), [`ethereum:${TOKEN.toLowerCase()}`]: coin({ price: 50 }) } }
    expect(acceptDefiLlamaCoin(json, 'ethereum', TOKEN, NOW)).toBeNull()
  })

  it('confidence: 0.9 passes, just under fails, missing fails (never defaulted), above 1 fails, text fails', () => {
    expect(acceptDefiLlamaCoin(answer(key, { confidence: 0.9 }), 'ethereum', TOKEN, NOW)).not.toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { confidence: 0.8999 }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { confidence: 0.5 }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { confidence: undefined }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { confidence: 1.5 }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { confidence: '0.99' }), 'ethereum', TOKEN, NOW)).toBeNull()
  })

  it('timestamp: exactly 1 hour old passes, one second older fails, missing fails (never "now"), text fails', () => {
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: NOW - 3600 }), 'ethereum', TOKEN, NOW)).not.toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: NOW - 3601 }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: undefined }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: String(NOW) }), 'ethereum', TOKEN, NOW)).toBeNull()
  })

  it('a current read does not accept a timestamp more than 5 minutes ahead of our clock; a historical one accepts the same hour either side', () => {
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: NOW + 300 }), 'ethereum', TOKEN, NOW)).not.toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: NOW + 301 }), 'ethereum', TOKEN, NOW)).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: NOW + 3600 }), 'ethereum', TOKEN, NOW, 3600)).not.toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { timestamp: NOW + 3601 }), 'ethereum', TOKEN, NOW, 3600)).toBeNull()
  })

  it('the price must be a finite number above 0', () => {
    for (const price of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined]) {
      expect(acceptDefiLlamaCoin(answer(key, { price }), 'ethereum', TOKEN, NOW), String(price)).toBeNull()
    }
  })

  it('a missing or malformed answer is null', () => {
    for (const json of [null, undefined, 'x', 3, [], {}, { coins: null }, { coins: [] }, { coins: { [key]: null } }, { coins: { [key]: 'x' } }]) {
      expect(acceptDefiLlamaCoin(json, 'ethereum', TOKEN, NOW)).toBeNull()
    }
  })

  it('an answer without decimals is accepted with decimals null; a non-integer decimals reads as null', () => {
    expect(acceptDefiLlamaCoin(answer(key, { decimals: undefined }), 'ethereum', TOKEN, NOW)?.decimals).toBeNull()
    expect(acceptDefiLlamaCoin(answer(key, { decimals: 6.5 }), 'ethereum', TOKEN, NOW)?.decimals).toBeNull()
  })
})

describe('fetchDefiLlamaPriceChecked: the request and its failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function stub(body: unknown, init: { ok?: boolean } = {}) {
    const fetchMock = vi.fn(async (_url: string, _options?: unknown) => ({ ok: init.ok ?? true, json: async () => body }))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('asks for the lowercase address on the chain slug, nothing else, and returns the accepted coin', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(NOW * 1000))
    const fetchMock = stub(answer(`ethereum:${TOKEN.toLowerCase()}`))
    const got = await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum')
    expect(got).toEqual({ price: 1.0002, timestamp: NOW - 60, confidence: 0.99, decimals: 6 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]).toEqual([`https://coins.llama.fi/prices/current/ethereum:${TOKEN.toLowerCase()}`, expect.objectContaining({ headers: { Accept: 'application/json' } })])
  })

  it('a historical read asks the historical endpoint at that time and accepts a data point within the hour of it', async () => {
    const at = 1_700_000_000
    const fetchMock = stub(answer(`base:${TOKEN.toLowerCase()}`, { timestamp: at + 1800 }))
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'base', at)).not.toBeNull()
    expect(fetchMock.mock.calls[0][0]).toBe(`https://coins.llama.fi/prices/historical/${at}/base:${TOKEN.toLowerCase()}?searchWidth=1h`)
    stub(answer(`base:${TOKEN.toLowerCase()}`, { timestamp: at + 7200 }))
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'base', at)).toBeNull()
  })

  it('an address that is not 40 hex digits, a chain slug that is not a plain slug, or a bad time makes no request at all', async () => {
    const fetchMock = stub(answer(key))
    expect(await fetchDefiLlamaPriceChecked('0x123', 'ethereum')).toBeNull()
    expect(await fetchDefiLlamaPriceChecked(`${TOKEN}/../x`, 'ethereum')).toBeNull()
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum:evil/')).toBeNull()
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum', -5)).toBeNull()
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum', 1.5)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('an HTTP error, a network error and an unreadable body all answer null and never throw', async () => {
    stub(answer(key), { ok: false })
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum')).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum')).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => { throw new Error('bad json') } })))
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum')).toBeNull()
  })

  it('it never answers from a cache: two reads are two requests', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(NOW * 1000))
    const fetchMock = stub(answer(`ethereum:${TOKEN.toLowerCase()}`))
    await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum')
    await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('[goal 186, commit 1] fetchDefiLlamaPriceCheckedRead: a failed read is not "no price"', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('a network error, an HTTP error and an unreadable body are FAILED reads (answered: false)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    expect(await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum')).toEqual({ answered: false })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => answer(key) })))
    expect(await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum')).toEqual({ answered: false })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => { throw new Error('bad json') } })))
    expect(await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum')).toEqual({ answered: false })
  })

  it('an answer with no coin, or a coin the rule refuses, is ANSWERED with no price (answered: true, price: null)', async () => {
    const at = 1_700_000_000
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ coins: {} }) })))
    expect(await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum', at)).toEqual({ answered: true, price: null })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => answer(`ethereum:${TOKEN.toLowerCase()}`, { confidence: 0.5, timestamp: at }) })))
    expect(await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum', at)).toEqual({ answered: true, price: null })
  })

  it('a good answer is answered with its price; the old function returns exactly the same coin', async () => {
    const at = 1_700_000_000
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => answer(`ethereum:${TOKEN.toLowerCase()}`, { timestamp: at }) })))
    const read = await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum', at)
    expect(read).toEqual({ answered: true, price: { price: 1.0002, timestamp: at, confidence: 0.99, decimals: 6 } })
    expect(await fetchDefiLlamaPriceChecked(TOKEN, 'ethereum', at)).toEqual((read as { price: unknown }).price)
  })

  it('an address, slug or time that makes no request is not a failed read: no request, answered with no price', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => answer(key) }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await fetchDefiLlamaPriceCheckedRead('0x123', 'ethereum')).toEqual({ answered: true, price: null })
    expect(await fetchDefiLlamaPriceCheckedRead(TOKEN, 'ethereum', -5)).toEqual({ answered: true, price: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
