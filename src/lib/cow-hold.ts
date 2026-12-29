/** [goal 203 R1] What open CoW orders mean for a new swap of the same token, and the words for it (v1 and v2). */
import { fmtToken, fmtTokenDown } from '@/lib/format'
import type { SwapStatus } from '@/lib/swap-types'
import type { CowOrderEnd, OpenCowOrder } from '@/lib/open-cow-orders'

export interface CowHold {
  /** The new swap needs tokens an open order may still take. */
  blocked: boolean
  /** The notice for the card, or null when no open order sells this token. */
  text: string | null
}
const NO_HOLD: CowHold = { blocked: false, text: null }

export const COW_HOLD_LABEL = 'CoW order still open'
export const COW_SIGNING_TEXT = 'Your wallet is asking you to sign a CoW order. Sign it or decline it before you start another swap.'
export const COW_END_UNKNOWN_TEXT = 'We could not confirm how your CoW order ended. Check your balance before you swap again.'

const clock = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/**
 * `status` is the CoW swap's own, `split` says that the card is on a split, whose button knows nothing of it: only without a split is
 * the button already waiting for the order. Otherwise only the tokens the orders cover are
 * held back: a person who owns more can sell the rest, and reads that it comes on top of the order.
 */
export function cowHold(i: { orders: readonly OpenCowOrder[]; sellToken: string | undefined; amount: bigint | null; balance: bigint | null; status: SwapStatus; split: boolean }): CowHold {
  if (i.split && i.status === 'cow_signing') return { blocked: true, text: COW_SIGNING_TEXT }
  const orders = i.orders.filter((o) => o.sellToken.toLowerCase() === i.sellToken?.toLowerCase())
  if (orders.length === 0) return NO_HOLD
  const { symbol, decimals } = orders[0]
  const covered = orders.reduce((sum, o) => sum + BigInt(o.sellAmount), 0n)
  const until = clock(Math.max(...orders.map((o) => o.validTo)))
  const one = orders.length === 1
  const open = one ? `Your CoW order is still open. It can fill until ${until}.` : `Your ${orders.length} CoW orders are still open. They can fill until ${until}.`
  if (i.status === 'cow_pending' && !i.split) return { blocked: false, text: `${open} This page updates when it does. For another swap, change the amount or a token.` }
  const sells = `${one ? 'It sells' : 'They sell'} ${fmtToken(covered, decimals)} ${symbol}`
  const left = i.balance === null ? null : i.balance > covered ? i.balance - covered : 0n
  const blocked = left !== null && i.amount !== null && i.amount > left
  if (blocked || left === 0n) {
    return { blocked, text: `${open} ${sells}, so until then you can ${left > 0n ? `swap up to ${fmtTokenDown(left, decimals)} ${symbol}` : 'only swap another token'}.` }
  }
  return { blocked: false, text: `${open} ${sells}. A new swap sells ${symbol} on top of that.` }
}

/** The toast when an order ends that the card no longer shows. */
export function cowEndToast(order: OpenCowOrder, end: CowOrderEnd): { type: 'success' | 'warning'; title: string; description: string } {
  const what = `${fmtToken(BigInt(order.sellAmount), order.decimals)} ${order.symbol}`
  if (end.status === 'fulfilled') return { type: 'success', title: 'CoW order filled', description: `Your order sold ${what}.` }
  if (end.status === 'unknown') return { type: 'warning', title: 'CoW order ended', description: COW_END_UNKNOWN_TEXT }
  if (end.status === 'not_found') return { type: 'warning', title: 'CoW order not received', description: `CoW did not receive your order to sell ${what}. You can swap again.` }
  return { type: 'warning', title: 'CoW order ended', description: `Your order to sell ${what} did not fill. You can swap again.` }
}
