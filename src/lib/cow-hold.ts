/** [goal 203 R1] What open CoW orders mean for a new swap of the same token, and the words for it (v1 and v2). */
import { fmtToken, fmtTokenDown } from '@/lib/format'
import type { CowOrderEnd, OpenCowOrder } from '@/lib/open-cow-orders'

export interface CowHold {
  /** The new swap needs tokens an open order may still take. */
  blocked: boolean
  /** The notice for the card, or null when no open order sells this token. */
  text: string | null
}
const NO_HOLD: CowHold = { blocked: false, text: null }

export const COW_HOLD_LABEL = 'CoW order still open'
export const COW_END_UNKNOWN_TEXT = 'We could not confirm how your CoW order ended. Check your balance before you swap again.'

const clock = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/**
 * `onScreen`: the card is showing this very order, so its button is already waiting. Otherwise only the tokens the orders cover are
 * held back: a person who owns more can sell the rest, and reads that it comes on top of the order.
 */
export function cowHold(i: { orders: readonly OpenCowOrder[]; sellToken: string | undefined; amount: bigint | null; balance: bigint | null; onScreen: boolean }): CowHold {
  const orders = i.orders.filter((o) => o.sellToken.toLowerCase() === i.sellToken?.toLowerCase())
  if (orders.length === 0) return NO_HOLD
  const { symbol, decimals } = orders[0]
  const covered = orders.reduce((sum, o) => sum + BigInt(o.sellAmount), 0n)
  const until = clock(Math.max(...orders.map((o) => o.validTo)))
  const one = orders.length === 1
  const open = one ? `Your CoW order is still open. It can fill until ${until}.` : `Your ${orders.length} CoW orders are still open. They can fill until ${until}.`
  if (i.onScreen) return { blocked: false, text: `${open} This page updates when it does. For another swap, change the amount or a token.` }
  const sells = `${one ? 'It sells' : 'They sell'} ${fmtToken(covered, decimals)} ${symbol}`
  const left = i.balance === null ? null : i.balance > covered ? i.balance - covered : 0n
  if (left !== null && i.amount !== null && i.amount > left) {
    return { blocked: true, text: `${open} ${sells}, so until then you can ${left > 0n ? `swap up to ${fmtTokenDown(left, decimals)} ${symbol}` : 'only swap another token'}.` }
  }
  return { blocked: false, text: `${open} ${sells}. A new swap sells ${symbol} on top of that.` }
}

/** The toast when an order ends that the card no longer shows. */
export function cowEndToast(order: OpenCowOrder, end: CowOrderEnd): { type: 'success' | 'warning'; title: string; description: string } {
  const what = `${fmtToken(BigInt(order.sellAmount), order.decimals)} ${order.symbol}`
  if (end.status === 'fulfilled') return { type: 'success', title: 'CoW order filled', description: `Your order sold ${what}.` }
  if (end.status === 'unknown') return { type: 'warning', title: 'CoW order ended', description: COW_END_UNKNOWN_TEXT }
  return { type: 'warning', title: 'CoW order ended', description: `Your order to sell ${what} did not fill. You can swap again.` }
}
