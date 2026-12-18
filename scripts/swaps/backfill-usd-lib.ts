/**
 * [goal 183, commit 4] The logic of scripts/swaps/backfill-usd.ts: what an OLD confirmed swap would be worth, priced at the
 * row's own time. The price read and the database are handed in, so the tests run on a recorded fixture and nothing here
 * reaches a network by itself.
 *
 * What it does, in order:
 *   1. reads the confirmed `swaps` rows (the page reads the same ones) with the columns it needs: NEVER a wallet or a
 *      transaction hash, so neither can reach the output;
 *   2. a row is a candidate only when BOTH `amount_in_usd` and `amount_out_usd` are empty (null);
 *   3. an ETH-in router row is left as it is: ADR-029 8.2 gives it no USD when it was withheld, and the page adds 0 for it;
 *   4. each side of a candidate is priced AT THE ROW'S created_at by the second source (secondSourceUsd with a time:
 *      DefiLlama by chain and address, confidence at least 0.9, a data point within 1 hour of that time), then the same rules
 *      as a confirmation apply: cleanUsd, and capTradeUsd (the in side never exceeds 3 times the smaller side);
 *   5. dry run (default): prints one line per candidate and the totals, writes nothing. With apply: writes only the columns
 *      it priced, only on a row that is still confirmed with both columns still empty (one conditional update per row), in
 *      batches. A value already stored is never overwritten; a second run finds nothing to fill.
 *
 * The first source's historical helper (fetchHistoricalPrice) is not used: it accepts a round within 50% of the target age
 * and reads at most 16 rounds, so for a row weeks old it can answer with a price days away, which the 1 hour rule refuses.
 */
import { NATIVE_ETH } from '@/lib/constants'
import { getWrappedNative } from '@/lib/chains/registry'
import { forLog } from '@/lib/log-sanitize'
import { capTradeUsd, cleanUsd } from '@/lib/swap-log/usd-rules'
import { ethInUsdWithheld, swapVolume } from '@/lib/swap-log/volume'

/** The columns read. No wallet, no transaction hash, no claim column. */
export const BACKFILL_COLUMNS =
  'id, created_at, chain_id, status, verified_kind, verified_at, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, amount_out, amount_in_usd, amount_out_usd'

/** The page reads at most this many confirmed swaps (src/app/api/analytics/route.ts); so does this script. */
export const READ_LIMIT = 5000
const PAGE = 1000
/** Rows written at once. */
export const APPLY_BATCH = 20

export type Row = Record<string, unknown>

/** The price of `rawAmount` of `token` on `chainId` at `atSec`: USD, or null when no source has an honest price. May throw. */
export type PriceAt = (chainId: number, token: string, rawAmount: string, atSec: number) => Promise<number | null>

export interface Patch {
  amount_in_usd?: number
  amount_out_usd?: number
}

export interface BackfillDb {
  /** The confirmed swaps, newest first, at most `limit`; 'error' when the database refused. */
  readConfirmed(limit: number): Promise<Row[] | 'error'>
  /** One conditional write: only while the row is confirmed and both USD columns are still empty. */
  fill(id: string, patch: Patch): Promise<'written' | 'unchanged' | 'error'>
}

export type LeftReason = 'eth_in_router_rule' | 'no_price' | 'read_failed'

export interface Decision {
  id: string
  at: string
  chainId: number
  sold: string
  bought: string
  rawIn: string
  rawOut: string
  verified: boolean
  /** What the page adds for this row today. */
  tableUsd: number
  /** What it would add after the fill (the page's own rule on the proposed values); equals tableUsd when the row is left. */
  proposedUsd: number
  basis: 'in' | 'out' | 'estimate' | 'none'
  capped: boolean
  patch: Patch | null
  left: LeftReason | null
}

export interface Totals {
  confirmedRows: number
  candidates: number
  priced: number
  left: number
  leftByReason: Record<LeftReason, number>
  /** The page's total today over the confirmed swaps read (order executions are not read here). */
  pageTotalToday: number
  proposedTotal: number
  difference: number
  written: number
  changedMeanwhile: number
  writeFailed: number
}

const NATIVE = NATIVE_ETH.toLowerCase()

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function sideToken(chainId: number, token: unknown): string | null {
  if (typeof token !== 'string') return null
  const lower = token.toLowerCase()
  if (lower === NATIVE) {
    try {
      return getWrappedNative(chainId).toLowerCase()
    } catch {
      return null
    }
  }
  return /^0x[0-9a-f]{40}$/.test(lower) ? lower : null
}

function validRaw(value: unknown): string | null {
  return typeof value === 'string' && /^\d{1,78}$/.test(value) ? value : null
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined
}

/** One candidate row: priced (or left, with the reason). Never throws. */
export async function decide(row: Row, price: PriceAt): Promise<Decision> {
  const chainId = Number(row.chain_id) || 1
  const today = swapVolume(row)
  const base = {
    id: text(row.id),
    at: text(row.created_at),
    chainId,
    sold: text(row.token_in_symbol),
    bought: text(row.token_out_symbol),
    rawIn: text(row.amount_in),
    rawOut: text(row.amount_out),
    verified: row.verified_at !== null && row.verified_at !== undefined,
    tableUsd: today.usd,
  }
  const left = (reason: LeftReason): Decision => ({ ...base, proposedUsd: today.usd, basis: today.basis, capped: false, patch: null, left: reason })

  // ADR-029 8.2: an ETH-in router row whose USD was withheld stays at 0 on the page; it is never filled here.
  if (ethInUsdWithheld(row)) return left('eth_in_router_rule')

  const atMs = Date.parse(text(row.created_at))
  if (Number.isNaN(atMs)) return left('no_price')
  const atSec = Math.floor(atMs / 1000)

  const side = async (token: unknown, amount: unknown): Promise<number | null> => {
    const address = sideToken(chainId, token)
    const raw = validRaw(amount)
    if (address === null || raw === null) return null
    return cleanUsd(await price(chainId, address, raw, atSec))
  }

  let usdIn: number | null
  let usdOut: number | null
  try {
    ;[usdIn, usdOut] = await Promise.all([side(row.token_in, row.amount_in), side(row.token_out, row.amount_out)])
  } catch {
    // A failed read leaves the row and the run goes on. Fixed words only: the error text is never printed.
    return left('read_failed')
  }

  const capped = capTradeUsd(usdIn, usdOut)
  const patch: Patch = {}
  if (capped.in !== null) patch.amount_in_usd = capped.in
  if (capped.out !== null) patch.amount_out_usd = capped.out
  if (Object.keys(patch).length === 0) return left('no_price')

  const after = swapVolume({ ...row, amount_in_usd: capped.in, amount_out_usd: capped.out })
  return { ...base, proposedUsd: after.usd, basis: after.basis, capped: capped.capped, patch, left: null }
}

export interface RunOptions {
  db: BackfillDb
  price: PriceAt
  apply: boolean
  /** One line of output. */
  out: (line: string) => Promise<void> | void
  /** Pause between rows (a public endpoint is not flooded). */
  pause?: () => Promise<void>
}

function usd(value: number): string {
  return value.toFixed(2)
}

function describe(d: Decision): string {
  const price = d.left === null ? `proposed=${usd(d.proposedUsd)} side=${d.basis === 'in' ? 'sold' : d.basis === 'out' ? 'bought' : d.basis} source=defillama${d.capped ? ' capped=3x' : ''}` : `left=${d.left}`
  return [
    `${forLog(d.at, 16).replace('T', ' ')} UTC`,
    `id=${forLog(d.id, 8)}`,
    `chain=${d.chainId}`,
    `${forLog(d.sold, 20) || '?'} -> ${forLog(d.bought, 20) || '?'}`,
    `sold_raw=${forLog(d.rawIn, 80) || '-'}`,
    `bought_raw=${forLog(d.rawOut, 80) || '-'}`,
    `verified=${d.verified ? 'yes' : 'no'}`,
    `table_today=${usd(d.tableUsd)}`,
    price,
  ].join(' | ')
}

/** The whole run. Returns the totals; every line it prints goes through `options.out`. */
export async function run(options: RunOptions): Promise<Totals | 'read_error'> {
  const rows = await options.db.readConfirmed(READ_LIMIT)
  if (rows === 'error') return 'read_error'

  const totals: Totals = {
    confirmedRows: rows.length,
    candidates: 0,
    priced: 0,
    left: 0,
    leftByReason: { eth_in_router_rule: 0, no_price: 0, read_failed: 0 },
    pageTotalToday: 0,
    proposedTotal: 0,
    difference: 0,
    written: 0,
    changedMeanwhile: 0,
    writeFailed: 0,
  }
  const decisions: Decision[] = []
  for (const row of rows) {
    const today = swapVolume(row).usd
    totals.pageTotalToday += today
    if (!(isEmpty(row.amount_in_usd) && isEmpty(row.amount_out_usd)) || row.status !== 'confirmed') {
      totals.proposedTotal += today
      continue
    }
    totals.candidates++
    if (options.pause) await options.pause()
    const d = await decide(row, options.price)
    decisions.push(d)
    await options.out(describe(d))
    totals.proposedTotal += d.proposedUsd
    if (d.left === null) totals.priced++
    else {
      totals.left++
      totals.leftByReason[d.left]++
    }
  }
  totals.difference = totals.proposedTotal - totals.pageTotalToday

  if (options.apply) {
    const toWrite = decisions.filter((d) => d.patch !== null)
    for (let i = 0; i < toWrite.length; i += APPLY_BATCH) {
      const batch = toWrite.slice(i, i + APPLY_BATCH)
      const results = await Promise.all(batch.map((d) => options.db.fill(d.id, d.patch as Patch)))
      for (const r of results) {
        if (r === 'written') totals.written++
        else if (r === 'unchanged') totals.changedMeanwhile++
        else totals.writeFailed++
      }
    }
  }

  await options.out('')
  await options.out(`mode: ${options.apply ? 'APPLY (wrote only empty values)' : 'DRY RUN (nothing written)'}`)
  await options.out(`confirmed swaps read: ${totals.confirmedRows}`)
  await options.out(`rows with both USD values empty: ${totals.candidates}`)
  await options.out(`rows priced: ${totals.priced}`)
  await options.out(`rows left unpriced: ${totals.left} (no price: ${totals.leftByReason.no_price}, read failed: ${totals.leftByReason.read_failed}, ETH-in router rule: ${totals.leftByReason.eth_in_router_rule})`)
  await options.out(`page total today (swaps only, order executions not read): ${usd(totals.pageTotalToday)}`)
  await options.out(`proposed total: ${usd(totals.proposedTotal)}`)
  await options.out(`difference: ${totals.difference >= 0 ? '+' : ''}${usd(totals.difference)}`)
  if (options.apply) await options.out(`written: ${totals.written}, changed meanwhile (left): ${totals.changedMeanwhile}, write failed: ${totals.writeFailed}`)
  return totals
}

// ── The database side ───────────────────────────────────────────────────────────────────────────────────────────

interface DbResult {
  data: unknown[] | null
  error: unknown
}
interface ReadBuilder {
  eq(column: string, value: unknown): ReadBuilder
  order(column: string, options: { ascending: boolean }): ReadBuilder
  range(from: number, to: number): PromiseLike<DbResult>
}
interface WriteBuilder {
  eq(column: string, value: unknown): WriteBuilder
  is(column: string, value: null): WriteBuilder
  select(columns: string): PromiseLike<DbResult>
}
/** The few calls made on the Supabase client; the real client and the tests' fake both fit. */
export interface SwapsClient {
  from(table: 'swaps'): {
    select(columns: string): ReadBuilder
    update(value: Patch): WriteBuilder
  }
}

export function supabaseBackfillDb(client: SwapsClient): BackfillDb {
  return {
    async readConfirmed(limit) {
      const rows: Row[] = []
      for (let from = 0; from < limit; from += PAGE) {
        const { data, error } = await client
          .from('swaps')
          .select(BACKFILL_COLUMNS)
          .eq('status', 'confirmed')
          .order('created_at', { ascending: false })
          .range(from, Math.min(from + PAGE, limit) - 1)
        if (error || !data) return 'error'
        rows.push(...(data as Row[]))
        if (data.length < PAGE) break
      }
      return rows
    },
    async fill(id, patch) {
      // Only while the row is confirmed and BOTH columns are still empty: a value stored meanwhile is never overwritten.
      const { data, error } = await client
        .from('swaps')
        .update(patch)
        .eq('id', id)
        .eq('status', 'confirmed')
        .is('amount_in_usd', null)
        .is('amount_out_usd', null)
        .select('id')
      if (error) return 'error'
      return data !== null && data.length === 1 ? 'written' : 'unchanged'
    },
  }
}
