#!/usr/bin/env tsx
/**
 * [goal 183, commit 4] What would the OLD confirmed swaps be worth at the price of their own day? THE OWNER RUNS THIS, in
 * the owner's terminal, with the owner's environment. This repository's agents never call a production database.
 *
 *   npx --yes tsx --tsconfig tsconfig.json scripts/swaps/backfill-usd.ts               (dry run: reads, prints, writes nothing)
 *   APPLY=1 npx --yes tsx --tsconfig tsconfig.json scripts/swaps/backfill-usd.ts       (fills only EMPTY values)
 *
 * Environment, by NAME (no value is ever printed): SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (the database);
 * RPC_URL_1, RPC_URL_8453, RPC_URL_42161 (the token's decimals() read, as in verify-stored-swaps.ts; a public endpoint
 * when unset, which may not answer: set RPC_URL_<chain id> for every chain you have rows on); APPLY=1 (write).
 * Before it prices a row it reads one decimals() per chain that has a candidate row; a chain that does not answer ends the run
 * with `chain <id> could not be read (set RPC_URL_<id>)` and exit 1, with nothing priced or written.
 *
 * stdout: one line per row that has no USD value (date, ids shortened, symbols, raw amounts, what the page adds today, the
 * proposed value, which side counts and which source), then the totals. A wallet or a transaction hash is never read, so
 * never printed. Runbook: docs/Runbooks/BACKFILL-SWAP-USD.md.
 * It ends by setting process.exitCode, never by calling process.exit, so a long report is not cut short when stdout is a pipe.
 */
import { createClient } from '@supabase/supabase-js'
import { secondSourceUsdRead } from '@/lib/swap-log/second-price'
import { getWrappedNative } from '@/lib/chains/registry'
import { readErc20Decimals } from '@/lib/chainlink'
import { chainUnreadableLine, priceFromRead, readFailureLine, run, supabaseBackfillDb, supabaseUrlProblem, type SwapsClient } from './backfill-usd-lib'

/** Writes one line and waits for the stream when it asks to (a pipe that is read slowly). */
function out(line: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.stdout.write(`${line}\n`)) resolve()
    else process.stdout.once('drain', () => resolve())
  })
}

const PAUSE_MS = 250

/**
 * [goal 186, commit 2] One `decimals()` read of the chain's wrapped native token (a contract that has one on every chain here):
 * the chain's endpoint answers, or it does not. A chain the registry does not know has no endpoint to check; its rows are left
 * as `no_price` without a read, as before.
 */
async function checkChain(chainId: number): Promise<boolean> {
  let wrapped: string
  try {
    wrapped = getWrappedNative(chainId)
  } catch {
    return true
  }
  return (await readErc20Decimals(wrapped, chainId)) !== null
}

async function main(): Promise<number> {
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    console.error('backfill-usd: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (names only; no value is printed)')
    return 1
  }
  // [goal 186, commit 3] A URL that is not an https URL is named before any request (createClient would throw on it).
  if (supabaseUrlProblem(url) !== null) {
    console.error(readFailureLine('url'))
    return 1
  }
  const apply = process.env.APPLY === '1'
  const client = createClient(url, key, { auth: { persistSession: false } }) as unknown as SwapsClient
  // A failed read (price source or chain) is `read_failed`, never `no_price` (goal 186, commit 1).
  const price = priceFromRead((chainId, token, rawAmount, atSec) => secondSourceUsdRead(chainId, token, rawAmount, atSec))
  const result = await run({
    db: supabaseBackfillDb(client),
    price,
    apply,
    out,
    pause: () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS)),
    checkChain,
  })
  if (result === 'read_error') {
    console.error(readFailureLine('query'))
    return 1
  }
  if ('readError' in result) {
    console.error(readFailureLine(result.readError))
    return 1
  }
  if ('chainUnreadable' in result) {
    console.error(chainUnreadableLine(result.chainUnreadable))
    return 1
  }
  return apply && result.writeFailed > 0 ? 1 : 0
}

void main().then(
  (code) => {
    process.exitCode = code
  },
  () => {
    // main() reports its own failures; this is only for a bug in it. Fixed words, no error text.
    console.error('backfill-usd: failed')
    process.exitCode = 1
  },
)
