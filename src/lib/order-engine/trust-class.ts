/**
 * [ADR-028 §4.1 / goal 150 details A] The trust class of an order, on the app's side.
 *
 *   TRUSTED    tokenIn has a USD feed registered in the chain's OrderExecutorV3 (`tokenUsdFeeds`, read
 *              on-chain) AND priceFeed is the zero address or that registered feed.
 *   UNTRUSTED  everything else. tokenOut does not decide the class.
 *
 * The keeper holds the same rule (contracts/order-engine/executor/trust-class.js); both are run against the
 * same 30 orders (contracts/order-engine/executor/fixtures/trust-class.fixture.json) and against each other
 * (trust-class.test.ts). The keeper asks untrusted rows alone, 25 per cycle, so POST /api/orders refuses a
 * new UNTRUSTED order once the chain holds 400 of them (route.ts): this module tells the route the class.
 *
 * THE REGISTRY CANNOT BE LISTED: `tokenUsdFeeds` is a mapping (TeraSwapOrderExecutorV3.sol:229), so the
 * chain answers only for a token it is asked about (owner answer 1, 2026-11-30):
 *   - the new order's own tokenIn is asked on-chain;
 *   - for the pool count, the tokens of src/config/dca-feed-registrations.json are NOMINATED and each one
 *     is confirmed on-chain. The file never makes a token trusted (the registered flag and the feed address
 *     come from the chain); a token registered on-chain but missing from the file is counted as untrusted.
 * Answers are kept for an hour per server instance. When a read fails the last good answer is kept; a token
 * with no good answer yet is not registered, so it is UNTRUSTED (stricter, never looser).
 */

import registrations from '../../config/dca-feed-registrations.json'
import { getPublicClientForChain } from '@/lib/chains/clients'
import { ORDER_EXECUTOR_V3_ABI } from './abi'
import { getOrderExecutorV3 } from './config'
import { EXECUTOR_FEED_REGISTRY_FN, type ExecutorFeedReader } from './executor-feed-registry'

export type TrustClass = 'trusted' | 'untrusted'
export const TRUSTED: TrustClass = 'trusted'
export const UNTRUSTED: TrustClass = 'untrusted'

/** How long one on-chain answer about a token is used before it is asked again (details A.2: every hour). */
export const TRUST_REGISTRY_TTL_MS = 3_600_000
/** After a read that left some token unanswered, how long before those tokens are asked again. */
export const TRUST_REGISTRY_RETRY_MS = 60_000
/**
 * How long a request waits for the chain's answers. A read that takes longer is not waited for: the request
 * goes on with what is already known (a token with no answer is UNTRUSTED) and the read finishes behind it.
 */
export const TRUST_REGISTRY_WAIT_MS = 5_000

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

/** Lower-case token → its registered feed (lower case). Holds registered tokens only. */
export type TrustRegistry = ReadonlyMap<string, string>

/** Lower-case form of a well-formed address; null for anything else (never trimmed, never repaired). */
export function normalizeTrustAddress(value: unknown): string | null {
  return typeof value === 'string' && ADDRESS_RE.test(value) ? value.toLowerCase() : null
}

function feedFor(registry: TrustRegistry | null | undefined, token: string): string | null {
  const feed = normalizeTrustAddress(registry?.get(token))
  return feed && feed !== ZERO_ADDRESS ? feed : null
}

/** The class of one signed order. `order` carries the signed tokenIn and priceFeed. */
export function classifyOrderTrust(
  order: { tokenIn?: unknown; priceFeed?: unknown } | null | undefined,
  registry: TrustRegistry | null | undefined,
): TrustClass {
  const tokenIn = normalizeTrustAddress(order?.tokenIn)
  const priceFeed = normalizeTrustAddress(order?.priceFeed)
  if (!tokenIn || !priceFeed) return UNTRUSTED
  const feed = feedFor(registry, tokenIn)
  if (!feed) return UNTRUSTED
  return priceFeed === ZERO_ADDRESS || priceFeed === feed ? TRUSTED : UNTRUSTED
}

interface RegistrationFile {
  chains: Record<string, { rows: { token: string }[] }>
}

/** The tokens the app nominates for a chain: every row of the registrations file, enabled or not. */
export function nominatedTokens(chainId: number): string[] {
  const rows = (registrations as RegistrationFile).chains[String(chainId)]?.rows ?? []
  const out = new Set<string>()
  for (const row of rows) {
    const token = normalizeTrustAddress(row.token)
    if (token && token !== ZERO_ADDRESS) out.add(token)
  }
  return [...out]
}

/** Test seam. Production callers pass nothing. */
export interface TrustRegistryDeps {
  reader?: ExecutorFeedReader
  executor?: string | null
  now?: () => number
  nominated?: readonly string[]
  /** How long to wait for the chain (default TRUST_REGISTRY_WAIT_MS). */
  waitMs?: number
}

/** `work`, or undefined once `ms` have passed (the work is not cancelled, only no longer waited for). */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface Answer {
  /** null = the chain said "not registered". */
  feed: string | null
  at: number
}

interface ChainState {
  answers: Map<string, Answer>
  /** When a read last left a token unanswered (the retry pause starts here). */
  failedAt: number | null
  inFlight: Promise<void> | null
}

const states = new Map<number, ChainState>()

function stateOf(chainId: number): ChainState {
  let s = states.get(chainId)
  if (!s) {
    s = { answers: new Map(), failedAt: null, inFlight: null }
    states.set(chainId, s)
  }
  return s
}

/** Test only: forget every answer. */
export function resetTrustRegistryForTests(): void {
  states.clear()
}

/**
 * What `tokenUsdFeeds(token)` said: `{ registered, feed }`, or null when the answer has a shape this code
 * does not recognise (viem decodes to a positional tuple; an object keyed by output name is accepted too).
 */
function readAnswer(raw: unknown): { registered: boolean; feed: string | null } | null {
  let feed: unknown
  let registered: unknown
  if (Array.isArray(raw)) {
    feed = raw[0]
    registered = raw[4]
  } else if (raw !== null && typeof raw === 'object') {
    feed = (raw as { feed?: unknown }).feed
    registered = (raw as { registered?: unknown }).registered
  } else {
    return null
  }
  if (typeof registered !== 'boolean') return null
  if (!registered) return { registered: false, feed: null }
  const address = normalizeTrustAddress(feed)
  // "registered" with no usable feed address is not an answer this code understands.
  if (!address || address === ZERO_ADDRESS) return null
  return { registered: true, feed: address }
}

/** Ask the chain about one token. null = no answer (read failed, no executor, unrecognised shape). */
async function askChain(
  reader: ExecutorFeedReader,
  executor: string,
  token: string,
): Promise<{ registered: boolean; feed: string | null } | null> {
  try {
    const raw = await reader.readContract({
      address: executor as `0x${string}`,
      abi: ORDER_EXECUTOR_V3_ABI,
      functionName: EXECUTOR_FEED_REGISTRY_FN,
      args: [token as `0x${string}`],
    })
    return readAnswer(raw)
  } catch {
    return null
  }
}

function resolve(chainId: number, deps: TrustRegistryDeps): { reader: ExecutorFeedReader; executor: string } | null {
  try {
    const executor = deps.executor !== undefined ? deps.executor : getOrderExecutorV3(chainId)
    if (!executor) return null
    return { reader: deps.reader ?? getPublicClientForChain(chainId), executor }
  } catch {
    return null
  }
}

/**
 * The chain's trusted token set as this server instance knows it: nominated tokens the chain confirmed as
 * registered, each with its feed. Never throws. With no V3 executor on the chain, or before any good answer,
 * the set is empty and every order is UNTRUSTED.
 */
export async function readTrustRegistry(chainId: number, deps: TrustRegistryDeps = {}): Promise<TrustRegistry> {
  const now = deps.now ?? Date.now
  const state = stateOf(chainId)
  const nominated = deps.nominated ?? nominatedTokens(chainId)
  const t = now()
  const paused = state.failedAt !== null && t - state.failedAt < TRUST_REGISTRY_RETRY_MS
  const due = nominated.filter((token) => {
    const a = state.answers.get(token)
    if (!a) return !paused
    if (t - a.at < TRUST_REGISTRY_TTL_MS) return false
    return !paused
  })

  if (due.length > 0) {
    if (!state.inFlight) {
      state.inFlight = (async () => {
        const target = resolve(chainId, deps)
        let unanswered = 0
        if (!target) {
          unanswered = due.length
        } else {
          const got = await Promise.all(due.map((token) => askChain(target.reader, target.executor, token)))
          const at = now()
          got.forEach((answer, i) => {
            if (!answer) {
              unanswered++
              return
            }
            state.answers.set(due[i], { feed: answer.feed, at })
          })
        }
        state.failedAt = unanswered > 0 ? now() : null
      })().finally(() => {
        state.inFlight = null
      })
    }
    await within(state.inFlight, deps.waitMs ?? TRUST_REGISTRY_WAIT_MS)
  }

  const registry = new Map<string, string>()
  for (const token of nominated) {
    const feed = state.answers.get(token)?.feed
    if (feed) registry.set(token, feed)
  }
  return registry
}

/**
 * The class of a NEW order, and the registry it was decided against (the route reuses it for the pool
 * count). A tokenIn the file nominates is decided from the hourly answers; any other tokenIn is asked
 * on-chain now. No answer = UNTRUSTED.
 */
export async function classifyNewOrder(
  params: { chainId: number; tokenIn: unknown; priceFeed: unknown },
  deps: TrustRegistryDeps = {},
): Promise<{ trust: TrustClass; registry: TrustRegistry; countRegistry: TrustRegistry }> {
  const registry = await readTrustRegistry(params.chainId, deps)
  const tokenIn = normalizeTrustAddress(params.tokenIn)
  if (!tokenIn || tokenIn === ZERO_ADDRESS) return { trust: UNTRUSTED, registry, countRegistry: registry }
  const nominated = deps.nominated ?? nominatedTokens(params.chainId)
  if (nominated.includes(tokenIn)) return { trust: classifyOrderTrust(params, registry), registry, countRegistry: registry }

  const target = resolve(params.chainId, deps)
  const answer = target ? await within(askChain(target.reader, target.executor, tokenIn), deps.waitMs ?? TRUST_REGISTRY_WAIT_MS) : null
  if (!answer || !answer.registered || !answer.feed) return { trust: UNTRUSTED, registry, countRegistry: registry }
  // Decided against the chain's answer for this one token; the returned registry stays the nominated set.
  // [goal 150b R1.1] `countRegistry` adds this token's feed, so the trusted pool count includes the rows of the
  // order's own token (a token registered on-chain but missing from the file).
  const own = new Map([[tokenIn, answer.feed]])
  return { trust: classifyOrderTrust(params, own), registry, countRegistry: new Map([...registry, ...own]) }
}
