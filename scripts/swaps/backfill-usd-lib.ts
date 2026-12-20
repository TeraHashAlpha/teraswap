/**
 * [goal 183, commit 4; round 2 = 183b] The logic of scripts/swaps/backfill-usd.ts: what an OLD confirmed swap would be worth,
 * priced at the row's own time. The price read and the database are handed in, so the tests run on a recorded fixture and
 * nothing here reaches a network by itself.
 *
 * A swap counts ONLY by what it SOLD (the rule in src/lib/swap-log/usd-rules.ts, the same one a confirmation applies). What
 * it does, in order:
 *   1. reads the confirmed `swaps` rows (the page reads the same ones) with the columns it needs: NEVER a wallet or a
 *      transaction hash, so neither can reach the output;
 *   2. a row is a candidate only when its `amount_in_usd` is empty (null). It is the only column the page counts and the only
 *      one this script ever writes: `amount_out_usd` is never written and never read as a value, so a row that holds only
 *      that column is a candidate too, and a stored `amount_in_usd` (0.00 included) is never overwritten;
 *   3. an ETH-in router row is left as it is: ADR-029 8.2 gives it no USD when it was withheld, and the page adds 0 for it;
 *   4. each side of a candidate is priced AT THE ROW'S created_at by the second source (secondSourceUsd with a time:
 *      DefiLlama by chain and address, confidence at least 0.9, a data point within 1 hour of that time), so every side here
 *      is a second-source side: the stored value is the smaller of the sold side and 3 times the bought side, only when the
 *      bought side is priced too, and never more than 10 000 (soldValueUsd); a sold side nobody prices, or a priced one whose
 *      bought side is not, is left (`no_price`, `bought_unpriced`). So this script can never write more than 10 000 USD for
 *      one row, even where a confirmation stored more (a sold side the first source priced); the dry run counts the rows the
 *      ceiling held down (goal 183c, A126b R2-2);
 *   5. dry run (default): prints one line per candidate and the totals, writes nothing. With apply: writes only
 *      `amount_in_usd`, only on a row that is still confirmed with it still empty (one conditional update per row), in
 *      batches. A value already stored is never overwritten. A second run finds nothing to fill EXCEPT the rows a failed or
 *      missing price read left behind in the first (`read_failed`, `no_price`): those are candidates again, and are written
 *      when the second run prices them.
 *
 * The first source's historical helper (fetchHistoricalPrice) is not used: it accepts a round within 50% of the target age
 * and reads at most 16 rounds, so for a row weeks old it can answer with a price days away, which the 1 hour rule refuses.
 */
import { NATIVE_ETH } from '@/lib/constants'
import { getWrappedNative } from '@/lib/chains/registry'
import { forLog } from '@/lib/log-sanitize'
import { publicSwaps } from '@/lib/swap-log/public-filter'
import { SECOND_SOURCE_ONLY_MAX_USD, cleanUsd, soldValueUsd, type PricedSide } from '@/lib/swap-log/usd-rules'
import { ethInUsdWithheld, executionVolume, onePerTransaction, perChunkAmount, swapVolume } from '@/lib/swap-log/volume'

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

/**
 * [goal 186, commit 1] What a price read says about a side: `answered: false` = the read FAILED (price source or chain), nothing
 * is known; `answered: true` = the sources answered, `usd` null when none has a usable price.
 */
export type PriceRead = { answered: true; usd: number | null } | { answered: false }
export type PriceReadAt = (chainId: number, token: string, rawAmount: string, atSec: number) => Promise<PriceRead>

/**
 * The `PriceAt` that `run` takes, from a read that names a failed read: a FAILED read throws (fixed words, the run's own catch
 * turns it into `left=read_failed`), an answered "no price" is null (`left=no_price`). Before this, a failed read was null too and
 * was printed as `no_price`, the same words as a token nobody prices (the owner's run of 2026-12-18: every chain 1 row).
 */
export function priceFromRead(read: PriceReadAt): PriceAt {
  return async (chainId, token, rawAmount, atSec) => {
    const answer = await read(chainId, token, rawAmount, atSec)
    if (!answer.answered) throw new Error('read_failed')
    return answer.usd
  }
}

/** The one column this script writes: what the page counts. `amount_out_usd` is never written. */
export interface Patch {
  amount_in_usd: number
}

/**
 * [goal 186, commit 3] Which kind of failure stopped the read of the database, in fixed words (never the error text, a URL or
 * a value): `url` (not an https URL, or the host did not resolve), `auth` (HTTP 401 or 403), `query` (the database answered
 * with anything else), `network` (no answer: connection refused, reset, timed out, aborted).
 */
export type ReadFailure = 'url' | 'auth' | 'query' | 'network'

export interface BackfillDb {
  /** The confirmed swaps, newest first, at most `limit`; 'error' when the database refused; `{ readFailure }` when it says which kind. */
  readConfirmed(limit: number): Promise<Row[] | 'error' | { readFailure: ReadFailure }>
  /** One conditional write: only while the row is confirmed and `amount_in_usd` is still empty. */
  fill(id: string, patch: Patch): Promise<'written' | 'unchanged' | 'error'>
}

export type LeftReason = 'eth_in_router_rule' | 'no_price' | 'bought_unpriced' | 'read_failed'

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
  basis: 'in' | 'estimate' | 'none'
  capped: boolean
  /** True when the 10 000 USD ceiling of a second-source sold side is what lowered the value (goal 183c, A126b R2-2). */
  atCeiling: boolean
  patch: Patch | null
  left: LeftReason | null
}

export interface Totals {
  confirmedRows: number
  candidates: number
  priced: number
  /** Of `priced`, the rows the 10 000 USD ceiling held down. */
  atCeiling: number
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

/** A confirmed row whose sold-side USD is empty: the only rows this script prices. */
function isCandidate(row: Row): boolean {
  return isEmpty(row.amount_in_usd) && row.status === 'confirmed'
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
    rawIn: validRaw(row.amount_in) ?? '-',
    rawOut: validRaw(row.amount_out) ?? '-',
    verified: row.verified_at !== null && row.verified_at !== undefined,
    tableUsd: today.usd,
  }
  const left = (reason: LeftReason): Decision => ({ ...base, proposedUsd: today.usd, basis: today.basis, capped: false, atCeiling: false, patch: null, left: reason })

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

  // Every side here is priced by the second source (the only one with a historical read by address).
  const secondSide = (usd: number | null): PricedSide => ({ usd, source: usd === null ? null : 'second' })
  let sold: PricedSide
  let bought: PricedSide
  try {
    const [usdIn, usdOut] = await Promise.all([side(row.token_in, row.amount_in), side(row.token_out, row.amount_out)])
    sold = secondSide(usdIn)
    bought = secondSide(usdOut)
  } catch {
    // A failed read leaves the row and the run goes on. Fixed words only: the error text is never printed.
    return left('read_failed')
  }

  const value = soldValueUsd(sold, bought)
  if (value.in === null) return left(sold.usd === null ? 'no_price' : 'bought_unpriced')
  const patch: Patch = { amount_in_usd: value.in }
  const after = swapVolume({ ...row, amount_in_usd: value.in })
  const atCeiling = value.in === SECOND_SOURCE_ONLY_MAX_USD && sold.usd !== null && sold.usd > SECOND_SOURCE_ONLY_MAX_USD
  return { ...base, proposedUsd: after.usd, basis: after.basis, capped: value.capped, atCeiling, patch, left: null }
}

export interface RunOptions {
  db: BackfillDb
  price: PriceAt
  apply: boolean
  /** One line of output. */
  out: (line: string) => Promise<void> | void
  /** Pause between rows (a public endpoint is not flooded). */
  pause?: () => Promise<void>
  /**
   * [goal 186, commit 2] Does this chain's endpoint answer? Called once for each chain that has a candidate row, BEFORE any row
   * is priced or written; false (or a throw) ends the run with `{ chainUnreadable: <chain id> }`: no line, no write.
   */
  checkChain?: (chainId: number) => Promise<boolean>
}

/** The line the script prints when a chain does not answer. Fixed words and a chain id (an integer): no URL, no error text. */
export function chainUnreadableLine(chainId: number): string {
  return `backfill-usd: chain ${chainId} could not be read (set RPC_URL_${chainId})`
}

function usd(value: number): string {
  return value.toFixed(2)
}

/** One line. `execution` marks an order fill: no `verified` field, and the row's own amount when it differs from what is priced. */
function describe(d: Decision, execution?: { recordedRaw: string | null }): string {
  const price = d.left === null ? `proposed=${usd(d.proposedUsd)} side=sold source=defillama${d.capped ? ' capped=yes' : ''}` : `left=${d.left}`
  return [
    `${forLog(d.at, 16).replace('T', ' ')} UTC`,
    `${execution ? 'execution ' : ''}id=${forLog(d.id, 8)}`,
    `chain=${d.chainId}`,
    `${forLog(d.sold, 20) || '?'} -> ${forLog(d.bought, 20) || '?'}`,
    `sold_raw=${forLog(d.rawIn, 80)}`,
    `bought_raw=${forLog(d.rawOut, 80)}`,
    ...(execution ? [] : [`verified=${d.verified ? 'yes' : 'no'}`]),
    `table_today=${usd(d.tableUsd)}`,
    price,
    ...(execution?.recordedRaw ? [`recorded_amount_in=${forLog(execution.recordedRaw, 80)}`] : []),
  ].join(' | ')
}

/** The first chain (lowest id) of `chainIds` that does not answer, or null when all do. A check that throws does not answer. */
async function firstUnreadableChain(chainIds: number[], checkChain: (chainId: number) => Promise<boolean>): Promise<number | null> {
  for (const chainId of [...new Set(chainIds)].sort((a, b) => a - b)) {
    let answers = false
    try {
      answers = await checkChain(chainId)
    } catch {
      answers = false
    }
    if (!answers) return chainId
  }
  return null
}

/** Writes every priced decision, APPLY_BATCH at a time, and counts what came of each. */
async function writeInBatches(
  decisions: Decision[],
  fill: BackfillDb['fill'],
  counts: { written: number; changedMeanwhile: number; writeFailed: number },
): Promise<void> {
  const toWrite = decisions.filter((d) => d.patch !== null)
  for (let i = 0; i < toWrite.length; i += APPLY_BATCH) {
    const results = await Promise.all(toWrite.slice(i, i + APPLY_BATCH).map((d) => fill(d.id, d.patch as Patch)))
    for (const r of results) {
      if (r === 'written') counts.written++
      else if (r === 'unchanged') counts.changedMeanwhile++
      else counts.writeFailed++
    }
  }
}

/** The whole run. Returns the totals; every line it prints goes through `options.out`. */
export async function run(options: RunOptions): Promise<Totals | 'read_error' | { readError: ReadFailure } | { chainUnreadable: number }> {
  const rows = await options.db.readConfirmed(READ_LIMIT)
  if (rows === 'error') return 'read_error'
  if (!Array.isArray(rows)) return { readError: rows.readFailure }

  // [goal 186, commit 2] Every chain that has a candidate row must answer before the first row is priced: a chain that does not
  // would otherwise leave all its rows behind, one slow read at a time (the owner's run of 2026-12-18, chain 1).
  if (options.checkChain) {
    const down = await firstUnreadableChain(rows.filter(isCandidate).map((row) => Number(row.chain_id) || 1), options.checkChain)
    if (down !== null) return { chainUnreadable: down }
  }

  const totals: Totals = {
    confirmedRows: rows.length,
    candidates: 0,
    priced: 0,
    atCeiling: 0,
    left: 0,
    leftByReason: { eth_in_router_rule: 0, no_price: 0, bought_unpriced: 0, read_failed: 0 },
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
    if (!isCandidate(row)) {
      totals.proposedTotal += today
      continue
    }
    totals.candidates++
    if (options.pause) await options.pause()
    const d = await decide(row, options.price)
    decisions.push(d)
    await options.out(describe(d))
    totals.proposedTotal += d.proposedUsd
    if (d.left === null) {
      totals.priced++
      if (d.atCeiling) totals.atCeiling++
    }
    else {
      totals.left++
      totals.leftByReason[d.left]++
    }
  }
  totals.difference = totals.proposedTotal - totals.pageTotalToday

  if (options.apply) await writeInBatches(decisions, (id, patch) => options.db.fill(id, patch), totals)

  await options.out('')
  await options.out(`mode: ${options.apply ? 'APPLY (wrote only empty values)' : 'DRY RUN (nothing written)'}`)
  await options.out(`confirmed swaps read: ${totals.confirmedRows}`)
  await options.out(`rows with no sold-side USD value: ${totals.candidates}`)
  await options.out(`rows priced: ${totals.priced} (held to the ${SECOND_SOURCE_ONLY_MAX_USD} USD ceiling: ${totals.atCeiling})`)
  await options.out(`rows left unpriced: ${totals.left} (no price: ${totals.leftByReason.no_price}, sold priced but bought not: ${totals.leftByReason.bought_unpriced}, read failed: ${totals.leftByReason.read_failed}, ETH-in router rule: ${totals.leftByReason.eth_in_router_rule})`)
  await options.out(`page total today (swaps only; order executions are counted apart): ${usd(totals.pageTotalToday)}`)
  await options.out(`proposed total: ${usd(totals.proposedTotal)}`)
  await options.out(`difference: ${totals.difference >= 0 ? '+' : ''}${usd(totals.difference)}`)
  if (options.apply) await options.out(`written: ${totals.written}, changed meanwhile (left): ${totals.changedMeanwhile}, write failed: ${totals.writeFailed}`)
  return totals
}

// ── [goal 189] The second pass: order executions (DCA, limit, stop-loss fills) ──────────────────────────────────────
//
// The same rules as above (`decide`: both sides at the fill's time by the second source, soldValueUsd, the same column name,
// dry run by default, one conditional write per row) on `order_executions`, for the fills the PAGE counts. What was sold is
// one fill of the order (perChunkAmount, the page's own), not the row's amount_in; what was bought is the row's amount_out,
// and a fill with none recorded ("0") is left: there is nothing to cross-check it against.

/** The columns read. No wallet. `tx_hash` only to skip a transaction that is counted already; it is never printed. */
export const EXECUTION_COLUMNS =
  'id, created_at, status, tx_hash, amount_in, amount_out, amount_in_usd, orders(token_in, token_in_symbol, token_out, token_out_symbol, chain_id, dca_total, amount_in)'

export interface ExecutionsDb {
  /** The confirmed executions with their order, newest first (the page's query), at most `limit`. */
  readExecutions(limit: number): Promise<Row[] | { readFailure: ReadFailure }>
  /** The transaction hashes of the swaps the page counts: an execution of one of them is not counted again. */
  readCountedSwapTransactions(limit: number): Promise<Row[] | { readFailure: ReadFailure }>
  /** One conditional write: only while the row is confirmed and `amount_in_usd` is still empty. */
  fill(id: string, patch: Patch): Promise<'written' | 'unchanged' | 'error'>
}

export interface CountedExecution {
  row: Row
  order: Row
}

/** The embedded parent order (an object, or a list of one), as the page reads it; null when there is none. */
function parentOrder(row: Row): Row | null {
  const order = Array.isArray(row.orders) ? row.orders[0] : row.orders
  return typeof order === 'object' && order !== null ? (order as Row) : null
}

/** The executions the page counts: confirmed, with their order, one per transaction (a swaps row of it wins). */
export function countedExecutions(executions: Row[], swaps: Row[]): CountedExecution[] {
  const events = [
    ...swaps.map((swap) => ({ tx: text(swap.tx_hash), fill: null as CountedExecution | null })),
    ...executions.flatMap((row) => {
      const order = row.status === 'confirmed' ? parentOrder(row) : null
      return order ? [{ tx: text(row.tx_hash), fill: { row, order } }] : []
    }),
  ]
  return onePerTransaction(events, (event) => event.tx).flatMap((event) => (event.fill ? [event.fill] : []))
}

/** A raw amount worth pricing: plain digits and not zero; else null. */
function nonZeroRaw(value: unknown): string | null {
  const raw = validRaw(value)
  return raw === null || /^0+$/.test(raw) ? null : raw
}

/** What one fill of `order` sells, as the page values it; null when the order's amount is not a number or comes to nothing. */
function soldByOneFill(order: Row): string | null {
  const total = String(order.amount_in ?? '')
  // Checked here so that perChunkAmount never logs a value the database holds that is not an amount.
  if (!/^\d{1,78}(\.\d*)?$/.test(total)) return null
  return nonZeroRaw(perChunkAmount(total, Number(order.dca_total) || 1))
}

/** One fill: priced by `decide`, with the page's execution rule for what it counts today and would count. Never throws. */
export async function decideExecution({ row, order }: CountedExecution, price: PriceAt): Promise<Decision> {
  const sold = soldByOneFill(order)
  const symbol = text(order.token_in_symbol)
  const priced = await decide(
    {
      id: row.id,
      created_at: row.created_at,
      chain_id: order.chain_id,
      status: 'confirmed',
      token_in: order.token_in,
      token_in_symbol: symbol,
      token_out: order.token_out,
      token_out_symbol: order.token_out_symbol,
      amount_in: sold,
      amount_out: nonZeroRaw(row.amount_out),
      amount_in_usd: null,
    },
    price,
  )
  const today = executionVolume(sold ?? '0', symbol, row.amount_in_usd)
  const after = priced.patch ? executionVolume(sold ?? '0', symbol, priced.patch.amount_in_usd) : today
  return { ...priced, tableUsd: today.usd, proposedUsd: after.usd, basis: after.basis }
}

export type ExecutionLeftReason = Exclude<LeftReason, 'eth_in_router_rule'>

export interface ExecutionTotals {
  read: number
  counted: number
  candidates: number
  priced: number
  /** Of `priced`, the rows the 10 000 USD ceiling held down. */
  atCeiling: number
  left: number
  leftByReason: Record<ExecutionLeftReason, number>
  /** What the counted executions add to the page today, and would after the fill. */
  pageTotalToday: number
  proposedTotal: number
  difference: number
  written: number
  changedMeanwhile: number
  writeFailed: number
}

export type ExecutionRunOptions = Omit<RunOptions, 'db'> & { db: ExecutionsDb }

/** The executions pass. Returns its totals; every line it prints goes through `options.out`. */
export async function runExecutions(options: ExecutionRunOptions): Promise<ExecutionTotals | { readError: ReadFailure } | { chainUnreadable: number }> {
  const executions = await options.db.readExecutions(READ_LIMIT)
  if (!Array.isArray(executions)) return { readError: executions.readFailure }
  const swaps = await options.db.readCountedSwapTransactions(READ_LIMIT)
  if (!Array.isArray(swaps)) return { readError: swaps.readFailure }

  const counted = countedExecutions(executions, swaps)
  const candidates = counted.filter(({ row }) => isEmpty(row.amount_in_usd))
  if (options.checkChain) {
    const down = await firstUnreadableChain(candidates.map(({ order }) => Number(order.chain_id) || 1), options.checkChain)
    if (down !== null) return { chainUnreadable: down }
  }

  const totals: ExecutionTotals = {
    read: executions.length,
    counted: counted.length,
    candidates: candidates.length,
    priced: 0,
    atCeiling: 0,
    left: 0,
    leftByReason: { no_price: 0, bought_unpriced: 0, read_failed: 0 },
    pageTotalToday: 0,
    proposedTotal: 0,
    difference: 0,
    written: 0,
    changedMeanwhile: 0,
    writeFailed: 0,
  }
  await options.out('')
  await options.out('order executions (DCA, limit, stop-loss), counted apart from the swaps:')
  const decisions: Decision[] = []
  for (const execution of counted) {
    const { row, order } = execution
    if (!isEmpty(row.amount_in_usd)) {
      const stored = executionVolume(soldByOneFill(order) ?? '0', text(order.token_in_symbol), row.amount_in_usd).usd
      totals.pageTotalToday += stored
      totals.proposedTotal += stored
      continue
    }
    if (options.pause) await options.pause()
    const d = await decideExecution(execution, options.price)
    decisions.push(d)
    const recorded = validRaw(row.amount_in)
    await options.out(describe(d, { recordedRaw: recorded === d.rawIn ? null : recorded }))
    totals.pageTotalToday += d.tableUsd
    totals.proposedTotal += d.proposedUsd
    if (d.left === null) {
      totals.priced++
      if (d.atCeiling) totals.atCeiling++
    } else {
      totals.left++
      totals.leftByReason[d.left as ExecutionLeftReason]++
    }
  }
  totals.difference = totals.proposedTotal - totals.pageTotalToday

  if (options.apply) await writeInBatches(decisions, (id, patch) => options.db.fill(id, patch), totals)

  await options.out('')
  await options.out(`mode: ${options.apply ? 'APPLY (wrote only empty values)' : 'DRY RUN (nothing written)'}`)
  await options.out(`confirmed order executions read: ${totals.read}`)
  await options.out(`order executions the page counts: ${totals.counted}`)
  await options.out(`order executions with no stored USD value: ${totals.candidates}`)
  await options.out(`order executions priced: ${totals.priced} (held to the ${SECOND_SOURCE_ONLY_MAX_USD} USD ceiling: ${totals.atCeiling})`)
  await options.out(`order executions left unpriced: ${totals.left} (no price: ${totals.leftByReason.no_price}, sold priced but bought not: ${totals.leftByReason.bought_unpriced}, read failed: ${totals.leftByReason.read_failed})`)
  await options.out(`order executions total on the page today: ${usd(totals.pageTotalToday)}`)
  await options.out(`proposed order executions total: ${usd(totals.proposedTotal)}`)
  await options.out(`order executions difference: ${totals.difference >= 0 ? '+' : ''}${usd(totals.difference)}`)
  if (options.apply) await options.out(`written: ${totals.written}, changed meanwhile (left): ${totals.changedMeanwhile}, write failed: ${totals.writeFailed}`)
  return totals
}

// ── What a failed read of the database was (goal 186, commit 3) ──────────────────────────────────────────────────────

/** The line the script prints when the database cannot be read. Fixed words: the kind, never the error text or the URL. */
export function readFailureLine(kind: ReadFailure): string {
  return `backfill-usd: the database could not be read (kind: ${kind})`
}

/** `url` when SUPABASE_URL is not an https URL with a host (checked before any request); null when it is one. */
export function supabaseUrlProblem(value: string): 'url' | null {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.hostname !== '' ? null : 'url'
  } catch {
    return 'url'
  }
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (typeof error !== 'object' || error === null) return ''
  const fields = error as Record<string, unknown>
  return ['message', 'details', 'code'].map((key) => (typeof fields[key] === 'string' ? (fields[key] as string) : '')).join(' ')
}

/**
 * The kind of a failed read, from the client's own answer: its HTTP `status` (supabase-js sets 0 when no answer came) and, for
 * "no answer", the cause it names. Reads the error text to decide and returns only a fixed word.
 */
export function classifyReadFailure(result: { error?: unknown; status?: unknown }): ReadFailure {
  const { status } = result
  if (status === 401 || status === 403) return 'auth'
  if (typeof status === 'number' && status !== 0) return 'query'
  const text = errorText(result.error)
  if (/ENOTFOUND/.test(text)) return 'url'
  if (status === 0 || /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR|AbortError|network|timed? ?out/i.test(text)) return 'network'
  return 'query'
}

// ── The database side ───────────────────────────────────────────────────────────────────────────────────────────

interface DbResult {
  data: unknown[] | null
  error: unknown
  /** The HTTP status of the answer; 0 when no answer came (supabase-js). */
  status?: number
}
interface ReadBuilder {
  eq(column: string, value: unknown): ReadBuilder
  not(column: string, operator: string, value: unknown): ReadBuilder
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

/** Reads `page(from, to)` until a short page or `limit` rows; a failed page is named by its kind. */
async function readPages(page: (from: number, to: number) => PromiseLike<DbResult>, limit: number): Promise<Row[] | { readFailure: ReadFailure }> {
  const rows: Row[] = []
  for (let from = 0; from < limit; from += PAGE) {
    let result: DbResult
    try {
      result = await page(from, Math.min(from + PAGE, limit) - 1)
    } catch (thrown) {
      return { readFailure: classifyReadFailure({ error: thrown }) }
    }
    const { data, error, status } = result
    if (error || !data) return { readFailure: classifyReadFailure({ error, status }) }
    rows.push(...(data as Row[]))
    if (data.length < PAGE) break
  }
  return rows
}

/** Only while the row is confirmed and its sold-side USD is still empty: a value stored meanwhile is never overwritten. */
async function fillIfEmpty(update: WriteBuilder, id: string): Promise<'written' | 'unchanged' | 'error'> {
  const { data, error } = await update.eq('id', id).eq('status', 'confirmed').is('amount_in_usd', null).select('id')
  if (error) return 'error'
  return data !== null && data.length === 1 ? 'written' : 'unchanged'
}

export function supabaseBackfillDb(client: SwapsClient): BackfillDb {
  return {
    readConfirmed: (limit) =>
      readPages((from, to) => client.from('swaps').select(BACKFILL_COLUMNS).eq('status', 'confirmed').order('created_at', { ascending: false }).range(from, to), limit),
    fill: (id, patch) => fillIfEmpty(client.from('swaps').update(patch), id),
  }
}

/** The calls the executions pass makes on the Supabase client. */
export interface ExecutionsClient {
  from(table: 'swaps' | 'order_executions'): {
    select(columns: string): ReadBuilder
    update(value: Patch): WriteBuilder
  }
}

export function supabaseExecutionsDb(client: ExecutionsClient): ExecutionsDb {
  return {
    readExecutions: (limit) =>
      readPages((from, to) => client.from('order_executions').select(EXECUTION_COLUMNS).eq('status', 'confirmed').order('created_at', { ascending: false }).range(from, to), limit),
    // publicSwaps: the page's own choice of which swaps it counts (SWAPS_PUBLIC_VERIFIED_ONLY).
    readCountedSwapTransactions: (limit) =>
      readPages((from, to) => publicSwaps(client.from('swaps').select('tx_hash').eq('status', 'confirmed')).order('created_at', { ascending: false }).range(from, to), limit),
    fill: (id, patch) => fillIfEmpty(client.from('order_executions').update(patch), id),
  }
}
