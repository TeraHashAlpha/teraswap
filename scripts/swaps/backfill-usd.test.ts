// @vitest-environment node
/**
 * [goal 183, commit 4; round 2 = 183b: a swap counts only by what it SOLD] scripts/swaps/backfill-usd-lib.ts on a recorded fixture: the twelve rows of the owner's read of
 * 2026-12-18 (src/lib/__fixtures__/analytics-volume-twelve-rows.ts, made-up prices), through the fake database of the
 * swap-log tests. No network, no production database. Each case names what it pins.
 */
import { describe, it, expect } from 'vitest'
import { DECIMALS, PRICES_USD, SKY, T5086, TWELVE_ROWS, USDC, NATIVE, EURCV, WETH_MAINNET } from '@/lib/__fixtures__/analytics-volume-twelve-rows'
import { createFakeSwapsDb, type FakeSwapsDb } from '@/test-utils/fake-swaps-db'
import { APPLY_BATCH, BACKFILL_COLUMNS, chainUnreadableLine, classifyReadFailure, decide, priceFromRead, readFailureLine, run, supabaseBackfillDb, supabaseUrlProblem, type BackfillDb, type PriceAt, type PriceReadAt, type SwapsClient, type Totals } from './backfill-usd-lib'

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
  it('reads the confirmed rows, finds the four that have no sold-side value, prices them at their own time, and prints the totals', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    const { lines, totals } = await go(db, { apply: false, price })
    expect(lines).toEqual([
      '2026-12-18 09:53 UTC | id=r2 | chain=1 | SKY -> 0x5086...0c72 | sold_raw=15618951006835366823986 | bought_raw=437000000000000000000 | verified=yes | table_today=0.00 | proposed=1093.33 side=sold source=defillama',
      '2026-12-16 12:16 UTC | id=r3 | chain=8453 | UNI -> ETH | sold_raw=1806217274955688211 | bought_raw=4500000000000000 | verified=yes | table_today=0.00 | proposed=11.74 side=sold source=defillama',
      '2026-12-12 20:42 UTC | id=r5 | chain=1 | EURCV -> USDC | sold_raw=100000000000000000000 | bought_raw=116000000 | verified=yes | table_today=0.00 | proposed=110.00 side=sold source=defillama',
      '2026-12-10 09:04 UTC | id=r10 | chain=1 | 0x5086...0c72 -> SKY | sold_raw=57449825963825288394 | bought_raw=2000000000000000000000 | verified=yes | table_today=0.00 | proposed=143.62 side=sold source=defillama',
      '',
      'mode: DRY RUN (nothing written)',
      'confirmed swaps read: 7',
      'rows with no sold-side USD value: 4',
      // CHANGED (goal 183c, R2-2; was 'rows priced: 4'): the line also counts the rows the 10 000 USD ceiling held down.
      'rows priced: 4 (held to the 10000 USD ceiling: 0)',
      'rows left unpriced: 0 (no price: 0, sold priced but bought not: 0, read failed: 0, ETH-in router rule: 0)',
      // CHANGED EXPECTATION (GOAL 189; WAS 'page total today (swaps only, order executions not read)'): THE SCRIPT NOW READS
      // ORDER EXECUTIONS IN A SECOND PASS, SO THE SWAPS LINE SAYS THEY ARE COUNTED APART. SAME NUMBER.
      // CHANGED EXPECTATION (GOAL 191): ROW 3 (`table_today` 21.67 BEFORE) NO LONGER COUNTS BY THE TYPED TABLE, SO THE PAGE TOTAL TODAY IS 509.26 (WAS 530.93) AND THE DIFFERENCE +1358.69 (WAS +1337.02).
      'page total today (swaps only; order executions are counted apart): 509.26',
      'proposed total: 1867.95',
      'difference: +1358.69',
    ])
    expect(totals).toMatchObject({ confirmedRows: 7, candidates: 4, priced: 4, left: 0 })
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

  it('a row that already has a sold-side value is not a candidate and is never priced; one that holds only a bought-side value IS a candidate (the page does not count that column)', async () => {
    const db = freshDb()
    const { price, asked } = priceFn()
    await go(db, { apply: false, price })
    // r4, r9 and r12 hold amount_in_usd: none of their times was asked.
    for (const at of ['2026-12-16T12:15:00.000Z', '2026-12-11T07:53:00.000Z', '2026-12-07T17:59:00.000Z']) {
      expect(asked.filter((a) => a.atSec === sec(at)), at).toEqual([])
    }
    // r3 holds only amount_out_usd (6.30): it is priced.
    expect(asked.some((a) => a.atSec === sec('2026-12-16T12:16:00.000Z'))).toBe(true)
  })

  it('a sold-side value stored as 0.00 is a stored value: never a candidate, never overwritten', async () => {
    const db = freshDb([{ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'zero', tx_hash: '0xzero', created_at: '2026-12-13T08:00:00.000Z', amount_in_usd: 0 }])
    const { price, asked } = priceFn()
    await go(db, { apply: true, price })
    expect(asked.filter((a) => a.atSec === sec('2026-12-13T08:00:00.000Z'))).toEqual([])
    expect(rowById(db, 'zero').amount_in_usd).toBe(0)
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
  it('writes the four priced rows, ONLY amount_in_usd (amount_out_usd is never written), and nothing else of any row changes', async () => {
    const db = freshDb()
    const before = new Map(db.rows().map((r) => [String(r.id), JSON.stringify(r)]))
    const { lines, totals } = await go(db, { apply: true })
    expect(totals).toMatchObject({ written: 4, changedMeanwhile: 0, writeFailed: 0 })
    expect(lines.at(-1)).toBe('written: 4, changed meanwhile (left): 0, write failed: 0')
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: 1093.33, amount_out_usd: null })
    expect(rowById(db, 'r3')).toMatchObject({ amount_in_usd: 11.74, amount_out_usd: 6.3 })
    expect(rowById(db, 'r5')).toMatchObject({ amount_in_usd: 110, amount_out_usd: null })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: 143.62, amount_out_usd: null })
    for (const r of db.rows()) {
      if (['r2', 'r3', 'r5', 'r10'].includes(String(r.id))) continue
      expect(JSON.stringify(r), String(r.id)).toBe(before.get(String(r.id)))
    }
    // The writes are conditional updates, one per row, on the sold-side column only.
    expect(db.writes().map((w) => w.filters)).toEqual([
      ['id=eq.r2', 'status=eq.confirmed', 'amount_in_usd=is.null'],
      ['id=eq.r3', 'status=eq.confirmed', 'amount_in_usd=is.null'],
      ['id=eq.r5', 'status=eq.confirmed', 'amount_in_usd=is.null'],
      ['id=eq.r10', 'status=eq.confirmed', 'amount_in_usd=is.null'],
    ])
    expect(db.writes().every((w) => JSON.stringify(Object.keys(w.detail as object)) === '["amount_in_usd"]')).toBe(true)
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

  it('a sold-side value stored, or a status changed, between the read and the write is never overwritten; a bought-side value stored meanwhile is never touched; an untouched row is still written', async () => {
    const db = freshDb([{ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'ok', tx_hash: '0xok', created_at: '2026-12-13T08:00:00.000Z' }])
    const real = supabaseBackfillDb(db.service as never)
    const racing: BackfillDb = {
      async readConfirmed(limit) {
        const rows = await real.readConfirmed(limit)
        rowById(db, 'r2').amount_in_usd = 5 // somebody stored the sold side after we read
        rowById(db, 'r10').amount_out_usd = 7 // somebody stored the bought side after we read: not the page's column, so r10 is still written, and the 7 stays
        rowById(db, 'r5').status = 'pending' // and another row stopped being confirmed
        return rows
      },
      fill: (id, patch) => real.fill(id, patch),
    }
    const { totals } = await go(db, { apply: true, db: racing })
    // r3, r10 and ok are written; r2 (value stored meanwhile) and r5 (no longer confirmed) are left.
    expect(totals).toMatchObject({ written: 3, changedMeanwhile: 2, writeFailed: 0 })
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: 5, amount_out_usd: null })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: 143.62, amount_out_usd: 7 })
    expect(rowById(db, 'r5')).toMatchObject({ status: 'pending', amount_in_usd: null, amount_out_usd: null })
    expect(rowById(db, 'ok')).toMatchObject({ amount_in_usd: 110, amount_out_usd: null })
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
    expect(totals.written).toBe(45 + 4)
    expect(peak).toBe(20)
  })
})

describe('what goes wrong for one row does not stop the run', () => {
  it('a failed price read leaves that row and the run continues: the other rows are priced and written', async () => {
    const db = freshDb()
    const { price } = priceFn({ throwFor: [EURCV] })
    const { lines, totals } = await go(db, { apply: true, price })
    expect(totals).toMatchObject({ candidates: 4, priced: 3, left: 1, written: 3 })
    expect(totals.leftByReason).toEqual({ eth_in_router_rule: 0, no_price: 0, bought_unpriced: 0, read_failed: 1 })
    expect(lines.find((l) => l.includes('id=r5'))).toContain('left=read_failed')
    expect(rowById(db, 'r5')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(rowById(db, 'r2').amount_in_usd).toBe(1093.33)
    // Fixed words only: the error text is not printed.
    expect(lines.join('\n')).not.toContain('SECRET-ERROR-TEXT')
  })

  it('A126 S-5: the row a failed price read left behind is a candidate again, and a LATER run writes it (the second run is not always empty)', async () => {
    const db = freshDb()
    const first = await go(db, { apply: true, price: priceFn({ throwFor: [EURCV] }).price })
    expect(first.totals).toMatchObject({ written: 3 })
    expect(rowById(db, 'r5').amount_in_usd).toBeNull()
    const second = await go(db, { apply: true })
    expect(second.totals).toMatchObject({ candidates: 1, priced: 1, written: 1 })
    expect(rowById(db, 'r5')).toMatchObject({ amount_in_usd: 110, amount_out_usd: null })
    const third = await go(db, { apply: true })
    expect(third.totals).toMatchObject({ candidates: 0, written: 0 })
  })

  it('the sold side priced and the bought side not: the row is LEFT (a second-source sold side needs a priced bought side), never written from the sold price alone', async () => {
    const db = freshDb()
    const { price } = priceFn({ missing: [T5086] })
    const { lines, totals } = await go(db, { apply: true, price })
    // r2 sold SKY (priced) for T5086 (not): left. r10 sold T5086 (not): no sold price. r3 and r5 are written.
    expect(rowById(db, 'r2')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(rowById(db, 'r10')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(lines.find((l) => l.includes('id=r2'))).toContain('left=bought_unpriced')
    expect(lines.find((l) => l.includes('id=r10'))).toContain('left=no_price')
    expect(totals).toMatchObject({ priced: 2, left: 2, written: 2 })
    expect(totals.leftByReason).toEqual({ eth_in_router_rule: 0, no_price: 1, bought_unpriced: 1, read_failed: 0 })
  })

  it('A126 S-1 on the script: what was sold has no price and what was bought is worth millions: nothing is written, the row is left as "no_price"', async () => {
    const sold = { ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'atk', tx_hash: '0xatk', created_at: '2026-12-13T08:00:00.000Z', amount_out: '13680000000000', token_out: USDC }
    const db = freshDb([sold])
    const { lines } = await go(db, { apply: true, price: priceFn({ missing: [EURCV] }).price })
    expect(rowById(db, 'atk')).toMatchObject({ amount_in_usd: null, amount_out_usd: null })
    expect(lines.find((l) => l.includes('id=atk'))).toContain('left=no_price')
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
    expect(totals).toMatchObject({ written: 0, writeFailed: 4 })
  })
})

describe('the rules of a confirmation apply to the old rows too', () => {
  const sold = (over: Record<string, unknown>) => ({ ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'x', ...over, tx_hash: `0x${String(over.id ?? 'x')}` })

  it('the sold side more than 3 times the bought side: 3 times the bought side is stored (and only that column), and the line says capped=yes', async () => {
    // 10 000 SKY at 0.07 = 700; 1 token of 0x5086... at 2.5 = 2.50; 3 times that is 7.50.
    const db = freshDb([sold({ id: 'cap', token_in: SKY, token_in_symbol: 'SKY', token_out: T5086, token_out_symbol: '0x5086...0c72', amount_in: '10000000000000000000000', amount_out: '1000000000000000000' })])
    const { lines } = await go(db, { apply: true })
    expect(rowById(db, 'cap')).toMatchObject({ amount_in_usd: 7.5, amount_out_usd: null })
    expect(lines.find((l) => l.includes('id=cap'))).toContain('capped=yes')
  })

  it('both sides priced by the second source, above 10 000: 10 000 is the most one swap is given', async () => {
    // 1 000 000 SKY at 0.07 = 70 000; 20 000 of 0x5086... at 2.5 = 50 000 (3 times that is 150 000).
    const db = freshDb([sold({ id: 'big', token_in: SKY, token_in_symbol: 'SKY', token_out: T5086, token_out_symbol: '0x5086...0c72', amount_in: '1000000000000000000000000', amount_out: '20000000000000000000000' })])
    const { lines, totals } = await go(db, { apply: true })
    expect(rowById(db, 'big')).toMatchObject({ amount_in_usd: 10_000, amount_out_usd: null })
    // Goal 183c, R2-2: the dry run's and the apply run's totals count the rows the ceiling held down (the 4 other rows: none).
    expect(totals).toMatchObject({ priced: 5, atCeiling: 1 })
    expect(lines).toContain('rows priced: 5 (held to the 10000 USD ceiling: 1)')
  })

  it('goal 183c, R2-2: a row at or under 10 000 is not counted as held by the ceiling (negative control)', async () => {
    // 100 000 SKY at 0.07 = 7 000; 2 800 of 0x5086... at 2.5 = 7 000.
    const db = freshDb([sold({ id: 'under', token_in: SKY, token_in_symbol: 'SKY', token_out: T5086, token_out_symbol: '0x5086...0c72', amount_in: '100000000000000000000000', amount_out: '2800000000000000000000' })])
    const { totals } = await go(db, { apply: false })
    expect(rowById(db, 'under')).toMatchObject({ amount_in_usd: null })
    expect(totals).toMatchObject({ priced: 5, atCeiling: 0 })
  })

  it('goal 186, commit 4 (A126c R3-1): a row sold at EXACTLY 10 000 is stored whole and is not held by the ceiling; one cent over is (boundary pair)', async () => {
    // 10 000 USDC at 1 = 10 000 exactly; 4 000 of 0x5086... at 2.5 = 10 000 (3 times that is 30 000, so the 3-times rule does not bite).
    const bought = { token_out: T5086, token_out_symbol: '0x5086...0c72', amount_out: '4000000000000000000000' }
    const at = sold({ id: 'at10k', token_in: USDC, token_in_symbol: 'USDC', amount_in: '10000000000', ...bought })
    const over = sold({ id: 'over10k', token_in: USDC, token_in_symbol: 'USDC', amount_in: '10000010000', ...bought })
    const exact = await go(freshDb([at]), { apply: true })
    expect(exact.totals).toMatchObject({ priced: 5, atCeiling: 0 })
    expect(exact.lines).toContain('rows priced: 5 (held to the 10000 USD ceiling: 0)')
    const dbOver = freshDb([over])
    const above = await go(dbOver, { apply: true })
    expect(above.totals).toMatchObject({ priced: 5, atCeiling: 1 })
    expect(rowById(dbOver, 'over10k')).toMatchObject({ amount_in_usd: 10_000 })
    const dbAt = freshDb([at])
    await go(dbAt, { apply: true })
    expect(rowById(dbAt, 'at10k')).toMatchObject({ amount_in_usd: 10_000 })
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
    expect(rowById(db, 'eth-fc')).toMatchObject({ amount_in_usd: 14, amount_out_usd: null })
  })

  it('a value that is not usable (negative, 1e15) is not stored', async () => {
    const db = freshDb()
    const bad: PriceAt = async (_c, token) => (token === SKY ? -3 : 1e15)
    const { totals } = await go(db, { apply: true, price: bad })
    expect(totals.written).toBe(0)
    expect(totals.leftByReason.no_price).toBe(4)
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

  it('A126 S-4: a raw amount that is not plain digits is printed as "-", never as the text the database holds', async () => {
    const hostile = { ...TWELVE_ROWS.find((r) => r.id === 'r5')!, id: 'rawx', amount_in: 'SECRET-TEXT-FROM-A-CALLER\u001b[2J', amount_out: '12.5e3' }
    const db = freshDb([hostile])
    const { lines } = await go(db, { apply: false })
    const line = lines.find((l) => l.includes('id=rawx')) as string
    expect(line).toContain('sold_raw=- | bought_raw=-')
    expect(lines.join('\n')).not.toContain('SECRET-TEXT')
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

describe('[goal 186, commit 1] the script names a failed read: read_failed, never no_price', () => {
  /** The fixture's prices as a READ: a chain in `failChains` or a token in `noPrice` is told apart. */
  function readFn(over: { failChains?: number[]; noPrice?: string[] } = {}): PriceReadAt {
    const { price } = priceFn()
    return async (chainId, token, rawAmount, atSec) => {
      if (over.failChains?.includes(chainId)) return { answered: false }
      if (over.noPrice?.includes(token)) return { answered: true, usd: null }
      return { answered: true, usd: await price(chainId, token, rawAmount, atSec) }
    }
  }

  it('every row of a chain whose reads FAILED is left=read_failed (the owner\'s run of 2026-12-18: no RPC_URL_1), and the totals count it apart from no_price', async () => {
    const db = freshDb()
    const { lines, totals } = await go(db, { apply: false, price: priceFromRead(readFn({ failChains: [1] })) })
    expect(totals.leftByReason).toEqual({ eth_in_router_rule: 0, no_price: 0, bought_unpriced: 0, read_failed: 3 })
    expect(lines.filter((l) => l.includes('left=read_failed')).length).toBe(3)
    expect(lines.filter((l) => l.includes('left=no_price')).length).toBe(0)
    expect(lines.find((l) => l.includes('id=r3'))).toContain('proposed=')
    expect(lines).toContain('rows left unpriced: 3 (no price: 0, sold priced but bought not: 0, read failed: 3, ETH-in router rule: 0)')
  })

  it('NEGATIVE CONTROL: a token the source ANSWERED about with no price is still left=no_price, and nothing is counted as read_failed', async () => {
    const db = freshDb()
    const { lines, totals } = await go(db, { apply: false, price: priceFromRead(readFn({ noPrice: [SKY] })) })
    expect(lines.find((l) => l.includes('id=r2'))).toContain('left=no_price')
    expect(totals.leftByReason.read_failed).toBe(0)
    expect(totals.leftByReason.no_price).toBe(1)
  })

  it('priceFromRead: an answer is passed through, a failed read throws fixed words (no error text), an answered "no price" is null', async () => {
    const answered = priceFromRead(async () => ({ answered: true, usd: 12.5 }))
    expect(await answered(1, USDC, '1', 1)).toBe(12.5)
    expect(await priceFromRead(async () => ({ answered: true, usd: null }))(1, USDC, '1', 1)).toBeNull()
    await expect(priceFromRead(async () => ({ answered: false }))(1, USDC, '1', 1)).rejects.toThrow('read_failed')
  })
})

describe('[goal 186, commit 2] the script checks each chain\'s endpoint before it reads a row', () => {
  /** A chain check that records its asks. `down` chains do not answer. */
  function checker(down: number[] = [], mode: 'false' | 'throw' = 'false') {
    const asked: number[] = []
    const checkChain = async (chainId: number) => {
      asked.push(chainId)
      if (down.includes(chainId)) {
        if (mode === 'throw') throw new Error('SECRET-ERROR-TEXT')
        return false
      }
      return true
    }
    return { asked, checkChain }
  }
  async function runWith(db: FakeSwapsDb, apply: boolean, checkChain?: (c: number) => Promise<boolean>) {
    const lines: string[] = []
    const { price, asked } = priceFn()
    const result = await run({ db: supabaseBackfillDb(db.service as never), price, apply, out: (l) => { lines.push(l) }, checkChain })
    return { lines, result, priced: asked }
  }

  it('a chain that does not answer ends the run before any row is priced: no line, no write (APPLY too), the chain named', async () => {
    const db = freshDb()
    const { checkChain, asked } = checker([1])
    const { lines, result, priced } = await runWith(db, true, checkChain)
    expect(result).toEqual({ chainUnreadable: 1 })
    expect(lines).toEqual([])
    expect(priced).toEqual([])
    expect(db.writes()).toEqual([])
    expect(asked).toEqual([1])
  })

  it('NEGATIVE CONTROL: every chain answers: the run is the one without a check, line for line (chains asked: 1 and 8453, once each)', async () => {
    const { checkChain, asked } = checker([])
    const withCheck = await runWith(freshDb(), false, checkChain)
    const without = await runWith(freshDb(), false)
    expect(withCheck.lines).toEqual(without.lines)
    expect(withCheck.result).toEqual(without.result)
    expect(asked).toEqual([1, 8453])
  })

  it('a chain with no candidate row is not asked (its rows hold a stored value), and the check stops at the first chain down', async () => {
    const base = TWELVE_ROWS.find((r) => r.id === 'r3')!
    const stored = { ...base, id: 'x42161', chain_id: 42161, amount_in_usd: 5 }
    const { checkChain, asked } = checker([])
    await runWith(freshDb([stored]), false, checkChain)
    expect(asked).toEqual([1, 8453])
    const both = checker([1, 8453])
    expect((await runWith(freshDb(), false, both.checkChain)).result).toEqual({ chainUnreadable: 1 })
    expect(both.asked).toEqual([1])
  })

  it('a check that throws is a chain that does not answer, and the error text is nowhere in the result', async () => {
    const { checkChain } = checker([8453], 'throw')
    const { result, lines } = await runWith(freshDb(), false, checkChain)
    expect(result).toEqual({ chainUnreadable: 8453 })
    expect(JSON.stringify([result, lines])).not.toContain('SECRET-ERROR-TEXT')
  })

  it('the line says which chain and which variable, in fixed words', () => {
    expect(chainUnreadableLine(1)).toBe('backfill-usd: chain 1 could not be read (set RPC_URL_1)')
    expect(chainUnreadableLine(42161)).toBe('backfill-usd: chain 42161 could not be read (set RPC_URL_42161)')
  })
})

describe('[goal 186, commit 3] "the database could not be read" says which kind, in fixed words', () => {
  /** A client whose one read answers `answer`, or throws it. */
  function clientAnswering(answer: { data: unknown[] | null; error: unknown; status?: number } | { throws: unknown }): SwapsClient {
    const read = {
      eq: () => read,
      order: () => read,
      range: async () => {
        if ('throws' in answer) throw answer.throws
        return answer
      },
    }
    return { from: () => ({ select: () => read as never, update: () => { throw new Error('must not be called') } }) } as unknown as SwapsClient
  }
  async function kindOf(answer: Parameters<typeof clientAnswering>[0]) {
    const lines: string[] = []
    const result = await run({ db: supabaseBackfillDb(clientAnswering(answer)), price: priceFn().price, apply: true, out: (l) => { lines.push(l) } })
    return { result, lines }
  }
  const SECRET = { message: 'SECRET-ERROR-TEXT https://secret-project.supabase.co', details: 'SECRET-DETAILS', code: 'SECRET-CODE' }

  it('HTTP 401 and 403 are auth; any other answer of the database is query', async () => {
    expect((await kindOf({ data: null, error: SECRET, status: 401 })).result).toEqual({ readError: 'auth' })
    expect((await kindOf({ data: null, error: SECRET, status: 403 })).result).toEqual({ readError: 'auth' })
    expect((await kindOf({ data: null, error: SECRET, status: 400 })).result).toEqual({ readError: 'query' })
    expect((await kindOf({ data: null, error: SECRET, status: 404 })).result).toEqual({ readError: 'query' })
    expect((await kindOf({ data: null, error: SECRET, status: 500 })).result).toEqual({ readError: 'query' })
    expect((await kindOf({ data: null, error: { code: '42703' } })).result).toEqual({ readError: 'query' })
    expect((await kindOf({ data: null, error: null, status: 200 })).result).toEqual({ readError: 'query' })
  })

  it('no answer (status 0): a host that did not resolve is url, anything else is network', async () => {
    const noAnswer = (details: string) => ({ data: null, error: { message: 'TypeError: fetch failed', details, code: '' }, status: 0 })
    expect((await kindOf(noAnswer('Caused by: Error: getaddrinfo ENOTFOUND x.example (ENOTFOUND)'))).result).toEqual({ readError: 'url' })
    expect((await kindOf(noAnswer('Caused by: Error: connect ECONNREFUSED (ECONNREFUSED)'))).result).toEqual({ readError: 'network' })
    expect((await kindOf(noAnswer('Caused by: Error: read ETIMEDOUT (ETIMEDOUT)'))).result).toEqual({ readError: 'network' })
    expect((await kindOf(noAnswer(''))).result).toEqual({ readError: 'network' })
  })

  it('a client that THROWS is classified the same way (no answer at all), never rethrown', async () => {
    expect((await kindOf({ throws: new Error('getaddrinfo ENOTFOUND x.example') })).result).toEqual({ readError: 'url' })
    expect((await kindOf({ throws: new TypeError('fetch failed') })).result).toEqual({ readError: 'network' })
  })

  it('NEGATIVE CONTROL: a read that works is rows, not a failure', async () => {
    const ok = await kindOf({ data: [], error: null, status: 200 })
    expect(ok.result).toMatchObject({ confirmedRows: 0 })
  })

  it('a failed read prints nothing and writes nothing, and the line is the kind only: no error text, no URL', async () => {
    const { lines } = await kindOf({ data: null, error: SECRET, status: 401 })
    expect(lines).toEqual([])
    for (const kind of ['url', 'auth', 'query', 'network'] as const) {
      expect(readFailureLine(kind)).toBe(`backfill-usd: the database could not be read (kind: ${kind})`)
    }
    expect(classifyReadFailure({ error: SECRET, status: 401 })).toBe('auth')
    expect(readFailureLine(classifyReadFailure({ error: SECRET, status: 401 }))).not.toMatch(/SECRET|supabase/)
  })

  it('a custom database that only says "error" is still a plain read_error (the old answer is kept)', async () => {
    const failing: BackfillDb = { readConfirmed: async () => 'error', fill: async () => { throw new Error('must not be called') } }
    expect(await run({ db: failing, price: priceFn().price, apply: true, out: () => {} })).toBe('read_error')
  })

  it('SUPABASE_URL: only an https URL with a host passes; anything else is url before any request', () => {
    expect(supabaseUrlProblem('https://abcdefgh.supabase.co')).toBeNull()
    expect(supabaseUrlProblem('http://abcdefgh.supabase.co')).toBe('url')
    expect(supabaseUrlProblem('abcdefgh.supabase.co')).toBe('url')
    expect(supabaseUrlProblem('not a url')).toBe('url')
    expect(supabaseUrlProblem('ftp://abcdefgh.supabase.co')).toBe('url')
    expect(supabaseUrlProblem('https://')).toBe('url')
  })
})
