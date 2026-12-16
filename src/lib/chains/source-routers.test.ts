/**
 * [goal 174] The one table of the routers each source may return, per chain (source-routers.ts).
 *  - It is never wider than today: every entry is on today's getRouterWhitelist(chainId) (and, on mainnet, ROUTER_WHITELIST).
 *  - Goal 174 added no address: each source's set is exactly its primary, ROUTER_WHITELIST_BY_CHAIN[chainId][source].
 *  - A source or chain with no entry has an empty set; anything that is not a 20-byte hex address is refused.
 */
import { describe, it, expect } from 'vitest'
import { getAddress, keccak256, toHex } from 'viem'
import { SOURCE_ROUTERS_BY_CHAIN, getSourceRouters, isSourceRouter } from './source-routers'
import { ROUTER_WHITELIST_BY_CHAIN, getRouterWhitelist } from './routers'
import { ROUTER_WHITELIST } from '@/lib/api'

const CHAINS = Object.keys(ROUTER_WHITELIST_BY_CHAIN).map(Number)

describe('[goal 174] SOURCE_ROUTERS_BY_CHAIN: never wider than today', () => {
  it('covers exactly the chains of ROUTER_WHITELIST_BY_CHAIN (1, 8453, 42161), with the same sources on each', () => {
    expect(CHAINS).toEqual([1, 8453, 42161])
    expect(Object.keys(SOURCE_ROUTERS_BY_CHAIN).map(Number)).toEqual(CHAINS)
    for (const c of CHAINS) expect(Object.keys(SOURCE_ROUTERS_BY_CHAIN[c])).toEqual(Object.keys(ROUTER_WHITELIST_BY_CHAIN[c]))
  })

  it("every entry is on today's getRouterWhitelist(chainId); on mainnet also on ROUTER_WHITELIST", () => {
    const mainnet = [...ROUTER_WHITELIST].map((a) => a.toLowerCase())
    let entries = 0
    for (const c of CHAINS) {
      const list = getRouterWhitelist(c)
      for (const [source, routers] of Object.entries(SOURCE_ROUTERS_BY_CHAIN[c])) {
        for (const r of routers) {
          entries++
          expect(r).toMatch(/^0x[0-9a-f]{40}$/)
          expect(list, `${source} on ${c}: ${r}`).toContain(r)
          if (c === 1) expect(mainnet, `${source} on 1: ${r}`).toContain(r)
        }
      }
    }
    expect(entries).toBe(36) // 12 sources x 3 chains, one router each
  })

  it('goal 174 added no address: each set is exactly the source\'s primary, lowercase', () => {
    for (const c of CHAINS) {
      for (const [source, primary] of Object.entries(ROUTER_WHITELIST_BY_CHAIN[c])) {
        expect(SOURCE_ROUTERS_BY_CHAIN[c][source], `${source} on ${c}`).toEqual([primary.toLowerCase()])
      }
    }
  })

  it('is frozen: no caller can widen it at runtime', () => {
    expect(Object.isFrozen(SOURCE_ROUTERS_BY_CHAIN)).toBe(true)
    for (const c of CHAINS) {
      expect(Object.isFrozen(SOURCE_ROUTERS_BY_CHAIN[c])).toBe(true)
      for (const routers of Object.values(SOURCE_ROUTERS_BY_CHAIN[c])) expect(Object.isFrozen(routers)).toBe(true)
    }
    expect(Object.isFrozen(getSourceRouters('no-such-source', 1))).toBe(true)
  })
})

describe('[goal 174] getSourceRouters / isSourceRouter', () => {
  it('a source or chain with no entry has an empty set, prototype names included', () => {
    for (const source of ['uniswap', 'teraswap_order_engine', 'not-a-source', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      for (const c of CHAINS) expect(getSourceRouters(source, c), `${source} on ${c}`).toEqual([])
    }
    expect(getSourceRouters('1inch', 999)).toEqual([])
    expect(getSourceRouters('1inch', 0)).toEqual([])
  })

  it("accepts the source's own router in any letter case, on its chain", () => {
    for (const c of CHAINS) {
      for (const [source, primary] of Object.entries(ROUTER_WHITELIST_BY_CHAIN[c])) {
        expect(isSourceRouter(primary, source, c)).toBe(true)
        expect(isSourceRouter(primary.toLowerCase(), source, c)).toBe(true)
        expect(isSourceRouter(`0x${primary.slice(2).toUpperCase()}`, source, c)).toBe(true)
        expect(isSourceRouter(getAddress(primary), source, c)).toBe(true)
      }
    }
  })

  it("refuses every other router of the chain's list: other sources', legacy entries, shared spenders", () => {
    let refused = 0
    for (const c of CHAINS) {
      for (const [source, primary] of Object.entries(ROUTER_WHITELIST_BY_CHAIN[c])) {
        for (const other of getRouterWhitelist(c)) {
          if (other === primary.toLowerCase()) continue
          expect(isSourceRouter(other, source, c), `${source} on ${c} given ${other}`).toBe(false)
          refused++
        }
      }
    }
    expect(refused).toBeGreaterThan(0)
  })

  it("refuses a source's router from another chain when it differs there (uniswapv3: mainnet vs Base)", () => {
    const base = ROUTER_WHITELIST_BY_CHAIN[8453].uniswapv3
    expect(base.toLowerCase()).not.toBe(ROUTER_WHITELIST_BY_CHAIN[1].uniswapv3.toLowerCase())
    expect(isSourceRouter(base, 'uniswapv3', 1)).toBe(false)
    expect(isSourceRouter(base, 'uniswapv3', 8453)).toBe(true)
  })

  it('refuses anything that is not a 20-byte hex address, and an address on no list', () => {
    const p = ROUTER_WHITELIST_BY_CHAIN[1]['1inch']
    const noList = getAddress(`0x${keccak256(toHex('goal 174: a router on no list')).slice(-40)}`)
    expect(noList).toHaveLength(42)
    expect(getRouterWhitelist(1)).not.toContain(noList.toLowerCase())
    for (const bad of [undefined, null, 42, {}, [p], '', p.slice(0, 41), `${p}0`, p.slice(2), ` ${p}`, `${p} `, `0X${p.slice(2)}`,
      `0x${'g'.repeat(40)}`, noList]) {
      expect(isSourceRouter(bad, '1inch', 1), String(bad)).toBe(false)
    }
  })
})
