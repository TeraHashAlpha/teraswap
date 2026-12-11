/**
 * [ci/apt-source-and-job-timeouts] Two CI failures that no change to this repo could cause or fix:
 *  - 2026-12-08, full-suite: `apt-get update` hung 1 h 54 min on an Ubuntu mirror (no job timeout).
 *  - 2026-12-11, third-party-hosts: `apt-get update` got 403 from packages.microsoft.com, a source the runner image ships
 *    and this repo does not use; "Failed to install browsers", no test ran.
 * Pins: every job has `timeout-minutes`; a step that runs apt comes after the apt preparation step of its own job; every
 * direct `apt-get` call has bounded waits; and the preparation script really does what it says (run here on a temp dir).
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'

const DIR = join(process.cwd(), '.github/workflows')
const workflows = readdirSync(DIR)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => [file, load(readFileSync(join(DIR, file), 'utf8'))])

const RUNS_APT = /\bapt-get\b|\bapt\s+(update|install|upgrade)\b|\bplaywright\s+install-deps\b|\bplaywright\s+install\b.*--with-deps\b/
const BOUNDS = ['Acquire::Retries=3', 'Acquire::http::Timeout=30', 'Acquire::https::Timeout=30']

/** The shell text of a step, with `\` line continuations joined so a split command cannot hide. */
const commandsOf = (step) => (step.run ?? '').replace(/\\\r?\n\s*/g, ' ')

/** The step that removes the unused apt source. It must always run and must not itself call apt. */
const isPrepare = (step) =>
  step.if === undefined &&
  step['continue-on-error'] === undefined &&
  ['/etc/apt/sources.list.d', 'packages\\.microsoft\\.com', '-delete'].every((part) => step.run?.includes(part)) &&
  !RUNS_APT.test(commandsOf(step))

function violations(workflow) {
  const found = []
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const minutes = job['timeout-minutes']
    if (!Number.isInteger(minutes) || minutes < 1) found.push(`${id}: no timeout-minutes`)
    let prepared = false
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (isPrepare(step)) prepared = true
      if (!RUNS_APT.test(commandsOf(step))) continue
      const at = `${id}: step ${index + 1}`
      if (!prepared) found.push(`${at} runs apt with no preparation step before it in the job`)
      for (const call of commandsOf(step).split(/&&|\|\||[;|\n]/).filter((part) => /\bapt-get\b/.test(part))) {
        if (!BOUNDS.every((bound) => call.includes(`-o ${bound}`))) found.push(`${at} calls apt-get without bounded waits`)
      }
    }
  }
  return found
}

describe('workflows: job timeouts and apt', () => {
  it('reads the workflow files', () => {
    expect(workflows.map(([file]) => file)).toEqual(expect.arrayContaining(['ci.yml', 'e2e.yml']))
  })

  it.each(workflows)('%s: every job has a timeout and every apt step is prepared and bounded', (_file, workflow) => {
    expect(violations(workflow)).toEqual([])
  })
})

describe('the guard itself (negative controls)', () => {
  const prepare = { run: "sudo find /etc/apt/sources.list.d -exec grep -q 'packages\\.microsoft\\.com' {} \\; -delete" }
  const bounded = `sudo apt-get ${BOUNDS.map((bound) => `-o ${bound}`).join(' ')} update`
  const browsers = { run: 'npx playwright install --with-deps chromium' }
  const check = (steps, extra = { 'timeout-minutes': 10 }) => violations({ jobs: { j: { ...extra, steps } } })

  it('passes a job that has a timeout and prepares apt first', () => {
    expect(check([prepare, browsers, { run: bounded }])).toEqual([])
  })

  it('fails a job with no timeout', () => {
    expect(check([], {})).toEqual(['j: no timeout-minutes'])
  })

  it.each([
    ['apt-get', { run: bounded }],
    ['apt install', { run: 'sudo apt install -y zsh' }],
    ['playwright --with-deps', browsers],
    ['playwright --with-deps, split over two lines', { run: 'npx playwright install \\\n  --with-deps chromium' }],
    ['playwright install-deps', { run: 'npx playwright install-deps chromium' }],
  ])('fails %s with no preparation before it', (_name, step) => {
    expect(check([step])).toContain('j: step 1 runs apt with no preparation step before it in the job')
    expect(check([step, prepare])).toContain('j: step 1 runs apt with no preparation step before it in the job')
  })

  it('does not count a preparation in another job, a skippable one, or one in the same step as apt', () => {
    const unprepared = 'runs apt with no preparation step before it in the job'
    const other = violations({ jobs: { a: { 'timeout-minutes': 1, steps: [prepare] }, b: { 'timeout-minutes': 1, steps: [browsers] } } })
    expect(other).toEqual([`b: step 1 ${unprepared}`])
    expect(check([{ ...prepare, if: 'false' }, browsers])).toEqual([`j: step 2 ${unprepared}`])
    expect(check([{ run: `${bounded}\n${prepare.run}` }])).toEqual([`j: step 1 ${unprepared}`])
  })

  it('fails an apt-get call that misses one bound, even beside a bounded one', () => {
    const unbounded = 'sudo apt-get -o Acquire::Retries=3 install -y zsh'
    expect(check([prepare, { run: `${bounded} && ${unbounded}` }])).toEqual(['j: step 2 calls apt-get without bounded waits'])
  })
})

describe('the apt preparation script, run against a temp directory', () => {
  const scripts = [...new Set(workflows.flatMap(([, w]) => Object.values(w.jobs).flatMap((job) => (job.steps ?? []).filter(isPrepare).map((step) => step.run))))]
  const roots = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /** Runs the step as the runner would (`bash -e`), with /etc/apt moved to a temp dir and `sudo` doing nothing. */
  function runOn(sources) {
    const root = mkdtempSync(join(tmpdir(), 'ci-apt-'))
    roots.push(root)
    for (const dir of ['sources.list.d', 'apt.conf.d', 'bin']) mkdirSync(join(root, dir))
    for (const [name, text] of Object.entries(sources)) writeFileSync(join(root, 'sources.list.d', name), text)
    writeFileSync(join(root, 'bin/sudo'), '#!/bin/sh\nexec "$@"\n')
    chmodSync(join(root, 'bin/sudo'), 0o755)
    const script = scripts[0].replaceAll('/etc/apt/', `${root}/`)
    if (script.includes('/etc/')) throw new Error('the script still names /etc: not running it')
    const result = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { PATH: `${join(root, 'bin')}:${process.env.PATH}` } })
    return { result, root, left: readdirSync(join(root, 'sources.list.d')).sort() }
  }

  it('is one script, the same everywhere it appears', () => {
    expect(scripts).toHaveLength(1)
  })

  it('removes every source file that names packages.microsoft.com, whatever its name, and keeps the rest', () => {
    const { result, left } = runOn({
      'microsoft-prod.list': 'deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n',
      'some-other-name.sources': 'Types: deb\nURIs: https://packages.microsoft.com/repos/azure-cli/\n',
      'ubuntu.sources': 'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\n',
      'lookalike.list': 'deb https://packages-microsoft-com.example/ubuntu noble main\n',
    })
    expect([result.status, result.stderr]).toEqual([0, ''])
    expect(left).toEqual(['lookalike.list', 'ubuntu.sources'])
  })

  it.each([
    ['no file names it', { 'ubuntu.sources': 'URIs: http://archive.ubuntu.com/ubuntu/\n' }],
    ['the directory is empty', {}],
  ])('succeeds when %s', (_name, sources) => {
    const { result, left } = runOn(sources)
    expect([result.status, result.stderr]).toEqual([0, ''])
    expect(left).toEqual(Object.keys(sources))
  })

  it('writes the bounded waits to an apt config file, which the apt-get that Playwright spawns also reads', () => {
    const { root } = runOn({})
    const conf = join(root, 'apt.conf.d/99-ci-bounded-waits')
    expect(existsSync(conf)).toBe(true)
    expect(readFileSync(conf, 'utf8')).toBe('Acquire::Retries "3";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\n')
  })
})
