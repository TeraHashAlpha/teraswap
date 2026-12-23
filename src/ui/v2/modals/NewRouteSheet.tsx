'use client'

import { useRef } from 'react'
import { fmtTokenDown } from '@/lib/format'
import { AGGREGATOR_META } from '@/lib/constants'
import { cowRouteBody, USE_COW_LABEL, type CowRoute } from '@/lib/cow-route'
import { NEW_ROUTE_TITLE, newRouteBody, NO_OTHER_ROUTE_MESSAGE } from '@/lib/swap-fallback'
import { safeBigInt } from '@/lib/utils'
import type { Token } from '@/lib/tokens'
import type { RouteSwitch } from '@/hooks/useSwap'
import { Button } from '../primitives'
import { Sheet } from './Sheet'

/**
 * [goal 199 R4] The screens of a route that failed, in the ordinary v2 sheet. The question: another route is ready and pays less.
 * Cancel holds the first focus, and a click on the dimmed page is neither answer (as in ConsentSheet).
 */
export function NewRouteSheet({ route, tokenOut, onContinue, onCancel }: { route: RouteSwitch & { lessPercent: string }; tokenOut: Token; onContinue: () => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const amount = safeBigInt(route.toAmount)
  return (
    <Sheet name="new-route" size="md" title={NEW_ROUTE_TITLE} onClose={onCancel} initialFocusRef={cancelRef} dismissOnBackdrop={false}>
      <p data-testid="new-route-body" className="mt-3 text-[15px] leading-relaxed text-v2-text">
        {newRouteBody({ source: AGGREGATOR_META[route.to]?.label ?? route.to, amount: amount === null ? 'n/a' : fmtTokenDown(amount, tokenOut.decimals), symbol: tokenOut.symbol, lessPercent: route.lessPercent })}
      </p>
      <div className="mt-6 flex flex-col gap-1">
        <Button variant="primary" className="w-full" onClick={onContinue} data-testid="new-route-continue">
          Continue
        </Button>
        <Button ref={cancelRef} variant="text" className="w-full" onClick={onCancel} data-testid="new-route-cancel">
          Cancel
        </Button>
      </div>
    </Sheet>
  )
}

/** [R2-5] The walk is over and CoW still has a quote. The press only selects CoW and opens its ordinary review. */
export function CowRouteSheet({ route, tokenOut, onUse, onCancel }: { route: CowRoute; tokenOut: Token; onUse: () => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  return (
    <Sheet name="cow-route" size="md" title={NEW_ROUTE_TITLE} onClose={onCancel} initialFocusRef={cancelRef} dismissOnBackdrop={false}>
      <p data-testid="new-route-body" className="mt-3 text-[15px] leading-relaxed text-v2-text">
        {cowRouteBody({ amount: fmtTokenDown(BigInt(route.toAmount), tokenOut.decimals), symbol: tokenOut.symbol, lessPercent: route.lessPercent })}
      </p>
      <div className="mt-6 flex flex-col gap-1">
        <Button variant="primary" className="w-full" onClick={onUse} data-testid="cow-route-use">
          {USE_COW_LABEL}
        </Button>
        <Button ref={cancelRef} variant="text" className="w-full" onClick={onCancel} data-testid="cow-route-cancel">
          Cancel
        </Button>
      </div>
    </Sheet>
  )
}

const [NO_ROUTE_TITLE, NO_ROUTE_NEXT_STEP] = NO_OTHER_ROUTE_MESSAGE.split(/(?<=\.) /)

/** No route is left: the owner's two sentences, the first as the heading and the next step under it. One button. */
export function NoRouteSheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet name="no-route" size="md" title={NO_ROUTE_TITLE} onClose={onClose}>
      <p data-testid="no-route-body" className="mt-3 text-[15px] leading-relaxed text-v2-text">
        {NO_ROUTE_NEXT_STEP}
      </p>
      <Button variant="primary" className="mt-6 w-full" onClick={onClose} data-testid="no-route-ok">
        OK
      </Button>
    </Sheet>
  )
}
