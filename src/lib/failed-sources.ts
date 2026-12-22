/**
 * [goal 199 R2] Sources that just failed to build or simulate a swap, for one chain and one sell → buy pair.
 *
 * Owner's rule (2026-12-22): "If a user tried and got an error, the second time the route is already the next one, even without
 * the best price." A marked source is not selected and not walked to for FAILED_SOURCE_TTL_MS; it stays in the Compare list, flagged.
 *
 * Memory of this tab only: a module variable. Nothing is stored, sent or shared, and a reload forgets it.
 */
import type { MetaQuoteResult } from '@/lib/adapters/types'
import { isExecutableSource } from '@/lib/executable-sources'

export const FAILED_SOURCE_TTL_MS = 5 * 60_000

/** The words the Compare list puts beside a marked source (v1 and v2). */
export const UNAVAILABLE_LABEL = 'Unavailable for now'
export const UNAVAILABLE_TITLE = 'This route just failed for this pair. It can be used again in a few minutes.'

export interface FailedTrade {
  chainId: number
  tokenIn: string
  tokenOut: string
}

export const NO_FAILED_SOURCES: ReadonlySet<string> = new Set()

interface Mark {
  until: number
  /** The sell amount (base units) it failed at: with no other route left, another amount is worth asking for. */
  amount: string
}

const marks = new Map<string, Map<string, Mark>>()
const snapshots = new Map<string, ReadonlySet<string>>()
const listeners = new Set<() => void>()

const keyOf = (t: FailedTrade) => `${t.chainId}:${t.tokenIn.toLowerCase()}:${t.tokenOut.toLowerCase()}`

export function markSourceFailed(trade: FailedTrade, source: string, amount: string): void {
  const key = keyOf(trade)
  marks.set(key, new Map(marks.get(key)).set(source, { until: Date.now() + FAILED_SOURCE_TTL_MS, amount }))
  listeners.forEach((notify) => notify())
}

/** The marked sources of this trade. The same Set object until its content changes, as useSyncExternalStore needs. */
export function failedSources(trade: FailedTrade): ReadonlySet<string> {
  const key = keyOf(trade)
  const now = Date.now()
  const live = [...(marks.get(key) ?? [])].filter(([, m]) => m.until > now).map(([source]) => source)
  if (live.length === 0) return NO_FAILED_SOURCES
  const last = snapshots.get(key)
  if (last && last.size === live.length && live.every((s) => last.has(s))) return last
  const next = new Set(live)
  snapshots.set(key, next)
  return next
}

/** When the next mark of this trade ends (epoch ms), or null. */
export function nextFailedSourceExpiry(trade: FailedTrade): number | null {
  const now = Date.now()
  const live = [...(marks.get(keyOf(trade))?.values() ?? [])].map((m) => m.until).filter((until) => until > now)
  return live.length > 0 ? Math.min(...live) : null
}

/**
 * The sources of `ranked` a swap may ask, in order. A marked one is left out while another is left; when all are marked, only those
 * that failed at a DIFFERENT amount come back, so "try again in a few minutes or change the amount" is true both ways.
 */
export function sourcesToAsk<S extends string>(trade: FailedTrade, amount: string, ranked: readonly S[]): S[] {
  const failed = failedSources(trade)
  const free = ranked.filter((s) => !failed.has(s))
  return free.length > 0 ? free : ranked.filter((s) => marks.get(keyOf(trade))?.get(s)?.amount !== amount)
}

export function subscribeFailedSources(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Tests only: forget everything. */
export function resetFailedSources(): void {
  marks.clear()
  snapshots.clear()
}

/**
 * Rebase `best` onto the highest-ranked source that can settle on this chain and is not marked, keeping the `best === all[0]`
 * contract; the marked ones stay in `all`. Identity-returns the input when best is not marked, or when nothing else is left (the
 * caller sees that `best` is itself marked and offers no swap).
 */
export function scopeToAvailable(meta: MetaQuoteResult | null, failed: ReadonlySet<string>, chainId: number): MetaQuoteResult | null {
  if (!meta || !failed.has(meta.best.source)) return meta
  const next = meta.all.find((q) => !failed.has(q.source) && isExecutableSource(q.source, chainId))
  return next ? { ...meta, best: next, all: [next, ...meta.all.filter((q) => q !== next)] } : meta
}
