/**
 * [ADR-028 §4.4 / goal 150 details C] The ceiling reads: fail closed, and the database filter selects exactly
 * the orders the class rule calls UNTRUSTED.
 */
import { describe, expect, it } from 'vitest'
import { matchesFilter } from '@/test-utils/order-ceiling-reads'
import {
  MAX_LIVE_ORDERS_PER_WALLET,
  MAX_LIVE_TRUSTED_ORDERS,
  MAX_LIVE_UNTRUSTED_ORDERS,
  ORDER_CEILING_TIMEOUT_MS,
  TRUSTED_PAIRS_PER_QUERY,
  countChainLiveOrders,
  countTrustedLiveOrders,
  countUntrustedLiveOrders,
  countWalletLiveOrders,
  trustedPoolFilters,
  untrustedPoolFilters,
  type OrdersDb,
} from './order-ceilings'
import { UNTRUSTED, ZERO_ADDRESS, classifyOrderTrust, readTrustRegistry, resetTrustRegistryForTests } from './trust-class'
import type { ExecutorFeedReader } from './executor-feed-registry'

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`
const registryOf = (n: number) => new Map(Array.from({ length: n }, (_, i) => [addr(0x1000 + i), addr(0xf000 + i)] as const))

/** A recording fake of the query builder. `answer(read)` gives `{ data, error }`, or throws. */
function fakeDb(answer: (read: { column: string; value: unknown; filter: string; limit: number }) => { data: unknown; error: unknown }) {
  const reads: { cols: string; column: string; value: unknown; filter: string; limit: number; signal: unknown }[] = []
  const db: OrdersDb = {
    from: () => ({
      select: (cols: string) => ({
        eq: (column: string, value: string | number) => ({
          or: (filter: string) => ({
            limit: (limit: number) => ({
              abortSignal: async (signal: AbortSignal) => {
                reads.push({ cols, column, value, filter, limit, signal })
                return answer({ column, value, filter, limit })
              },
            }),
          }),
        }),
      }),
    }),
  }
  return { db, reads }
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }))

describe('the numbers are the owner decisions', () => {
  it('36 per wallet per chain, 400 untrusted per chain, 2,000 trusted per chain (goal 150b R1.1), 3 s per read', () => {
    expect(MAX_LIVE_ORDERS_PER_WALLET).toBe(36)
    expect(MAX_LIVE_UNTRUSTED_ORDERS).toBe(400)
    expect(MAX_LIVE_TRUSTED_ORDERS).toBe(2_000)
    expect(ORDER_CEILING_TIMEOUT_MS).toBe(3_000)
  })
})

describe('[goal 150b R1.1] trustedPoolFilters / countTrustedLiveOrders', () => {
  it('an empty registry: no filter (no row can be trusted) and a count of 0 without a read', async () => {
    expect(trustedPoolFilters(new Map())).toEqual([])
    const { db, reads } = fakeDb(() => ({ data: ids(5), error: null }))
    expect(await countTrustedLiveOrders(db, { chainId: 8453, registry: new Map() })).toBe(0)
    expect(reads).toHaveLength(0)
  })

  it('one registered token: price_feed is zero or its own feed', () => {
    expect(trustedPoolFilters(new Map([[addr(0xa), addr(0xf)]]))).toEqual([
      `and(status.in.(active,executing),or(and(token_in.eq.${addr(0xa)},price_feed.in.(${ZERO_ADDRESS},${addr(0xf)}))))`,
    ])
  })

  it('on 20,000 generated rows (seeded): a live row matches exactly ONE trusted filter when the class rule calls it TRUSTED, none otherwise; the two pools partition the live rows', () => {
    let seed = 0x7a115
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed / 0x1_0000_0000)
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]
    for (const size of [0, 1, 19, 20, 21, 47]) {
      const registry = registryOf(size)
      const tokens = [...registry.keys()]
      const feeds = [...registry.values()]
      const trustedFilters = trustedPoolFilters(registry)
      const untrustedFilters = untrustedPoolFilters(registry)
      expect(trustedFilters).toHaveLength(Math.ceil(size / TRUSTED_PAIRS_PER_QUERY))
      const tokenPool = [...tokens, ...tokens, addr(0xbad1), ...feeds.slice(0, 2)]
      const feedPool = [ZERO_ADDRESS, ZERO_ADDRESS, ...feeds, addr(0xdead), '', ...tokens.slice(0, 2)]
      const statuses = ['active', 'active', 'executing', 'executed', 'cancelled', 'expired', 'failed']
      let trustedLive = 0
      for (let i = 0; i < 20_000 / 6; i++) {
        const token = pick(tokenPool)
        const feed = registry.has(token) && rnd() < 0.5 ? registry.get(token)! : pick(feedPool)
        const row = { status: pick(statuses), token_in: token, price_feed: feed }
        const live = row.status === 'active' || row.status === 'executing'
        const trusted = classifyOrderTrust({ tokenIn: row.token_in, priceFeed: row.price_feed }, registry) !== UNTRUSTED
        const inTrusted = trustedFilters.filter((f) => matchesFilter(row, f)).length
        const inUntrusted = untrustedFilters.filter((f) => matchesFilter(row, f)).length
        expect(inTrusted, `${size} tokens ${JSON.stringify(row)}`).toBe(live && trusted ? 1 : 0)
        expect(inTrusted + inUntrusted, `${size} tokens ${JSON.stringify(row)}`).toBe(live ? 1 : 0)
        if (live && trusted) trustedLive++
      }
      if (size > 0) expect(trustedLive).toBeGreaterThan(200)
    }
  })

  it('one read per filter, 2,000 ids at most each; added, capped at 2,000; one failed read makes it unknown', async () => {
    const registry = registryOf(45)
    const filters = trustedPoolFilters(registry)
    const { db, reads } = fakeDb(({ filter }) => ({ data: ids(filters.indexOf(filter) + 1), error: null }))
    expect(await countTrustedLiveOrders(db, { chainId: 8453, registry })).toBe(1 + 2 + 3)
    for (const r of reads) expect(r).toMatchObject({ cols: 'id', column: 'chain_id', value: 8453, limit: 2_000 })
    const full = fakeDb(() => ({ data: ids(2_000), error: null }))
    expect(await countTrustedLiveOrders(full.db, { chainId: 8453, registry })).toBe(2_000)
    const broken = fakeDb(({ filter }) => (filter === filters[1] ? { data: null, error: { message: 'x' } } : { data: ids(1), error: null }))
    expect(await countTrustedLiveOrders(broken.db, { chainId: 8453, registry })).toBeNull()
  })
})

describe('countWalletLiveOrders / countChainLiveOrders', () => {
  it('the wallet read: lower-cased wallet, the chain and the live statuses, 36 ids at most, with a time limit', async () => {
    const { db, reads } = fakeDb(() => ({ data: ids(7), error: null }))
    expect(await countWalletLiveOrders(db, { wallet: '0xABCDEF0000000000000000000000000000000001', chainId: 8453 })).toBe(7)
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({ cols: 'id', column: 'wallet', value: '0xabcdef0000000000000000000000000000000001', filter: 'and(chain_id.eq.8453,status.in.(active,executing))', limit: 36 })
    expect(reads[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('the chain read: the chain and the live statuses, 400 ids at most', async () => {
    const { db, reads } = fakeDb(() => ({ data: ids(400), error: null }))
    expect(await countChainLiveOrders(db, { chainId: 42161 })).toBe(400)
    expect(reads[0]).toMatchObject({ cols: 'id', column: 'chain_id', value: 42161, filter: 'status.in.(active,executing)', limit: 400 })
  })

  it('unknown (null), never 0: a database error, an answer that is not a list, a throw', async () => {
    const answers: (() => { data: unknown; error: unknown })[] = [
      () => ({ data: null, error: { message: 'timeout' } }),
      () => ({ data: [], error: { message: 'an error beside rows' } }),
      () => ({ data: null, error: null }),
      () => ({ data: { length: 0 }, error: null }),
      () => {
        throw new Error('fetch failed')
      },
    ]
    for (const answer of answers) {
      const { db } = fakeDb(answer)
      expect(await countWalletLiveOrders(db, { wallet: addr(1), chainId: 1 })).toBeNull()
      expect(await countChainLiveOrders(db, { chainId: 1 })).toBeNull()
      expect(await countUntrustedLiveOrders(db, { chainId: 1, registry: new Map() })).toBeNull()
    }
  })

  it('a chain id that is not a number cannot reach the filter as text', async () => {
    const { db, reads } = fakeDb(() => ({ data: [], error: null }))
    await countWalletLiveOrders(db, { wallet: addr(1), chainId: '1),status.neq.x' as unknown as number })
    expect(reads[0].filter).toBe('and(chain_id.eq.NaN,status.in.(active,executing))')
  })
})

describe('untrustedPoolFilters', () => {
  it('an empty registry: one filter, every live order', () => {
    expect(untrustedPoolFilters(new Map())).toEqual(['status.in.(active,executing)'])
  })

  it('one registered token: its absence, or a price_feed that is neither zero nor its feed', () => {
    const registry = new Map([[addr(0xa), addr(0xf)]])
    expect(untrustedPoolFilters(registry)).toEqual([
      `and(status.in.(active,executing),token_in.not.in.(${addr(0xa)}))`,
      `and(status.in.(active,executing),or(and(token_in.eq.${addr(0xa)},price_feed.not.in.(${ZERO_ADDRESS},${addr(0xf)}))))`,
    ])
  })

  it(`${TRUSTED_PAIRS_PER_QUERY} tokens per filter, so a request line stays short as the registry grows`, () => {
    for (const n of [1, 20, 21, 45, 100]) {
      const filters = untrustedPoolFilters(registryOf(n))
      expect(filters).toHaveLength(1 + Math.ceil(n / TRUSTED_PAIRS_PER_QUERY))
      for (const f of filters.slice(1)) expect(f.length, `${n} tokens`).toBeLessThan(3_600)
      expect(filters[0].length).toBeLessThan(60 + 43 * n)
    }
  })

  it('the filters do not depend on the order the registry was built in', () => {
    const a = registryOf(30)
    const b = new Map([...a].reverse())
    expect(untrustedPoolFilters(b)).toEqual(untrustedPoolFilters(a))
  })

  it('on 20,000 generated rows (seeded): a live row matches exactly ONE filter when the class rule calls it UNTRUSTED, and none when TRUSTED', () => {
    let seed = 0xce111
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed / 0x1_0000_0000)
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]
    for (const size of [0, 1, 19, 20, 21, 47]) {
      const registry = registryOf(size)
      const tokens = [...registry.keys()]
      const feeds = [...registry.values()]
      const filters = untrustedPoolFilters(registry)
      const tokenPool = [...tokens, ...tokens, addr(0xbad1), addr(0xbad2), ...feeds.slice(0, 2)]
      const feedPool = [ZERO_ADDRESS, ZERO_ADDRESS, ZERO_ADDRESS, ...feeds, addr(0xdead), '', ...tokens.slice(0, 2)]
      const statuses = ['active', 'active', 'executing', 'executed', 'cancelled', 'expired', 'failed']
      let untrustedLive = 0
      let trustedLive = 0
      for (let i = 0; i < 20_000 / 6; i++) {
        const token = pick(tokenPool)
        // half the time, pair a registered token with its own feed so the trusted-with-feed branch is well covered
        const feed = registry.has(token) && rnd() < 0.5 ? registry.get(token)! : pick(feedPool)
        const row = { status: pick(statuses), token_in: token, price_feed: feed }
        const live = row.status === 'active' || row.status === 'executing'
        const untrusted = classifyOrderTrust({ tokenIn: row.token_in, priceFeed: row.price_feed }, registry) === UNTRUSTED
        const matched = filters.filter((f) => matchesFilter(row, f)).length
        expect(matched, `${size} tokens ${JSON.stringify(row)}`).toBe(live && untrusted ? 1 : 0)
        if (live) untrusted ? untrustedLive++ : trustedLive++
      }
      expect(untrustedLive).toBeGreaterThan(200)
      if (size > 0) expect(trustedLive).toBeGreaterThan(200)
    }
  })
})

describe('countUntrustedLiveOrders', () => {
  it('one read per filter, each on the chain, 400 ids at most; the counts are added', async () => {
    const registry = registryOf(45)
    const filters = untrustedPoolFilters(registry)
    const { db, reads } = fakeDb(({ filter }) => ({ data: ids(filters.indexOf(filter) + 1), error: null }))
    expect(await countUntrustedLiveOrders(db, { chainId: 8453, registry })).toBe(1 + 2 + 3 + 4)
    expect(reads.map((r) => r.filter).sort()).toEqual([...filters].sort())
    for (const r of reads) expect(r).toMatchObject({ cols: 'id', column: 'chain_id', value: 8453, limit: 400 })
  })

  it('never more than the ceiling, however the rows split across the reads', async () => {
    const { db } = fakeDb(() => ({ data: ids(400), error: null }))
    expect(await countUntrustedLiveOrders(db, { chainId: 8453, registry: registryOf(45) })).toBe(400)
  })

  it('ONE read that fails makes the whole count unknown', async () => {
    const registry = registryOf(45)
    const filters = untrustedPoolFilters(registry)
    for (let failing = 0; failing < filters.length; failing++) {
      const { db } = fakeDb(({ filter }) => (filter === filters[failing] ? { data: null, error: { message: 'x' } } : { data: ids(1), error: null }))
      expect(await countUntrustedLiveOrders(db, { chainId: 8453, registry }), `filter ${failing}`).toBeNull()
    }
  })
})

describe('the on-chain registry read does not hold a request', () => {
  it('a chain that does not answer is waited for `waitMs`, then the request goes on with every token UNTRUSTED; the answer lands behind it', async () => {
    resetTrustRegistryForTests()
    const token = addr(0xa)
    let answer!: (v: unknown) => void
    const reader: ExecutorFeedReader = { readContract: () => new Promise((resolve) => (answer = resolve)) }
    const deps = { reader, executor: addr(0xe), nominated: [token], now: () => 0, waitMs: 30 }
    const started = Date.now()
    const first = await readTrustRegistry(8453, deps)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(first.size).toBe(0)
    answer([addr(0xf), 8, 6, 0n, true])
    await new Promise((r) => setTimeout(r, 10))
    expect((await readTrustRegistry(8453, deps)).get(token)).toBe(addr(0xf))
  })
})
