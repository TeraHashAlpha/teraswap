import { useCallback, useEffect, useRef } from 'react'
import type { useSwap } from './useSwap'

/**
 * [goal 199 R4] What happens when the walk ended on another route than the accepted one (owner's rule, 2026-12-22): it pays the same
 * or more → straight to the wallet; it pays less → one question, and Continue goes straight to the wallet. Either way what is sent is
 * the hook's frozen transaction, the one the amount belongs to: nothing is rebuilt in between. v1 and v2 share this.
 *
 * `priceBlocked` is the card's own price check on the new route's amount; when it refuses, nothing is asked and nothing is sent.
 */
export function useRouteSwitch(
  swap: Pick<ReturnType<typeof useSwap>, 'status' | 'pendingSwap' | 'routeSwitch' | 'confirmSwap' | 'refuseNewRoute'>,
  priceBlocked: (toAmount: string) => boolean,
) {
  const { confirmSwap, refuseNewRoute } = swap
  const route = swap.status === 'confirming' && swap.pendingSwap && swap.routeSwitch ? swap.routeSwitch : null
  const frozen = route ? swap.pendingSwap : null
  const blocked = route !== null && priceBlocked(route.toAmount)
  const question = route && !blocked && route.lessPercent !== null ? { ...route, lessPercent: route.lessPercent } : null
  const send = route !== null && !blocked && route.lessPercent === null

  // One decision per frozen transaction: a second render, or a double click on Continue, never sends it twice.
  const decided = useRef<unknown>(null)
  useEffect(() => {
    if (!frozen || decided.current === frozen || !(blocked || send)) return
    decided.current = frozen
    if (blocked) refuseNewRoute()
    else confirmSwap()
  }, [frozen, blocked, send, confirmSwap, refuseNewRoute])

  const accept = useCallback(() => {
    if (!frozen || blocked || decided.current === frozen) return
    decided.current = frozen
    confirmSwap()
  }, [frozen, blocked, confirmSwap])

  return {
    /** The ordinary review of the frozen transaction must not be shown: this hook is deciding about it. */
    pending: route !== null,
    question,
    accept,
  }
}
