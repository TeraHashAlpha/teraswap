/**
 * [goal 199 R3] What the site does about a source whose circuit breaker is open on the chain in question.
 *
 * Measured (src/app/api/swap/route.open-breaker.test.ts): a fresh fan-out already leaves an open source out, but a quote served from
 * a cache still ranked it best, and once the cooldown ended the next visitor's swap was sent to it as the breaker's test request.
 * Thresholds and cooldowns are untouched: a quote is still what tests the source again.
 */
import { circuitKey, getBreakerState } from '@/lib/adapters/circuit-breaker'
import type { MetaQuoteResult } from '@/lib/adapters/types'

/** /api/swap's answer when the source cannot be asked now and the caller said it has another one: the client walks at once. */
export const SOURCE_UNAVAILABLE = { error: 'This route is not available right now.', code: 'SOURCE_UNAVAILABLE' } as const

/** A quote without the sources whose breaker is open on `chainId`. A copy: a cached value is shared. Unchanged when none is open, or all are. */
export async function leaveOutOpenSources(meta: MetaQuoteResult, chainId: number | undefined): Promise<MetaQuoteResult> {
  const states = await Promise.all(meta.all.map((q) => getBreakerState(circuitKey(q.source, chainId))))
  const all = meta.all.filter((_, i) => states[i] !== 'OPEN')
  if (all.length === meta.all.length || all.length === 0) return meta
  return { ...meta, all, best: all.includes(meta.best) ? meta.best : all[0] }
}

/** May a visitor's swap be sent to this source, when there is another one to take it to? Not while its breaker is open or being tested. */
export async function shouldWalkNow(source: string, chainId: number | undefined): Promise<boolean> {
  return (await getBreakerState(circuitKey(source, chainId))) !== 'CLOSED'
}
