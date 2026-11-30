// @vitest-environment jsdom
/**
 * [fix/remove-post-execution-claim, owner 2026-11-28] No visible surface of v1 or v2 claims a post-execution check
 * while nothing calls the validator (src/lib/post-execution-validator.ts stays in the repo, uncalled).
 *
 * Two reads, because each misses what the other sees:
 *   - every string and JSX text in every non-test source under src (comments are not read), so copy behind a wallet state
 *     or a modal, in the help text, or built in a hook, counts. Left out: src/app/api and the validator. No allow-list;
 *   - the rendered text of both landings and both Docs pages, so a phrase split across elements counts.
 *
 * [round 2, owner 2026-11-29] The same for the Permit2 deadline / expiry caps while nothing calls getPermit2Deadline or
 * getPermit2Expiration: no cap wording on the rendered landings or Docs or in the claims module, and useApproval never
 * plans 'permit2', so the four cap strings behind that plan (QuoteBreakdown, QuotePanel, Permit2EducationModal,
 * Permit2Sheet) cannot be shown.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// v1 reads matchMedia / IntersectionObserver at module load; both must exist before it is imported.
vi.hoisted(() => {
  window.matchMedia = ((query: string) => ({
    matches: /prefers-reduced-motion: reduce/.test(query),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  class IO {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = IO
})

vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: false, chain: undefined }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
  useBlockNumber: () => ({ data: 23_541_870n }),
}))
vi.mock('next/navigation', () => ({ usePathname: () => '/', useRouter: () => ({ push: vi.fn() }) }))
// v1 loads its below-fold half through next/dynamic; here the two halves are rendered explicitly.
vi.mock('next/dynamic', () => ({ default: () => () => null }))
vi.mock('@/ui/v2/font-loader', () => ({ v2FontClassNames: 'font-vars', v2BodyFontFamily: 'body-font' }))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => 1 }))
vi.mock('@/hooks/useQuote', () => ({
  useQuote: () => ({ meta: { best: { toAmount: '1266342000' } }, loading: false, error: null }),
}))
vi.mock('@/lib/sounds', async () => ({ ...(await vi.importActual<typeof import('@/lib/sounds')>('@/lib/sounds')), playTouchMP3: vi.fn() }))

import LandingPage from '@/components/LandingPage'
import LandingBelowFold from '@/components/LandingBelowFold'
import DocsPage from '@/components/DocsPage'
import { LandingV2 } from '@/ui/v2/landing'
import { DocsTabV2 } from '@/ui/v2/docs-legal/DocsTabV2'

const ROOT = process.cwd()
const noop = () => {}

/** A verb that claims a check was made (not the bare imperative "check", which is an instruction to the reader). */
const CHECK_VERB = String.raw`(?:verif|validat|compar|monitor|audit|reconcil)\w*|check(?:s|ed|ing)\b|we check\b|double[\s-]?check\w*|(?:make|makes|made|making) sure\b`
/** The trade, as the object of "after" or "once". */
const TRADE_NOUN = String.raw`(?:the |your |each |every |a )?(?:swap|trade|execution|fill|settlement|transaction)s?`
/** A moment after the trade: after / once the trade, "it settles" / "it lands", or "confirmation". */
const AFTER_TRADE = String.raw`\b(?:after|once) (?:${TRADE_NOUN}|it (?:settles|lands)|(?:the )?confirmation)\b`

/**
 * The wording of the retired claim: its name, its stage, its number's noun and its two effects, and (round 2) the
 * same claim reworded: a check verb and an after-the-trade moment in one sentence, either order; the received /
 * delivered amount being compared; "execution verification"; "settlement check".
 */
const CLAIM_RE = new RegExp(
  [
    String.raw`post[\s_-]*(?:execution|swap|trade|fill|settlement)`,
    'shortfall',
    String.raw`auto(?:matically)?[\s-]*disabl`,
    String.raw`\bP0 alert`,
    String.raw`transfer (?:event )?logs?`,
    String.raw`actual (?:output|amount|fill)s?\b`,
    String.raw`(?:${CHECK_VERB})[^.;!?]{0,60}${AFTER_TRADE}`,
    String.raw`${AFTER_TRADE}[^.;!?]{0,60}(?:${CHECK_VERB})`,
    String.raw`(?:received|delivered|final|settled) (?:output|amount)s?\b[^.;!?]{0,30}(?:compar|check|verif|validat)`,
    String.raw`(?:compar|check|verif|validat)\w*\s+(?:the\s+)?(?:received|delivered|settled) (?:output|amount)`,
    String.raw`execution (?:validat|verif)`,
    String.raw`settlement (?:check|verif|validat)`,
  ].join('|'),
  'i',
)

const SKIP_DIRS = new Set(['node_modules', '.next', 'out', 'lib', 'cache', 'broadcast'])
const isTestFile = (rel: string) => /\.test\.|__tests__|(^|\/)test-utils\//.test(rel)

function walk(rel: string, wanted: RegExp, skipDirs: ReadonlySet<string> = new Set(['node_modules', '.next'])): string[] {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) return []
  return readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const child = `${rel}/${e.name}`
    if (e.isDirectory()) return skipDirs.has(e.name) ? [] : walk(child, wanted, skipDirs)
    return wanted.test(e.name) && !isTestFile(child) ? [child] : []
  })
}

/** Every string, template part and JSX text of a TS/JS source. Comments never appear here. */
function codeStrings(source: string, fileName: string): string[] {
  const kind = /\.[tj]sx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) found.push(node.text)
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) found.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

const claimsIn = (strings: readonly string[]) => strings.filter((s) => CLAIM_RE.test(s)).map((s) => s.replace(/\s+/g, ' ').trim())

// ── Is there a caller? ───────────────────────────────────────────────────────

const VALIDATOR = 'src/lib/post-execution-validator.ts'
const REFERENCE_RE = /post-execution-validator|monitor\/validate-execution|validate-execution\/route/
const ROUTE_REFERENCE_RE = /monitor\/validate-execution|validate-execution\/route/

/** The module specifiers a source loads: import / export-from, `import()` and `require()`. */
function moduleSpecifiers(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((f) => f.fileName)
}

/**
 * True when `source` loads the validator, or names the route in code. A comment is not a caller, and neither is a
 * plain string with the validator's file path (a list of files is not a call).
 */
function callsValidator(source: string, fileName: string): boolean {
  if (!REFERENCE_RE.test(source)) return false
  if (/\.(?:[cm]?[tj]sx?)$/.test(fileName)) {
    return (
      moduleSpecifiers(source).some((s) => /(?:^|\/)post-execution-validator(?:\.[cm]?[tj]s)?$/.test(s)) ||
      codeStrings(source, fileName).some((s) => ROUTE_REFERENCE_RE.test(s))
    )
  }
  // YAML / TOML / shell / JSON: whole-line `#` comments are not calls.
  return source.split('\n').some((line) => !/^\s*#/.test(line) && REFERENCE_RE.test(line))
}

function validatorCallers(): string[] {
  const CALLER_FILES = /\.(?:[cm]?[tj]sx?|ya?ml|toml|json|sh)$/
  return [
    ...walk('src', CALLER_FILES),
    ...walk('scripts', CALLER_FILES),
    ...walk('workers', CALLER_FILES),
    ...walk('contracts/order-engine/executor', CALLER_FILES, SKIP_DIRS),
    ...walk('.github', CALLER_FILES),
    'vercel.json',
    'package.json',
  ].filter((rel) => rel !== VALIDATOR && existsSync(join(ROOT, rel)) && callsValidator(readFileSync(join(ROOT, rel), 'utf8'), rel))
}

const CALLERS = validatorCallers()

// ── Permit2 caps: is there a caller? ─────────────────────────────────────────

const PERMIT2_FNS = ['getPermit2Deadline', 'getPermit2Expiration'] as const
const APPROVALS = 'src/lib/approvals.ts'

/** True when `name` appears in code as anything but its own declaration (an import, a call, a reference). */
function referencesName(source: string, fileName: string, name: string): boolean {
  if (!source.includes(name)) return false
  const kind = /\.[tj]sx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
  let found = false
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isIdentifier(node) && node.text === name && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)) found = true
    else ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

function permit2CapCallers(): string[] {
  const CODE = /\.(?:[cm]?[tj]sx?)$/
  return [...walk('src', CODE), ...walk('scripts', CODE), ...walk('workers', CODE)].filter((rel) => {
    const source = readFileSync(join(ROOT, rel), 'utf8')
    return PERMIT2_FNS.some((fn) => referencesName(source, rel, fn))
  })
}

const PERMIT2_CALLERS = permit2CapCallers()

/** Wording that says a Permit2 signature or allowance is capped in time. */
const PERMIT2_CAP_RE =
  /permit2[^.]{0,60}\b(?:caps?|capped|deadline|expir\w*)\b|deadline (?:is |are )?capped|capped at \d+\s*min|\b\d+\s*h(?:ours?)?\s+expir|expir\w*\s+(?:caps?|limits?)\b/i

/**
 * Every `setPlan(...)` argument in useApproval.ts, as written: `null`, the string of an object literal's `method`, or
 * `?` for anything else (a variable, a call, a spread), which this guard cannot read and so refuses.
 */
function plannedMethods(source: string): string[] {
  const tree = ts.createSourceFile('useApproval.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const out: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'setPlan') {
      const arg = node.arguments[0]
      if (arg && arg.kind === ts.SyntaxKind.NullKeyword) out.push('null')
      else if (arg && ts.isObjectLiteralExpression(arg)) {
        const method = arg.properties.find(
          (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'method',
        )
        const spread = arg.properties.some((p) => !ts.isPropertyAssignment(p))
        out.push(!spread && method && ts.isStringLiteral(method.initializer) ? method.initializer.text : '?')
      } else out.push('?')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return out
}

// ── Visible surfaces ─────────────────────────────────────────────────────────

// All of src, so a new folder is read without being listed here: screens, help text, hooks, lib, config, contexts.
// src/app/api answers machines, not visitors (the validator's own route lives there). The validator itself is the one
// file allowed to describe what it does.
const UI_SOURCES = walk('src', /\.tsx?$/).filter((f) => !f.startsWith('src/app/api/') && f !== VALIDATOR)
const PUBLIC_TEXT = walk('public', /\.(?:json|txt|html|webmanifest|md)$/)

afterEach(cleanup)

describe('guard: no post-execution claim while nothing calls the validator', () => {
  it('today nothing calls it. If this fails: prove the caller RUNS (its secret set) before any copy returns', () => {
    expect(existsSync(join(ROOT, VALIDATOR))).toBe(true)
    expect(CALLERS).toEqual([])
  })

  it.runIf(CALLERS.length === 0)('no string or JSX text in any UI source under src claims it', () => {
    expect(UI_SOURCES.length).toBeGreaterThan(400)
    for (const must of [
      'src/components/LandingBelowFold.tsx',
      'src/ui/v2/landing/Sections.tsx',
      'src/components/DocsPage.tsx',
      'src/ui/v2/docs-legal/DocsTabV2.tsx',
      'src/hooks/useApproval.ts',
      'src/hooks/useSwap.ts',
      'src/lib/constants.ts',
      'src/lib/api.ts',
      'src/config/product-claims.ts',
      // help text and the swap screens, and code outside the six trees the guard used to list
      'src/lib/help-content.ts',
      'src/components/HelpDrawer.tsx',
      'src/ui/v2/shell/HelpDrawer.tsx',
      'src/components/SwapBox.tsx',
      'src/ui/v2/swap/SwapCard.tsx',
      'src/contexts/ThemeContext.tsx',
      'src/proxy.ts',
    ]) {
      expect(UI_SOURCES).toContain(must)
    }
    expect(UI_SOURCES.filter((f) => f.startsWith('src/app/api/') || /\.test\.|__tests__|\/test-utils\//.test(f))).toEqual([])
    expect(UI_SOURCES).not.toContain(VALIDATOR)
    const hits = UI_SOURCES.flatMap((rel) => {
      const source = readFileSync(join(ROOT, rel), 'utf8')
      return CLAIM_RE.test(source) ? claimsIn(codeStrings(source, rel)).map((s) => `${relative(ROOT, join(ROOT, rel))}: ${s}`) : []
    })
    expect(hits).toEqual([])
  })

  it.runIf(CALLERS.length === 0)('no static file under public/ claims it', () => {
    expect(PUBLIC_TEXT).toContain('public/manifest.json')
    expect(PUBLIC_TEXT.filter((rel) => CLAIM_RE.test(readFileSync(join(ROOT, rel), 'utf8')))).toEqual([])
  })

  it.runIf(CALLERS.length === 0).each([
    ['v1 landing', () => render(<><LandingPage onLaunchApp={noop} /><LandingBelowFold onLaunchApp={noop} /></>), 'Institutional-Grade'],
    ['v2 landing', () => render(<LandingV2 onLaunchApp={noop} />), 'Institutional-Grade'],
    ['v1 Docs', () => render(<DocsPage />), 'Chainlink Oracle Validation'],
    ['v2 Docs', () => render(<DocsTabV2 />), 'Chainlink Oracle Validation'],
  ])('the rendered %s does not claim it', (_name, mount, anchor) => {
    const text = mount().container.textContent ?? ''
    expect(text).toContain(anchor) // the page really rendered
    expect(text.match(new RegExp(CLAIM_RE.source, 'gi')) ?? []).toEqual([])
  })
})

describe('guard: no Permit2 cap claim while nothing calls getPermit2Deadline / getPermit2Expiration', () => {
  it('today nothing calls them. If this fails: prove the swap signs a capped Permit2 message before any cap returns to the list', () => {
    expect(existsSync(join(ROOT, APPROVALS))).toBe(true)
    for (const fn of PERMIT2_FNS) expect(readFileSync(join(ROOT, APPROVALS), 'utf8')).toContain(`export function ${fn}(`)
    expect(PERMIT2_CALLERS).toEqual([])
  })

  it.runIf(PERMIT2_CALLERS.length === 0)('no string in the claims module (src/config) claims a cap', () => {
    const config = walk('src/config', /\.tsx?$/)
    expect(config).toContain('src/config/product-claims.ts')
    // stricter than the rendered check: Permit2 and a time-cap word anywhere in one string (a check label is short)
    const capsPermit2 = (s: string) => PERMIT2_CAP_RE.test(s) || (/permit\s*2/i.test(s) && /\b(?:caps?|capped|deadline|expir\w*)\b/i.test(s))
    const hits = config.flatMap((rel) =>
      codeStrings(readFileSync(join(ROOT, rel), 'utf8'), rel)
        .filter(capsPermit2)
        .map((s) => `${rel}: ${s}`),
    )
    expect(hits).toEqual([])
  })

  it.runIf(PERMIT2_CALLERS.length === 0)('useApproval plans only `exact` (or nothing), so no Permit2 cap string behind a permit2 plan can show', () => {
    const source = readFileSync(join(ROOT, 'src/hooks/useApproval.ts'), 'utf8')
    const methods = plannedMethods(source)
    expect(methods.length).toBeGreaterThan(0)
    expect(methods.filter((m) => m !== 'exact' && m !== 'null')).toEqual([])
    // planApproval (approvals.ts) is the function that can return 'permit2': nothing outside its own file may call it.
    const planners = walk('src', /\.tsx?$/).filter((rel) => rel !== APPROVALS && referencesName(readFileSync(join(ROOT, rel), 'utf8'), rel, 'planApproval'))
    expect(planners).toEqual([])
  })

  it.runIf(PERMIT2_CALLERS.length === 0).each([
    ['v1 landing', () => render(<><LandingPage onLaunchApp={noop} /><LandingBelowFold onLaunchApp={noop} /></>), 'Institutional-Grade'],
    ['v2 landing', () => render(<LandingV2 onLaunchApp={noop} />), 'Institutional-Grade'],
    ['v1 Docs', () => render(<DocsPage />), 'Chainlink Oracle Validation'],
    ['v2 Docs', () => render(<DocsTabV2 />), 'Chainlink Oracle Validation'],
  ])('the rendered %s claims no Permit2 cap', (_name, mount, anchor) => {
    const text = mount().container.textContent ?? ''
    expect(text).toContain(anchor)
    expect(text.match(new RegExp(PERMIT2_CAP_RE.source, 'gi')) ?? []).toEqual([])
  })
})

describe('the guard itself (so a green run means something)', () => {
  it('flags each sentence the site used to show', () => {
    for (const old of [
      'Post-execution verified',
      'POST-SWAP',
      'Post-Execution Validation',
      'Transfer event logs verify actual output vs expected.',
      'Shortfall above 2% triggers a P0 alert and the source is auto-disabled.',
      'post-execution-shortfall',
      'the source is automatically disabled',
    ]) {
      expect(claimsIn([old]), old).toHaveLength(1)
    }
  })

  it('flags the claim reworded (round 2): one example per wording it must catch', () => {
    for (const reworded of [
      'Post-trade monitoring of every route',
      'post-fill checks',
      'Every fill is verified after the swap lands.',
      'We compare what you got once the trade settles.',
      'After each swap, the output is checked against the quote.',
      'Once your trade confirms we validate the price.',
      'The received amount is compared with the quote.',
      'We verify the delivered output on-chain.',
      'Execution verification on every trade',
      'Settlement checks on-chain',
      'An alert fires when the actual fill falls short.',
    ]) {
      expect(claimsIn([reworded]), reworded).toHaveLength(1)
    }
  })

  it('flags the wordings A112b R2-4 found unmatched, verb before or after the moment', () => {
    for (const reworded of [
      'We verify your output after the transaction.',
      'Once each transaction is mined, we check the amount.',
      'We compare what you got after it settles.',
      'Once it settles, the price is verified.',
      'The price is validated after it lands.',
      'Once it lands we audit the fill.',
      'Every route is monitored after confirmation.',
      'After the confirmation, balances are reconciled.',
      'We double-check your balance after the swap.',
      'Double check: once the trade settles',
      'After each swap, we make sure the price was fair.',
      'The app makes sure you were paid after it lands.',
      'Making sure, after the transaction, that nothing was lost',
    ]) {
      expect(claimsIn([reworded]), reworded).toHaveLength(1)
    }
  })

  it('leaves the pre-trade copy alone', () => {
    expect(
      claimsIn([
        'Deviations above 3% are blocked automatically, before your trade happens, not after.',
        'Pre-swap simulation passed: transaction verified safe',
        'security layers that protect users at every stage of a trade',
        'Your balance updates after the swap confirms.',
        'Check your wallet after the swap.',
        'Every quote is checked against Chainlink price feeds before execution.',
        'You received 1,000 USDC',
        'Double-check the address before you send.',
        'Make sure you have enough ETH for gas.',
        'Make sure the amount is right. After the transaction you can see it in your wallet.',
        'Your transaction was sent. Waiting for confirmation.',
        'We check the price before your transaction.',
      ]),
    ).toEqual([])
  })

  it('Permit2: flags the cap wording the site has (or had), and leaves the plain Permit2 copy alone', () => {
    for (const capped of [
      'Permit2 signature deadline and allowance expiry caps',
      'Permit2 Signature: Deadline capped at 30 min. Never sign Permit2 requests from unknown dApps.',
      'Legitimate (TeraSwap): exact swap amount, 24h expiry, spender is Permit2 contract',
      'Permit2 approvals expire after 24 hours',
    ]) {
      expect(PERMIT2_CAP_RE.test(capped), capped).toBe(true)
    }
    for (const plain of [
      "Professional-grade RFQ system; uses Permit2's pull model for allowances.",
      'grant a direct, exact-amount ERC-20 allowance to the executor contract for the order total, never an infinite/max-uint approval, and not Permit2.',
      'About to sign a Permit2 approval',
      'TeraSwap only shows approvals granted to our contracts. To see Permit2 allowances and approvals granted to other dApps, check',
    ]) {
      expect(PERMIT2_CAP_RE.test(plain), plain).toBe(false)
    }
  })

  it('Permit2: an import, a call or a re-export is a caller; the declaration, a comment or a string is not', () => {
    expect(referencesName("import { getPermit2Deadline } from '@/lib/approvals'", 'a.ts', 'getPermit2Deadline')).toBe(true)
    expect(referencesName('const d = approvals.getPermit2Expiration()', 'a.ts', 'getPermit2Expiration')).toBe(true)
    expect(referencesName("export { getPermit2Deadline } from './approvals'", 'a.ts', 'getPermit2Deadline')).toBe(true)
    expect(referencesName('export function getPermit2Deadline(): bigint { return 0n }', 'a.ts', 'getPermit2Deadline')).toBe(false)
    expect(referencesName('// getPermit2Deadline()\nexport {}', 'a.ts', 'getPermit2Deadline')).toBe(false)
    expect(referencesName("export const S = 'getPermit2Deadline'", 'a.ts', 'getPermit2Deadline')).toBe(false)
  })

  it('Permit2: reads each setPlan argument, and refuses one it cannot read', () => {
    expect(plannedMethods("setPlan(null); setPlan({ method: 'exact', label: 'x' })")).toEqual(['null', 'exact'])
    expect(plannedMethods("setPlan({ method: 'permit2', needsOnChainApprove: false })")).toEqual(['permit2'])
    expect(plannedMethods('setPlan(planApproval(a, b, c))')).toEqual(['?'])
    expect(plannedMethods("setPlan({ ...base, method: 'exact' })")).toEqual(['?'])
    expect(plannedMethods('setPlan({ method })')).toEqual(['?'])
  })

  it('reads strings and JSX text, never comments', () => {
    const source = "// post-execution validator\nexport const A = () => <p>Post-swap {`shortfall ${1}`}</p> /* auto-disabled */\n"
    expect(claimsIn(codeStrings(source, 'a.tsx'))).toEqual(['Post-swap', 'shortfall'])
  })

  it('counts an import or an HTTP call as a caller, and a comment as none', () => {
    expect(callsValidator("import { validateExecution } from '@/lib/post-execution-validator'", 'a.ts')).toBe(true)
    expect(callsValidator("await import('../post-execution-validator')", 'a.mjs')).toBe(true)
    expect(callsValidator("await fetch(`${base}/api/monitor/validate-execution`, { method: 'POST' })", 'a.ts')).toBe(true)
    expect(callsValidator('      run: curl -X POST "$URL/api/monitor/validate-execution"', 'a.yml')).toBe(true)
    expect(callsValidator('// see post-execution-validator and monitor/validate-execution\nexport {}', 'a.ts')).toBe(false)
    expect(callsValidator('# see /api/monitor/validate-execution', 'a.yml')).toBe(false)
    expect(callsValidator("export const PROOF = 'src/lib/post-execution-validator.ts'", 'a.ts')).toBe(false)
    expect(callsValidator("export { validateExecution } from './post-execution-validator'", 'a.ts')).toBe(true)
    expect(callsValidator("const m = require('./post-execution-validator.ts')", 'a.cjs')).toBe(true)
  })
})
