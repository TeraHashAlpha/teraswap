/**
 * [goal 200] What POST /api/orders accepts: the orders the site can submit, and nothing else (owner's rule, 2026-12-22,
 * after four hand-built v2 orders on Base were stored that no page of the site offers).
 *
 * THE ACCEPT TABLE is not written here: it is read from the functions the panels are mounted on, so the two cannot
 * disagree and a launch flag opens both at once.
 *   DCA                  isDcaLive(chain)     (src/app/page.tsx, src/app/swap/page.tsx, the new interface's AppShell.tsx)
 *   Limit, Take-Profit   isLimitLive(chain)   (src/app/page.tsx, src/app/swap/page.tsx)
 *   Stop-Loss            never                (ConditionalOrderPanel.tsx refuses it; so do the checks before this one)
 *   executor version     v3 where getOrderExecutorV3(chain) resolves: the panels' own `v3Enabled`. Both gates need it, so
 *                        a v2 order is never accepted.
 *
 * It reads the VERIFIED order (order-create-checks.ts: `signedData` is the message the signer was recovered from,
 * `isV3Order` the schema and executor it was recovered under), and from the request only the text of a DCA's targetPrice,
 * which the row stores. POST /api/baskets does not use it: a basket's legs have their own table (src/lib/basket/create.ts).
 */
import { zeroAddress, zeroHash } from 'viem'
import { isDcaLive } from '@/lib/dca-launch'
import { DCA_INTERVAL_PRESETS, getDefaultRouter, getOrderExecutorV3 } from './config'
import { DCA_CUSTOM_INTERVAL_NUMBER_MAX, customIntervalSeconds } from './dca-custom'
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

/** The longest interval between buys the DCA panels offer: a preset, or the custom field at its maximum in days. */
const LONGEST_DCA_INTERVAL_S = Math.max(...DCA_INTERVAL_PRESETS.map((p) => p.seconds), customIntervalSeconds(DCA_CUSTOM_INTERVAL_NUMBER_MAX, 'days'))
/** orders.nonce is a PostgreSQL INTEGER (contracts/order-engine/schema.sql); a larger one failed the insert, a 500. */
const NONCE_MAX = 2n ** 31n - 1n

/**
 * [goal 200 R3] The signed fields of a DCA order are what the two DCA panels sign (DCAPanel.tsx handleCreate; the new
 * interface's buildDcaDraft, equal to it field for field by dca-card.test.tsx):
 *   router          getDefaultRouter(chain), the one router both panels commit to, for every pair
 *   routerDataHash  zero: neither panel sets it (useOrderEngine.ts createOrder); the keeper builds each buy's route
 *   priceFeed       the zero address, for every pair; condition ABOVE and targetPrice '0' go with it
 *   dcaInterval     at most the longest the panels offer (the checks before this one hold it to at least 60 s)
 *   nonce           what the column can hold, as the Split DCA create path bounds it
 * amountIn, dcaTotal, maxSlippageBps, expiry, the tokens and the floor's minimum are bounded by checkNewOrder.
 * `targetPriceText` is the request's own text: the row stores it, and other texts also sign as zero ('', '0x0', []).
 */
function dcaFieldRefusal({ chainId, signedData: d }: VerifiedOrder, targetPriceText: unknown): SiteOrderRefusal | null {
  const router = getDefaultRouter(chainId)?.address.toLowerCase()
  if (String(d.router).toLowerCase() !== router) return refuse('dca_router', 'This router is not available for DCA orders on this network.')
  if (d.routerDataHash !== zeroHash) return refuse('dca_router_data_hash', 'A DCA order cannot fix its swap route in advance.')
  if (String(d.priceFeed).toLowerCase() !== zeroAddress) return refuse('dca_price_feed', 'A DCA order cannot have a price feed.')
  if (d.condition !== PriceCondition.ABOVE) return refuse('dca_price_condition', 'A DCA order cannot have a price condition.')
  if (targetPriceText !== '0' && targetPriceText !== 0) return refuse('dca_target_price', 'A DCA order cannot have a target price.')
  if (Number(d.dcaInterval) > LONGEST_DCA_INTERVAL_S) return refuse('dca_interval_too_long', 'The time between DCA buys is too long.')
  if (BigInt(d.nonce) > NONCE_MAX) return refuse('dca_nonce', 'The order nonce is out of range.')
  return null
}

/** Why POST /api/orders refuses this verified order, or null when the site could have submitted it. */
export function siteOrderRefusal(order: VerifiedOrder, targetPriceText: unknown): SiteOrderRefusal | null {
  if (!siteOffersOrderKind(order)) {
    return refuse('order_kind_not_available', 'This kind of order is not available on this network.')
  }
  return order.signedData.orderType === OrderType.DCA ? dcaFieldRefusal(order, targetPriceText) : null
}
