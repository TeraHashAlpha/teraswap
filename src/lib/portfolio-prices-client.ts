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

/** The route's cap per request (MAX_TOKENS_PER_REQUEST in app/api/portfolio/prices/route.ts; pinned equal by the test). */
export const PORTFOLIO_PRICES_MAX_TOKENS = 100
const KEEP_MS = 60_000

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

function bookOf(chainId: number): Book {
  let book = books.get(chainId)
  if (!book) books.set(chainId, (book = { answers: new Map(), inFlight: new Map(), watched: new Map(), wanted: new Set(), tick: null }))
  return book
}

/** Test-only. */
export function _resetPortfolioPricesClient(): void {
  books.clear()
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
  try {
    const res = await fetch(`/api/portfolio/prices?tokens=${encodeURIComponent(batch.join(','))}&chainId=${chainId}`)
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
