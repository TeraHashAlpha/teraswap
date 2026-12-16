// @vitest-environment jsdom
/**
 * [P168] usePortfolio — combines on-chain balances with USD prices.
 *
 * The hook is the seam between TokenSelector's balance-reading shape
 * and the new Portfolio tab; every branch worth pinning lives here:
 *
 *   - wallet disconnected → empty tokens, no fetch
 *   - wallet connected → ETH + ERC-20s with prices applied
 *   - zero-balance tokens are filtered out
 *   - sort order: known USD value descending, nulls last by symbol
 *   - DefiLlama failure → priceUsd/valueUsd null, totalValueUsd ignores nulls
 *   - isLoading transitions true → false after prices resolve
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'

// ─── Wagmi mocks (hoisted) ───────────────────────────────

interface AccountMock {
  address: `0x${string}` | undefined
  isConnected: boolean
  chain: { id: number; name: string }
}
let accountMock: AccountMock = {
  address: '0x1111111111111111111111111111111111111111',
  isConnected: true,
  chain: { id: 1, name: 'mainnet' },
}

interface BalanceMock {
  data: { value: bigint; decimals: number; symbol: string; formatted: string } | undefined
  isLoading: boolean
  isError: boolean
}
let balanceMock: BalanceMock = {
  data: { value: 2n * 10n ** 18n, decimals: 18, symbol: 'ETH', formatted: '2.0' },
  isLoading: false,
  isError: false,
}

interface ReadContractsMock {
  data: Array<{ status: 'success' | 'failure'; result?: bigint }> | undefined
  isLoading: boolean
  isError: boolean
}
let readContractsMock: ReadContractsMock = {
  data: undefined,
  isLoading: false,
  isError: false,
}

vi.mock('wagmi', () => ({
  useAccount: vi.fn(() => accountMock),
  useBalance: vi.fn(() => balanceMock),
  useReadContracts: vi.fn(() => readContractsMock),
}))

// ─── Tokens fixture ──────────────────────────────────────
// usePortfolio iterates DEFAULT_TOKENS in array order to map balances
// onto erc20Results positions. We pin a tiny known set here so the
// assertions don't depend on the production token list.

vi.mock('@/lib/tokens', async () => {
  const NATIVE_ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
  const USDC_ADDR = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
  const WBTC_ADDR = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599'
  const TOKENS = [
    { address: NATIVE_ETH, symbol: 'ETH', name: 'Ether', decimals: 18, logoURI: 'eth.png', category: 'Native' as const },
    { address: USDC_ADDR, symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: 'usdc.png', category: 'Stablecoin' as const },
    { address: WBTC_ADDR, symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8, logoURI: 'wbtc.png', category: 'Wrapped BTC' as const },
  ]
  return {
    DEFAULT_TOKENS: TOKENS,
    isNativeETH: (t: { address: string }) => t.address.toLowerCase() === NATIVE_ETH.toLowerCase(),
    CATEGORY_DISPLAY_ORDER: ['Native', 'Stablecoin', 'Wrapped BTC'],
    // [fix/user-ip-privacy] the real helper's exact output (src/lib/tokens.ts `importedTokenLogo`).
    importedTokenLogo: (address: string, chainId = 1) => `/api/token-logo?chainId=${chainId}&address=${address.toLowerCase()}`,
  }
})

vi.mock('@/lib/constants', async (importOriginal) => {
  // Partial: the chain registry (now in usePortfolio's import graph) needs the
  // real address constants; only CHAIN_ID stays pinned for the fixtures.
  const actual = await importOriginal<typeof import('@/lib/constants')>()
  return { ...actual, CHAIN_ID: 1 }
})

// [E-3] Chain plumbing mocks: the hook (and the standalone useTokenBalances it
// now delegates to) follow the ACTIVE chain. useActiveChainId derives from the
// wagmi account mock; isChainActive is true for both fixture chains; the BASE
// catalog is a 2-token fixture (native ETH + Base USDC, 6dp).
vi.mock('@/hooks/useChainId', () => ({
  useActiveChainId: () => accountMock.chain?.id ?? 1,
}))
vi.mock('@/lib/chains', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains')>()
  return { ...actual, isChainActive: () => true, DEFAULT_CHAIN_ID: 1 }
})
vi.mock('@/lib/chains/tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/tokens')>()
  const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
  const BASE_FIXTURE = [
    { address: NATIVE, symbol: 'ETH', name: 'Ether', decimals: 18, logoURI: 'eth.png', category: 'Native' },
    { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', name: 'USD Coin (Base)', decimals: 6, logoURI: 'usdc.png', category: 'Stablecoin' },
  ]
  return { ...actual, getChainTokenList: (id: number) => (id === 8453 ? BASE_FIXTURE : actual.getChainTokenList(id)) }
})

// ─── Module under test ───────────────────────────────────

import { usePortfolio } from './usePortfolio'
import { _resetPortfolioReads } from '@/lib/portfolio-reads'
import { _resetPortfolioPricesClient } from '@/lib/portfolio-prices-client'

// ─── Helpers ─────────────────────────────────────────────

const NATIVE_ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'.toLowerCase()
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'.toLowerCase()
const _WBTC = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599'.toLowerCase()

const fetchMock = vi.fn()

beforeEach(() => {
  // [goal 171] The page's reads are kept for 60 s per wallet and chain (module state): every test starts with none.
  _resetPortfolioReads()
  _resetPortfolioPricesClient()
  accountMock = {
    address: '0x1111111111111111111111111111111111111111',
    isConnected: true,
    chain: { id: 1, name: 'mainnet' },
  }
  balanceMock = {
    data: { value: 2n * 10n ** 18n, decimals: 18, symbol: 'ETH', formatted: '2.0' },
    isLoading: false,
    isError: false,
  }
  readContractsMock = {
    data: [
      { status: 'success', result: 1_000_000n * 10n ** 6n }, // 1_000_000 USDC
      { status: 'success', result: 0n },                       // 0 WBTC → filtered out
    ],
    isLoading: false,
    isError: false,
  }
  // URL-aware mock. The hook now hits two endpoints: discovery first
  // (/api/portfolio/tokens) and prices second (/api/portfolio/prices).
  // The base mock returns 503 for discovery so the existing test cases
  // exercise the multicall fallback path (Sprint 31 behaviour). Tests
  // that want to exercise the Alchemy path override the discovery
  // response per-case.
  fetchMock.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.startsWith('/api/portfolio/tokens')) {
      return Promise.resolve({
        ok: false,
        status: 503,
        json: async () => ({ error: 'unavailable' }),
      })
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        prices: { [NATIVE_ETH]: 3000, [USDC]: 1 },
      }),
    })
  })
  // Replace the global fetch used by usePortfolio.
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('usePortfolio', () => {
  it('returns no tokens when the wallet is disconnected', async () => {
    accountMock = { address: undefined, isConnected: false, chain: { id: 1, name: 'mainnet' } }
    balanceMock = { data: undefined, isLoading: false, isError: false }
    readContractsMock = { data: undefined, isLoading: false, isError: false }

    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.tokens).toEqual([])
    expect(result.current.totalValueUsd).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns held tokens with USD prices applied', async () => {
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.tokens.length).toBeGreaterThan(0))
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())

    const symbols = result.current.tokens.map((t) => t.token.symbol)
    expect(symbols).toContain('ETH')
    expect(symbols).toContain('USDC')
    const eth = result.current.tokens.find((t) => t.token.symbol === 'ETH')!
    expect(eth.priceUsd).toBe(3000)
    expect(eth.valueUsd).toBeCloseTo(6000, 5) // 2 ETH × $3000
  })

  it('filters out zero-balance tokens', async () => {
    const { result } = renderHook(() => usePortfolio())
    // Wait until the multicall fallback has produced the non-zero USDC row; only then is "WBTC
    // absent" a statement about the zero-balance filter rather than about a half-loaded list.
    await waitFor(() =>
      expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')).toBeDefined(),
    )
    expect(result.current.tokens.find((t) => t.token.symbol === 'WBTC')).toBeUndefined()
  })

  it('sorts known USD value descending; tokens without a price drop to the bottom', async () => {
    // Give USDC a price but not ETH, so ETH falls to the bottom by symbol.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [USDC]: 1 } }),
      })
    })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())

    const order = result.current.tokens.map((t) => t.token.symbol)
    expect(order[0]).toBe('USDC')
    expect(order[order.length - 1]).toBe('ETH')
    const eth = result.current.tokens.find((t) => t.token.symbol === 'ETH')!
    expect(eth.priceUsd).toBeNull()
    expect(eth.valueUsd).toBeNull()
  })

  it('handles DefiLlama API failure gracefully (all prices null)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
      }
      return Promise.resolve({ ok: false, status: 500, json: async () => ({}) })
    })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.isError).toBe(true))
    // Tokens still come back because balances are independent of pricing.
    expect(result.current.tokens.length).toBeGreaterThan(0)
    for (const t of result.current.tokens) {
      expect(t.priceUsd).toBeNull()
      expect(t.valueUsd).toBeNull()
    }
    expect(result.current.totalValueUsd).toBeNull()
  })

  it('sums only non-null valueUsd into totalValueUsd', async () => {
    // ETH priced, USDC not priced — total should be 2 × 3000 only.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [NATIVE_ETH]: 3000 } }),
      })
    })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    expect(result.current.totalValueUsd).toBeCloseTo(6000, 5)
    const usdc = result.current.tokens.find((t) => t.token.symbol === 'USDC')!
    expect(usdc.valueUsd).toBeNull()
  })

  it('starts isLoading=true then settles to false once prices resolve', async () => {
    const { result } = renderHook(() => usePortfolio())
    // First render emits pricesLoading=true while the effect runs.
    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.lastUpdated).toBeInstanceOf(Date)
  })

  // ── [P182] Alchemy discovery path ────────────────────────
  //
  // These tests flip the discovery endpoint to a 200 OK response. When
  // discovery is "available", the hook should:
  //   - source held tokens from /api/portfolio/tokens
  //   - keep DEFAULT_TOKENS metadata for curated addresses (better logos)
  //   - assign category 'Other' to non-default discoveries
  //   - NOT fire the wagmi multicall (the existing wagmi mocks must not be
  //     consulted in a way that produces results)

  const UNK = '0xDeadBeefDeadBeefDeadBeefDeadBeefDeadBeef'

  function discoveryAvailable(tokens: Array<{
    address: string
    symbol: string
    name: string
    decimals: number
    logoURI: string | null
    balance: string
    isDefault: boolean
  }>, prices: Record<string, number>) {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ tokens }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ prices }) })
    })
  }

  it('Alchemy available: discovered tokens appear in output', async () => {
    discoveryAvailable(
      [
        {
          address: USDC,
          symbol: 'USDC',
          name: 'USD Coin',
          decimals: 6,
          logoURI: 'usdc.png',
          balance: String(2000n * 10n ** 6n),
          isDefault: true,
        },
        {
          address: UNK.toLowerCase(),
          symbol: 'UNK',
          name: 'Unknown Coin',
          decimals: 18,
          logoURI: null,
          balance: String(10n * 10n ** 18n),
          isDefault: false,
        },
      ],
      { [USDC]: 1, [UNK.toLowerCase()]: 0.5 },
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    const symbols = result.current.tokens.map((t) => t.token.symbol)
    expect(symbols).toContain('USDC')
    expect(symbols).toContain('UNK')
  })

  it('Alchemy available: DEFAULT tokens use curated metadata, not Alchemy metadata', async () => {
    discoveryAvailable(
      [
        {
          address: USDC,
          // Deliberately wrong metadata to prove curated overrides win.
          symbol: 'WRONG_USDC',
          name: 'Wrong Name',
          decimals: 99,
          logoURI: 'fake.png',
          balance: String(2000n * 10n ** 6n),
          isDefault: true,
        },
      ],
      { [USDC]: 1 },
    )
    const { result } = renderHook(() => usePortfolio())
    // Wait for the discovered USDC itself — the native-ETH row (instant useBalance mock)
    // makes `tokens.length > 0` true before discovery resolves.
    await waitFor(() =>
      expect(result.current.tokens.find((t) => t.token.address.toLowerCase() === USDC)).toBeDefined(),
    )
    const usdc = result.current.tokens.find((t) => t.token.address.toLowerCase() === USDC)!
    // The curated DEFAULT_TOKENS entry — mocked above as { symbol: 'USDC',
    // decimals: 6 } — must win over what Alchemy returned.
    expect(usdc.token.symbol).toBe('USDC')
    expect(usdc.token.decimals).toBe(6)
  })

  it("Alchemy available: non-default tokens are assigned category 'Other'", async () => {
    discoveryAvailable(
      [
        {
          address: UNK.toLowerCase(),
          symbol: 'UNK',
          name: 'Unk',
          decimals: 18,
          logoURI: null,
          balance: String(1n * 10n ** 18n),
          isDefault: false,
        },
      ],
      {},
    )
    const { result } = renderHook(() => usePortfolio())
    // Wait for the discovered UNK row itself, not just "any row": the native-ETH row (instant
    // useBalance mock) makes `tokens.length > 0` true before discovery resolves.
    await waitFor(() =>
      expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')).toBeDefined(),
    )
    const unk = result.current.tokens.find((t) => t.token.symbol === 'UNK')!
    expect(unk.token.category).toBe('Other')
  })

  // [fix/user-ip-privacy] A discovered (non-catalog) holding must never carry a third-party image URL: the browser
  // would load it and hand the visitor's IP to that host. The fallback used to be 1inch's image host, and the
  // provider's own metadata `logo` (a URL on its CDN) was passed through untouched.
  it.each([
    ['no logo from discovery', null],
    ['a provider-CDN logo from discovery', 'https://static.alchemyapi.io/images/assets/825.png'],
    ['a protocol-relative logo', '//evil.example/logo.png'],
    ['a plain http logo', 'http://img.example/logo.png'],
    ['a data: URI', 'data:image/png;base64,AAAA'],
  ])('discovered holding with %s gets the same-origin /api/token-logo URL', async (_label, logoURI) => {
    discoveryAvailable(
      [{ address: UNK.toLowerCase(), symbol: 'UNK', name: 'Unk', decimals: 18, logoURI, balance: String(1n * 10n ** 18n), isDefault: false }],
      {},
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')).toBeDefined())
    const unk = result.current.tokens.find((t) => t.token.symbol === 'UNK')!
    expect(unk.token.logoURI).toBe(`/api/token-logo?chainId=1&address=${UNK.toLowerCase()}`)
  })

  it('discovered holding keeps a same-origin logo path the discovery route already returned', async () => {
    discoveryAvailable(
      [{ address: UNK.toLowerCase(), symbol: 'UNK', name: 'Unk', decimals: 18, logoURI: '/tokens/unk.png', balance: String(1n * 10n ** 18n), isDefault: false }],
      {},
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')).toBeDefined())
    expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')!.token.logoURI).toBe('/tokens/unk.png')
  })

  it('discovered holding on Base asks the logo route for Base, not mainnet', async () => {
    accountMock = { ...accountMock, chain: { id: 8453, name: 'base' } }
    discoveryAvailable(
      [{ address: UNK.toLowerCase(), symbol: 'UNK', name: 'Unk', decimals: 18, logoURI: null, balance: String(1n * 10n ** 18n), isDefault: false }],
      {},
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')).toBeDefined())
    expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')!.token.logoURI).toBe(
      `/api/token-logo?chainId=8453&address=${UNK.toLowerCase()}`,
    )
  })

  it('Alchemy 503: falls back to the multicall path (Sprint 31 behaviour)', async () => {
    // Default beforeEach mock already returns 503 for /tokens. We assert
    // that the multicall fixture (2 ETH + 1M USDC) is what surfaces.
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    const eth = result.current.tokens.find((t) => t.token.symbol === 'ETH')
    const usdc = result.current.tokens.find((t) => t.token.symbol === 'USDC')
    expect(eth).toBeDefined()
    expect(usdc).toBeDefined()
  })

  // ── [P195] Native ETH in Alchemy path ─────────────────────

  it('Alchemy available: native ETH balance is included alongside ERC-20 discoveries', async () => {
    discoveryAvailable(
      [
        {
          address: USDC,
          symbol: 'USDC',
          name: 'USD Coin',
          decimals: 6,
          logoURI: 'usdc.png',
          balance: String(2000n * 10n ** 6n),
          isDefault: true,
        },
      ],
      { [USDC]: 1, [NATIVE_ETH]: 3000 },
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    await waitFor(() => expect(result.current.tokens.length).toBeGreaterThanOrEqual(2))
    const symbols = result.current.tokens.map((t) => t.token.symbol)
    expect(symbols).toContain('ETH')
    expect(symbols).toContain('USDC')
    // ETH must be the first entry — prepended, not appended.
    expect(symbols[0]).toBe('ETH')
    const eth = result.current.tokens.find((t) => t.token.symbol === 'ETH')!
    expect(eth.balance).toBe(2n * 10n ** 18n) // 2 ETH from balanceMock
    expect(result.current.totalValueUsd).not.toBeNull()
    // 2 ETH × $3000 + 2000 USDC × $1 = $8000
    expect(result.current.totalValueUsd).toBeCloseTo(8000, 5)
  })

  // ── [P193] Consecutive-failure fallback ──────────────────

  it('Alchemy 502: first failure shows error, second triggers multicall fallback', async () => {
    // Persistent 502 from the discovery endpoint; prices remain healthy.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: false, status: 502, json: async () => ({}) })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [NATIVE_ETH]: 3000, [USDC]: 1 } }),
      })
    })
    const { result } = renderHook(() => usePortfolio())
    // First fetch: transient error, no fallback yet.
    await waitFor(() => expect(result.current.isError).toBe(true))
    // Manually trigger a re-fetch (equivalent to the next DISCOVERY_REFRESH_MS
    // tick). This is more reliable than fake timers given React Testing
    // Library's waitFor interaction with vi.useFakeTimers().
    await act(async () => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.isError).toBe(false))
    // Multicall fixture surfaces: 2 ETH + 1M USDC.
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    expect(result.current.tokens.find((t) => t.token.symbol === 'ETH')).toBeDefined()
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')).toBeDefined()
  })

  it('Alchemy recovery: fallback reverts to Alchemy path when discovery succeeds', async () => {
    // First two fetches return 502 → fallback engaged.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: false, status: 502, json: async () => ({}) })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [NATIVE_ETH]: 3000, [USDC]: 1 } }),
      })
    })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.isError).toBe(true))
    await act(async () => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.isError).toBe(false))
    // Now flip the discovery mock to a 200 — the next tick should re-enable
    // the Alchemy path and surface the discovered UNK token.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tokens: [
              {
                address: UNK.toLowerCase(),
                symbol: 'UNK',
                name: 'Unk',
                decimals: 18,
                logoURI: null,
                balance: String(5n * 10n ** 18n),
                isDefault: false,
              },
            ],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [UNK.toLowerCase()]: 7 } }),
      })
    })
    await act(async () => {
      result.current.refresh()
    })
    await waitFor(() =>
      expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')).toBeDefined(),
    )
    expect(result.current.isError).toBe(false)
  })

  it('Alchemy network error: counted as failure toward fallback threshold', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.reject(new TypeError('Failed to fetch'))
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [NATIVE_ETH]: 3000, [USDC]: 1 } }),
      })
    })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.isError).toBe(true))
    await act(async () => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.isError).toBe(false))
    expect(result.current.tokens.find((t) => t.token.symbol === 'ETH')).toBeDefined()
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')).toBeDefined()
  })

  it('Alchemy 429: counted as failure toward fallback threshold', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: false, status: 429, json: async () => ({}) })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [NATIVE_ETH]: 3000, [USDC]: 1 } }),
      })
    })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.isError).toBe(true))
    await act(async () => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.isError).toBe(false))
    expect(result.current.tokens.find((t) => t.token.symbol === 'ETH')).toBeDefined()
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')).toBeDefined()
  })

  it('Alchemy available: multicall (useReadContracts) is not consulted', async () => {
    discoveryAvailable(
      [
        {
          address: USDC,
          symbol: 'USDC',
          name: 'USD Coin',
          decimals: 6,
          logoURI: 'usdc.png',
          balance: String(1n * 10n ** 6n),
          isDefault: true,
        },
      ],
      { [USDC]: 1 },
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    // After P195 the Alchemy path also reads native ETH via useBalance(),
    // so ETH appears alongside the discovered USDC. The load-bearing
    // assertion is that the ERC-20 multicall (useReadContracts) is NOT
    // consulted — the USDC balance must be the discovery value (1 unit),
    // NOT the multicall fixture (1_000_000 units).
    const usdc = result.current.tokens.find((t) => t.token.symbol === 'USDC')!
    expect(usdc.balance).toBe(1n * 10n ** 6n)
    expect(result.current.tokens.find((t) => t.token.symbol === 'WBTC')).toBeUndefined()
  })

  it('Alchemy available: discovered token addresses are included in the price fetch', async () => {
    discoveryAvailable(
      [
        {
          address: UNK.toLowerCase(),
          symbol: 'UNK',
          name: 'Unk',
          decimals: 18,
          logoURI: null,
          balance: String(1n * 10n ** 18n),
          isDefault: false,
        },
      ],
      { [UNK.toLowerCase()]: 3 },
    )
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    // The non-default discovered address must have been passed to the
    // prices endpoint. Look through the fetch call log for a /prices URL
    // containing the address.
    const pricesCalls = fetchMock.mock.calls.filter((args: unknown[]) => {
      const u = args[0]
      return typeof u === 'string' && u.startsWith('/api/portfolio/prices')
    })
    expect(pricesCalls.length).toBeGreaterThan(0)
    // [P195] ETH is prepended on the Alchemy path so the UNK address may
    // land in any of the prices batches; we assert that some call contains
    // it rather than pinning to the first one.
    const concatenated = pricesCalls.map((c: unknown[]) => c[0] as string).join('|')
    expect(concatenated).toContain(UNK.toLowerCase())
  })

  it('Alchemy available: balance string is parsed to bigint correctly', async () => {
    const expectedBalance = 12_345_678_900_000_000n
    discoveryAvailable(
      [
        {
          address: UNK.toLowerCase(),
          symbol: 'UNK',
          name: 'Unk',
          decimals: 18,
          logoURI: null,
          balance: String(expectedBalance),
          isDefault: false,
        },
      ],
      {},
    )
    const { result } = renderHook(() => usePortfolio())
    // Wait for the discovered UNK row itself, not just "any row": the native-ETH row (instant
    // useBalance mock) makes `tokens.length > 0` true before discovery resolves.
    await waitFor(() =>
      expect(result.current.tokens.find((t) => t.token.symbol === 'UNK')).toBeDefined(),
    )
    const unk = result.current.tokens.find((t) => t.token.symbol === 'UNK')!
    expect(unk.balance).toBe(expectedBalance)
  })

  it('Alchemy available: >100 tokens triggers multiple batched price fetches', async () => {
    const many = []
    for (let i = 0; i < 150; i++) {
      const hex = (i + 1).toString(16).padStart(40, '0')
      many.push({
        address: `0x${hex}`,
        symbol: `T${i}`,
        name: `Token ${i}`,
        decimals: 18,
        logoURI: null,
        balance: String(1n * 10n ** 18n),
        isDefault: false,
      })
    }
    discoveryAvailable(many, {})
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.lastUpdated).not.toBeNull())
    const pricesCalls = fetchMock.mock.calls.filter((args: unknown[]) => {
      const u = args[0]
      return typeof u === 'string' && u.startsWith('/api/portfolio/prices')
    })
    // 150 + native ETH = 151 addresses → 2+ batches (the post-P195 Alchemy
    // path adds an ETH-arrival re-render that may emit a third batched
    // fetch). The load-bearing assertion is that batching happens at all;
    // a relaxed lower bound keeps the test stable across that re-render.
    expect(pricesCalls.length).toBeGreaterThanOrEqual(2)
  })
})


// ── [E-3] portfolio Base activation ──────────────────────────────────────────

describe('usePortfolio: chain-aware [E-3]', () => {
  const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'.toLowerCase()

  it('mainnet: discovery + prices requests carry chainId=1 (explicit, behavior-identical)', async () => {
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.tokens.length).toBeGreaterThan(0))
    const tokenCalls = fetchMock.mock.calls.filter((a: unknown[]) => String(a[0]).startsWith('/api/portfolio/tokens'))
    expect(tokenCalls.length).toBeGreaterThan(0)
    expect(String(tokenCalls[0][0])).toContain('chainId=1')
    await waitFor(() => {
      const priceCalls = fetchMock.mock.calls.filter((a: unknown[]) => String(a[0]).startsWith('/api/portfolio/prices'))
      expect(priceCalls.length).toBeGreaterThan(0)
      expect(String(priceCalls[0][0])).toContain('chainId=1')
    })
  })

  it('Base (8453) + Alchemy 503: the multicall fallback fetches BASE balances and prices thread chainId=8453', async () => {
    accountMock = {
      address: '0x1111111111111111111111111111111111111111',
      isConnected: true,
      chain: { id: 8453, name: 'base' },
    }
    // Discovery stays 503 (default mock) → fallback path. The wagmi mocks feed
    // the chain-aware fallback: native ETH 2.0 + one ERC-20 result that maps
    // positionally onto the BASE catalog fixture (Base USDC, 6dp).
    readContractsMock = {
      data: [{ status: 'success', result: 5_000_000n }], // 5 USDC (6dp) on Base
      isLoading: false,
      isError: false,
    }
    // [chore/copy-leftovers] Deterministic ordering. The hook starts on the Alchemy path (isAvailable=true) and
    // useBalance already supplies native ETH, so `tokens` is non-empty on the FIRST render — before the 503 has
    // switched it to the multicall fallback. The old `waitFor(tokens.length > 0)` was satisfied by that ETH-only
    // state and then raced the fetch continuation for USDC (flaky under parallel load). The 503 is now held
    // behind a gate: the pre-fallback state is asserted, the gate is released, and we wait for the postcondition.
    let releaseDiscovery!: () => void
    const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve })
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.startsWith('/api/portfolio/tokens')) {
        return discoveryGate.then(() => ({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }))
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: { [NATIVE_ETH]: 3000, [BASE_USDC]: 1 } }),
      })
    })

    const { result } = renderHook(() => usePortfolio())
    // Discovery was asked on the active chain (the effect fires inside renderHook's act, so this is synchronous).
    const tokenCalls = fetchMock.mock.calls.filter((a: unknown[]) => String(a[0]).startsWith('/api/portfolio/tokens'))
    expect(tokenCalls).toHaveLength(1)
    expect(String(tokenCalls[0][0])).toContain('chainId=8453')
    // Before the fallback: ETH only — non-empty, which is exactly what the old wait condition matched.
    expect(result.current.tokens.map((t) => t.token.symbol)).toEqual(['ETH'])

    await act(async () => { releaseDiscovery() })
    // Condition-based (no sleep): resolves the moment the multicall fallback has produced the Base ERC-20.
    await waitFor(() => expect(result.current.tokens.map((t) => t.token.symbol)).toContain('USDC'), { timeout: 5000 })

    const symbols = result.current.tokens.map((t) => t.token.symbol)
    expect(symbols).toContain('USDC') // the BASE-catalog USDC, not the mainnet one
    const usdc = result.current.tokens.find((t) => t.token.symbol === 'USDC')!
    expect(usdc.token.address.toLowerCase()).toBe(BASE_USDC)
    expect(usdc.balanceFormatted).toBe('5.0000')

    // Prices were asked on the active chain too.
    await waitFor(() => {
      const priceCalls = fetchMock.mock.calls.filter((a: unknown[]) => String(a[0]).startsWith('/api/portfolio/prices'))
      expect(priceCalls.length).toBeGreaterThan(0)
      expect(String(priceCalls[0][0])).toContain('chainId=8453')
    }, { timeout: 5000 })
  })
})

// ─── [fix/v1-maintenance C3] hidden-tab polling ───────────

describe('usePortfolio: hidden-tab polling [fix/v1-maintenance C3]', () => {
  const setVisibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const calls = (prefix: string) => fetchMock.mock.calls.filter((a: unknown[]) => String(a[0]).startsWith(prefix)).length
  const discovery = () => calls('/api/portfolio/tokens')
  const prices = () => calls('/api/portfolio/prices')
  const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    vi.useRealTimers()
    // back to jsdom's own (visible) value
    delete (document as unknown as Record<string, unknown>).visibilityState
  })

  it('baseline: a visible tab polls discovery and prices every 60 s', async () => {
    renderHook(() => usePortfolio())
    await settle()
    const d0 = discovery(); const p0 = prices()
    expect(d0).toBeGreaterThan(0); expect(p0).toBeGreaterThan(0)
    await advance(60_000)
    expect(discovery()).toBe(d0 + 1)
    expect(prices()).toBe(p0 + 1)
  })

  it('a hidden tab makes no discovery or price requests, however long it stays hidden', async () => {
    renderHook(() => usePortfolio())
    await settle()
    setVisibility('hidden')
    const d0 = discovery(); const p0 = prices()
    await advance(5 * 60_000)
    expect(discovery()).toBe(d0)
    expect(prices()).toBe(p0)
  })

  it('becoming visible again refreshes exactly once, then the 60 s cadence resumes', async () => {
    renderHook(() => usePortfolio())
    await settle()
    setVisibility('hidden')
    await advance(5 * 60_000)
    const d0 = discovery(); const p0 = prices()
    setVisibility('visible')
    await settle()
    expect(discovery()).toBe(d0 + 1)
    expect(prices()).toBe(p0 + 1)
    await advance(60_000)
    expect(discovery()).toBe(d0 + 2)
    expect(prices()).toBe(p0 + 2)
  })

  it('mounted while hidden: the initial load still happens, but no timer runs until the tab is visible', async () => {
    setVisibility('hidden')
    renderHook(() => usePortfolio())
    await settle()
    const d0 = discovery(); const p0 = prices()
    expect(d0).toBeGreaterThan(0); expect(p0).toBeGreaterThan(0)
    await advance(3 * 60_000)
    expect(discovery()).toBe(d0)
    expect(prices()).toBe(p0)
    setVisibility('visible')
    await settle()
    expect(discovery()).toBe(d0 + 1)
    expect(prices()).toBe(p0 + 1)
  })

  it('unmounting removes the visibilitychange listener (no request after unmount)', async () => {
    const { unmount } = renderHook(() => usePortfolio())
    await settle()
    unmount()
    const d0 = discovery(); const p0 = prices()
    setVisibility('hidden'); setVisibility('visible')
    await advance(2 * 60_000)
    expect(discovery()).toBe(d0)
    expect(prices()).toBe(p0)
  })
})

describe('usePortfolio: truncated discovery [fix/portfolio-tokens-view]', () => {
  const discoveryAnswering = (body: Record<string, unknown>) =>
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.startsWith('/api/portfolio/tokens')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => body })
      }
      return Promise.resolve({ ok: true, json: async () => ({ prices: { [NATIVE_ETH]: 3000, [USDC]: 1 } }) })
    })
  const usdcRow = { address: USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: null, balance: '1000000', isDefault: true }

  it('passes the route\'s truncated flag through', async () => {
    discoveryAnswering({ tokens: [usdcRow], truncated: true })
    const { result } = renderHook(() => usePortfolio())
    await waitFor(() => expect(result.current.truncated).toBe(true))
    expect(result.current.tokens.some((t) => t.token.symbol === 'USDC')).toBe(true)
  })

  it('is false when the route does not say so, and on the multicall fallback', async () => {
    discoveryAnswering({ tokens: [usdcRow] })
    const a = renderHook(() => usePortfolio())
    await waitFor(() => expect(a.result.current.tokens.some((t) => t.token.symbol === 'USDC')).toBe(true))
    expect(a.result.current.truncated).toBe(false)
    a.unmount()

    discoveryAnswering({ tokens: [usdcRow], truncated: true })
    fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: false, status: 503, json: async () => ({}) }))
    const b = renderHook(() => usePortfolio())
    await waitFor(() => expect(b.result.current.lastUpdated).not.toBeNull())
    expect(b.result.current.truncated).toBe(false)
  })
})

// ─── [goal 171] one shared read per wallet and chain ──────

describe('usePortfolio: one shared read per wallet and chain, kept 60 s [goal 171]', () => {
  const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
  const NOW = Date.parse('2026-12-15T10:00:00Z')
  const row = (address: string, symbol: string, balance: string) => ({ address, symbol, name: symbol, decimals: 6, logoURI: null, balance, isDefault: true })
  const rows: Record<number, unknown> = { 1: row(USDC, 'USDC', '2000000000'), 8453: row(BASE_USDC, 'USDC', '3000000000') }

  let tokenCalls: number[]
  let priceCalls: Array<{ chain: number; list: string[] }>
  let tokensAnswer: () => Response
  let pricesStatus: number

  const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })
  const switchTo = (id: number) => { accountMock = { ...accountMock, chain: { id, name: `chain ${id}` } } }

  beforeEach(() => {
    // Earlier tests of this file leave their hooks mounted (no auto cleanup here): unmount them, or they read the shared mocks below.
    cleanup()
    _resetPortfolioReads()
    _resetPortfolioPricesClient()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    tokenCalls = []
    priceCalls = []
    pricesStatus = 200
    fetchMock.mockReset() // also the one-shot answers an earlier test queued and never used
    let chainOfRead = 1
    tokensAnswer = () => reply(200, { tokens: [rows[chainOfRead]], truncated: false })
    fetchMock.mockImplementation((url: string) => {
      const q = new URL(url, 'http://localhost').searchParams
      const chain = Number(q.get('chainId'))
      if (url.startsWith('/api/portfolio/tokens')) {
        tokenCalls.push(chain)
        chainOfRead = chain
        return Promise.resolve(tokensAnswer())
      }
      const list = (q.get('tokens') ?? '').split(',')
      priceCalls.push({ chain, list })
      if (pricesStatus !== 200) return Promise.resolve(reply(pricesStatus, { error: 'down' }))
      return Promise.resolve(reply(200, { prices: Object.fromEntries(list.map((a) => [a, a === NATIVE_ETH ? 3000 : 1])) }))
    })
  })
  afterEach(() => { vi.useRealTimers() })

  it('Ethereum, Base and back to Ethereum inside a minute: each chain is read once, and no chain is asked the prices of another chain\'s tokens', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    switchTo(8453); rerender(); await settle()
    switchTo(1); rerender(); await settle()
    expect(tokenCalls).toEqual([1, 8453])
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')?.balanceFormatted).toBeDefined()
    // the render that follows a switch still holds the previous chain's list: its tokens are never priced on the new chain
    expect(priceCalls.filter((c) => c.chain === 8453).some((c) => c.list.includes(USDC))).toBe(false)
    // and what Ethereum already answered is not asked again when it comes back
    const before = { tokens: tokenCalls.length, prices: priceCalls.length }
    switchTo(8453); rerender(); await settle()
    switchTo(1); rerender(); await settle()
    expect({ tokens: tokenCalls.length, prices: priceCalls.length }).toEqual(before)
  })

  it('shows the kept list of a chain at once when the wallet comes back to it (no empty list, no n/a)', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    switchTo(8453); rerender(); await settle()
    switchTo(1); rerender()
    await settle()
    const usdc = result.current.tokens.find((t) => t.token.symbol === 'USDC')
    expect(usdc?.priceUsd).toBe(1)
    expect(usdc?.valueUsd).toBe(2000)
  })

  it('"Try again" and the refresh button inside the minute send nothing and keep the answer on screen', async () => {
    const { result } = renderHook(() => usePortfolio())
    await settle()
    const calls = fetchMock.mock.calls.length
    await act(async () => { result.current.refresh() })
    await settle()
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')?.valueUsd).toBe(2000)
    expect(result.current.isError).toBe(false)
  })

  it('a failed prices read after a good one never wipes the values on screen', async () => {
    const { result } = renderHook(() => usePortfolio())
    await settle()
    pricesStatus = 500
    await advance(60_000) // the page's own timer asks fresh
    expect(result.current.isError).toBe(true)
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')?.valueUsd).toBe(2000)
    expect(result.current.totalValueUsd).not.toBeNull()
  })

  it('a refused discovery (429) twice in a row keeps the list and does not swap the page to the multicall', async () => {
    const { result } = renderHook(() => usePortfolio())
    await settle()
    tokensAnswer = () => reply(429, { error: 'Rate limit exceeded. Try again in a minute.' }, { 'X-RateLimit-Reset': String(Date.now() + 5_000) })
    await advance(60_000)
    await advance(60_000)
    expect(result.current.isError).toBe(true)
    const usdc = result.current.tokens.find((t) => t.token.symbol === 'USDC')
    expect(usdc?.balanceFormatted).not.toMatch(/1,000,000|1M/) // the multicall fixture holds 1,000,000 USDC; discovery said 2,000
    expect(usdc?.valueUsd).toBe(2000)
  })

  it('a 429 says when to ask again, and the buttons send nothing until then', async () => {
    tokensAnswer = () => reply(429, { error: 'Rate limit exceeded. Try again in a minute.' }, { 'X-RateLimit-Reset': String(NOW + 41_000) })
    const { result } = renderHook(() => usePortfolio())
    await settle()
    expect(result.current.isError).toBe(true)
    expect(result.current.rateLimitedUntil).toBe(NOW + 41_000)
    const calls = fetchMock.mock.calls.length
    await advance(10_000)
    await act(async () => { result.current.refresh() })
    await settle()
    expect(fetchMock.mock.calls.length).toBe(calls)

    tokensAnswer = () => reply(200, { tokens: [rows[1]], truncated: false })
    await advance(31_000)
    await act(async () => { result.current.refresh() })
    await settle()
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls)
    expect(result.current.isError).toBe(false)
    expect(result.current.rateLimitedUntil ?? null).toBeNull()
  })
})

// ─── [goal 171b / A124 S-1] one wallet on one chain ───────

describe('usePortfolio: everything on the page belongs to ONE wallet on ONE chain [goal 171b, A124 S-1]', () => {
  const WALLET_A = '0x1111111111111111111111111111111111111111'
  const WALLET_B = '0x2222222222222222222222222222222222222222'
  const B_TOKEN = '0x00000000000000000000000000000000000b0b0b'
  const NOW = Date.parse('2026-12-15T10:00:00Z')
  const row = (address: string, symbol: string, balance: string) => ({ address, symbol, name: symbol, decimals: 6, logoURI: null, balance, isDefault: true })

  let reads: Record<string, number> // discovery requests per wallet
  let priceCalls: number
  let tokensAnswer: (wallet: string, n: number) => Promise<Response>
  let pricesStatus: number

  const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => Promise.resolve(new Response(JSON.stringify(body), { status, headers }))
  const never = () => new Promise<Response>(() => {})
  const switchWallet = (address: string) => { accountMock = { ...accountMock, address: address as `0x${string}` } }
  const symbols = (r: { current: ReturnType<typeof usePortfolio> }) => r.current.tokens.map((t) => t.token.symbol)
  /** What the page shows right now, as one value, so a failure prints the whole picture. */
  const shown = (r: { current: ReturnType<typeof usePortfolio> }) => ({
    rows: symbols(r),
    total: r.current.totalValueUsd,
    updated: r.current.lastUpdated,
  })

  beforeEach(() => {
    cleanup()
    _resetPortfolioReads()
    _resetPortfolioPricesClient()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    reads = {}
    priceCalls = 0
    pricesStatus = 200
    tokensAnswer = (wallet) =>
      reply(200, { tokens: [wallet === WALLET_A ? row(USDC, 'USDC', '2000000000') : row(B_TOKEN, 'BBB', '5000000')], truncated: false })
    fetchMock.mockReset()
    fetchMock.mockImplementation((url: string) => {
      const q = new URL(url, 'http://localhost').searchParams
      if (url.startsWith('/api/portfolio/tokens')) {
        const wallet = (q.get('address') ?? '').toLowerCase()
        reads[wallet] = (reads[wallet] ?? 0) + 1
        return tokensAnswer(wallet, reads[wallet])
      }
      priceCalls += 1
      if (pricesStatus !== 200) return reply(pricesStatus, { error: 'down' })
      const list = (q.get('tokens') ?? '').split(',')
      return reply(200, { prices: Object.fromEntries(list.map((a) => [a, a === NATIVE_ETH ? 3000 : 1])) })
    })
    accountMock = { address: WALLET_A, isConnected: true, chain: { id: 1, name: 'mainnet' } }
  })
  afterEach(() => { vi.useRealTimers() })

  it('A loaded, B\'s discovery answers 500, then 429, then never answers: at no moment is a row, a value or a time of A on screen under B', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    expect(symbols(result)).toContain('USDC') // A is on screen
    expect(result.current.lastUpdated).not.toBeNull()

    // B's native balance is not known (nothing priced for B but what discovery says), so any row, value or time is A's.
    balanceMock = { ...balanceMock, data: undefined }
    tokensAnswer = (wallet, n) => {
      if (wallet !== WALLET_B) return reply(200, { tokens: [row(USDC, 'USDC', '2000000000')], truncated: false })
      if (n === 1) return reply(500, { error: 'down' })
      if (n === 2) return reply(429, { error: 'slow down' }, { 'X-RateLimit-Reset': String(Date.now() + 70_000) })
      return never()
    }
    const empty = { rows: [], total: null, updated: null }

    switchWallet(WALLET_B); rerender()
    expect(shown(result)).toEqual(empty) // the very render that follows the switch
    await settle()
    expect(result.current.isError).toBe(true) // B's 500
    expect(shown(result)).toEqual(empty)
    await advance(60_000) // the page's timer: B's 429
    expect(result.current.rateLimitedUntil).not.toBeNull()
    expect(shown(result)).toEqual(empty)
    await advance(60_000) // B's third read never answers
    expect(shown(result)).toEqual(empty)
    await advance(60_000)
    expect(shown(result)).toEqual(empty)
    expect(reads[WALLET_A]).toBe(1) // and A was never asked again on B's behalf
  })

  it('A -> B -> A inside 60 s: A is on screen at once with its own time and sends no third request; B is never shown A\'s rows', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    const aUpdated = result.current.lastUpdated
    expect(aUpdated).not.toBeNull()
    await advance(20_000)

    balanceMock = { ...balanceMock, data: undefined }
    switchWallet(WALLET_B); rerender()
    expect(symbols(result)).not.toContain('USDC') // the render after the switch is already B's
    await settle()
    expect(symbols(result)).toEqual(['BBB'])
    // The time of the oldest price B shows. The native token's price is one read per chain, shared by every wallet (goal 171), so it can be A's
    // read (never an earlier time); a fully fresh read of B's own is the next test.
    expect(result.current.lastUpdated?.getTime()).toBeGreaterThanOrEqual(aUpdated!.getTime())

    const before = { reads: { ...reads }, prices: priceCalls }
    await advance(20_000)
    switchWallet(WALLET_A); rerender()
    expect(symbols(result)).toEqual(['USDC']) // A's kept answer, at once, nothing of B's
    expect(result.current.lastUpdated?.getTime()).toBe(aUpdated!.getTime())
    await settle()
    expect(symbols(result)).toEqual(['USDC'])
    expect(reads[WALLET_A]).toBe(before.reads[WALLET_A])
    expect(reads[WALLET_B]).toBe(before.reads[WALLET_B])
    expect(priceCalls).toBe(before.prices)
  })

  it('a kept answer older than 60 s is not shown: the page is an empty loading state until the wallet\'s own read lands', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    expect(symbols(result)).toContain('USDC')
    const aUpdated = result.current.lastUpdated!.getTime()
    balanceMock = { ...balanceMock, data: undefined }
    switchWallet(WALLET_B); rerender(); await settle()
    await advance(30_000)
    expect(symbols(result)).toEqual(['BBB'])
    await advance(31_000) // A's answer is now 61 s old; B's own timer has read the prices again
    expect(reads[WALLET_A]).toBe(1)
    expect(result.current.lastUpdated!.getTime()).toBeGreaterThan(aUpdated) // B's own fresh read, later than anything of A's

    tokensAnswer = (wallet) => (wallet === WALLET_A ? never() : reply(200, { tokens: [row(B_TOKEN, 'BBB', '5000000')], truncated: false }))
    switchWallet(WALLET_A); rerender()
    expect(shown(result)).toEqual({ rows: [], total: null, updated: null })
    expect(result.current.isLoading).toBe(true)
    expect(result.current.isError).toBe(false)
  })

  it('the error of A is not shown under B', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    pricesStatus = 500
    await advance(60_000) // A's prices read fails: A's values stay, the failure line shows
    expect(result.current.isError).toBe(true)

    tokensAnswer = (wallet) => (wallet === WALLET_B ? never() : reply(200, { tokens: [row(USDC, 'USDC', '2000000000')], truncated: false }))
    switchWallet(WALLET_B); rerender()
    expect(result.current.isError).toBe(false)
    expect(result.current.rateLimitedUntil ?? null).toBeNull()
    await settle()
    expect(result.current.isError).toBe(false)
  })

  it('A\'s DISCOVERY error is not shown under B: false from the first state after the switch, while B\'s slow first read and its unanswered second one are open [A124b R2-1, N8]', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    expect(symbols(result)).toContain('USDC') // A holds a good answer
    const bRead1 = () => new Promise<Response>((resolve) => {
      setTimeout(() => resolve(new Response(JSON.stringify({ tokens: [row(B_TOKEN, 'BBB', '5000000')], truncated: false }), { status: 200 })), 5_000)
    })
    tokensAnswer = (wallet, n) => (wallet === WALLET_A ? reply(502, {}) : n === 1 ? bRead1() : never())
    await advance(60_000) // the page's timer: A's DISCOVERY read answers 502 (its prices read answers 200)
    expect(reads[WALLET_A]).toBe(2)
    expect(result.current.isError).toBe(true) // A's discovery error...
    expect(symbols(result)).toContain('USDC') // ...with A's rows

    balanceMock = { ...balanceMock, data: undefined }
    switchWallet(WALLET_B); rerender()
    expect(result.current.isError).toBe(false) // the first state after the switch
    await settle()
    expect(reads[WALLET_B]).toBe(1) // B's first read is open: it answers at +5 s
    expect(result.current.isLoading).toBe(true)
    expect(result.current.isError).toBe(false)
    await advance(4_000)
    expect(result.current.isLoading).toBe(true) // still open
    expect(result.current.isError).toBe(false)
    await advance(1_000) // B's first read lands
    expect(symbols(result)).toEqual(['BBB'])
    expect(result.current.isError).toBe(false)
    await advance(60_000) // the page's timer: B's second read never answers
    expect(reads[WALLET_B]).toBe(2)
    expect(result.current.isError).toBe(false)
    await advance(60_000)
    expect(result.current.isError).toBe(false)
  })

  it('A\'s "list may be incomplete" is not B\'s: `truncated` is false after the switch, through B\'s 500 and while B\'s next read never answers [A124b R2-1, N14]', async () => {
    tokensAnswer = (wallet, n) =>
      wallet === WALLET_A ? reply(200, { tokens: [row(USDC, 'USDC', '2000000000')], truncated: true }) : n === 1 ? reply(500, { error: 'down' }) : never()
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    expect(result.current.truncated).toBe(true) // A's answer: its list may be incomplete
    expect(symbols(result)).toContain('USDC')

    balanceMock = { ...balanceMock, data: undefined }
    switchWallet(WALLET_B); rerender()
    expect(result.current.truncated).toBe(false) // the first state after the switch
    await settle()
    expect(reads[WALLET_B]).toBe(1)
    expect(result.current.isError).toBe(true) // B's own 500
    expect(result.current.truncated).toBe(false)
    await advance(60_000) // the page's timer: B's second read never answers
    expect(reads[WALLET_B]).toBe(2)
    expect(result.current.truncated).toBe(false)
    await advance(60_000)
    expect(result.current.truncated).toBe(false)
  })

  it('B\'s first failure after a switch behaves as a first load: it shows the error, the second one falls back to the multicall', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    expect(symbols(result)).toContain('USDC') // A holds a good answer
    tokensAnswer = (wallet) => (wallet === WALLET_B ? reply(502, {}) : reply(200, { tokens: [row(USDC, 'USDC', '2000000000')], truncated: false }))
    switchWallet(WALLET_B); rerender(); await settle()
    expect(result.current.isError).toBe(true) // first failure: the error, no fallback yet
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')).toBeUndefined()
    await act(async () => { result.current.refresh() })
    await settle()
    // second failure of a wallet with no answer: the multicall of THIS wallet (the fixture holds 1,000,000 USDC)
    expect(result.current.isError).toBe(false)
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')?.balance).toBe(1_000_000n * 10n ** 6n) // not A's 2 000
  })

  it('A\'s one failure does not count toward B\'s fallback: B\'s first failure is still only the error', async () => {
    tokensAnswer = () => reply(502, {})
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    expect(result.current.isError).toBe(true) // A: first failure
    switchWallet(WALLET_B); rerender(); await settle()
    expect(reads[WALLET_B]).toBe(1)
    expect(result.current.isError).toBe(true) // B: ITS first failure
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')).toBeUndefined() // not the multicall fixture
  })

  it('a good read followed by two 502s keeps the same rows, sets the error and calls no multicall [A124 S-2]', async () => {
    const { result } = renderHook(() => usePortfolio())
    await settle()
    const goodRows = result.current.tokens.map((t) => ({ symbol: t.token.symbol, balance: t.balance, valueUsd: t.valueUsd }))
    expect(goodRows.find((r) => r.symbol === 'USDC')).toEqual({ symbol: 'USDC', balance: 2_000_000_000n, valueUsd: 2000 })

    const { useReadContracts } = await import('wagmi')
    const callsBefore = vi.mocked(useReadContracts).mock.calls.length
    tokensAnswer = () => reply(502, {})
    await advance(60_000) // the page's timer: the first 502
    expect(result.current.isError).toBe(true)
    await advance(60_000) // the second 502: with an answer on screen this is NOT the threshold of the fallback
    expect(result.current.isError).toBe(true)
    expect(result.current.tokens.map((t) => ({ symbol: t.token.symbol, balance: t.balance, valueUsd: t.valueUsd }))).toEqual(goodRows)
    // the multicall hook was rendered after the good read (the page re-rendered), but only ever parked: no contracts, query disabled
    const after = vi.mocked(useReadContracts).mock.calls.slice(callsBefore)
    expect(after.length).toBeGreaterThan(0)
    for (const [config] of after) {
      expect((config as { contracts: unknown[] }).contracts).toEqual([])
      expect((config as { query: { enabled: boolean } }).query.enabled).toBe(false)
    }
  })
})

// ─── [goal 171b / A124 S-3] only the prices route refuses ──

describe('usePortfolio: ONLY the prices route answers 429 [goal 171b, A124 S-3]', () => {
  const NOW = Date.parse('2026-12-15T10:00:00Z')
  const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })

  const OTHER_WALLET = '0x2222222222222222222222222222222222222222'
  let pricesRefused: boolean
  let refusalMs: number // what the prices route asks the client to wait (X-RateLimit-Reset - now)
  let calls: { tokens: number; prices: number }

  beforeEach(() => {
    cleanup()
    _resetPortfolioReads()
    _resetPortfolioPricesClient()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    pricesRefused = false
    refusalMs = 41_000
    calls = { tokens: 0, prices: 0 }
    fetchMock.mockReset()
    fetchMock.mockImplementation((url: string) => {
      const q = new URL(url, 'http://localhost').searchParams
      if (url.startsWith('/api/portfolio/tokens')) {
        calls.tokens += 1
        return Promise.resolve(reply(200, { tokens: [{ address: USDC, symbol: 'USDC', name: 'USDC', decimals: 6, logoURI: null, balance: '2000000000', isDefault: true }], truncated: false }))
      }
      calls.prices += 1
      if (pricesRefused) return Promise.resolve(reply(429, { error: 'Rate limit exceeded. Try again in a minute.' }, { 'X-RateLimit-Reset': String(Date.now() + refusalMs) }))
      const list = (q.get('tokens') ?? '').split(',')
      return Promise.resolve(reply(200, { prices: Object.fromEntries(list.map((a) => [a, a === NATIVE_ETH ? 3000 : 1])) }))
    })
    accountMock = { address: '0x1111111111111111111111111111111111111111', isConnected: true, chain: { id: 1, name: 'mainnet' } }
  })
  afterEach(() => { vi.useRealTimers() })

  it('the wait is set from the prices route\'s 429 alone: the failure line has something to count down, the rows stay', async () => {
    const { result } = renderHook(() => usePortfolio())
    await settle()
    expect(result.current.isError).toBe(false)
    pricesRefused = true
    await advance(60_000) // the page's own timer asks fresh: the prices route refuses, the tokens route answers
    expect(result.current.isError).toBe(true)
    expect(result.current.rateLimitedUntil).toBe(NOW + 60_000 + 41_000) // the route's X-RateLimit-Reset, not "no wait"
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')?.valueUsd).toBe(2000) // a refused read never wipes the values
  })

  it('nothing is sent to either route while that wait lasts; when it is over the buttons ask again', async () => {
    const { result } = renderHook(() => usePortfolio())
    await settle()
    pricesRefused = true
    await advance(60_000)
    expect(result.current.rateLimitedUntil).not.toBeNull()
    const sent = { ...calls }

    await advance(10_500) // not a whole number of seconds: a button that re-asked would recompute (round up) the wait
    await act(async () => { result.current.refresh() })
    await settle()
    await advance(10_000)
    await act(async () => { result.current.refresh() })
    await settle()
    expect(calls).toEqual(sent) // no tokens request, no prices request, however often the button is pressed
    expect(result.current.isError).toBe(true)
    expect(result.current.rateLimitedUntil).toBe(NOW + 60_000 + 41_000) // the same wait: pressing it did not move it

    pricesRefused = false
    await advance(21_500) // the wait (41 s from the refusal) is over
    await act(async () => { result.current.refresh() })
    await settle()
    expect(calls.prices).toBeGreaterThan(sent.prices)
    expect(result.current.isError).toBe(false)
    expect(result.current.rateLimitedUntil ?? null).toBeNull()
  })

  it('the page\'s own timer sends no prices while a wait that outlasts it lasts (the tokens route, which did not refuse, is still asked)', async () => {
    refusalMs = 100_000
    const { result } = renderHook(() => usePortfolio())
    await settle()
    pricesRefused = true
    await advance(60_000) // timer: the prices route refuses and asks for 100 s (until +160 s)
    expect(result.current.rateLimitedUntil).toBe(NOW + 60_000 + 100_000)
    const sent = { ...calls }
    pricesRefused = false // even a route that would answer now is not asked: the client was told to wait
    await advance(60_000) // timer at +120 s, inside the wait
    expect(calls.prices).toBe(sent.prices)
    expect(result.current.isError).toBe(true)
    expect(result.current.tokens.find((t) => t.token.symbol === 'USDC')?.valueUsd).toBe(2000)
    await advance(41_000) // +161 s: the wait is over, the next ask goes out
    await act(async () => { result.current.refresh() })
    await settle()
    expect(calls.prices).toBeGreaterThan(sent.prices)
  })

  it('a wallet switch inside the wait reads the new wallet\'s holdings but sends no prices; the page shows the wait the route asked for', async () => {
    const { result, rerender } = renderHook(() => usePortfolio())
    await settle()
    pricesRefused = true
    await advance(60_000)
    const refusedUntil = NOW + 60_000 + 41_000
    expect(result.current.rateLimitedUntil).toBe(refusedUntil)
    const sent = { ...calls }

    await advance(10_500)
    accountMock = { ...accountMock, address: OTHER_WALLET as `0x${string}` }
    rerender()
    await settle()
    expect(calls.tokens).toBe(sent.tokens + 1) // the new wallet's own holdings
    expect(calls.prices).toBe(sent.prices) // but nothing priced for it until the wait is over
    expect(result.current.isError).toBe(true)
    // its own read said "wait" (rounded up to a whole second), the same refusal: never an earlier time, never a later one by a second
    expect(result.current.rateLimitedUntil).toBeGreaterThanOrEqual(refusedUntil)
    expect(result.current.rateLimitedUntil).toBeLessThan(refusedUntil + 1_000)
  })
})
