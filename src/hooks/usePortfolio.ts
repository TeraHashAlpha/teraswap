'use client'

import { fmtToken } from '@/lib/format'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAccount, useBalance } from 'wagmi'
import { formatUnits } from 'viem'
import { DEFAULT_TOKENS, importedTokenLogo, isNativeETH, type Token, type TokenCategory } from '@/lib/tokens'
import { useActiveChainId } from '@/hooks/useChainId'
import { DEFAULT_CHAIN_ID } from '@/lib/chains'
import { getChainTokenList } from '@/lib/chains/tokens'
import { isPortfolioSupportedChain } from '@/lib/portfolio-chains'
import { PORTFOLIO_PRICES_MAX_TOKENS } from '@/lib/portfolio-prices-client'
import { setVisibleInterval } from '@/lib/visible-interval'
import { useTokenBalances } from './useTokenBalances'

// ── Public surface ────────────────────────────────────────

export interface PortfolioToken {
  token: Token
  balance: bigint
  balanceFormatted: string
  priceUsd: number | null
  valueUsd: number | null
}

export interface PortfolioData {
  tokens: PortfolioToken[]
  totalValueUsd: number | null
  isLoading: boolean
  isError: boolean
  lastUpdated: Date | null
  refresh: () => void
  /** [FIX-CHAIN-SCOPED-FEATURE-MESSAGES] false when the active chain has no Alchemy discovery
   *  endpoint (see isPortfolioSupportedChain) — the caller should show an availability state
   *  instead of the generic loading/error/empty ones, which all assume the fetch below can run. */
  isChainSupported: boolean
  /** [fix/portfolio-tokens-view] The discovery route said the list may be missing holdings (page cap, error on a later page or
   *  the MAX_TOKENS trim). Catalog tokens are still complete; the long tail may not be. Absent/false: the list is complete. */
  truncated?: boolean
}

const PRICES_REFRESH_MS = 60_000
const DISCOVERY_REFRESH_MS = 60_000
const PRICES_BATCH_SIZE = PORTFOLIO_PRICES_MAX_TOKENS // The cap of /api/portfolio/prices, one constant for every caller

/**
 * [P193] After this many consecutive non-503 discovery failures
 * (502 Bad Gateway, 500, 429, network errors, ...), `useDiscoveredTokens`
 * flips `isAvailable` to false so usePortfolio() falls back to the
 * multicall path. Any subsequent successful response resets the counter
 * and re-enables the Alchemy path on the next tick.
 */
export const MAX_DISCOVERY_FAILURES = 2

// Shape returned by /api/portfolio/tokens — kept local to avoid pulling
// in the route module just for a type.
interface DiscoveredToken {
  address: string
  symbol: string
  name: string
  decimals: number
  logoURI: string | null
  balance: string
  isDefault: boolean
}

// ── Internal helpers ─────────────────────────────────────

function formatBalance(value: bigint, decimals: number): string {
  return fmtToken(value, decimals)
}

const DEFAULT_BY_ADDRESS = (() => {
  const m = new Map<string, Token>()
  for (const t of DEFAULT_TOKENS) m.set(t.address.toLowerCase(), t)
  return m
})()

/**
 * Logo for a DISCOVERED (non-catalog) holding. [fix/user-ip-privacy] Always a same-origin URL: the
 * discovery route's own `logoURI` is kept only when it is one of our paths (a catalog token's), and
 * anything else — the provider's metadata hands back a URL on its own image CDN — is replaced by our
 * `/api/token-logo` resolver for this chain. The fallback used to be 1inch's token-image host, loaded
 * straight by the browser.
 */
function discoveredTokenLogo(address: string, chainId: number, logoURI: string | null | undefined): string {
  if (typeof logoURI === 'string' && logoURI.startsWith('/') && !logoURI.startsWith('//')) return logoURI
  return importedTokenLogo(address, chainId)
}

interface _RawBalance {
  raw: bigint
  formatted: string
}

// [E-3] The mainnet-pinned internal fallback hook (chain?.id === CHAIN_ID,
// DEFAULT_TOKENS-only) was replaced by the standalone chain-aware
// useTokenBalances (./useTokenBalances), which follows the ACTIVE chain's
// catalog and RPC and is gated by isChainActive.

// ── Primary path: Alchemy token discovery ────────────────
//
// Fetches /api/portfolio/tokens which wraps Alchemy's
// alchemy_getTokenBalances. A 503 response means ALCHEMY_API_KEY is
// unset on the server — we surface isAvailable=false so usePortfolio()
// can switch to the multicall fallback for this render.

function useDiscoveredTokens(address: string | undefined, chainId: number): {
  tokens: DiscoveredToken[]
  isLoading: boolean
  isError: boolean
  isAvailable: boolean
  truncated: boolean
  refreshCounter: number
  bump: () => void
} {
  const [tokens, setTokens] = useState<DiscoveredToken[]>([])
  const [truncated, setTruncated] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [isError, setIsError] = useState(false)
  const [isAvailable, setIsAvailable] = useState(true)
  const [refreshCounter, setRefreshCounter] = useState(0)
  const fetchIdRef = useRef(0)
  const failCountRef = useRef(0)

  const bump = () => setRefreshCounter((n) => n + 1)

  useEffect(() => {
    if (!address) {
      setTokens([])
      setTruncated(false)
      setIsAvailable(true)
      setIsLoading(false)
      setIsError(false)
      return
    }
    // [FIX-CHAIN-SCOPED-FEATURE-MESSAGES] /api/portfolio/tokens 400s on any chain outside
    // ALCHEMY_BASE_BY_CHAIN (checked server-side via isPortfolioSupportedChain) — never fire that
    // doomed request. usePortfolio's own `isChainSupported` flag is what tells the caller to render
    // an availability state instead; this effect just goes quiet rather than surfacing it as isError.
    if (!isPortfolioSupportedChain(chainId)) {
      setTokens([])
      setTruncated(false)
      setIsAvailable(true)
      setIsLoading(false)
      setIsError(false)
      return
    }

    let cancelled = false
    const myFetchId = ++fetchIdRef.current

    const fetchDiscovery = async () => {
      setIsLoading(true)
      try {
        const res = await fetch(`/api/portfolio/tokens?address=${encodeURIComponent(address)}&chainId=${chainId}`)
        if (cancelled || fetchIdRef.current !== myFetchId) return
        if (res.status === 503) {
          // Discovery not configured server-side — falls through to the
          // multicall path in usePortfolio.
          failCountRef.current = 0
          setIsAvailable(false)
          setTokens([])
          setTruncated(false)
          setIsError(false)
          return
        }
        if (!res.ok) {
          failCountRef.current += 1
          if (failCountRef.current >= MAX_DISCOVERY_FAILURES) {
            console.warn(
              '[useDiscoveredTokens] Discovery failed %d times consecutively, falling back to multicall',
              failCountRef.current,
            )
            setIsAvailable(false)
            setIsError(false)
          } else {
            setIsError(true)
            setIsAvailable(true)
          }
          return
        }
        const data = (await res.json()) as { tokens?: DiscoveredToken[]; truncated?: boolean }
        failCountRef.current = 0
        setTokens(data.tokens ?? [])
        setTruncated(data.truncated === true)
        setIsAvailable(true)
        setIsError(false)
      } catch {
        if (!cancelled && fetchIdRef.current === myFetchId) {
          failCountRef.current += 1
          if (failCountRef.current >= MAX_DISCOVERY_FAILURES) {
            console.warn(
              '[useDiscoveredTokens] Discovery failed %d times consecutively, falling back to multicall',
              failCountRef.current,
            )
            setIsAvailable(false)
            setIsError(false)
          } else {
            setIsError(true)
            setIsAvailable(true)
          }
        }
      } finally {
        if (!cancelled && fetchIdRef.current === myFetchId) {
          setIsLoading(false)
        }
      }
    }

    fetchDiscovery()
    // [fix/v1-maintenance C3] paused while the tab is hidden; one refresh when it is visible again.
    const stopPolling = setVisibleInterval(fetchDiscovery, DISCOVERY_REFRESH_MS)

    return () => {
      cancelled = true
      stopPolling()
    }
  }, [address, chainId, refreshCounter])

  // [E-3] A chain switch must not display the PREVIOUS chain's tokens while the
  // new chain's discovery is in flight — clear synchronously on change.
  const prevChainRef = useRef(chainId)
  useEffect(() => {
    if (prevChainRef.current !== chainId) {
      setTokens([])
      setTruncated(false)
      setIsError(false)
      failCountRef.current = 0
      setIsAvailable(true)
    }
    prevChainRef.current = chainId
  }, [chainId])

  return { tokens, isLoading, isError, isAvailable, truncated, refreshCounter, bump }
}

// Build a price-fetch URL from an arbitrary slice of token addresses.
// Used both by the Alchemy path (potentially >100 addresses) and by the
// fallback path. The /api/portfolio/prices route caps at 100 addresses
// per call, so we chunk; results merge into one record.
async function fetchPricesBatched(
  addresses: string[],
  chainId: number,
): Promise<Record<string, number>> {
  if (addresses.length === 0) return {}
  const out: Record<string, number> = {}
  for (let i = 0; i < addresses.length; i += PRICES_BATCH_SIZE) {
    const batch = addresses.slice(i, i + PRICES_BATCH_SIZE)
    const res = await fetch(
      `/api/portfolio/prices?tokens=${encodeURIComponent(batch.join(','))}&chainId=${chainId}`,
    )
    if (!res.ok) {
      // Surface the first batch failure as an exception so the caller
      // marks isError=true. Partial results from earlier batches are
      // discarded — we'd rather render nothing than half-priced data.
      throw new Error(`prices batch failed: ${res.status}`)
    }
    const data = (await res.json()) as { prices?: Record<string, number> }
    Object.assign(out, data.prices ?? {})
  }
  return out
}

// ── Main hook ────────────────────────────────────────────

/**
 * usePortfolio — combines on-chain balances with USD prices.
 *
 * Primary path: Alchemy discovery (server-side /api/portfolio/tokens),
 * which returns every ERC-20 the wallet holds with curated metadata
 * for DEFAULT_TOKENS and Alchemy-resolved metadata for everything else.
 *
 * Fallback path: DEFAULT_TOKENS multicall. Triggered when discovery
 * returns 503 (no ALCHEMY_API_KEY configured). Identical to the
 * original Sprint 31 behaviour.
 *
 * Zero-balance tokens are filtered upstream by the discovery route or
 * by the multicall result-filter. Prices come from /api/portfolio/prices,
 * batched at 100 addresses per request.
 */
export function usePortfolio(): PortfolioData {
  const { address } = useAccount()
  // [E-3] Everything below follows the ACTIVE chain: discovery, prices, the
  // multicall fallback, and the curated metadata map.
  const activeChainId = useActiveChainId()
  const chainTokens = useMemo(
    () => (activeChainId === DEFAULT_CHAIN_ID ? DEFAULT_TOKENS : getChainTokenList(activeChainId)),
    [activeChainId],
  )
  const curatedByAddress = useMemo(() => {
    if (activeChainId === DEFAULT_CHAIN_ID) return DEFAULT_BY_ADDRESS
    const m = new Map<string, Token>()
    for (const t of chainTokens) m.set(t.address.toLowerCase(), t)
    return m
  }, [activeChainId, chainTokens])

  const discovery = useDiscoveredTokens(address, activeChainId)
  const useAlchemyPath = discovery.isAvailable

  // The wagmi multicall hooks must NOT fire when Alchemy is doing its
  // job — they'd burn a 79-call multicall every 30s that we'd throw away.
  const {
    balances: multicallBalances,
    isLoading: multicallLoading,
    isError: multicallError,
  } = useTokenBalances(!useAlchemyPath)

  // [P195] Native ETH balance for the Alchemy path. alchemy_getTokenBalances
  // only returns ERC-20 entries, so without this useBalance() the user's ETH
  // balance is invisible when discovery is active. Enabled ONLY when the
  // Alchemy path is selected; the multicall path already covers ETH via
  // useTokenBalances() — keeping both gated avoids double-counting and
  // wasted RPC.
  const { data: nativeEthBalance } = useBalance({
    address,
    chainId: activeChainId, // [E-3] read the native balance on the active chain
    query: { enabled: useAlchemyPath && !!address, refetchInterval: 30_000 },
  })

  // ── Step 1: assemble the held-token set + balances ────
  //
  // Each path produces the same "raw shape" for the next step:
  //   Array<{ token: Token, balance: bigint, balanceFormatted: string }>
  //
  // Alchemy path: derive Token from DEFAULT_TOKENS when possible
  // (curated logos), otherwise from the Alchemy metadata. Balance is
  // already parsed as a decimal string by the API.
  //
  // Fallback path: walk DEFAULT_TOKENS, look up each by lowercase
  // address in the multicall map, keep the ones with non-zero balance.

  interface HeldEntry {
    token: Token
    balance: bigint
    balanceFormatted: string
  }

  const heldEntries = useMemo<HeldEntry[]>(() => {
    if (useAlchemyPath) {
      const out: HeldEntry[] = []
      // [P195] Prepend native ETH so it shows at the top of the list;
      // alchemy_getTokenBalances never returns it.
      if (nativeEthBalance && nativeEthBalance.value > 0n) {
        const ethToken = chainTokens.find(isNativeETH)
        if (ethToken) {
          out.push({
            token: ethToken,
            balance: nativeEthBalance.value,
            balanceFormatted: formatBalance(nativeEthBalance.value, 18),
          })
        }
      }
      for (const d of discovery.tokens) {
        let raw: bigint
        try {
          raw = BigInt(d.balance)
        } catch {
          continue
        }
        if (raw <= 0n) continue
        const lower = d.address.toLowerCase()
        const curated = curatedByAddress.get(lower)
        const token: Token = curated ?? {
          address: d.address as `0x${string}`,
          symbol: d.symbol,
          name: d.name,
          decimals: d.decimals,
          logoURI: discoveredTokenLogo(d.address, activeChainId, d.logoURI),
          category: 'Other' as TokenCategory,
        }
        out.push({
          token,
          balance: raw,
          balanceFormatted: formatBalance(raw, token.decimals),
        })
      }
      return out
    }
    // Fallback: walk the ACTIVE chain's catalog and pick up non-zero entries.
    const out: HeldEntry[] = []
    for (const token of chainTokens) {
      const bal = multicallBalances.get(token.address.toLowerCase())
      if (bal && bal.raw > 0n) {
        out.push({ token, balance: bal.raw, balanceFormatted: bal.formatted })
      }
    }
    return out
  }, [useAlchemyPath, discovery.tokens, multicallBalances, nativeEthBalance, chainTokens, curatedByAddress, activeChainId])

  // ── Step 2: fetch USD prices ───────────────────────────
  const [prices, setPrices] = useState<Record<string, number>>({})
  const [pricesLoading, setPricesLoading] = useState(false)
  const [pricesError, setPricesError] = useState(false)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)

  const heldAddressesKey = useMemo(
    () => heldEntries.map((e) => e.token.address.toLowerCase()).sort().join(','),
    [heldEntries],
  )

  const [refreshCounter, setRefreshCounter] = useState(0)
  const refresh = () => {
    setRefreshCounter((n) => n + 1)
    discovery.bump()
  }
  const fetchIdRef = useRef(0)

  useEffect(() => {
    if (heldEntries.length === 0) {
      setPrices({})
      setPricesError(false)
      setPricesLoading(false)
      return
    }

    let cancelled = false
    const myFetchId = ++fetchIdRef.current

    const fetchPrices = async () => {
      setPricesLoading(true)
      try {
        const addresses = heldAddressesKey ? heldAddressesKey.split(',') : []
        const merged = await fetchPricesBatched(addresses, activeChainId)
        if (cancelled || fetchIdRef.current !== myFetchId) return
        setPrices(merged)
        setPricesError(false)
        setLastUpdated(new Date())
      } catch {
        if (!cancelled && fetchIdRef.current === myFetchId) setPricesError(true)
      } finally {
        if (!cancelled && fetchIdRef.current === myFetchId) setPricesLoading(false)
      }
    }

    fetchPrices()
    // [fix/v1-maintenance C3] paused while the tab is hidden; one refresh when it is visible again.
    const stopPolling = setVisibleInterval(fetchPrices, PRICES_REFRESH_MS)

    return () => {
      cancelled = true
      stopPolling()
    }
  }, [heldAddressesKey, heldEntries.length, refreshCounter, activeChainId])

  // ── Step 3: enrich + sort ──────────────────────────────
  const tokens = useMemo<PortfolioToken[]>(() => {
    const enriched: PortfolioToken[] = heldEntries.map((entry) => {
      const priceUsd = prices[entry.token.address.toLowerCase()] ?? null
      const amount = parseFloat(formatUnits(entry.balance, entry.token.decimals))
      const valueUsd = priceUsd !== null ? amount * priceUsd : null
      return {
        token: entry.token,
        balance: entry.balance,
        balanceFormatted: entry.balanceFormatted,
        priceUsd,
        valueUsd,
      }
    })

    enriched.sort((a, b) => {
      if (a.valueUsd !== null && b.valueUsd !== null) return b.valueUsd - a.valueUsd
      if (a.valueUsd !== null) return -1
      if (b.valueUsd !== null) return 1
      return a.token.symbol.localeCompare(b.token.symbol)
    })

    return enriched
  }, [heldEntries, prices])

  const totalValueUsd = useMemo(() => {
    const known = tokens.filter((t) => t.valueUsd !== null)
    if (known.length === 0) return null
    return known.reduce((sum, t) => sum + (t.valueUsd ?? 0), 0)
  }, [tokens])

  return {
    tokens,
    totalValueUsd,
    isLoading:
      pricesLoading ||
      (useAlchemyPath ? discovery.isLoading : multicallLoading),
    isError:
      pricesError ||
      (useAlchemyPath ? discovery.isError : multicallError),
    lastUpdated,
    refresh,
    isChainSupported: isPortfolioSupportedChain(activeChainId),
    // The multicall fallback walks the catalog only: its list is complete by construction.
    truncated: useAlchemyPath && discovery.truncated,
  }
}
