'use client'

import { fmtUsd } from '@/lib/format'
import { useEffect, useMemo, useState } from 'react'
import { useAccount } from 'wagmi'
import { type Token } from '@/lib/tokens'
import { usePortfolio, type PortfolioToken } from '@/hooks/usePortfolio'
import { useTokenImport } from '@/hooks/useTokenImport'
import { useActiveChainId } from '@/hooks/useChainId'
import { useSecondsLeft } from '@/hooks/useSecondsLeft'
import { getChainConfig } from '@/lib/chains/registry'
import {
  ALL_HIDDEN_NOTE,
  HIDE_SMALL_LABEL,
  PORTFOLIO_TRUNCATED_NOTE,
  THIRD_PARTY_NOTE,
  portfolioFailureNote,
  UNVERIFIED_TOKEN_NAME,
  buildPortfolioView,
  shortAddress as shortenAddress,
  showAllLabel,
  type RowView,
} from '@/lib/portfolio-view'

interface PortfolioTabProps {
  onSwapToken?: (token: Token) => void
}

// A discovered token that is NOT in the ACTIVE chain's curated list (isCuratedToken — mainnet's
// DEFAULT_TOKENS on chain 1, the Base/Arbitrum catalog elsewhere) is rendered in the "Discovered
// in Wallet" section with the dashed-border treatment and the Add-to-Tokens CTA. The split, the
// $1.00 default filter, the ordering and the junk-name masking live in @/lib/portfolio-view, shared with v2.

function formatLastUpdated(date: Date | null, now: number): string {
  if (!date) return ''
  const seconds = Math.max(0, Math.floor((now - date.getTime()) / 1000))
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ago`
}

// Initials avatar shown when a token logo fails to load. Cream-gold disc
// with the symbol's first letter — same palette as the rest of the app.
// A masked (junk-metadata) token never loads its logo and never shows its symbol: "?".
function TokenAvatar({ token, masked = false }: { token: Token; masked?: boolean }) {
  const [errored, setErrored] = useState(false)
  if (masked || errored || !token.logoURI) {
    return (
      <div
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-cream-gold text-[11px] font-bold text-[#080B10]"
        aria-hidden
      >
        {masked ? '?' : token.symbol.charAt(0).toUpperCase()}
      </div>
    )
  }
  return (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      src={token.logoURI}
      alt={`${token.symbol} logo`}
      width={32}
      height={32}
      className="h-8 w-8 shrink-0 rounded-full bg-surface object-cover"
      onError={() => setErrored(true)}
    />
  )
}

// ── Standard (curated) row ───────────────────────────────

function PortfolioRow({
  entry,
  onSwapToken,
}: {
  entry: PortfolioToken
  onSwapToken?: (token: Token) => void
}) {
  const { token, balanceFormatted, valueUsd } = entry
  return (
    <div className="flex items-center justify-between rounded-xl border border-cream-08 bg-surface-tertiary px-3 py-2.5 transition hover:border-cream-15">
      <div className="flex min-w-0 items-center gap-3">
        <TokenAvatar token={token} />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-cream">{token.symbol}</div>
          <div className="truncate text-[11px] text-cream-50">{token.name}</div>
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="text-right">
          <div className="text-sm font-semibold text-cream tabular-nums">{balanceFormatted}</div>
          <div className="text-xs text-cream-50 tabular-nums">
            {valueUsd !== null ? fmtUsd(valueUsd) : 'n/a'}
          </div>
        </div>
        {onSwapToken && (
          <button
            onClick={() => onSwapToken(token)}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-cream-08 px-2.5 text-[11px] font-medium text-cream-50 transition hover:border-cream-35 hover:text-cream"
            aria-label={`Swap ${token.symbol}`}
          >
            Swap
          </button>
        )}
      </div>
    </div>
  )
}

// ── Discovered row (Alchemy non-DEFAULT_TOKENS) ──────────

function DiscoveredRow({
  row,
  imported,
  onAdd,
  onSwapToken,
}: {
  row: RowView
  imported: boolean
  onAdd: (token: Token) => void
  onSwapToken?: (token: Token) => void
}) {
  const { token, balanceFormatted, valueUsd } = row.entry
  // After import the row visually rejoins the curated set (solid border,
  // Swap button). Pre-import: dashed border, address shown, Add CTA.
  return (
    <div
      className={`flex items-center justify-between rounded-xl bg-surface-tertiary px-3 py-2.5 transition ${
        imported
          ? 'border border-cream-08 hover:border-cream-15'
          : 'border border-dashed border-cream-08 hover:border-cream-15'
      }`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <TokenAvatar token={token} masked={row.masked} />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-cream">{row.masked ? UNVERIFIED_TOKEN_NAME : token.symbol}</div>
          <div className={`truncate text-[11px] ${row.masked ? 'font-mono text-cream-35' : 'text-cream-50'}`} title={row.masked ? token.address : undefined}>
            {row.subtitle}
          </div>
          {!imported && !row.masked && (
            <div
              className="mt-0.5 font-mono text-[11px] text-cream-35"
              title={token.address}
            >
              {shortenAddress(token.address)}
            </div>
          )}
          {row.nonCatalog && (
            <div className="mt-0.5 text-[10px] leading-snug text-cream-35" data-testid="portfolio-third-party">
              {THIRD_PARTY_NOTE}
            </div>
          )}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="text-right">
          <div className="text-sm font-semibold text-cream tabular-nums">{balanceFormatted}</div>
          <div className="text-xs text-cream-50 tabular-nums">
            {valueUsd !== null ? fmtUsd(valueUsd) : 'n/a'}
          </div>
        </div>
        {imported ? (
          onSwapToken && (
            <button
              onClick={() => onSwapToken(token)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-cream-08 px-2.5 text-[11px] font-medium text-cream-50 transition hover:border-cream-35 hover:text-cream"
              aria-label={`Swap ${row.label}`}
            >
              Swap
            </button>
          )
        ) : (
          <button
            onClick={() => onAdd(token)}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-cream-gold/40 bg-cream-gold/10 px-2.5 text-[11px] font-medium text-cream-gold transition hover:bg-cream-gold/20"
            aria-label={`Add ${row.label} to tokens`}
          >
            Add
          </button>
        )}
      </div>
    </div>
  )
}

function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={spinning ? 'animate-spin' : ''}
      aria-hidden="true"
    >
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  )
}

export default function PortfolioTab({ onSwapToken }: PortfolioTabProps) {
  const { isConnected } = useAccount()
  const { tokens, totalValueUsd, isLoading, isError, lastUpdated, refresh, isChainSupported, truncated, rateLimitedUntil } = usePortfolio()
  // [goal 171] After a 429 the line says how long to wait and the button waits with it.
  const waitSeconds = useSecondsLeft(isError ? rateLimitedUntil : null)
  const { importToken } = useTokenImport()
  const activeChainId = useActiveChainId()
  // [FIX-CHAIN-SCOPED-FEATURE-MESSAGES] The chain's own display name, from the registry — never a
  // literal — used both by the availability state below and by the empty-state copy.
  const chainDisplayName = (() => {
    try { return getChainConfig(activeChainId).name } catch { return 'this chain' }
  })()

  // Tracks tokens the user has imported this session. addCustomToken in
  // lib/tokens mutates a module-level array but TokenSelector reads it
  // only on render; for our purposes the per-component set is enough
  // and avoids the implicit dependency on tokens.ts internals.
  const [importedAddrs, setImportedAddrs] = useState<Set<string>>(new Set())

  const handleAdd = async (token: Token) => {
    const lower = token.address.toLowerCase()
    if (importedAddrs.has(lower)) return
    const result = await importToken(token.address)
    if (result) {
      setImportedAddrs((prev) => {
        const next = new Set(prev)
        next.add(lower)
        return next
      })
    }
  }

  // Tick once per second so the "X seconds ago" string updates without
  // depending on lastUpdated identity. Pauses when there's no timestamp.
  const [now, setNow] = useState<number>(() => Date.now())
  useEffect(() => {
    if (!lastUpdated) return
    const id = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(id)
  }, [lastUpdated])

  // [fix/portfolio-tokens-view] Closed on every page load (plain state, never persisted).
  const [showAll, setShowAll] = useState(false)

  // Split tokens into the curated set (rendered in CATEGORY_DISPLAY_ORDER
  // buckets) and the discovered-non-default set (rendered last under
  // "Discovered in Wallet"). Rows under $1.00 / unpriced are left out unless `showAll`.
  const { grouped, discovered, smallCount, visibleCount } = useMemo(
    () => buildPortfolioView(tokens, activeChainId, showAll),
    [tokens, activeChainId, showAll],
  )
  // Prices have not landed yet: every row is "unpriced" for a moment. Show the skeleton, not an
  // empty list and a false "nothing is worth $1.00".
  const awaitingPrices = !isError && isLoading && lastUpdated === null && tokens.length > 0

  if (!isConnected) {
    return (
      <div className="rounded-xl border border-cream-08 bg-surface-tertiary p-6 text-center">
        <p className="text-sm text-cream-35">Connect your wallet to view your portfolio</p>
      </div>
    )
  }

  // [FIX-CHAIN-SCOPED-FEATURE-MESSAGES] The active chain has no Alchemy discovery endpoint
  // (isPortfolioSupportedChain, via usePortfolio's isChainSupported) — token discovery never ran
  // (usePortfolio skips the request that would 400), so none of the loading/error/empty states
  // below apply. Named after the actual selected chain, not a hardcoded one.
  if (!isChainSupported) {
    return (
      <div className="rounded-xl border border-cream-08 bg-surface-tertiary p-6 text-center" data-testid="portfolio-chain-unavailable">
        <p className="text-sm text-cream-35">Portfolio isn&apos;t available on {chainDisplayName} yet.</p>
      </div>
    )
  }

  return (
    <div className="w-full space-y-3">
      {/* Header */}
      <div className="rounded-xl border border-cream-08 bg-surface-secondary px-4 py-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium uppercase tracking-[0.12em] text-cream-50">
              Total value
            </div>
            <div className="mt-1 text-2xl font-bold text-cream tabular-nums">
              {totalValueUsd !== null ? fmtUsd(totalValueUsd) : 'n/a'}
            </div>
            <div className="mt-1 text-[11px] text-cream-50">
              {lastUpdated ? `Last updated ${formatLastUpdated(lastUpdated, now)}` : 'Loading prices…'}
            </div>
          </div>
          <button
            onClick={refresh}
            disabled={isLoading}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-cream-08 text-cream-50 transition hover:border-cream-35 hover:text-cream disabled:opacity-50"
            aria-label="Refresh portfolio"
          >
            <RefreshIcon spinning={isLoading} />
          </button>
        </div>
      </div>

      {/* Error */}
      {isError && (
        <div className="flex items-center justify-between rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          <span>{portfolioFailureNote(waitSeconds)}</span>
          <button
            onClick={refresh}
            disabled={waitSeconds > 0}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-danger/40 px-2 text-[11px] font-semibold text-danger transition hover:bg-danger/20 disabled:opacity-50"
          >
            Try again
          </button>
        </div>
      )}

      {/* Loading skeleton (initial fetch, no rows yet) */}
      {((isLoading && tokens.length === 0 && !isError) || awaitingPrices) && (
        <div className="space-y-2">
          {[...Array(4)].map((_, i) => (
            <div
              key={i}
              className="h-[60px] animate-pulse rounded-xl bg-surface-tertiary"
            />
          ))}
        </div>
      )}

      {/* Empty (connected, no balances, not loading) */}
      {!isLoading && !isError && tokens.length === 0 && (
        <div className="rounded-xl border border-cream-08 bg-surface-tertiary p-6 text-center">
          <p className="text-sm text-cream-35">No tokens found in this wallet on {chainDisplayName}.</p>
        </div>
      )}

      {/* [fix/portfolio-tokens-view] Small balances and unpriced tokens are hidden by default; nothing is removed. */}
      {!awaitingPrices && smallCount > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0 px-1" data-testid="portfolio-small-toggle">
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            aria-expanded={showAll}
            className="inline-flex min-h-[44px] items-center rounded-lg text-[12px] font-medium text-cream-50 transition hover:text-cream"
          >
            {showAll ? HIDE_SMALL_LABEL : showAllLabel(smallCount)}
          </button>
          {!showAll && visibleCount === 0 && <span className="text-[12px] text-cream-35">{ALL_HIDDEN_NOTE}</span>}
        </div>
      )}

      {/* Curated token list — grouped by category */}
      {!awaitingPrices && grouped.length > 0 && (
        <div className="space-y-4">
          {grouped.map(([category, entries]) => (
            <div key={category} className="space-y-1.5">
              <div className="px-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-cream-35">
                {category}
              </div>
              {entries.map((row) => (
                <PortfolioRow
                  key={row.entry.token.address}
                  entry={row.entry}
                  onSwapToken={onSwapToken}
                />
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Discovered (Alchemy-only) — appended at the very end */}
      {!awaitingPrices && discovered.length > 0 && (
        <div className="space-y-1.5 pt-2">
          <div className="px-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-cream-35">
            Discovered in Wallet
          </div>
          {discovered.map((row) => (
            <DiscoveredRow
              key={row.entry.token.address}
              row={row}
              imported={importedAddrs.has(row.entry.token.address.toLowerCase())}
              onAdd={handleAdd}
              onSwapToken={onSwapToken}
            />
          ))}
        </div>
      )}

      {/* [fix/portfolio-tokens-view] Discovery stopped early: say so, quietly. */}
      {truncated && (
        <p className="px-1 pt-1 text-[11px] text-cream-35" data-testid="portfolio-truncated">
          {PORTFOLIO_TRUNCATED_NOTE}
        </p>
      )}
    </div>
  )
}
