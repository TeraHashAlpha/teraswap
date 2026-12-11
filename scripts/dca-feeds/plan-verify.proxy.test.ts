// @vitest-environment node
/**
 * [goal 160c, A119b R2-1 and R2-3] plan.ts and verify.ts re-read `aggregator()` and `owner()` of every row's feed proxy on BOTH RPCs, print
 * them beside the row, and refuse a row whose owner is not a contract or on which the two RPCs disagree. Before this round only the
 * batch run read `aggregator()`, once, and nothing read `owner()`: a proxy re-pointed or handed to one key between the batch, the queue
 * and the execute was not seen.
 *
 * The real scripts run as child processes against the real config and docs/DEPLOYMENTS.md; the RPC is the in-process stub
 * (plan-rpc-stub.mjs, options in its header). No network. The stub's owner and aggregator of a feed are derived here again from the
 * feed, so the test does not read them from the output it checks.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { getAddress, keccak256, toBytes } from 'viem'
import { rowsFor, inPlanScope, type Row } from './lib'

const ROOT = resolve(__dirname, '../..')
const STUB = resolve(__dirname, 'plan-rpc-stub.mjs')
const BASE = 8453
/** One child process takes about 0.3 s alone; a test runs up to two, beside the whole suite. Vitest's default is 5 s per test. */
const CHILD_BUDGET = { timeout: 60_000 }
const derived = (what: string, feed: string) => getAddress(`0x${keccak256(toBytes(`plan-rpc-stub ${what} ${feed.toLowerCase()}`)).slice(26)}`)
const ownerOf = (r: Row) => derived('owner', r.feed)
const aggregatorOf = (r: Row) => derived('aggregator', r.feed)
const inScope = rowsFor(BASE).filter(inPlanScope(BASE))
// [A119c R3-1] The rows grow (a later batch adds some, the weekly job appends disabled ones), so no count is typed. The symbols plan.ts
// covers are derived from the config here, by plan.ts's own words (enabled, and phase 1 or a monthly batch), not through its filter.
const planned = rowsFor(BASE).filter(r => r.enabled && (r.phase === 1 || r.batch !== undefined)).map(r => r.symbol)
const others = planned.length - 1 // every covered row but VVV, the one these runs report unregistered or break
const row = (symbol: string) => rowsFor(BASE).find(r => r.symbol === symbol && r.enabled) as Row

function run(script: 'plan.ts' | 'verify.ts', ...options: string[]) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--import', STUB, resolve(__dirname, script), '--chain', 'base', '--pad=0', ...options],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const table = script === 'plan.ts' ? r.stderr : r.stdout
  /** The one printed line of a symbol. */
  const line = (symbol: string) => {
    const hits = table.split('\n').filter(l => l.split(/\s+/).includes(symbol) && !l.startsWith('control'))
    expect(hits, `${script} prints one line for ${symbol}:\n${r.stderr}`).toHaveLength(1)
    return hits[0]
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, line }
}
interface Item { symbol: string; status: string; problems?: string[]; queue?: object; execute?: object; proxy: Array<{ aggregator: string; owner: string; ownerCodeSize: number }> }
const items = (stdout: string) => (JSON.parse(stdout) as Array<{ items: Item[] }>)[0].items
const item = (stdout: string, symbol: string) => items(stdout).find(i => i.symbol === symbol) as Item

describe('plan.ts: the batch as it is now, every older row already registered', () => {
  const r = run('plan.ts', '--unregistered=VVV')

  it('exactly ONE register (VVV), zero BLOCKED, every other covered row unchanged; exit 0', () => {
    expect(r.stderr).toContain(`summary: 1 register, 0 replace, 0 BLOCKED, ${others} unchanged (skipped)`)
    expect(r.code).toBe(0)
    expect(items(r.stdout).filter(i => i.queue).map(i => i.symbol)).toEqual(['VVV'])
    // The batch labelled 2026-12 is VVV alone (cbXRP left it); a later batch may add any symbol under its own label.
    expect(rowsFor(BASE).filter(x => x.batch === '2026-12').map(x => x.symbol)).toEqual(['VVV'])
  })

  it('prints aggregator() and owner(), with the size of the owner\'s code, beside every row, and puts both RPC readings in the JSON', () => {
    expect(planned).toContain('VVV')
    expect(inScope.map(x => x.symbol)).toEqual(planned)
    expect(items(r.stdout).map(i => i.symbol)).toEqual(planned)
    for (const x of inScope) {
      expect(r.line(x.symbol), x.symbol).toContain(aggregatorOf(x))
      expect(r.line(x.symbol), x.symbol).toContain(`${ownerOf(x)} (1 B)`)
      expect(item(r.stdout, x.symbol).proxy, x.symbol).toEqual([1, 2].map(() => ({ aggregator: aggregatorOf(x), owner: ownerOf(x), ownerCodeSize: 1, ownerCodeHead: '0x60' })))
    }
  })
})

describe('plan.ts BLOCKS a row on its feed proxy: no calldata, exit 1', CHILD_BUDGET, () => {
  const blocked = (symbol: string, ...options: string[]) => {
    const r = run('plan.ts', '--unregistered=VVV', ...options)
    expect(r.code).toBe(1)
    expect(items(r.stdout).filter(i => i.status === 'BLOCKED').map(i => i.symbol)).toEqual([symbol])
    const i = item(r.stdout, symbol)
    expect([i.queue, i.execute]).toEqual([undefined, undefined])
    expect(r.line(symbol)).toContain('BLOCKED')
    return { problems: (i.problems ?? []).join(' | '), r }
  }

  it('VVV: the owner has no code, named in the problem and in the table', () => {
    const { problems, r } = blocked('VVV', '--owner-no-code=VVV')
    expect(problems).toMatch(new RegExp(`^feed owner: owner\\(\\) of ${row('VVV').feed} is ${ownerOf(row('VVV'))}, which has no code \\(both RPCs\\): `))
    expect(r.stderr).toContain(`summary: 0 register, 0 replace, 1 BLOCKED, ${others} unchanged (skipped)`)
    expect(r.line('VVV')).toContain(`${ownerOf(row('VVV'))} (NO CODE)`)
    // The reason is on the screen too, not only in the JSON.
    expect(r.stderr).toContain(`BLOCKED VVV: ${problems}`)
  })

  it('an older row that is already registered (USDC) is held to the same rule', () => {
    expect(blocked('USDC', '--owner-no-code=USDC').problems).toContain(`owner() of ${row('USDC').feed} is ${ownerOf(row('USDC'))}, which has no code (both RPCs)`)
  })

  it('the two RPCs disagree on the owner, or on the aggregator; both values are printed', () => {
    const disagree = `feed owner: the RPCs disagree on aggregator(), owner() or the owner's code of ${row('VVV').feed}`
    const owner = blocked('VVV', '--owner-differs=VVV')
    expect(owner.problems).toBe(disagree)
    expect(owner.r.line('VVV')).toContain(`RPC 1 ${ownerOf(row('VVV'))} (1 B), RPC 2 ${derived('other owner', row('VVV').feed)} (1 B)`)
    const agg = blocked('VVV', '--aggregator-differs=VVV')
    expect(agg.problems).toBe(disagree)
    expect(agg.r.line('VVV')).toContain(`RPC 1 ${aggregatorOf(row('VVV'))}, RPC 2 ${derived('other aggregator', row('VVV').feed)}`)
  })

  it('the second RPC does not answer owner()', () => {
    const { problems, r } = blocked('VVV', '--owner-fails=VVV')
    expect(problems).toMatch(/^feed owner: RPC 2 read failed: /)
    expect(r.line('VVV')).toContain('RPC 2 read failed')
  })
})

describe('verify.ts: the same readings after the execute', CHILD_BUDGET, () => {
  const covered = [row('WETH'), ...inScope] // the phase-0 control too

  it('every row registered: PASS, with aggregator() and owner() beside each row; exit 0', () => {
    const r = run('verify.ts', '--unregistered=')
    for (const x of covered) {
      expect(r.line(x.symbol), x.symbol).toMatch(/^PASS/)
      expect(r.line(x.symbol), x.symbol).toContain(aggregatorOf(x))
      expect(r.line(x.symbol), x.symbol).toContain(`${ownerOf(x)} (1 B)`)
    }
    expect(r.code).toBe(0)
  })

  it('an owner with no code, or two RPCs that disagree, is a FAIL; exit 1', () => {
    const bare = run('verify.ts', '--unregistered=', '--owner-no-code=VVV')
    expect(bare.line('VVV')).toMatch(/^FAIL/)
    expect(bare.line('VVV')).toContain(`is ${ownerOf(row('VVV'))}, which has no code (both RPCs)`)
    expect(bare.stdout.split('\n').filter(l => l.startsWith('FAIL'))).toHaveLength(1)
    expect(bare.code).toBe(1)
    const split = run('verify.ts', '--unregistered=', '--aggregator-differs=VVV')
    expect(split.line('VVV')).toMatch(/^FAIL/)
    expect(split.line('VVV')).toContain('the RPCs disagree on aggregator(), owner() or the owner\'s code')
    expect(split.code).toBe(1)
  })
})
