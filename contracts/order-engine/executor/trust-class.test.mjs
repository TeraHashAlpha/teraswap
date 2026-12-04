// [ADR-028 §4.1 / goal 150 details A] The trust class on the keeper's side: the rule against the shared
// 30-order fixture (the app's test reads the same file), the registry's "last good answer" behaviour, and the
// on-chain reader (tokenUsdFeeds through Multicall3, target only the executor).
//
// Run: node --test contracts/order-engine/executor/trust-class.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { decodeFunctionData, encodeFunctionResult } from "viem"

import { TRUSTED, UNTRUSTED, REGISTRY_REFRESH_MS, classifyOrder, createFeedRegistry, normalizeAddress } from "./trust-class.js"
import { REGISTRY_CHUNK, createRegistryReader } from "./feed-registry-reader.js"
import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from "./multicall3.js"
import { TOKEN_USD_FEEDS_ABI } from "./price-sources.js"

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/trust-class.fixture.json", import.meta.url), "utf8"))
const registryMap = () => new Map(FIXTURE.registry.map((r) => [r.token.toLowerCase(), r.feed.toLowerCase()]))
const USDC = FIXTURE.registry[0].token.toLowerCase()
const USDC_FEED = FIXTURE.registry[0].feed.toLowerCase()
const WETH = FIXTURE.registry[1].token.toLowerCase()
const WETH_FEED = FIXTURE.registry[1].feed.toLowerCase()
const ZERO = FIXTURE.zeroAddress
const FAKE = "0x00000000000000000000000000000000000bad01"

describe("classifyOrder: the shared fixture", () => {
  test("the fixture holds 30 orders, both classes, unique ids", () => {
    assert.equal(FIXTURE.orders.length, 30)
    assert.equal(new Set(FIXTURE.orders.map((o) => o.id)).size, 30)
    const trusted = FIXTURE.orders.filter((o) => o.expected === TRUSTED).length
    assert.equal(trusted, 10)
    assert.equal(FIXTURE.orders.filter((o) => o.expected === UNTRUSTED).length, 20)
  })

  for (const order of FIXTURE.orders) {
    test(`${order.id} ${order.expected}: ${order.note}`, () => {
      assert.equal(classifyOrder(order, registryMap()), order.expected)
    })
  }

  test("a plain object registry gives the same classes as a Map", () => {
    const obj = Object.fromEntries(registryMap())
    for (const order of FIXTURE.orders) assert.equal(classifyOrder(order, obj), order.expected, order.id)
  })

  test("with no registry, or an empty one, every order is UNTRUSTED", () => {
    for (const registry of [null, undefined, new Map(), {}]) {
      for (const order of FIXTURE.orders) assert.equal(classifyOrder(order, registry), UNTRUSTED, order.id)
    }
  })

  test("a registry entry that is not a usable feed address registers nothing", () => {
    for (const bad of [ZERO, "", null, undefined, "0x1234", 7, {}]) {
      const registry = new Map([[USDC, bad]])
      assert.equal(classifyOrder({ tokenIn: USDC, priceFeed: ZERO }, registry), UNTRUSTED, String(bad))
    }
  })

  test("an inherited object key is not a registration", () => {
    assert.equal(classifyOrder({ tokenIn: USDC, priceFeed: ZERO }, Object.create({ [USDC]: USDC_FEED })), UNTRUSTED)
  })

  test("no order object at all is UNTRUSTED", () => {
    for (const order of [null, undefined, {}, "x", 0]) assert.equal(classifyOrder(order, registryMap()), UNTRUSTED)
  })

  test("normalizeAddress: lower case for a well-formed address, null otherwise", () => {
    assert.equal(normalizeAddress(FIXTURE.registry[0].token), USDC)
    for (const bad of ["", " " + USDC, USDC + " ", "0X" + USDC.slice(2), USDC.slice(0, 41), null, undefined, 5, {}]) {
      assert.equal(normalizeAddress(bad), null, String(bad))
    }
  })
})

/** A fake chain registry: `book` is token → feed|null; `fail` makes the next reads reject or drop tokens. */
function fakeChain(book) {
  const world = { book: new Map(Object.entries(book)), calls: [], rejectNext: 0, dropTokens: new Set() }
  const readFeeds = async (tokens) => {
    world.calls.push([...tokens])
    if (world.rejectNext > 0) {
      world.rejectNext--
      throw new Error("fetch failed")
    }
    const out = new Map()
    for (const token of tokens) {
      if (world.dropTokens.has(token)) continue
      const feed = world.book.get(token) ?? null
      out.set(token, { registered: feed !== null, feed: feed ?? ZERO })
    }
    return out
  }
  return { world, readFeeds }
}

describe("createFeedRegistry: asked per token, last good answer kept", () => {
  const dcaOf = (token) => ({ tokenIn: token, priceFeed: ZERO })

  test("before any answer every row is UNTRUSTED", () => {
    const { readFeeds } = fakeChain({ [USDC]: USDC_FEED })
    const registry = createFeedRegistry({ readFeeds })
    assert.equal(registry.classify(dcaOf(USDC)), UNTRUSTED)
    assert.equal(registry.feedOf(USDC), null)
    assert.deepEqual(registry.stats(), { tokens: 0, registered: 0, lastGoodAt: null, lastFailedAt: null })
  })

  test("the first sync asks every distinct tokenIn once (lower-cased, malformed and zero left out)", async () => {
    const { world, readFeeds } = fakeChain({ [USDC]: USDC_FEED, [WETH]: WETH_FEED })
    const registry = createFeedRegistry({ readFeeds, now: () => 1_000 })
    const res = await registry.sync([FIXTURE.registry[0].token, USDC, WETH, FAKE, ZERO, "junk", null, undefined])
    assert.deepEqual(world.calls, [[USDC, WETH, FAKE]])
    assert.deepEqual(res, { asked: 3, answered: 3, failed: 0 })
    assert.equal(registry.classify(dcaOf(USDC)), TRUSTED)
    assert.equal(registry.classify({ tokenIn: WETH, priceFeed: WETH_FEED }), TRUSTED)
    assert.equal(registry.classify({ tokenIn: WETH, priceFeed: USDC_FEED }), UNTRUSTED)
    assert.equal(registry.classify(dcaOf(FAKE)), UNTRUSTED)
    assert.deepEqual(registry.stats(), { tokens: 3, registered: 2, lastGoodAt: 1_000, lastFailedAt: null })
  })

  test("nothing is asked again inside the hour; every token is asked again once its answer is an hour old", async () => {
    const clock = { t: 0 }
    const { world, readFeeds } = fakeChain({ [USDC]: USDC_FEED })
    const registry = createFeedRegistry({ readFeeds, now: () => clock.t })
    await registry.sync([USDC, FAKE])
    clock.t = REGISTRY_REFRESH_MS - 1
    assert.deepEqual(await registry.sync([USDC, FAKE]), { asked: 0, answered: 0, failed: 0 })
    assert.equal(world.calls.length, 1)
    clock.t = REGISTRY_REFRESH_MS
    await registry.sync([USDC, FAKE])
    assert.deepEqual(world.calls[1], [USDC, FAKE])
  })

  test("a token seen for the first time is asked in that cycle, alone", async () => {
    const clock = { t: 0 }
    const { world, readFeeds } = fakeChain({ [USDC]: USDC_FEED, [WETH]: WETH_FEED })
    const registry = createFeedRegistry({ readFeeds, now: () => clock.t })
    await registry.sync([USDC])
    clock.t = 30_000
    await registry.sync([USDC, WETH])
    assert.deepEqual(world.calls, [[USDC], [WETH]])
    assert.equal(registry.classify(dcaOf(WETH)), TRUSTED)
  })

  test("a failed hourly read keeps the last good answers, and the read is tried again next cycle", async () => {
    const clock = { t: 0 }
    const { world, readFeeds } = fakeChain({ [USDC]: USDC_FEED })
    const registry = createFeedRegistry({ readFeeds, now: () => clock.t })
    await registry.sync([USDC])
    clock.t = REGISTRY_REFRESH_MS + 5
    world.rejectNext = 2
    assert.deepEqual(await registry.sync([USDC]), { asked: 1, answered: 0, failed: 1 })
    assert.equal(registry.classify(dcaOf(USDC)), TRUSTED, "the last good set was dropped by a failed read")
    assert.equal(registry.stats().lastFailedAt, clock.t)
    clock.t += 30_000
    await registry.sync([USDC])
    assert.equal(registry.classify(dcaOf(USDC)), TRUSTED)
    clock.t += 30_000
    assert.deepEqual(await registry.sync([USDC]), { asked: 1, answered: 1, failed: 0 })
    assert.equal(world.calls.length, 4)
  })

  test("a failed FIRST read leaves the token unregistered: UNTRUSTED until the chain answers", async () => {
    const { world, readFeeds } = fakeChain({ [USDC]: USDC_FEED })
    world.rejectNext = 1
    const registry = createFeedRegistry({ readFeeds, now: () => 0 })
    await registry.sync([USDC])
    assert.equal(registry.classify(dcaOf(USDC)), UNTRUSTED)
    await registry.sync([USDC])
    assert.equal(registry.classify(dcaOf(USDC)), TRUSTED)
  })

  test("a token the chain did not answer for keeps what it had; the others are updated", async () => {
    const clock = { t: 0 }
    const { world, readFeeds } = fakeChain({ [USDC]: USDC_FEED, [WETH]: WETH_FEED })
    const registry = createFeedRegistry({ readFeeds, now: () => clock.t })
    await registry.sync([USDC, WETH])
    clock.t = REGISTRY_REFRESH_MS
    world.dropTokens.add(USDC)
    world.book.delete(WETH) // the owner's registration of WETH is gone on-chain
    assert.deepEqual(await registry.sync([USDC, WETH]), { asked: 2, answered: 1, failed: 1 })
    assert.equal(registry.classify(dcaOf(USDC)), TRUSTED)
    assert.equal(registry.classify(dcaOf(WETH)), UNTRUSTED, "a token the chain now says is NOT registered stayed trusted")
  })

  test("a registration that appears on-chain is picked up at the next hourly read", async () => {
    const clock = { t: 0 }
    const { world, readFeeds } = fakeChain({})
    const registry = createFeedRegistry({ readFeeds, now: () => clock.t })
    await registry.sync([USDC])
    assert.equal(registry.classify(dcaOf(USDC)), UNTRUSTED)
    world.book.set(USDC, USDC_FEED)
    clock.t = REGISTRY_REFRESH_MS - 1
    await registry.sync([USDC])
    assert.equal(registry.classify(dcaOf(USDC)), UNTRUSTED)
    clock.t = REGISTRY_REFRESH_MS
    await registry.sync([USDC])
    assert.equal(registry.classify(dcaOf(USDC)), TRUSTED)
  })

  test("an answer that says registered without a usable feed address is not taken", async () => {
    for (const feed of [ZERO, null, "0x12", 7]) {
      const registry = createFeedRegistry({ readFeeds: async (tokens) => new Map(tokens.map((t) => [t, { registered: true, feed }])), now: () => 0 })
      assert.deepEqual(await registry.sync([USDC]), { asked: 1, answered: 0, failed: 1 })
      assert.equal(registry.classify(dcaOf(USDC)), UNTRUSTED)
    }
  })

  test("an answer of the wrong shape (not a Map, no boolean) is no answer", async () => {
    for (const bad of [null, undefined, {}, [], new Map([[USDC, { registered: "yes", feed: USDC_FEED }]]), new Map([[USDC, null]])]) {
      const registry = createFeedRegistry({ readFeeds: async () => bad, now: () => 0 })
      assert.deepEqual(await registry.sync([USDC]), { asked: 1, answered: 0, failed: 1 })
      assert.equal(registry.classify(dcaOf(USDC)), UNTRUSTED)
    }
  })

  test("a stale answer about a token no active row names is dropped; a fresh one is kept", async () => {
    const clock = { t: 0 }
    const { readFeeds } = fakeChain({ [USDC]: USDC_FEED, [WETH]: WETH_FEED })
    const registry = createFeedRegistry({ readFeeds, now: () => clock.t })
    await registry.sync([USDC, WETH])
    clock.t = 30_000
    await registry.sync([USDC])
    assert.equal(registry.stats().tokens, 2)
    clock.t = REGISTRY_REFRESH_MS
    await registry.sync([USDC])
    assert.equal(registry.stats().tokens, 1)
    assert.equal(registry.feedOf(WETH), null)
  })
})

describe("createRegistryReader: tokenUsdFeeds through Multicall3", () => {
  const V3 = "0x686b4f812291F4De238E59ED00BA6dD6129e60a0"
  const answerFor = (book, { failTokens = new Set() } = {}) => {
    const seen = []
    const call = async ({ to, data, ...rest }) => {
      seen.push({ to, rest })
      const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data })
      const results = args[0].map((c) => {
        assert.equal(c.target.toLowerCase(), V3.toLowerCase(), "a registry lookup was sent to a contract that is not the executor")
        assert.equal(c.allowFailure, true)
        const token = decodeFunctionData({ abi: TOKEN_USD_FEEDS_ABI, data: c.callData }).args[0].toLowerCase()
        if (failTokens.has(token)) return { success: false, returnData: "0x" }
        const feed = book[token]
        return {
          success: true,
          returnData: encodeFunctionResult({
            abi: TOKEN_USD_FEEDS_ABI,
            functionName: "tokenUsdFeeds",
            result: [feed ?? ZERO, feed ? 8 : 0, feed ? 6 : 0, 0n, Boolean(feed)],
          }),
        }
      })
      return { data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: results }) }
    }
    return { call, seen }
  }

  test("one Multicall3 call, target the executor only, each token's registered flag and feed decoded", async () => {
    const { call, seen } = answerFor({ [USDC]: USDC_FEED })
    const got = await createRegistryReader({ call, v3Address: V3 })([USDC, FAKE])
    assert.equal(seen.length, 1)
    assert.equal(seen[0].to, MULTICALL3_ADDRESS)
    assert.deepEqual(seen[0].rest, {})
    assert.equal(got.get(USDC).registered, true)
    assert.equal(got.get(USDC).feed.toLowerCase(), USDC_FEED)
    assert.equal(got.get(FAKE).registered, false)
  })

  test(`${REGISTRY_CHUNK} tokens per call; a chunk whose call fails gives no answers, the others are still read`, async () => {
    const tokens = Array.from({ length: REGISTRY_CHUNK * 2 + 5 }, (_, i) => "0x" + (0x1000 + i).toString(16).padStart(40, "0"))
    const { call, seen } = answerFor({})
    let n = 0
    const flaky = async (req) => {
      n++
      if (n === 2) throw new Error("HTTP request failed. Status: 503")
      return call(req)
    }
    let counted = 0
    const got = await createRegistryReader({ call: flaky, v3Address: V3, onCall: () => counted++ })(tokens)
    assert.equal(n, 3)
    assert.equal(counted, 3)
    assert.equal(seen.length, 2)
    assert.equal(got.size, REGISTRY_CHUNK + 5)
    assert.equal(got.has(tokens[0]), true)
    assert.equal(got.has(tokens[REGISTRY_CHUNK]), false)
    assert.equal(got.has(tokens[REGISTRY_CHUNK * 2]), true)
  })

  test("an inner call that failed, an answer that does not decode and a short answer are no answer", async () => {
    const { call } = answerFor({ [USDC]: USDC_FEED }, { failTokens: new Set([WETH]) })
    const got = await createRegistryReader({ call, v3Address: V3 })([USDC, WETH])
    assert.equal(got.has(USDC), true)
    assert.equal(got.has(WETH), false)

    const garbled = async () => ({
      data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: [{ success: true, returnData: "0x1234" }] }),
    })
    assert.equal((await createRegistryReader({ call: garbled, v3Address: V3 })([USDC])).size, 0)

    const short = async () => ({ data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: [] }) })
    assert.equal((await createRegistryReader({ call: short, v3Address: V3 })([USDC])).size, 0)
    assert.equal((await createRegistryReader({ call: async () => ({}), v3Address: V3 })([USDC])).size, 0)
  })

  test("a chain with no V3 executor has no registry: nothing is asked, so every row is UNTRUSTED", async () => {
    let asked = 0
    const readFeeds = createRegistryReader({ call: async () => (asked++, { data: "0x" }), v3Address: "" })
    const registry = createFeedRegistry({ readFeeds, now: () => 0 })
    await registry.sync([USDC, WETH])
    assert.equal(asked, 0)
    for (const order of FIXTURE.orders) assert.equal(registry.classify(order), UNTRUSTED, order.id)
  })

  test("end to end: the registry built from the reader classifies the fixture as expected", async () => {
    const book = Object.fromEntries(registryMap())
    const { call } = answerFor(book)
    const registry = createFeedRegistry({ readFeeds: createRegistryReader({ call, v3Address: V3 }), now: () => 0 })
    await registry.sync(FIXTURE.orders.map((o) => o.tokenIn))
    for (const order of FIXTURE.orders) assert.equal(registry.classify(order), order.expected, order.id)
  })
})
