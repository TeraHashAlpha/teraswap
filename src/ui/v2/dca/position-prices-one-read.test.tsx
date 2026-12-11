// @vitest-environment jsdom
/**
 * [fix/dca-position-prices-one-read] The Positions list asks /api/portfolio/prices once per chain, not once per card.
 *
 * The route allows 10 requests a minute per client and takes 100 addresses in one. Every card with fills used to send its own, so from the
 * eleventh card on (or the sixth, in two tabs) the route refused and the card showed no value. v1's DCADashboard and v2's DcaOrdersList are
 * rendered here on the SAME orders, with the real fills hook: each card's fills arrive at their own moment, as they do in a browser.
 *
 * This file does not import the shared price module, so it runs unchanged on origin/main, where the counting tests fail. The clock moves on
 * by an hour between tests: that, not a reset, is what empties the module's 60 s memory.
 * The browser version, with the built app and two tabs: e2e/dca-position-prices.
 */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fmtPct, fmtUsd } from '@/lib/format'
import { computePositionPnl, computePositionStats } from '@/lib/dca/position-stats'
import type { AutonomousOrder } from '@/lib/order-engine'
import type { FillRow } from '@/hooks/useOrderExecutions'
import { NOW, OWNER, order } from './positions-fixtures'

vi.mock('wagmi', () => ({ useAccount: () => ({ address: '0xd44d00000000000000000000000000000000962d', isConnected: true }) }))
vi.mock('@/lib/sounds', () => ({ playClick: vi.fn(), playTouchMP3: vi.fn() }))

import DCADashboard from '@/components/dca/DCADashboard'
import DCAPositionStats from '@/components/dca/DCAPositionStats'
import { DcaOrdersList } from './DcaOrdersList'
import { PositionSummary } from './PositionSummary'

const BASE = 8453
const ARB = 42161
const ETH = 1
const noop = () => {}
const listProps = { history: [], latestEvent: null, connectedChainId: BASE, onCancel: noop, onCancelAll: noop, onRemove: noop, onCreate: noop }
const UIS = [['v1', DCADashboard, DCAPositionStats], ['v2', DcaOrdersList, PositionSummary]] as const

// ── fixtures ──────────────────────────────────────────────────────────────────

const token = (k: number) => `0x${(0xabc000 + k).toString(16).padStart(40, '0')}`
const USD = token(0)
/** Different on every chain for the same address, so a chain mix-up shows. Every 7th token has no price. */
const priceOf = (chainId: number, address: string): number | undefined => {
  const k = parseInt(address.slice(-6), 16) - 0xabc000
  if (k === 0) return 1
  return k % 7 === 0 ? undefined : 10 + k + chainId / 1000
}
const fillOf = (i: number, n = 1): FillRow[] =>
  Array.from({ length: n }, (_, k) => ({
    id: `f${i}-${k}`, execution_number: k + 1, tx_hash: `0x${String(i * 10 + k).padStart(64, '0')}`, status: 'confirmed',
    amount_in: '50000000', amount_out: String(3n * 10n ** 18n + BigInt(i) * 10n ** 15n), created_at: new Date(NOW - 3_600_000 * (n - k)).toISOString(),
  }))

/** `n` active positions over `chains`. Each has its own output token; with `ownInput`, its own pair. Their next buy is already due, so no
 *  card keeps a countdown running: two minutes of fake time stay cheap. */
function positions(n: number, chains: number[], { ownInput = false } = {}): AutonomousOrder[] {
  return Array.from({ length: n }, (_, i) => order({
    id: `pos${i}`, chainId: chains[i % chains.length],
    order: { tokenIn: (ownInput ? token(1000 + i) : USD) as `0x${string}`, tokenOut: token(1 + i) as `0x${string}`, dcaInterval: 60n },
  }))
}

/** The P&L text the card must show: the lib's formula on the route's prices, no shared module involved. */
function expectedPnl(o: AutonomousOrder, fills: FillRow[], chainId = o.chainId ?? 1): string | null {
  const stats = computePositionStats(fills, { dcaTotal: o.dcaTotal, tokenInDecimals: o.tokenInDecimals, tokenOutDecimals: o.tokenOutDecimals })
  const pnl = computePositionPnl(stats, { priceIn: priceOf(chainId, o.order.tokenIn as string), priceOut: priceOf(chainId, o.order.tokenOut as string) })
  if (!pnl) return null
  const sign = pnl.pnlUsd >= 0 ? '+' : '−'
  return `${sign}${fmtUsd(Math.abs(pnl.pnlUsd))}${pnl.pnlPct != null ? `(${sign}${fmtPct(Math.abs(pnl.pnlPct), 1)})` : ''}`
}

// ── the fake server ───────────────────────────────────────────────────────────

type Mode = 'ok' | number | 'network' | 'no prices field' | 'not json'
const server = { mode: 'ok' as Mode, fills: new Map<string, FillRow[]>(), calls: [] as Array<{ chainId: number; tokens: string[]; at: number }> }
const answerAfter = (ms: number, make: () => Response) =>
  new Promise<Response>((resolve, reject) => setTimeout(() => { try { resolve(make()) } catch (e) { reject(e) } }, ms))

function fakeFetch(input: string): Promise<Response> {
  const url = new URL(input, 'http://localhost')
  const ex = /^\/api\/orders\/pos(\d+)\/executions$/.exec(url.pathname)
  if (ex) return answerAfter(20 + ((Number(ex[1]) * 53) % 900), () => Response.json({ executions: server.fills.get(`pos${ex[1]}`) ?? [], order: null }))
  if (url.pathname !== '/api/portfolio/prices') throw new Error(`unexpected fetch ${input}`)
  const tokens = (url.searchParams.get('tokens') ?? '').split(',')
  const chainId = Number(url.searchParams.get('chainId'))
  const mode = server.mode
  server.calls.push({ chainId, tokens, at: Date.now() })
  return answerAfter(120, () => {
    if (mode === 'network') throw new TypeError('Failed to fetch')
    if (mode === 'no prices field') return Response.json({})
    if (mode === 'not json') return new Response('<html>', { status: 200 })
    if (mode !== 'ok') return Response.json({ error: 'refused' }, { status: mode })
    if (tokens.some((t) => !/^0x[a-fA-F0-9]{40}$/.test(t))) return Response.json({ error: 'Invalid token address format' }, { status: 400 })
    if (tokens.length > 100) return Response.json({ error: 'Too many tokens' }, { status: 400 })
    return Response.json({ prices: Object.fromEntries(tokens.map((t) => [t.toLowerCase(), priceOf(chainId, t)]).filter(([, p]) => p !== undefined)) })
  })
}

/** Let `ms` go by in small steps: React commits only when an `act` ends, so each step is a moment at which some cards get their fills. */
async function pass(ms: number) {
  const step = ms > 5_000 ? 10_000 : 100
  for (let left = ms; left > 0; left -= step) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(step, left)) })
}

/** Long enough for the slowest card: its fills (919 ms at most), then one price answer (120 ms). */
const LOADED = 1_500

/** Every "Position summary" block on the page, in order. */
function blocks(root: ParentNode = document): HTMLElement[] {
  const v2 = [...root.querySelectorAll<HTMLElement>('[data-testid="position-summary"]')]
  return v2.length ? v2 : [...root.querySelectorAll('p')].filter((p) => p.textContent === 'Position summary').map((p) => p.parentElement as HTMLElement)
}
/** What each block says after "P&L vs spot", or null when it has no such line. */
const pnls = (root?: ParentNode) => blocks(root).map((b) => /P&L vs spot(.+)$/.exec(b.textContent ?? '')?.[1] ?? null)

let hour = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW + ++hour * 3_600_000)
  server.mode = 'ok'
  server.calls = []
  server.fills = new Map()
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (q: string) => ({ matches: false, media: q, addEventListener: noop, removeEventListener: noop }) })
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const withFills = (list: AutonomousOrder[]) => {
  list.forEach((o, i) => server.fills.set(o.id, fillOf(i)))
  return list
}

describe.each(UIS)('%s · one read per chain for the whole list', (_ui, List, Card) => {
  it.each([[1], [6], [20], [50]])('%i positions on one chain, fills landing one by one: one request, every card right', async (n) => {
    const list = withFills(positions(n, [BASE]))
    render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(blocks()).toHaveLength(n)
    expect(pnls()).toEqual(list.map((o, i) => expectedPnl(o, fillOf(i))))
    expect(server.calls).toHaveLength(1)
    await pass(120_000) // an idle page asks nothing more
    expect(server.calls).toHaveLength(1)
  })

  it('50 positions over three chains: one request per chain, each with that chain\'s tokens and prices', async () => {
    const list = withFills(positions(50, [BASE, ARB, ETH]))
    render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(pnls()).toEqual(list.map((o, i) => expectedPnl(o, fillOf(i))))
    expect(server.calls.map((c) => c.chainId).sort((a, b) => a - b)).toEqual([ETH, BASE, ARB])
    for (const c of server.calls) {
      const own = new Set(list.filter((o) => o.chainId === c.chainId).flatMap((o) => [o.order.tokenIn, o.order.tokenOut] as string[]))
      expect(new Set(c.tokens)).toEqual(own)
    }
  })

  it('150 distinct tokens: two requests, none over 100 addresses, nothing asked twice', async () => {
    const list = withFills(positions(75, [BASE], { ownInput: true }))
    render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(server.calls).toHaveLength(2)
    expect(server.calls.map((c) => c.tokens.length).sort((a, b) => a - b)).toEqual([50, 100])
    expect(new Set(server.calls.flatMap((c) => c.tokens)).size).toBe(150)
    expect(pnls()).toEqual(list.map((o, i) => expectedPnl(o, fillOf(i))))
  })

  it('the list closed and opened again: nothing asked inside 60 s, one request after', async () => {
    const list = withFills(positions(6, [BASE]))
    const want = list.map((o, i) => expectedPnl(o, fillOf(i)))
    const first = render(<List active={list} {...listProps} />)
    await pass(LOADED)
    first.unmount()
    const second = render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(pnls()).toEqual(want)
    expect(server.calls).toHaveLength(1)
    second.unmount()
    await pass(60_000)
    render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(pnls()).toEqual(want)
    expect(server.calls).toHaveLength(2)
  })

  it('positions with nothing filled ask nothing on their own', async () => {
    render(<List active={positions(6, [BASE])} {...listProps} />)
    await pass(5_000)
    expect(blocks()).toHaveLength(0)
    expect(server.calls).toHaveLength(0)
  })

  it('one order with a malformed token address leaves the other cards their values', async () => {
    const list = withFills(positions(5, [BASE]))
    list[2] = order({ id: 'pos2', chainId: BASE, order: { tokenIn: USD as `0x${string}`, tokenOut: '0x1234' as `0x${string}`, dcaInterval: 60n } })
    render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(pnls()).toEqual(list.map((o, i) => (i === 2 ? null : expectedPnl(o, fillOf(i)))))
    expect(server.calls).toHaveLength(1)
    expect(server.calls[0].tokens).not.toContain('0x1234')
  })

  it.each<[Mode]>([[429], [500], ['network'], ['no prices field'], ['not json']])('the route fails (%s): the summary without a P&L, and one new request no sooner than 60 s', async (mode) => {
    const list = withFills(positions(6, [BASE]))
    server.mode = mode
    const first = render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(blocks()).toHaveLength(6)
    expect(pnls()).toEqual(Array(6).fill(null))
    expect(server.calls).toHaveLength(1)
    const failedAt = server.calls[0].at + 120 // when the answer arrived
    server.mode = 'ok'

    first.unmount()
    const second = render(<List active={list} {...listProps} />)
    await pass(failedAt + 59_000 - Date.now())
    expect(server.calls).toHaveLength(1)
    expect(pnls()).toEqual(Array(6).fill(null))

    second.unmount()
    await pass(failedAt + 60_000 - Date.now())
    render(<List active={list} {...listProps} />)
    await pass(LOADED)
    expect(server.calls).toHaveLength(2)
    expect(pnls()).toEqual(list.map((o, i) => expectedPnl(o, fillOf(i))))
  })

  // ── one card, its props changing under it ───────────────────────────────────
  const card = (o: AutonomousOrder, over: { chainId?: number; fills?: FillRow[] } = {}) => (
    <Card
      orderId={o.id} wallet={OWNER} tokenIn={o.order.tokenIn as string} tokenOut={o.order.tokenOut as string} tokenInSymbol="USDC" tokenOutSymbol="WETH"
      tokenInDecimals={6} tokenOutDecimals={18} chainId={over.chainId ?? BASE} dcaTotal={o.dcaTotal} fills={over.fills ?? fillOf(0)}
    />
  )
  const [one] = positions(1, [BASE])

  it('chain switch: the previous chain\'s price is gone at once, then this chain\'s price shows', async () => {
    const r = render(card(one))
    await pass(500)
    expect(pnls()).toEqual([expectedPnl(one, fillOf(0), BASE)])
    r.rerender(card(one, { chainId: ARB }))
    expect(pnls()).toEqual([null])
    await pass(500)
    expect(pnls()).toEqual([expectedPnl(one, fillOf(0), ARB)])
    expect(expectedPnl(one, fillOf(0), ARB)).not.toBe(expectedPnl(one, fillOf(0), BASE))
  })

  it.each<[string, number, Mode]>([['whose read fails', ARB, 500], ['that has no portfolio prices', 10, 'ok']])('chain switch to a chain %s: never the previous chain\'s price', async (_n, chainId, mode) => {
    const r = render(card(one))
    await pass(500)
    expect(pnls()).toEqual([expectedPnl(one, fillOf(0), BASE)])
    server.mode = mode
    r.rerender(card(one, { chainId }))
    expect(pnls()).toEqual([null])
    await pass(5_000)
    expect(pnls()).toEqual([null])
  })

  it('a new fill: the value follows the fill at once, the price is not asked again inside 60 s, and once after', async () => {
    const r = render(card(one))
    await pass(500)
    r.rerender(card(one, { fills: fillOf(0, 2) }))
    expect(pnls()).toEqual([expectedPnl(one, fillOf(0, 2))])
    await pass(1_000)
    expect(server.calls).toHaveLength(1)
    await pass(60_000)
    r.rerender(card(one, { fills: fillOf(0, 3) }))
    await pass(1_000)
    expect(server.calls).toHaveLength(2)
    expect(pnls()).toEqual([expectedPnl(one, fillOf(0, 3))])
  })

  it('a later read that fails keeps the value already on the card', async () => {
    const r = render(card(one))
    await pass(61_000)
    server.mode = 500
    r.rerender(card(one, { fills: fillOf(0, 2) }))
    await pass(1_000)
    expect(server.calls).toHaveLength(2)
    expect(pnls()).toEqual([expectedPnl(one, fillOf(0, 2))])
  })
})

it('v1 and v2 cards on one page share the read', async () => {
  const list = withFills(positions(4, [BASE]))
  const v1 = render(<DCADashboard active={list} {...listProps} />)
  const v2 = render(<DcaOrdersList active={list} {...listProps} />)
  await pass(LOADED)
  expect(pnls(v1.container)).toEqual(pnls(v2.container))
  expect(pnls(v1.container)).toEqual(list.map((o, i) => expectedPnl(o, fillOf(i))))
  expect(server.calls).toHaveLength(1)
})
