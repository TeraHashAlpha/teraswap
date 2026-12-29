// @vitest-environment jsdom
/** [goal 203 R1] The record of open CoW orders, and how long the poll follows one. On the real cards: open-cow-order.swap.test.tsx. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingCowOrder } from '@/hooks/useSwap'
import { pollCowOrderStatus } from '@/lib/adapters/cow'
import { COW_END_UNKNOWN_TEXT, COW_SIGNING_TEXT, cowEndToast, cowHold } from '@/lib/cow-hold'
import { dropOpenCowOrder, keepOpenCowOrder, openCowOrders, otherOpenCowOrders, refusedByCow, reloadOpenCowOrders, resetOpenCowOrders, signedCowOrder, subscribeOpenCowOrders, watchCowOrder, type OpenCowOrder } from './open-cow-orders'

const NOW = 1_800_000_000_000
const KEY = 'teraswap:open-cow-orders'
const A = `0x${'a1'.repeat(20)}`
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const order = (over: Partial<OpenCowOrder> = {}): OpenCowOrder => ({ uid: '0x01', chainId: 8453, account: A, sellToken: USDC, symbol: 'USDC', decimals: 6, sellAmount: '1000000000', validTo: NOW / 1000 + 1800, known: true, ...over })

beforeEach(() => { vi.useFakeTimers({ now: NOW }); resetOpenCowOrders() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

const MIN = 60_000
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? '[]') as OpenCowOrder[]
/** One answer of our own API, stamped with our server's time: the page now knows it. */
const hearServer = async (at: number) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"status":"cancelled"}', { headers: { date: new Date(at).toUTCString() } })))
  await pollCowOrderStatus('0x09', 0)
}

describe('the record', () => {
  // [203b R2] changed: this test pinned the end at validTo + 61 s on THIS DEVICE's clock, which is finding S-2 of audit A136.
  it('survives a reload until the order can no longer fill: by our server\'s clock, or 30 minutes late by this device\'s alone', async () => {
    keepOpenCowOrder(order())
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([order()])
    vi.setSystemTime(NOW + 1800_000 + 61_000)
    reloadOpenCowOrders()
    expect(openCowOrders()).toHaveLength(1) // nothing but this device's clock says it is over
    vi.setSystemTime(NOW + 1800_000 + 60_000 + 30 * MIN)
    reloadOpenCowOrders()
    expect(openCowOrders()).toHaveLength(1)
    vi.setSystemTime(NOW + 1800_000 + 60_000 + 30 * MIN + 1000)
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual([]) // the bound: never for ever
    expect(window.localStorage.getItem(KEY)).toBeNull()

    vi.setSystemTime(NOW)
    keepOpenCowOrder(order())
    vi.setSystemTime(NOW + 1800_000 + 59_000)
    reloadOpenCowOrders()
    await hearServer(NOW + 1800_000 + 59_000)
    expect(openCowOrders()).toHaveLength(1)
    vi.setSystemTime(NOW + 1800_000 + 62_000)
    reloadOpenCowOrders()
    await hearServer(NOW + 1800_000 + 62_000)
    expect(openCowOrders()).toEqual([]) // our server's clock says so: a minute after validTo
  })

  it('[203b R1] the tab was closed and the order ended: the next load takes its record out of the storage, and the last one takes the key', () => {
    const later = order({ uid: '0x02', account: `0x${'b2'.repeat(20)}`, validTo: NOW / 1000 + 6 * 3600 }) // another wallet's, nobody follows it
    keepOpenCowOrder(order())
    keepOpenCowOrder(later)
    reloadOpenCowOrders()
    vi.setSystemTime(NOW + 2 * 3600_000) // two hours on: the first order's 30 minutes are long over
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

  it.each([
    ['decimals 1e9', { decimals: 1e9 }],
    ['decimals -1', { decimals: -1 }],
    ['decimals 37', { decimals: 37 }],
    ['an amount of 0', { sellAmount: '0' }],
    ['an amount longer than a uint256', { sellAmount: '9'.repeat(79) }],
    ['validTo a year ahead', { validTo: NOW / 1000 + 365 * 86_400 }],
    ['validTo a day and a second ahead', { validTo: NOW / 1000 + 86_401 }],
  ] as const)('[203b R6] a planted entry (%s) is no order: it throws nothing, holds nothing and leaves the storage', (_, planted) => {
    window.localStorage.setItem(KEY, JSON.stringify([order(planted)]))
    reloadOpenCowOrders()
    expect(() => cowHold({ orders: openCowOrders(), sellToken: USDC, amount: 1n, balance: 10n, status: 'idle', split: false })).not.toThrow()
    expect(openCowOrders()).toEqual([])
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('[203b R6] the bounds let every real order through: decimals 0 and 36, one base unit, a uint256, validTo a day ahead', () => {
    const real = [order({ decimals: 0 }), order({ uid: '0x02', decimals: 36 }), order({ uid: '0x03', sellAmount: '1' }), order({ uid: '0x04', sellAmount: (2n ** 256n - 1n).toString() }), order({ uid: '0x05', validTo: NOW / 1000 + 86_400 })]
    window.localStorage.setItem(KEY, JSON.stringify(real))
    reloadOpenCowOrders()
    expect(openCowOrders()).toEqual(real)
  })

  it('the browser refuses the write: the order is kept in memory', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {}, setItem: () => { throw new Error('quota') } })
    keepOpenCowOrder(order())
    keepOpenCowOrder(order({ uid: '0x02' }))
    expect(openCowOrders().map((o) => o.uid)).toEqual(['0x01', '0x02'])
  })
})

describe('[203b R6] the toast when an order ends that the card does not show', () => {
  const plain = (s: string) => s.replace(/\s/g, ' ')
  const ended = order({ uid: '0x0e', sellAmount: '500000000' })
  const said = (status: 'expired' | 'cancelled' | 'not_found') => plain(cowEndToast(ended, { status }, otherOpenCowOrders(ended)).description)

  it('no other open order of that wallet, chain and token: "You can swap again."', () => {
    keepOpenCowOrder(ended) // itself, were it still on the record
    keepOpenCowOrder(order({ uid: '0x02', sellToken: `0x${'ee'.repeat(20)}`, symbol: 'DAI' })) // another token
    keepOpenCowOrder(order({ uid: '0x03', chainId: 1 })) // the same token address on another chain
    keepOpenCowOrder(order({ uid: '0x04', account: `0x${'b2'.repeat(20)}` })) // another wallet
    expect(otherOpenCowOrders(ended)).toEqual([])
    expect(said('expired')).toBe('Your order to sell 500.0000 USDC did not fill. You can swap again.')
    expect(said('cancelled')).toBe('Your order to sell 500.0000 USDC did not fill. You can swap again.')
    expect(said('not_found')).toBe('CoW did not receive your order to sell 500.0000 USDC. You can swap again.')
  })

  it('another open order still sells that token: it says what is still held, and not that you can swap again', async () => {
    keepOpenCowOrder(order({ sellToken: USDC.toLowerCase(), account: A.toUpperCase().replace('0X', '0x') })) // 1 000 USDC, the address written another way
    expect(said('expired')).toBe('Your order to sell 500.0000 USDC did not fill. Your other CoW order is still open and sells 1 000.0000 USDC: that amount stays held until it ends.')
    expect(said('not_found')).toBe('CoW did not receive your order to sell 500.0000 USDC. Your other CoW order is still open and sells 1 000.0000 USDC: that amount stays held until it ends.')
    keepOpenCowOrder(order({ uid: '0x02', sellAmount: '250000000' }))
    expect(said('cancelled')).toBe('Your order to sell 500.0000 USDC did not fill. Your 2 other CoW orders are still open and sell 1 250.0000 USDC: that amount stays held until they end.')
    // an order whose time has passed holds nothing any more, whether or not its record has gone yet
    vi.setSystemTime(NOW + 1800_000 + 62_000)
    await hearServer(NOW + 1800_000 + 62_000)
    expect(said('expired')).toBe('Your order to sell 500.0000 USDC did not fill. You can swap again.')
  })

  it('the card has gone over to another wallet, which has an open order of that token on that chain: that one counts too', () => {
    const B = `0x${'b2'.repeat(20)}`
    keepOpenCowOrder(order({ uid: '0x04', account: B, sellAmount: '250000000' }))
    keepOpenCowOrder(order({ uid: '0x05', account: B, chainId: 1 })) // its order on another chain holds nothing here
    expect(otherOpenCowOrders(ended)).toEqual([])
    expect(otherOpenCowOrders(ended, B).map((o) => o.uid)).toEqual(['0x04'])
    expect(plain(cowEndToast(ended, { status: 'expired' }, otherOpenCowOrders(ended, B)).description)).toBe('Your order to sell 500.0000 USDC did not fill. Your other CoW order is still open and sells 250.0000 USDC: that amount stays held until it ends.')
  })

  it('filled, and an end we could not read, say what they said', () => {
    keepOpenCowOrder(order())
    expect(cowEndToast(ended, { status: 'fulfilled' }, otherOpenCowOrders(ended))).toMatchObject({ type: 'success', title: 'CoW order filled' })
    expect(plain(cowEndToast(ended, { status: 'fulfilled' }, otherOpenCowOrders(ended)).description)).toBe('Your order sold 500.0000 USDC.')
    expect(cowEndToast(ended, { status: 'unknown' }, otherOpenCowOrders(ended))).toEqual({ type: 'warning', title: 'CoW order ended', description: COW_END_UNKNOWN_TEXT })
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

  it('[203b R2] a 200 with a status we do not know is not "open": the poll ends at its deadline (it never ended)', async () => {
    answers(() => status('somethingNew'))
    const end = run(60_000)
    await vi.advanceTimersByTimeAsync(55_000)
    expect(end()).toBe('running')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(end()).toEqual({ status: 'unknown' })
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

  it('[203b R7] the same order asked for three times in one tab (two cards, an effect run twice) is one poll, and one end for all', async () => {
    let now = 'open'
    const f = answers(() => status(now))
    keepOpenCowOrder(order())
    const ends: unknown[] = []
    const asked = [watchCowOrder(order()), watchCowOrder(order()), watchCowOrder(order())]
    expect(new Set(asked).size).toBe(1)
    for (const watch of asked) void watch.then((end) => ends.push(end))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.mock.calls.length).toBe(11) // one poll: at once, then every 3 s
    now = 'cancelled'
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ends).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }, { status: 'cancelled' }])
    expect(openCowOrders()).toEqual([])
    // it has ended: asking again is a new poll, not the old answer kept for ever
    const reads = f.mock.calls.length
    keepOpenCowOrder(order())
    expect(watchCowOrder(order())).not.toBe(asked[0])
    await vi.advanceTimersByTimeAsync(10)
    expect(f.mock.calls.length).toBe(reads + 1)
  })
})

/**
 * [203b R2] CoW's clock is the true one and this device's runs `skew` minutes ahead of it (negative: behind). The order is valid for
 * 30 minutes by CoW's clock. Every answer of our own API carries our server's time, which is the true time, in its `Date` header.
 */
describe('[203b R2] the device clock is wrong', () => {
  const world = (skewMin: number) => {
    const trueNow = () => Date.now() - skewMin * MIN
    const validTo = Math.floor((NOW - skewMin * MIN + 1800_000) / 1000)
    const date = () => ({ headers: { date: new Date(trueNow()).toUTCString() } })
    const answers = {
      /** CoW answers: open until its own clock passes validTo, then expired. */
      cow: () => new Response(JSON.stringify({ status: trueNow() <= validTo * 1000 ? 'open' : 'expired' }), date()),
      /** CoW cannot be read, our server answers for it. */
      relay: () => new Response('{}', { status: 502, ...date() }),
      /** A 200 with a status we do not know (A136 S-10). */
      strange: () => new Response('{"status":"presignaturePending"}', date()),
      /** Nothing answers: no reading of any clock but this device's. */
      down: (): never => { throw new TypeError('Failed to fetch') },
    }
    return { trueNow, validTo, answers, o: order({ validTo }) }
  }
  type Mode = keyof ReturnType<typeof world>['answers']
  /** Follows one order; the seconds after CoW's validTo at which its record left the storage. */
  const releasedAfter = async (skewMin: number, mode: Mode) => {
    vi.clearAllTimers()
    vi.setSystemTime(NOW)
    resetOpenCowOrders()
    const w = world(skewMin)
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u).includes('/trades') ? new Response('[]') : w.answers[mode]())))
    keepOpenCowOrder(w.o)
    void watchCowOrder(w.o)
    for (let i = 0; i < 480; i++) {
      await vi.advanceTimersByTimeAsync(15_000)
      if (window.localStorage.getItem(KEY) === null) return Math.round((w.trueNow() - w.validTo * 1000) / 1000)
    }
    return null
  }

  it('the clock table: seconds after CoW\'s validTo at which the hold ends (CoW answers / only our server answers / nothing answers)', async () => {
    const table: Array<[number, ...Array<number | null>]> = []
    for (const skew of [-25, -10, 0, 5, 10, 25]) table.push([skew, await releasedAfter(skew, 'cow'), await releasedAfter(skew, 'relay'), await releasedAfter(skew, 'down')])
    // never before validTo; 75 s after it when only our server's clock can be read; with nothing to read, 30 min past this device's deadline
    expect(table).toEqual([
      [-25, 15, 75, 31 * 60 + 15 + 25 * 60],
      [-10, 15, 75, 31 * 60 + 15 + 10 * 60],
      [0, 15, 75, 31 * 60 + 15],
      [5, 15, 75, 31 * 60 + 15 - 5 * 60],
      [10, 15, 75, 31 * 60 + 15 - 10 * 60],
      [25, 15, 75, 31 * 60 + 15 - 25 * 60],
    ])
  }, 60_000)

  it('a 200 with a status we do not know holds no longer than an unreadable CoW (it held for ever)', async () => {
    expect(await releasedAfter(0, 'strange')).toBe(75)
    expect(await releasedAfter(10, 'strange')).toBe(75)
  })

  it.each([5, 10, 25])('%i minutes fast: a failed read, a second order and a reload after the device\'s deadline do not end the hold', async (skewMin) => {
    const w = world(skewMin)
    let fail = false
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      if (String(u).includes('/trades')) return new Response('[]')
      if (fail) { fail = false; throw new TypeError('Failed to fetch') }
      return w.answers.cow()
    }))
    keepOpenCowOrder(w.o)
    void watchCowOrder(w.o)
    await vi.advanceTimersByTimeAsync(w.validTo * 1000 + 61_000 - Date.now()) // validTo + 61 s on this device's clock
    expect(w.validTo * 1000 - w.trueNow()).toBe(skewMin * MIN - 61_000) // control: CoW can still fill it for that long
    fail = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(stored().map((o) => o.uid)).toEqual(['0x01'])
    keepOpenCowOrder(order({ uid: '0x02', validTo: Math.floor(w.trueNow() / 1000) + 1800 }))
    expect(stored().map((o) => o.uid)).toEqual(['0x01', '0x02'])
    reloadOpenCowOrders()
    expect(openCowOrders().map((o) => o.uid)).toEqual(['0x01', '0x02'])
    void watchCowOrder(w.o) // the card follows it again
    while (w.trueNow() <= w.validTo * 1000) {
      expect(stored().map((o) => o.uid)).toContain('0x01')
      await vi.advanceTimersByTimeAsync(15_000)
    }
    await vi.advanceTimersByTimeAsync(15_000)
    expect(stored().map((o) => o.uid)).toEqual(['0x02']) // CoW said expired
  })

  it('the notice names the time on this device\'s clock, and says so when the order could not be checked', async () => {
    const at = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    const plain = (s: string | null) => s?.replace(/\s/g, ' ')
    const hold = () => plain(cowHold({ orders: [order()], sellToken: USDC, amount: 1n, balance: 10n ** 12n, status: 'idle', split: false }).text)
    expect(hold()).toContain(`Your CoW order is still open. It can fill until ${at(NOW + 1800_000)}.`) // nothing read yet: as before
    await hearServer(NOW - 10 * MIN) // this device is 10 minutes fast
    expect(hold()).toContain(`It can fill until ${at(NOW + 1800_000 + 10 * MIN)}.`)
    await hearServer(NOW - 20_000) // under a minute off: the time is not moved
    expect(hold()).toContain(`It can fill until ${at(NOW + 1800_000)}.`)
    reloadOpenCowOrders()
    vi.setSystemTime(NOW + 1800_000 + 5 * MIN) // past the time on this device, and nothing could be asked
    expect(hold()).toBe(`Your CoW order may still be open: we could not check it. This page updates when we can, at ${at(NOW + 1800_000 + 31 * MIN)} at the latest. It sells 1 000.0000 USDC. A new swap sells USDC on top of that.`)
    expect(plain(cowHold({ orders: [order(), order({ uid: '0x02' })], sellToken: USDC, amount: 1n, balance: 10n ** 12n, status: 'cow_pending', split: false }).text))
      .toBe(`Your 2 CoW orders may still be open: we could not check them. This page updates when we can, at ${at(NOW + 1800_000 + 31 * MIN)} at the latest. For another swap, change the amount or a token.`)
  })
})

// [203b R5] changed: this test pinned "no balance read: does not block" (finding S-5 of audit A136). Owner decision: held while unknown.
it('the hold: [203b R5] with no balance read the token an open order sells is held, with or without an amount; two orders add up', () => {
  const base = { sellToken: USDC.toLowerCase(), amount: 1n, status: 'idle' as const, split: false }
  const unread = cowHold({ ...base, orders: [order()], balance: null })
  expect(unread.blocked).toBe(true)
  expect(unread.text?.replace(/\s/g, ' ')).toMatch(/^Your CoW order is still open\. It can fill until \d\d:\d\d\. It sells 1 000\.0000 USDC\. We are still reading your USDC balance: a new swap of USDC is held until we have it\.$/)
  expect(cowHold({ ...base, amount: null, orders: [order()], balance: null }).blocked).toBe(true)
  expect(cowHold({ ...base, orders: [order()], balance: null, split: true, status: 'cow_pending' }).blocked).toBe(true)
  expect(cowHold({ ...base, orders: [], balance: null })).toEqual({ blocked: false, text: null }) // no open order: nobody is held
  expect(cowHold({ ...base, sellToken: `0x${'ee'.repeat(20)}`, orders: [order()], balance: null })).toEqual({ blocked: false, text: null }) // another token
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
