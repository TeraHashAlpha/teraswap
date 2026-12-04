/**
 * [ADR-028 §4.1 / goal 150 details A] The trust class on the app's side: the SAME 30 orders the keeper's
 * test reads, the app's rule compared with the keeper's on generated orders, and the registry behaviour
 * (asked per token, one hour, last good answer kept, no answer = UNTRUSTED).
 */

import { beforeEach, describe, expect, it } from 'vitest'
import fixture from '../../../contracts/order-engine/executor/fixtures/trust-class.fixture.json'
// The keeper's side of the rule, imported directly (it imports nothing itself), so the two are compared here.
import { classifyOrder as keeperClassifyOrder } from '../../../contracts/order-engine/executor/trust-class.js'
import registrations from '../../config/dca-feed-registrations.json'
import type { ExecutorFeedReader } from './executor-feed-registry'
import {
  TRUSTED,
  UNTRUSTED,
  TRUST_REGISTRY_RETRY_MS,
  TRUST_REGISTRY_TTL_MS,
  ZERO_ADDRESS,
  classifyNewOrder,
  classifyOrderTrust,
  nominatedTokens,
  normalizeTrustAddress,
  readTrustRegistry,
  resetTrustRegistryForTests,
} from './trust-class'

interface FixtureOrder {
  id: string
  note: string
  tokenIn?: string
  tokenOut?: string
  priceFeed?: string | null
  expected: string
}
const ORDERS = fixture.orders as FixtureOrder[]
const registryMap = () => new Map(fixture.registry.map((r) => [r.token.toLowerCase(), r.feed.toLowerCase()]))
const USDC = fixture.registry[0].token.toLowerCase()
const USDC_FEED = fixture.registry[0].feed.toLowerCase()
const WETH = fixture.registry[1].token.toLowerCase()
const WETH_FEED = fixture.registry[1].feed.toLowerCase()
const FAKE = '0x00000000000000000000000000000000000bad01'
const EXECUTOR = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'

describe('classifyOrderTrust: the shared fixture', () => {
  it('holds 30 orders, 10 trusted and 20 untrusted', () => {
    expect(ORDERS).toHaveLength(30)
    expect(ORDERS.filter((o) => o.expected === TRUSTED)).toHaveLength(10)
    expect(ORDERS.filter((o) => o.expected === UNTRUSTED)).toHaveLength(20)
  })

  it.each(ORDERS.map((o) => [o.id, o.expected, o.note, o] as const))('%s %s: %s', (_id, expected, _note, order) => {
    expect(classifyOrderTrust(order, registryMap())).toBe(expected)
  })

  it('with no registry, or an empty one, every order is UNTRUSTED', () => {
    for (const registry of [null, undefined, new Map<string, string>()]) {
      for (const order of ORDERS) expect(classifyOrderTrust(order, registry), order.id).toBe(UNTRUSTED)
    }
  })

  it('a registry entry that is not a usable feed address registers nothing', () => {
    for (const bad of [ZERO_ADDRESS, '', '0x1234']) {
      expect(classifyOrderTrust({ tokenIn: USDC, priceFeed: ZERO_ADDRESS }, new Map([[USDC, bad]])), bad).toBe(UNTRUSTED)
    }
  })

  it('normalizeTrustAddress: lower case for a well-formed address, null otherwise', () => {
    expect(normalizeTrustAddress(fixture.registry[0].token)).toBe(USDC)
    for (const bad of ['', ` ${USDC}`, `${USDC} `, `0X${USDC.slice(2)}`, USDC.slice(0, 41), null, undefined, 5, {}]) {
      expect(normalizeTrustAddress(bad), String(bad)).toBeNull()
    }
  })
})

describe('the app rule and the keeper rule give the same class', () => {
  it('on the fixture', () => {
    for (const order of ORDERS) {
      expect(keeperClassifyOrder(order, registryMap()), order.id).toBe(order.expected)
      expect(classifyOrderTrust(order, registryMap()), order.id).toBe(order.expected)
    }
  })

  it('on 5,000 generated orders (seeded) drawn from registered, unregistered and malformed values', () => {
    let seed = 0x5eed028
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]
    const reg = registryMap()
    const tokens = [...reg.keys()]
    const feeds = [...reg.values()]
    const mutate = (a: string) => pick([a, a.toUpperCase().replace('0X', '0x'), `0x${a.slice(2, 41)}0`, `${a} `, a.slice(0, 41)])
    const tokenPool = [...tokens.map(mutate), ...tokens, FAKE, ZERO_ADDRESS, '', 'junk', undefined, null, ...feeds]
    const feedPool = [...feeds.map(mutate), ...feeds, ZERO_ADDRESS, ZERO_ADDRESS, ...tokens, FAKE, '', '0x12', undefined, null]
    const seen = { trusted: 0, untrusted: 0 }
    for (let i = 0; i < 5_000; i++) {
      const order = { tokenIn: pick(tokenPool), tokenOut: pick(tokenPool), priceFeed: pick(feedPool) }
      const app = classifyOrderTrust(order, reg)
      expect(keeperClassifyOrder(order, reg), JSON.stringify(order)).toBe(app)
      seen[app]++
    }
    // both classes are well represented, so the comparison is not vacuous
    expect(seen.trusted).toBeGreaterThan(300)
    expect(seen.untrusted).toBeGreaterThan(300)
  })
})

/** A fake `tokenUsdFeeds` reader. `book`: token → feed (registered) or absent (not registered). */
function fakeReader(book: Record<string, string>) {
  const world = {
    book: new Map(Object.entries(book)),
    asked: [] as string[],
    failTokens: new Set<string>(),
    failAll: false,
    answerShape: 'tuple' as 'tuple' | 'object' | 'junk',
    gate: null as Promise<void> | null,
  }
  const reader: ExecutorFeedReader = {
    async readContract(args) {
      const token = String(args.args[0]).toLowerCase()
      world.asked.push(token)
      expect(args.functionName).toBe('tokenUsdFeeds')
      expect(args.address).toBe(EXECUTOR)
      if (world.gate) await world.gate
      if (world.failAll || world.failTokens.has(token)) throw new Error('HTTP request failed. Status: 503')
      const feed = world.book.get(token)
      if (world.answerShape === 'junk') return 'nonsense'
      if (world.answerShape === 'object') return { feed: feed ?? ZERO_ADDRESS, registered: Boolean(feed) }
      return [feed ?? ZERO_ADDRESS, feed ? 8 : 0, feed ? 6 : 0, 0n, Boolean(feed)]
    },
  }
  return { world, reader }
}

describe('readTrustRegistry: nominated tokens confirmed on-chain', () => {
  beforeEach(() => resetTrustRegistryForTests())

  it('nominates every token of the registrations file for the chain, enabled or not, lower case, once', () => {
    const rows = (registrations as { chains: Record<string, { rows: { token: string; enabled: boolean }[] }> }).chains['8453'].rows
    const tokens = nominatedTokens(8453)
    expect(tokens).toHaveLength(new Set(rows.map((r) => r.token.toLowerCase())).size)
    expect(rows.some((r) => !r.enabled)).toBe(true)
    for (const r of rows) expect(tokens).toContain(r.token.toLowerCase())
    expect(nominatedTokens(999_999)).toEqual([])
  })

  it('only tokens the CHAIN says are registered enter the set, with the feed the chain gave', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    const registry = await readTrustRegistry(8453, { reader, executor: EXECUTOR, nominated: [USDC, WETH], now: () => 0 })
    expect([...registry]).toEqual([[USDC, USDC_FEED]])
    expect(world.asked.sort()).toEqual([USDC, WETH].sort())
  })

  it('the file cannot make a token trusted: nominated but not registered on-chain is UNTRUSTED', async () => {
    const { reader } = fakeReader({})
    const registry = await readTrustRegistry(8453, { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 })
    expect(registry.size).toBe(0)
    expect(classifyOrderTrust({ tokenIn: USDC, priceFeed: ZERO_ADDRESS }, registry)).toBe(UNTRUSTED)
  })

  it('answers are used for an hour, then every token is asked again', async () => {
    const clock = { t: 0 }
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC, WETH], now: () => clock.t }
    await readTrustRegistry(8453, deps)
    clock.t = TRUST_REGISTRY_TTL_MS - 1
    await readTrustRegistry(8453, deps)
    expect(world.asked).toHaveLength(2)
    clock.t = TRUST_REGISTRY_TTL_MS
    world.book.set(WETH, WETH_FEED)
    const registry = await readTrustRegistry(8453, deps)
    expect(world.asked).toHaveLength(4)
    expect(registry.get(WETH)).toBe(WETH_FEED)
  })

  it('a failed hourly read keeps the last good set', async () => {
    const clock = { t: 0 }
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC], now: () => clock.t }
    await readTrustRegistry(8453, deps)
    clock.t = TRUST_REGISTRY_TTL_MS + 1
    world.failAll = true
    const registry = await readTrustRegistry(8453, deps)
    expect(registry.get(USDC)).toBe(USDC_FEED)
  })

  it('with no good set yet (first read fails) the set is empty: every order UNTRUSTED', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    world.failAll = true
    const registry = await readTrustRegistry(8453, { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 })
    expect(registry.size).toBe(0)
    for (const order of ORDERS) expect(classifyOrderTrust(order, registry), order.id).toBe(UNTRUSTED)
  })

  it('after a failed read the chain is not asked again for a minute, then it is', async () => {
    const clock = { t: 0 }
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC], now: () => clock.t }
    world.failAll = true
    await readTrustRegistry(8453, deps)
    clock.t = TRUST_REGISTRY_RETRY_MS - 1
    world.failAll = false
    expect((await readTrustRegistry(8453, deps)).size).toBe(0)
    expect(world.asked).toHaveLength(1)
    clock.t = TRUST_REGISTRY_RETRY_MS
    expect((await readTrustRegistry(8453, deps)).get(USDC)).toBe(USDC_FEED)
    expect(world.asked).toHaveLength(2)
  })

  it('one token without an answer keeps what it had; the others are updated', async () => {
    const clock = { t: 0 }
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED, [WETH]: WETH_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC, WETH], now: () => clock.t }
    await readTrustRegistry(8453, deps)
    clock.t = TRUST_REGISTRY_TTL_MS
    world.failTokens.add(USDC)
    world.book.delete(WETH)
    const registry = await readTrustRegistry(8453, deps)
    expect(registry.get(USDC)).toBe(USDC_FEED)
    expect(registry.has(WETH)).toBe(false)
  })

  it('an answer of an unrecognised shape, or "registered" without a feed, is no answer', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    world.answerShape = 'junk'
    expect((await readTrustRegistry(8453, { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 })).size).toBe(0)
    resetTrustRegistryForTests()
    const zeroFeed: ExecutorFeedReader = { readContract: async () => [ZERO_ADDRESS, 8, 6, 0n, true] }
    expect((await readTrustRegistry(8453, { reader: zeroFeed, executor: EXECUTOR, nominated: [USDC], now: () => 0 })).size).toBe(0)
  })

  it('an answer keyed by output name is read like the positional one', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    world.answerShape = 'object'
    expect((await readTrustRegistry(8453, { reader, executor: EXECUTOR, nominated: [USDC, WETH], now: () => 0 })).get(USDC)).toBe(USDC_FEED)
  })

  it('no V3 executor on the chain: nothing is asked and the set is empty', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    expect((await readTrustRegistry(8453, { reader, executor: null, nominated: [USDC], now: () => 0 })).size).toBe(0)
    expect(world.asked).toHaveLength(0)
  })

  it('requests that arrive while a read is in flight share it', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    let open!: () => void
    world.gate = new Promise<void>((r) => (open = r))
    const deps = { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 }
    const a = readTrustRegistry(8453, deps)
    const b = readTrustRegistry(8453, deps)
    open()
    expect((await a).get(USDC)).toBe(USDC_FEED)
    expect((await b).get(USDC)).toBe(USDC_FEED)
    expect(world.asked).toHaveLength(1)
  })

  it('each chain has its own answers', async () => {
    const { reader } = fakeReader({ [USDC]: USDC_FEED })
    const { reader: other } = fakeReader({})
    expect((await readTrustRegistry(8453, { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 })).size).toBe(1)
    expect((await readTrustRegistry(42161, { reader: other, executor: EXECUTOR, nominated: [USDC], now: () => 0 })).size).toBe(0)
  })
})

describe('classifyNewOrder', () => {
  beforeEach(() => resetTrustRegistryForTests())

  it('a nominated tokenIn is decided from the hourly answers', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 }
    const first = await classifyNewOrder({ chainId: 8453, tokenIn: fixture.registry[0].token, priceFeed: ZERO_ADDRESS }, deps)
    expect(first.trust).toBe(TRUSTED)
    expect(first.registry.get(USDC)).toBe(USDC_FEED)
    const second = await classifyNewOrder({ chainId: 8453, tokenIn: USDC, priceFeed: WETH_FEED }, deps)
    expect(second.trust).toBe(UNTRUSTED)
    expect(world.asked).toHaveLength(1)
  })

  it('a tokenIn the file does not nominate is asked on-chain now; registered there = TRUSTED, and the pool set is unchanged', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED, [WETH]: WETH_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 }
    const res = await classifyNewOrder({ chainId: 8453, tokenIn: WETH, priceFeed: WETH_FEED }, deps)
    expect(res.trust).toBe(TRUSTED)
    expect([...res.registry.keys()]).toEqual([USDC])
    expect(world.asked.filter((t) => t === WETH)).toHaveLength(1)
    expect((await classifyNewOrder({ chainId: 8453, tokenIn: WETH, priceFeed: USDC_FEED }, deps)).trust).toBe(UNTRUSTED)
  })

  it('not registered, a failed read, no executor, or a malformed tokenIn: UNTRUSTED', async () => {
    const { world, reader } = fakeReader({ [USDC]: USDC_FEED })
    const deps = { reader, executor: EXECUTOR, nominated: [USDC], now: () => 0 }
    expect((await classifyNewOrder({ chainId: 8453, tokenIn: FAKE, priceFeed: ZERO_ADDRESS }, deps)).trust).toBe(UNTRUSTED)
    world.failTokens.add(WETH)
    expect((await classifyNewOrder({ chainId: 8453, tokenIn: WETH, priceFeed: ZERO_ADDRESS }, deps)).trust).toBe(UNTRUSTED)
    for (const bad of ['', 'junk', undefined, null, ZERO_ADDRESS]) {
      expect((await classifyNewOrder({ chainId: 8453, tokenIn: bad, priceFeed: ZERO_ADDRESS }, deps)).trust, String(bad)).toBe(UNTRUSTED)
    }
    resetTrustRegistryForTests()
    const none = await classifyNewOrder({ chainId: 8453, tokenIn: USDC, priceFeed: ZERO_ADDRESS }, { reader, executor: null, nominated: [USDC], now: () => 0 })
    expect(none.trust).toBe(UNTRUSTED)
  })
})
