'use client'

import { fmtUsd, fmtPct, fmtFixed } from '@/lib/format'
import { useEffect, useState } from 'react'
import { useAccount, useChainId, useReadContract } from 'wagmi'
import { formatUnits } from 'viem'
import { useOrderEngine } from '@/hooks/useOrderEngine'
import { OrderType, PriceCondition } from '@/lib/order-engine'
import type { AutonomousOrder, AutonomousOrderStatus } from '@/lib/order-engine'
import { chainlinkAggregatorAbi } from '@/lib/chainlink'
import { failedOrderReason } from '@/lib/order-engine/failed-reason'
import { isLiveOrderStatus } from '@/lib/order-engine/executions-client'
import { explorerTxUrl } from '@/lib/chains/tokens'
import { getChainName } from '@/lib/chains/registry'
import ExecutionTimeline from './ExecutionTimeline'
import DCAPositionStats from './dca/DCAPositionStats'
import OrderCancelReviewModal from './OrderCancelReviewModal'
import { playTouchMP3 } from '@/lib/sounds'
import { useToast } from '@/components/ToastProvider'
import { alreadyFinishedToast, lastKnownProgress } from '@/lib/order-engine/finished-copy'

// ── Status config ──────────────────────────────────────
const STATUS_CONFIG: Record<AutonomousOrderStatus, { label: string; color: string; dot: string }> = {
  signing:          { label: 'Signing',          color: 'text-amber-300',  dot: 'bg-amber-400'  },
  active:           { label: 'Active',           color: 'text-emerald-300', dot: 'bg-emerald-400' },
  executing:        { label: 'Executing',        color: 'text-blue-300',   dot: 'bg-blue-400'   },
  partially_filled: { label: 'Partially Filled', color: 'text-blue-300',   dot: 'bg-blue-400'   },
  filled:           { label: 'Filled',           color: 'text-emerald-300', dot: 'bg-emerald-400' },
  cancelled:        { label: 'Cancelled',        color: 'text-cream-40',   dot: 'bg-cream-40'   },
  expired:          { label: 'Expired',          color: 'text-cream-40',   dot: 'bg-cream-40'   },
  error:            { label: 'Failed',           color: 'text-red-400',    dot: 'bg-red-400'    },
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000'

type FilterType = 'active' | 'completed' | 'cancelled'

// ── Main component ─────────────────────────────────────
export default function OrderDashboard() {
  const { address } = useAccount()
  // [fix/cross-chain-order-cancel] The wallet's active chain — passed to each OrderCard so it can
  // show the order's own chain and flag a mismatch before the Cancel click.
  const connectedChainId = useChainId()
  const {
    orders, activeOrders, historyOrders: _historyOrders,
    cancelOrder, cancelAllOrders, removeOrder,
    // [fix/dca-finished-order-shown-incomplete R5] The pre-cancel check in flight: that control shows itself busy.
    cancelChecking = null,
    pendingCancel, confirmCancel, clearPendingCancel,
    isLoading,
    // [AUDIT-W6 / W6-M-01] Active orders are private — reading them takes one
    // session signature. When the user rejected the prompt, offer a retry.
    readAuthDenied, requestOrdersReadAuth,
    latestEvent,
  } = useOrderEngine()
  // [fix/dca-finished-order-shown-incomplete] This list's Cancel asks the server first: an order already finished there gets
  // "Nothing to cancel" (the owner's words), nothing is signed or sent, and its row takes the server's status and count.
  const { toast } = useToast()
  useEffect(() => {
    const finishedToast = alreadyFinishedToast(latestEvent)
    if (finishedToast) toast(finishedToast)
    // The event alone: a new toast identity must not replay it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestEvent])

  const [filter, setFilter] = useState<FilterType>('active')
  const [expandedId, setExpandedId] = useState<string | null>(null)

  // [Melhoria 1] Derived lists
  const completedOrders = orders.filter(o => o.status === 'filled')
  const cancelledOrders = orders.filter(o => ['cancelled', 'expired', 'error'].includes(o.status))

  const filteredOrders = filter === 'active' ? activeOrders
    : filter === 'completed' ? completedOrders
    : cancelledOrders

  if (!address) {
    return (
      <div className="flex flex-col items-center gap-4 rounded-2xl border border-cream-08 bg-surface-secondary/60 px-6 py-12 text-center backdrop-blur-md">
        <span className="text-4xl">🔗</span>
        <p className="text-sm text-cream-50">Connect your wallet to view orders</p>
      </div>
    )
  }

  // [Melhoria 5] Loading skeletons
  if (isLoading) {
    return (
      <div className="flex flex-col gap-2">
        {[0, 1, 2].map(i => (
          <div key={i} className="flex items-center gap-3 rounded-2xl border border-cream-08 bg-surface-secondary/60 px-4 py-3 backdrop-blur-md">
            <div className="h-9 w-9 shrink-0 animate-pulse rounded-xl bg-cream-08" />
            <div className="flex flex-1 flex-col gap-1.5">
              <div className="h-3.5 w-32 animate-pulse rounded bg-cream-08" />
              <div className="h-2.5 w-20 animate-pulse rounded bg-cream-08" />
            </div>
            <div className="h-3 w-14 animate-pulse rounded bg-cream-08" />
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {/* [W6-M-01] The read-signature prompt was rejected — active orders stay hidden until signed. */}
      {readAuthDenied && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-cream-08 bg-surface-secondary/60 px-4 py-3 backdrop-blur-md">
          <p className="text-xs text-cream-50">
            Your active orders are private: sign a free message (no transaction) to view them.
          </p>
          <button
            type="button"
            onClick={() => void requestOrdersReadAuth?.()}
            className="shrink-0 rounded-lg border border-cream-15 px-3 py-1.5 text-xs font-medium text-cream-90 transition-colors hover:bg-cream-08"
          >
            Sign to view
          </button>
        </div>
      )}
      {/* [CANCEL-REVIEW] No cancel/invalidate executes until the user confirms this frozen plan. */}
      {pendingCancel && <OrderCancelReviewModal review={pendingCancel} onConfirm={confirmCancel} onCancel={clearPendingCancel} />}
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-cream">
          My Orders
          {orders.length > 0 && (
            <span className="ml-2 rounded-full bg-cream-08 px-2 py-0.5 text-xs font-medium text-cream-50">
              {orders.length}
            </span>
          )}
        </h3>
        {activeOrders.length > 1 && (
          <button
            onClick={() => { playTouchMP3(); cancelAllOrders() }}
            disabled={cancelChecking === 'all'}
            aria-busy={cancelChecking === 'all' || undefined}
            className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-1 text-xs font-medium text-red-400 transition-colors hover:bg-red-500/20 disabled:opacity-50"
          >
            Cancel All ({activeOrders.length})
          </button>
        )}
      </div>

      {/* [Melhoria 1] Filter tabs: Active / Completed / Cancelled */}
      <div className="flex gap-1 rounded-xl border border-cream-08 bg-surface-secondary/40 p-0.5">
        {([
          ['active', `Active (${activeOrders.length})`],
          ['completed', `Completed (${completedOrders.length})`],
          ['cancelled', `Cancelled (${cancelledOrders.length})`],
        ] as [FilterType, string][]).map(([key, label]) => (
          <button
            key={key}
            onClick={() => { playTouchMP3(); setFilter(key) }}
            className={`min-w-0 flex-1 rounded-lg py-2 text-xs font-semibold transition-all ${
              filter === key
                ? 'bg-cream-gold text-[#080B10]'
                : 'text-cream-50 hover:text-cream'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Order list */}
      {filteredOrders.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-cream-08 bg-surface-secondary/60 px-6 py-10 text-center backdrop-blur-md">
          <span className="text-3xl opacity-30">📋</span>
          <p className="text-xs text-cream-40">
            {filter === 'active' ? 'No active orders' : filter === 'completed' ? 'No completed orders' : 'No cancelled orders'}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filteredOrders.map(order => (
            <OrderCard
              key={order.id}
              order={order}
              expanded={expandedId === order.id}
              onToggle={() => setExpandedId(prev => prev === order.id ? null : order.id)}
              onCancel={() => cancelOrder(order.id)}
              cancelBusy={cancelChecking === order.id}
              onRemove={() => removeOrder(order.id)}
              connectedChainId={connectedChainId}
            />
          ))}
        </div>
      )}
    </div>
  )
}

// ── Live Chainlink Price ──────────────────────────────
function LivePrice({ priceFeed, targetPrice, decimals = 8 }: {
  priceFeed: string
  targetPrice: string
  decimals?: number
}) {
  const { data } = useReadContract({
    address: priceFeed as `0x${string}`,
    abi: chainlinkAggregatorAbi,
    functionName: 'latestRoundData',
    query: { refetchInterval: 30_000, enabled: priceFeed !== ZERO_ADDR },
  })

  if (!data) return null

  const answer = (data as readonly [bigint, bigint, bigint, bigint, bigint])[1]
  if (!answer || answer <= 0n) return null

  const currentPrice = Number(formatUnits(answer, decimals))
  const target = Number(formatUnits(BigInt(targetPrice), decimals))
  if (target === 0) return null

  const pctDiff = ((currentPrice - target) / target) * 100
  const isClose = Math.abs(pctDiff) < 2

  return (
    <span className={`text-xs ${isClose ? 'text-amber-300' : 'text-cream-35'}`}>
      Now {fmtUsd(currentPrice)}
      {' '}({fmtPct(pctDiff, 1, { sign: true })})
    </span>
  )
}

// ── Order Card ─────────────────────────────────────────
function OrderCard({
  order, expanded, onToggle, onCancel, cancelBusy = false, onRemove, connectedChainId,
}: {
  order: AutonomousOrder
  expanded: boolean
  onToggle: () => void
  onCancel: () => void
  /** [R5] This order's pre-cancel check is in flight: the Cancel button shows itself busy. */
  cancelBusy?: boolean
  onRemove: () => void
  // [fix/cross-chain-order-cancel] Optional, defaults to this order's own chain (assume no
  // mismatch) so a caller that doesn't pass it renders exactly as before.
  connectedChainId?: number
}) {
  const statusCfg = STATUS_CONFIG[order.status] || STATUS_CONFIG.error
  const isActive = ['signing', 'active', 'executing', 'partially_filled'].includes(order.status)
  const isDCA = order.orderType === OrderType.DCA
  const orderChainId = order.chainId ?? 1
  const activeChainId = connectedChainId ?? orderChainId
  const chainMismatch = isActive && activeChainId !== orderChainId
  const chainName = getChainName(orderChainId)
  const dcaProgress = isDCA && order.dcaTotal > 0
    ? Math.min((order.dcaExecuted ?? 0) / order.dcaTotal, 1)
    : 0

  // [Melhoria 4] Separate Stop Loss and Take Profit
  const typeCfg = (() => {
    if (order.orderType === OrderType.LIMIT) return { label: 'Limit', icon: '⇅' }
    if (order.orderType === OrderType.DCA) return { label: 'DCA', icon: '⟳' }
    // OrderType.STOP_LOSS — differentiate by condition
    if (order.order.condition === PriceCondition.ABOVE) return { label: 'Take Profit', icon: '🎯' }
    return { label: 'Stop Loss', icon: '🛡️' }
  })()

  // [Melhoria 2] Target price
  const hasPrice = order.orderType !== OrderType.DCA && order.order.priceFeed !== ZERO_ADDR
  const targetPriceStr = hasPrice ? (() => {
    try {
      const val = Number(formatUnits(BigInt(order.order.targetPrice.toString()), 8))
      return fmtFixed(val, 2)
    } catch { return null }
  })() : null

  const targetLabel = targetPriceStr ? (() => {
    if (order.orderType === OrderType.LIMIT) return `@ $${targetPriceStr}`
    if (order.order.condition === PriceCondition.BELOW) return `SL ≤ $${targetPriceStr}`
    return `TP ≥ $${targetPriceStr}`
  })() : null

  // Format amounts
  const amountIn = (() => {
    try {
      const raw = BigInt(order.order.amountIn.toString())
      return formatUnits(raw, order.tokenInDecimals || 18)
    } catch { return '?' }
  })()

  // Time remaining
  const timeLeft = (() => {
    if (!isActive || !order.expiresAt) return null
    const diff = order.expiresAt - Date.now()
    if (diff <= 0) return 'Expired'
    const hrs = Math.floor(diff / 3600000)
    const mins = Math.floor((diff % 3600000) / 60000)
    if (hrs > 24) return `${Math.floor(hrs / 24)}d ${hrs % 24}h`
    if (hrs > 0) return `${hrs}h ${mins}m`
    return `${mins}m`
  })()

  return (
    <div className="overflow-hidden rounded-2xl border border-cream-08 bg-surface-secondary/60 backdrop-blur-md transition-all">
      {/* Clickable header */}
      <button
        onClick={onToggle}
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-cream-04"
      >
        {/* Type icon */}
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cream-08 text-lg">
          {typeCfg.icon}
        </span>

        {/* Main info */}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-cream">
              {amountIn} {order.tokenInSymbol || '?'}
            </span>
            <span className="text-cream-30">→</span>
            <span className="text-sm font-semibold text-cream">
              {order.tokenOutSymbol || '?'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span className="rounded bg-cream-08 px-1.5 py-0.5 font-medium text-cream-50">
              {typeCfg.label}
            </span>
            {/* [fix/cross-chain-order-cancel] The order's own chain — always visible, flagged when
                it doesn't match the connected wallet (before the Cancel click, not after). */}
            <span
              data-testid="order-chain-badge"
              className={`rounded px-1.5 py-0.5 font-medium ${
                chainMismatch ? 'bg-amber-400/15 text-amber-300' : 'bg-cream-08 text-cream-50'
              }`}
            >
              {chainName}
            </span>
            {/* [Melhoria 2] Target price badge */}
            {targetLabel && (
              <span className="text-cream-40">{targetLabel}</span>
            )}
            {isDCA && order.dcaTotal > 0 && (
              <span className="text-cream-40">
                {order.notRefreshed ? lastKnownProgress(order.dcaExecuted ?? 0, order.dcaTotal) : `${order.dcaExecuted ?? 0}/${order.dcaTotal} fills`}
              </span>
            )}
            {timeLeft && (
              <span className="text-cream-30">⏱ {timeLeft}</span>
            )}
            {/* [Melhoria 3] Live Chainlink price */}
            {hasPrice && isActive && (
              <LivePrice
                priceFeed={order.order.priceFeed as string}
                targetPrice={order.order.targetPrice.toString()}
              />
            )}
          </div>
        </div>

        {/* Status badge */}
        <div className="flex shrink-0 items-center gap-1.5">
          <div className={`h-1.5 w-1.5 rounded-full ${statusCfg.dot} ${isActive ? 'animate-pulse' : ''}`} />
          <span className={`text-[11px] font-semibold ${statusCfg.color}`}>
            {statusCfg.label}
          </span>
          <svg
            className={`h-3.5 w-3.5 text-cream-30 transition-transform ${expanded ? 'rotate-180' : ''}`}
            fill="none" viewBox="0 0 24 24" stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {/* DCA progress bar */}
      {isDCA && order.dcaTotal > 0 && (
        <div className="mx-4 mb-1 h-1 overflow-hidden rounded-full bg-cream-08">
          <div
            className="h-full rounded-full bg-gradient-to-r from-cream-gold to-amber-400 transition-all duration-500"
            style={{ width: `${dcaProgress * 100}%` }}
          />
        </div>
      )}

      {/* Expanded details */}
      {expanded && (
        <div className="border-t border-cream-08 px-4 py-3">
          {/* [Melhoria 6] Responsive grid: 1 col mobile, 2 col desktop */}
          <div className="mb-3 grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
            <div>
              <span className="text-cream-40">Created</span>
              <p className="font-medium text-cream-70">
                {new Date(order.createdAt).toLocaleDateString()} {new Date(order.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </p>
            </div>
            {order.executedAt && (
              <div>
                <span className="text-cream-40">Executed</span>
                <p className="font-medium text-cream-70">
                  {new Date(order.executedAt).toLocaleDateString()} {new Date(order.executedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </p>
              </div>
            )}
            {order.expiresAt && (
              <div>
                <span className="text-cream-40">Expires</span>
                <p className="font-medium text-cream-70">
                  {new Date(order.expiresAt).toLocaleDateString()} {new Date(order.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </p>
              </div>
            )}
            {order.amountOut && (
              <div>
                <span className="text-cream-40">Received</span>
                <p className="font-medium text-emerald-300">
                  {formatUnits(BigInt(order.amountOut), order.tokenOutDecimals || 18)} {order.tokenOutSymbol}
                </p>
              </div>
            )}
          </div>

          {/* Error / failure reason — [CHORE-DCA-UX-FIXES] Bug 3b: a failed order always shows a
              reason, even when the keeper persisted none (order.error === null). */}
          {(order.error || order.status === 'error') && (
            <div className="mb-3 rounded-lg bg-red-500/10 px-3 py-2 text-[11px] text-red-400">
              {failedOrderReason(order.error)}
            </div>
          )}

          {/* Tx hash — [fix/v1-maintenance C1] explorer follows the ORDER's chain
              (orderChainId), never the connected wallet's. */}
          {order.txHash && (
            <a
              href={explorerTxUrl(order.txHash, orderChainId)}
              target="_blank"
              rel="noopener noreferrer"
              className="mb-3 flex items-center gap-1 text-[11px] text-cream-40 hover:text-cream transition-colors"
            >
              <span>📎</span>
              <span className="font-mono">{order.txHash.slice(0, 10)}...{order.txHash.slice(-8)}</span>
              <span>↗</span>
            </a>
          )}

          {/* [CHORE-DCA-VISIBILITY-AND-STATS #3] Per-position stats (DCA only):
              cost basis / invested / received / % complete / P&L vs spot, all
              from the recorded fills. Covers the Completed tab and any active DCA
              in this Orders view. */}
          {isDCA && (
            <DCAPositionStats
              orderId={order.id}
              wallet={order.order.owner}
              tokenIn={order.order.tokenIn as string}
              tokenOut={order.order.tokenOut as string}
              tokenInSymbol={order.tokenInSymbol}
              tokenOutSymbol={order.tokenOutSymbol}
              tokenInDecimals={order.tokenInDecimals}
              tokenOutDecimals={order.tokenOutDecimals}
              chainId={order.chainId ?? 1}
              dcaTotal={order.dcaTotal}
              enabled={expanded}
              live={isLiveOrderStatus(order.status)}
            />
          )}

          {/* Execution Timeline — all order types (Limit/SL/TP/DCA) */}
          {(order.status === 'filled'
            || order.status === 'partially_filled'
            || (order.dcaExecuted ?? 0) > 0
            || !!order.txHash) && (
            <ExecutionTimeline
              orderId={order.id}
              wallet={order.order.owner}
              tokenInSymbol={order.tokenInSymbol}
              tokenOutSymbol={order.tokenOutSymbol}
              tokenInDecimals={order.tokenInDecimals}
              tokenOutDecimals={order.tokenOutDecimals}
              dcaTotal={order.dcaTotal}
              dcaExecuted={order.dcaExecuted}
              chainId={orderChainId}
              live={isLiveOrderStatus(order.status)}
            />
          )}

          {/* Action buttons */}
          <div className="flex gap-2 pt-1">
            {isActive && (
              <button
                onClick={(e) => { e.stopPropagation(); playTouchMP3(); onCancel() }}
                disabled={cancelBusy}
                aria-busy={cancelBusy || undefined}
                title={chainMismatch ? `This order is on ${chainName}: switching your wallet is required to cancel it` : undefined}
                className="min-h-[44px] flex-1 rounded-xl border border-red-500/20 bg-red-500/10 py-2.5 text-xs font-semibold text-red-400 transition-colors hover:bg-red-500/20 disabled:opacity-50"
              >
                {chainMismatch ? `Switch to ${chainName}` : 'Cancel Order'}
              </button>
            )}
            {!isActive && (
              <button
                onClick={(e) => { e.stopPropagation(); playTouchMP3(); onRemove() }}
                className="min-h-[44px] flex-1 rounded-xl border border-cream-08 py-2.5 text-xs font-semibold text-cream-50 transition-colors hover:bg-cream-08 hover:text-cream"
              >
                Remove
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
