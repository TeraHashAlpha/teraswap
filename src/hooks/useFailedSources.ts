import { useEffect, useMemo, useReducer, useSyncExternalStore } from 'react'
import { failedSources, nextFailedSourceExpiry, NO_FAILED_SOURCES, subscribeFailedSources } from '@/lib/failed-sources'
import type { Token } from '@/lib/tokens'

/** [goal 199 R2] The sources marked as failed for this trade, re-read when a mark is made and when one runs out. */
export function useFailedSources(chainId: number, tokenIn: Token | null, tokenOut: Token | null): ReadonlySet<string> {
  const inAddress = tokenIn?.address
  const outAddress = tokenOut?.address
  const trade = useMemo(() => (inAddress && outAddress ? { chainId, tokenIn: inAddress, tokenOut: outAddress } : null), [chainId, inAddress, outAddress])
  const read = () => (trade ? failedSources(trade) : NO_FAILED_SOURCES)
  const failed = useSyncExternalStore(subscribeFailedSources, read, () => NO_FAILED_SOURCES)
  const [, reread] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const until = trade ? nextFailedSourceExpiry(trade) : null
    if (until === null) return
    const timer = setTimeout(reread, until - Date.now() + 1)
    return () => clearTimeout(timer)
  }, [trade, failed])
  return failed
}
