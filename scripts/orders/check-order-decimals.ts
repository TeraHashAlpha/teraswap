#!/usr/bin/env tsx
/**
 * [goal 201 R4] Which orders that can still execute hold decimals the chain does not report? READ-ONLY: it only selects, and
 * it has no apply mode. THE OWNER RUNS THIS, in the owner's terminal: this repository's agents never call a production
 * database or a live RPC.
 *
 *   npx --yes tsx --tsconfig tsconfig.json scripts/orders/check-order-decimals.ts
 *
 * Environment, by NAME (no value is ever printed); it does not start unless all are set:
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RPC_URL_1, RPC_URL_8453, RPC_URL_42161
 *
 * stdout: one JSON line per order whose stored decimals differ, nothing else:
 *   {"order":"1a2b3c4d","chain":8453,"tokenIn":"0x…","tokenOut":"0x…","stored":[in,out],"onChain":[in,out]}
 * stderr: the NAME of the RPC variable used per chain, each token whose decimals() could not be read (null above), a summary.
 * Exit: 0 every order checked and equal · 1 one differs or could not be checked · 2 not started, or orders unreadable.
 * It sets process.exitCode and never calls process.exit, so a long report is not cut short when stdout is a pipe.
 */
import { createClient } from '@supabase/supabase-js'
import { readErc20Decimals } from '@/lib/chainlink'
import { RPC_ENV_CHAIN_IDS } from '@/lib/rpc-env'
import { missingEnv, run, type OrdersReadDb } from './check-order-decimals-lib'

const READ_TIMEOUT_MS = 10_000

// The RPC resolver logs which variable NAME it uses with console.info; stdout is only for the rows that differ.
console.info = (...args: unknown[]) => console.error(...args)

function out(line: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.stdout.write(`${line}\n`)) resolve()
    else process.stdout.once('drain', () => resolve())
  })
}

async function main(): Promise<number> {
  const missing = missingEnv(process.env)
  if (missing.length > 0) {
    console.error(`check-order-decimals: not started, unset: ${missing.join(', ')}`)
    return 2
  }
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
  return run({
    db: db as unknown as OrdersReadDb,
    chainIds: RPC_ENV_CHAIN_IDS,
    readDecimals: (token, chainId) => readErc20Decimals(token, chainId, AbortSignal.timeout(READ_TIMEOUT_MS)),
    out,
    err: (line) => console.error(line),
  })
}

void main().then(
  (code) => {
    process.exitCode = code
  },
  () => {
    // Fixed words: an error's text can carry a URL.
    console.error('check-order-decimals: failed')
    process.exitCode = 2
  },
)
