import { useEffect, useMemo, useRef, useState } from 'react'
import { openCowOrders, otherOpenCowOrders, subscribeOpenCowOrders, watchCowOrder, type CowOrderEnd, type OpenCowOrder } from '@/lib/open-cow-orders'
import { subscribeServerClock } from '@/lib/server-clock'
import { stopWaitingSound } from '@/lib/sounds'
import type { SwapStatus } from './useSwap'

const NONE: readonly OpenCowOrder[] = []
/** The waiting sound was made for a wait of up to two minutes, not thirty. */
const SOUND_MS = 120_000

/**
 * [goal 203 R1] The wallet's CoW orders on this chain that may still fill. Orders left by a reload are followed again. `onEnded` is
 * called for an order the card is not showing (`shownUid`): the one it shows ends on the card itself. [203b R6] It is told which
 * other orders of that chain and token are still open at that moment, for the order's wallet and for the wallet now on the card (the
 * ended one has left the record by then).
 */
export function useOpenCowOrders(i: {
  account: string | undefined
  chainId: number
  status: SwapStatus
  shownUid: string | null
  onEnded: (order: OpenCowOrder, end: CowOrderEnd, others: readonly OpenCowOrder[]) => void
}): readonly OpenCowOrder[] {
  // Not useSyncExternalStore: React 18 forgets the value it rendered when the same render also sets state (v2's lifecycle does), and
  // then misses the change back to it, so the notice outlived its order.
  const [all, setAll] = useState(NONE)
  useEffect(() => {
    const read = () => setAll(openCowOrders())
    read()
    return subscribeOpenCowOrders(read)
  }, [])
  // [203b R2] The notice names the order's time on this device's clock, which needs our server's: drawn again when that is first read.
  const [, redraw] = useState(0)
  useEffect(() => subscribeServerClock(() => redraw((n) => n + 1)), [])
  const mine = useMemo(() => all.filter((o) => o.account.toLowerCase() === i.account?.toLowerCase()), [all, i.account])
  const latest = useRef(i)
  useEffect(() => { latest.current = i })
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const followed = useRef(new Set<string>())
  useEffect(() => {
    // An order whose submit has no answer yet belongs to the press that sent it (useSwap), unless a reload lost that press.
    for (const order of mine.filter((o) => o.known || latest.current.status !== 'cow_pending')) {
      if (followed.current.has(order.uid)) continue
      followed.current.add(order.uid)
      void watchCowOrder(order).then((end) => {
        if (mounted.current && latest.current.shownUid !== order.uid) latest.current.onEnded(order, end, otherOpenCowOrders(order, latest.current.account))
      })
    }
  }, [mine])
  const pending = i.status === 'cow_pending'
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(stopWaitingSound, SOUND_MS)
    return () => clearTimeout(timer)
  }, [pending])
  return useMemo(() => mine.filter((o) => o.chainId === i.chainId), [mine, i.chainId])
}
