/**
 * [fix/dca-finished-order-shown-incomplete R2, A115 S-2] "Cancelled" is the chain's fact.
 *
 * The browser marks its copy `cancelled` once the wallet returns the cancel transaction's hash (useOrderEngine confirmCancel),
 * with no receipt, and the keeper never writes `cancelled` back. A cancel that was dropped or replaced therefore showed
 * "Cancelled" and hid Cancel while the keeper kept buying. This module asks the order's own executor, on the order's own chain,
 * through the browser's one RPC path (getPublicClientForChain: `/api/rpc` in the browser), whether the order is cancelled there.
 *
 * Where the chain records a cancelled order (owner decision 2026-12-04: the hash flag AND the nonce):
 *   v2 (TeraSwapOrderExecutor.sol)  cancelledOrders[orderHash]            set by cancelOrder :579, checked :411
 *                                   order.nonce < invalidatedNonces[owner] set by invalidateNonces (Cancel All) :592, checked :431
 *   v3 (TeraSwapOrderExecutorV3.sol) cancelledOrders[orderHash]           set by cancelOrder :639 (also Cancel All's DCA legs), checked :453
 *                                   non-DCA: isNonceUsed(owner, nonce)    set by invalidateUnorderedNonces :650 (Cancel All) and
 *                                                                         by a fill :499, checked :377. DCA never uses the bitmap.
 * ABI entries: abi.ts ORDER_EXECUTOR_ABI `invalidatedNonces`, `cancelledOrders`; ORDER_EXECUTOR_V3_ABI `cancelledOrders`, `isNonceUsed`.
 *
 * One eth_call per chain however many orders are asked about (Multicall3 aggregate3, `allowFailure`), under a deadline.
 */
import { ORDER_EXECUTOR_ABI, ORDER_EXECUTOR_V3_ABI } from './abi'
import { resolveSigningExecutor } from './config'
import { OrderType, type AutonomousOrder } from './types'
import { ORDER_HASH_RE } from './finished-orders'
import { getPublicClientForChain } from '@/lib/chains/clients'
import { DEFAULT_CHAIN_ID } from '@/lib/chains/registry'

/** What the chain says about one order: cancelled there, not cancelled, or no answer (read failed, timed out, no executor). */
export type ChainCancelAnswer = 'cancelled' | 'live' | 'failed'

/**
 * How long a cancel check waits for the server and for the chain before going on without them (owner, goal 154b R5 and answer 4):
 * the pre-cancel reads, then the cancel review as before; the load-time chain read, then the server row wins, labelled.
 */
export const CANCEL_CHECK_DEADLINE_MS = 4_000

/**
 * A cancel this tab sent is trusted (its copy stays `cancelled`) until ONE chain read made this long after the wallet returned
 * the transaction's hash; not at the next poll, which could find it still pending (owner answer 3, 2026-12-04).
 */
export const OWN_CANCEL_CHAIN_CHECK_MS = 60_000

/** The one read: viem's PublicClient.multicall, narrowed to what is used here (tests pass their own). */
export interface ChainCancelReader {
  multicall(args: {
    contracts: readonly { address: `0x${string}`; abi: unknown; functionName: string; args: readonly unknown[] }[]
    allowFailure: true
  }): Promise<readonly ({ status: 'success'; result: unknown } | { status: 'failure'; error: unknown })[]>
}

export interface ChainCancelDeps {
  /** The reader for a chain. Default: getPublicClientForChain (the browser's `/api/rpc` path). */
  getReader?: (chainId: number) => ChainCancelReader
  /** Default CANCEL_CHECK_DEADLINE_MS. */
  deadlineMs?: number
}

interface Planned {
  hash: string
  /** Index of `cancelledOrders(hash)` in the chain's call list; then the nonce call when there is one. */
  first: number
  nonce: null | { kind: 'v2-invalidated'; value: bigint } | { kind: 'v3-bitmap' }
}

/** `p`, or 'timeout' when it has not settled after `ms` (the timer is cleared either way). Shared with the pre-cancel server read. */
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/**
 * Ask the chain, per order, whether it is cancelled there. Never throws: an order that cannot be asked (no bytes32 hash, no
 * executor for its version on its chain, an unreadable nonce) or whose read fails or misses the deadline is `failed`.
 * The answer is keyed by order hash.
 */
export async function readChainCancelled(
  orders: readonly AutonomousOrder[],
  deps: ChainCancelDeps = {},
): Promise<Map<string, ChainCancelAnswer>> {
  const out = new Map<string, ChainCancelAnswer>()
  const getReader = deps.getReader ?? ((chainId: number) => getPublicClientForChain(chainId) as unknown as ChainCancelReader)
  const ms = deps.deadlineMs ?? CANCEL_CHECK_DEADLINE_MS

  const byChain = new Map<number, { calls: Parameters<ChainCancelReader['multicall']>[0]['contracts'][number][]; planned: Planned[] }>()
  for (const o of orders) {
    const hash = o.orderHash
    if (out.has(hash)) continue
    out.set(hash, 'failed')
    if (!ORDER_HASH_RE.test(hash)) continue
    const chainId = o.chainId ?? DEFAULT_CHAIN_ID
    const isV3 = o.order?.maxSlippageBps !== undefined && o.order?.maxSlippageBps !== null
    const executor = resolveSigningExecutor(chainId, isV3)
    if (!executor) continue
    let owner: `0x${string}`
    let nonce: bigint
    try {
      owner = o.order.owner
      nonce = BigInt(String(o.order.nonce))
    } catch {
      continue
    }
    if (!owner) continue
    const group = byChain.get(chainId) ?? { calls: [], planned: [] }
    byChain.set(chainId, group)
    const abi = isV3 ? ORDER_EXECUTOR_V3_ABI : ORDER_EXECUTOR_ABI
    const first = group.calls.length
    group.calls.push({ address: executor, abi, functionName: 'cancelledOrders', args: [hash] })
    let planNonce: Planned['nonce'] = null
    if (!isV3) {
      group.calls.push({ address: executor, abi, functionName: 'invalidatedNonces', args: [owner] })
      planNonce = { kind: 'v2-invalidated', value: nonce }
    } else if (Number(o.order.orderType) !== OrderType.DCA) {
      group.calls.push({ address: executor, abi, functionName: 'isNonceUsed', args: [owner, nonce] })
      planNonce = { kind: 'v3-bitmap' }
    }
    group.planned.push({ hash, first, nonce: planNonce })
  }

  await Promise.all(
    [...byChain].map(async ([chainId, group]) => {
      let results: Awaited<ReturnType<ChainCancelReader['multicall']>>
      try {
        const answer = await withDeadline(getReader(chainId).multicall({ contracts: group.calls, allowFailure: true }), ms)
        if (answer === 'timeout' || !Array.isArray(answer) || answer.length !== group.calls.length) return
        results = answer
      } catch {
        return
      }
      for (const p of group.planned) {
        const flag = results[p.first]
        if (flag?.status !== 'success' || typeof flag.result !== 'boolean') continue
        let nonceDead = false
        if (p.nonce) {
          const r = results[p.first + 1]
          if (r?.status !== 'success') continue
          if (p.nonce.kind === 'v2-invalidated') {
            if (typeof r.result !== 'bigint') continue
            nonceDead = p.nonce.value < r.result // v2 .sol:431: order.nonce < invalidatedNonces[owner] reverts
          } else {
            if (typeof r.result !== 'boolean') continue
            nonceDead = r.result
          }
        }
        out.set(p.hash, flag.result || nonceDead ? 'cancelled' : 'live')
      }
    }),
  )
  return out
}
