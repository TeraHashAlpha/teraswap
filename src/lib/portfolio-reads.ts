'use client'

/**
 * [fix/portfolio-limits-and-message, goal 171] The browser's shared read of /api/portfolio/tokens for the Portfolio page (v1 and v2 both
 * render `usePortfolio()`, so both designs and every mount of the page in one tab share it), the way portfolio-prices-client.ts does
 * for /api/portfolio/prices (PR #770).
 *
 *  - One read per wallet and chain: a good answer is kept for 60 s, and a page that asks for it again in that time (a chain switch back,
 *    "Try again", the refresh button) is handed the kept one, with no request. A read already on its way is waited for, not repeated.
 *  - Only a good answer is kept. A failed read is not: the next ask goes out (unless the route said to wait, below).
 *  - A request with no whole answer after 20 s is aborted and is a failed read, so it cannot hold the shared read for ever.
 *  - The page's own timer (every 60 s while the tab is visible) asks for a FRESH read: a kept answer would make it skip every other tick.
 *  - A 429 says when the client may ask again (X-RateLimit-Reset). Until then no request is sent for this route from this tab: it would
 *    only be refused again and cost the visitor another slot of the minute.
 */

export const PORTFOLIO_KEEP_MS = 60_000
/** [goal 176] How long one discovery request may take, headers and body together. */
export const DISCOVERY_TIMEOUT_MS = 20_000
/** What a 429 without a readable X-RateLimit-Reset asks for: the window of both routes. */
const DEFAULT_WAIT_S = 60
const MAX_WAIT_S = 3_600

/** One holding as /api/portfolio/tokens describes it (the route's DiscoveredToken, kept local to avoid importing the route). */
export interface DiscoveredToken {
  address: string
  symbol: string
  name: string
  decimals: number
  logoURI: string | null
  balance: string
  isDefault: boolean
}

/** What a read of the route came to. `failed.waitSeconds` is set for a 429 (the wait the route asked for), else null. */
export type DiscoveryRead =
  | { kind: 'ok'; tokens: DiscoveredToken[]; truncated: boolean; at: number }
  | { kind: 'unavailable'; at: number } // 503: discovery is not configured server-side
  | { kind: 'failed'; status: number | null; waitSeconds: number | null }

/**
 * Whole seconds the route asks the client to wait, from a 429. `X-RateLimit-Reset` is when the oldest request in the window leaves it
 * (the routes send milliseconds since the epoch; seconds are understood too). It is measured against the server's own `Date` when the
 * response has one, so a wrong clock on the visitor's machine does not change the wait. At least 1, at most an hour; no reset header
 * means the whole window.
 */
export function waitSecondsOf(res: Pick<Response, 'headers'>, now: number = Date.now()): number {
  const reset = Number(res.headers.get('X-RateLimit-Reset'))
  if (!Number.isFinite(reset) || reset <= 0) return DEFAULT_WAIT_S
  const resetMs = reset < 1e11 ? reset * 1000 : reset
  const serverNow = Date.parse(res.headers.get('Date') ?? '')
  const seconds = Math.ceil((resetMs - (Number.isFinite(serverNow) ? serverNow : now)) / 1000)
  return Math.min(MAX_WAIT_S, Math.max(1, seconds))
}

interface Kept {
  at: number
  read: Extract<DiscoveryRead, { kind: 'ok' | 'unavailable' }>
}
const kept = new Map<string, Kept>()
const inFlight = new Map<string, Promise<DiscoveryRead>>()
/** The route said to wait until this time (the client's clock). */
let refusedUntil = 0
/** Bumped by the test reset: a read that was on its way then must not write into the new, empty state. */
let generation = 0

/** Test-only. */
export function _resetPortfolioReads(): void {
  kept.clear()
  inFlight.clear()
  refusedUntil = 0
  generation++
}

const keyOf = (address: string, chainId: number) => `${address.toLowerCase()}:${chainId}`
/** Younger than 60 s. A clock that was set back counts as expired, or the entry would be kept for as long as the jump. */
const isRecent = (at: number) => {
  const age = Date.now() - at
  return age >= 0 && age < PORTFOLIO_KEEP_MS
}

function waitingRead(): DiscoveryRead {
  return { kind: 'failed', status: 429, waitSeconds: Math.max(1, Math.ceil((refusedUntil - Date.now()) / 1000)) }
}

/** The kept answer for this wallet and chain, or null. Sends nothing. */
export function peekDiscovery(address: string, chainId: number): Kept['read'] | null {
  const entry = kept.get(keyOf(address, chainId))
  return entry && isRecent(entry.at) ? entry.read : null
}

async function request(address: string, chainId: number, mine: number): Promise<DiscoveryRead> {
  // A controller and a timer, not AbortSignal.timeout(): older browsers do not have it.
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(), DISCOVERY_TIMEOUT_MS)
  try {
    const res = await fetch(`/api/portfolio/tokens?address=${encodeURIComponent(address)}&chainId=${chainId}`, { signal: limit.signal })
    if (res.status === 503) return { kind: 'unavailable', at: Date.now() }
    if (res.status === 429) {
      const waitSeconds = waitSecondsOf(res)
      if (mine === generation) refusedUntil = Date.now() + waitSeconds * 1000
      return { kind: 'failed', status: 429, waitSeconds }
    }
    if (!res.ok) return { kind: 'failed', status: res.status, waitSeconds: null }
    const data = (await res.json()) as { tokens?: DiscoveredToken[]; truncated?: boolean } | null
    return { kind: 'ok', tokens: data?.tokens ?? [], truncated: data?.truncated === true, at: Date.now() }
  } catch {
    return { kind: 'failed', status: null, waitSeconds: null }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The wallet's holdings on a chain. `fresh: false` (a mount, a chain switch, a button): the kept answer when it is under 60 s old.
 * `fresh: true` (the page's own timer): always asks, unless the route told this tab to wait. Never rejects.
 */
export function readDiscovery(address: string, chainId: number, { fresh = false }: { fresh?: boolean } = {}): Promise<DiscoveryRead> {
  const key = keyOf(address, chainId)
  if (!fresh) {
    const answer = peekDiscovery(address, chainId)
    if (answer) return Promise.resolve(answer)
  }
  const running = inFlight.get(key)
  if (running) return running
  if (Date.now() < refusedUntil) return Promise.resolve(waitingRead())
  const mine = generation
  const read = request(address, chainId, mine).then((answer) => {
    if (mine !== generation) return answer
    if (answer.kind === 'ok' || answer.kind === 'unavailable') kept.set(key, { at: answer.at, read: answer })
    if (inFlight.get(key) === read) inFlight.delete(key)
    return answer
  })
  inFlight.set(key, read)
  return read
}

/** Until when (the client's clock) this tab has been told to wait before asking /api/portfolio/tokens again; 0 = not told. */
export function discoveryWaitUntil(): number {
  return refusedUntil
}
