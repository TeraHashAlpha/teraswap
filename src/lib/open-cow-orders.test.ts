// @vitest-environment jsdom
/** [goal 203 R1] The record of open CoW orders, and how long the poll follows one. On the real cards: open-cow-order.swap.test.tsx. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingCowOrder } from '@/hooks/useSwap'
import { pollCowOrderStatus } from '@/lib/adapters/cow'
import { COW_SIGNING_TEXT, cowHold } from '@/lib/cow-hold'
import { dropOpenCowOrder, keepOpenCowOrder, openCowOrders, refusedByCow, reloadOpenCowOrders, resetOpenCowOrders, signedCowOrder, subscribeOpenCowOrders, type OpenCowOrder } from './open-cow-orders'

const NOW = 1_800_000_000_000
const KEY = 'teraswap:open-cow-orders'
const A = `0x${'a1'.repeat(20)}`
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const order = (over: Partial<OpenCowOrder> = {}): OpenCowOrder => ({ uid: '0x01', chainId: 8453, account: A, sellToken: USDC, symbol: 'USDC', decimals: 6, sellAmount: '1000000000', validTo: NOW / 1000 + 1800, known: true, ...over })

beforeEach(() => { vi.useFakeTimers({ now: NOW }); resetOpenCowOrders() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('the record', () => {
  it('survives a reload until the order can no longer fill', () => {
    keepOpenCowOrder(order())
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([order()])
    vi.setSystemTime(NOW + 1800_000 + 59_000)
    reloadOpenCowOrders()
    expect(openCowOrders()).toHaveLength(1)
    vi.setSystemTime(NOW + 1800_000 + 61_000)
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([])
  })

  it('[203b R1] the tab was closed and the order ended: the next load takes its record out of the storage, and the last one takes the key', () => {
    const later = order({ uid: '0x02', account: `0x${'b2'.repeat(20)}`, validTo: NOW / 1000 + 6 * 3600 }) // another wallet's, nobody follows it
    keepOpenCowOrder(order())
    keepOpenCowOrder(later)
    reloadOpenCowOrders()
    vi.setSystemTime(NOW + 3600_000) // an hour on: the first order's 30 minutes are long over
    expect(openCowOrders()).toEqual([later])
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? 'null')).toEqual([later])
    for (const after of [24 * 3600_000, 30 * 24 * 3600_000]) {
      window.localStorage.setItem(KEY, JSON.stringify([order(), later]))
      reloadOpenCowOrders()
      vi.setSystemTime(NOW + after)
      expect(openCowOrders()).toEqual([])
      expect(window.localStorage.getItem(KEY)).toBeNull()
    }
  })

  it('[203b R1] what is no order leaves the storage too, and an order beside it stays', () => {
    window.localStorage.setItem(KEY, JSON.stringify([null, { uid: 1 }, order()]))
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([order()])
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? 'null')).toEqual([order()])
    window.localStorage.setItem(KEY, 'not json')
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([])
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('another tab adds and ends an order: this one hears of it, and does not write over it', () => {
    keepOpenCowOrder(order())
    const heard = vi.fn()
    const stop = subscribeOpenCowOrders(heard)
    window.localStorage.setItem(KEY, JSON.stringify([order(), order({ uid: '0x02' })]))
    window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    expect(heard).toHaveBeenCalledTimes(1)
    expect(openCowOrders().map((o) => o.uid)).toEqual(['0x01', '0x02'])
    window.localStorage.setItem(KEY, JSON.stringify([order(), order({ uid: '0x02' }), order({ uid: '0x03' })]))
    dropOpenCowOrder('0x01')
    expect(openCowOrders().map((o) => o.uid)).toEqual(['0x02', '0x03'])
    stop()
  })

  it.each(['not json', '{}', '[null,{"uid":1}]', '[{"uid":"0x1","sellAmount":"-1"}]'])('a broken entry (%s) is no order, and no crash', (raw) => {
    window.localStorage.setItem(KEY, raw)
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([])
  })

  it('the browser refuses the write: the order is kept in memory', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {}, setItem: () => { throw new Error('quota') } })
    keepOpenCowOrder(order())
    keepOpenCowOrder(order({ uid: '0x02' }))
    expect(openCowOrders().map((o) => o.uid)).toEqual(['0x01', '0x02'])
  })
})

it("the uid is CoW's: 32 bytes of digest, the owner, validTo", () => {
  const types = { Order: [{ name: 'sellAmount', type: 'uint256' }, { name: 'validTo', type: 'uint32' }] }
  const p = (sellAmount: bigint) => ({ domain: { name: 'Gnosis Protocol', version: 'v2', chainId: 8453, verifyingContract: A }, types, message: { sellToken: USDC, sellAmount, feeAmount: 5n, validTo: 255 }, account: A, chainId: 8453, tokenIn: { symbol: 'USDC', decimals: 6 } }) as unknown as PendingCowOrder
  const { uid, sellAmount, known } = signedCowOrder(p(10n))
  expect([uid.length, uid.slice(66)]).toEqual([2 + 56 * 2, `${A.slice(2)}000000ff`])
  expect([sellAmount, known]).toEqual(['15', false]) // the fee is taken from the wallet too
  expect(signedCowOrder(p(11n)).uid).not.toBe(uid)
})

it.each([
  ['CoW order submit 400: quote not found', true],
  ['CoW order submit 429: failed', true],
  ['CoW order submit 400: order already exists', false],
  ['CoW order submit 504: failed', false],
  ['Failed to fetch', false],
])('"%s": refused %s', (message, refused) => {
  expect(refusedByCow(new Error(message))).toBe(refused)
})

describe('the poll', () => {
  const answers = (next: () => Response | Promise<never>) => { const f = vi.fn(async (u: string) => (u.includes('/trades') ? new Response('[]') : next())); vi.stubGlobal('fetch', f); return f }
  const status = (s: string) => new Response(JSON.stringify({ status: s }))
  const run = (ms: number, opts?: { known?: boolean }) => { let end: unknown = 'running'; void pollCowOrderStatus('0x01', ms, 8453, opts).then((r) => { end = r }); return () => end }

  it('CoW still says open when our clock says it is over: it goes on, and takes CoW\'s word for the end', async () => {
    let now = 'open'
    answers(() => status(now))
    const end = run(60_000)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(end()).toBe('running')
    now = 'expired'
    await vi.advanceTimersByTimeAsync(20_000)
    expect(end()).toEqual({ status: 'expired' })
  })

  it('30 minutes ask about 150 times, far under the 60 a minute the route allows', async () => {
    const f = answers(() => status('open'))
    run(1800_000)
    await vi.advanceTimersByTimeAsync(1800_000)
    expect(f.mock.calls.length).toBeGreaterThan(140)
    expect(f.mock.calls.length).toBeLessThan(160)
  })

  it('404 for a minute: gone only when nothing says that the order arrived', async () => {
    answers(() => new Response('{}', { status: 404 }))
    const lost = run(1800_000, { known: false })
    const known = run(1800_000)
    await vi.advanceTimersByTimeAsync(55_000) // the submit may still be on its way: our relay waits 10 s for CoW
    expect(lost()).toBe('running')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(lost()).toEqual({ status: 'not_found' })
    expect(known()).toBe('running')
  })

  it('any other answer in between starts the minute again', async () => {
    let n = 0
    answers(() => new Response('{}', { status: ++n % 15 === 0 ? 504 : 404 }))
    const lost = run(1800_000, { known: false })
    await vi.advanceTimersByTimeAsync(110_000)
    expect(lost()).toBe('running')
  })

  it('filled, its transaction never listed: "fulfilled" without one after a minute', async () => {
    answers(() => status('fulfilled'))
    const end = run(1800_000)
    await vi.advanceTimersByTimeAsync(50_000)
    expect(end()).toBe('running')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(end()).toEqual({ status: 'fulfilled' })
  })
})

it('the hold: no balance read says so but does not block; two orders add up', () => {
  const base = { sellToken: USDC.toLowerCase(), amount: 1n, status: 'idle' as const, split: false }
  expect(cowHold({ ...base, orders: [order()], balance: null }).blocked).toBe(false)
  const two = [order(), order({ uid: '0x02', sellAmount: '500000000' })]
  expect(cowHold({ ...base, orders: two, balance: 1_500_000_000n }).blocked).toBe(true)
  expect(cowHold({ ...base, orders: two, balance: 1_500_000_001n })).toMatchObject({ blocked: false, text: expect.stringMatching(/^Your 2 CoW orders are still open\. They can fill until \d\d:\d\d\. They sell/) })
})

it('the card is on a split while CoW is signed or pending: the split sells nothing that the order covers', () => {
  const base = { orders: [order()], sellToken: USDC, amount: 1n, balance: 1_000_000_000n }
  expect(cowHold({ ...base, status: 'cow_pending', split: false }).blocked).toBe(false) // the button itself waits
  expect(cowHold({ ...base, status: 'cow_pending', split: true }).blocked).toBe(true)
  expect(cowHold({ ...base, orders: [], status: 'cow_signing', split: true })).toEqual({ blocked: true, text: COW_SIGNING_TEXT })
})

it('nothing typed yet and the order covers all there is: the notice does not promise a swap on top of it', () => {
  const hold = cowHold({ orders: [order()], sellToken: USDC, amount: null, balance: 1_000_000_000n, status: 'idle', split: false })
  expect(hold.blocked).toBe(false)
  expect(hold.text).toContain('so until then you can only swap another token.')
})
