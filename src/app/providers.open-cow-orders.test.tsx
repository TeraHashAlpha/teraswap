// @vitest-environment jsdom
/**
 * [203b R1] The record of a CoW order leaves the browser's storage when the order has ended, on ANY page: the real `Providers` tree is
 * what every v1 and v2 page sits under, and here it holds no swap card and no connected wallet.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

vi.mock('@/lib/rpc-guarded-transport', async () => (await import('@/test-utils/rpc-harness')).mockGuardedTransportModule())
vi.mock('@/components/BackgroundMusic', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/docs' }))

const KEY = 'teraswap:open-cow-orders'
const record = (uid: string, validTo: number) => ({ uid, chainId: 8453, account: `0x${'a1'.repeat(20)}`, sellToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6, sellAmount: '1000000000', validTo, known: true })
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as unknown

beforeAll(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } })
  vi.stubEnv('NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID', 'test_projectid_0123456789abcdef')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })))
})
beforeEach(() => { window.localStorage.clear() })
afterEach(() => { cleanup() })

describe('Providers: an ended CoW order leaves the storage on any page', () => {
  it('[203b R1] a page without a swap card: the ended record goes, the open one stays, and the last one takes the key', async () => {
    const { default: Providers } = await import('@/app/providers')
    const now = Math.floor(Date.now() / 1000)
    const open = record('0x02', now + 1200)
    window.localStorage.setItem(KEY, JSON.stringify([record('0x01', now - 86_400), open]))
    render(<Providers><p>Docs</p></Providers>)
    await vi.waitFor(() => expect(stored()).toEqual([open]), { timeout: 10_000 })

    cleanup()
    window.localStorage.setItem(KEY, JSON.stringify([record('0x01', now - 86_400)]))
    render(<Providers><p>Privacy</p></Providers>)
    await vi.waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 10_000 })
  }, 30_000)
})
