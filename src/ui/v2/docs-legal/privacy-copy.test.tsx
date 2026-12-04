// @vitest-environment jsdom
/**
 * [fix/user-ip-privacy] The Privacy Policy (§3.2, §5, §8), the Docs "Privacy" section and the Help answers say what is
 * relayed and what is not — the same sentences in v1 and v2 — and no longer say the three things that were not true:
 * "we do not collect or store your … IP address" (as an absolute), "your browser never makes direct requests", and
 * "we do not employ any third-party analytics … scripts".
 *
 * The five sentences are the owner's wording (product-claims.ts). Here they are checked where a reader meets them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => 1 }))

beforeAll(() => {
  window.scrollTo = (() => {}) as typeof window.scrollTo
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

import LegalPage from '@/components/LegalPage'
import DocsPage from '@/components/DocsPage'
import { LegalPageV2 } from './LegalPageV2'
import { DocsTabV2 } from './DocsTabV2'
import {
  PRIVACY_DIRECT_NOTE,
  PRIVACY_IP_STORAGE_NOTE,
  PRIVACY_LOCAL_COPIES_NOTE,
  PRIVACY_LOCAL_STORAGE_NOTE,
  PRIVACY_PROVIDERS_NOTE,
  PRIVACY_PROXY_CLAIM,
  PRIVACY_PUBLIC_ANALYTICS_NOTE,
  PRIVACY_WALLET_ADVICE,
  PRIVACY_WALLET_STORAGE_NOTE,
} from '@/config/product-claims'

afterEach(cleanup)

/** Visible text with whitespace collapsed (JSX line breaks are not sentence breaks). */
const textOf = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

/** The text of one Privacy Policy section: from its heading up to the next section heading. */
function section(container: HTMLElement, id: string): string {
  const heading = container.querySelector(`#${id}`)
  expect(heading, `section #${id}`).not.toBeNull()
  const parts: string[] = []
  for (let el = heading!.nextElementSibling; el && !/^pp-|^tos-/.test(el.id); el = el.nextElementSibling) parts.push(textOf(el))
  return parts.join(' ')
}

const LEGAL = [
  ['v1', () => render(<LegalPage type="privacy" />).container],
  ['v2', () => render(<LegalPageV2 type="privacy" />).container],
] as const
const DOCS = [
  ['v1', () => render(<DocsPage />).container],
  ['v2', () => render(<DocsTabV2 />).container],
] as const

describe.each(LEGAL)('Privacy Policy — %s', (_ui, mount) => {
  it('§3.2 says IPs are not stored and only hashed for rate limiting, and that wallet addresses are stored', () => {
    const collect = section(mount(), 'pp-collect')
    expect(collect).toContain('We do not collect or store your name, email address, home address, or date of birth.')
    expect(collect).toContain(PRIVACY_IP_STORAGE_NOTE)
    expect(collect).toContain(PRIVACY_WALLET_STORAGE_NOTE)
    expect(collect).not.toMatch(/email address, IP address, home address/) // the old absolute list
  })

  it('§5 opens with what is relayed, then names what is and is not', () => {
    const proxy = section(mount(), 'pp-proxy')
    expect(proxy.startsWith(PRIVACY_PROXY_CLAIM)).toBe(true)
    expect(proxy).toContain('What is relayed: Token balance checks, ERC-20 allowance reads, transaction receipt polling, Chainlink price feed queries, custom token imports, token logos, and all swap/quote requests to aggregator APIs')
    expect(proxy).toContain(`What is not relayed (by design): ${PRIVACY_DIRECT_NOTE} ${PRIVACY_WALLET_ADVICE}`)
    expect(proxy).toContain('MetaMask’s, if you pair the MetaMask mobile app from a browser without the extension')
    expect(proxy).toContain('Reown’s wallet directory, if you open WalletConnect’s own wallet list')
  })

  it('§5 no longer promises what the browser "never" does, or "maximum privacy"', () => {
    const proxy = section(mount(), 'pp-proxy')
    expect(proxy).not.toMatch(/shields your IP address|your browser never makes direct requests|What is (not )?protected|maximum privacy/i)
  })

  // [fix/privacy-no-usage-tracking] Vercel Web Analytics is removed (package, <Analytics />, built chunks): §8 says there is none.
  // [fix/privacy-leftovers-a78b S-8] §8 also names the providers that carry every request.
  it('§8 says: no cookies for visitors, no analytics service, no ad scripts, no browser error-reporting service; the browser storage list is 3.3; Vercel and Cloudflare carry every request', () => {
    const cookies = section(mount(), 'pp-cookies')
    expect(cookies).toContain('The Interface sets no cookies for visitors, uses no analytics service, and runs no advertising scripts.')
    expect(cookies).toContain('No third-party error-reporting or session-replay service runs in your browser.')
    expect(cookies).toContain('What the Interface keeps in your browser is listed in section 3.3.')
    expect(cookies).toContain(PRIVACY_PROVIDERS_NOTE)
    expect(PRIVACY_PROVIDERS_NOTE).toBe(
      'Our hosting and network providers, Vercel and Cloudflare, process every request to the Interface, including your IP address, in order to deliver it, under their own policies. We do not ask them for analytics.',
    )
    expect(cookies).not.toMatch(/remains on your device|used solely for your convenience/i)
    expect(cookies).not.toMatch(/page views|in aggregate/i)
    expect(cookies).not.toMatch(/do not employ any third-party analytics/i)
  })

  // [fix/privacy-leftovers-a78b S-10] §6 says what the public Analytics tab and the per-address routes expose.
  it('§6 says the Analytics data is public, shows no wallet address, and that anyone with an address can request its swap statistics and export', () => {
    const sharing = section(mount(), 'pp-sharing')
    expect(sharing).toContain(PRIVACY_PUBLIC_ANALYTICS_NOTE)
    // [S-22] Sentence 2 also says the amounts and dollar value are in the data, and that every listed trade shows its wallet on-chain.
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).toContain(
      "The tab does not display wallet addresses or amounts; the data behind it holds each trade's amounts and dollar value and each address shortened to its first six and last four characters, and every swap or order fill it lists is a public blockchain transaction that shows the wallet behind it.",
    )
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).toContain('shortened to its first six and last four characters')
    // [S-13] What needs no signature and what does: each clause is proved against its route in product-claims.ts.
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).toContain(
      'Anyone who knows a wallet address can also request, with no signature from that wallet, the swap history, swap statistics and swap export the site holds for that address, the records of its executed, cancelled, expired or failed orders (without the signature that authorised each order), and a count of its orders by status; open orders and the DCA fills in a wallet\'s history need a signature from that wallet; the fills of a finished order can be read with its record.',
    )
    // [fix/order-signature-not-returned] No read route returns the order signature any more (orders-read-no-signature.test.ts).
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).not.toMatch(/signatures included/i)
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).not.toMatch(/as they appear on-chain/i)
    // [A87 S-1] The old clause said every DCA fill needs a signature; a finished order's fills need none (orders-privacy-clause.test.ts).
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).not.toContain('open orders and DCA fills need a signature')
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).not.toContain('\u2014')
    expect(PRIVACY_PUBLIC_ANALYTICS_NOTE).not.toContain('\u2013')
  })
})

// [fix/user-ip-privacy A76 S-2] §3.3 said the local data "is never transmitted to our servers" — true of the browser's
// copy, false of the swaps and orders themselves (POSTed to /api/log-swap and /api/orders, read back by /api/history).
describe.each(LEGAL)('Privacy Policy §3.3 — %s', (_ui, mount) => {
  it("says the local copies stay local AND that every swap and order is stored server-side (the Auditor's wording)", () => {
    const collect = section(mount(), 'pp-collect')
    expect(collect).toContain(
      'The copies of your orders and order activity stay in your browser and are never uploaded as such. Separately, every swap and order you make is sent to our server and stored with your wallet address (see 3.2); that server record is what the History tab shows.',
    )
    expect(collect).not.toMatch(/never transmitted to our servers|remains exclusively on your device/i)
  })

  // [fix/privacy-leftovers-a78b S-9] The list is the code's: see "the browser-storage list is exactly what the code writes" below.
  it('lists what the app writes to local and session storage, says what is memory only, and calls the wallet libraries\' entries theirs', () => {
    const collect = section(mount(), 'pp-collect')
    expect(collect).toContain(PRIVACY_LOCAL_STORAGE_NOTE)
    expect(collect).toContain(PRIVACY_LOCAL_COPIES_NOTE)
    for (const phrase of [
      'your theme',
      'the tokens you import',
      'your currency choice',
      'your currency choice (dollars or euros), whether you turned on order notifications',
      'order notifications',
      'the ids of orders you dismissed',
      'encrypted copies of your orders and of your order activity',
      'the direction in which you read the exchange rate',
      'whether the intro has played',
      'the signature that authorises reads of your orders, which is sent to our server with those reads',
      'Slippage settings, swap history, and active approvals are held in memory only',
      // [S-17] The worker caches pages (network-first navigations, sw.js:112-121) as well as static assets, and never the API (sw.js:51).
      "A service worker keeps the site's own pages and static files in your browser's cache and does not cache requests to our API.",
      // [S-18] Said once, with IndexedDB named and the before-you-connect writes owned up to.
      "The wallet libraries the Interface uses keep their own entries in your browser's storage and IndexedDB, such as the wallet you last connected, and some write theirs when the page loads, before you connect a wallet; those entries are theirs.",
    ]) expect(collect, phrase).toContain(phrase)
    // [fix/remove-permit2] The app writes no Permit2 explainer entry (the explainer is gone), so the list names none.
    expect(collect).not.toMatch(/Permit2|explainer/i)
    // The old list named three things the app does not store.
    expect(collect).not.toMatch(/remember your preferences, such as imported tokens, slippage settings, swap history/i)
  })
})

describe('§3.3 is backed by the code: swaps and orders reach our server, and the History tab reads it back', () => {
  it('v1 and v2 History read /api/history; swaps are logged to /api/log-swap; orders are created at /api/orders', async () => {
    const { readFileSync } = await import('node:fs')
    const read = (f: string) => readFileSync(f, 'utf8')
    // Real calls, not comments: a `fetch(` of the route.
    expect(read('src/components/WalletHistory.tsx')).toMatch(/fetch\(\s*[`'"]\/api\/history/)
    expect(read('src/ui/v2/history/use-wallet-history.ts')).toMatch(/fetch\(\s*[`'"]\/api\/history/)
    expect(read('src/lib/analytics.ts')).toMatch(/fetch\(\s*'\/api\/log-swap'/)
    expect(read('src/lib/order-engine/supabase.ts')).toMatch(/fetch\(\s*'\/api\/orders'/)
  })
})

// [fix/user-ip-privacy A76 S-1] §6 said quotes go "via our server-side proxy" while the signed CoW order went from the
// browser to api.cow.fi. Both now go through our server; §6 says so for the signed order too.
describe.each(LEGAL)('Privacy Policy §6 — %s', (_ui, mount) => {
  it('names the signed CoW Protocol order among what our server relays', () => {
    const sharing = section(mount(), 'pp-sharing')
    expect(sharing).toContain(
      'When you request a swap quote, or submit a CoW Protocol order you have signed, the Interface sends your wallet address and transaction parameters (for a CoW Protocol order, the signed order itself) to the APIs of third-party aggregator and DEX protocols via our server-side proxy. Your IP address is not exposed to these services.',
    )
  })

  // [fix/privacy-no-usage-tracking, owner 2026-11-12] a reservation, not a practice; no analytics provider is named.
  it('reserves disclosure of the 3.2 records when a law or a valid legal order requires it, and names no analytics provider', () => {
    const sharing = section(mount(), 'pp-sharing')
    expect(sharing).toContain('We may disclose the records described in section 3.2 when a law or a valid legal order requires it.')
    expect(sharing).not.toMatch(/analytics provider|screen/i)
  })
})

// [fix/privacy-no-usage-tracking] The site stops recording how visitors use it; §3 says only what the code does.
describe.each(LEGAL)('Privacy Policy §3 and no usage tracking — %s', (_ui, mount) => {
  it('§3.1 says we read public on-chain data for the connected address, and no longer claims wallet screening', () => {
    const collect = section(mount(), 'pp-collect')
    expect(collect).toContain('we read publicly-available blockchain data for the connected address, such as token balances and allowances, and we look up the orders and swap history our server holds for that address (see 3.2), to show them to you.')
    expect(collect).not.toMatch(/screen wallet|blockchain analytics provider/i)
  })

  it('§3.2 says we do not record pages or clicks, collect device, OS or browser, set no tracking cookies and use no analytics service', () => {
    const collect = section(mount(), 'pp-collect')
    expect(collect).toContain('Our own code does not record the pages you view or your clicks, and it does not collect your device type, operating system, or browser. The Interface sets no tracking cookies and uses no analytics service.')
    expect(collect).not.toMatch(/Vercel|page views|in aggregate/i)
    expect(collect).toContain('We do not collect or store your name, email address, home address, or date of birth.')
    expect(collect).toContain(PRIVACY_IP_STORAGE_NOTE)
    expect(collect).toContain(PRIVACY_WALLET_STORAGE_NOTE)
    expect(PRIVACY_WALLET_STORAGE_NOTE).toMatch(/orders, swap history and quotes/)
    expect(collect).toContain("Each quote you request on the swap screen, including its automatic refresh, is logged with its token pair, amount, and the sources' answers; the log carries your wallet address when a wallet is connected and no identifier when none is.")
    expect(collect).not.toMatch(/may automatically collect|general usage patterns\./i)
  })

  it('no other section promises screening, usage analysis or analytics-provider sharing', () => {
    const c = mount()
    const all = textOf(c)
    expect(all).not.toMatch(/Screen wallets|Analyze usage patterns|blockchain analytics providers|automatically collected technical data/i)
  })
})

// [fix/privacy-no-usage-tracking A78 S-5] §10 promised deletion "only for as long as necessary"; the code has no job that deletes anything.
describe.each(LEGAL)('Privacy Policy §10 — %s', (_ui, mount) => {
  it('says records are kept until the visitor asks for deletion or we no longer need them, with no fixed period', () => {
    const retention = section(mount(), 'pp-retention')
    expect(retention).toContain('We keep the records described in section 3.2 until you ask us to delete them (see section 11) or we no longer need them; no fixed deletion period applies.')
    expect(retention).toContain('On-chain data exists permanently on public blockchains, which we cannot modify or delete.')
    expect(retention).not.toMatch(/only for as long as necessary/i)
  })
})

describe('"no cookies for visitors" is backed by the code', () => {
  it('the only cookie the app sets is ts_ui, from the owner-only /api/admin/ui-version route; nothing in the page writes one', async () => {
    const { execFileSync } = await import('node:child_process')
    const { resolve } = await import('node:path')
    const root = resolve(__dirname, '../../../..')
    const out = execFileSync('grep', ['-rnE', 'document\\.cookie|cookies\\.set\\(|cookieStorage|[sS]et-[cC]ookie', 'src', '--include=*.ts', '--include=*.tsx', '-l'], { cwd: root, encoding: 'utf8' })
    const files = out.split('\n').filter((f) => f && !/\.test\.tsx?$/.test(f))
    expect(files).toEqual(['src/app/api/admin/ui-version/route.ts'])
  })

  it('no page, layout or provider names the Vercel analytics script or package any more', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const root = resolve(__dirname, '../../../..')
    expect(readFileSync(resolve(root, 'src/app/layout.tsx'), 'utf8')).not.toMatch(/analytics/i)
    expect(readFileSync(resolve(root, 'package.json'), 'utf8')).not.toContain('@vercel/analytics')
  })
})

// The owner's typography rule for Privacy, Terms and every privacy claim: no em dash, no spaced en dash.
const BAD_DASH = /\u2014|\s\u2013\s/
describe('Privacy, Terms and the privacy claims carry no em dash and no spaced en dash', () => {
  it.each([
    ['v1 privacy', () => render(<LegalPage type="privacy" />).container],
    ['v1 terms', () => render(<LegalPage type="terms" />).container],
    ['v2 privacy', () => render(<LegalPageV2 type="privacy" />).container],
    ['v2 terms', () => render(<LegalPageV2 type="terms" />).container],
  ] as const)('%s', (_name, mount) => {
    expect(textOf(mount())).not.toMatch(BAD_DASH)
  })

  it('every PRIVACY_* claim constant', async () => {
    const claims = (await import('@/config/product-claims')) as Record<string, unknown>
    const privacy = Object.entries(claims).filter(([k, v]) => k.startsWith('PRIVACY_') && typeof v === 'string')
    expect(privacy.length).toBeGreaterThanOrEqual(6)
    for (const [k, v] of privacy) expect(v as string, k).not.toMatch(BAD_DASH)
  })
})

describe('Privacy Policy — v1 and v2 carry the same sections, word for word', () => {
  // One UI mounted at a time: with both in the document the section ids exist twice, and jsdom's `#id` lookup inside
  // the second container then finds nothing.
  it.each(['pp-collect', 'pp-proxy', 'pp-sharing', 'pp-cookies'])('%s', (id) => {
    const v1 = section(render(<LegalPage type="privacy" />).container, id)
    cleanup()
    const v2 = section(render(<LegalPageV2 type="privacy" />).container, id)
    expect(v1.length).toBeGreaterThan(200)
    expect(v2).toBe(v1)
  })
})

describe.each(DOCS)('Docs "Privacy" — %s', (_ui, mount) => {
  const privacy = (c: HTMLElement) => textOf(c.querySelector('#privacy'))

  it('opens with what is relayed', () => {
    expect(privacy(mount())).toContain(PRIVACY_PROXY_CLAIM)
  })

  it('describes the proxy as it is: every chain, a read-only allow-list, no direct fallback, hashed rate-limit keys', () => {
    const p = privacy(mount())
    expect(p).toContain('There is no direct fallback: if the proxy is unreachable the read fails rather than going around it.')
    expect(p).toContain('Method Policy (Read-Only Allow-List)')
    expect(p).toContain('relays only a fixed list of read-only methods per chain')
    // [A76 S-3] eth_getLogs is off the allow-list: Docs 03 no longer lists logs among the relayed reads.
    expect(p).toContain('(balances, contract calls, receipts, blocks, fee data)')
    expect(p).toContain('Token logos are fetched by our server too and served from our own address.')
    // [A76 S-1] Docs 02: the signed CoW order and its tracking are relayed too.
    expect(p).toContain('and a CoW Protocol order you sign is submitted and tracked through /api/cow. Quote, swap and order requests do not go directly from your browser to these services.')
    expect(p).toContain(PRIVACY_IP_STORAGE_NOTE)
    expect(p).toContain('/api/token-logo')
  })

  it('says what cannot be relayed, and that wallet addresses are stored', () => {
    const p = privacy(mount())
    expect(p).toContain(`What We Cannot Relay${PRIVACY_DIRECT_NOTE} ${PRIVACY_WALLET_ADVICE}`)
    expect(p).toContain(`Note: ${PRIVACY_DIRECT_NOTE} ${PRIVACY_WALLET_ADVICE} ${PRIVACY_WALLET_STORAGE_NOTE}`)
  })

  it('no longer describes a blacklist, a direct-RPC fallback, or "maximum privacy"', () => {
    const p = privacy(mount())
    expect(p).not.toMatch(/Blacklist|whack-a-mole|Graceful Degradation|falls back to direct RPC|maximum privacy|privacy-preserving architecture that protects/i)
  })
})

describe('Docs "Privacy" — v1 and v2 carry the same text', () => {
  it('the whole section matches once the step numbering glue is normalised', () => {
    const norm = (c: HTMLElement) => textOf(c.querySelector('#privacy')).replace(/\s+/g, '')
    const v1 = norm(render(<DocsPage />).container)
    cleanup()
    const v2 = norm(render(<DocsTabV2 />).container)
    expect(v1.length).toBeGreaterThan(1_500)
    expect(v2).toBe(v1)
  })
})
