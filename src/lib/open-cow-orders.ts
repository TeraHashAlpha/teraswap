/**
 * [goal 203 R1] The CoW orders this browser signed that may still fill. A signed order sells its amount until its own `validTo` (up to
 * 30 minutes) whatever the screen shows, so the swap card says so, and does not sell the amount it covers a second time.
 *
 * Kept in localStorage because the order outlives a reload; without storage it lives in memory. A record goes when CoW says how the
 * order ended, or when its time has passed. Nothing here signs, cancels or changes an order: the site has no cancel signature today.
 */
import { hashTypedData } from 'viem'
import { pollCowOrderStatus } from '@/lib/api'
import { forgetServerClock, serverNow } from '@/lib/server-clock'
import type { PendingCowOrder } from '@/lib/swap-types'

const STORAGE_KEY = 'teraswap:open-cow-orders'
/** After `validTo`: the last block that can hold the order, and the time CoW takes to list it. */
export const COW_GRACE_MS = 60_000
const GRACE_MS = COW_GRACE_MS
/**
 * [203b R2] The bound. With no reading of our server's clock, a record is kept this long past the deadline on this device's clock
 * (`validTo` + the grace): a device up to 30 minutes fast then never lets go of an order CoW can still fill, and a record never stays
 * for ever. On a correct clock that is 31 minutes after `validTo`, on one 30 minutes slow 61 minutes.
 */
export const CLOCK_DOUBT_MS = 30 * 60_000

export interface OpenCowOrder {
  uid: string
  chainId: number
  account: string
  sellToken: string
  symbol: string
  decimals: number
  /** What the order takes from the wallet, in base units. */
  sellAmount: string
  /** Unix seconds, as signed. */
  validTo: number
  /** CoW has answered for this uid. False while the submit has no answer: the order may or may not have arrived. */
  known: boolean
}

export type CowOrderEnd = Awaited<ReturnType<typeof pollCowOrderStatus>>

const NONE: readonly OpenCowOrder[] = []
let cache: readonly OpenCowOrder[] | null = null
/** The browser refused a write: from then on the memory is the record. */
let memoryOnly = false
const listeners = new Set<() => void>()

/** No token has more decimals than this (the formatter throws far above it), and no CoW order of ours lives longer than 30 minutes. */
const MAX_DECIMALS = 36
const MAX_AHEAD_MS = 24 * 3600_000
/**
 * Is this stored entry an order of ours? [203b R6] With bounds: the storage can be written by anything that runs on this origin, and
 * an entry with a billion decimals made the card throw, and one with a `validTo` years ahead held the token for years. The amount is
 * a positive integer no longer than a uint256, and `validTo` lies no further than a day ahead (by our server's clock when it is known).
 */
const valid = (o: OpenCowOrder | null): o is OpenCowOrder =>
  !!o && [o.uid, o.account, o.sellToken, o.symbol].every((s) => typeof s === 'string') && Number.isInteger(o.chainId) &&
  Number.isInteger(o.decimals) && o.decimals >= 0 && o.decimals <= MAX_DECIMALS &&
  typeof o.sellAmount === 'string' && /^\d{1,78}$/.test(o.sellAmount) && BigInt(o.sellAmount) > 0n &&
  Number.isInteger(o.validTo) && o.validTo * 1000 <= (serverNow() ?? Date.now()) + MAX_AHEAD_MS

/**
 * [203b R2] Has the order's time passed, so that CoW can no longer fill it? `validTo` is judged by CoW's clock, so this asks our
 * server's (read off its own answers, server-clock.ts) and not this device's. Without such a reading the device's clock is all there
 * is, and it is believed only `CLOCK_DOUBT_MS` late. A record also goes, earlier, when CoW itself says how the order ended.
 */
function over(o: Pick<OpenCowOrder, 'validTo'>): boolean {
  const end = o.validTo * 1000 + GRACE_MS
  const server = serverNow()
  return server !== null ? server > end : Date.now() > end + CLOCK_DOUBT_MS
}

/**
 * [203b R1] Reading is also where a record leaves the storage: what has ended, and what is no order at all, is written out of it at
 * once, and the last one takes the key with it. Before, such a record was only left out of this tab's memory and stayed in the
 * browser (wallet address, uid, token, amount) until the next order was signed.
 */
function load(): readonly OpenCowOrder[] {
  if (memoryOnly) return cache ?? NONE
  let raw: string | null
  try {
    raw = window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return cache ?? NONE
  }
  if (raw === null) return NONE
  let stored: unknown[] = []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) stored = parsed
  } catch {
    // not ours or broken: no order, and nothing to keep
  }
  const live = (stored as OpenCowOrder[]).filter((o) => valid(o) && !over(o))
  if (live.length !== stored.length || stored.length === 0) {
    try {
      if (live.length > 0) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(live))
      else window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // the browser refused: the list in memory is right all the same
    }
  }
  return live.length > 0 ? live : NONE
}

/** [203b R1] For a page that shows no swap card (app/providers.tsx calls it on every page): ended records leave the storage there too. */
export function forgetEndedCowOrders(): void {
  load()
}

function save(next: readonly OpenCowOrder[]): void {
  cache = next.length > 0 ? next : NONE
  try {
    if (next.length > 0) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    memoryOnly = true
  }
  listeners.forEach((notify) => notify())
}

/** The same array until its content changes. */
export function openCowOrders(): readonly OpenCowOrder[] {
  cache ??= load()
  return cache
}

/**
 * [203b R6] The other orders on the same chain, selling the same token, that may still fill: what is still held when `order` has
 * ended. Of the order's own wallet, and of the wallet now on the card (`onCard`) when the person has gone over to another one: an
 * order followed for the first wallet ends on a card that shows the second, and the card's hold is the second wallet's.
 */
export function otherOpenCowOrders(order: OpenCowOrder, onCard?: string): readonly OpenCowOrder[] {
  const same = (a: string, b: string | undefined) => a.toLowerCase() === b?.toLowerCase()
  return openCowOrders().filter((o) => o.uid !== order.uid && o.chainId === order.chainId && same(o.sellToken, order.sellToken) && (same(o.account, order.account) || same(o.account, onCard)) && !over(o))
}

export function subscribeOpenCowOrders(listener: () => void): () => void {
  const otherTab = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return
    cache = null
    listener()
  }
  listeners.add(listener)
  window.addEventListener('storage', otherTab)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', otherTab)
  }
}

/** Adds `order`, or replaces the record `instead` with it. Reads the storage again first: another tab may have written. */
export function keepOpenCowOrder(order: OpenCowOrder, instead: string = order.uid): void {
  save([...load().filter((o) => o.uid !== instead && o.uid !== order.uid), order])
}

export function dropOpenCowOrder(uid: string): void {
  save(load().filter((o) => o.uid !== uid))
}

/** The record of an order that has just been signed. Its uid is CoW's own: order digest, owner, validTo. */
export function signedCowOrder(p: PendingCowOrder): OpenCowOrder {
  const digest = hashTypedData({ domain: p.domain, types: p.types, primaryType: 'Order', message: p.message })
  return {
    uid: `${digest}${p.account.slice(2).toLowerCase()}${p.message.validTo.toString(16).padStart(8, '0')}`,
    chainId: p.chainId, account: p.account, sellToken: p.message.sellToken, symbol: p.tokenIn.symbol, decimals: p.tokenIn.decimals,
    sellAmount: (p.message.sellAmount + p.message.feeAmount).toString(), validTo: p.message.validTo, known: false,
  }
}

const watches = new Map<string, Promise<CowOrderEnd>>()

/**
 * Follows the order until it has ended, then drops its record. One poll per order in this tab, however many ask.
 * [203b R2] It ends on CoW's word, or when the order's time has passed by `over` above: never by this device's clock alone.
 */
export function watchCowOrder(order: OpenCowOrder): Promise<CowOrderEnd> {
  const running = watches.get(order.uid)
  if (running) return running
  const watch = pollCowOrderStatus(order.uid, 0, order.chainId, { known: order.known, over: () => over(order) }).finally(() => {
    watches.delete(order.uid)
    dropOpenCowOrder(order.uid)
  })
  watches.set(order.uid, watch)
  return watch
}

/** Did CoW refuse the order it was sent? Any other failure of the submit leaves open that the order arrived. */
export const refusedByCow = (err: unknown): boolean =>
  err instanceof Error && /^CoW order submit 4\d\d/.test(err.message) && !/duplicat|already exist/i.test(err.message)

/** Tests only: forget everything, as a new tab with empty storage. */
export function resetOpenCowOrders(): void {
  watches.clear()
  memoryOnly = false
  forgetServerClock()
  save(NONE)
  cache = null
}
/** Tests only: a reload. What was in memory is gone (our server's time too), what is in the storage stays. */
export function reloadOpenCowOrders(): void {
  watches.clear()
  forgetServerClock()
  cache = null
}
