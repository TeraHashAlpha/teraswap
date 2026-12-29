/** [goal 203 R1] What open CoW orders mean for a new swap of the same token, and the words for it (v1 and v2). */
import { fmtToken, fmtTokenDown } from '@/lib/format'
import type { SwapStatus } from '@/lib/swap-types'
import { CLOCK_DOUBT_MS, COW_GRACE_MS, type CowOrderEnd, type OpenCowOrder } from '@/lib/open-cow-orders'
import { deviceAheadMs } from '@/lib/server-clock'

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

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/**
 * `status` is the CoW swap's own, `split` says that the card is on a split, whose button knows nothing of it: only without a split is
 * the button already waiting for the order. Otherwise only the tokens the orders cover are
 * held back: a person who owns more can sell the rest, and reads that it comes on top of the order. `balance` null means not read
 * yet: then the whole token is held ([203b R5]).
 */
export function cowHold(i: { orders: readonly OpenCowOrder[]; sellToken: string | undefined; amount: bigint | null; balance: bigint | null; status: SwapStatus; split: boolean }): CowHold {
  if (i.split && i.status === 'cow_signing') return { blocked: true, text: COW_SIGNING_TEXT }
  const orders = i.orders.filter((o) => o.sellToken.toLowerCase() === i.sellToken?.toLowerCase())
  if (orders.length === 0) return NO_HOLD
  const { symbol, decimals } = orders[0]
  const covered = orders.reduce((sum, o) => sum + BigInt(o.sellAmount), 0n)
  const end = Math.max(...orders.map((o) => o.validTo)) * 1000
  const one = orders.length === 1
  // [203b R2] `validTo` is CoW's time, and the hold now follows our server's clock, not this device's. So the notice names the time on
  // this device's clock (one a minute or more off would otherwise name a time that has passed, or that is further off than it says).
  // And when that time has passed here and nothing could be asked, it says so, with the latest time the page lets go by itself.
  const ahead = deviceAheadMs()
  const unchecked = ahead === null && Date.now() > end + COW_GRACE_MS
  const yours = one ? 'Your CoW order' : `Your ${orders.length} CoW orders`
  const open = unchecked
    ? `${yours} may still be open: we could not check ${one ? 'it' : 'them'}. This page updates when we can, at ${clock(end + COW_GRACE_MS + CLOCK_DOUBT_MS)} at the latest.`
    : `${yours} ${one ? 'is' : 'are'} still open. ${one ? 'It' : 'They'} can fill until ${clock(end + (ahead !== null && Math.abs(ahead) >= 60_000 ? ahead : 0))}.`
  if (i.status === 'cow_pending' && !i.split) return { blocked: false, text: `${open}${unchecked ? '' : ' This page updates when it does.'} For another swap, change the amount or a token.` }
  const sells = `${one ? 'It sells' : 'They sell'} ${fmtToken(covered, decimals)} ${symbol}`
  // [203b R5, owner decision] No balance read yet: what the order leaves free is not known, so the token is held until it is. The
  // card reads the balance by itself and the hold lets go when it arrives. Reached only with an open order selling this token.
  if (i.balance === null) return { blocked: true, text: `${open} ${sells}. We are still reading your ${symbol} balance: a new swap of ${symbol} is held until we have it.` }
  const left = i.balance > covered ? i.balance - covered : 0n
  const blocked = i.amount !== null && i.amount > left
  if (blocked || left === 0n) {
    return { blocked, text: `${open} ${sells}, so until then you can ${left > 0n ? `swap up to ${fmtTokenDown(left, decimals)} ${symbol}` : 'only swap another token'}.` }
  }
  return { blocked: false, text: `${open} ${sells}. A new swap sells ${symbol} on top of that.` }
}

/**
 * The toast when an order ends that the card no longer shows. `others` are the orders of the same wallet, chain and token that are
 * still open (`otherOpenCowOrders`). [203b R6] "You can swap again." is said only when there is none: otherwise the token is still
 * held, and the toast says by how much.
 */
export function cowEndToast(order: OpenCowOrder, end: CowOrderEnd, others: readonly OpenCowOrder[]): { type: 'success' | 'warning'; title: string; description: string } {
  const what = `${fmtToken(BigInt(order.sellAmount), order.decimals)} ${order.symbol}`
  if (end.status === 'fulfilled') return { type: 'success', title: 'CoW order filled', description: `Your order sold ${what}.` }
  if (end.status === 'unknown') return { type: 'warning', title: 'CoW order ended', description: COW_END_UNKNOWN_TEXT }
  const held = `${fmtToken(others.reduce((sum, o) => sum + BigInt(o.sellAmount), 0n), order.decimals)} ${order.symbol}`
  const next =
    others.length === 0 ? 'You can swap again.'
    : others.length === 1 ? `Your other CoW order is still open and sells ${held}: that amount stays held until it ends.`
    : `Your ${others.length} other CoW orders are still open and sell ${held}: that amount stays held until they end.`
  if (end.status === 'not_found') return { type: 'warning', title: 'CoW order not received', description: `CoW did not receive your order to sell ${what}. ${next}` }
  return { type: 'warning', title: 'CoW order ended', description: `Your order to sell ${what} did not fill. ${next}` }
}
