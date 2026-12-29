/**
 * [SEC-12 / goal 145] Token decimals for the server's swap price check, from the chain's own records, never from the request.
 *
 * Order, per (chainId, token):
 *  1. Native ETH (0xEeee…EEeE) → 18 on every supported chain.
 *  2. The generated token catalog of THAT chain (`src/config/generated/token-catalog.<chainId>.json`): its decimals were
 *     cross-checked against the chain by the catalog guard when the catalog was built (FATAL decimals check).
 *  3. Else one ERC-20 `decimals()` read through the server RPC of that chain (`readErc20Decimals` → `getRpcUrlForChain`,
 *     the same channel the price check's Chainlink reads use), ABORTED at DECIMALS_READ_TIMEOUT_MS (S-3: the request itself
 *     stops, not only the wait). [goal 145b] The answer is
 *     taken when it is an integer from DECIMALS_MIN (0: a real, if rare, answer) to DECIMALS_MAX (36); anything else, a
 *     revert, an RPC error or the deadline is unavailable. A successful read is cached for the process lifetime (decimals of
 *     a deployed token do not change), at most DECIMALS_CACHE_MAX entries, oldest out first. A failed read is not cached.
 *  4. None of the above → null. The price check then FAILS CLOSED (swap-checks.ts, goal 145b): a side it cannot value is
 *     never priced as fine.
 *
 * A request's own decimals are never consulted here; `noteRequestDecimals` only logs that one disagreed, without the value.
 */
import { NATIVE_ETH } from './constants'
import { DEFAULT_CHAIN_ID, getSupportedChainIds } from './chains/registry'
import { GENERATED_TOKEN_CATALOG } from './chains/token-catalog.generated'
import { readErc20Decimals } from './chainlink'

export const NATIVE_DECIMALS = 18
/** Deadline of the on-chain decimals() read; past it the token has no decimals for this request. */
export const DECIMALS_READ_TIMEOUT_MS = 2_500
/** [goal 145b] Bounds of an on-chain decimals() answer this module accepts (its own, not fetchErc20Decimals' 1 to 30). */
export const DECIMALS_MIN = 0
export const DECIMALS_MAX = 36
/** Upper bound on the on-chain read cache. */
export const DECIMALS_CACHE_MAX = 2_000

export type DecimalsSource = 'native' | 'catalog' | 'chain' | 'unavailable'
export interface ResolvedDecimals {
  decimals: number | null
  source: DecimalsSource
}

let catalogIndex: Map<string, number> | null = null
function catalogDecimals(chainId: number, token: string): number | null {
  if (!catalogIndex) {
    catalogIndex = new Map()
    for (const [chain, rows] of Object.entries(GENERATED_TOKEN_CATALOG)) {
      for (const row of rows) {
        if (Number.isInteger(row.decimals) && row.decimals >= 0) catalogIndex.set(`${chain}:${row.address.toLowerCase()}`, row.decimals)
      }
    }
  }
  return catalogIndex.get(`${chainId}:${token}`) ?? null
}

const readCache = new Map<string, number>()

/** Test-only: forget the on-chain reads. */
export function _clearTokenDecimalsCache(): void {
  readCache.clear()
}

/**
 * [goal 145b S-3] Run `read` with a deadline that ABORTS it: at `ms` the signal handed to the read fires (rpcCall passes it to
 * fetch, so the request itself stops) and the answer is null. A read that settles first clears the deadline; a rejection, or a
 * read that throws before returning its promise, is null.
 */
export function withAbortingDeadline<T>(read: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T | null> {
  const controller = new AbortController()
  return new Promise((resolve) => {
    const timer = setTimeout(() => { controller.abort(); resolve(null) }, ms)
    let pending: Promise<T>
    try {
      pending = read(controller.signal)
    } catch {
      clearTimeout(timer)
      resolve(null)
      return
    }
    pending.then(
      (value) => { clearTimeout(timer); resolve(value) },
      () => { clearTimeout(timer); resolve(null) },
    )
  })
}

/** Decimals of `token` on `chainId`, with where they came from. Never throws. */
export async function resolveTokenDecimals(token: string, chainId: number = DEFAULT_CHAIN_ID): Promise<ResolvedDecimals> {
  if (typeof token !== 'string') return { decimals: null, source: 'unavailable' }
  const addr = token.toLowerCase()
  if (addr === NATIVE_ETH.toLowerCase()) return { decimals: NATIVE_DECIMALS, source: 'native' }

  const fromCatalog = catalogDecimals(chainId, addr)
  if (fromCatalog !== null) return { decimals: fromCatalog, source: 'catalog' }

  const key = `${chainId}:${addr}`
  const cached = readCache.get(key)
  if (cached !== undefined) return { decimals: cached, source: 'chain' }

  let read: number | null = null
  try {
    read = await withAbortingDeadline((signal) => readErc20Decimals(addr, chainId, signal), DECIMALS_READ_TIMEOUT_MS)
  } catch {
    read = null
  }
  if (read === null || !Number.isInteger(read) || read < DECIMALS_MIN || read > DECIMALS_MAX) {
    return { decimals: null, source: 'unavailable' }
  }

  if (readCache.size >= DECIMALS_CACHE_MAX) {
    const oldest = readCache.keys().next().value
    if (oldest !== undefined) readCache.delete(oldest)
  }
  readCache.set(key, read)
  return { decimals: read, source: 'chain' }
}

/**
 * Log, WITHOUT the value, that a request carried decimals for `side` that disagree with the resolved ones (or that none could
 * be resolved). The request value is ignored either way; this line only makes a lying or stale client visible.
 */
export function noteRequestDecimals(side: 'src' | 'dst', requestValue: unknown, resolved: ResolvedDecimals, chainId: number): void {
  if (requestValue === undefined || requestValue === null) return
  if (resolved.decimals !== null && Number(requestValue) === resolved.decimals) return
  // Only a static registry id reaches the log line (CodeQL js/log-injection), never the caller's value.
  const known = getSupportedChainIds().find((id) => id === chainId) ?? 'other'
  console.warn(`[SEC-12] request ${side} decimals ignored: they disagree with the ${resolved.source} decimals on chain ${known}`)
}
