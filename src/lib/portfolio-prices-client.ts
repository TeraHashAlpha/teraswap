'use client'

/**
 * [fix/dca-position-prices-one-read] The browser's shared read of /api/portfolio/prices for the DCA position cards (v1 DCAPositionStats,
 * v2 PositionSummary). DISPLAY ONLY: the prices feed the cards' "P&L vs spot" line and nothing else (position-prices.scope-guard.test.ts).
 *
 * The route allows 10 requests a minute per client and takes 100 addresses in each. A card per request ran out at the eleventh position.
 * Here, per chain:
 *  - the addresses asked for in one tick go out together, in batches of at most 100, and a caller that asks for one already on its way
 *    waits for that answer;
 *  - each card says which tokens it holds when it mounts (`watchPrices`). That sends nothing, but the first card whose fills land takes the
 *    others' tokens along, in the room its batch has left. Every card loads its fills on its own, so the asks of one page land in many
 *    ticks: without this, fifty positions in fifty tokens would still be up to fifty requests;
 *  - an answer (a price, "no price", or a failed read) is kept for 60 s. Nothing is polled and nothing is retried by itself: the module asks
 *    when a card asks, and a card asks when it mounts with fills and when its number of fills changes.
 */
import { useEffect, useState } from 'react'
import { isAddress } from 'viem'
import { isPortfolioSupportedChain } from '@/lib/portfolio-chains'
import { PORTFOLIO_KEEP_MS, waitSecondsOf } from '@/lib/portfolio-reads'

/** The route's cap per request (MAX_TOKENS_PER_REQUEST in app/api/portfolio/prices/route.ts; pinned equal by the test). */
export const PORTFOLIO_PRICES_MAX_TOKENS = 100
const KEEP_MS = PORTFOLIO_KEEP_MS

/** USD prices of a position's two tokens; null = the route has no price for it. */
export interface PairPrices {
  in: number | null
  out: number | null
}

interface Book {
  /** address → the route's last word and when it came. `undefined` = the read failed. */
  answers: Map<string, { at: number; price: number | null | undefined }>
  inFlight: Map<string, { at: number; done: Promise<void> }>
  /** address → how many mounted cards hold it. */
  watched: Map<string, number>
  /** Asked for in this tick, not sent yet. */
  wanted: Set<string>
  /** Resolves once this tick's requests are on their way. */
  tick: Promise<void> | null
}
const books = new Map<number, Book>()
/** [goal 171] The route answered 429 and said to wait until this time (the client's clock). Read by the Portfolio page's read only. */
let refusedUntil = 0
/** Bumped by the test reset: a request that was on its way then must not set the wait of the new state. */
let generation = 0

function bookOf(chainId: number): Book {
  let book = books.get(chainId)
  if (!book) books.set(chainId, (book = { answers: new Map(), inFlight: new Map(), watched: new Map(), wanted: new Set(), tick: null }))
  return book
}

/** Test-only. */
export function _resetPortfolioPricesClient(): void {
  books.clear()
  refusedUntil = 0
  generation++
}

/** Younger than 60 s. A clock that was set back counts as expired, or the entry would be kept for as long as the jump. */
const isRecent = (entry: { at: number } | undefined) => {
  const age = entry ? Date.now() - entry.at : -1
  return age >= 0 && age < KEEP_MS
}
/** Answered or on its way: no need to send it. A request that never comes back stops counting after 60 s. */
const isCovered = (book: Book, address: string) => isRecent(book.answers.get(address)) || isRecent(book.inFlight.get(address))

/** The route refuses a whole request for one malformed address (400), so such a token is never put in a shared one. Same test as the route's. */
const isSendable = (address: string) => isAddress(address, { strict: false })

async function fetchPrices(chainId: number, batch: string[]): Promise<Record<string, number> | null> {
  const mine = generation
  try {
    const res = await fetch(`/api/portfolio/prices?tokens=${encodeURIComponent(batch.join(','))}&chainId=${chainId}`)
    if (res.status === 429 && mine === generation) refusedUntil = Date.now() + waitSecondsOf(res) * 1000
    const body = res.ok ? ((await res.json()) as { prices?: Record<string, number> } | null) : null
    return body?.prices ?? null
  } catch {
    return null
  }
}

function send(chainId: number, book: Book): void {
  const tokens = [...book.wanted]
  book.wanted.clear()
  book.tick = null
  const room = (PORTFOLIO_PRICES_MAX_TOKENS - (tokens.length % PORTFOLIO_PRICES_MAX_TOKENS)) % PORTFOLIO_PRICES_MAX_TOKENS
  const asked = new Set(tokens)
  tokens.push(...[...book.watched.keys()].filter((a) => !asked.has(a) && !isCovered(book, a)).slice(0, room))
  for (let i = 0; i < tokens.length; i += PORTFOLIO_PRICES_MAX_TOKENS) {
    // Sorted: two tabs on the same list ask for the same URL, which the route's shared cache can answer.
    const batch = tokens.slice(i, i + PORTFOLIO_PRICES_MAX_TOKENS).sort()
    const entry = {
      at: Date.now(),
      done: fetchPrices(chainId, batch).then((prices) => {
        for (const a of batch) {
          book.answers.set(a, { at: Date.now(), price: prices ? (prices[a] ?? null) : undefined })
          if (book.inFlight.get(a) === entry) book.inFlight.delete(a)
        }
      }),
    }
    for (const a of batch) book.inFlight.set(a, entry)
  }
}

/** Say that a card on this page holds these tokens, so they travel with the next request of their chain. Returns the undo. */
export function watchPrices(chainId: number, tokens: string[]): () => void {
  const { watched } = bookOf(chainId)
  const held = tokens.filter(isSendable).map((t) => t.toLowerCase())
  for (const a of held) watched.set(a, (watched.get(a) ?? 0) + 1)
  return () => {
    for (const a of held.splice(0)) {
      const left = (watched.get(a) ?? 1) - 1
      if (left > 0) watched.set(a, left)
      else watched.delete(a)
    }
  }
}

/** The two prices of a pair, or null when either read failed (the caller keeps what it shows). Never rejects. */
export async function readPairPrices(chainId: number, tokenIn: string, tokenOut: string): Promise<PairPrices | null> {
  if (!isSendable(tokenIn) || !isSendable(tokenOut)) return null
  const book = bookOf(chainId)
  const pair = [tokenIn.toLowerCase(), tokenOut.toLowerCase()]
  const missing = pair.filter((a) => !isCovered(book, a))
  if (missing.length > 0) {
    for (const a of missing) book.wanted.add(a)
    await (book.tick ??= Promise.resolve().then(() => send(chainId, book)))
  }
  await Promise.all(pair.map((a) => (isRecent(book.answers.get(a)) ? undefined : book.inFlight.get(a)?.done)))
  const [priceIn, priceOut] = pair.map((a) => book.answers.get(a)?.price)
  return priceIn === undefined || priceOut === undefined ? null : { in: priceIn, out: priceOut }
}

/**
 * [goal 171] What the Portfolio page's read came to: every price it asked for (an address the route has no price for is absent), the time of
 * the oldest answer, or a failure. `waitSeconds` is set when the route refused (429) and said how long to wait.
 */
export type PricesRead =
  | { ok: true; prices: Record<string, number>; at: number }
  | { ok: false; waitSeconds: number | null }

const waitLeft = () => (Date.now() < refusedUntil ? Math.max(1, Math.ceil((refusedUntil - Date.now()) / 1000)) : null)

/** A kept answer that is a price or "no price"; a failed read (kept for the cards) is not one. */
const isGood = (book: Book, address: string) => {
  const answer = book.answers.get(address)
  return isRecent(answer) && answer!.price !== undefined
}

/** The prices for these tokens when every one has a good answer under 60 s old, else null. Sends nothing. */
export function peekPrices(chainId: number, tokens: string[]): PricesRead | null {
  const book = bookOf(chainId)
  const list = [...new Set(tokens.filter(isSendable).map((t) => t.toLowerCase()))]
  if (list.length !== tokens.length || !list.every((a) => isGood(book, a))) return null
  return collect(book, list)
}

function collect(book: Book, list: string[]): PricesRead | null {
  const prices: Record<string, number> = {}
  let at = Infinity
  for (const a of list) {
    const answer = book.answers.get(a)
    if (!answer || !isRecent(answer) || answer.price === undefined) return null
    if (answer.price !== null) prices[a] = answer.price
    at = Math.min(at, answer.at)
  }
  return { ok: true, prices, at: list.length > 0 ? at : Date.now() }
}

/**
 * [goal 171] The Portfolio page's prices for its held tokens on a chain, through the same book the DCA cards use: batches of at most 100,
 * one request for what the cards and the page both want, a good answer kept for 60 s. Unlike a card, the page asks AGAIN for a token whose
 * last read failed (the visitor pressed "Try again"), and `fresh` (the page's own 60 s timer) asks for every token, so the timer never skips
 * a tick on a kept answer. While the route's 429 says to wait, nothing is sent. Never rejects. All-or-nothing: one failed batch is a failed
 * read, as before ("we'd rather render nothing than half-priced data"); the caller keeps what it shows.
 */
export async function readPrices(chainId: number, tokens: string[], { fresh = false }: { fresh?: boolean } = {}): Promise<PricesRead> {
  const book = bookOf(chainId)
  const list = [...new Set(tokens.filter(isSendable).map((t) => t.toLowerCase()))]
  const missing = list.filter((a) => (fresh ? !isRecent(book.inFlight.get(a)) : !isGood(book, a) && !isRecent(book.inFlight.get(a))))
  if (missing.length > 0) {
    const wait = waitLeft()
    if (wait !== null) return { ok: false, waitSeconds: wait }
    for (const a of missing) {
      book.answers.delete(a)
      book.wanted.add(a)
    }
    await (book.tick ??= Promise.resolve().then(() => send(chainId, book)))
  }
  await Promise.all(list.map((a) => book.inFlight.get(a)?.done))
  return collect(book, list) ?? { ok: false, waitSeconds: waitLeft() }
}

const NO_PRICES: PairPrices = { in: null, out: null }

/**
 * A position card's two prices. Asks when the card has fills and again when their number changes; until an answer comes, and when the read
 * fails, the card keeps the prices it had. Prices of another chain or another pair are never returned.
 */
export function usePairPrices(chainId: number, tokenIn: string, tokenOut: string, fillsExecuted: number): PairPrices {
  const pair = `${chainId}:${tokenIn}:${tokenOut}`
  const [shown, setShown] = useState<{ pair: string; prices: PairPrices } | null>(null)
  const priceable = !!tokenIn && !!tokenOut && isPortfolioSupportedChain(chainId)

  useEffect(() => (priceable ? watchPrices(chainId, [tokenIn, tokenOut]) : undefined), [priceable, chainId, tokenIn, tokenOut])

  useEffect(() => {
    if (fillsExecuted === 0 || !priceable) return
    let cancelled = false
    void readPairPrices(chainId, tokenIn, tokenOut).then((prices) => {
      if (!cancelled && prices) setShown({ pair, prices })
    })
    return () => {
      cancelled = true
    }
  }, [fillsExecuted, priceable, chainId, tokenIn, tokenOut, pair])

  return shown?.pair === pair ? shown.prices : NO_PRICES
}
