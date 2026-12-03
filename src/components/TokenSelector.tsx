'use client'

import { useState, useMemo, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_TOKENS, CATEGORY_DISPLAY_ORDER, isNativeETH, type Token } from '@/lib/tokens'
import { useTokenBalances } from '@/hooks/useTokenBalances'
import TokenAddressBadge from './TokenAddressBadge'
import TokenLogo from './TokenLogo'
import CategoryChips from './CategoryChips'
import { useTokenImport } from '@/hooks/useTokenImport'
import { useImportedTokens } from '@/hooks/useImportedTokens'
import { useQuoteChainId } from '@/hooks/useChainId'
import { DEFAULT_CHAIN_ID } from '@/lib/chains'
import { getChainTokenList, getFullCatalog, getPopularTokens, getSearchCatalog, rankSearchMatches, computeLowLiquidityDemotions, getStockTokens, withStockTokens, SEARCH_RESULT_LIMIT } from '@/lib/chains/tokens'

// ── Popular tokens shown as quick-select chips ────────────
const POPULAR_SYMBOLS = ['ETH', 'USDC', 'USDT', 'WBTC', 'DAI', 'WETH', 'LINK', 'UNI']

// [fix/token-search-ranking-squatting] Stable empty-array reference (never a fresh [] per
// render) for the common case of no demoted matches.
const EMPTY_TOKENS: Token[] = []


interface Props {
  selected: Token | null
  onSelect: (token: Token) => void
  disabledAddress?: string
  /** [CHORE-DCA-WETH-INPUT] When true, native ETH is hidden from EVERY list (popular
   *  chips, Your Tokens, category groups, search) so it can't be picked as a spend/input
   *  token; WETH stays selectable. Off by default — instant swap and the DCA OUTPUT/buy
   *  selector are byte-identical. Set true ONLY on the DCA INPUT selector. */
  hideNativeInput?: boolean
}

export default function TokenSelector({ selected, onSelect, disabledAddress, hideNativeInput = false }: Props) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  // [SPRINT token-selector-ux P4] Active category filter. null ⇒ show all (exact
  // pre-P4 behaviour). When set, BOTH the grouped view and the long-tail search
  // are restricted to tokens whose `category` matches.
  const [activeCategory, setActiveCategory] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const { importToken, importing, error: importError } = useTokenImport()
  const { balances: balanceMap } = useTokenBalances()
  // [P221 / fix/token-selector-chain-aware] Per-chain token catalog. Mainnet keeps
  // the full DEFAULT_TOKENS list (categories + balances) exactly as before; other
  // chains browse their own catalog. Memoised so the dependent lists below stay
  // referentially stable.
  //
  // useQuoteChainId (NOT useActiveChainId): the catalog must match SwapBox's quote
  // chain in BOTH wallet states — disconnected visitors browse whatever chain they
  // picked in ChainSelector, not a hardcoded mainnet default. While connected, the
  // two hooks agree (both resolve to the wallet's chain), so nothing changes for
  // the wallet-gated DCA/Limit/Conditional panels.
  const activeChainId = useQuoteChainId()
  const isMainnet = activeChainId === DEFAULT_CHAIN_ID
  // [fix/imported-tokens-persist] The user's saved imports for THIS chain (hydrated from
  // localStorage). Merged into the browse list below so an import is still there after a
  // reload, not only findable by pasting its address again.
  const { tokens: importedTokens, remove: removeImported, revalidate: revalidateImported } = useImportedTokens(activeChainId)
  const catalog = useMemo(
    () => {
      const base = [...(isMainnet ? DEFAULT_TOKENS : getChainTokenList(activeChainId)), ...importedTokens]
      // [CHORE-DCA-WETH-INPUT] Drop native ETH from the catalog when this is a spend/input
      // selector. `tokensWithBalance` and `groups` derive from `catalog`, so they inherit it.
      return hideNativeInput ? base.filter((t) => !isNativeETH(t)) : base
    },
    [isMainnet, activeChainId, hideNativeInput, importedTokens],
  )

  const importedAddrs = useMemo(() => new Set(importedTokens.map((t) => t.address.toLowerCase())), [importedTokens])
  // Symbols the chain's catalog already uses — an import sharing one is an impersonation risk.
  const catalogSymbols = useMemo(
    () => new Set(getFullCatalog(activeChainId).map((t) => t.symbol.toLowerCase())),
    [activeChainId],
  )

  // [feat/token-selector-arrows-stocks] The chain's tokenized stocks come from the full catalog; only the Stocks tab lists them.
  const stockTokens = useMemo(() => getStockTokens(activeChainId), [activeChainId])
  const browsed = useMemo(
    () => (activeCategory === 'Stocks' ? withStockTokens(catalog, stockTokens) : catalog),
    [activeCategory, catalog, stockTokens],
  )

  // [SPRINT token-selector-ux P4] Categories actually present in the active catalog,
  // ordered by CATEGORY_DISPLAY_ORDER. Empty categories produce no chip ('Stocks' also
  // counts the full catalog, above). Drives the filter-chip row below the search input.
  const availableCategories = useMemo(() => {
    const present = new Set<string>()
    for (const token of catalog) present.add(token.category || 'Other')
    if (stockTokens.length > 0) present.add('Stocks')
    return CATEGORY_DISPLAY_ORDER.filter((cat) => present.has(cat))
  }, [catalog, stockTokens])

  // Focus input when modal opens
  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 50)
  }, [open])

  // [fix/imported-tokens-persist] Lazy re-validation: only when the picker opens, once per token per page-load.
  useEffect(() => {
    if (open) void revalidateImported()
  }, [open, revalidateImported])

  const isSearching = search.length > 0
  const q = search.toLowerCase()

  // Check if search looks like an address
  const isAddressSearch = /^0x[a-fA-F0-9]{40}$/.test(search.trim())

  // [SPRINT-9Y] Search the FULL pinned catalog for the active chain (the long tail),
  // chain-scoped (9P) and excluding the disabled side. Capped to SEARCH_RESULT_LIMIT
  // rows so a broad query never janks the list. Only computed while searching.
  const filtered = useMemo(() => {
    if (!isSearching) return [] as Token[]
    const disabled = disabledAddress?.toLowerCase()
    const matches = getSearchCatalog(activeChainId).filter(
      (t) =>
        t.address.toLowerCase() !== disabled &&
        // [CHORE-DCA-WETH-INPUT] Spend/input selector never surfaces native ETH in search.
        !(hideNativeInput && isNativeETH(t)) &&
        // [P4] When a category filter is active, search WITHIN it only.
        (activeCategory === null || (t.category || 'Other') === activeCategory) &&
        (t.symbol.toLowerCase().includes(q) ||
          t.name.toLowerCase().includes(q) ||
          t.address.toLowerCase().includes(q)),
    )
    // [fix/token-search-ranking] Exact symbol match first, then more `sources` — see
    // rankSearchMatches. Ranking never filters, so lookalikes stay reachable, just lower.
    return rankSearchMatches(matches, q).slice(0, SEARCH_RESULT_LIMIT)
    // `importedTokens` is the change signal: getSearchCatalog reads the (non-reactive) custom-token store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSearching, q, disabledAddress, activeChainId, activeCategory, hideNativeInput, importedTokens])

  // [fix/token-search-ranking-squatting] Same-symbol clones below the liquidity floor —
  // demoted under a divider below, never hidden. See computeLowLiquidityDemotions.
  const lowLiquiditySet = useMemo(() => computeLowLiquidityDemotions(filtered), [filtered])
  const normalMatches = lowLiquiditySet.size === 0 ? filtered : filtered.filter((t) => !lowLiquiditySet.has(t))
  const lowLiquidityMatches = lowLiquiditySet.size === 0 ? EMPTY_TOKENS : filtered.filter((t) => lowLiquiditySet.has(t))

  // Tokens with balance — sorted highest first, shown above categories
  const tokensWithBalance = useMemo(() => {
    const disabled = disabledAddress?.toLowerCase()
    return browsed
      .filter((t) => {
        const addr = t.address.toLowerCase()
        // [P4] Honor the active category filter so "Your Tokens" stays consistent.
        if (activeCategory !== null && (t.category || 'Other') !== activeCategory) return false
        return addr !== disabled && balanceMap.has(addr)
      })
      .sort((a, b) => {
        const balA = balanceMap.get(a.address.toLowerCase())?.raw ?? 0n
        const balB = balanceMap.get(b.address.toLowerCase())?.raw ?? 0n
        // Sort by USD-approximate value: raw * rough price factor
        // For simplicity, sort by raw amount (tokens with balance first)
        if (balB > balA) return 1
        if (balA > balB) return -1
        return 0
      })
  }, [disabledAddress, balanceMap, browsed, activeCategory])

  // Build category groups (only when not searching), excluding tokens already shown in "Your tokens"
  const groups = useMemo(() => {
    if (isSearching) return null
    const disabled = disabledAddress?.toLowerCase()
    const balanceAddrs = new Set(tokensWithBalance.map((t) => t.address.toLowerCase()))
    const categoryMap = new Map<string, Token[]>()
    for (const token of browsed) {
      const addr = token.address.toLowerCase()
      if (addr === disabled || balanceAddrs.has(addr)) continue
      const cat = token.category || 'Other'
      // [P4] When a category filter is active, only build that group.
      if (activeCategory !== null && cat !== activeCategory) continue
      if (!categoryMap.has(cat)) categoryMap.set(cat, [])
      categoryMap.get(cat)!.push(token)
    }
    return CATEGORY_DISPLAY_ORDER
      .filter((cat) => categoryMap.has(cat))
      .map((cat) => ({ label: cat, tokens: categoryMap.get(cat)! }))
  }, [disabledAddress, isSearching, tokensWithBalance, browsed, activeCategory])

  const popularTokens = useMemo(() => {
    const disabled = disabledAddress?.toLowerCase()
    if (!isMainnet) {
      // [P221] Non-mainnet: the chain catalog's popular tokens.
      const popularAddrs = new Set(getPopularTokens(activeChainId).map((t) => t.address.toLowerCase()))
      return catalog.filter(
        (t) => popularAddrs.has(t.address.toLowerCase()) && t.address.toLowerCase() !== disabled,
      )
    }
    return POPULAR_SYMBOLS.map((sym) =>
      DEFAULT_TOKENS.find(
        (t) =>
          t.symbol === sym &&
          t.address.toLowerCase() !== disabled &&
          // [CHORE-DCA-WETH-INPUT] Spend/input selector hides the native-ETH chip ('ETH'); WETH stays.
          !(hideNativeInput && isNativeETH(t)),
      ),
    ).filter(Boolean) as Token[]
  }, [disabledAddress, isMainnet, activeChainId, catalog, hideNativeInput])

  function closeModal() {
    setOpen(false)
    setSearch('')
    // [P4] Reset the category filter so the next open starts on "show all".
    setActiveCategory(null)
  }

  function handleSelect(token: Token) {
    onSelect(token)
    closeModal()
  }

  function renderRow(token: Token) {
    const addr = token.address.toLowerCase()
    const imported = importedAddrs.has(addr)
    return (
      <TokenRow
        key={token.address}
        token={token}
        onSelect={handleSelect}
        balance={balanceMap.get(addr)?.formatted}
        symbolCollision={imported && catalogSymbols.has(token.symbol.toLowerCase())}
        onRemove={imported ? removeImported : undefined}
      />
    )
  }

  async function handleImportToken() {
    const token = await importToken(search.trim())
    if (token) {
      handleSelect(token)
    }
  }

  return (
    <>
      {/* Trigger button */}
      <button
        onClick={() => setOpen(true)}
        className="flex min-h-[44px] items-center gap-2 rounded-full border border-cream-15 bg-surface-hover px-3 text-sm font-semibold text-cream-95 transition hover:border-cream-35 hover:bg-cream-05"
      >
        {selected ? (
          <>
            <TokenLogo token={selected} size={20} className="rounded-full" />
            {selected.symbol}
          </>
        ) : (
          <span className="text-cream-65">Select</span>
        )}
        <span className="text-cream-50">&#9662;</span>
      </button>

      {/* Modal — rendered via Portal to escape backdrop-filter containing block */}
      {open && createPortal(
        <div
          className="fixed inset-0 z-[70] flex items-end justify-center bg-[#080B10] sm:items-start sm:pt-[15vh]"
          onClick={closeModal}
        >
          <div
            className="w-full max-w-sm rounded-t-2xl border border-cream-08 bg-[#0F1318] p-4 shadow-2xl shadow-black/60 sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-cream">Select token</h3>
              {/* [chore/mobile-ux-polish] ≥44px dismiss hit area (was a ~16px glyph). */}
              <button onClick={closeModal} aria-label="Close" className="-mr-2 flex h-11 w-11 items-center justify-center text-lg text-cream-35 transition hover:text-cream">&#10005;</button>
            </div>

            {/* Search input */}
            <input
              ref={inputRef}
              type="text"
              placeholder="Search name, symbol or paste address..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="mb-3 w-full rounded-xl border border-cream-08 bg-surface-tertiary px-3 py-2.5 text-sm text-cream placeholder:text-cream-35 outline-none focus:border-cream-35 transition-colors"
            />

            {/* [P4] Category filter chips — one per category present in the catalog,
                ordered by CATEGORY_DISPLAY_ORDER. Tapping toggles the active filter
                (tap the active chip again ⇒ back to "show all"). Applies to BOTH the
                grouped view and the search results. */}
            {availableCategories.length > 0 && (
              // [chore/category-scroll-fix] Extracted to <CategoryChips/>: a real
              // horizontal scroller that works for desktop MOUSE users too (drag +
              // wheel-translation + edge-fade affordances), not only touch/trackpad.
              // The previous inline row overflowed but was un-scrollable AND
              // un-discoverable with a mouse — proven in real Chromium (see the
              // e2e/category-chips Playwright test; JSDOM could never prove layout).
              <CategoryChips
                categories={availableCategories}
                active={activeCategory}
                onToggle={(cat) => setActiveCategory((prev) => (prev === cat ? null : cat))}
              />
            )}

            {/* Popular tokens — quick select chips.
                [P4] Hidden while a category filter is active so the "show all"
                quick-picks don't leak cross-category tokens into the filtered view.
                With no active category this is unchanged from before P4. */}
            {!isSearching && activeCategory === null && (
              <div className="mb-3 flex flex-wrap gap-1.5">
                {popularTokens.map((token) => (
                  <button
                    key={token.address}
                    onClick={() => handleSelect(token)}
                    className="flex min-h-[44px] items-center gap-1.5 rounded-full border border-cream-08 bg-surface-tertiary px-3 text-xs font-medium text-cream-80 transition hover:border-cream-35 hover:bg-cream-05 hover:text-cream"
                  >
                    <TokenLogo token={token} size={16} />
                    {token.symbol}
                  </button>
                ))}
              </div>
            )}

            {/* Divider */}
            <div className="mb-2 border-t border-cream-08" />

            {/* Token list */}
            <div className="max-h-[50vh] overflow-y-auto bg-[#0F1318] scrollbar-thin sm:max-h-72">
              {isSearching ? (
                /* Flat search results */
                <>
                  {filtered.length > 0 && (
                    <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-cream-35">
                      {filtered.length === SEARCH_RESULT_LIMIT
                        ? `first ${SEARCH_RESULT_LIMIT} results: refine to narrow`
                        : `${filtered.length} result${filtered.length !== 1 ? 's' : ''}`}
                    </p>
                  )}
                  {normalMatches.map(renderRow)}

                  {/* [fix/token-search-ranking-squatting] Same-symbol clones below the
                      liquidity floor — demoted here, never hidden (still selectable). */}
                  {lowLiquidityMatches.length > 0 && (
                    <div className="mt-2">
                      <p className="border-t border-cream-08 px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-cream-35">
                        Low liquidity / unverified
                      </p>
                      {lowLiquidityMatches.map(renderRow)}
                    </div>
                  )}

                  {/* Import custom token by address */}
                  {filtered.length === 0 && isAddressSearch && (
                    <div className="py-4 text-center">
                      <p className="mb-2 text-sm text-cream-50">Token not in list</p>
                      <div className="mb-2">
                        <TokenAddressBadge address={search.trim() as `0x${string}`} isVerified={false} size="md" />
                      </div>
                      <p className="mb-3 px-4 text-xs leading-relaxed text-amber-300/80">
                        You are importing a token not in TeraSwap&apos;s default list. Anyone can create a token using any symbol or name. Verify the contract address matches the official source.
                      </p>
                      <button
                        onClick={handleImportToken}
                        disabled={importing}
                        className="rounded-lg border border-cream-gold bg-transparent px-4 py-2 text-xs font-semibold text-cream-gold transition hover:bg-cream-gold hover:text-[#080B10] disabled:opacity-50"
                      >
                        {importing ? 'Importing...' : 'Import token'}
                      </button>
                      {importError && (
                        <p className="mt-2 text-[11px] text-danger">{importError}</p>
                      )}
                    </div>
                  )}

                  {filtered.length === 0 && !isAddressSearch && (
                    <div className="py-6 text-center">
                      <p className="text-sm text-cream-35">No tokens found</p>
                      <p className="mt-1 text-[10px] text-cream-20">Paste a contract address to import any ERC-20 token</p>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {/* ── Your tokens (with balance) — shown first ── */}
                  {tokensWithBalance.length > 0 && (
                    <div className="mb-1">
                      <p className="sticky top-0 z-10 bg-[#0F1318] px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-cream-gold">
                        Your Tokens
                      </p>
                      {tokensWithBalance.map(renderRow)}
                    </div>
                  )}

                  {/* ── Categorized list (without tokens already in "Your Tokens") ── */}
                  {groups?.map((group) => (
                    <div key={group.label} className="mb-2">
                      <p className="bg-[#0F1318] px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-cream-35">
                        {group.label}
                      </p>
                      {group.tokens.map(renderRow)}
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

// ── Token row component ─────────────────────────────────────
// [fix/imported-tokens-persist] An imported row carries an explicit Remove (the only way a saved
// import leaves this browser) and, when its saved record no longer validates on the chain, is shown
// disabled as unavailable instead of being dropped. Non-imported rows render exactly as before.
function TokenRow({
  token,
  onSelect,
  balance,
  symbolCollision = false,
  onRemove,
}: {
  token: Token
  onSelect: (t: Token) => void
  balance?: string
  /** Imported token whose symbol is already used by a catalog token on this chain. */
  symbolCollision?: boolean
  onRemove?: (address: string) => void
}) {
  const unavailable = token.unavailable === true
  const main = (
    <button
      onClick={() => onSelect(token)}
      disabled={unavailable}
      className={`flex w-full items-center gap-3 rounded-xl p-2 text-left transition hover:bg-[#1E2530] ${unavailable ? 'cursor-not-allowed opacity-50' : ''}`}
    >
      <TokenLogo token={token} size={32} className="bg-surface-tertiary" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-cream-gold">{token.symbol}</div>
        <div className="truncate text-xs text-cream-35">{token.name}</div>
        {/* A symbol clash with a listed token gets the full address treatment (copy + explorer link). */}
        <TokenAddressBadge address={token.address} size={symbolCollision ? 'md' : 'sm'} showExplorerLink={symbolCollision} />
        {symbolCollision && (
          <div className="mt-0.5 text-[10px] leading-snug text-amber-300/80">
            Same symbol as a listed token: verify the contract address
          </div>
        )}
        {unavailable && (
          <div className="mt-0.5 text-[10px] leading-snug text-danger">
            Unavailable: this chain no longer returns a valid ERC-20 at this address
          </div>
        )}
      </div>
      {balance && (
        <div className="text-right">
          <div className="text-sm font-medium text-cream-80">{balance}</div>
        </div>
      )}
    </button>
  )
  if (!onRemove) return main
  return (
    <div className="flex items-center">
      <div className="min-w-0 flex-1">{main}</div>
      <button
        onClick={() => onRemove(token.address)}
        aria-label={`Remove ${token.symbol}`}
        className="ml-1 min-h-[44px] shrink-0 rounded-lg px-2 text-[11px] font-medium text-cream-50 transition hover:text-danger"
      >
        Remove
      </button>
    </div>
  )
}
