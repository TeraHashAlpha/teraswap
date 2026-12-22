/**
 * [goal 200] What POST /api/orders accepts: the orders the site can submit, and nothing else (owner's rule, 2026-12-22,
 * after four hand-built v2 orders on Base were stored that no page of the site offers).
 *
 * THE ACCEPT TABLE is not written here: it is read from the functions the panels are mounted on, so the two cannot
 * disagree and a launch flag opens both at once.
 *   DCA                  isDcaLive(chain)     (src/app/page.tsx, src/app/swap/page.tsx, src/ui/v2/shell/AppShell.tsx)
 *   Limit, Take-Profit   isLimitLive(chain)   (src/app/page.tsx, src/app/swap/page.tsx)
 *   Stop-Loss            never                (ConditionalOrderPanel.tsx refuses it; so do the checks before this one)
 *   executor version     v3 where getOrderExecutorV3(chain) resolves: the panels' own `v3Enabled`. Both gates need it, so
 *                        a v2 order is never accepted.
 *
 * It reads only the VERIFIED order (order-create-checks.ts: `signedData` is the message the signer was recovered from,
 * `isV3Order` the schema and executor it was recovered under), never the request. POST /api/baskets does not use it: a
 * basket's legs have their own table (src/lib/basket/create.ts).
 */
import { isDcaLive } from '@/lib/dca-launch'
import { getOrderExecutorV3 } from './config'
import { isLimitLive } from './limit-launch'
import type { CheckedOrder } from './order-create-checks'
import { OrderType, PriceCondition } from './types'

export interface SiteOrderRefusal {
  status: 400
  body: { error: string; code: string }
}
const refuse = (code: string, error: string): SiteOrderRefusal => ({ status: 400, body: { error, code } })

export type VerifiedOrder = Pick<CheckedOrder, 'chainId' | 'isV3Order' | 'signedData'>

/** Can a panel of the site, as this build is configured, submit an order of this kind on this chain? */
export function siteOffersOrderKind({ chainId, isV3Order, signedData }: VerifiedOrder): boolean {
  if (isV3Order !== (getOrderExecutorV3(chainId) !== null)) return false
  switch (signedData.orderType) {
    case OrderType.DCA:
      return isDcaLive(chainId)
    case OrderType.LIMIT:
      return isLimitLive(chainId)
    case OrderType.STOP_LOSS: // the contract's one value for both: above the target is a Take-Profit, below a Stop-Loss
      return signedData.condition === PriceCondition.ABOVE && isLimitLive(chainId)
    default:
      return false
  }
}

/** Why POST /api/orders refuses this verified order, or null when the site could have submitted it. */
export function siteOrderRefusal(order: VerifiedOrder): SiteOrderRefusal | null {
  if (!siteOffersOrderKind(order)) {
    return refuse('order_kind_not_available', 'This kind of order is not available on this network.')
  }
  return null
}
