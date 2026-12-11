/**
 * [feat/dca-feed-batch-2026-12] Named exceptions of the monthly batch (goal 160, owner decision 2026-12-09), on RECORDED fixtures:
 * no network, no clock.
 *
 * Recorded 2026-12-09T19:02:53Z (blocks 68262985 on mainnet.base.org and 68262987 on base-rpc.publicnode.com) from the sources
 * batch.ts reads, for VVV and cbXRP. [goal 160c, round 3, owner decision 2026-12-10] cbXRP LEFT THE BATCH: the config has no row and no
 * exception for it. The CODE of its two exception kinds stays, so its recording stays too, apart from the batch's own:
 *   __fixtures__/batch-2026-12/       the batch as it is now (VVV only), replayed by lib.ts and batch-provenance.test.ts:
 *     config.before.json   src/config/dca-feed-registrations.json at origin/main plus VVV's two exceptions
 *     directory.base.json  12 entries of Chainlink's Base directory (VVV, CBXRP, XRP, SOL, ETH, AAVE, LINK, JITOSOL), as in round 1
 *     catalog.base.json    7 tokens of src/config/generated/token-catalog.8453.json, as in round 1
 *     live.base.json       the reads of a VVV-only run, cut out of the recording below
 *   __fixtures__/exceptions-2026-12/  what only these tests read (no batch label, so nothing replays it):
 *     exceptions.json      cbXRP's two exceptions, underlyingFeed and standardProxyOfSvrEntry, as the owner wrote them in round 2
 *     live.base.json       the whole recording: VVV / USD, XRP / USD (Standard proxy) and CBXRP / USD on two RPCs, the tokens'
 *                          decimals(), and for cbXRP the aggregator behind its proxy and that aggregator's code
 * [goal 160c, A119b R2-1] `proxies` in each live.base.json (owner(), aggregator() and the owner's code size of each feed the tool would
 * register) was added 2026-12-11 by archive reads at those same two blocks.
 * `recorded()` below joins the two: the batch's config plus cbXRP's exceptions, and the whole recording. AS RECORDED cbXRP IS REFUSED
 * (its feed's owner has no code). `input()` is that recording with the XRP proxy owned by the contract that owns VVV's feed, as it will
 * read once Chainlink's multisig accepts it, so that the two exception kinds stay covered. Every address in a test comes from a
 * fixture; a refusal is provoked by mutating a copy of one.
 *
 * The rule under test: an exception exists only as a named entry of the config's `exceptions` list, applies to ONE symbol on ONE
 * chain, must name the row's token, must be used by a row, and without it every rule is exactly as strict as before. No symbol's
 * feed is ever an SVR (secondary) proxy the directory lists.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { keccak256 } from 'viem'
import {
  applyBatch, serializeConfig, exceptionListProblems, rowExceptionProblems, pushWordCount, EXCEPTION_KINDS,
  type ApplyInput, type RegistrationConfig, type RegistrationRow, type DirectoryEntry, type CatalogToken,
  type LiveReadings, type FeedReading, type FeedException, type AggregatorReading, type ProxyReading,
} from './batch-lib'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const fx = <T>(name: string): T => JSON.parse(read(`./__fixtures__/batch-2026-12/${name}`)) as T
const exceptionsFx = <T>(name: string): T => JSON.parse(read(`./__fixtures__/exceptions-2026-12/${name}`)) as T
/** The batch's config before its run, plus cbXRP's two exceptions (round 2's, kept as a fixture: see the header). */
function configBefore(): RegistrationConfig {
  const config = fx<RegistrationConfig>('config.before.json')
  config.exceptions = [...(config.exceptions ?? []), ...exceptionsFx<FeedException[]>('exceptions.json')]
  return config
}
const BEFORE_TEXT = JSON.stringify(configBefore())
const BATCH = ['VVV', 'cbXRP']
const BASE = '8453'
const SVR_PATH = 'xrp-usd-shared-svr-2'

/** The recording as it was read: every input of a run that names `symbols`. */
function recorded(mutate?: (i: ApplyInput) => void, symbols: string[] = BATCH): ApplyInput {
  const i: ApplyInput = {
    config: JSON.parse(BEFORE_TEXT) as RegistrationConfig, chainId: 8453, symbols, batch: '2026-12', date: '2026-12-09',
    directory: fx<DirectoryEntry[]>('directory.base.json'), catalog: fx<CatalogToken[]>('catalog.base.json'),
    live: exceptionsFx<LiveReadings>('live.base.json'),
  }
  mutate?.(i)
  return i
}
/** The recording, except that the XRP proxy's owner is the contract that owns VVV's feed (see the header). */
function input(mutate?: (i: ApplyInput) => void, symbols: string[] = BATCH): ApplyInput {
  return recorded(i => {
    proxyReadings(i, XRP_STD(i)).forEach((r, n) => {
      const { owner, ownerCodeSize, ownerCodeHead } = proxyReadings(i, entry(i, 'vvv-usd').proxyAddress as string)[n]
      Object.assign(r, { owner, ownerCodeSize, ownerCodeHead })
    })
    mutate?.(i)
  }, symbols)
}
/** Both RPC readings of a feed proxy (owner, aggregator), mutable. */
const proxyReadings = (i: ApplyInput, feed: string) => (i.live.proxies as Record<string, ProxyReading[]>)[feed.toLowerCase()]
const baseRows = (c: RegistrationConfig) => c.chains[BASE].rows
const rowOf = (c: RegistrationConfig, symbol: string) => baseRows(c).find(r => r.symbol === symbol) as RegistrationRow
const entry = (i: ApplyInput, path: string) => i.directory.find(e => e.path === path) as DirectoryEntry
const token = (i: ApplyInput, symbol: string) => i.catalog.find(t => t.symbol === symbol) as CatalogToken
const exceptions = (i: ApplyInput) => i.config.exceptions as FeedException[]
const exceptionOf = (i: ApplyInput, symbol: string, kind: string) => exceptions(i).find(e => e.symbol === symbol && e.kind === kind) as FeedException
const dropException = (symbol: string, kind: string) => (i: ApplyInput) => {
  i.config.exceptions = exceptions(i).filter(e => !(e.symbol === symbol && e.kind === kind))
}
const feedReadings = (i: ApplyInput, feed: string) => i.live.feeds[feed.toLowerCase()] as FeedReading[]
const setBoth = (i: ApplyInput, feed: string, patch: Partial<FeedReading>) => feedReadings(i, feed).forEach(r => Object.assign(r, patch))
/** The reasons a symbol was refused with ('' when it was not). */
function refusal(i: ApplyInput, symbol: string): string {
  const { next, report } = applyBatch(i)
  const r = report.find(x => x.symbol === symbol)
  if (r?.status === 'refused') expect(next, 'a refusal must produce no config').toBeNull()
  return r?.status === 'refused' ? r.reasons.join(' | ') : ''
}
const XRP_STD = (i: ApplyInput) => entry(i, SVR_PATH).proxyAddress as string
const XRP_SVR = (i: ApplyInput) => entry(i, SVR_PATH).secondaryProxyAddress as string
const CBXRP_OWN = (i: ApplyInput) => entry(i, 'cbxrp-usd').proxyAddress as string
const aggReadings = (i: ApplyInput) => (i.live.aggregators as Record<string, AggregatorReading[]>)[XRP_STD(i).toLowerCase()]
const theCode = (i: ApplyInput) => (i.live.codes as Record<string, string>)[aggReadings(i)[0].codeHash]
/** Replace the recorded aggregator code of both readings with `code` (re-hashed, as an RPC would have returned it). */
function withCode(i: ApplyInput, code: string) {
  const hash = keccak256(code as `0x${string}`)
  i.live.codes = { [hash]: code }
  for (const r of aggReadings(i)) r.codeHash = hash
}
/** The 32-byte word solc pushes for an address immutable. */
const word = (a: string) => '00'.repeat(12) + a.slice(2).toLowerCase()

// [goal 160c, owner decision 2026-12-10] The batch itself: VVV only, with its two exceptions, from its own fixture.
describe('batch 2026-12 as it is now: VVV only (SOL left in round 2, cbXRP in round 3)', () => {
  const own = (symbols: string[]): ApplyInput => ({
    config: fx<RegistrationConfig>('config.before.json'), chainId: 8453, symbols, batch: '2026-12', date: '2026-12-09',
    directory: fx<DirectoryEntry[]>('directory.base.json'), catalog: fx<CatalogToken[]>('catalog.base.json'), live: fx<LiveReadings>('live.base.json'),
  })

  // [A119c R3-1] The LIVE config grows: the weekly candidates job appends disabled rows and a later batch adds rows. So only what is
  // this batch's is held to the replay, as batch-lib.test.ts does for 2026-11: the rows labelled 2026-12, on any chain, and VVV's
  // exceptions on Base, each as its JSON text (values AND key order). The whole file must still be in the tool's own serialisation.
  it('its fixture creates exactly one row, VVV; the COMMITTED config carries that row and VVV\'s exceptions as the replay has them', () => {
    const { next, report } = applyBatch(own(['VVV']))
    expect(report.map(r => `${r.symbol}:${r.status}:${(r.exceptions ?? []).join(',')}`)).toEqual(['VVV:create:category=new,feedDecimals=18'])
    const replayed = next as RegistrationConfig
    const text = read('../../src/config/dca-feed-registrations.json')
    const committed = JSON.parse(text) as RegistrationConfig
    const labelled = Object.entries(committed.chains).flatMap(([id, c]) => c.rows.filter(r => r.batch === '2026-12').map(row => ({ id, row })))
    expect(labelled.map(x => `${x.id} ${x.row.symbol}`)).toEqual([`${BASE} VVV`])
    expect(JSON.stringify(labelled[0].row)).toBe(JSON.stringify(rowOf(replayed, 'VVV')))
    const vvvExceptions = (c: RegistrationConfig) => (c.exceptions ?? []).filter(e => e.chain === 8453 && e.symbol === 'VVV').map(e => JSON.stringify(e))
    expect(vvvExceptions(replayed)).toHaveLength(2)
    expect(vvvExceptions(committed)).toEqual(vvvExceptions(replayed))
    expect(serializeConfig(committed)).toBe(text)
  })

  it('cbXRP has no exception in the config: naming it is refused, as on origin/main', () => {
    expect((fx<RegistrationConfig>('config.before.json').exceptions ?? []).map(e => `${e.symbol} ${e.kind}`)).toEqual(['VVV category', 'VVV feedDecimals'])
    const { next, report } = applyBatch(own(['VVV', 'cbXRP']))
    expect(next).toBeNull()
    expect(report.map(r => [r.symbol, r.reasons])).toEqual([['VVV', []], ['cbXRP', ['the directory has no "cbXRP / USD" feed on this chain']]])
  })
})

// [goal 160c, A119b R2-1, owner decision 2026-12-10] The owner of a feed proxy can re-point it at once (proposeAggregator, then
// confirmAggregator, no delay), so it must be a contract, on both RPCs, for every row, and no exception lifts this.
describe('R2-1: the feed proxy\'s owner() must be a contract on both RPCs', () => {
  const VVV_FEED = (i: ApplyInput) => entry(i, 'vvv-usd').proxyAddress as string
  const noCode = (feed: string, owner: string, rpc = 'both RPCs') =>
    `feed owner: owner() of ${feed} is ${owner}, which has no code (${rpc}): the owner of a feed proxy can re-point it at once, so it must be a contract; no exception lifts this`

  it('AS RECORDED: VVV\'s feed is owned by a contract and passes; cbXRP\'s Standard proxy is owned by an address with no code and is refused, naming it', () => {
    const i = recorded()
    const xrp = proxyReadings(i, XRP_STD(i))
    expect(xrp.map(r => [r.ownerCodeSize, r.ownerCodeHead])).toEqual([[0, '0x'], [0, '0x']])
    expect(proxyReadings(i, VVV_FEED(i)).map(r => r.ownerCodeSize)).toEqual([171, 171])
    const { next, report } = applyBatch(i)
    expect(next).toBeNull()
    expect(report.map(r => [r.symbol, r.status, r.reasons])).toEqual([
      ['VVV', 'create', []],
      ['cbXRP', 'refused', [noCode(XRP_STD(i), xrp[0].owner)]],
    ])
  })

  it('its own four exceptions do not lift it, there is no kind that does, and a made-up kind is unknown', () => {
    expect(exceptions(recorded()).filter(e => e.symbol === 'cbXRP').map(e => e.kind)).toEqual(['underlyingFeed', 'standardProxyOfSvrEntry'])
    expect(EXCEPTION_KINDS).toEqual(['category', 'underlyingFeed', 'feedDecimals', 'standardProxyOfSvrEntry'])
    const i = recorded(x => { exceptions(x).push({ ...exceptionOf(x, 'cbXRP', 'underlyingFeed'), kind: 'feedOwner', value: proxyReadings(x, XRP_STD(x))[0].owner } as unknown as FeedException) })
    expect(exceptionListProblems(i.config)).toEqual(['exception 5 (cbXRP feedOwner): kind must be one of category, underlyingFeed, feedDecimals, standardProxyOfSvrEntry'])
    expect(refusal(i, 'cbXRP')).toContain(noCode(XRP_STD(i), proxyReadings(i, XRP_STD(i))[0].owner))
  })

  it('VVV, with a plain proxy: an owner with no code on both RPCs, or on one of them, is refused', () => {
    const i = input()
    const { owner } = proxyReadings(i, VVV_FEED(i))[0]
    const bare = { ownerCodeSize: 0, ownerCodeHead: '0x' }
    expect(refusal(input(x => proxyReadings(x, VVV_FEED(x)).forEach(r => Object.assign(r, bare))), 'VVV')).toBe(noCode(VVV_FEED(i), owner))
    expect(refusal(input(x => { Object.assign(proxyReadings(x, VVV_FEED(x))[1], bare) }), 'VVV')).toBe([
      `feed owner: the RPCs disagree on aggregator(), owner() or the owner's code of ${VVV_FEED(i)}`, noCode(VVV_FEED(i), owner, 'RPC 2')].join(' | '))
  })

  it('an owner whose code is only an EIP-7702 delegation is still one key: refused', () => {
    const i = input()
    const { owner } = proxyReadings(i, VVV_FEED(i))[0]
    expect(refusal(input(x => proxyReadings(x, VVV_FEED(x)).forEach(r => Object.assign(r, { ownerCodeSize: 23, ownerCodeHead: '0xef0100' }))), 'VVV'))
      .toBe(`feed owner: owner() of ${VVV_FEED(i)} is ${owner}, an account with an EIP-7702 delegation and not a contract (both RPCs): the owner of a feed proxy can re-point it at once, so it must be a contract; no exception lifts this`)
  })

  it('two RPCs that disagree on the owner or the aggregator, one reading, a failed read or none at all: refused', () => {
    const i = input()
    const disagree = `feed owner: the RPCs disagree on aggregator(), owner() or the owner's code of ${VVV_FEED(i)}`
    expect(refusal(input(x => { proxyReadings(x, VVV_FEED(x))[1].owner = XRP_STD(x) }), 'VVV')).toBe(disagree)
    expect(refusal(input(x => { proxyReadings(x, VVV_FEED(x))[1].aggregator = XRP_STD(x) }), 'VVV')).toBe(disagree)
    expect(refusal(input(x => { proxyReadings(x, VVV_FEED(x)).pop() }), 'VVV')).toBe('feed owner: 1 RPC reading(s) of owner() and aggregator() (need 2)')
    expect(refusal(input(x => { (x.live.proxies as Record<string, unknown[]>)[VVV_FEED(x).toLowerCase()][1] = { error: 'timeout' } }), 'VVV')).toBe('feed owner: RPC 2 read failed: timeout')
    // One reading, and its owner has no code: both reasons, and the text names the one RPC that answered.
    expect(refusal(input(x => { proxyReadings(x, VVV_FEED(x)).pop(); Object.assign(proxyReadings(x, VVV_FEED(x))[0], { ownerCodeSize: 0, ownerCodeHead: '0x' }) }), 'VVV'))
      .toBe(`feed owner: 1 RPC reading(s) of owner() and aggregator() (need 2) | ${noCode(VVV_FEED(i), proxyReadings(i, VVV_FEED(i))[0].owner, 'RPC 1')}`)
    expect(refusal(input(x => { delete x.live.proxies }), 'VVV')).toBe('feed owner: 0 RPC reading(s) of owner() and aggregator() (need 2)')
    expect(refusal(input(x => proxyReadings(x, VVV_FEED(x)).forEach(r => { r.owner = r.owner.toLowerCase() })), 'VVV'))
      .toBe(`feed owner: owner() of ${VVV_FEED(i)} is not an EIP-55 address: ${proxyReadings(i, VVV_FEED(i))[0].owner.toLowerCase()}`)
    expect(refusal(input(x => proxyReadings(x, VVV_FEED(x)).forEach(r => { r.aggregator = '0x' })), 'VVV'))
      .toBe(`feed owner: aggregator() of ${VVV_FEED(i)} is not an EIP-55 address: 0x`)
  })
})

// CHANGED EXPECTATION (goal 160c): THESE FOUR WERE THE BATCH'S OWN LIST; cbXRP's TWO ARE NOW ONLY THIS FIXTURE'S (cbXRP LEFT THE BATCH).
describe('the four exceptions these tests run on, as the owner wrote them (SOL left the batch, owner decision 2026-12-09)', () => {
  it('are well formed, one symbol on one chain each, decided by the owner, each with its reason; none for SOL, none of the old kind', () => {
    const i = input()
    expect(exceptionListProblems(i.config)).toEqual([])
    expect(exceptions(i).map(e => `${e.chain} ${e.symbol} ${e.kind}=${e.value}`)).toEqual([
      '8453 VVV category=new', '8453 VVV feedDecimals=18', '8453 cbXRP underlyingFeed=XRP / USD',
      `8453 cbXRP standardProxyOfSvrEntry=${SVR_PATH}`])
    for (const e of exceptions(i)) {
      expect(e.token, e.symbol).toBe(token(i, e.symbol).address)
      expect(e).toMatchObject({ decidedBy: 'owner', decidedOn: '2026-12-09' })
      expect(e.reason.length, `${e.symbol} ${e.kind}`).toBeGreaterThan(40)
    }
    expect(BEFORE_TEXT).not.toContain('ensSecondaryProxy')
    expect(baseRows(i.config).some(r => r.symbol === 'SOL')).toBe(false)
  })

  it('the named entry is the directory\'s "Shared SVR" XRP / USD entry, which lists an SVR proxy beside its Standard proxy', () => {
    const i = input()
    const e = entry(i, SVR_PATH)
    expect(e).toMatchObject({ name: 'XRP / USD', svrDisplayLabel: 'Shared SVR', feedCategory: 'low', decimals: 8, heartbeat: 86400 })
    expect(XRP_STD(i)).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(XRP_SVR(i)).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(XRP_STD(i).toLowerCase()).not.toBe(XRP_SVR(i).toLowerCase())
  })
})

describe('applyBatch: VVV and cbXRP with the four exceptions (the round-2 recording)', () => {
  const before = JSON.parse(BEFORE_TEXT) as RegistrationConfig
  const { next, report } = applyBatch(input())
  const after = next as RegistrationConfig

  it('creates exactly the two rows and reports the exceptions each one used', () => {
    expect(next).not.toBeNull()
    expect(report.map(r => `${r.symbol}:${r.status}:${(r.exceptions ?? []).join(',')}`)).toEqual([
      'VVV:create:category=new,feedDecimals=18', `cbXRP:create:underlyingFeed=XRP / USD,standardProxyOfSvrEntry=${SVR_PATH}`])
    expect(baseRows(after)).toHaveLength(baseRows(before).length + 2)
    expect(baseRows(after).slice(-2).map(r => r.symbol)).toEqual(BATCH)
  })

  it('VVV: the plain vvv-usd proxy, category "new", 18-decimal feed stored as such', () => {
    const i = input()
    expect(rowOf(after, 'VVV')).toEqual({
      symbol: 'VVV', token: token(i, 'VVV').address, feed: entry(i, 'vvv-usd').proxyAddress, description: 'VVV / USD', decimals: 18,
      tokenDecimals: 18, heartbeat: 86400, maxStaleness: 90000, tier: 'new', phase: 2, enabled: true, action: 'register',
      source: 'chainlink-directory 2026-12-09', batch: '2026-12',
    })
  })

  it('cbXRP: the XRP / USD feed at the STANDARD proxy of the Shared SVR entry, carrying feedAsset "XRP" as its last key', () => {
    const i = input()
    const r = rowOf(after, 'cbXRP')
    expect(r).toEqual({
      symbol: 'cbXRP', token: token(i, 'cbXRP').address, feed: XRP_STD(i), description: 'XRP / USD', decimals: 8,
      tokenDecimals: 6, heartbeat: 86400, maxStaleness: 90000, tier: 'low', phase: 2, enabled: true, action: 'register',
      source: 'chainlink-directory 2026-12-09', batch: '2026-12', feedAsset: 'XRP',
    })
    expect(Object.keys(r).at(-1)).toBe('feedAsset')
  })

  it('never takes an SVR proxy of any directory entry, the Compound SVR entry\'s proxy, or the wrapped token\'s own feed', () => {
    const i = input()
    const svr = i.directory.map(e => e.secondaryProxyAddress).filter((a): a is string => typeof a === 'string')
    expect(svr.length).toBeGreaterThanOrEqual(5)
    const never = [...svr, entry(i, 'xrp-usd-shared-svr').proxyAddress, CBXRP_OWN(i)]
    expect(entry(i, 'xrp-usd-shared-svr').svrDisplayLabel).toBe('Compound SVR')
    for (const s of BATCH) expect(never, s).not.toContain(rowOf(after, s).feed)
  })

  it('leaves every other row, all of Arbitrum and the exceptions list byte-identical', () => {
    for (const r of baseRows(before)) expect(JSON.stringify(rowOf(after, r.symbol)), r.symbol).toBe(JSON.stringify(r))
    expect(JSON.stringify(after.chains['42161'])).toBe(JSON.stringify(before.chains['42161']))
    expect(JSON.stringify(after.exceptions)).toBe(JSON.stringify(before.exceptions))
    expect(Object.keys(after)).toEqual(Object.keys(before))
  })

  it('a second run refuses both as already enabled', () => {
    const again = applyBatch(input(i => { i.config = after }))
    expect(again.next).toBeNull()
    expect(again.report.map(r => r.reasons.join())).toEqual(['already enabled', 'already enabled'])
  })
})

describe('WITHOUT an exception every rule is exactly as strict as before', () => {
  it('the list empty: two refusals, each naming its rule', () => {
    const i = input(x => { x.config.exceptions = [] })
    const { next, report } = applyBatch(i)
    expect(next).toBeNull()
    expect(Object.fromEntries(report.map(r => [r.symbol, r.reasons]))).toEqual({
      VVV: ['directory category "new" is not low or medium', 'directory feed decimals 18 is not 8 (a feedDecimals exception is needed)'],
      cbXRP: ['the directory has no "cbXRP / USD" feed on this chain'],
    })
  })

  it('the list absent (as in every config before this batch) is the same as empty', () => {
    const i = input(x => { delete x.config.exceptions })
    expect(applyBatch(i).report.map(r => r.status)).toEqual(['refused', 'refused'])
    expect(exceptionListProblems(i.config)).toEqual([])
  })

  it('each exception lifts only its own rule', () => {
    expect(refusal(input(dropException('VVV', 'category')), 'VVV')).toBe('directory category "new" is not low or medium')
    expect(refusal(input(dropException('VVV', 'feedDecimals')), 'VVV')).toBe('directory feed decimals 18 is not 8 (a feedDecimals exception is needed)')
    expect(refusal(input(dropException('cbXRP', 'standardProxyOfSvrEntry')), 'cbXRP')).toBe('"XRP / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)')
    expect(refusal(input(dropException('cbXRP', 'underlyingFeed')), 'cbXRP')).toBe('the directory has no "cbXRP / USD" feed on this chain')
  })

  it('an exception applies to its chain only: moved to Arbitrum, cbXRP on Base is refused as before', () => {
    expect(refusal(input(i => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').chain = 42161 }), 'cbXRP'))
      .toBe('"XRP / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)')
  })

  it('an exception applies to its symbol only: SOL (out of the batch) gains nothing from cbXRP\'s, nor uSOL', () => {
    expect(refusal(input(undefined, [...BATCH, 'SOL']), 'SOL')).toBe('"SOL / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)')
    expect(refusal(input(undefined, ['uSOL']), 'uSOL')).toContain('the directory has no "uSOL / USD" feed on this chain')
  })
})

describe('an exception is refused when it does not fit the row', () => {
  it('its token is not the row\'s token', () => {
    const i = input(x => { exceptionOf(x, 'cbXRP', 'standardProxyOfSvrEntry').token = token(x, 'uSOL').address })
    expect(refusal(i, 'cbXRP')).toContain(`exception standardProxyOfSvrEntry names token ${token(i, 'uSOL').address}, the row's token is ${token(i, 'cbXRP').address}`)
  })

  it('category: the directory category is not the one the exception names', () => {
    expect(refusal(input(i => { exceptionOf(i, 'VVV', 'category').value = 'deprecating' }), 'VVV')).toBe('category exception "deprecating" does not match the directory category "new"')
    expect(refusal(input(i => { entry(i, 'vvv-usd').feedCategory = 'medium' }), 'VVV')).toBe('category exception "new" does not match the directory category "medium"')
  })

  it('feedDecimals: the feed is an 8-decimal one after all', () => {
    expect(refusal(input(i => { entry(i, 'vvv-usd').decimals = 8 }), 'VVV')).toBe('feedDecimals exception 18 does not match the directory decimals 8')
    expect(refusal(input(i => { setBoth(i, entry(i, 'vvv-usd').proxyAddress as string, { decimals: 8 }) }), 'VVV')).toBe('feed decimals 8 != 18')
  })

  it('standardProxyOfSvrEntry: the path names no entry, two entries, another pair\'s entry, or a hidden one', () => {
    const set = (value: string) => (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').value = value }
    expect(refusal(input(set('xrp-usd-shared-svr-9')), 'cbXRP')).toBe('0 directory entries have the path "xrp-usd-shared-svr-9" (need exactly 1)')
    expect(refusal(input(i => { i.directory = [...i.directory, { ...entry(i, SVR_PATH) }] }), 'cbXRP')).toBe(`2 directory entries have the path "${SVR_PATH}" (need exactly 1)`)
    expect(refusal(input(set('sol-usd-shared-svr-2')), 'cbXRP')).toBe('directory entry "sol-usd-shared-svr-2" is "SOL / USD" of base asset "SOL", not the "XRP / USD" feed of XRP')
    expect(refusal(input(i => { entry(i, SVR_PATH).docs = { ...entry(i, SVR_PATH).docs, hidden: true } }), 'cbXRP')).toBe(`directory entry "${SVR_PATH}" is hidden or has a shutdown date`)
    expect(refusal(input(i => { entry(i, SVR_PATH).docs = { ...entry(i, SVR_PATH).docs, shutdownDate: '2027-01-01' } }), 'cbXRP')).toBe(`directory entry "${SVR_PATH}" is hidden or has a shutdown date`)
  })

  it('standardProxyOfSvrEntry: an entry that lists no SVR proxy is not an SVR entry, and a pair that HAS a plain proxy needs no exception', () => {
    expect(refusal(input(i => { delete entry(i, SVR_PATH).secondaryProxyAddress }), 'cbXRP'))
      .toBe(`directory entry "${SVR_PATH}" lists no SVR (secondary) proxy in EIP-55 form (undefined): it is not an SVR entry`)
    // AAVE / USD has a plain proxy: a standardProxyOfSvrEntry exception for it (on its "Aave SVR" entry) is not needed and is refused.
    const aave = (i: ApplyInput) => {
      baseRows(i.config).splice(baseRows(i.config).findIndex(r => r.symbol === 'AAVE'), 1)
      exceptions(i).push({ ...exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry'), symbol: 'AAVE', token: token(i, 'AAVE').address, value: 'aave-usd-svr' })
    }
    expect(refusal(input(aave, [...BATCH, 'AAVE']), 'AAVE')).toBe('"AAVE / USD" has 1 plain proxy: the standardProxyOfSvrEntry exception is not needed')
  })

  it('standardProxyOfSvrEntry names ONE entry: the Compound SVR entry of the same pair is another entry, read and checked on its own', () => {
    // The tool takes the named entry's Standard proxy only; this fixture holds no live reads for the Compound entry's proxy.
    const r = refusal(input(i => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').value = 'xrp-usd-shared-svr' }), 'cbXRP')
    expect(r).toContain('0 RPC reading(s) of the feed (need 2)')
    expect(r).toContain('SVR entry aggregator: 0 RPC reading(s) (need 2)')
  })

  it('underlyingFeed: naming another asset than the entry the standardProxyOfSvrEntry exception names', () => {
    expect(refusal(input(i => { exceptionOf(i, 'cbXRP', 'underlyingFeed').value = 'SOL / USD' }), 'cbXRP'))
      .toBe(`directory entry "${SVR_PATH}" is "XRP / USD" of base asset "XRP", not the "SOL / USD" feed of SOL`)
  })

  // [goal 160c, A119b R2-2] An EXISTING row's feed must be the Standard proxy of the entry its exception names (selectBatch: "row feed
  // ... is not the Standard proxy ..."). A119b removed that check and every test stayed green, because another rule (the dead
  // exception) refuses the same rows later, with another reason. This expects the check's OWN refusal, as the only reason. The row
  // is the replayed cbXRP row switched off again; each wrong feed is an address of the recorded directory.
  it('standardProxyOfSvrEntry, EXISTING row (A119b R2-2): a row whose feed is not the entry\'s Standard proxy is refused, with that reason', () => {
    const existing = (feedFrom: (i: ApplyInput) => string) => input(i => {
      i.config = applyBatch(input()).next as RegistrationConfig
      const row = rowOf(i.config, 'cbXRP') as RegistrationRow & { batch?: string }
      Object.assign(row, { enabled: false, action: 'none', feed: feedFrom(i) })
      delete row.batch
    }, ['cbXRP'])
    // Positive control: the row WITH the Standard proxy passes the check and is switched on again.
    expect(applyBatch(existing(XRP_STD)).report.map(r => [r.symbol, r.status, r.reasons])).toEqual([['cbXRP', 'enable', []]])
    // Its SVR proxy, the Compound SVR entry's Standard proxy, and the wrapped token's own feed.
    const wrong = [XRP_SVR, (i: ApplyInput) => entry(i, 'xrp-usd-shared-svr').proxyAddress as string, CBXRP_OWN]
    for (const feed of wrong) {
      const i = existing(feed)
      expect(refusal(i, 'cbXRP')).toBe(`row feed ${feed(i)} is not the Standard proxy ${XRP_STD(i)} of directory entry "${SVR_PATH}"`)
    }
  })

  // [goal 160b, A119 S-3] An EXISTING row's feedAsset is held to the underlyingFeed exception by the batch itself (selectBatch:
  // "row feedAsset ... does not match"). A119's mutant M11 removed that check and every test stayed green (plan.ts still refused the
  // row later). The existing row here is the replayed cbXRP row switched off again (enabled false, action none, no batch label).
  it('underlyingFeed, EXISTING row (A119 S-3): a row whose feedAsset is not the exception\'s asset is refused, with that reason', () => {
    const existing = (patch: (row: RegistrationRow) => void, mutate?: (i: ApplyInput) => void) => input(i => {
      i.config = applyBatch(input()).next as RegistrationConfig
      const row = rowOf(i.config, 'cbXRP') as RegistrationRow & { batch?: string }
      Object.assign(row, { enabled: false, action: 'none' })
      delete row.batch
      patch(row)
      mutate?.(i)
    }, ['cbXRP'])
    // Positive control: the existing row WITH its feedAsset "XRP" passes the check and is switched on again.
    const ok = applyBatch(existing(() => {}))
    expect(ok.report.map(r => [r.symbol, r.status, r.reasons])).toEqual([['cbXRP', 'enable', []]])
    expect(rowOf(ok.next as RegistrationConfig, 'cbXRP').feedAsset).toBe('XRP')
    // The check: no feedAsset, another asset, or a feedAsset with no underlyingFeed exception.
    expect(refusal(existing(row => { delete row.feedAsset }), 'cbXRP')).toBe('row feedAsset undefined does not match the underlyingFeed exception (XRP)')
    expect(refusal(existing(row => { row.feedAsset = 'CBXRP' }), 'cbXRP')).toBe('row feedAsset CBXRP does not match the underlyingFeed exception (XRP)')
    expect(refusal(existing(() => {}, dropException('cbXRP', 'underlyingFeed')), 'cbXRP')).toBe('row feedAsset XRP does not match the underlyingFeed exception (undefined)')
  })
})

describe('EVERY symbol: the feed is never an address the directory lists as an SVR (secondary) proxy', () => {
  it('cbXRP: the Standard proxy listed as another entry\'s SVR proxy, or as its own entry\'s, is refused', () => {
    expect(refusal(input(i => { entry(i, 'xrp-usd-shared-svr').secondaryProxyAddress = XRP_STD(i) }), 'cbXRP'))
      .toBe(`the feed ${XRP_STD(input())} is the SVR (secondary) proxy of directory entry "xrp-usd-shared-svr": an SVR proxy is never registered`)
    expect(refusal(input(i => { entry(i, SVR_PATH).secondaryProxyAddress = XRP_STD(i) }), 'cbXRP'))
      .toBe(`the feed ${XRP_STD(input())} is the SVR (secondary) proxy of directory entry "${SVR_PATH}": an SVR proxy is never registered`)
  })

  it('VVV, with no proxy exception at all: its plain proxy listed as an SVR proxy of any entry is refused', () => {
    const vvv = entry(input(), 'vvv-usd').proxyAddress as string
    expect(refusal(input(i => { entry(i, 'aave-usd-svr').secondaryProxyAddress = vvv }), 'VVV'))
      .toBe(`the feed ${vvv} is the SVR (secondary) proxy of directory entry "aave-usd-svr": an SVR proxy is never registered`)
  })
})

describe('standardProxyOfSvrEntry: the aggregator behind the Standard proxy, read live on two RPCs', () => {
  it('as recorded: both RPCs, both proxies, one aggregator; its code holds the SVR proxy once and the Standard proxy never', () => {
    const i = input()
    const readings = aggReadings(i)
    expect(readings).toHaveLength(2)
    expect(new Set(readings.map(r => JSON.stringify(r))).size).toBe(1)
    expect(readings[0].aggregator).toBe(readings[0].secondaryAggregator)
    expect(keccak256(theCode(i) as `0x${string}`)).toBe(readings[0].codeHash)
    // POSITIVE control (the read works on this aggregator) and the check itself (the row's proxy is not its SVR proxy).
    expect(pushWordCount(theCode(i), XRP_SVR(i))).toBe(1)
    expect(pushWordCount(theCode(i), XRP_STD(i))).toBe(0)
    expect(refusal(i, 'cbXRP')).toBe('')
  })

  it('an aggregator that holds the row\'s proxy as its SVR proxy is refused (and the positive control then fails too)', () => {
    const i = input()
    const swapped = theCode(i).toLowerCase().replace(word(XRP_SVR(i)), word(XRP_STD(i)))
    expect(refusal(input(x => withCode(x, swapped)), 'cbXRP')).toBe([
      `SVR entry aggregator: ${aggReadings(i)[0].aggregator} holds the row's proxy ${XRP_STD(i)} as an immutable address (1 PUSH32): it may be its SVR proxy`,
      `SVR entry aggregator: positive control failed: ${aggReadings(i)[0].aggregator} holds the SVR proxy ${XRP_SVR(i)} 0 time(s) as an immutable address (need exactly 1), so its SVR proxy cannot be read this way`,
    ].join(' | '))
  })

  it('positive control: code that holds the SVR proxy twice, or not at all, cannot be read and is refused', () => {
    const i = input()
    const agg = aggReadings(i)[0].aggregator
    const twice = `${theCode(i)}7f${word(XRP_SVR(i))}`
    expect(refusal(input(x => withCode(x, twice)), 'cbXRP')).toBe(`SVR entry aggregator: positive control failed: ${agg} holds the SVR proxy ${XRP_SVR(i)} 2 time(s) as an immutable address (need exactly 1), so its SVR proxy cannot be read this way`)
    const none = theCode(i).toLowerCase().replace(word(XRP_SVR(i)), '00'.repeat(32))
    expect(refusal(input(x => withCode(x, none)), 'cbXRP')).toBe(`SVR entry aggregator: positive control failed: ${agg} holds the SVR proxy ${XRP_SVR(i)} 0 time(s) as an immutable address (need exactly 1), so its SVR proxy cannot be read this way`)
  })

  it('the two proxies over two aggregators, two RPCs that disagree, one reading, or a failed read: refused', () => {
    const vvv = (i: ApplyInput) => entry(i, 'vvv-usd').proxyAddress as string
    const i = input()
    const agg = aggReadings(i)[0].aggregator
    expect(refusal(input(x => { for (const r of aggReadings(x)) r.secondaryAggregator = vvv(x) }), 'cbXRP'))
      .toBe(`SVR entry aggregator: ${XRP_STD(i)} reads aggregator ${agg}, the SVR proxy ${XRP_SVR(i)} reads ${vvv(i)}: not one aggregator`)
    expect(refusal(input(x => { aggReadings(x)[1].aggregator = vvv(x) }), 'cbXRP'))
      .toBe('SVR entry aggregator: RPCs disagree on the aggregator, the SVR proxy\'s aggregator or the code hash')
    expect(refusal(input(x => { aggReadings(x).pop() }), 'cbXRP')).toBe('SVR entry aggregator: 1 RPC reading(s) (need 2)')
    expect(refusal(input(x => { (x.live.aggregators as Record<string, unknown[]>)[XRP_STD(x).toLowerCase()][1] = { error: 'timeout' } }), 'cbXRP'))
      .toBe('SVR entry aggregator: RPC 2 read failed: timeout')
    expect(refusal(input(x => { delete x.live.aggregators }), 'cbXRP')).toBe('SVR entry aggregator: 0 RPC reading(s) (need 2)')
  })

  it('code that was not recorded, or that does not hash to what the RPCs returned, is refused', () => {
    const i = input()
    const hash = aggReadings(i)[0].codeHash
    expect(refusal(input(x => { x.live.codes = {} }), 'cbXRP')).toBe(`SVR entry aggregator: no recorded code for hash ${hash}`)
    expect(refusal(input(x => { (x.live.codes as Record<string, string>)[hash] = `${theCode(x)}00` }), 'cbXRP')).toBe(`SVR entry aggregator: the recorded code does not hash to ${hash}`)
  })
})

describe('pushWordCount: PUSH32 instructions that push an address as a word, found by walking the opcodes', () => {
  const a = XRP_STD(input()) // any address does; this one comes from the fixture (no hand-typed hex)
  it('counts a PUSH32 of the word, case and 0x ignored', () => {
    expect(pushWordCount(`0x7f${word(a)}`, a)).toBe(1)
    expect(pushWordCount(`7f${word(a).toUpperCase()}7f${word(a)}`, a)).toBe(2)
    expect(pushWordCount(`0x7f${'00'.repeat(32)}7f${word(a)}`, a)).toBe(1)
  })
  it('never reads PUSH data or an odd nibble as an instruction (a substring search would count these)', () => {
    expect(pushWordCount(`0x60${'7f'}${word(a)}`, a)).toBe(0) // PUSH1 takes the 0x7f byte as its data
    expect(pushWordCount(`0x0${'7f'}${word(a)}0`, a)).toBe(0) // the word starts at an odd nibble
    expect(pushWordCount(`0x7e${word(a)}00`, a)).toBe(0) // PUSH31, not PUSH32
  })
  it('code that is not hex counts nothing', () => {
    expect(pushWordCount('0x7g', a)).toBe(0)
    expect(pushWordCount('0x7', a)).toBe(0)
  })
})

describe('the exceptions list itself', () => {
  const problems = (mutate: (i: ApplyInput) => void) => {
    const i = input(mutate)
    const { next, report } = applyBatch(i)
    expect(next).toBeNull()
    expect(report.every(r => r.status === 'refused')).toBe(true)
    return exceptionListProblems(i.config)
  }

  it('an entry no row uses fails the tool (no dead exceptions)', () => {
    const i = input(undefined, ['VVV'])
    const { next, report } = applyBatch(i)
    expect(next).toBeNull()
    expect(report[0].reasons).toEqual([
      'exception underlyingFeed for cbXRP on chain 8453: no row uses it (dead)',
      'exception standardProxyOfSvrEntry for cbXRP on chain 8453: no row uses it (dead)',
    ])
  })

  it('an entry whose row does not show its effect fails the tool', () => {
    const i = input(x => { exceptions(x).push({ ...exceptionOf(x, 'VVV', 'category'), symbol: 'MORPHO', token: rowOf(x.config, 'MORPHO').token, value: 'high' }) })
    expect(applyBatch(i).report[0].reasons).toEqual(['exception category for MORPHO on chain 8453: the row does not use it (dead)'])
  })

  // [goal 160b, A119 S-4; runbook §9 "When the directory drops or renames a field an exception names"] A LATER batch on Base reads
  // the live directory again. cbXRP's row is already enabled (the replayed config); the later batch names VVV only (its row taken
  // out, so it would be created again). If the directory no longer has the named entry under that path with an SVR proxy and the
  // row's feed as its Standard proxy, the exception reads as dead and the WHOLE batch is refused, naming it: nothing is written.
  it('a later batch after the directory renames the entry, drops its SVR proxy or moves its Standard proxy: refused whole (fails closed)', () => {
    const DEAD = 'exception standardProxyOfSvrEntry for cbXRP on chain 8453: the row does not use it (dead)'
    const later = (mutate?: (i: ApplyInput) => void) => input(i => {
      i.config = applyBatch(input()).next as RegistrationConfig
      baseRows(i.config).splice(baseRows(i.config).findIndex(r => r.symbol === 'VVV'), 1)
      mutate?.(i)
    }, ['VVV'])
    // Positive control: the directory as recorded; the later batch creates VVV and cbXRP's exception is alive.
    const ok = applyBatch(later())
    expect(ok.report.map(r => [r.symbol, r.status, r.reasons])).toEqual([['VVV', 'create', []]])
    expect(ok.next).not.toBeNull()
    // Each directory change: VVV is refused with the dead exception as its only reason, and no config is produced.
    const deadOnly = (mutate: (i: ApplyInput) => void) => {
      const { next, report } = applyBatch(later(mutate))
      expect(next).toBeNull()
      return report.map(r => [r.symbol, r.status, r.reasons])
    }
    expect(deadOnly(i => { entry(i, SVR_PATH).path = 'xrp-usd-shared-svr-3' })).toEqual([['VVV', 'refused', [DEAD]]])
    expect(deadOnly(i => { delete entry(i, SVR_PATH).secondaryProxyAddress })).toEqual([['VVV', 'refused', [DEAD]]])
    expect(deadOnly(i => { entry(i, SVR_PATH).proxyAddress = entry(i, 'vvv-usd').proxyAddress })).toEqual([['VVV', 'refused', [DEAD]]])
  })

  it('THE OLD KIND ensSecondaryProxy IS REFUSED AS UNKNOWN: in round 1\'s own form, and as any entry', () => {
    expect(problems(i => { Object.assign(exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry'), { kind: 'ensSecondaryProxy', value: 'xrp-usd' }) }))
      .toEqual(['exception 4 (cbXRP ensSecondaryProxy): kind must be one of category, underlyingFeed, feedDecimals, standardProxyOfSvrEntry'])
  })

  it.each([
    ['decidedBy is not the owner', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').decidedBy = 'architect' }, 'exception 4 (cbXRP standardProxyOfSvrEntry): decidedBy must be "owner"'],
    ['no reason', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').reason = ' ' }, 'exception 4 (cbXRP standardProxyOfSvrEntry): reason is empty'],
    ['a bad date', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').decidedOn = '09/12/2026' }, 'exception 4 (cbXRP standardProxyOfSvrEntry): decidedOn is not YYYY-MM-DD'],
    ['an unknown kind', (i: ApplyInput) => { (exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry') as { kind: string }).kind = 'svrProxy' }, 'exception 4 (cbXRP svrProxy): kind must be one of category, underlyingFeed, feedDecimals, standardProxyOfSvrEntry'],
    ['an extra key', (i: ApplyInput) => { Object.assign(exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry'), { feed: '0x' }) }, 'exception 4 (cbXRP standardProxyOfSvrEntry): keys must be exactly chain, symbol, token, kind, value, reason, decidedBy, decidedOn, in that order'],
    ['a token not in EIP-55', (i: ApplyInput) => { const e = exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry'); e.token = e.token.toLowerCase() }, 'exception 4 (cbXRP standardProxyOfSvrEntry): token is not an EIP-55 address'],
    ['a chain the config does not have', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').chain = 1 }, 'exception 4 (cbXRP standardProxyOfSvrEntry): chain 1 has no rows in the config'],
    ['a category that needs no exception', (i: ApplyInput) => { exceptionOf(i, 'VVV', 'category').value = 'low' }, 'exception 1 (VVV category): value must be a category other than low or medium'],
    ['feedDecimals other than 18', (i: ApplyInput) => { exceptionOf(i, 'VVV', 'feedDecimals').value = 6 }, 'exception 2 (VVV feedDecimals): value must be 18 (the executor accepts 8 or 18, and 8 needs no exception)'],
    ['an underlyingFeed that is not "ASSET / USD"', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'underlyingFeed').value = 'XRP/USD' }, 'exception 3 (cbXRP underlyingFeed): value must be "ASSET / USD" with ASSET other than the symbol'],
    ['a value that is not a directory path', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').value = 'XRP / USD' }, 'exception 4 (cbXRP standardProxyOfSvrEntry): value must be a directory entry path (lowercase words joined by hyphens)'],
    ['a path with an empty word', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry').value = 'xrp--usd' }, 'exception 4 (cbXRP standardProxyOfSvrEntry): value must be a directory entry path (lowercase words joined by hyphens)'],
    ['the same kind twice for one symbol', (i: ApplyInput) => { exceptions(i).push({ ...exceptionOf(i, 'cbXRP', 'standardProxyOfSvrEntry') }) }, 'exception 5 (cbXRP standardProxyOfSvrEntry): a second entry of this kind for cbXRP on chain 8453'],
    ['two tokens for one symbol', (i: ApplyInput) => { exceptionOf(i, 'VVV', 'feedDecimals').token = token(i, 'SOL').address }, 'exception 2 (VVV feedDecimals): names another token than exception 1 for VVV on chain 8453'],
  ])('%s', (_label, mutate, expected) => {
    expect(problems(mutate)).toContain(expected)
  })

  it('a list that is not a list', () => {
    expect(problems(i => { (i.config as { exceptions: unknown }).exceptions = {} })).toEqual(['exceptions is not a list'])
  })
})

describe('rowExceptionProblems: what lib.ts / plan.ts require of an enabled batch row', () => {
  const after = applyBatch(input()).next as RegistrationConfig
  const noExceptions = { ...after, exceptions: [] }

  it('the two rows need their exceptions; every other enabled row needs none', () => {
    for (const s of BATCH) expect(rowExceptionProblems(rowOf(after, s), 8453, after), s).toEqual([])
    expect(rowExceptionProblems(rowOf(after, 'VVV'), 8453, noExceptions)).toEqual(['tier "new" is not low or medium and no category exception names it', 'feed decimals 18 is not 8 and no feedDecimals exception names it'])
    expect(rowExceptionProblems(rowOf(after, 'cbXRP'), 8453, noExceptions)).toEqual(['feedAsset "XRP" without an underlyingFeed exception "XRP / USD"'])
    for (const r of baseRows(after).filter(x => x.enabled && !BATCH.includes(x.symbol))) expect(rowExceptionProblems(r, 8453, noExceptions), r.symbol).toEqual([])
  })

  it('an exception counts only for its chain and token', () => {
    expect(rowExceptionProblems(rowOf(after, 'VVV'), 42161, after)).toHaveLength(2)
    expect(rowExceptionProblems({ ...rowOf(after, 'VVV'), token: rowOf(after, 'cbXRP').token }, 8453, after)).toHaveLength(2)
  })
})
