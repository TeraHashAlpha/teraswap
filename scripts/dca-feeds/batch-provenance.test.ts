/**
 * [feat/dca-feed-batch-2026-12] A79 S-3: an enabled phase-2 row written BY HAND, with any well-formed YYYY-MM label, passed lib.ts and
 * plan.ts (only the hand-edited pins of chainlink-feeds.test.ts refused it), and only batch 2026-11 had a replay test.
 *
 * Now a phase-2 row is a batch row only when a RECORDED fixture (`__fixtures__/batch-<label>/`, one per chain and label) replays to
 * exactly that row. Every label in the committed config has exactly one fixture, every fixture has rows, and every replay equals the
 * committed rows byte for byte. No network: the fixtures are the recorded inputs of each run.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { isBatchRow, inPlanScope, batchFixtures, rowsFor, type Row } from './lib'
import { provenanceProblems, serializeConfig, type RegistrationConfig, type BatchFixture } from './batch-lib'

const COMMITTED_TEXT = readFileSync(new URL('../../src/config/dca-feed-registrations.json', import.meta.url), 'utf8')
const committed = (): RegistrationConfig => JSON.parse(COMMITTED_TEXT) as RegistrationConfig
const BASE = 8453
const row = (c: RegistrationConfig, symbol: string) => c.chains[String(BASE)].rows.find(r => r.symbol === symbol) as Row

/** A disabled phase-2 row of the committed config, switched on by hand the way a batch would. */
function handMade(symbol: string, batch: string): Row {
  return { ...row(committed(), symbol), enabled: true, action: 'register', batch }
}

describe('A79 S-3: a hand-made enabled phase-2 row is not a batch row, whatever its label', () => {
  it.each(['2026-11', '2026-10', '2027-01'])('DEGEN switched on by hand with label %s', (label) => {
    const r = handMade('DEGEN', label)
    expect([r.phase, r.tier, r.maxStaleness, r.action, r.enabled]).toEqual([2, 'medium', 90000, 'register', true]) // every shape rule holds
    expect(isBatchRow(r, BASE)).toBe(false)
    expect(inPlanScope(BASE)(r)).toBe(false)
  })

  it('a batch row edited by hand after its run is no longer a batch row', () => {
    const aero = row(committed(), 'AERO')
    expect(isBatchRow(aero, BASE)).toBe(true)
    expect(isBatchRow({ ...aero, maxStaleness: 172800 }, BASE)).toBe(false)
    expect(isBatchRow({ ...aero, feed: row(committed(), 'ZRO').feed }, BASE)).toBe(false)
    expect(isBatchRow(aero, 42161)).toBe(false) // a Base fixture proves nothing on Arbitrum
  })

  it('every enabled phase-2 row of the committed config IS a batch row', () => {
    for (const chainId of [BASE, 42161]) {
      for (const r of rowsFor(chainId).filter(x => x.phase === 2 && x.enabled)) expect(isBatchRow(r, chainId), `${chainId} ${r.symbol}`).toBe(true)
    }
  })
})

describe('A79 S-3: each batch has exactly one recorded fixture, and its replay is the committed rows', () => {
  const fixtures = batchFixtures()

  it('the committed config and the recorded fixtures agree', () => {
    expect(fixtures.length).toBeGreaterThan(0)
    expect(provenanceProblems(committed(), fixtures)).toEqual([])
    expect(serializeConfig(committed())).toBe(COMMITTED_TEXT)
  })

  it('a label with no fixture is refused (hand-made row, new label)', () => {
    const c = committed()
    c.chains[String(BASE)].rows = c.chains[String(BASE)].rows.map(r => (r.symbol === 'DEGEN' ? handMade('DEGEN', '2026-10') : r))
    expect(provenanceProblems(c, fixtures)).toEqual(['batch 2026-10 on chain 8453: no recorded fixture replays it (rows DEGEN)'])
  })

  it('a hand-made row with an EXISTING label is refused: the replay does not produce it', () => {
    const c = committed()
    c.chains[String(BASE)].rows = c.chains[String(BASE)].rows.map(r => (r.symbol === 'DEGEN' ? handMade('DEGEN', '2026-11') : r))
    expect(provenanceProblems(c, fixtures)).toEqual(['batch 2026-11 on chain 8453: row DEGEN is not produced by the replay of fixture batch-2026-11'])
  })

  it('a replayed row edited by hand is refused', () => {
    const c = committed()
    row(c, 'YFI').maxStaleness = 172800
    expect(provenanceProblems(c, fixtures)).toEqual(['batch 2026-11 on chain 8453: row YFI differs from the replay of fixture batch-2026-11'])
  })

  it('a replayed row deleted from the config is refused', () => {
    const c = committed()
    c.chains[String(BASE)].rows = c.chains[String(BASE)].rows.filter(r => r.symbol !== 'ZRO')
    expect(provenanceProblems(c, fixtures)).toEqual(['batch 2026-11 on chain 8453: the replay of fixture batch-2026-11 produces ZRO, the config has no such row'])
  })

  it('two fixtures for one chain and label, and a fixture whose label no row carries, are refused', () => {
    const one = fixtures.find(f => f.meta.batch === '2026-11') as BatchFixture
    expect(provenanceProblems(committed(), [...fixtures, { ...one, name: 'batch-2026-11-copy' }])).toContain('batch 2026-11 on chain 8453: 2 recorded fixtures (batch-2026-11, batch-2026-11-copy), need exactly 1')
    const orphan = { ...one, name: 'batch-2026-09', meta: { ...one.meta, batch: '2026-09' } }
    expect(provenanceProblems(committed(), [...fixtures, orphan])).toContain('fixture batch-2026-09: no row of chain 8453 carries batch 2026-09')
  })

  // [goal 160c, A119b R2-1] plan.ts / verify.ts accept a batch row only from a replay, and the replay applies the owner rule: a
  // fixture recorded without the owner readings, or with an owner that has no code, produces no row.
  it('a fixture with no owner readings, or with an owner that has no code, does not replay', () => {
    const with2012 = (mutate: (f: BatchFixture) => void) => {
      const f = structuredClone(fixtures.find(x => x.meta.batch === '2026-12')) as BatchFixture
      mutate(f)
      return provenanceProblems(committed(), [...fixtures.filter(x => x.meta.batch !== '2026-12'), f])
    }
    expect(with2012(() => {})).toEqual([])
    expect(with2012(f => { delete f.live.proxies })[0]).toBe('fixture batch-2026-12: the replay refuses: VVV: feed owner: 0 RPC reading(s) of owner() and aggregator() (need 2)')
    expect(with2012(f => { for (const r of Object.values(f.live.proxies ?? {}).flat()) Object.assign(r, { ownerCodeSize: 0, ownerCodeHead: '0x' }) })[0])
      .toMatch(/^fixture batch-2026-12: the replay refuses: VVV: feed owner: owner\(\) of 0x[0-9a-fA-F]{40} is 0x[0-9a-fA-F]{40}, which has no code/)
  })

  it('a fixture whose replay refuses (a recorded input edited) is refused', () => {
    const one = structuredClone(fixtures.find(f => f.meta.batch === '2026-11')) as BatchFixture
    one.directory = one.directory.filter(e => e.path !== 'link-usd')
    const problems = provenanceProblems(committed(), [...fixtures.filter(f => f.meta.batch !== '2026-11'), one])
    expect(problems[0]).toMatch(/^fixture batch-2026-11: the replay refuses: LINK: the directory has no "LINK \/ USD" feed on this chain/)
  })
})
