'use client'

import { useCallback, useSyncExternalStore } from 'react'

const nowSecond = () => Math.floor(Date.now() / 1000)
const noClock = () => 0

/**
 * [goal 171] Whole seconds left until `until` (ms since the epoch, this browser's clock), counting down once a second; 0 when there is
 * no `until` or it has passed. Used by the Portfolio page's failure line and its "Try again" button after a 429. The clock is an external
 * store (the second the browser is in), so no state is set from an effect and nothing impure is called while rendering.
 */
export function useSecondsLeft(until: number | null | undefined): number {
  const subscribe = useCallback(
    (onTick: () => void) => {
      if (!until) return () => {}
      const id = setInterval(onTick, 1_000)
      return () => clearInterval(id)
    },
    [until],
  )
  const second = useSyncExternalStore(subscribe, nowSecond, noClock)
  return until ? Math.max(0, Math.ceil(until / 1000 - second)) : 0
}
