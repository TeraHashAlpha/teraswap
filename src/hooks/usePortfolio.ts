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
import { peekPrices, readPrices } from '@/lib/portfolio-prices-client'
import { peekDiscovery, readDiscovery, type DiscoveredToken } from '@/lib/portfolio-reads'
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
  /** [goal 171] A read was refused with a 429 and the route said to wait: when (ms since the epoch, this browser's clock) asking is
   *  allowed again. Null/absent: no refusal to wait out. While it is in the future `refresh` sends nothing. */
  rateLimitedUntil?: number | null
}

const NO_PRICES: Record<string, number> = {}
const NO_DISCOVERED: DiscoveredToken[] = []
const PRICES_REFRESH_MS = 60_000
const DISCOVERY_REFRESH_MS = 60_000

/**
 * [P193] After this many consecutive non-503 discovery failures
 * (502 Bad Gateway, 500, 429, network errors, ...), `useDiscoveredTokens`
 * flips `isAvailable` to false so usePortfolio() falls back to the
 * multicall path. Any subsequent successful response resets the counter
 * and re-enables the Alchemy path on the next tick.
 */
export const MAX_DISCOVERY_FAILURES = 2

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

/**
 * [goal 171b / A124 S-1] The ONE wallet on ONE chain the page shows: everything it holds (rows, values, "Last updated", the error, the wait, the
 * memory of having had an answer) belongs to this key and to no other. null = no wallet connected.
 */
const pairOf = (address: string | undefined, chainId: number): string | null => (address ? `${address.toLowerCase()}:${chainId}` : null)

function useDiscoveredTokens(address: string | undefined, chainId: number): {
  /** Always this wallet's holdings on this chain: the render that follows a wallet or chain switch is already reset (see `pair` below). */
  tokens: DiscoveredToken[]
  /** The page has an answer for this wallet on this chain (a read, or a kept one under 60 s old). Prices wait for it. */
  answered: boolean
  isLoading: boolean
  isError: boolean
  isAvailable: boolean
  truncated: boolean
  refreshCounter: number
  rateLimitedUntil: number | null
  bump: () => void
} {
  const pairKey = pairOf(address, chainId)
  const [tokens, setTokens] = useState<DiscoveredToken[]>(NO_DISCOVERED)
  const [answered, setAnswered] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [isError, setIsError] = useState(false)
  const [isAvailable, setIsAvailable] = useState(true)
  const [refreshCounter, setRefreshCounter] = useState(0)
  const [rateLimitedUntil, setRateLimitedUntil] = useState<number | null>(null)
  const fetchIdRef = useRef(0)
  const failCountRef = useRef(0)
  /** [goal 171] This wallet and chain has a good answer on screen: a failed read leaves it there and never swaps the page to the multicall. */
  const hasAnswerRef = useRef(false)

  const bump = () => setRefreshCounter((n) => n + 1)

  // [goal 171b / A124 S-1] A wallet switch, a chain switch, or both: nothing of the previous wallet and chain stays, and no frame of the page
  // ever shows it. Reset DURING the render that sees the new pair (React re-renders at once, before anything is painted), not in an effect after
  // it: the effect used to run on a chain change alone, so a wallet switch on the same chain kept the old rows, the old error and the old
  // failure count for as long as the new wallet's reads kept failing. The new pair's own kept answer (under 60 s old) is shown at once; with
  // none, the page is an empty loading state until its read lands. (The two refs are reset in the effect below, before any read resolves.)
  const [statePair, setStatePair] = useState(pairKey)
  if (statePair !== pairKey) {
    const answer = address && isPortfolioSupportedChain(chainId) ? peekDiscovery(address, chainId) : null
    setStatePair(pairKey)
    setTokens(answer?.kind === 'ok' ? answer.tokens : NO_DISCOVERED)
    setAnswered(answer?.kind === 'ok')
    setTruncated(answer?.kind === 'ok' ? answer.truncated : false)
    setIsError(false)
    setIsAvailable(true)
    setRateLimitedUntil(null)
    setIsLoading(Boolean(address) && isPortfolioSupportedChain(chainId)) // the read below is about to start: not "empty", not "no tokens"
  }

  useEffect(() => {
    if (!address) {
      setTokens(NO_DISCOVERED)
      setTruncated(false)
      setIsAvailable(true)
      setIsLoading(false)
      setIsError(false)
      setRateLimitedUntil(null)
      setAnswered(false)
      hasAnswerRef.current = false
      return
    }
    // [FIX-CHAIN-SCOPED-FEATURE-MESSAGES] /api/portfolio/tokens 400s on any chain outside
    // ALCHEMY_BASE_BY_CHAIN (checked server-side via isPortfolioSupportedChain) — never fire that
    // doomed request. usePortfolio's own `isChainSupported` flag is what tells the caller to render
    // an availability state instead; this effect just goes quiet rather than surfacing it as isError.
    if (!isPortfolioSupportedChain(chainId)) {
      setTokens(NO_DISCOVERED)
      setTruncated(false)
      setIsAvailable(true)
      setIsLoading(false)
      setIsError(false)
      return
    }

    let cancelled = false
    const myFetchId = ++fetchIdRef.current

    // [goal 171] Through the shared read (portfolio-reads.ts): a mount, a chain switch back and a button are answered from the kept read
    // when it is under 60 s old; the page's own timer asks fresh. A 429 is not a broken discovery: it never counts toward the multicall.
    const fetchDiscovery = async (fresh: boolean) => {
      setIsLoading(true)
      try {
        const read = await readDiscovery(address, chainId, { fresh })
        if (cancelled || fetchIdRef.current !== myFetchId) return
        if (read.kind === 'unavailable') {
          // Discovery not configured server-side — falls through to the
          // multicall path in usePortfolio.
          failCountRef.current = 0
          setIsAvailable(false)
          setTokens(NO_DISCOVERED)
          setTruncated(false)
          setIsError(false)
          setRateLimitedUntil(null)
          return
        }
        if (read.kind === 'failed') {
          if (read.waitSeconds !== null) {
            setRateLimitedUntil(Date.now() + read.waitSeconds * 1000)
            setIsError(true)
            setIsAvailable(true)
            return
          }
          failCountRef.current += 1
          if (failCountRef.current >= MAX_DISCOVERY_FAILURES && !hasAnswerRef.current) {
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
        failCountRef.current = 0
        hasAnswerRef.current = true
        setTokens(read.tokens)
        setAnswered(true)
        setTruncated(read.truncated)
        setIsAvailable(true)
        setIsError(false)
        setRateLimitedUntil(null)
      } finally {
        if (!cancelled && fetchIdRef.current === myFetchId) {
          setIsLoading(false)
        }
      }
    }

    void fetchDiscovery(false)
    // [fix/v1-maintenance C3] paused while the tab is hidden; one refresh when it is visible again.
    const stopPolling = setVisibleInterval(() => void fetchDiscovery(true), DISCOVERY_REFRESH_MS)

    return () => {
      cancelled = true
      stopPolling()
    }
  }, [address, chainId, refreshCounter])

  // [goal 171b] The two refs follow the pair too: a wallet that has no answer yet is a first load (its first failure shows the error, the next
  // one falls back to the multicall), whatever the previous wallet's reads came to. `answered` is the render's own, already reset above.
  const prevPairRef = useRef(pairKey)
  useEffect(() => {
    if (prevPairRef.current !== pairKey) {
      failCountRef.current = 0
      hasAnswerRef.current = answered
    }
    prevPairRef.current = pairKey
  }, [pairKey, answered])

  return { tokens, answered, isLoading, isError, isAvailable, truncated, refreshCounter, rateLimitedUntil, bump }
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

  const pairKey = pairOf(address, activeChainId)
  const discovery = useDiscoveredTokens(address, activeChainId)
  const useAlchemyPath = discovery.isAvailable
  // [goal 171b] `discovery.tokens` is already this wallet's on this chain (the hook resets in the render that sees a new pair). [goal 171]
  // Before that, the render after a switch held the previous list, and asking prices for it on the new chain was a wasted request.
  const discoveredHere = discovery.tokens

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
      for (const d of discoveredHere) {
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
  }, [useAlchemyPath, discoveredHere, multicallBalances, nativeEthBalance, chainTokens, curatedByAddress, activeChainId])

  // ── Step 2: fetch USD prices ───────────────────────────
  // [goal 171] Prices are kept WITH the chain they belong to: the same address is a different token (and price) on another chain.
  // [goal 171b / A124 S-1] ... and with the wallet: the prices, the failure, the wait and "Last updated" of the page belong to ONE wallet on ONE chain.
  const [prices, setPrices] = useState<{ pair: string | null; map: Record<string, number> }>({ pair: pairKey, map: {} })
  const [pricesWaitUntil, setPricesWaitUntil] = useState<number | null>(null)
  const [pricesLoading, setPricesLoading] = useState(false)
  const [pricesError, setPricesError] = useState(false)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  // Reset in the render that sees a new pair (as the discovery state above), so no frame shows the previous wallet's values or time. The price read
  // below sets them again from the pair's own read: a kept one (under 60 s) brings its own time, a fresh one the time it landed.
  const [pricesPair, setPricesPair] = useState(pairKey)
  if (pricesPair !== pairKey) {
    setPricesPair(pairKey)
    setPrices({ pair: pairKey, map: {} })
    setPricesWaitUntil(null)
    setPricesLoading(false)
    setPricesError(false)
    setLastUpdated(null)
  }

  // [goal 171] ONE price read per chain load. The native balance and the discovered tokens land at different moments, and each used to
  // send its own request: the page now waits for the chain's holdings, and always prices the chain's native token in the same read.
  const discoveryReady = !useAlchemyPath || discovery.answered || discovery.isError
  const heldAddressesKey = useMemo(() => {
    if (heldEntries.length === 0) return ''
    const set = new Set(heldEntries.map((e) => e.token.address.toLowerCase()))
    const native = useAlchemyPath ? chainTokens.find(isNativeETH) : undefined
    if (native) set.add(native.address.toLowerCase())
    return [...set].sort().join(',')
  }, [heldEntries, useAlchemyPath, chainTokens])

  const [refreshCounter, setRefreshCounter] = useState(0)
  // [goal 171] While the route's 429 says to wait, the buttons send nothing: the answer would be the same refusal.
  const waitUntil = Math.max(discovery.rateLimitedUntil ?? 0, pricesWaitUntil ?? 0)
  const refresh = () => {
    if (Date.now() < waitUntil) return
    setRefreshCounter((n) => n + 1)
    discovery.bump()
  }
  const fetchIdRef = useRef(0)

  useEffect(() => {
    if (heldEntries.length === 0) {
      setPrices({ pair: pairKey, map: {} })
      setPricesError(false)
      setPricesLoading(false)
      return
    }

    if (!discoveryReady) return

    let cancelled = false
    const myFetchId = ++fetchIdRef.current

    // [goal 171] Through the shared prices read (portfolio-prices-client.ts): what is kept under 60 s is not asked again; the timer asks fresh.
    const fetchPrices = async (fresh: boolean) => {
      const addresses = heldAddressesKey ? heldAddressesKey.split(',') : []
      const kept = fresh ? null : peekPrices(activeChainId, addresses)
      if (!kept) setPricesLoading(true)
      try {
        const read = kept ?? (await readPrices(activeChainId, addresses, { fresh }))
        if (cancelled || fetchIdRef.current !== myFetchId) return
        if (read.ok) {
          setPrices({ pair: pairKey, map: read.prices })
          setPricesError(false)
          setPricesWaitUntil(null)
          setLastUpdated(new Date(read.at))
        } else {
          // A failed or refused read never wipes the values on screen: `prices` stays as it was.
          setPricesError(true)
          setPricesWaitUntil(read.waitSeconds !== null ? Date.now() + read.waitSeconds * 1000 : null)
        }
      } finally {
        if (!cancelled && fetchIdRef.current === myFetchId) setPricesLoading(false)
      }
    }

    void fetchPrices(false)
    // [fix/v1-maintenance C3] paused while the tab is hidden; one refresh when it is visible again.
    const stopPolling = setVisibleInterval(() => void fetchPrices(true), PRICES_REFRESH_MS)

    return () => {
      cancelled = true
      stopPolling()
    }
  }, [heldAddressesKey, heldEntries.length, refreshCounter, activeChainId, pairKey, discoveryReady])

  // ── Step 3: enrich + sort ──────────────────────────────
  const tokens = useMemo<PortfolioToken[]>(() => {
    const enriched: PortfolioToken[] = heldEntries.map((entry) => {
      const priceUsd = (prices.pair === pairKey ? prices.map : NO_PRICES)[entry.token.address.toLowerCase()] ?? null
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
  }, [heldEntries, prices, pairKey])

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
    rateLimitedUntil: (useAlchemyPath ? discovery.isError : false) || pricesError ? (waitUntil > 0 ? waitUntil : null) : null,
  }
}
