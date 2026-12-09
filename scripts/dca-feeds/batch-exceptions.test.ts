/**
 * [feat/dca-feed-batch-2026-12] Named exceptions of the monthly batch (goal 160, owner decision 2026-12-09), on RECORDED fixtures:
 * no network, no clock.
 *
 * __fixtures__/exceptions-2026-12/ was recorded 2026-12-09 (block 68196919 on both RPCs) from the sources batch.ts reads:
 *   config.before.json   src/config/dca-feed-registrations.json at origin/main 6b48d036 plus the owner's five exceptions
 *   directory.base.json  12 entries of Chainlink's Base directory (VVV, CBXRP, XRP, SOL, ETH, AAVE, LINK, JITOSOL)
 *   catalog.base.json    7 tokens of src/config/generated/token-catalog.8453.json
 *   live.base.json       description() / decimals() / latestRoundData() of the four feeds on two RPCs + token decimals()
 * Every address in a test comes from a fixture; a refusal is provoked by mutating a copy of one.
 *
 * The rule under test: an exception exists only as a named entry of the config's `exceptions` list, applies to ONE symbol on ONE
 * chain, must name the row's token, must be used by a row, and without it every rule is exactly as strict as before.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  applyBatch, exceptionListProblems, rowExceptionProblems,
  type ApplyInput, type RegistrationConfig, type RegistrationRow, type DirectoryEntry, type CatalogToken,
  type LiveReadings, type FeedReading, type FeedException,
} from './batch-lib'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const fx = <T>(name: string): T => JSON.parse(read(`./__fixtures__/exceptions-2026-12/${name}`)) as T
const BEFORE_TEXT = read('./__fixtures__/exceptions-2026-12/config.before.json')
const BATCH = ['VVV', 'cbXRP', 'SOL']
const BASE = '8453'

function input(mutate?: (i: ApplyInput) => void, symbols: string[] = BATCH): ApplyInput {
  const i: ApplyInput = {
    config: JSON.parse(BEFORE_TEXT) as RegistrationConfig, chainId: 8453, symbols, batch: '2026-12', date: '2026-12-09',
    directory: fx<DirectoryEntry[]>('directory.base.json'), catalog: fx<CatalogToken[]>('catalog.base.json'),
    live: fx<LiveReadings>('live.base.json'),
  }
  mutate?.(i)
  return i
}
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
const XRP_ENS = (i: ApplyInput) => entry(i, 'xrp-usd-shared-svr-2').secondaryProxyAddress as string
const SOL_ENS = (i: ApplyInput) => entry(i, 'sol-usd-shared-svr-2').secondaryProxyAddress as string
const CBXRP_OWN = (i: ApplyInput) => entry(i, 'cbxrp-usd').proxyAddress as string

describe('the owner\'s five exceptions, as recorded', () => {
  it('are well formed, one symbol on one chain each, decided by the owner, each with its reason', () => {
    const i = input()
    expect(exceptionListProblems(i.config)).toEqual([])
    expect(exceptions(i).map(e => `${e.chain} ${e.symbol} ${e.kind}=${e.value}`)).toEqual([
      '8453 VVV category=new', '8453 VVV feedDecimals=18', '8453 cbXRP underlyingFeed=XRP / USD',
      '8453 cbXRP ensSecondaryProxy=xrp-usd', '8453 SOL ensSecondaryProxy=sol-usd'])
    for (const e of exceptions(i)) {
      expect(e.token, e.symbol).toBe(token(i, e.symbol).address)
      expect(e).toMatchObject({ decidedBy: 'owner', decidedOn: '2026-12-09' })
      expect(e.reason.length, `${e.symbol} ${e.kind}`).toBeGreaterThan(40)
    }
  })
})

describe('applyBatch: batch 2026-12 with the exceptions', () => {
  const before = JSON.parse(BEFORE_TEXT) as RegistrationConfig
  const { next, report } = applyBatch(input())
  const after = next as RegistrationConfig

  it('creates exactly the three rows and reports the exceptions each one used', () => {
    expect(next).not.toBeNull()
    expect(report.map(r => `${r.symbol}:${r.status}:${(r.exceptions ?? []).join(',')}`)).toEqual([
      'VVV:create:category=new,feedDecimals=18', 'cbXRP:create:underlyingFeed=XRP / USD,ensSecondaryProxy=xrp-usd',
      'SOL:create:ensSecondaryProxy=sol-usd'])
    expect(baseRows(after)).toHaveLength(baseRows(before).length + 3)
    expect(baseRows(after).slice(-3).map(r => r.symbol)).toEqual(BATCH)
  })

  it('VVV: the plain vvv-usd proxy, category "new", 18-decimal feed stored as such', () => {
    const i = input()
    expect(rowOf(after, 'VVV')).toEqual({
      symbol: 'VVV', token: token(i, 'VVV').address, feed: entry(i, 'vvv-usd').proxyAddress, description: 'VVV / USD', decimals: 18,
      tokenDecimals: 18, heartbeat: 86400, maxStaleness: 90000, tier: 'new', phase: 2, enabled: true, action: 'register',
      source: 'chainlink-directory 2026-12-09', batch: '2026-12',
    })
  })

  it('cbXRP: the XRP / USD feed at the ENS proxy xrp-usd, carrying feedAsset "XRP" as its last key', () => {
    const i = input()
    const r = rowOf(after, 'cbXRP')
    expect(r).toEqual({
      symbol: 'cbXRP', token: token(i, 'cbXRP').address, feed: XRP_ENS(i), description: 'XRP / USD', decimals: 8,
      tokenDecimals: 6, heartbeat: 86400, maxStaleness: 90000, tier: 'low', phase: 2, enabled: true, action: 'register',
      source: 'chainlink-directory 2026-12-09', batch: '2026-12', feedAsset: 'XRP',
    })
    expect(Object.keys(r).at(-1)).toBe('feedAsset')
    expect(entry(i, 'xrp-usd-shared-svr-2').secondaryProxyEns).toBe('xrp-usd')
  })

  it('SOL: the SOL / USD feed at the ENS proxy sol-usd', () => {
    const i = input()
    expect(rowOf(after, 'SOL')).toEqual({
      symbol: 'SOL', token: token(i, 'SOL').address, feed: SOL_ENS(i), description: 'SOL / USD', decimals: 8,
      tokenDecimals: 9, heartbeat: 86400, maxStaleness: 90000, tier: 'low', phase: 2, enabled: true, action: 'register',
      source: 'chainlink-directory 2026-12-09', batch: '2026-12',
    })
  })

  it('never takes a Compound SVR proxy, an SVR proxy of the Shared SVR entry, or the wrapped token\'s own feed', () => {
    const i = input()
    const never = ['xrp-usd-shared-svr', 'sol-usd-shared-svr', 'xrp-usd-shared-svr-2', 'sol-usd-shared-svr-2'].map(p => entry(i, p).proxyAddress)
    never.push(entry(i, 'xrp-usd-shared-svr').secondaryProxyAddress, entry(i, 'sol-usd-shared-svr').secondaryProxyAddress, CBXRP_OWN(i))
    expect(entry(i, 'xrp-usd-shared-svr').svrDisplayLabel).toBe('Compound SVR')
    for (const s of BATCH) expect(never, s).not.toContain(rowOf(after, s).feed)
  })

  it('leaves every other row, all of Arbitrum and the exceptions list byte-identical', () => {
    for (const r of baseRows(before)) expect(JSON.stringify(rowOf(after, r.symbol)), r.symbol).toBe(JSON.stringify(r))
    expect(JSON.stringify(after.chains['42161'])).toBe(JSON.stringify(before.chains['42161']))
    expect(JSON.stringify(after.exceptions)).toBe(JSON.stringify(before.exceptions))
    expect(Object.keys(after)).toEqual(Object.keys(before))
  })

  it('a second run refuses all three as already enabled', () => {
    const again = applyBatch(input(i => { i.config = after }))
    expect(again.next).toBeNull()
    expect(again.report.map(r => r.reasons.join())).toEqual(['already enabled', 'already enabled', 'already enabled'])
  })
})

describe('WITHOUT an exception every rule is exactly as strict as before', () => {
  it('the list empty: three refusals, each naming its rule', () => {
    const i = input(x => { x.config.exceptions = [] })
    const { next, report } = applyBatch(i)
    expect(next).toBeNull()
    expect(Object.fromEntries(report.map(r => [r.symbol, r.reasons]))).toEqual({
      VVV: ['directory category "new" is not low or medium', 'directory feed decimals 18 is not 8 (a feedDecimals exception is needed)'],
      cbXRP: ['the directory has no "cbXRP / USD" feed on this chain'],
      SOL: ['"SOL / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)'],
    })
  })

  it('the list absent (as in every config before this batch) is the same as empty', () => {
    const i = input(x => { delete x.config.exceptions })
    expect(applyBatch(i).report.map(r => r.status)).toEqual(['refused', 'refused', 'refused'])
    expect(exceptionListProblems(i.config)).toEqual([])
  })

  it('each exception lifts only its own rule', () => {
    expect(refusal(input(dropException('VVV', 'category')), 'VVV')).toBe('directory category "new" is not low or medium')
    expect(refusal(input(dropException('VVV', 'feedDecimals')), 'VVV')).toBe('directory feed decimals 18 is not 8 (a feedDecimals exception is needed)')
    expect(refusal(input(dropException('cbXRP', 'ensSecondaryProxy')), 'cbXRP')).toBe('"XRP / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)')
    expect(refusal(input(dropException('cbXRP', 'underlyingFeed')), 'cbXRP')).toContain('ensSecondaryProxy "xrp-usd" is not the canonical ENS name "cbxrp-usd" of "cbXRP / USD"')
  })

  it('an exception applies to its chain only: moved to Arbitrum, SOL on Base is refused as before', () => {
    expect(refusal(input(i => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').chain = 42161 }), 'SOL'))
      .toBe('"SOL / USD": 0 plain proxies among 2 directory entries (need exactly 1; SVR and secondary proxies never qualify)')
  })

  it('an exception applies to its symbol only: uSOL (a different token) gains nothing from SOL\'s', () => {
    expect(refusal(input(undefined, ['uSOL']), 'uSOL')).toBe('the directory has no "uSOL / USD" feed on this chain')
  })
})

describe('an exception is refused when it does not fit the row', () => {
  it('its token is not the row\'s token', () => {
    const i = input(x => { exceptionOf(x, 'SOL', 'ensSecondaryProxy').token = token(x, 'uSOL').address })
    expect(refusal(i, 'SOL')).toBe(`exception ensSecondaryProxy names token ${token(i, 'uSOL').address}, the row's token is ${token(i, 'SOL').address}`)
  })

  it('category: the directory category is not the one the exception names', () => {
    expect(refusal(input(i => { exceptionOf(i, 'VVV', 'category').value = 'deprecating' }), 'VVV')).toBe('category exception "deprecating" does not match the directory category "new"')
    expect(refusal(input(i => { entry(i, 'vvv-usd').feedCategory = 'medium' }), 'VVV')).toBe('category exception "new" does not match the directory category "medium"')
  })

  it('feedDecimals: the feed is an 8-decimal one after all', () => {
    expect(refusal(input(i => { entry(i, 'vvv-usd').decimals = 8 }), 'VVV')).toBe('feedDecimals exception 18 does not match the directory decimals 8')
    expect(refusal(input(i => { setBoth(i, entry(i, 'vvv-usd').proxyAddress as string, { decimals: 8 }) }), 'VVV')).toBe('feed decimals 8 != 18')
  })

  it('ensSecondaryProxy: not the canonical ENS name, two entries carrying it, or a pair that HAS a plain proxy', () => {
    expect(refusal(input(i => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').value = 'eth-usd' }), 'SOL')).toBe('ensSecondaryProxy "eth-usd" is not the canonical ENS name "sol-usd" of "SOL / USD"')
    expect(refusal(input(i => { i.directory = [...i.directory, { ...entry(i, 'sol-usd-shared-svr-2'), path: 'sol-usd-shared-svr-3' }] }), 'SOL'))
      .toBe('"SOL / USD": 2 directory entries carry secondaryProxyEns "sol-usd" (need exactly 1)')
    expect(refusal(input(i => { entry(i, 'sol-usd-shared-svr-2').docs = { ...entry(i, 'sol-usd-shared-svr-2').docs, hidden: true } }), 'SOL'))
      .toBe('"SOL / USD": 0 directory entries carry secondaryProxyEns "sol-usd" (need exactly 1)')
    // AAVE / USD has a plain proxy: an ensSecondaryProxy exception for it is not needed and is refused.
    const aave = (i: ApplyInput) => {
      baseRows(i.config).splice(baseRows(i.config).findIndex(r => r.symbol === 'AAVE'), 1)
      exceptions(i).push({ ...exceptionOf(i, 'SOL', 'ensSecondaryProxy'), symbol: 'AAVE', token: token(i, 'AAVE').address, value: 'aave-usd' })
    }
    expect(refusal(input(aave, [...BATCH, 'AAVE']), 'AAVE')).toBe('"AAVE / USD" has 1 plain proxy: the ensSecondaryProxy exception is not needed')
  })

  it('underlyingFeed: naming another asset than the ENS exception of the same symbol', () => {
    expect(refusal(input(i => { exceptionOf(i, 'cbXRP', 'underlyingFeed').value = 'SOL / USD' }), 'cbXRP')).toContain('ensSecondaryProxy "xrp-usd" is not the canonical ENS name "sol-usd" of "SOL / USD"')
  })
})

describe('underlyingFeed: the wrapped token\'s own feed must exist and agree within 2 % at run time', () => {
  const at = (xrp: string, own: string) => refusal(input(i => { setBoth(i, XRP_ENS(i), { answer: xrp }); setBoth(i, CBXRP_OWN(i), { answer: own }) }), 'cbXRP')

  it('the recorded answers agree (0.22 %) and the own feed is read only for the comparison', () => {
    const i = input()
    const xrp = Number(feedReadings(i, XRP_ENS(i))[0].answer), own = Number(feedReadings(i, CBXRP_OWN(i))[0].answer)
    expect(Math.abs(xrp - own) / xrp).toBeLessThan(0.0025)
    expect(refusal(i, 'cbXRP')).toBe('')
    expect(entry(i, 'cbxrp-usd').feedCategory).toBe('high')
  })

  it('2 % apart passes, a unit more is refused, either side', () => {
    expect(at('100000000', '102000000')).toBe('')
    expect(at('100000000', '98000000')).toBe('')
    expect(at('100000000', '102000001')).toBe('underlyingFeed: XRP / USD 1.00000000 and CBXRP / USD 1.02000001 are more than 2 % apart')
    expect(at('100000000', '97999999')).toBe('underlyingFeed: XRP / USD 1.00000000 and CBXRP / USD 0.97999999 are more than 2 % apart')
  })

  it('no own feed in the directory, or an own feed that fails its live checks', () => {
    expect(refusal(input(i => { i.directory = i.directory.filter(e => e.path !== 'cbxrp-usd') }), 'cbXRP'))
      .toBe('underlyingFeed: 0 plain directory feeds price the wrapped token cbXRP itself (need exactly 1 to compare)')
    expect(refusal(input(i => { feedReadings(i, CBXRP_OWN(i))[1].answer = '1' }), 'cbXRP')).toBe('own feed CBXRP / USD: RPCs disagree on the feed (description, decimals, answer or updatedAt)')
    expect(refusal(input(i => { delete i.live.feeds[CBXRP_OWN(i).toLowerCase()] }), 'cbXRP')).toBe('own feed CBXRP / USD: 0 RPC reading(s) of the feed (need 2)')
    expect(refusal(input(i => { setBoth(i, CBXRP_OWN(i), { updatedAt: i.live.now - 172801 }) }), 'cbXRP')).toBe('own feed CBXRP / USD: age 172801s > 2x heartbeat 86400s')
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
      'exception ensSecondaryProxy for cbXRP on chain 8453: no row uses it (dead)',
      'exception ensSecondaryProxy for SOL on chain 8453: no row uses it (dead)',
    ])
  })

  it('an entry whose row does not show its effect fails the tool', () => {
    const i = input(x => { exceptions(x).push({ ...exceptionOf(x, 'VVV', 'category'), symbol: 'MORPHO', token: rowOf(x.config, 'MORPHO').token, value: 'high' }) })
    expect(applyBatch(i).report[0].reasons).toEqual(['exception category for MORPHO on chain 8453: the row does not use it (dead)'])
  })

  it.each([
    ['decidedBy is not the owner', (i: ApplyInput) => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').decidedBy = 'architect' }, 'exception 5 (SOL ensSecondaryProxy): decidedBy must be "owner"'],
    ['no reason', (i: ApplyInput) => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').reason = ' ' }, 'exception 5 (SOL ensSecondaryProxy): reason is empty'],
    ['a bad date', (i: ApplyInput) => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').decidedOn = '09/12/2026' }, 'exception 5 (SOL ensSecondaryProxy): decidedOn is not YYYY-MM-DD'],
    ['an unknown kind', (i: ApplyInput) => { (exceptionOf(i, 'SOL', 'ensSecondaryProxy') as { kind: string }).kind = 'svrProxy' }, 'exception 5 (SOL svrProxy): kind must be one of category, underlyingFeed, feedDecimals, ensSecondaryProxy'],
    ['an extra key', (i: ApplyInput) => { Object.assign(exceptionOf(i, 'SOL', 'ensSecondaryProxy'), { feed: '0x' }) }, 'exception 5 (SOL ensSecondaryProxy): keys must be exactly chain, symbol, token, kind, value, reason, decidedBy, decidedOn, in that order'],
    ['a token not in EIP-55', (i: ApplyInput) => { const e = exceptionOf(i, 'SOL', 'ensSecondaryProxy'); e.token = e.token.toLowerCase() }, 'exception 5 (SOL ensSecondaryProxy): token is not an EIP-55 address'],
    ['a chain the config does not have', (i: ApplyInput) => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').chain = 1 }, 'exception 5 (SOL ensSecondaryProxy): chain 1 has no rows in the config'],
    ['a category that needs no exception', (i: ApplyInput) => { exceptionOf(i, 'VVV', 'category').value = 'low' }, 'exception 1 (VVV category): value must be a category other than low or medium'],
    ['feedDecimals other than 18', (i: ApplyInput) => { exceptionOf(i, 'VVV', 'feedDecimals').value = 6 }, 'exception 2 (VVV feedDecimals): value must be 18 (the executor accepts 8 or 18, and 8 needs no exception)'],
    ['an underlyingFeed that is not "ASSET / USD"', (i: ApplyInput) => { exceptionOf(i, 'cbXRP', 'underlyingFeed').value = 'XRP/USD' }, 'exception 3 (cbXRP underlyingFeed): value must be "ASSET / USD" with ASSET other than the symbol'],
    ['an ENS name that is not "asset-usd"', (i: ApplyInput) => { exceptionOf(i, 'SOL', 'ensSecondaryProxy').value = 'SOL-USD' }, 'exception 5 (SOL ensSecondaryProxy): value must be a lowercase "asset-usd" ENS name'],
    ['the same kind twice for one symbol', (i: ApplyInput) => { exceptions(i).push({ ...exceptionOf(i, 'SOL', 'ensSecondaryProxy') }) }, 'exception 6 (SOL ensSecondaryProxy): a second entry of this kind for SOL on chain 8453'],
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

  it('the three rows need their exceptions; every other enabled row needs none', () => {
    for (const s of BATCH) expect(rowExceptionProblems(rowOf(after, s), 8453, after), s).toEqual([])
    expect(rowExceptionProblems(rowOf(after, 'VVV'), 8453, noExceptions)).toEqual(['tier "new" is not low or medium and no category exception names it', 'feed decimals 18 is not 8 and no feedDecimals exception names it'])
    expect(rowExceptionProblems(rowOf(after, 'cbXRP'), 8453, noExceptions)).toEqual(['feedAsset "XRP" without an underlyingFeed exception "XRP / USD"'])
    for (const r of baseRows(after).filter(x => x.enabled && !BATCH.includes(x.symbol))) expect(rowExceptionProblems(r, 8453, noExceptions), r.symbol).toEqual([])
  })

  it('an exception counts only for its chain and token', () => {
    expect(rowExceptionProblems(rowOf(after, 'VVV'), 42161, after)).toHaveLength(2)
    expect(rowExceptionProblems({ ...rowOf(after, 'VVV'), token: rowOf(after, 'SOL').token }, 8453, after)).toHaveLength(2)
  })
})
