/**
 * [goal 145] The heartbeat check on a recorded slice of Chainlink's directory (read 2026-12-04; no network).
 * The first test is the claim itself: every feed the app reads has the heartbeat Chainlink publishes for it recorded, except
 * the one feed Chainlink does not list (mainnet PEPE/USD), which falls under the 60 min rule.
 */
import { describe, it, expect } from 'vitest'
import fixture from './__fixtures__/directory-2026-12-04.json'
import registrations from '../../src/config/dca-feed-registrations.json'
import { getSupportedChainIds } from '@/lib/chains/registry'
import { listRecordedHeartbeatFeeds, getFeedStalenessSec } from '@/lib/chains/chainlink-feeds'
import { CHAINLINK_MAX_STALENESS_SEC } from '@/lib/constants'
import {
  collectConfiguredFeeds,
  compareHeartbeats,
  failures,
  heartbeatDirectoryUrl,
  renderReport,
  NOT_READ,
  safeDirectoryText,
  type DirectoryEntry,
} from './lib'

const DIRS = fixture.directories as unknown as Record<string, DirectoryEntry[]>
const directories = (): Record<number, DirectoryEntry[]> =>
  Object.fromEntries(Object.entries(DIRS).map(([c, l]) => [Number(c), l.map((e) => ({ ...e }))]))

const PEPE = '0x02de28ab3c28a5b1e8236b1069a211b7494f0f35'
const BASE_ETH_USD = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70'
const MAINNET_USDC_USD = '0x8fffffd4afb6115b954bd326cbe7b4ba576818f6'
const BASE_USDC_USD_SVR = '0x458138fc0d67027e9a6778ef40a6ffc318c69061'
// [feat/dca-feed-batch-2026-12] The batch 2026-12 rows, read from the config (no address typed here).
const BATCH_2026_12 = registrations.chains['8453'].rows.filter((r) => (r as { batch?: string }).batch === '2026-12')
const feedOfRow = (symbol: string) => BATCH_2026_12.find((r) => r.symbol === symbol)!.feed.toLowerCase()

describe('recorded heartbeats = published heartbeats [goal 145]', () => {
  it('every feed the app reads on the three chains: recorded = published, or not in the directory (PEPE only)', () => {
    const rows = compareHeartbeats(collectConfiguredFeeds(), directories())
    expect(new Set(rows.map((r) => r.chainId))).toEqual(new Set([1, 8453, 42161]))
    // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): 65 FEEDS WAS, NOW 67; 64 OK WAS, NOW 66 (Base VVV, cbXRP).
    // CHANGED EXPECTATION (goal 160b): ROUND 1 (8e4fa86d) HAD 68 FEEDS AND 67 OK WITH SOL; SOL LEFT THE BATCH.
    expect(rows).toHaveLength(67)
    expect(failures(rows)).toEqual([])
    expect(rows.filter((r) => r.status === 'not-in-directory').map((r) => r.feed.toLowerCase())).toEqual([PEPE])
    expect(rows.filter((r) => r.status === 'ok')).toHaveLength(66)
    // One recorded heartbeat no price path reads: Base USDC/USD `usdc-usd-svr` (the feed the Base OrderExecutor registers on
    // chain). It is checked against the directory all the same.
    expect(rows.filter((r) => r.usedFor.includes(NOT_READ)).map((r) => [r.chainId, r.feed, r.directoryPath, r.status]))
      .toEqual([[8453, BASE_USDC_USD_SVR, 'usdc-usd-svr', 'ok']])
    // The one proxy the directory lists only through its aggregator.
    const eth = rows.find((r) => r.feed.toLowerCase() === BASE_ETH_USD)!
    expect(eth).toMatchObject({ matchedBy: 'aggregator', directoryPath: 'eth-usd-shared-svr-2', published: 1200, recorded: 1200 })
    expect(rows.filter((r) => r.matchedBy === 'aggregator')).toHaveLength(1)
    // [goal 160b] cbXRP registers the Standard proxy (proxyAddress) of the "Shared SVR" XRP / USD entry: matched by proxy, like
    // VVV's plain proxy. CHANGED EXPECTATION: ROUND 1 MATCHED cbXRP AND SOL AS 'secondary' (THEIR ROWS HELD THE SVR PROXY); THAT
    // MATCH IS GONE (lib.ts IS main's AGAIN) AND NO ROW IS MATCHED ANY WAY BUT BY PROXY OR BY AGGREGATOR.
    expect(rows.find((r) => r.feed.toLowerCase() === feedOfRow('cbXRP'))).toMatchObject({ matchedBy: 'proxy', directoryPath: 'xrp-usd-shared-svr-2', published: 86400, recorded: 86400, status: 'ok' })
    expect(rows.find((r) => r.feed.toLowerCase() === feedOfRow('VVV'))).toMatchObject({ matchedBy: 'proxy', directoryPath: 'vvv-usd', published: 86400, status: 'ok' })
    expect(new Set(rows.map((r) => r.matchedBy))).toEqual(new Set(['proxy', 'aggregator', null]))
  })

  // [goal 160b] An SVR proxy is never matched: a feed the directory names only as an entry's secondaryProxyAddress has no
  // published heartbeat to cite (unpublished). Negative control on the recorded slice: swap the XRP entry's two proxies, so the
  // row's feed is now listed only as that entry's SVR proxy; the row fails. The positive control is the test above.
  it('a feed the directory lists only as an entry\'s SVR (secondary) proxy is a failing row (unpublished), never matched', () => {
    const swapped = directories()
    const xrp = swapped[8453].find((e) => e.path === 'xrp-usd-shared-svr-2')! as DirectoryEntry & { secondaryProxyAddress?: string }
    expect(xrp.proxyAddress?.toLowerCase()).toBe(feedOfRow('cbXRP'))
    expect(typeof xrp.secondaryProxyAddress).toBe('string')
    ;[xrp.proxyAddress, xrp.secondaryProxyAddress] = [xrp.secondaryProxyAddress, xrp.proxyAddress as string]
    expect(xrp.secondaryProxyAddress.toLowerCase()).toBe(feedOfRow('cbXRP'))
    expect(failures(compareHeartbeats(collectConfiguredFeeds(), swapped)).map((r) => [r.feed.toLowerCase(), r.status, r.matchedBy])).toEqual([[feedOfRow('cbXRP'), 'unpublished', null]])
  })

  it('each row\'s limit is the one rule: 1.5 x the recorded heartbeat, else 60 minutes', () => {
    const rows = compareHeartbeats(collectConfiguredFeeds(), directories())
    for (const r of rows) {
      // CHANGED EXPECTATION (goal 145b): WAS Math.round, NOW Math.floor (never accept past 1.5 x the heartbeat: 255 s → 382 s).
      expect(r.limitSec, `${r.chainId} ${r.description}`).toBe(r.recorded != null ? Math.floor(r.recorded * 1.5) : CHAINLINK_MAX_STALENESS_SEC)
      expect(r.limitSec).toBe(getFeedStalenessSec(r.feed))
    }
    // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): 64 RECORDED HEARTBEATS WAS, NOW 66 (Base VVV, cbXRP rows).
    // CHANGED EXPECTATION (goal 160b): ROUND 1 (8e4fa86d) HAD 67 WITH SOL; SOL LEFT THE BATCH.
    expect(listRecordedHeartbeatFeeds()).toHaveLength(66)
  })

  it('a heartbeat Chainlink changes is a failing row (mismatch)', () => {
    const dirs = directories()
    dirs[1].find((e) => (e.proxyAddress ?? '').toLowerCase() === MAINNET_USDC_USD)!.heartbeat = 3600
    const bad = failures(compareHeartbeats(collectConfiguredFeeds(), dirs))
    expect(bad.map((r) => [r.feed.toLowerCase(), r.status, r.recorded, r.published])).toEqual([[MAINNET_USDC_USD, 'mismatch', 82800, 3600]])
  })

  it('a feed Chainlink starts publishing that has no recorded heartbeat is a failing row (unrecorded)', () => {
    const dirs = directories()
    dirs[1].push({ proxyAddress: PEPE, contractAddress: '0x1', heartbeat: 86400, path: 'pepe-usd', name: 'PEPE / USD' })
    const bad = failures(compareHeartbeats(collectConfiguredFeeds(), dirs))
    expect(bad.map((r) => [r.feed.toLowerCase(), r.status])).toEqual([[PEPE, 'unrecorded']])
  })

  it('a recorded heartbeat with no directory entry to cite is a failing row (unpublished), e.g. Base ETH/USD moved to a new aggregator', () => {
    const dirs = directories()
    dirs[8453] = dirs[8453].filter((e) => e.path !== 'eth-usd-shared-svr-2')
    const bad = failures(compareHeartbeats(collectConfiguredFeeds(), dirs))
    expect(bad.map((r) => [r.feed.toLowerCase(), r.status])).toEqual([[BASE_ETH_USD, 'unpublished']])
  })

  it('a heartbeat the directory gives as text is read as a number; an unusable one is no heartbeat', () => {
    const dirs = directories()
    dirs[1].find((e) => (e.proxyAddress ?? '').toLowerCase() === MAINNET_USDC_USD)!.heartbeat = '82800'
    expect(failures(compareHeartbeats(collectConfiguredFeeds(), dirs))).toEqual([])
    dirs[1].find((e) => (e.proxyAddress ?? '').toLowerCase() === MAINNET_USDC_USD)!.heartbeat = 'n/a'
    expect(failures(compareHeartbeats(collectConfiguredFeeds(), dirs)).map((r) => r.status)).toEqual(['unpublished'])
  })

  it('a directory string that is not plain text is shown as "invalid", never copied into the Markdown', () => {
    const dirs = directories()
    const usdc = dirs[1].find((e) => (e.proxyAddress ?? '').toLowerCase() === MAINNET_USDC_USD)!
    usdc.path = 'usdc-usd | injected `code` <b>\n| row |'
    usdc.docs = { clicProductName: 'x'.repeat(81) }
    const rows = compareHeartbeats(collectConfiguredFeeds(), dirs)
    const row = rows.find((r) => r.feed.toLowerCase() === MAINNET_USDC_USD)!
    expect([row.directoryPath, row.directoryName, row.status]).toEqual(['invalid', 'invalid', 'ok'])
    const md = renderReport(rows, '2026-12-04')
    expect(md).not.toContain('injected')
    expect(md).not.toContain('x'.repeat(81))
    expect(safeDirectoryText('eth-usd-shared-svr-2')).toBe('eth-usd-shared-svr-2')
    expect(safeDirectoryText('ETH/USD-RefPrice-DF-Base-001')).toBe('ETH/USD-RefPrice-DF-Base-001')
    expect(safeDirectoryText(undefined)).toBeNull()
    expect(safeDirectoryText(42)).toBe('invalid')
  })

  it('every supported chain has a directory file', () => {
    for (const id of getSupportedChainIds()) expect(heartbeatDirectoryUrl(id), String(id)).toMatch(/^https:\/\/reference-data-directory\.vercel\.app\/feeds-.+\.json$/)
  })

  it('the report names every feed, its directory entry and its limit, and has no em dash', () => {
    const rows = compareHeartbeats(collectConfiguredFeeds(), directories())
    const md = renderReport(rows, '2026-12-04')
    for (const r of rows) expect(md).toContain(`\`${r.feed}\``)
    expect(md).toContain('`eth-usd-shared-svr-2` (ETH/USD-RefPrice-DF-Base-001), matched by aggregator')
    expect(md).toContain('| USDC / USD | `0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6` |')
    expect(md).toContain('| 82800 s | `usdc-usd`')
    expect(md).toContain('| 124200 s | ok |')
    // CHANGED EXPECTATION (goal 160b): WAS "`xrp-usd-shared-svr-2` (...), its secondary proxy"; NOW THE PLAIN PROXY MATCH.
    expect(md).toContain('`xrp-usd-shared-svr-2` (XRP/USD-RefPrice-DF-Base-001) |')
    expect(md).not.toContain('secondary')
    // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): FEEDS 65 WAS, NOW 67; RECORDED = PUBLISHED 64 WAS, NOW 66.
    // CHANGED EXPECTATION (goal 160b): ROUND 1 HAD 68 AND 67 WITH SOL.
    expect(md).toMatch(/Feeds: 67\. Recorded = published: 66\. Not in the directory \(60 min rule\): 1\. Failing: 0\./)
    expect(md).not.toMatch(/—/)
  })
})
