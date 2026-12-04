/**
 * [fix/dca-finished-order-shown-incomplete R2, A115 S-2] readChainCancelled: where each executor records a cancelled order (owner
 * answer 1, 2026-12-04: the hash flag AND the nonce), one eth_call per chain, and every way an answer can be missing.
 * The reader is a fake multicall that answers like the contracts' public getters (TeraSwapOrderExecutor.sol / ...V3.sol).
 */
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  // Base and Arbitrum run OrderExecutor V3 (docs/DEPLOYMENTS.md); config.ts reads these at module load.
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', '0x686b4f812291F4De238E59ED00BA6dD6129e60a0')
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM', '0x47f24068932Ac49bcbeD3aD105af57C6ECDF7459')
})

import { readChainCancelled, withDeadline, CANCEL_CHECK_DEADLINE_MS, OWN_CANCEL_CHAIN_CHECK_MS, type ChainCancelReader } from './chain-cancelled'
import type { AutonomousOrder } from './types'

const OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const V2_BASE = '0x135B339902Ea4E0fB4CF059961dc8856bA1D2598'
const V2_MAINNET = '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130'
const V3_BASE = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

function copy(n: number, over: { chainId?: number; v3?: boolean; dca?: boolean; nonce?: number; orderHash?: string } = {}): AutonomousOrder {
  return {
    id: `id-${n}`,
    orderHash: over.orderHash ?? hash(n),
    order: {
      owner: OWNER,
      nonce: String(over.nonce ?? 7),
      orderType: over.dca === false ? 0 : 2,
      ...(over.v3 === false ? {} : { maxSlippageBps: 300 }),
    },
    chainId: over.chainId ?? 8453,
    status: 'cancelled',
  } as unknown as AutonomousOrder
}

interface Chain {
  cancelled?: Set<string>
  invalidated?: bigint
  used?: Set<string>
  fail?: Set<string> // function names that fail
}
function fakeReaders(chains: Record<number, Chain | 'throw' | 'hang'>) {
  const calls: Array<{ chainId: number; contracts: string[] }> = []
  const getReader = (chainId: number): ChainCancelReader => ({
    multicall: async ({ contracts }) => {
      calls.push({ chainId, contracts: contracts.map((c) => `${c.functionName}(${c.args.map(String).join(',')})@${c.address}`) })
      const chain = chains[chainId]
      if (chain === 'throw') throw new Error('HTTP request failed')
      if (chain === 'hang') return new Promise(() => {})
      return contracts.map((c) => {
        if (chain?.fail?.has(c.functionName)) return { status: 'failure' as const, error: new Error('reverted') }
        if (c.functionName === 'cancelledOrders') return { status: 'success' as const, result: !!chain?.cancelled?.has(String(c.args[0])) }
        if (c.functionName === 'invalidatedNonces') return { status: 'success' as const, result: chain?.invalidated ?? 0n }
        if (c.functionName === 'isNonceUsed') return { status: 'success' as const, result: !!chain?.used?.has(String(c.args[1])) }
        return { status: 'failure' as const, error: new Error('unknown') }
      })
    },
  })
  return { getReader, calls }
}

describe('the constants the owner chose (2026-12-04)', () => {
  it('pre-cancel and load-time reads wait 4 s; a cancel sent here is read once 60 s after its hash', () => {
    expect(CANCEL_CHECK_DEADLINE_MS).toBe(4_000)
    expect(OWN_CANCEL_CHAIN_CHECK_MS).toBe(60_000)
  })
})

describe('readChainCancelled: where the chain records a cancelled order', () => {
  it('v3 DCA: cancelledOrders[hash] only (the nonce bitmap never applies to DCA, V3 .sol:377)', async () => {
    const { getReader, calls } = fakeReaders({ 8453: { cancelled: new Set([hash(1)]), used: new Set(['7']) } })
    const out = await readChainCancelled([copy(1), copy(2)], { getReader })
    expect(out).toEqual(new Map([[hash(1), 'cancelled'], [hash(2), 'live']]))
    expect(calls).toEqual([{ chainId: 8453, contracts: [`cancelledOrders(${hash(1)})@${V3_BASE}`, `cancelledOrders(${hash(2)})@${V3_BASE}`] }])
  })

  it('v3 non-DCA: cancelledOrders[hash] or isNonceUsed(owner, nonce) (Cancel All\'s bitmap, V3 .sol:650)', async () => {
    const { getReader, calls } = fakeReaders({ 8453: { cancelled: new Set([hash(1)]), used: new Set(['9']) } })
    const out = await readChainCancelled(
      [copy(1, { dca: false, nonce: 8 }), copy(2, { dca: false, nonce: 9 }), copy(3, { dca: false, nonce: 10 })],
      { getReader },
    )
    expect(out).toEqual(new Map([[hash(1), 'cancelled'], [hash(2), 'cancelled'], [hash(3), 'live']]))
    expect(calls[0].contracts).toContain(`isNonceUsed(${OWNER},9)@${V3_BASE}`)
  })

  it('v2 (any type): cancelledOrders[hash] or order.nonce < invalidatedNonces[owner] (Cancel All, v2 .sol:431 / :592)', async () => {
    const { getReader, calls } = fakeReaders({ 8453: { cancelled: new Set([hash(1)]), invalidated: 8n } })
    const out = await readChainCancelled(
      [copy(1, { v3: false, nonce: 9 }), copy(2, { v3: false, nonce: 7 }), copy(3, { v3: false, nonce: 8 })],
      { getReader },
    )
    // nonce 7 < 8: invalidated; nonce 8 is not below 8: live.
    expect(out).toEqual(new Map([[hash(1), 'cancelled'], [hash(2), 'cancelled'], [hash(3), 'live']]))
    expect(calls[0].contracts).toContain(`cancelledOrders(${hash(1)})@${V2_BASE}`)
    expect(calls[0].contracts).toContain(`invalidatedNonces(${OWNER})@${V2_BASE}`)
  })

  it('each order on its OWN chain and executor: one eth_call per chain, whatever the number of orders', async () => {
    const { getReader, calls } = fakeReaders({ 1: { cancelled: new Set([hash(2)]) }, 8453: {} })
    const out = await readChainCancelled([copy(1), copy(2, { chainId: 1, v3: false }), copy(3)], { getReader })
    expect(out).toEqual(new Map([[hash(1), 'live'], [hash(2), 'cancelled'], [hash(3), 'live']]))
    expect(calls.map((c) => c.chainId).sort()).toEqual([1, 8453])
    expect(calls.find((c) => c.chainId === 1)?.contracts[0]).toBe(`cancelledOrders(${hash(2)})@${V2_MAINNET}`)
  })
})

describe('readChainCancelled: no answer is "failed", never "live"', () => {
  it('the read throws', async () => {
    const { getReader } = fakeReaders({ 8453: 'throw' })
    expect(await readChainCancelled([copy(1)], { getReader })).toEqual(new Map([[hash(1), 'failed']]))
  })

  it('the read misses the deadline', async () => {
    const { getReader } = fakeReaders({ 8453: 'hang' })
    expect(await readChainCancelled([copy(1)], { getReader, deadlineMs: 20 })).toEqual(new Map([[hash(1), 'failed']]))
  })

  it('one of the order\'s calls fails (its flag, or its nonce read): that order only', async () => {
    const flagFails = fakeReaders({ 8453: { fail: new Set(['cancelledOrders']) } })
    expect(await readChainCancelled([copy(1)], { getReader: flagFails.getReader })).toEqual(new Map([[hash(1), 'failed']]))
    const nonceFails = fakeReaders({ 8453: { fail: new Set(['invalidatedNonces']) } })
    expect(await readChainCancelled([copy(1, { v3: false }), copy(2)], { getReader: nonceFails.getReader })).toEqual(
      new Map([[hash(1), 'failed'], [hash(2), 'live']]),
    )
  })

  it('an order that cannot be asked: a legacy (UUID) hash, no executor for its version on its chain, a nonce that is not a number', async () => {
    const { getReader, calls } = fakeReaders({ 8453: {}, 42161: {} })
    const legacy = copy(1, { orderHash: '6f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d' })
    const noV2OnArbitrum = copy(2, { chainId: 42161, v3: false })
    const badNonce = { ...copy(3), order: { ...copy(3).order, nonce: 'x' } } as unknown as AutonomousOrder
    const out = await readChainCancelled([legacy, noV2OnArbitrum, badNonce], { getReader })
    expect([...out.values()]).toEqual(['failed', 'failed', 'failed'])
    expect(calls).toEqual([])
  })

  it('a reader that cannot be built for the chain', async () => {
    const out = await readChainCancelled([copy(1)], { getReader: () => { throw new Error('unsupported chain') } })
    expect(out).toEqual(new Map([[hash(1), 'failed']]))
  })
})

describe('withDeadline', () => {
  it('the value when it settles in time, "timeout" otherwise; the timer is cleared either way', async () => {
    vi.useFakeTimers()
    try {
      const fast = withDeadline(Promise.resolve('v'), 4_000)
      await expect(fast).resolves.toBe('v')
      expect(vi.getTimerCount()).toBe(0)
      const slow = withDeadline(new Promise(() => {}), 4_000)
      await vi.advanceTimersByTimeAsync(3_999)
      let done = false
      void slow.then(() => { done = true })
      await Promise.resolve()
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(slow).resolves.toBe('timeout')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
