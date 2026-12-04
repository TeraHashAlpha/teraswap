/**
 * [goal 145] Compare every recorded Chainlink heartbeat with the one Chainlink publishes. READ-ONLY on the network: one HTTPS GET
 * of Chainlink's public directory per supported chain (host and paths fixed in lib.ts; nothing from argv or env reaches a URL).
 *
 *   npx --yes tsx --tsconfig tsconfig.json scripts/chainlink-heartbeats/check.ts           print the table; exit 1 on a failing row
 *   npx --yes tsx --tsconfig tsconfig.json scripts/chainlink-heartbeats/check.ts --write   also write docs/Reports/CHAINLINK-FEED-HEARTBEATS.md
 *
 * Exit 2 when a directory cannot be read or a supported chain has no directory file: no verdict, never a silent pass.
 * CI runs it report-only (ci.yml job `chainlink-heartbeats`, continue-on-error): a red there is a prompt to look, not a gate.
 */
import { writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getSupportedChainIds } from '@/lib/chains/registry'
import { DIRECTORY_TIMEOUT_MS } from '../dca-feeds/directory'
import { collectConfiguredFeeds, compareHeartbeats, failures, heartbeatDirectoryUrl, renderReport, type DirectoryEntry } from './lib'

const REPORT = resolve(dirname(fileURLToPath(import.meta.url)), '../../docs/Reports/CHAINLINK-FEED-HEARTBEATS.md')

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  for (const a of args) if (a !== '--write') { console.error(`unknown option ${a} (use: --write)`); return 2 }
  const directories: Record<number, DirectoryEntry[]> = {}
  for (const chainId of getSupportedChainIds()) {
    const url = heartbeatDirectoryUrl(chainId)
    if (!url) { console.error(`chain ${chainId} is supported but has no directory file in HEARTBEAT_DIRECTORY_PATH`); return 2 }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const list: unknown = await res.json()
      if (!Array.isArray(list) || list.length === 0) throw new Error('not a non-empty list')
      directories[chainId] = list as DirectoryEntry[]
    } catch (e) {
      console.error(`directory read failed for chain ${chainId}: ${(e as Error).message}`)
      return 2
    }
  }
  const rows = compareHeartbeats(collectConfiguredFeeds(), directories)
  const report = renderReport(rows, new Date().toISOString().slice(0, 10))
  process.stdout.write(report)
  if (args.includes('--write')) writeFileSync(REPORT, report)
  const bad = failures(rows)
  for (const r of bad) {
    console.error(`FAIL ${r.chainId} ${r.description ?? '?'} ${r.feed}: ${r.status} (recorded ${r.recorded ?? '-'}, published ${r.published ?? '-'})`)
  }
  return bad.length > 0 ? 1 : 0
}

// Set exitCode and let Node exit on its own: process.exit() can cut stdout short when it is a pipe.
main().then((code) => { process.exitCode = code }, (e) => { console.error(e); process.exitCode = 2 })
