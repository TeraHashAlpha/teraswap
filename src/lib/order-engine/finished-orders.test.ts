/**
 * [fix/dca-finished-order-shown-incomplete] The pure pieces of goal 154: how a server row overwrites the browser's copy, the owner's
 * sentences (2026-12-04), and the request the public read of finished rows makes. The hook and both trees are tested end to end, over
 * the real routes, in src/hooks/useOrderEngine.finished-dca.test.ts and dca-finished-order.test.tsx (beside the v2 DCA card).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyServerRows, cancelledAgainstLive, isServerFinished, keepCancelledCopies, mapDbStatus } from './finished-orders'
import { ALREADY_FINISHED_TITLE, alreadyFinishedMessage, alreadyFinishedToast, dcaProgressText, lastKnownProgress } from './finished-copy'
import { fetchActiveOrders, fetchFinishedOrders, type OrderRow } from './supabase'
import { ORDER_POLL_MAX_HASHES } from './read-auth'
import type { AutonomousOrder } from './types'

const hash = (i: number) => `0x${i.toString(16).padStart(64, '0')}`
const WALLET = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'

function copy(i: number, over: Partial<AutonomousOrder> = {}): AutonomousOrder {
  return {
    id: `id-${i}`, orderHash: hash(i), order: {} as AutonomousOrder['order'], signature: '', status: 'active', orderType: 2, chainId: 8453,
    tokenInSymbol: 'USDC', tokenInDecimals: 6, tokenOutSymbol: 'ETHFI', tokenOutDecimals: 18, dcaExecuted: 1, dcaTotal: 3,
    createdAt: 0, executedAt: null, expiresAt: 0, error: null, amountOut: null, txHash: null, ...over,
  }
}
// [round 3, T1.3, A115b R2-1] A row has its own id (gen_random_uuid()), never its copy's (confirmOrder's crypto.randomUUID()).
function row(i: number, status: string, dcaExecuted: number, over: Partial<OrderRow> = {}): OrderRow {
  return { id: `row-${i}`, order_hash: hash(i), status, dca_executed: dcaExecuted, tx_hash: `0x${'cd'.repeat(32)}`, amount_out: '42', error: null, executed_at: '2026-11-16T16:47:00.000Z', ...over } as OrderRow
}

describe('applyServerRows: the server row is the truth for status and fill count', () => {
  it('no rows, or rows equal to the copies: the same array back (no re-render, no write)', () => {
    const prev = [copy(1)]
    expect(applyServerRows(prev, []).orders).toBe(prev)
    const same = [copy(1, { id: 'row-1', status: 'filled', dcaExecuted: 3, txHash: `0x${'cd'.repeat(32)}`, amountOut: '42', executedAt: Date.parse('2026-11-16T16:47:00.000Z') })]
    expect(applyServerRows(same, [row(1, 'executed', 3)]).orders).toBe(same)
  })

  it('a local `cancelled` copy (the owner\'s Cancel) takes the server\'s executed 3 of 3; no fill is announced for it', () => {
    const r = applyServerRows([copy(1, { status: 'cancelled' })], [row(1, 'executed', 3)])
    expect(r.orders[0]).toMatchObject({ status: 'filled', dcaExecuted: 3, amountOut: '42' })
    expect(r.filled).toEqual([])
  })

  // CHANGED EXPECTATION (round 3, goal 154c T1, A115b R2-1): THE FILL IS REPORTED UNDER THE ROW'S ID ('row-1'), NOT THE COPY'S OWN
  // ('id-1'): THE ROW'S ID REPLACES THE COPY'S WHEN A READ FIRST SEES THE ROW. The fixture gave both the same id before this round.
  it('a live copy that the server holds as executed: updated, and its fill is reported once, UNDER THE ROW\'S ID', () => {
    const r = applyServerRows([copy(1), copy(2)], [row(1, 'executed', 3)])
    expect(r.orders[0]).toMatchObject({ status: 'filled', dcaExecuted: 3 })
    expect(r.filled).toEqual([{ id: 'row-1', txHash: `0x${'cd'.repeat(32)}`, chainId: 8453 }])
  })

  it('T1: the row\'s id replaces the copy\'s own the first time a read sees the row; a copy with no row keeps its id', () => {
    const live = applyServerRows([copy(1), copy(2)], [row(1, 'active', 1)])
    expect(live.orders.map((o) => o.id)).toEqual(['row-1', 'id-2'])
    expect(live.orders[0]).toMatchObject({ status: 'active', dcaExecuted: 1 }) // only the id changed
    expect(applyServerRows(live.orders, [row(1, 'active', 1)]).orders).toBe(live.orders) // seen again: nothing changes
  })

  it('a copy with no row in the answer is left exactly as it was (the same object)', () => {
    const untouched = copy(2)
    const r = applyServerRows([copy(1), untouched], [row(1, 'cancelled', 1)])
    expect(r.orders[1]).toBe(untouched)
    expect(r.orders[0]).toMatchObject({ status: 'cancelled', dcaExecuted: 1 })
  })

  // CHANGED EXPECTATION (round 2, goal 154b R2, A115 S-2): A COPY CANCELLED HERE NO LONGER STAYS CANCELLED OVER A LIVE ROW ON ITS OWN
  // WORD: ONLY WHEN ITS HASH IS IN `keepCancelled` (THE CHAIN SAID CANCELLED, OR THIS TAB'S CANCEL IS STILL TRUSTED). Otherwise the
  // live row wins and Cancel is offered. Against a finished row the server wins either way (unchanged).
  it('a copy cancelled here keeps `cancelled` over a LIVE row ONLY WHEN THE CHAIN CONFIRMED IT (keepCancelled); its count is the row\'s', () => {
    const cancelled = copy(1, { status: 'cancelled' })
    const confirmed = new Set([hash(1)])
    expect(applyServerRows([cancelled], [row(1, 'active', 1)], confirmed).orders[0]).toMatchObject({ status: 'cancelled', dcaExecuted: 1, amountOut: '42' })
    expect(applyServerRows([cancelled], [row(1, 'partially_filled', 2)], confirmed).orders[0]).toMatchObject({ status: 'cancelled', dcaExecuted: 2 })
    expect(applyServerRows([cancelled], [row(1, 'active', 1)]).orders[0]).toMatchObject({ status: 'active', dcaExecuted: 1 })
    expect(applyServerRows([cancelled], [row(1, 'partially_filled', 2)], new Set([hash(9)])).orders[0]).toMatchObject({ status: 'partially_filled', dcaExecuted: 2 })
    expect(applyServerRows([cancelled], [row(1, 'executed', 3)], confirmed).orders[0]).toMatchObject({ status: 'filled', dcaExecuted: 3 })
    expect(applyServerRows([cancelled], [row(1, 'cancelled', 1)]).filled).toEqual([])
  })

  it('the signed list at load: the same rule (a cancelled copy stays over a live row ONLY WHEN THE CHAIN CONFIRMED IT; finished rows and others replace)', () => {
    const local = [copy(1, { status: 'cancelled' }), copy(2, { status: 'cancelled' }), copy(3)]
    const remote = [copy(1, { status: 'active' }), copy(2, { status: 'filled', dcaExecuted: 3 }), copy(3, { status: 'partially_filled', dcaExecuted: 2 })]
    const merged = keepCancelledCopies(local, [{ ...remote[0], dcaExecuted: 2 }, remote[1], remote[2]], new Set([hash(1), hash(2)]))
    expect(merged.map((o) => `${o.status} ${o.dcaExecuted}`)).toEqual(['cancelled 2', 'filled 3', 'partially_filled 2'])
    const unconfirmed = keepCancelledCopies(local, [{ ...remote[0], dcaExecuted: 2 }, remote[1], remote[2]])
    expect(unconfirmed.map((o) => `${o.status} ${o.dcaExecuted}`)).toEqual(['active 2', 'filled 3', 'partially_filled 2'])
    expect(keepCancelledCopies([copy(3)], remote)).toBe(remote)
  })

  it('cancelledAgainstLive: the copies cancelled here whose row is live (the ones the chain must decide)', () => {
    const copies = [copy(1, { status: 'cancelled' }), copy(2, { status: 'cancelled' }), copy(3), copy(4, { status: 'cancelled' })]
    const rows = [row(1, 'active', 1), row(2, 'executed', 3), row(3, 'active', 1)]
    expect(cancelledAgainstLive(copies, rows).map((o) => o.id)).toEqual(['id-1'])
  })

  it('maps DB statuses as the hook always did; finished = the statuses the routes serve without a read signature', () => {
    expect(['executed', 'failed', 'cancelled', 'expired', 'active'].map(mapDbStatus)).toEqual(['filled', 'error', 'cancelled', 'expired', 'active'])
    expect(['executed', 'cancelled', 'expired', 'failed'].every(isServerFinished)).toBe(true)
    expect(['active', 'executing', 'partially_filled', 'pending'].some(isServerFinished)).toBe(false)
  })
})

describe('the owner\'s words (2026-12-04)', () => {
  it('Cancel on a finished order: one sentence per server status, then "Nothing was signed or sent."', () => {
    expect(ALREADY_FINISHED_TITLE).toBe('Nothing to cancel')
    expect(alreadyFinishedMessage(['executed'])).toBe('This order had already completed. Nothing was signed or sent.')
    expect(alreadyFinishedMessage(['cancelled'])).toBe('This order was already cancelled. Nothing was signed or sent.')
    expect(alreadyFinishedMessage(['expired'])).toBe('This order had already expired. Nothing was signed or sent.')
    expect(alreadyFinishedMessage(['failed'])).toBe('This order had already failed. Nothing was signed or sent.')
    expect(alreadyFinishedMessage(['executed', 'cancelled', 'executed'])).toBe('This order had already completed. This order was already cancelled. Nothing was signed or sent.')
  })

  it('no dash characters in any of them', () => {
    const all = [ALREADY_FINISHED_TITLE, alreadyFinishedMessage(['executed', 'cancelled', 'expired', 'failed']), lastKnownProgress(1, 3)]
    for (const s of all) expect(s).not.toMatch(/[-‐-―]/)
  })

  it('the toast: only for order_already_finished', () => {
    expect(alreadyFinishedToast({ type: 'order_already_finished', orderId: 'x', message: 'm' })).toEqual({ type: 'info', title: 'Nothing to cancel', description: 'm' })
    expect(alreadyFinishedToast({ type: 'order_cancelled', orderId: 'x' })).toBeNull()
    expect(alreadyFinishedToast(null)).toBeNull()
    expect(alreadyFinishedToast(undefined)).toBeNull()
  })

  it('a row the server could not confirm prints its count as the last known one', () => {
    expect(dcaProgressText({ dcaExecuted: 1, dcaTotal: 3 })).toBe('1 of 3 buys')
    expect(dcaProgressText({ dcaExecuted: 1, dcaTotal: 3, notRefreshed: true })).toBe('Last known: 1 of 3 buys. Could not be refreshed.')
  })
})

describe('fetchFinishedOrders: the public read of finished rows', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset() })
  const stub = () => vi.stubGlobal('fetch', fetchMock)

  it('names only finished statuses, sends no read header, and keeps only finished rows', async () => {
    stub()
    fetchMock.mockResolvedValueOnce(json({ orders: [row(1, 'executed', 3), row(2, 'active', 1)] }))
    const r = await fetchFinishedOrders(WALLET, [hash(1), hash(2), 'not-a-hash'])
    expect(r.answered).toBe(true)
    expect(r.rows.map((x) => x.order_hash)).toEqual([hash(1)])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`/api/orders?wallet=${WALLET}&hashes=${hash(1)},${hash(2)}&status=executed,cancelled,expired,failed`)
    expect(init).toBeUndefined()
  })

  it('[R6, A115 S-7] keeps only rows of the hashes it asked about (a finished row for any other hash is dropped; case ignored)', async () => {
    stub()
    fetchMock.mockResolvedValueOnce(json({ orders: [row(1, 'executed', 3), row(9, 'executed', 3), row(2, 'cancelled', 1, { order_hash: hash(2).toUpperCase().replace('0X', '0x') })] }))
    const r = await fetchFinishedOrders(WALLET, [hash(1), hash(2)])
    expect(r.answered).toBe(true)
    expect(r.rows.map((x) => x.order_hash.toLowerCase())).toEqual([hash(1), hash(2)])
  })

  it('asks in chunks of ORDER_POLL_MAX_HASHES', async () => {
    stub()
    fetchMock.mockImplementation(async () => json({ orders: [] }))
    const hashes = Array.from({ length: ORDER_POLL_MAX_HASHES + 1 }, (_, i) => hash(i + 1))
    const r = await fetchFinishedOrders(WALLET, hashes)
    expect(r.answered).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['a non-2xx', () => fetchMock.mockResolvedValueOnce(json({ error: 'x' }, 500))],
    ['a 2xx carrying the route\'s error', () => fetchMock.mockResolvedValueOnce(json({ error: 'Failed to fetch orders' }))],
    ['a network failure', () => fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))],
  ])('%s is not an answer: answered false, no rows', async (_label, arrange) => {
    stub()
    arrange()
    expect(await fetchFinishedOrders(WALLET, [hash(1)])).toEqual({ rows: [], answered: false })
  })

  it('nothing to ask: no request, answered', async () => {
    stub()
    expect(await fetchFinishedOrders(WALLET, ['legacy-uuid'])).toEqual({ rows: [], answered: true })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('fetchActiveOrders: onFail names the hashes of a request that got no answer (the requests are unchanged)', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset() })
  const many = Array.from({ length: ORDER_POLL_MAX_HASHES + 1 }, (_, i) => hash(i + 1))

  it('answered requests call onRead, never onFail', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(async () => json({ orders: [] }))
    const onRead = vi.fn()
    const onFail = vi.fn()
    await fetchActiveOrders(WALLET, many, onRead, onFail)
    expect(onRead).toHaveBeenCalledTimes(2)
    expect(onFail).not.toHaveBeenCalled()
  })

  it('a non-2xx and a body carrying the route error each fail their own chunk; a network failure fails the rest', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const onFail = vi.fn()
    fetchMock.mockResolvedValueOnce(json({ error: 'x' }, 500)).mockResolvedValueOnce(json({ error: 'Failed to fetch orders' }))
    await fetchActiveOrders(WALLET, many, undefined, onFail)
    expect(onFail.mock.calls.map(([hs]) => hs.length)).toEqual([ORDER_POLL_MAX_HASHES, 1])
    onFail.mockReset()
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await fetchActiveOrders(WALLET, many, undefined, onFail)).toEqual([])
    expect(onFail.mock.calls.map(([hs]) => hs.length)).toEqual([ORDER_POLL_MAX_HASHES + 1])
  })

  it('a 401 is not a failure here: it still throws for the sign-once path', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const onFail = vi.fn()
    fetchMock.mockResolvedValueOnce(json({ code: 'READ_AUTH_REQUIRED' }, 401))
    await expect(fetchActiveOrders(WALLET, [hash(1)], undefined, onFail)).rejects.toThrow()
    expect(onFail).not.toHaveBeenCalled()
  })
})
