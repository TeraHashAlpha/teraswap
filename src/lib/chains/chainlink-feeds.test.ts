/**
 * [SPRINT-46-ARBITRUM-CONFIG → CHORE-47B-ARBITRUM-ADDRESS-REMEDIATION] Arbitrum (42161)
 * Chainlink feed registration — dark-launch, config-only. AUDIT-ARBITRUM-46-47 HIGH: the
 * original recon addresses (Sprint 46) all had ZERO on-chain code; addresses below are the
 * CORRECTED values from scripts/verify-arbitrum-addresses.mjs
 * (docs/Reports/ARBITRUM-ADDRESS-MANIFEST.json). This suite pins them against drift and
 * confirms mainnet/Base resolution stays byte-identical.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  CHAINLINK_FEEDS_BY_CHAIN,
  getChainlinkFeed,
  getFeedHeartbeatSec,
  getFeedStalenessSec,
  getFeedExpectation,
  getComposedFeed,
  getPreferredDirectUsdFeed,
  listConfiguredFeedTokens,
  resolveFeed,
  type ResolvedFeed,
} from './chainlink-feeds'
import { CHAINLINK_FEEDS, CHAINLINK_ETH_USD } from '../constants'
import registrations from '../../config/dca-feed-registrations.json'

const ARBITRUM_TOKENS = {
  WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  DAI: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1',
  USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
  WBTC: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',
}

describe('chainlink-feeds — Arbitrum (42161) [CHORE-47B-ARBITRUM-ADDRESS-REMEDIATION]', () => {
  it('registers the 5 core feeds PLUS exactly the enabled registration-config tokens, keyed by Arbitrum token address', () => {
    // [FEAT-DCA-FEED-REGISTRATION-PHASE1] was "exactly 5": the enabled config rows are now mirrored in.
    const keys = Object.keys(CHAINLINK_FEEDS_BY_CHAIN[42161])
    const core = Object.values(ARBITRUM_TOKENS).map(a => a.toLowerCase())
    const enabled = registrations.chains['42161'].rows.filter(r => r.enabled).map(r => r.token.toLowerCase())
    for (const c of core) expect(keys).toContain(c)
    expect(new Set(keys)).toEqual(new Set([...core, ...enabled]))
  })

  it('resolves each core token to its manifest-verified feed proxy (CORRECTED addresses)', () => {
    expect(getChainlinkFeed(ARBITRUM_TOKENS.WETH, 42161)).toBe(
      '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612',
    )
    expect(getChainlinkFeed(ARBITRUM_TOKENS.USDC, 42161)).toBe(
      '0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3',
    )
    expect(getChainlinkFeed(ARBITRUM_TOKENS.DAI, 42161)).toBe(
      '0xc5C8E77B397E531B8EC06BFb0048328B30E9eCfB',
    )
    expect(getChainlinkFeed(ARBITRUM_TOKENS.USDT, 42161)).toBe(
      '0x3f3f5dF88dC9F13eac63DF89EC16ef6e7E25DdE7',
    )
    expect(getChainlinkFeed(ARBITRUM_TOKENS.WBTC, 42161)).toBe(
      '0xd0C7101eACbB49F3deCcCc166d238410D6D46d57',
    )
  })

  // [CHORE-47B-ARBITRUM-ADDRESS-REMEDIATION] Regression guard: the broken recon-sourced feed
  // addresses must never silently reappear.
  it('never regresses to the broken (zero-code) recon addresses', () => {
    const broken = [
      '0x639Fe6ab55C921f74e7fac19EEcf32fd97d80027', // old ETH/USD
      '0x50834F3e0744f40f628f86e6388f2a4f9a81147f', // old USDC/USD
      '0xc5C8E77B397E3A2B92f72841640bc7F7eF440DA7', // old DAI/USD
      '0x3f3f5dF88dC9F13eAFAa42Efb9A3c236f4B3E305', // old USDT/USD
      '0xd0C7101eACbB49F3Debb3C340BB2F48c36e341c5', // old WBTC/USD
    ]
    const current = Object.values(CHAINLINK_FEEDS_BY_CHAIN[42161]).map((a) => a.toLowerCase())
    for (const b of broken) expect(current).not.toContain(b.toLowerCase())
  })

  it('native ETH sentinel maps through the wrapped-native (WETH) feed on Arbitrum', () => {
    const NATIVE_ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
    // [fix/arbitrum-native-eth] L-01 pin: the WETH-keyed feed must actually exist (non-null),
    // not just happen to equal another null.
    expect(getChainlinkFeed(NATIVE_ETH, 42161)).not.toBeNull()
    expect(getChainlinkFeed(NATIVE_ETH, 42161)).toBe(getChainlinkFeed(ARBITRUM_TOKENS.WETH, 42161))
  })

  it('an unmapped token on Arbitrum falls through to null (fail-conservative)', () => {
    expect(getChainlinkFeed('0x0000000000000000000000000000000000dEaD', 42161)).toBeNull()
  })

  it('has a heartbeat entry for every Arbitrum feed (no silent global-fallback drift)', () => {
    for (const feed of Object.values(CHAINLINK_FEEDS_BY_CHAIN[42161])) {
      expect(getFeedHeartbeatSec(feed), feed).not.toBeNull()
    }
  })

  // [CHORE-47B-ARBITRUM-ADDRESS-REMEDIATION] Heartbeats are the exact `heartbeat` field from
  // Chainlink's official reference-data directory for each corrected feed's canonical entry —
  // ETH/USD 1755s, USDC/USD 255s, DAI/USD 86400s, USDT/USD 255s, WBTC/USD 86400s.
  // CHANGED EXPECTATION (goal 145b, A116 low): WAS Math.round(hb * 1.5), NOW Math.floor(hb * 1.5): NEVER ACCEPT PAST 1.5 x THE
  // HEARTBEAT. ETH/USD 2633 → 2632 s, USDC/USD and USDT/USD 383 → 382 s; DAI and WBTC (an integer 129600 s) unchanged.
  it('staleness = 1.5x each feed\'s official heartbeat, rounded down', () => {
    const ethFeed = getChainlinkFeed(ARBITRUM_TOKENS.WETH, 42161)!
    const usdcFeed = getChainlinkFeed(ARBITRUM_TOKENS.USDC, 42161)!
    const daiFeed = getChainlinkFeed(ARBITRUM_TOKENS.DAI, 42161)!
    const usdtFeed = getChainlinkFeed(ARBITRUM_TOKENS.USDT, 42161)!
    const wbtcFeed = getChainlinkFeed(ARBITRUM_TOKENS.WBTC, 42161)!
    expect(getFeedStalenessSec(ethFeed)).toBe(Math.floor(1755 * 1.5))
    expect(getFeedStalenessSec(usdcFeed)).toBe(Math.floor(255 * 1.5))
    expect(getFeedStalenessSec(daiFeed)).toBe(Math.floor(86400 * 1.5))
    expect(getFeedStalenessSec(usdtFeed)).toBe(Math.floor(255 * 1.5))
    expect(getFeedStalenessSec(wbtcFeed)).toBe(Math.floor(86400 * 1.5))
    // [goal 145b] The literal values: 382 s for a 255 s heartbeat (382.5 is never reached), 2632 s for 1755 s.
    expect([getFeedStalenessSec(usdcFeed), getFeedStalenessSec(usdtFeed), getFeedStalenessSec(ethFeed)]).toEqual([382, 382, 2632])
  })

  it('mainnet (1) and Base (8453) feed resolution is unaffected (byte-identical)', () => {
    // Mainnet WETH still resolves through the legacy CHAINLINK_ETH_USD path.
    expect(getChainlinkFeed('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 1)).not.toBeNull()
    // Base WETH still resolves through the existing Base map.
    expect(getChainlinkFeed('0x4200000000000000000000000000000000000006', 8453)).toBe(
      '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70',
    )
  })
})

// ─────────────────────────────────────────────────────────────
// [ADR-018] Feed self-identification registry.
// ─────────────────────────────────────────────────────────────
describe('FEED_EXPECTATIONS / getFeedExpectation [ADR-018]', () => {
  it('every address in CHAINLINK_FEEDS (mainnet) + CHAINLINK_ETH_USD has a declared expectation', () => {
    expect(getFeedExpectation(CHAINLINK_ETH_USD)).not.toBeNull()
    for (const [token, feed] of Object.entries(CHAINLINK_FEEDS)) {
      expect(getFeedExpectation(feed), `mainnet ${token} → ${feed}`).not.toBeNull()
    }
  })

  it('every address in CHAINLINK_FEEDS_BY_CHAIN (Base + Arbitrum) has a declared expectation', () => {
    for (const [chainId, feeds] of Object.entries(CHAINLINK_FEEDS_BY_CHAIN)) {
      for (const [token, feed] of Object.entries(feeds)) {
        expect(getFeedExpectation(feed), `chain ${chainId} ${token} → ${feed}`).not.toBeNull()
      }
    }
  })

  it('resolves case-insensitively, same convention as getChainlinkFeed/getFeedHeartbeatSec', () => {
    const lower = getFeedExpectation(CHAINLINK_ETH_USD.toLowerCase())
    const mixed = getFeedExpectation(CHAINLINK_ETH_USD)
    expect(lower).toEqual(mixed)
  })

  it('an address with no declared expectation → null (fail closed, not a thrown error at call time)', () => {
    expect(getFeedExpectation('0x000000000000000000000000000000000000dEaD')).toBeNull()
  })

  // [FIX-MAINNET-FEED-REMEDIATION] Supersedes the ADR-018-era test that pinned all 7 defective
  // entries as "X / USD" @8dp so they would fail closed. Six are now remediated, so their declared
  // identity is the one the address GENUINELY self-reports on-chain (verified 2026-07-29 on two
  // independent RPCs). Every value below is a READ value, not a convention-derived guess — which is
  // the whole point of ADR-018 invariant (b).
  it('remediated mainnet feeds declare the identity their address actually self-reports on-chain', () => {
    // Composed BASE legs — same addresses as before, ETH-denominated at 18dp (never USD).
    expect(getFeedExpectation('0x17D054ECAC33D91F7340645341eFB5DE9009F1C1')).toEqual({ description: 'GRT / ETH', decimals: 18 })
    expect(getFeedExpectation('0x4e844125952D32AcdF339BE976c98E22F6F318dB')).toEqual({ description: 'LDO / ETH', decimals: 18 })
    expect(getFeedExpectation('0x8dD1CD88F43aF196ae478e91b9F5E4Ac69A97C61')).toEqual({ description: 'SHIB / ETH', decimals: 18 })
    // WBTC composition: a NEW WBTC/BTC base leg × the BTC index feed, now honestly labelled.
    expect(getFeedExpectation('0xfdFD9C85aD200c506Cf9e21F1FD8dd01932FBB23')).toEqual({ description: 'WBTC / BTC', decimals: 8 })
    expect(getFeedExpectation('0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c')).toEqual({ description: 'BTC / USD', decimals: 8 })
    // Corrected DIRECT feeds.
    expect(getFeedExpectation('0xD10aBbC76679a20055E167BB80A24ac851b37056')).toEqual({ description: 'APE / USD', decimals: 8 })
    expect(getFeedExpectation('0x9944D86CEB9160aF5C5feB251FD671923323f8C3')).toEqual({ description: 'PAXG / USD', decimals: 8 })
  })

  it('the dead pre-remediation addresses are GONE from the registry entirely (cannot be resurrected silently)', () => {
    // APE …b37571 (hex drift, zero code) and PAXG 0x9B97304E… (retired proxy, aggregator()==0) were
    // replaced, not merely relabelled. An address with no expectation fails closed at read time, so
    // even if one crept back into a feed map it could never be priced.
    expect(getFeedExpectation('0xD10aBbC76679a20055E167BB80A24ac851b37571')).toBeNull()
    expect(getFeedExpectation('0x9B97304EA12EFed0FAd976FBeCAad46016bf269e')).toBeNull()
  })

  it('PEPE stays UNRESOLVED and therefore still fails closed (no Chainlink PEPE feed exists on mainnet)', () => {
    // Chainlink publishes no PEPE feed of any denomination on mainnet, so there is nothing correct
    // to point this at. The expectation is what a real PEPE/USD feed would report; the configured
    // address has zero on-chain code and can never match it. Blocking is the intended end state.
    expect(getFeedExpectation('0x02DE28aB3C28A5B1E8236B1069a211b7494F0f35')).toEqual({ description: 'PEPE / USD', decimals: 8 })
  })

  // [FIX-MAINNET-FEED-REMEDIATION] The six remediated feeds publish at a 86400s heartbeat, far
  // beyond the 3600s mainnet global. Without an explicit heartbeat they would be judged stale
  // essentially always (observed ages when verified: WBTC/BTC 22.6h, GRT/ETH 17.4h, APE/USD 10.5h),
  // silently reducing the remediation to "still returns null". This pins the fix.
  it('every remediated long-tail mainnet feed has a heartbeat entry (else it reads permanently stale)', () => {
    for (const feed of [
      '0x17D054ECAC33D91F7340645341eFB5DE9009F1C1', // GRT/ETH
      '0x4e844125952D32AcdF339BE976c98E22F6F318dB', // LDO/ETH
      '0x8dD1CD88F43aF196ae478e91b9F5E4Ac69A97C61', // SHIB/ETH
      '0xfdFD9C85aD200c506Cf9e21F1FD8dd01932FBB23', // WBTC/BTC
      '0xD10aBbC76679a20055E167BB80A24ac851b37056', // APE/USD
      '0x9944D86CEB9160aF5C5feB251FD671923323f8C3', // PAXG/USD
    ]) {
      expect(getFeedHeartbeatSec(feed), feed).toBe(86400)
      // heartbeat x1.5 = 36h ceiling, comfortably above the observed ~23h worst case.
      expect(getFeedStalenessSec(feed), feed).toBe(129600)
    }
    // [goal 145] CHANGED EXPECTATION: the fast-updating quote legs now carry their PUBLISHED heartbeat (3600 s in
    // feeds-mainnet.json) instead of none, so they are judged by 1.5 x heartbeat (5400 s) like every other feed.
    expect(getFeedHeartbeatSec(CHAINLINK_ETH_USD)).toBe(3600)
    expect(getFeedHeartbeatSec('0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c')).toBe(3600)
  })
})

describe('resolveFeed — [ADR-018] exhaustive single/composed dispatch', () => {
  it('a direct-feed token resolves to kind:"single" with its declared identity attached', () => {
    const resolved = resolveFeed('0x4200000000000000000000000000000000000006', 8453) // Base WETH
    expect(resolved).not.toBeNull()
    expect(resolved!.kind).toBe('single')
    if (resolved!.kind === 'single') {
      expect(resolved!.leg.address.toLowerCase()).toBe('0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70')
      expect(resolved!.leg.expectedDescription).toBe('ETH / USD')
      expect(resolved!.leg.expectedDecimals).toBe(8)
    }
  })

  // [FIX-CBETH-DIRECT-FEED — ACCEPTANCE 1, registry half] cbETH used to resolve 'composed'. It now
  // resolves 'preferred': the DIRECT "CBETH / USD" feed leads and the composition is RETAINED as
  // the fallback. Both halves are asserted here, because either one alone is the bug — direct-only
  // reintroduces the single point of failure that left the leg unpriced in INC-2026-08-07-001, and
  // composed-only is simply the pre-change behaviour.
  it('Base cbETH resolves to kind:"preferred" — DIRECT primary FIRST, composition RETAINED as fallback', () => {
    const CBETH = '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22'
    const composed = getComposedFeed(CBETH, 8453)
    expect(composed).not.toBeNull()
    const preferred = getPreferredDirectUsdFeed(CBETH, 8453)
    expect(preferred).not.toBeNull()

    const resolved = resolveFeed(CBETH, 8453)
    expect(resolved).not.toBeNull()
    expect(resolved!.kind).toBe('preferred')
    if (resolved!.kind === 'preferred') {
      // PRIMARY — the direct USD feed. USD-denominated at 8 dp; an ETH-denominated leg here is the
      // original defect's shape (a ~1.14 answer read as "$1.14").
      expect(resolved!.primary.address.toLowerCase()).toBe(preferred!.toLowerCase())
      expect(resolved!.primary.expectedDescription).toBe('CBETH / USD')
      expect(resolved!.primary.expectedDecimals).toBe(8)
      // FALLBACK — unchanged cbETH/ETH x ETH/USD, still fully identified on both legs.
      expect(resolved!.base.address.toLowerCase()).toBe(composed!.base.toLowerCase())
      expect(resolved!.base.expectedDescription).toBe('CBETH / ETH')
      expect(resolved!.base.expectedDecimals).toBe(18)
      expect(resolved!.quote.address.toLowerCase()).toBe(composed!.quote.toLowerCase())
      expect(resolved!.quote.expectedDescription).toBe('ETH / USD')
      expect(resolved!.quote.expectedDecimals).toBe(8)
    }
  })

  // The preference must NOT be expressed by adding cbETH to the terminal direct map: a hit there
  // short-circuits resolveFeed to 'single' and the composition becomes dead config. This is the
  // assertion that catches that specific "simplification".
  it('the preference does NOT come from the terminal direct map (which would kill the fallback)', () => {
    const CBETH = '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22'
    expect(getChainlinkFeed(CBETH, 8453)).toBeNull()
    expect(CHAINLINK_FEEDS_BY_CHAIN[8453][CBETH.toLowerCase()]).toBeUndefined()
  })

  // [FIX-CBETH-DIRECT-FEED] The direct feed's whole second advantage is its 1200s heartbeat — 72x
  // tighter than the 86400s cbETH/ETH leg. Without a heartbeat entry it would fall back to the
  // no-heartbeat limit (60 min since goal 145; the hook's 90000s before) and the tightness would be lost.
  it('the direct cbETH/USD feed carries its own 1200s heartbeat (1800s staleness ceiling)', () => {
    const feed = getPreferredDirectUsdFeed('0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', 8453)!
    expect(getFeedHeartbeatSec(feed)).toBe(1200)
    expect(getFeedStalenessSec(feed)).toBe(1800)
    // The fallback leg keeps its own, much looser ceiling — preferring the direct feed must not
    // tighten the composition it falls back to.
    expect(getFeedStalenessSec('0x806b4Ac04501c29769051e42783cF04dCE41440b')).toBe(129_600)
  })

  // [FIX-CBETH-DIRECT-FEED — ACCEPTANCE 2, registry half] The magnitude guard's structural twin:
  // a feed cannot be preferred into a USD slot unless it DECLARES a USD identity at 8 dp. Point the
  // map at 0x806b… (CBETH / ETH, 18 dp) and the import-time assert in chainlink-feeds.ts throws
  // before a single read happens. Data-driven over the whole map, so a future entry is covered.
  it('EVERY preferred-direct feed declares a USD-denominated 8-decimal identity', () => {
    const preferredTokens = listConfiguredFeedTokens().filter((f) => f.kind === 'preferred')
    expect(preferredTokens.length).toBeGreaterThan(0) // guard is not vacuous
    for (const { chainId, token } of preferredTokens) {
      const feed = getPreferredDirectUsdFeed(token, chainId)!
      expect(feed, `${chainId}:${token}`).not.toBeNull()
      const expectation = getFeedExpectation(feed)!
      expect(expectation, `${chainId}:${token}`).not.toBeNull()
      expect(expectation.description, `${chainId}:${token} ${feed}`).toMatch(/\/\s*USD$/)
      expect(expectation.decimals, `${chainId}:${token} ${feed}`).toBe(8)
      // And the fallback it prefers over must still exist — 'preferred' without a composition is
      // just 'single' wearing a different name.
      expect(getComposedFeed(token, chainId), `${chainId}:${token}`).not.toBeNull()
    }
  })

  // listConfiguredFeedTokens is what the hook's structural guard enumerates. A direct-preferred
  // token lives in TWO registries, so a missing dedupe would enumerate it twice, and reporting the
  // registry of origin rather than the resolved kind would let a shape mismatch through.
  it('listConfiguredFeedTokens reports cbETH ONCE, as the kind it actually resolves to', () => {
    const CBETH = '0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22'
    const entries = listConfiguredFeedTokens().filter(
      (f) => f.chainId === 8453 && f.token.toLowerCase() === CBETH,
    )
    expect(entries).toHaveLength(1)
    expect(entries[0].kind).toBe('preferred')
    for (const entry of listConfiguredFeedTokens()) {
      expect(resolveFeed(entry.token, entry.chainId)?.kind, `${entry.chainId}:${entry.token}`).toBe(entry.kind)
    }
  })

  it('a token with neither a direct nor composed feed → null', () => {
    expect(resolveFeed('0x000000000000000000000000000000000000dEaD', 1)).toBeNull()
  })

  // [FIX-MAINNET-FEED-REMEDIATION] The four remediated mainnet tokens must resolve as COMPOSED —
  // if any of them were left in the direct map, resolveFeed would return it as 'single' and the
  // composed entry would be dead config that never runs.
  it('the four remediated mainnet tokens resolve to kind:"composed" with both legs self-identifying', () => {
    const CASES = [
      { token: '0xc944e90c64b2c07662a292be6244bdf05cda44a7', base: 'GRT / ETH', baseDec: 18, quote: 'ETH / USD' },
      { token: '0x5a98fcbea516cf06857215779fd812ca3bef1b32', base: 'LDO / ETH', baseDec: 18, quote: 'ETH / USD' },
      { token: '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce', base: 'SHIB / ETH', baseDec: 18, quote: 'ETH / USD' },
      { token: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', base: 'WBTC / BTC', baseDec: 8, quote: 'BTC / USD' },
    ]
    for (const c of CASES) {
      // Must NOT be resolvable as a direct feed any more — that is what routes it to composition.
      expect(getChainlinkFeed(c.token, 1), c.base).toBeNull()
      const r = resolveFeed(c.token, 1)
      expect(r, c.base).not.toBeNull()
      expect(r!.kind, c.base).toBe('composed')
      if (r!.kind === 'composed') {
        expect(r!.base.expectedDescription).toBe(c.base)
        expect(r!.base.expectedDecimals).toBe(c.baseDec)
        expect(r!.quote.expectedDescription).toBe(c.quote)
        expect(r!.quote.expectedDecimals).toBe(8)
      }
    }
  })

  it('WBTC composes through BTC, not ETH — the peg itself is an input, so a WBTC depeg is visible', () => {
    const r = resolveFeed('0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', 1)!
    expect(r.kind).toBe('composed')
    if (r.kind === 'composed') {
      // The quote leg is the BTC index feed that WBTC/USD used to point at directly. Pricing
      // WBTC as (WBTC/BTC x BTC/USD) rather than as BTC/USD is the entire remediation for WBTC.
      expect(r.quote.address.toLowerCase()).toBe('0xf4030086522a5beea4988f8ca5b36dbc97bee88c')
      expect(r.base.expectedDescription).toBe('WBTC / BTC')
      expect(r.quote.expectedDescription).not.toBe('WBTC / USD')
    }
  })

  it('APE and PAXG resolve to kind:"single" on their CORRECTED addresses', () => {
    const ape = resolveFeed('0x4d224452801aced8b2f0aebe155379bb5d594381', 1)!
    expect(ape.kind).toBe('single')
    if (ape.kind === 'single') {
      expect(ape.leg.address.toLowerCase()).toBe('0xd10abbc76679a20055e167bb80a24ac851b37056')
      expect(ape.leg.expectedDescription).toBe('APE / USD')
    }
    const paxg = resolveFeed('0x45804880de22913dafe09f4980848ece6ecbaf78', 1)!
    expect(paxg.kind).toBe('single')
    if (paxg.kind === 'single') {
      expect(paxg.leg.address.toLowerCase()).toBe('0x9944d86ceb9160af5c5feb251fd671923323f8c3')
      expect(paxg.leg.expectedDescription).toBe('PAXG / USD')
    }
  })

  it('the kind discriminant is exhaustive at compile time — a switch with a never-typed default compiles', () => {
    // This is a compile-time assertion disguised as a runtime one: if ResolvedFeed ever grows a
    // third variant, the `exhaustive: never` assignment below fails to TYPECHECK (not just to run),
    // so `npm run typecheck` catches it before any test does.
    const classify = (r: ResolvedFeed): string => {
      switch (r.kind) {
        case 'single':
          return 'single'
        case 'composed':
          return 'composed'
        // [FIX-CBETH-DIRECT-FEED] The third variant. Adding it made this switch fail to TYPECHECK
        // until handled — which is exactly what the never-assignment is for, and it did so in both
        // production dispatches (chainlink.ts::fetchChainlinkPriceRaw) as well as here.
        case 'preferred':
          return 'preferred'
        default: {
          const exhaustive: never = r
          return exhaustive
        }
      }
    }
    const resolved = resolveFeed('0x4200000000000000000000000000000000000006', 8453)!
    expect(classify(resolved)).toBe('single')
    expect(classify(resolveFeed('0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', 8453)!)).toBe('preferred')
  })
})

describe('dca-feed-registrations.json ↔ chainlink-feeds.ts [FEAT-DCA-FEED-REGISTRATION-PHASE1]', () => {
  const chains = Object.entries(registrations.chains) as [string, { rows: Array<{
    symbol: string; token: string; feed: string; description: string; decimals: number; heartbeat: number
    maxStaleness: number | null; tier: string; phase: number; enabled: boolean; action: string; batch?: string }> }][]
  // [feat/dca-feed-batch-2026-12] The owner's named exceptions (scripts/dca-feeds/batch-lib.ts, FeedException).
  const exceptions = ((registrations as { exceptions?: unknown }).exceptions ?? []) as Array<{
    chain: number; symbol: string; token: string; kind: string; value: string | number; reason: string; decidedBy: string; decidedOn: string }>

  // [feat/dca-feed-batch] Was "every ENABLED row is present in CHAINLINK_FEEDS_BY_CHAIN": still true for every
  // row but ONE. A token served by the preferred-direct map (Base cbETH) keeps that resolution, so its row must
  // name the preferred feed and stay OUT of the terminal map. Every row is now also resolved end to end.
  it('every ENABLED row is mirrored: feed, heartbeat and expectation all equal to the config (lowercase compare)', () => {
    let checked = 0
    const viaPreferred: string[] = []
    for (const [chainId, { rows }] of chains) {
      for (const r of rows.filter(x => x.enabled)) {
        const id = Number(chainId)
        const resolved = resolveFeed(r.token, id)
        const preferred = getPreferredDirectUsdFeed(r.token, id)
        if (preferred) {
          viaPreferred.push(`${chainId}:${r.symbol}`)
          expect(preferred.toLowerCase(), `${chainId} ${r.symbol} preferred feed`).toBe(r.feed.toLowerCase())
          expect(CHAINLINK_FEEDS_BY_CHAIN[id][r.token.toLowerCase()], `${chainId} ${r.symbol} terminal map`).toBeUndefined()
          expect(resolved?.kind, `${chainId} ${r.symbol} kind`).toBe('preferred')
          if (resolved?.kind === 'preferred') expect(resolved.primary.address.toLowerCase()).toBe(r.feed.toLowerCase())
        } else {
          expect(CHAINLINK_FEEDS_BY_CHAIN[id][r.token.toLowerCase()].toLowerCase(), `${chainId} ${r.symbol} feed`).toBe(r.feed.toLowerCase())
          expect(resolved?.kind, `${chainId} ${r.symbol} kind`).toBe('single')
          if (resolved?.kind === 'single') {
            expect(resolved.leg).toEqual({ address: r.feed, expectedDescription: r.description, expectedDecimals: r.decimals })
          }
        }
        expect(getFeedHeartbeatSec(r.feed), `${chainId} ${r.symbol} heartbeat`).toBe(r.heartbeat)
        // CHANGED EXPECTATION (goal 145b): WAS Math.round, NOW Math.floor (never accept past 1.5 x the heartbeat).
        expect(getFeedStalenessSec(r.feed), `${chainId} ${r.symbol} staleness`).toBe(Math.floor(r.heartbeat * 1.5))
        expect(getFeedExpectation(r.feed), `${chainId} ${r.symbol} expectation`).toEqual({ description: r.description, decimals: r.decimals })
        checked++
      }
    }
    expect(checked).toBeGreaterThan(0)
    expect(viaPreferred).toEqual(['8453:cbETH'])
  })

  // [feat/dca-feed-batch] Was "phase 2 rows are disabled": owner decision 2026-11-13, phase-2 feeds are switched
  // on in MONTHLY batches. The rule is now exact instead of blanket: a phase-2 row is enabled ONLY as a
  // well-formed member of a batch, and the full set of batch rows is pinned here by name, per chain.
  it('a phase-2 row is enabled ONLY inside a monthly batch; any other phase-2 row is disabled and contributes NO feed', () => {
    const batchRows: Record<string, string[]> = {}
    for (const [chainId, { rows }] of chains) {
      for (const r of rows.filter(x => x.phase === 2)) {
        if (r.batch === undefined) {
          expect(r.enabled, `${chainId} ${r.symbol}`).toBe(false)
          expect(CHAINLINK_FEEDS_BY_CHAIN[Number(chainId)][r.token.toLowerCase()]).toBeUndefined()
          continue
        }
        expect(r.batch, `${chainId} ${r.symbol} batch`).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/)
        expect({ enabled: r.enabled, action: r.action }, `${chainId} ${r.symbol}`).toEqual({ enabled: true, action: 'register' })
        // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): WAS "TIER IS low OR medium" FOR EVERY BATCH ROW, NOW "TIER IS low OR
        // medium, OR THE CONFIG'S exceptions LIST HAS A category ENTRY FOR THIS CHAIN, SYMBOL AND TOKEN WHOSE VALUE IS THIS TIER"
        // (owner decision 2026-12-09: Base VVV, directory category "new"). The list itself is pinned in the next test.
        const categoryException = exceptions.find(e => e.chain === Number(chainId) && e.symbol === r.symbol && e.token === r.token && e.kind === 'category')
        if (!['low', 'medium'].includes(r.tier)) expect(categoryException?.value, `${chainId} ${r.symbol} tier`).toBe(r.tier)
        const key = `${chainId}:${r.batch}`
        batchRows[key] = [...(batchRows[key] ?? []), r.symbol].sort()
      }
      // The batch label belongs to phase 2 only: phase-0 and phase-1 rows never carry one.
      for (const r of rows.filter(x => x.phase !== 2)) expect(r.batch, `${chainId} ${r.symbol}`).toBeUndefined()
    }
    // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): BATCH 2026-12 ADDS VVV AND cbXRP ON BASE.
    // CHANGED EXPECTATION (goal 160b, owner decision 2026-12-09): WAS SOL, VVV AND cbXRP; SOL LEFT THE BATCH (NO ROW, AS ON MAIN).
    expect(batchRows).toEqual({
      '8453:2026-11': ['AAVE', 'AERO', 'LINK', 'MORPHO', 'USDS', 'YFI', 'ZRO', 'cbETH'],
      '8453:2026-12': ['VVV', 'cbXRP'],
    })
    expect(Object.values(registrations.chains).flatMap(c => c.rows).filter(r => r.symbol === 'SOL')).toEqual([])
  })

  // [feat/dca-feed-batch-2026-12] An exception exists only as a named owner entry: the whole list, pinned. Every entry is used by
  // exactly the row it names (same chain, symbol and token), and only a row of batch 2026-12 carries a non-default shape.
  // CHANGED EXPECTATION (goal 160b, owner decisions 2026-12-09): WAS FIVE ENTRIES; NOW FOUR. cbXRP's ensSecondaryProxy (the SVR read
  // path) IS REPLACED BY standardProxyOfSvrEntry (the Standard proxy of the Shared SVR entry), AND SOL's ENTRY IS GONE WITH ITS ROW.
  it('the exceptions list is exactly the four owner entries of 2026-12-09, each used by the row it names', () => {
    expect(exceptions.map(e => [e.chain, e.symbol, e.kind, e.value, e.decidedBy, e.decidedOn])).toEqual([
      [8453, 'VVV', 'category', 'new', 'owner', '2026-12-09'],
      [8453, 'VVV', 'feedDecimals', 18, 'owner', '2026-12-09'],
      [8453, 'cbXRP', 'underlyingFeed', 'XRP / USD', 'owner', '2026-12-09'],
      [8453, 'cbXRP', 'standardProxyOfSvrEntry', 'xrp-usd-shared-svr-2', 'owner', '2026-12-09'],
    ])
    for (const e of exceptions) {
      const row = registrations.chains[String(e.chain) as '8453'].rows.find(r => r.symbol === e.symbol)!
      expect({ token: row.token, batch: (row as { batch?: string }).batch, enabled: row.enabled }, `${e.symbol} ${e.kind}`)
        .toEqual({ token: e.token, batch: '2026-12', enabled: true })
      expect(e.reason.length, `${e.symbol} ${e.kind} reason`).toBeGreaterThan(40)
    }
    const odd = Object.values(registrations.chains).flatMap(c => c.rows)
      .filter(r => r.enabled && (r.decimals !== 8 || !['low', 'medium'].includes(r.tier) || 'feedAsset' in r))
      .map(r => r.symbol)
    expect(odd).toEqual(['VVV', 'cbXRP'])
  })

  // [feat/dca-feed-batch] Was phase-1 rows only; a batch row is registered on-chain the same way.
  it('every enabled row that is registered on-chain (phase 1 or a batch) has maxStaleness >= heartbeat', () => {
    const counts: Record<string, number> = {}
    for (const [chainId, { rows }] of chains) {
      for (const r of rows.filter(x => x.enabled && (x.phase === 1 || x.batch !== undefined))) {
        expect(r.maxStaleness).not.toBeNull()
        expect(r.maxStaleness as number).toBeGreaterThanOrEqual(r.heartbeat)
        const key = `${chainId}:${r.phase === 1 ? 'phase1' : 'batch'}`
        counts[key] = (counts[key] ?? 0) + 1
      }
    }
    // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): '8453:batch' WAS 8, NOW 10 (VVV, cbXRP).
    // CHANGED EXPECTATION (goal 160b): WAS 11 IN ROUND 1 (8e4fa86d, WITH SOL), NOW 10: SOL LEFT THE BATCH.
    expect(counts).toEqual({ '8453:phase1': 6, '8453:batch': 10, '42161:phase1': 13 })
  })

  it('batch 2026-11 on Base: seven tokens gain a terminal direct feed, cbETH keeps direct-first with its composition', () => {
    const rows = registrations.chains['8453'].rows.filter(r => (r as { batch?: string }).batch === '2026-11')
    const single = rows.filter(r => resolveFeed(r.token, 8453)?.kind === 'single').map(r => r.symbol).sort()
    expect(single).toEqual(['AAVE', 'AERO', 'LINK', 'MORPHO', 'USDS', 'YFI', 'ZRO'])
    for (const r of rows.filter(x => x.symbol !== 'cbETH')) {
      expect(getChainlinkFeed(r.token, 8453), r.symbol).toBe(r.feed)
      expect(getComposedFeed(r.token, 8453), r.symbol).toBeNull()
      expect(r.description, r.symbol).toBe(`${r.symbol} / USD`)
    }
    const cbeth = rows.find(r => r.symbol === 'cbETH')!
    expect(getChainlinkFeed(cbeth.token, 8453)).toBeNull()
    expect(resolveFeed(cbeth.token, 8453)?.kind).toBe('preferred')
    expect(getComposedFeed(cbeth.token, 8453)).not.toBeNull()
  })

  // [feat/dca-feed-batch-2026-12] Each of the two gains a terminal single feed: its row's feed, read by the swap path with the
  // row's declared identity. cbXRP's feed prices XRP (the row's feedAsset, an underlyingFeed exception); VVV's answers with 18
  // decimals (a feedDecimals exception). [goal 160b] cbXRP reads the Standard proxy of the Shared SVR XRP / USD entry
  // (standardProxyOfSvrEntry), never its SVR proxy; SOL left the batch.
  // CHANGED EXPECTATION (goal 160b): WAS VVV, cbXRP AND SOL; NOW VVV AND cbXRP.
  it('batch 2026-12 on Base: VVV and cbXRP gain a terminal direct feed with the row\'s identity', () => {
    const rows = registrations.chains['8453'].rows.filter(r => (r as { batch?: string }).batch === '2026-12')
    expect(rows.map(r => r.symbol)).toEqual(['VVV', 'cbXRP'])
    for (const r of rows) {
      expect(resolveFeed(r.token, 8453)?.kind, r.symbol).toBe('single')
      expect(getChainlinkFeed(r.token, 8453), r.symbol).toBe(r.feed)
      expect(getComposedFeed(r.token, 8453), r.symbol).toBeNull()
      expect(getFeedExpectation(r.feed), r.symbol).toEqual({ description: r.description, decimals: r.decimals })
      expect(getFeedHeartbeatSec(r.feed), r.symbol).toBe(r.heartbeat)
    }
    expect(rows.map(r => [r.symbol, r.description, r.decimals, (r as { feedAsset?: string }).feedAsset ?? null])).toEqual([
      ['VVV', 'VVV / USD', 18, null],
      ['cbXRP', 'XRP / USD', 8, 'XRP'],
    ])
  })

  // The on-chain DCA floor reads the row's feed; the swap side reads the preferred-direct feed. For one token
  // they must be one feed, and the module refuses to load otherwise (no silent second price for cbETH).
  it('IMPORT FAILS when an enabled row names a different feed than the preferred-direct one of its token', async () => {
    const specifier = '../../config/dca-feed-registrations.json'
    const load = async (mutate: (rows: Array<{ symbol: string; feed: string }>) => void) => {
      vi.resetModules()
      const copy = structuredClone(registrations)
      mutate(copy.chains['8453'].rows)
      vi.doMock(specifier, () => ({ default: copy }))
      try { return await import('./chainlink-feeds') } finally { vi.doUnmock(specifier); vi.resetModules() }
    }
    // Control: the unmodified config loads through the same path.
    await expect(load(() => {})).resolves.toHaveProperty('CHAINLINK_FEEDS_BY_CHAIN')
    await expect(load((rows) => {
      rows.find(r => r.symbol === 'cbETH')!.feed = rows.find(r => r.symbol === 'AERO')!.feed
    })).rejects.toThrow(/cbETH on chain 8453.*They must be the same feed/)
  })
})
