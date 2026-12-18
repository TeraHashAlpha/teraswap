// @vitest-environment node
/**
 * [goal 183, commit 4] scripts/swaps/backfill-usd-lib.ts on a recorded fixture: the twelve rows of the owner's read of
 * 2026-12-18 (src/lib/__fixtures__/analytics-volume-twelve-rows.ts, made-up prices), through the fake database of the
 * swap-log tests. No network, no production database. Each case names what it pins.
 */
import { describe, it, expect } from 'vitest'
import { DECIMALS, PRICES_USD, SKY, T5086, TWELVE_ROWS, USDC, NATIVE, EURCV, WETH_MAINNET } from '@/lib/__fixtures__/analytics-volume-twelve-rows'
import { createFakeSwapsDb, type FakeSwapsDb } from '@/test-utils/fake-swaps-db'
import { APPLY_BATCH, BACKFILL_COLUMNS, decide, run, supabaseBackfillDb, type BackfillDb, type PriceAt, type Totals } from './backfill-usd-lib'

const WALLET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const sec = (iso: string) => Date.parse(iso) / 1000

/** The made-up price of PRICES_USD for `rawAmount` of a token, recording every ask. */
function priceFn(over: { missing?: string[]; throwFor?: string[] } = {}) {
  const asked: Array<{ chainId: number; token: string; atSec: number }> = []
  const price: PriceAt = async (chainId, token, rawAmount, atSec) => {
    asked.push({ chainId, token, atSec })
    if (over.throwFor?.includes(token)) throw new Error('SECRET-ERROR-TEXT')
    if (over.missing?.includes(token)) return null
    const unit = PRICES_USD[`${chainId}:${token}`]
    if (unit === undefined) return null
    return (Number(rawAmount) / 10 ** DECIMALS[token]) * unit
  }
  return { price, asked }
}

function freshDb(extra: Array<Record<string, unknown>> = [], mutate?: (rows: Array<Record<string, unknown>>) => void): FakeSwapsDb {
  const rows = [...TWELVE_ROWS, ...extra].map((r) => ({ ...r }))
  mutate?.(rows)
  return createFakeSwapsDb({ swaps: rows })
}

async function go(db: FakeSwapsDb, opts: { apply: boolean; price?: PriceAt; db?: BackfillDb }) {
  const lines: string[] = []
  const totals = await run({ db: opts.db ?? supabaseBackfillDb(db.service as never), price: opts.price ?? priceFn().price, apply: opts.apply, out: (l) => { lines.push(l) } })
  return { lines, totals: totals as Totals }
}

const rowById = (db: FakeSwapsDb, id: string) => db.rows().find((r) => r.id === id) as Record<string, unknown>

describe('the dry run on the twelve rows (the default: nothing is written)', () => {
  it('reads the confirmed rows, finds the three that have no value on either side, prices them at their own time, and prints the totals', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    const { lines, totals } = await go(db, { apply: false, price })
    expect(lines).toEqual([
      '2026-12-18 09:53 UTC | id=r2 | chain=1 | SKY -> 0x5086...0c72 | sold_raw=15618951006835366823986 | bought_raw=437000000000000000000 | verified=yes | table_today=0.00 | proposed=1093.33 side=sold source=defillama',
      '2026-12-12 20:42 UTC | id=r5 | chain=1 | EURCV -> USDC | sold_raw=100000000000000000000 | bought_raw=116000000 | verified=yes | table_today=0.00 | proposed=110.00 side=sold source=defillama',
      '2026-12-10 09:04 UTC | id=r10 | chain=1 | 0x5086...0c72 -> SKY | sold_raw=57449825963825288394 | bought_raw=2000000000000000000000 | verified=yes | table_today=0.00 | proposed=143.62 side=sold source=defillama',
      '',
      'mode: DRY RUN (nothing written)',
      'confirmed swaps read: 7',
      'rows with both USD values empty: 3',
      'rows priced: 3',
      'rows left unpriced: 0 (no price: 0, read failed: 0, ETH-in router rule: 0)',
      'page total today (swaps only, order executions not read): 515.56',
      'proposed total: 1862.51',
      'difference: +1346.95',
    ])
    expect(totals).toMatchObject({ confirmedRows: 7, candidates: 3, priced: 3, left: 0 })
    // Each side was priced at the row's own time (seconds), not now.
    expect(asked.filter((a) => a.token === SKY).map((a) => a.atSec).sort()).toEqual([sec('2026-12-10T09:04:00.000Z'), sec('2026-12-18T09:53:00.000Z')])
    // Writes nothing.
    expect(db.writes()).toEqual([])
  })

  it('reads no wallet and no transaction hash, so neither can be printed', async () => {
    const db = freshDb()
    const { lines } = await go(db, { apply: false })
    const selects = db.ops.filter((o) => o.kind === 'select' && o.table === 'swaps').map((o) => String(o.detail))
    expect(selects.length).toBeGreaterThan(0)
    for (const text of selects) {
      expect(text).toBe(BACKFILL_COLUMNS)
      expect(text).not.toMatch(/wallet|tx_hash|claimed/)
    }
    const out = lines.join('\n')
    expect(out).not.toContain(WALLET)
    expect(out).not.toMatch(/0x0{40,}/)
    expect(out).not.toMatch(/tx_hash|wallet/)
  })

  it('a row that already has a value, on either side, is not read as a candidate and is never priced', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    await go(db, { apply: false, price })
    // r3 (out value), r4, r9 and r12 (in value) are valued: none of their times was asked.
    for (const at of ['2026-12-16T12:16:00.000Z', '2026-12-16T12:15:00.000Z', '2026-12-11T07:53:00.000Z', '2026-12-07T17:59:00.000Z']) {
      expect(asked.filter((a) => a.atSec === sec(at)), at).toEqual([])
    }
  })

  it('a row that is not confirmed is not read and is never priced (rows 1, 6, 7, 8, 11 are pending)', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    const { totals } = await go(db, { apply: false, price })
    expect(totals.confirmedRows).toBe(7)
    for (const at of ['2026-12-18T10:02:00.000Z', '2026-12-12T15:09:00.000Z', '2026-12-11T21:15:00.000Z', '2026-12-11T21:09:00.000Z', '2026-12-08T10:16:00.000Z']) {
      expect(asked.filter((a) => a.atSec === sec(at)), at).toEqual([])
    }
  })
})

describe('APPLY: only empty values, only on a row still confirmed with both columns still empty', () => {
  it('writes the three priced rows, only the columns it priced, and nothing else of any row changes', async () => {
    const db = freshDb()
    const before = new Map(db.rows().map((r) => [String(r.id), JSON.stringify(r)]))
    const { lines, totals } = await go(db, { apply: true })
    expect(totals).toMatchObject({ written: 3, changedMeanwhile: 0, writeFailed: 0 })
    expect(lines.at(-1)).toBe('written: 3, changed meanwhile (left): 0, write failed: 0')
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: 1093.33, amount_out_usd: 1092.5 })
    expect(rowById(db, 'r5')).toMatchObject({ amount_in_usd: 110, amount_out_usd: 116 })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: 143.62, amount_out_usd: 140 })
    for (const r of db.rows()) {
      if (['r2', 'r5', 'r10'].includes(String(r.id))) continue
      expect(JSON.stringify(r), String(r.id)).toBe(before.get(String(r.id)))
    }
    // The writes are conditional updates, one per row.
    expect(db.writes().map((w) => w.filters)).toEqual([
      ['id=eq.r2', 'status=eq.confirmed', 'amount_in_usd=is.null', 'amount_out_usd=is.null'],
      ['id=eq.r5', 'status=eq.confirmed', 'amount_in_usd=is.null', 'amount_out_usd=is.null'],
      ['id=eq.r10', 'status=eq.confirmed', 'amount_in_usd=is.null', 'amount_out_usd=is.null'],
    ])
  })

  it('running it twice changes nothing the second time', async () => {
    const db = freshDb()
    await go(db, { apply: true })
    const snapshot = JSON.stringify(db.rows())
    const writesAfterFirst = db.writes().length
    const second = await go(db, { apply: true })
    expect(second.totals).toMatchObject({ candidates: 0, priced: 0, written: 0 })
    expect(db.writes()).toHaveLength(writesAfterFirst)
    expect(JSON.stringify(db.rows())).toBe(snapshot)
  })

  it('a value stored (either column), or a status changed, between the read and the write is never overwritten; an untouched row is still written', async () => {
    const db = freshDb([{ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'ok', tx_hash: '0xok', created_at: '2026-12-13T08:00:00.000Z' }])
    const real = supabaseBackfillDb(db.service as never)
    const racing: BackfillDb = {
      async readConfirmed(limit) {
        const rows = await real.readConfirmed(limit)
        rowById(db, 'r2').amount_in_usd = 5 // somebody stored the sold side after we read
        rowById(db, 'r10').amount_out_usd = 7 // somebody stored the bought side after we read
        rowById(db, 'r5').status = 'pending' // and another row stopped being confirmed
        return rows
      },
      fill: (id, patch) => real.fill(id, patch),
    }
    const { totals } = await go(db, { apply: true, db: racing })
    expect(totals).toMatchObject({ written: 1, changedMeanwhile: 3, writeFailed: 0 })
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: 5, amount_out_usd: null })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: null, amount_out_usd: 7 })
    expect(rowById(db, 'r5')).toMatchObject({ status: 'pending', amount_in_usd: null, amount_out_usd: null })
    expect(rowById(db, 'ok')).toMatchObject({ amount_in_usd: 110, amount_out_usd: 116 })
  })

  it('writes in batches: 45 rows are written 20 at a time, never more at once', async () => {
    const extra = Array.from({ length: 45 }, (_, i) => ({ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: `bulk-${i}`, tx_hash: `0xbulk${i}`, created_at: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T10:00:00.000Z` }))
    const db = freshDb(extra)
    const real = supabaseBackfillDb(db.service as never)
    let inFlight = 0
    let peak = 0
    const counting: BackfillDb = {
      readConfirmed: (limit) => real.readConfirmed(limit),
      async fill(id, patch) {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        const result = await real.fill(id, patch)
        inFlight--
        return result
      },
    }
    const { totals } = await go(db, { apply: true, db: counting })
    expect(APPLY_BATCH).toBe(20)
    expect(totals.written).toBe(45 + 3)
    expect(peak).toBe(20)
  })
})

describe('what goes wrong for one row does not stop the run', () => {
  it('a failed price read leaves that row and the run continues: the other rows are priced and written', async () => {
    const db = freshDb()
    const { price } = priceFn({ throwFor: [EURCV] })
    const { lines, totals } = await go(db, { apply: true, price })
    expect(totals).toMatchObject({ candidates: 3, priced: 2, left: 1, written: 2 })
    expect(totals.leftByReason).toEqual({ eth_in_router_rule: 0, no_price: 0, read_failed: 1 })
    expect(lines.find((l) => l.includes('id=r5'))).toContain('left=read_failed')
    expect(rowById(db, 'r5')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(rowById(db, 'r2').amount_in_usd).toBe(1093.33)
    // Fixed words only: the error text is not printed.
    expect(lines.join('\n')).not.toContain('SECRET-ERROR-TEXT')
  })

  it('a token nobody prices leaves that side null: the priced side alone is written, and the page counts it', async () => {
    const db = freshDb()
    const { price } = priceFn({ missing: [T5086] })
    const { totals } = await go(db, { apply: true, price })
    // r2 sold SKY (priced) for T5086 (not): only the sold side. r10 sold T5086 (not) for SKY (priced): only the bought side.
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: 1093.33, amount_out_usd: null })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: null, amount_out_usd: 140 })
    expect(totals).toMatchObject({ priced: 3, left: 0, written: 3 })
  })

  it('both sides unpriced: the row is left as "no_price" and nothing is written', async () => {
    const db = freshDb()
    const { price } = priceFn({ missing: [T5086, SKY] })
    const { totals } = await go(db, { apply: true, price })
    expect(totals.leftByReason.no_price).toBe(2) // r2 (SKY, T5086) and r10 (T5086, SKY)
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
  })

  it('a row that is not confirmed is skipped even when the database hands it back (defence in depth: the read already asks for confirmed only)', async () => {
    const pending = { ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'pend', status: 'pending', created_at: '2026-12-13T08:00:00.000Z' }
    const { price, asked } = priceFn()
    const lines: string[] = []
    const db: BackfillDb = { readConfirmed: async () => [pending], fill: async () => { throw new Error('must not be called') } }
    const totals = (await run({ db, price, apply: true, out: (l) => { lines.push(l) } })) as Totals
    expect(totals).toMatchObject({ candidates: 0, priced: 0 })
    expect(asked).toEqual([])
  })

  it('the database cannot be read: a fixed answer, no write, no line', async () => {
    const lines: string[] = []
    const failing: BackfillDb = { readConfirmed: async () => 'error', fill: async () => { throw new Error('must not be called') } }
    expect(await run({ db: failing, price: priceFn().price, apply: true, out: (l) => { lines.push(l) } })).toBe('read_error')
    expect(lines).toEqual([])
  })

  it('a write the database refuses is counted, and the run reports it', async () => {
    const db = freshDb()
    const real = supabaseBackfillDb(db.service as never)
    const refusing: BackfillDb = { readConfirmed: (l) => real.readConfirmed(l), fill: async () => 'error' }
    const { totals } = await go(db, { apply: true, db: refusing })
    expect(totals).toMatchObject({ written: 0, writeFailed: 3 })
  })
})

describe('the rules of a confirmation apply to the old rows too', () => {
  const sold = (over: Record<string, unknown>) => ({ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'x', ...over, tx_hash: `0x${String(over.id ?? 'x')}` })

  it('the in side more than 3 times the out side: the smaller is stored on both, and the line says capped=3x', async () => {
    // 10 000 SKY at 0.07 = 700; 1 token of 0x5086... at 2.5 = 2.50.
    const db = freshDb([sold({ id: 'cap', token_in: SKY, token_in_symbol: 'SKY', token_out: T5086, token_out_symbol: '0x5086...0c72', amount_in: '10000000000000000000000', amount_out: '1000000000000000000' })])
    const { lines } = await go(db, { apply: true })
    expect(rowById(db, 'cap')).toMatchObject({ amount_in_usd: 2.5, amount_out_usd: 2.5 })
    expect(lines.find((l) => l.includes('id=cap'))).toContain('capped=3x')
  })

  it('an ETH-in router row is left as it is (ADR-029 8.2): never priced, never written, listed with its reason', async () => {
    const db = freshDb([sold({ id: 'eth-router', created_at: '2026-12-13T08:00:00.000Z', token_in: NATIVE, token_in_symbol: 'ETH', token_out: USDC, token_out_symbol: 'USDC', amount_in: '10000000000000000', amount_out: '14000000', verified_kind: 'router' })])
    const { price, asked } = priceFn()
    const { lines, totals } = await go(db, { apply: true, price })
    expect(lines.find((l) => l.includes('id=eth-rout'))).toContain('left=eth_in_router_rule')
    expect(totals.leftByReason.eth_in_router_rule).toBe(1)
    expect(rowById(db, 'eth-router')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    // Nothing was asked at its time: it was not priced at all.
    expect(asked.filter((a) => a.atSec === sec('2026-12-13T08:00:00.000Z'))).toEqual([])
  })

  it('the same ETH-in row through the FeeCollector is priced: native ETH is asked as the chain\'s wrapped native', async () => {
    const db = freshDb([sold({ id: 'eth-fc', token_in: NATIVE, token_in_symbol: 'ETH', token_out: USDC, token_out_symbol: 'USDC', amount_in: '10000000000000000', amount_out: '14000000', verified_kind: 'fee_collector' })])
    const { price, asked } = priceFn()
    await go(db, { apply: true, price })
    expect(asked.some((a) => a.token === WETH_MAINNET && a.chainId === 1)).toBe(true)
    expect(asked.some((a) => a.token === NATIVE)).toBe(false)
    expect(rowById(db, 'eth-fc')).toMatchObject({ amount_in_usd: 14, amount_out_usd: 14 })
  })

  it('a value that is not usable (negative, 1e15) is not stored', async () => {
    const db = freshDb()
    const bad: PriceAt = async (_c, token) => (token === SKY ? -3 : 1e15)
    const { totals } = await go(db, { apply: true, price: bad })
    expect(totals.written).toBe(0)
    expect(totals.leftByReason.no_price).toBe(3)
  })
})

describe('what is printed is safe to print', () => {
  it('a symbol from the database with control characters is printed without them', async () => {
    const hostile = { ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'evil', token_in_symbol: 'A\u001b[2Jfake\nline', token_out_symbol: 'B\r\u0007' }
    const db = freshDb([hostile])
    const { lines } = await go(db, { apply: false })
    const line = lines.find((l) => l.includes('id=evil')) as string
    expect(line).toBeDefined()
    expect(line).not.toMatch(/[\u0000-\u001f\u007f]/)
    expect(line).toContain('A[2Jfakeline -> B')
  })

  it('the id is shortened to 8 characters', async () => {
    const db = freshDb([{ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: '0123456789abcdef-long' }])
    const { lines } = await go(db, { apply: false })
    expect(lines.some((l) => l.includes('id=01234567 '))).toBe(true)
    expect(lines.join('\n')).not.toContain('0123456789abcdef-long')
  })
})

describe('the database side', () => {
  it('reads every confirmed row in pages (more than one page), and only confirmed ones', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => ({ ...TWELVE_ROWS.find((r) => r.id === 'r9')!, id: `m${i}`, tx_hash: `0xm${i}`, created_at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }))
    const db = freshDb(many)
    const rows = await supabaseBackfillDb(db.service as never).readConfirmed(5000)
    expect(rows).toHaveLength(2500 + 7)
    expect((rows as Array<Record<string, unknown>>).every((r) => r.status === 'confirmed')).toBe(true)
  })

  it('decide() on a row with no readable time or no usable token leaves it as "no_price", without a read', async () => {
    const { price, asked } = priceFn()
    const row = { ...TWELVE_ROWS.find((r) => r.id === 'r5')!, created_at: 'not a date' }
    expect((await decide(row, price)).left).toBe('no_price')
    const noToken = { ...TWELVE_ROWS.find((r) => r.id === 'r5')!, token_in: null, token_out: 'nope' }
    expect((await decide(noToken, price)).left).toBe('no_price')
    expect(asked).toEqual([])
  })
})
