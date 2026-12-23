// @vitest-environment node
/**
 * [goal 189, commit 3] The backfill script's pass for order executions (scripts/swaps/backfill-usd-lib.ts), on made-up rows
 * through the fake database of the swap-log tests. No network, no production database. Each case names what it pins.
 */
import { describe, it, expect, vi } from 'vitest'

// The page's own count, to compare with what the script counts (route.ts takes these at import).
vi.mock('@/lib/supabase', () => ({ getSupabase: () => null, getSupabaseLogger: () => null, isSupabaseEnabled: () => false }))

import { computeDashboard } from '@/app/api/analytics/route'
import { createFakeSwapsDb, type FakeSwapsDb } from '@/test-utils/fake-swaps-db'
import {
  EXECUTION_COLUMNS, countedExecutions, runExecutions, supabaseExecutionsDb,
  type ExecutionTotals, type ExecutionsClient, type ExecutionsDb, type PriceAt, type Row,
} from './backfill-usd-lib'

const USDC = `0x${'11'.repeat(20)}`
const WETH = `0x${'22'.repeat(20)}`
const SKY = `0x${'33'.repeat(20)}`
const WALLET = `0x${'aa'.repeat(20)}`
/** A made-up hash, distinct per name (the name is padded first, so '2' and '22' differ). */
const TX = (name: string) => `0x${name.padStart(4, '0').repeat(16)}`
const UNIT: Record<string, { decimals: number; usd: number }> = { [USDC]: { decimals: 6, usd: 1 }, [WETH]: { decimals: 18, usd: 2500 }, [SKY]: { decimals: 18, usd: 0.07 } }
const sec = (iso: string) => Date.parse(iso) / 1000

/** `whole` units of a token in its smallest unit. */
const raw = (token: string, whole: number) => (BigInt(Math.round(whole * 1000)) * 10n ** BigInt(UNIT[token].decimals - 3)).toString()

function priceFn(over: { missing?: string[]; throwFor?: string[] } = {}) {
  const asked: Array<{ chainId: number; token: string; raw: string; atSec: number }> = []
  const price: PriceAt = async (chainId, token, rawAmount, atSec) => {
    asked.push({ chainId, token, raw: rawAmount, atSec })
    if (over.throwFor?.includes(token)) throw new Error('SECRET-ERROR-TEXT')
    if (over.missing?.includes(token) || !UNIT[token]) return null
    return (Number(rawAmount) / 10 ** UNIT[token].decimals) * UNIT[token].usd
  }
  return { price, asked }
}

const SYMBOL: Record<string, string> = { [USDC]: 'USDC', [WETH]: 'WETH', [SKY]: 'SKY' }

/** An execution that sold `sold` of `tokenIn` (the order's per-fill amount) for `bought` of `tokenOut`. */
function exec(id: string, day: number, tokenIn: string, sold: number, tokenOut: string, bought: number, over: Row = {}, order: Row = {}): Row {
  const total = Number(order.dca_total ?? 1)
  return {
    id, created_at: `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`, status: 'confirmed', tx_hash: TX(id.replace(/\D/g, '') || 'e'),
    amount_in: raw(tokenIn, sold), amount_out: bought === 0 ? '0' : raw(tokenOut, bought), amount_in_usd: null, order_id: `o-${id}`,
    orders: {
      wallet: WALLET, order_type: total > 1 ? 'dca' : 'limit', token_in: tokenIn, token_in_symbol: SYMBOL[tokenIn], token_out: tokenOut,
      token_out_symbol: SYMBOL[tokenOut], chain_id: 8453, dca_total: total, amount_in: raw(tokenIn, sold * total), status: 'executed', ...order,
    },
    ...over,
  }
}

const SWAP_TX = TX('9')
const SWAPS: Row[] = [{ id: 's1', created_at: '2026-12-09T10:00:00.000Z', status: 'confirmed', tx_hash: SWAP_TX, amount_in_usd: 50, chain_id: 8453, token_in_symbol: 'USDC', amount_in: '50000000' }]

const ROWS: Row[] = [
  exec('x1-dca-chunk', 18, USDC, 100, WETH, 0.04, {}, { dca_total: 4 }),
  exec('x2-unknown-symbol', 17, SKY, 1000, USDC, 28),
  exec('x3-three-times', 16, SKY, 10_000, USDC, 1),
  exec('x4-ceiling', 15, USDC, 1_000_000, WETH, 400),
  exec('x5-no-bought-amount', 14, USDC, 80, WETH, 0),
  exec('x6-stored', 13, USDC, 60, WETH, 0.02, { amount_in_usd: 55 }),
  exec('x7-failed', 12, USDC, 70, WETH, 0.02, { status: 'failed' }),
  exec('x8-no-order', 11, USDC, 70, WETH, 0.02, { orders: null }),
  exec('x9-in-swaps', 10, USDC, 70, WETH, 0.02, { tx_hash: SWAP_TX }),
  exec('x10-older-row', 9, USDC, 25, WETH, 0.01, { amount_in: raw(USDC, 100) }, { dca_total: 4 }),
  exec('x11-newer-of-two', 8, USDC, 40, WETH, 0.016, { tx_hash: TX('7') }),
  exec('x12-older-of-two', 7, USDC, 40, WETH, 0.016, { tx_hash: TX('7') }),
]

function freshDb(rows: Row[] = ROWS, swaps: Row[] = SWAPS): FakeSwapsDb {
  return createFakeSwapsDb({ swaps, tables: { order_executions: rows.map((r) => ({ ...r })) } })
}

async function go(db: FakeSwapsDb, opts: { apply?: boolean; price?: PriceAt; db?: ExecutionsDb; checkChain?: (c: number) => Promise<boolean> } = {}) {
  const lines: string[] = []
  const result = await runExecutions({
    db: opts.db ?? supabaseExecutionsDb(db.service as never), price: opts.price ?? priceFn().price, apply: opts.apply ?? false,
    out: (l) => { lines.push(l) }, checkChain: opts.checkChain,
  })
  return { lines, result, totals: result as ExecutionTotals }
}

const rowById = (db: FakeSwapsDb, id: string) => db.rows('order_executions').find((r) => r.id === id) as Row
const line = (lines: string[], id: string) => lines.find((l) => l.includes(`id=${id.slice(0, 8)} `)) as string
const updates = (db: FakeSwapsDb) => db.ops.filter((o) => o.kind === 'update')

describe('the dry run (the default): one line per execution with no value, and totals of their own', () => {
  it('prints the lines and the totals, prices nothing it should not, writes nothing', async () => {
    const db = freshDb()
    const { lines, totals } = await go(db)
    // CHANGED EXPECTATION (GOAL 191): `table_today` AND THE THREE TOTALS BELOW. THE PAGE NO LONGER VALUES AN EXECUTION WITH NO STORED VALUE BY
    // THE TYPED TABLE (WAS 100.00, 1000000.00, 80.00, 25.00 AND 40.00 FOR THE FIVE LINES THAT HAVE ONE; TOTALS 1000300.00, 10373.00, -989927.00),
    // SO WHAT IT COUNTS TODAY FOR THEM IS 0.00. THE SCRIPT'S OWN RULES AND ITS `proposed=` VALUES ARE UNCHANGED.
    expect(lines).toEqual([
      '',
      'order executions (DCA, limit, stop-loss), counted apart from the swaps:',
      '2026-12-18 10:00 UTC | execution id=x1-dca-c | chain=8453 | USDC -> WETH | sold_raw=100000000 | bought_raw=40000000000000000 | table_today=0.00 | proposed=100.00 side=sold source=defillama',
      '2026-12-17 10:00 UTC | execution id=x2-unkno | chain=8453 | SKY -> USDC | sold_raw=1000000000000000000000 | bought_raw=28000000 | table_today=0.00 | proposed=70.00 side=sold source=defillama',
      '2026-12-16 10:00 UTC | execution id=x3-three | chain=8453 | SKY -> USDC | sold_raw=10000000000000000000000 | bought_raw=1000000 | table_today=0.00 | proposed=3.00 side=sold source=defillama capped=yes',
      '2026-12-15 10:00 UTC | execution id=x4-ceili | chain=8453 | USDC -> WETH | sold_raw=1000000000000 | bought_raw=400000000000000000000 | table_today=0.00 | proposed=10000.00 side=sold source=defillama capped=yes',
      '2026-12-14 10:00 UTC | execution id=x5-no-bo | chain=8453 | USDC -> WETH | sold_raw=80000000 | bought_raw=- | table_today=0.00 | left=bought_unpriced',
      '2026-12-09 10:00 UTC | execution id=x10-olde | chain=8453 | USDC -> WETH | sold_raw=25000000 | bought_raw=10000000000000000 | table_today=0.00 | proposed=25.00 side=sold source=defillama | recorded_amount_in=100000000',
      '2026-12-08 10:00 UTC | execution id=x11-newe | chain=8453 | USDC -> WETH | sold_raw=40000000 | bought_raw=16000000000000000 | table_today=0.00 | proposed=40.00 side=sold source=defillama',
      '',
      'mode: DRY RUN (nothing written)',
      'confirmed order executions read: 11',
      'order executions the page counts: 8',
      'order executions with no stored USD value: 7',
      'order executions priced: 6 (held to the 10000 USD ceiling: 1)',
      'order executions left unpriced: 1 (no price: 0, sold priced but bought not: 1, read failed: 0)',
      'order executions total on the page today: 55.00',
      'proposed order executions total: 10293.00',
      'order executions difference: +10238.00',
    ])
    expect(totals).toMatchObject({ read: 11, counted: 8, candidates: 7, priced: 6, atCeiling: 1, left: 1, written: 0 })
    expect(updates(db)).toEqual([])
  })

  it('never prints a wallet or a transaction hash, and reads no wallet at all', async () => {
    const db = freshDb()
    const { lines } = await go(db, { apply: true })
    const text = lines.join('\n')
    expect(text).not.toContain(WALLET)
    expect(text).not.toContain(SWAP_TX)
    expect(text).not.toMatch(/0x[0-9a-f]{40,}/i)
    expect(text).not.toMatch(/wallet|tx_hash/)
    for (const op of db.ops.filter((o) => o.kind === 'select')) expect(String(op.detail)).not.toMatch(/wallet|claimed|signature/)
    expect(EXECUTION_COLUMNS).not.toMatch(/wallet/)
  })

  it('a symbol with control characters and a raw amount that is not digits are never printed as they are', async () => {
    const hostile = exec('x20-hostile', 6, USDC, 10, WETH, 0.004, { amount_out: 'SECRET-TEXT\u001b[2J' }, { token_in_symbol: 'A\u001b[2J\nB', amount_in: 'SECRET-AMOUNT' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { lines } = await go(freshDb([hostile], []))
    const printed = line(lines, 'x20-hostile')
    expect(printed).not.toMatch(/[\u0000-\u001f\u007f]/)
    expect(printed).toContain('sold_raw=- | bought_raw=-')
    expect(printed).toContain('left=no_price')
    expect(lines.join('\n')).not.toContain('SECRET')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('only where amount_in_usd is null: a stored value is never priced and never overwritten', () => {
  it('a stored value, 0 included, is not a candidate; only null rows are priced and written', async () => {
    const zero = exec('x21-zero', 6, USDC, 90, WETH, 0.03, { amount_in_usd: 0 })
    const db = freshDb([...ROWS, zero])
    const { price, asked } = priceFn()
    await go(db, { apply: true, price })
    expect(asked.filter((a) => a.atSec === sec('2026-12-13T10:00:00.000Z') || a.atSec === sec('2026-12-06T10:00:00.000Z'))).toEqual([])
    expect(rowById(db, 'x6-stored').amount_in_usd).toBe(55)
    expect(rowById(db, 'x21-zero').amount_in_usd).toBe(0)
  })

  it('APPLY: one conditional update per priced row, amount_in_usd alone; nothing else of any row changes', async () => {
    const db = freshDb()
    const before = new Map(db.rows('order_executions').map((r) => [String(r.id), JSON.stringify(r)]))
    const { totals, lines } = await go(db, { apply: true })
    expect(totals).toMatchObject({ written: 6, changedMeanwhile: 0, writeFailed: 0 })
    expect(lines.at(-1)).toBe('written: 6, changed meanwhile (left): 0, write failed: 0')
    const writes = updates(db)
    expect(writes).toHaveLength(6)
    for (const w of writes) {
      expect(w.table).toBe('order_executions')
      expect(Object.keys(w.detail as object)).toEqual(['amount_in_usd'])
      expect(w.filters.slice(1)).toEqual(['status=eq.confirmed', 'amount_in_usd=is.null'])
    }
    const written = writes.map((w) => w.filters[0].replace('id=eq.', ''))
    for (const r of db.rows('order_executions')) {
      if (!written.includes(String(r.id))) expect(JSON.stringify(r), String(r.id)).toBe(before.get(String(r.id)))
    }
    expect(rowById(db, 'x1-dca-chunk').amount_in_usd).toBe(100)
    expect(rowById(db, 'x4-ceiling').amount_in_usd).toBe(10_000)
  })

  it('a value stored, or a status changed, between the read and the write is never overwritten', async () => {
    const db = freshDb()
    const real = supabaseExecutionsDb(db.service as never)
    const racing: ExecutionsDb = {
      async readExecutions(limit) {
        const rows = await real.readExecutions(limit)
        rowById(db, 'x1-dca-chunk').amount_in_usd = 5
        rowById(db, 'x2-unknown-symbol').status = 'failed'
        return rows
      },
      readCountedSwapTransactions: (limit) => real.readCountedSwapTransactions(limit),
      fill: (id, patch) => real.fill(id, patch),
    }
    const { totals } = await go(db, { apply: true, db: racing })
    expect(totals).toMatchObject({ written: 4, changedMeanwhile: 2 })
    expect(rowById(db, 'x1-dca-chunk').amount_in_usd).toBe(5)
    expect(rowById(db, 'x2-unknown-symbol').amount_in_usd).toBeNull()
  })

  it('a second apply run finds nothing to fill except what a failed read left behind', async () => {
    const db = freshDb()
    const first = await go(db, { apply: true, price: priceFn({ throwFor: [SKY] }).price })
    expect(first.totals.leftByReason.read_failed).toBe(2)
    const second = await go(db, { apply: true })
    expect(second.totals).toMatchObject({ candidates: 3, written: 2, left: 1 })
    const third = await go(db, { apply: true })
    expect(third.totals).toMatchObject({ candidates: 1, written: 0 })
  })

  it('a write the database refuses is counted', async () => {
    const db = freshDb()
    const real = supabaseExecutionsDb(db.service as never)
    const refusing: ExecutionsDb = { ...real, fill: async () => 'error' }
    expect((await go(db, { apply: true, db: refusing })).totals).toMatchObject({ written: 0, writeFailed: 6 })
  })
})

describe('only executions the page counts', () => {
  it('not confirmed, no parent order, a transaction a swap already counts, an older twin of a transaction: never priced', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    await go(db, { apply: true, price })
    for (const day of ['12', '11', '10', '07']) expect(asked.filter((a) => a.atSec === sec(`2026-12-${day}T10:00:00.000Z`)), day).toEqual([])
    for (const id of ['x7-failed', 'x8-no-order', 'x9-in-swaps', 'x12-older-of-two']) expect(rowById(db, id).amount_in_usd, id).toBeNull()
  })

  it('the script counts exactly the fills the page counts (differential against computeDashboard)', () => {
    const newestFirst = ROWS.filter((r) => r.status === 'confirmed')
    const page = computeDashboard(SWAPS, newestFirst).allTime.tradeCount - SWAPS.length
    expect(countedExecutions(newestFirst, SWAPS)).toHaveLength(page)
    expect(page).toBe(8)
  })

  it('a row that is not confirmed is not counted even when the database hands it back (defence in depth: the read already asks for confirmed only)', () => {
    const failed = ROWS.filter((r) => r.status === 'failed')
    expect(failed).toHaveLength(1)
    expect(countedExecutions(failed, [])).toEqual([])
  })

  it('a swap the page does not count (not confirmed) hides no execution', async () => {
    const db = freshDb(ROWS, [{ ...SWAPS[0], status: 'pending' }])
    const { totals } = await go(db)
    expect(totals.counted).toBe(9)
  })
})

describe('the sold side at the fill\'s time by the second source, cross-checked against the bought side', () => {
  it('each side is asked at the row\'s own time; the sold amount is one chunk of the order, not the row\'s amount_in', async () => {
    const { price, asked } = priceFn()
    await go(freshDb(), { price })
    const older = asked.filter((a) => a.atSec === sec('2026-12-09T10:00:00.000Z'))
    expect(older.map((a) => [a.token, a.raw])).toEqual([[USDC, '25000000'], [WETH, '10000000000000000']])
    expect(older.every((a) => a.chainId === 8453)).toBe(true)
  })

  it('the 3-times rule: 700 sold for 1 bought is stored as 3', async () => {
    const db = freshDb()
    await go(db, { apply: true })
    expect(rowById(db, 'x3-three-times').amount_in_usd).toBe(3)
  })

  it('at most 10 000 USD per row, and the totals count the rows the ceiling held down', async () => {
    const db = freshDb()
    const { totals } = await go(db, { apply: true })
    expect(rowById(db, 'x4-ceiling').amount_in_usd).toBe(10_000)
    expect(totals.atCeiling).toBe(1)
  })

  it('a bought side nobody prices, or with no amount recorded ("0"): LEFT, never written from the sold side alone and never written as 0', async () => {
    const db = freshDb()
    const { lines } = await go(db, { apply: true, price: priceFn({ missing: [WETH] }).price })
    expect(rowById(db, 'x1-dca-chunk').amount_in_usd).toBeNull()
    expect(line(lines, 'x1-dca-chunk')).toContain('left=bought_unpriced')
    expect(rowById(db, 'x5-no-bought-amount').amount_in_usd).toBeNull()
    expect(line(lines, 'x5-no-bought-amount')).toContain('left=bought_unpriced')
  })

  it('a sold side nobody prices, or a sold amount of 0: left=no_price', async () => {
    const nothingSold = exec('x22-empty', 6, USDC, 10, WETH, 0.004, {}, { amount_in: '0' })
    const db = freshDb([...ROWS, nothingSold])
    const { lines } = await go(db, { apply: true, price: priceFn({ missing: [SKY] }).price })
    expect(line(lines, 'x2-unknown-symbol')).toContain('left=no_price')
    expect(line(lines, 'x22-empty')).toContain('left=no_price')
    expect(rowById(db, 'x22-empty').amount_in_usd).toBeNull()
  })

  it('a price read that FAILED is left=read_failed, the run goes on, the error text is nowhere', async () => {
    const db = freshDb()
    const { lines, totals } = await go(db, { apply: true, price: priceFn({ throwFor: [SKY] }).price })
    expect(totals.leftByReason).toEqual({ no_price: 0, bought_unpriced: 1, read_failed: 2 })
    expect(totals.written).toBe(4)
    expect(lines.join('\n')).not.toContain('SECRET-ERROR-TEXT')
  })
})

describe('the chain check and the database error kinds', () => {
  it('a chain that does not answer ends the pass before any execution is priced: no line, no write', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    const checked: number[] = []
    const { result, lines } = await go(db, { apply: true, price, checkChain: async (c) => { checked.push(c); return false } })
    expect(result).toEqual({ chainUnreadable: 8453 })
    expect(checked).toEqual([8453])
    expect(lines).toEqual([])
    expect(asked).toEqual([])
    expect(updates(db)).toEqual([])
  })

  it('a chain with no execution to price is not asked', async () => {
    const stored = exec('x23-mainnet', 6, USDC, 10, WETH, 0.004, { amount_in_usd: 10 }, { chain_id: 1 })
    const checked: number[] = []
    await go(freshDb([...ROWS, stored]), { checkChain: async (c) => { checked.push(c); return true } })
    expect(checked).toEqual([8453])
  })

  /** A client whose reads of `failing` answer `answer`; the other table answers an empty page. */
  function clientFailing(failing: 'swaps' | 'order_executions', answer: { data: null; error: unknown; status: number }): ExecutionsClient {
    return {
      from: (table: string) => {
        const read = {
          eq: () => read, is: () => read, not: () => read, order: () => read,
          range: async () => (table === failing ? answer : { data: [], error: null, status: 200 }),
        }
        return { select: () => read, update: () => { throw new Error('must not be called') } }
      },
    } as unknown as ExecutionsClient
  }

  it.each(['order_executions', 'swaps'] as const)('a failed read of %s is named by its kind, with no line and no write', async (table) => {
    for (const [status, kind] of [[401, 'auth'], [400, 'query'], [0, 'network']] as const) {
      const db = supabaseExecutionsDb(clientFailing(table, { data: null, error: { code: '42703', message: 'SECRET column amount_in_usd does not exist' }, status }))
      const { result, lines } = await go(freshDb(), { apply: true, db })
      expect(result, String(status)).toEqual({ readError: kind })
      expect(lines).toEqual([])
    }
  })

  it('reads in pages: 2500 executions are all read', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => exec(`m${i}`, 1, USDC, 1, WETH, 0.0004, { tx_hash: `0xm${i}`, amount_in_usd: 1 }))
    const { totals } = await go(freshDb(many, []))
    expect(totals).toMatchObject({ read: 2500, counted: 2500, candidates: 0 })
  })
})
