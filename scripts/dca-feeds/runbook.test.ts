/**
 * [goal 160b, A119 S-2 and S-4] The feed-registration runbook says what the batch tool does and in what order the owner acts.
 * Read from docs/Runbooks/dca-feed-registration.md; the S-4 refusal text is taken from the code (deadExceptionProblems), so the
 * runbook cannot drift from it. No network.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { deadExceptionProblems, EXCEPTION_KINDS, type RegistrationConfig, type DirectoryEntry, type FeedException } from './batch-lib'

const RUNBOOK = readFileSync(new URL('../../docs/Runbooks/dca-feed-registration.md', import.meta.url), 'utf8')
const fx = <T>(path: string): T => JSON.parse(readFileSync(new URL(`./__fixtures__/${path}`, import.meta.url), 'utf8')) as T
/** The text of one bold-lettered step of §9, from its `**x.` marker to the next one. */
function step(letter: string, next: string): string {
  const from = RUNBOOK.indexOf(`**${letter}. `)
  const to = RUNBOOK.indexOf(`**${next}. `, from + 1)
  expect(from, `runbook §9 step ${letter}`).toBeGreaterThan(0)
  expect(to, `runbook §9 step ${next}`).toBeGreaterThan(from)
  return RUNBOOK.slice(from, to)
}

describe('runbook §9.c: execute, verify, THEN merge (A119 S-2)', () => {
  it('the steps come in that order, from the branch, and the reason is given', () => {
    const c = step('c', 'd')
    expect(c).toMatch(/^\*\*c\. Draft PR \+ Auditor \(0C\/0H\), then queue, execute and verify FROM THE BRANCH, THEN merge/)
    const list = c.slice(c.indexOf('In this order:'))
    const at = (s: string) => list.indexOf(s)
    const order = ['Auditor', '§2 queue', '§4 execute', '§5 `verify.ts`', 'THEN merge', 'redeploy the keeper', '§6 product check']
    for (const s of order) expect(at(s), s).toBeGreaterThan(0)
    expect(order.map(at)).toEqual(order.map(at).slice().sort((a, b) => a - b))
    expect(c).toContain("run on the PR's branch")
    expect(c).toMatch(/Why: .*take effect at the merge's deploy, not at the execute/s)
  })

  // [goal 160c, A119b R2-3]
  it('plan.ts runs again immediately before the queue AND immediately before the execute, and any BLOCKED stops', () => {
    const c = step('c', 'd')
    const list = c.slice(c.indexOf('In this order:'), c.indexOf('Why:'))
    const at = (s: string, from = 0) => list.indexOf(s, from)
    const beforeQueue = at('`plan.ts` immediately before the queue')
    const queue = at('§2 queue')
    const beforeExecute = at('`plan.ts` again immediately before the execute')
    const execute = at('§4 execute')
    expect([beforeQueue, queue, beforeExecute, execute].every(n => n > 0)).toBe(true)
    expect([beforeQueue, queue, beforeExecute, execute]).toEqual([beforeQueue, queue, beforeExecute, execute].slice().sort((a, b) => a - b))
    expect(list.split('STOP on any `BLOCKED`').length - 1).toBe(2) // once for each run
    expect(c).toMatch(/prints\s+`aggregator\(\)` and `owner\(\)` of every row's feed proxy/)
  })

  it('the round-1 instruction to merge before the queue is gone', () => {
    expect(RUNBOOK).not.toContain('**c. Draft PR + Auditor (0C/0H) before merge.**')
    expect(RUNBOOK).not.toContain('takes effect at DEPLOY, before the execute')
    expect(RUNBOOK).toContain('**d. What `plan.ts` and `verify.ts` must show (on the branch, step c).**')
    expect(RUNBOOK).not.toContain('**d. Then §1–§6 for that chain.**')
  })
})

// [goal 160c, owner decision 2026-12-10, A119b R2-1]
describe('runbook §9.a: a feed proxy whose owner() has no code is refused, with no exception (A119b R2-1)', () => {
  it('says the rule, why, and that the fixture records the owner readings', () => {
    const a = step('a', 'b')
    const para = a.slice(a.indexOf('**The owner of the feed proxy (owner decision 2026-12-10, A119b R2-1).**'))
    expect(para.length).toBeLessThan(a.length)
    expect(para).toMatch(/`owner\(\)` of the feed proxy must be a CONTRACT on BOTH RPCs/)
    expect(para).toMatch(/No exception\s+lifts\s+this/)
    expect(para).toContain('`proposeAggregator`')
    expect(a).toContain('`readFeedProxy`')
  })
})

describe('runbook §9: a directory that drops or renames a field an exception names (A119 S-4)', () => {
  it('names the refusal the tool gives, word for word, and says it fails closed and what the owner does', () => {
    // The tool's own text: the replayed cbXRP row against a directory that renamed the entry the exception names.
    // [goal 160c] cbXRP left the batch: its exception comes from the fixture that keeps covering the kind.
    const configBefore = fx<RegistrationConfig>('batch-2026-12/config.before.json')
    const ex = fx<FeedException[]>('exceptions-2026-12/exceptions.json').find(e => e.kind === 'standardProxyOfSvrEntry') as FeedException
    configBefore.exceptions = [...(configBefore.exceptions as FeedException[]), ex]
    const directory = fx<DirectoryEntry[]>('batch-2026-12/directory.base.json')
    const renamed = directory.map(e => (e.path === ex.value ? { ...e, path: `${String(e.path)}-renamed` } : e))
    const config = structuredClone(configBefore)
    config.chains['8453'].rows.push({ ...config.chains['8453'].rows[0], symbol: ex.symbol, token: ex.token, feed: (directory.find(e => e.path === ex.value) as DirectoryEntry).proxyAddress as string })
    const dead = deadExceptionProblems(config, 8453, renamed).filter(p => p.startsWith('exception standardProxyOfSvrEntry'))
    expect(dead).toEqual([`exception standardProxyOfSvrEntry for ${ex.symbol} on chain 8453: the row does not use it (dead)`])
    // Negative control: the directory as recorded has no such problem.
    expect(deadExceptionProblems(config, 8453, directory).filter(p => p.startsWith('exception standardProxyOfSvrEntry'))).toEqual([])
    const template = dead[0].replace(ex.symbol, 'SYMBOL').replace('8453', 'N')
    const para = RUNBOOK.slice(RUNBOOK.indexOf('**When the directory drops or renames a field an exception names (A119 S-4).**'))
    expect(para.length).toBeLessThan(RUNBOOK.length)
    expect(para).toContain(`\`${template}\``)
    expect(para).toContain('the tool refuses the WHOLE batch')
    expect(para).toContain('it fails closed')
    expect(para).toContain('Do not edit the')
    expect(para).toContain('The owner reads the entry and decides')
  })

  it('every exception kind the tool accepts is described, and the removed kind only as removed', () => {
    for (const k of EXCEPTION_KINDS) expect(RUNBOOK, k).toContain(`\`${k}\``)
    expect(RUNBOOK.split('ensSecondaryProxy').length - 1).toBe(1)
    expect(RUNBOOK).toMatch(/Round 1's `ensSecondaryProxy` \(the SVR proxy itself\) is\s+gone: the tool refuses it as an unknown kind\./)
  })
})
