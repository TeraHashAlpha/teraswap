// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete] The owner's DCA (USDC to ETHFI on Base, 3 buys, created 2026-11-16 14:44 UTC): the
 * database holds it `executed`, 3 of 3, three confirmed fills; the browser's own copy (`teraswap_orders_v4`) still said 1 of 3, the
 * v2 row offered Cancel, and pressing it wrote `cancelled` over a finished order.
 *
 * End to end in the hook: the REAL useOrderEngine, the REAL browser fetchers and read-auth, the REAL order routes
 * (`/api/orders`, `/api/orders/:id`, `/api/orders/:id/executions`) over a fake PostgREST holding the owner's rows, real viem read
 * signatures (Anvil account #0). wagmi is a mock: it signs with that key, or refuses (`readPrompt: 'refuse'`), and every
 * signature request and every transaction it is asked for is counted.
 *
 * The cause, measured on origin/main (the control case below passes there, the five numbered cases fail there):
 *   - every read the Orders/DCA surfaces make of a LIVE-looking order is a signed read: the list at load
 *     (useOrderEngine.ts:636, GET /api/orders with no status = needs the read signature, route.ts:1010-1027) and the by-hash poll
 *     (:704). With no read signature in the session (the prompt refused, or a signature that does not recover), both come back
 *     empty and `if (rows.length > 0)` (:638) / `if (rows.length === 0) return` (:705) keep the stale copy, as fact;
 *   - the poll asks only about orders the copy holds as live (:686-690), so once the copy says `cancelled` nothing ever asks again;
 *   - meanwhile the fills read of a FINISHED order is public (executions route: PUBLIC_ORDER_STATUSES), which is why the receipt
 *     listed all 3 fills under a row that said 1 of 3.
 * No signature value is printed; requests are compared by route, status filter and whether a signature header was attached.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'

// Published Anvil/Hardhat default account #0 (value-allowlisted in .gitleaks.toml): NOT a secret.
const KEY_A = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const A = KEY_A.address

const h = vi.hoisted(() => {
  // Base runs OrderExecutor V3 (docs/DEPLOYMENTS.md): the real config reads this at module load.
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', '0x686b4f812291F4De238E59ED00BA6dD6129e60a0')
  vi.stubEnv('SUPABASE_URL', 'https://stub.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-stub')
  return {
    interval: 60_000,
    readPrompt: 'sign' as 'sign' | 'refuse',
    net: { offline: false, seen: [] as import('@/test-utils/finished-dca-fixture').SeenRequest[] },
    db: null as unknown as ReturnType<typeof import('@/test-utils/finished-dca-fixture').makeFinishedDcaDb>,
    sign: null as unknown as ReturnType<typeof vi.fn<(args: Record<string, unknown>) => Promise<string>>>,
    write: vi.fn<(args: Record<string, unknown>) => Promise<string>>(async () => `0x${'ab'.repeat(32)}`),
    // [R2] The chain behind getPublicClientForChain (the browser's /api/rpc path): what each executor says, and every read made.
    chain: {
      cancelled: new Set<string>(), // order hashes with cancelledOrders[hash] = true
      invalidated: 0n, // v2 invalidatedNonces(owner)
      usedNonces: new Set<string>(), // v3 isNonceUsed(owner, nonce), by nonce
      mode: 'ok' as 'ok' | 'fail' | 'hang',
      reads: [] as Array<{ chainId: number; at: number; calls: string[] }>,
    },
    // [R2] OWN_CANCEL_CHAIN_CHECK_MS (60 s) and CANCEL_CHECK_DEADLINE_MS (4 s) as the hook reads them; shortened by a case that needs it.
    ownCancelMs: 60_000,
    deadlineMs: 4_000,
    // [R6] The connected wallet and chain, switched by a case that needs it (Anvil #0 on Base otherwise).
    wallet: { address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as string | undefined, chainId: 8453 },
  }
})
h.sign = vi.fn<(args: Record<string, unknown>) => Promise<string>>()

vi.mock('wagmi', () => ({
  useSwitchChain: () => ({ switchChainAsync: vi.fn().mockResolvedValue(undefined) }),
  useAccount: () => ({ address: h.wallet.address }),
  useChainId: () => h.wallet.chainId,
  useSignTypedData: () => ({ signTypedDataAsync: h.sign }),
  useWriteContract: () => ({ writeContractAsync: h.write }),
  useReadContract: () => ({ data: 7n, isLoading: false, refetch: vi.fn().mockResolvedValue({ data: 7n }) }),
}))
vi.mock('@/lib/order-engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/order-engine')>('@/lib/order-engine')
  return {
    ...actual,
    // Read at each use (the hook reads the binding when the poll effect runs): 60 s by default, so no tick lands inside a case
    // unless the case shortens it.
    get ORDER_POLL_INTERVAL_MS() { return h.interval },
    get OWN_CANCEL_CHAIN_CHECK_MS() { return h.ownCancelMs },
    get CANCEL_CHECK_DEADLINE_MS() { return h.deadlineMs },
  }
})
vi.mock('@/lib/chains/clients', () => ({
  getPublicClientForChain: (chainId: number) => ({
    multicall: async ({ contracts }: { contracts: Array<{ address: string; functionName: string; args: readonly unknown[] }> }) => {
      const calls = contracts.map((c) => `${c.functionName}(${c.args.map(String).join(',')})@${c.address}`)
      h.chain.reads.push({ chainId, at: performance.now(), calls })
      if (h.chain.mode === 'fail') throw new Error('HTTP request failed')
      if (h.chain.mode === 'hang') return new Promise(() => {})
      return contracts.map((c) => {
        if (c.functionName === 'cancelledOrders') return { status: 'success', result: h.chain.cancelled.has(String(c.args[0])) }
        if (c.functionName === 'invalidatedNonces') return { status: 'success', result: h.chain.invalidated }
        if (c.functionName === 'isNonceUsed') return { status: 'success', result: h.chain.usedNonces.has(String(c.args[1])) }
        return { status: 'failure', error: new Error(`unexpected ${c.functionName}`) }
      })
    },
  }),
}))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => h.db.client }))
vi.mock('@/lib/kv-rate-limiter', async () => ({
  ...(await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')),
  checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: Date.now() + 60_000 }),
}))

import { renderHook, act, waitFor } from '@testing-library/react'
import { useOrderEngine, saveOrders, flushOrderWrites } from './useOrderEngine'
import { initSecureStorage, secureGet } from '@/lib/secure-storage'
import { _readAuthInternal } from '@/lib/order-engine/read-auth'
import { OrderType, PriceCondition, type AutonomousOrder, type CreateOrderConfig } from '@/lib/order-engine'
import { GET as LIST } from '@/app/api/orders/route'
import { GET as BY_ID, PATCH } from '@/app/api/orders/[id]/route'
import { GET as EXECUTIONS } from '@/app/api/orders/[id]/executions/route'
import { ETHFI_BASE, USDC_BASE, localCopy, localIdOf, makeFinishedDcaDb, routeFetch, type OrderSpec } from '@/test-utils/finished-dca-fixture'

/** What Cancel says when the order had already completed: the owner's sentence (2026-12-04, "Status specific"). */
const ALREADY_FINISHED_MESSAGE = 'This order had already completed. Nothing was signed or sent.'

vi.setConfig({ testTimeout: 60_000 })
const until = (check: () => void) => waitFor(check, { timeout: 15_000, interval: 20 })

const OWNERS_ORDER: OrderSpec = {
  id: '6f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d',
  hash: `0x${'5a17'.repeat(16)}`,
  owner: A,
  server: { status: 'executed', executed: 3 },
  local: { status: 'active', executed: 1 },
}

/** Plant the browser's encrypted copy, exactly as useOrderEngine writes it (saveOrders under the wallet's key). */
async function plantLocal(specs: OrderSpec[]): Promise<void> {
  initSecureStorage(A)
  await saveOrders(specs.filter((s) => s.local).map(localCopy))
  await flushOrderWrites()
}
// [round 3, A115b R2-1] An order is named by its hash here, never by an id: a copy and its row have different ids
// (finished-dca-fixture.ts localIdOf), and the copy takes the row's id once a read sees the row. Both helpers below fail on a second
// copy of one order, so every case also checks "one order = one stored copy, one row on screen".
async function storedCopies(): Promise<AutonomousOrder[]> {
  await flushOrderWrites()
  return (await secureGet<AutonomousOrder[]>('teraswap_orders_v4')) ?? []
}
async function storedCopy(hash: string): Promise<AutonomousOrder | undefined> {
  const copies = (await storedCopies()).filter((o) => o.orderHash.toLowerCase() === hash.toLowerCase())
  if (copies.length > 1) throw new Error(`${copies.length} stored copies of ${hash} (ids ${copies.map((o) => o.id).join(', ')})`)
  return copies[0]
}
function pick(orders: AutonomousOrder[], hash: string): AutonomousOrder | undefined {
  const shown = orders.filter((o) => o.orderHash.toLowerCase() === hash.toLowerCase())
  if (shown.length > 1) throw new Error(`${shown.length} rows of ${hash} on screen`)
  return shown[0]
}
/** The id the screens hold for this order now (what a click passes): the copy's own until a read sees its row, then the row's. */
function idOf(view: { result: { current: { orders: AutonomousOrder[] } } }, spec: { hash: string }): string {
  const o = pick(view.result.current.orders, spec.hash)
  if (!o) throw new Error(`no row of ${spec.hash} on screen`)
  return o.id
}
const progress = (o?: AutonomousOrder) => (o ? `${o.status} ${o.dcaExecuted} of ${o.dcaTotal}` : 'absent')
/** Signature requests made by the wallet (read prompts and cancel proofs alike), and transactions. */
const signatureRequests = () => h.sign.mock.calls.length
const transactions = () => h.write.mock.calls.length

async function start(specs: OrderSpec[]) {
  h.db = makeFinishedDcaDb(specs)
  await plantLocal(specs)
  return renderHook(() => useOrderEngine())
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  _readAuthInternal.reset()
  _readAuthInternal.clearSigner()
  h.interval = 60_000
  h.readPrompt = 'sign'
  h.net.offline = false
  h.net.seen = []
  h.write.mockClear()
  h.chain.cancelled.clear()
  h.chain.invalidated = 0n
  h.chain.usedNonces.clear()
  h.chain.mode = 'ok'
  h.chain.reads = []
  h.ownCancelMs = 60_000
  h.deadlineMs = 4_000
  h.wallet = { address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', chainId: 8453 }
  h.sign.mockReset()
  h.sign.mockImplementation(async (args) => {
    if (h.readPrompt === 'refuse') throw new Error('User rejected the request')
    const { account: _account, ...typed } = args
    return KEY_A.signTypedData(typed as Parameters<typeof KEY_A.signTypedData>[0])
  })
  vi.stubGlobal('fetch', vi.fn(routeFetch({ LIST, BY_ID, PATCH, EXECUTIONS }, h.net)))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await flushOrderWrites()
})
afterAll(() => vi.unstubAllEnvs())

describe('control: with the session read signature, origin/main already heals the copy', () => {
  it('the list read at load replaces the copy with the server row: completed, 3 of 3 (passes before and after the fix)', async () => {
    const view = await start([OWNERS_ORDER])
    await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('filled 3 of 3'))
    expect(signatureRequests()).toBe(1) // the existing once-per-session read prompt, signed
    view.unmount()
  })
})

describe('the owner\'s order, read prompt refused (the session holds no read signature)', () => {
  beforeEach(() => { h.readPrompt = 'refuse' })

  it('1. local copy active 1 of 3, server executed 3 of 3: after load it is completed, 3 of 3, and not cancellable', async () => {
    const view = await start([OWNERS_ORDER])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('filled 3 of 3'))
    expect(view.result.current.activeOrders.map((o) => o.orderHash)).not.toContain(OWNERS_ORDER.hash) // no Cancel is offered for it
    expect(view.result.current.historyOrders.map((o) => o.orderHash)).toContain(OWNERS_ORDER.hash)
    expect(progress(await storedCopy(OWNERS_ORDER.hash))).toBe('filled 3 of 3') // the stored copy is healed too
    expect(signatureRequests()).toBe(1) // only the existing read prompt (refused): nothing new was asked
    expect(transactions()).toBe(0)
    view.unmount()
  })

  it('2. local copy cancelled (the owner\'s Cancel), server executed 3 of 3: healed to completed, 3 of 3', async () => {
    const view = await start([{ ...OWNERS_ORDER, local: { status: 'cancelled', executed: 1 } }])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('filled 3 of 3'))
    expect(progress(await storedCopy(OWNERS_ORDER.hash))).toBe('filled 3 of 3')
    expect(transactions()).toBe(0)
    view.unmount()
  })

  it('3. server really cancelled after 1 fill: stays cancelled, 1 of 3 (copy active, and copy already cancelled)', async () => {
    const wasActive: OrderSpec = { ...OWNERS_ORDER, server: { status: 'cancelled', executed: 1 }, local: { status: 'active', executed: 1 } }
    const wasCancelled: OrderSpec = {
      id: '7a2c3d4e-5f60-4b7c-9d8e-1f2a3b4c5d6e',
      hash: `0x${'c0ffee00'.repeat(8)}`,
      owner: A,
      server: { status: 'cancelled', executed: 1 },
      local: { status: 'cancelled', executed: 1 },
    }
    const view = await start([wasActive, wasCancelled])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    await until(() => expect(progress(pick(view.result.current.orders, wasActive.hash))).toBe('cancelled 1 of 3'))
    expect(progress(pick(view.result.current.orders, wasCancelled.hash))).toBe('cancelled 1 of 3')
    expect(view.result.current.activeOrders).toEqual([])
    view.unmount()
  })
})

describe('4. Cancel pressed on a stale active copy (the page loaded while the server was out of reach)', () => {
  it('refreshes the order first: it finished, so zero signature requests, zero transactions, the row is updated and says so', async () => {
    h.net.offline = true
    const view = await start([OWNERS_ORDER])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('active 1 of 3') // stale: nothing could be read
    h.net.offline = false
    const before = { signatures: signatureRequests(), transactions: transactions() }

    const clicked = idOf(view, OWNERS_ORDER) // the copy's own id: nothing could be read yet
    await act(async () => { await view.result.current.cancelOrder(clicked) })
    // Nothing is frozen for review; were the review confirmed anyway, it would have nothing to send.
    expect(view.result.current.pendingCancel).toBeNull()
    await act(async () => { await view.result.current.confirmCancel() })

    expect(signatureRequests() - before.signatures).toBe(0)
    expect(transactions() - before.transactions).toBe(0)
    expect(h.net.seen.filter((s) => s.method === 'PATCH')).toEqual([]) // nothing was cancelled server-side either
    expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('filled 3 of 3')
    expect(view.result.current.latestEvent).toEqual({ type: 'order_already_finished', orderId: clicked, message: ALREADY_FINISHED_MESSAGE })
    // The refresh needed no read signature: the only reads it made carried none.
    expect(h.net.seen.filter((s) => s.answer !== 0 && s.signed)).toEqual([])
    view.unmount()
  })
})

describe('5. server unreachable', () => {
  it('no status invented, nothing overwritten: the copy stays active 1 of 3, the stored copy is untouched, the row is marked not refreshed', async () => {
    h.net.offline = true
    h.interval = 40
    const view = await start([OWNERS_ORDER])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    const from = h.net.seen.length
    await until(() => expect(h.net.seen.length).toBeGreaterThanOrEqual(from + 3)) // several poll ticks, all failing
    expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('active 1 of 3')
    const stored = await storedCopy(OWNERS_ORDER.hash)
    expect(progress(stored)).toBe('active 1 of 3')
    // The row says its count could not be refreshed; that mark lives only on the hook's answer, never in the stored copy.
    expect(pick(view.result.current.orders, OWNERS_ORDER.hash)?.notRefreshed).toBe(true)
    expect(stored).not.toHaveProperty('notRefreshed')
    expect(signatureRequests()).toBe(0)
    expect(transactions()).toBe(0)
    view.unmount()
  })
})

describe('item 1: a read that needs the read signature, with none in the session', () => {
  it('server holds the order LIVE at 2 of 3: the copy is not overwritten, and its 1 of 3 is marked as not refreshed', async () => {
    h.readPrompt = 'refuse'
    const view = await start([{ ...OWNERS_ORDER, server: { status: 'active', executed: 2 } }])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    await until(() => expect(pick(view.result.current.orders, OWNERS_ORDER.hash)?.notRefreshed).toBe(true))
    expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('active 1 of 3')
    expect(signatureRequests()).toBe(1) // the existing once-per-session read prompt, refused: nothing new was asked
    view.unmount()
  })

  it('with the read signature, the same order is refreshed to 2 of 3 and not marked', async () => {
    const view = await start([{ ...OWNERS_ORDER, server: { status: 'active', executed: 2 } }])
    await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('active 2 of 3'))
    expect(pick(view.result.current.orders, OWNERS_ORDER.hash)?.notRefreshed).toBeFalsy()
    view.unmount()
  })
})

describe('the store never carries the display mark', () => {
  it('saveOrders drops `notRefreshed` even when a copy handed to it carries one', async () => {
    initSecureStorage(A)
    await saveOrders([{ ...localCopy(OWNERS_ORDER), notRefreshed: true }])
    const stored = await storedCopy(OWNERS_ORDER.hash)
    expect(progress(stored)).toBe('active 1 of 3')
    expect(stored).not.toHaveProperty('notRefreshed')
  })
})

// CHANGED EXPECTATION (round 2, goal 154b R2, A115 S-2): ROUND 1 KEPT A LOCALLY CANCELLED COPY CANCELLED AGAINST A LIVE ROW ON THE
// COPY'S WORD ALONE. IT NOW STAYS CANCELLED ONLY WHEN THE CHAIN SAYS THE ORDER IS CANCELLED (the executor's cancelledOrders flag,
// set here); the cases where the chain says it is not, or cannot answer, are in the R2 block below.
describe('a copy cancelled here while its row is still live (the cancel PATCH needs the read signature: supabase.ts cancelOrderInSupabase)', () => {
  beforeEach(() => { h.chain.cancelled.add(OWNERS_ORDER.hash) })

  it('with the read signature: it stays cancelled (no Cancel offered again) and takes the row\'s fill count, 2 of 3, ONLY BECAUSE THE CHAIN SAYS CANCELLED', async () => {
    const view = await start([{ ...OWNERS_ORDER, server: { status: 'active', executed: 2 }, local: { status: 'cancelled', executed: 1 } }])
    await until(() => expect(view.result.current.isLoading).toBe(false))
    await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('cancelled 2 of 3'))
    expect(pick(view.result.current.orders, OWNERS_ORDER.hash)?.notRefreshed).toBeFalsy()
    expect(view.result.current.activeOrders).toEqual([])
    expect(progress(await storedCopy(OWNERS_ORDER.hash))).toBe('cancelled 2 of 3')
    expect(transactions()).toBe(0)
    view.unmount()
  })

  it('without it: still cancelled, and its 1 of 3 is marked not refreshed (the public read finds no finished row), ONLY BECAUSE THE CHAIN SAYS CANCELLED', async () => {
    h.readPrompt = 'refuse'
    const view = await start([{ ...OWNERS_ORDER, server: { status: 'active', executed: 2 }, local: { status: 'cancelled', executed: 1 } }])
    await until(() => expect(pick(view.result.current.orders, OWNERS_ORDER.hash)?.notRefreshed).toBe(true))
    expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('cancelled 1 of 3')
    expect(view.result.current.activeOrders).toEqual([])
    view.unmount()
  })
})

// ── Round 2 (goal 154b, audit A115) ─────────────────────────────────────────────────────────────────────────────────────────

/** A second DCA of the same wallet, created through the REAL createOrder + confirmOrder (the order signature is the wallet's). */
const Y_CONFIG: CreateOrderConfig = {
  tokenIn: { address: USDC_BASE, symbol: 'USDC', decimals: 6 },
  tokenOut: { address: ETHFI_BASE, symbol: 'ETHFI', decimals: 18 },
  amountIn: '30000000',
  minAmountOut: '1',
  orderType: OrderType.DCA,
  condition: PriceCondition.ABOVE,
  targetPrice: '0',
  priceFeed: '0x0000000000000000000000000000000000000000',
  expirySeconds: 7 * 86_400,
  router: '0x6A000F20005980200259B80c5102003040001068',
  dcaInterval: 3600,
  dcaTotal: 3,
  maxSlippageBps: 300,
}

/**
 * The read prompt is refused, every other signature (the order's own) is given: "no read signature in the session" while an order
 * is still created. POST /api/orders answers as the route does on success (201 + the row's hash); the order routes' validation is
 * not what these cases test, and nothing here reads the new row back from the server.
 */
function readPromptOnly(prompt: 'sign' | 'refuse') {
  h.sign.mockImplementation(async (args) => {
    if (prompt === 'refuse' && args.primaryType === 'OrdersReadAccess') throw new Error('User rejected the request')
    const { account: _account, ...typed } = args
    return KEY_A.signTypedData(typed as Parameters<typeof KEY_A.signTypedData>[0])
  })
  const routes = routeFetch({ LIST, BY_ID, PATCH, EXECUTIONS }, h.net)
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    if (new URL(String(input), 'http://localhost').pathname === '/api/orders' && init?.method === 'POST') {
      const body = JSON.parse(init.body ?? '{}') as { orderHash: string }
      return new Response(JSON.stringify({ order: { order_hash: body.orderHash } }), { status: 201 })
    }
    return routes(input, init)
  }))
}

describe('R1 (A115 S-1): the stored list never loses an order another instance (tab) wrote', () => {
  const X: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }

  it.each([['without', 'refuse'], ['with', 'sign']] as const)(
    '%s the read signature: B open, A creates Y and goes away, X finishes, B heals X: the store holds X healed AND Y',
    async (_label, prompt) => {
      readPromptOnly(prompt)
      h.interval = 40
      const b = await start([X])
      await until(() => expect(b.result.current.isLoading).toBe(false))

      const a = renderHook(() => useOrderEngine())
      await until(() => expect(a.result.current.isLoading).toBe(false))
      await act(async () => { await a.result.current.createOrder(Y_CONFIG) })
      await act(async () => { await a.result.current.confirmOrder() })
      const y = a.result.current.orders.find((o) => o.orderHash !== X.hash)
      expect(y?.status).toBe('active')
      await until(async () => expect(await storedCopy(y!.orderHash)).toBeDefined()) // A saved Y
      a.unmount()

      h.db.advance(X.hash, { status: 'executed', executed: 3 })
      await until(() => expect(progress(pick(b.result.current.orders, X.hash))).toBe('filled 3 of 3')) // B heals X
      await flushOrderWrites()
      expect(progress(await storedCopy(X.hash))).toBe('filled 3 of 3')
      expect(progress(await storedCopy(y!.orderHash))).toBe('active 0 of 3') // B never saw Y and did not remove it
      expect(b.result.current.orders.map((o) => o.orderHash)).not.toContain(y!.orderHash)
      b.unmount()
    },
  )

  it.each([['without', 'refuse'], ['with', 'sign']] as const)(
    '%s the read signature: an instance writes only the copies it changed (A\'s newer heal of X survives B\'s REMOVE of W)',
    async (_label, prompt) => {
      readPromptOnly(prompt)
      const W: OrderSpec = {
        id: '8b3d4e5f-6071-4c8d-ae9f-2a3b4c5d6e7f',
        hash: `0x${'0d0d'.repeat(16)}`,
        owner: A,
        server: { status: 'executed', executed: 3 },
        local: { status: 'filled', executed: 3 },
      }
      const b = await start([X, W]) // no poll tick inside the case (60 s): B's X stays as B loaded it
      await until(() => expect(b.result.current.isLoading).toBe(false))
      await until(() => expect(progress(pick(b.result.current.orders, X.hash))).toBe('active 1 of 3'))

      h.db.advance(X.hash, { status: 'executed', executed: 3 })
      const a = renderHook(() => useOrderEngine())
      await until(() => expect(progress(pick(a.result.current.orders, X.hash))).toBe('filled 3 of 3')) // A heals X
      await until(async () => expect(progress(await storedCopy(X.hash))).toBe('filled 3 of 3'))
      a.unmount()

      expect(progress(pick(b.result.current.orders, X.hash))).toBe('active 1 of 3') // B still holds the older copy
      act(() => { b.result.current.removeOrder(idOf(b, W)) })
      await until(() => expect(pick(b.result.current.orders, W.hash)).toBeUndefined())
      await flushOrderWrites()
      expect(await storedCopy(W.hash)).toBeUndefined() // B's removal is written
      expect(progress(await storedCopy(X.hash))).toBe('filled 3 of 3') // and B did not write its older X over A's
      b.unmount()
    },
  )
})

describe('R2 (A115 S-2): "Cancelled" is the chain\'s fact (cancelledOrders / nonce on the order\'s own executor, via /api/rpc)', () => {
  /** The owner's order, cancelled here (the wallet returned a hash), while its row is still live at 2 of 3. */
  const Z: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 2 }, local: { status: 'cancelled', executed: 1 } }
  const readsOf = (hash: string) => h.chain.reads.filter((r) => r.calls.some((c) => c.includes(hash))).length
  const byHashRequests = () => h.net.seen.filter((s) => s.route === 'by-hash').length

  describe.each([['with', 'sign'], ['without', 'refuse']] as const)('%s the read signature', (_label, prompt) => {
    beforeEach(() => { readPromptOnly(prompt) })
    const liveCount = prompt === 'sign' ? 'active 2 of 3' : 'active 1 of 3' // without it, the live row cannot be seen

    it('cancel hash returned, then never mined (flag false): the row is live and Cancel is offered; ONE chain read this load, one more after a reload', async () => {
      h.interval = 40
      const view = await start([Z])
      await until(() => expect(progress(pick(view.result.current.orders, Z.hash))).toBe(liveCount))
      expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(Z.hash) // Cancel offered
      expect(pick(view.result.current.orders, Z.hash)?.notRefreshed ?? false).toBe(prompt === 'refuse') // count unconfirmed without it
      const from = byHashRequests()
      await until(() => expect(byHashRequests()).toBeGreaterThanOrEqual(from + 3)) // several poll ticks later
      expect(readsOf(Z.hash)).toBe(1)
      expect(h.chain.reads[0].chainId).toBe(8453) // the order's own chain, its own (V3) executor; a v3 DCA: the hash flag only
      expect(h.chain.reads[0].calls).toEqual([`cancelledOrders(${Z.hash})@0x686b4f812291F4De238E59ED00BA6dD6129e60a0`])
      // CHANGED EXPECTATION (round 3, goal 154c T2, A115b R2-2): THE STORED COPY KEEPS ITS CANCELLED MARK (WITH THE ROW'S COUNT); ONLY THE
      // SCREEN SHOWS THE ORDER LIVE. Round 2 wrote the reopened copy back as live, so a cancel that mined later was lost from the store.
      expect(progress(await storedCopy(Z.hash))).toBe(liveCount.replace('active', 'cancelled'))
      expect(transactions()).toBe(0)
      view.unmount()
      await flushOrderWrites()
      // A reload, NOTHING RE-PLANTED (round 3): the stored mark is asked about once more (one read per order per load).
      const again = renderHook(() => useOrderEngine())
      await until(() => expect(progress(pick(again.result.current.orders, Z.hash))).toBe(liveCount))
      expect(readsOf(Z.hash)).toBe(2)
      again.unmount()
    })

    it('cancel mined, row still live (flag true): Cancelled, no Cancel, no transaction', async () => {
      h.chain.cancelled.add(Z.hash)
      const view = await start([Z])
      await until(() => expect(view.result.current.isLoading).toBe(false))
      await until(() => expect(readsOf(Z.hash)).toBe(1))
      expect(pick(view.result.current.orders, Z.hash)?.status).toBe('cancelled')
      expect(view.result.current.activeOrders).toEqual([])
      expect(transactions()).toBe(0)
      view.unmount()
    })

    it('chain read fails: the row is live, labelled as not refreshed, Cancel offered', async () => {
      h.chain.mode = 'fail'
      const view = await start([Z])
      await until(() => expect(progress(pick(view.result.current.orders, Z.hash))).toBe(liveCount))
      await until(() => expect(pick(view.result.current.orders, Z.hash)?.notRefreshed).toBe(true))
      expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(Z.hash)
      view.unmount()
    })

    it('chain read never answers: after the deadline (owner answer 4: the same 4 s, shortened here) it counts as failed', async () => {
      h.chain.mode = 'hang'
      h.deadlineMs = 60
      const view = await start([Z])
      await until(() => expect(progress(pick(view.result.current.orders, Z.hash))).toBe(liveCount))
      expect(pick(view.result.current.orders, Z.hash)?.notRefreshed).toBe(true)
      expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(Z.hash)
      view.unmount()
    })

    it('a stale ACTIVE copy whose order the chain holds cancelled (cancelled elsewhere): Cancel asks nothing, sends nothing, says so', async () => {
      h.chain.cancelled.add(Z.hash)
      const view = await start([{ ...Z, local: { status: 'active', executed: 1 } }])
      await until(() => expect(view.result.current.isLoading).toBe(false))
      await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(Z.hash))
      const before = { signatures: signatureRequests(), transactions: transactions() }
      const clicked = idOf(view, Z)
      await act(async () => { await view.result.current.cancelOrder(clicked) })
      expect(view.result.current.pendingCancel).toBeNull()
      await act(async () => { await view.result.current.confirmCancel() })
      expect(signatureRequests() - before.signatures).toBe(0)
      expect(transactions() - before.transactions).toBe(0)
      expect(view.result.current.latestEvent).toEqual({
        type: 'order_already_finished',
        orderId: clicked,
        message: 'This order was already cancelled. Nothing was signed or sent.',
      })
      expect(pick(view.result.current.orders, Z.hash)?.status).toBe('cancelled')
      expect(view.result.current.activeOrders).toEqual([])
      view.unmount()
    })

    // [round 3, T4, A115b R2-4] Killed by the Auditor's B6 (the click's read not fresh: it would reuse the load's "live").
    it('T4: the load reads "live" while the cancel is pending; it mines; Cancel: ONE fresh read, "already cancelled", zero signatures, zero transactions', async () => {
      const view = await start([Z])
      await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(Z.hash)) // the load's read: live
      expect(readsOf(Z.hash)).toBe(1)
      h.chain.cancelled.add(Z.hash) // it mines
      const before = { reads: readsOf(Z.hash), signatures: signatureRequests(), transactions: transactions() }
      const clicked = idOf(view, Z)
      await act(async () => { await view.result.current.cancelOrder(clicked) })
      expect(readsOf(Z.hash) - before.reads).toBe(1) // the click's own, fresh read
      expect(view.result.current.pendingCancel).toBeNull()
      expect(view.result.current.latestEvent).toEqual({
        type: 'order_already_finished',
        orderId: clicked,
        message: 'This order was already cancelled. Nothing was signed or sent.',
      })
      await act(async () => { await view.result.current.confirmCancel() })
      expect(signatureRequests() - before.signatures).toBe(0)
      expect(transactions() - before.transactions).toBe(0)
      expect(pick(view.result.current.orders, Z.hash)?.status).toBe('cancelled')
      expect(view.result.current.activeOrders).toEqual([])
      view.unmount()
    })

    it('a row the server holds finished needs no chain read (the server row is the truth for a finished order)', async () => {
      const view = await start([{ ...Z, server: { status: 'executed', executed: 3 } }])
      await until(() => expect(progress(pick(view.result.current.orders, Z.hash))).toBe('filled 3 of 3'))
      expect(h.chain.reads).toEqual([])
      view.unmount()
    })
  })

  describe('a cancel this tab sends (owner answer 3): trusted, then ONE chain read a minute after the hash (shortened here)', () => {
    /** Live, 1 of 3, no read signature: the cancel's PATCH cannot be made (cancelOrderInSupabase gives up on the 401 list read). */
    const L: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }

    async function cancelHere() {
      readPromptOnly('refuse')
      h.interval = 40
      h.ownCancelMs = 400
      const view = await start([L])
      await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
      await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) })
      expect(view.result.current.pendingCancel).not.toBeNull() // the chain said live: the review opens as before
      const readsBefore = readsOf(L.hash)
      let hashAt = 0
      h.write.mockImplementationOnce(async () => { hashAt = performance.now(); return `0x${'ab'.repeat(32)}` })
      await act(async () => { await view.result.current.confirmCancel() })
      expect(transactions()).toBe(1)
      expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled')
      return { view, readsBefore, hashAt: () => hashAt }
    }

    it('never mined: Cancelled through several poll ticks with no chain read, then one read, and the row is live again with Cancel', async () => {
      const { view, readsBefore, hashAt } = await cancelHere()
      const from = byHashRequests()
      await until(() => expect(byHashRequests()).toBeGreaterThanOrEqual(from + 3)) // poll ticks inside the minute
      expect(readsOf(L.hash)).toBe(readsBefore) // not at the next poll
      expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled')
      const first = h.chain.reads.length
      await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
      expect(readsOf(L.hash)).toBe(readsBefore + 1)
      expect(h.chain.reads[first].at - hashAt()).toBeGreaterThanOrEqual(h.ownCancelMs - 1)
      const after = byHashRequests()
      await until(() => expect(byHashRequests()).toBeGreaterThanOrEqual(after + 3))
      expect(readsOf(L.hash)).toBe(readsBefore + 1) // no further read this session
      expect(transactions()).toBe(1)
      view.unmount()
    })

    // [round 3, T5, A115b R2-6] Killed by the Auditor's B12 (the timer reads but does not reopen; only the next poll would).
    it('R2-6: never mined: the row is live again RIGHT AFTER the minute\'s read, with no poll tick in between', async () => {
      readPromptOnly('refuse')
      h.interval = 60_000 // no poll tick inside the case after the mount's
      h.ownCancelMs = 400
      const view = await start([L])
      await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
      await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) })
      await act(async () => { await view.result.current.confirmCancel() })
      expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled')
      const readsBefore = readsOf(L.hash)
      const pollsBefore = byHashRequests()
      await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
      expect(readsOf(L.hash)).toBe(readsBefore + 1) // the minute's read
      expect(byHashRequests()).toBe(pollsBefore) // no poll made it: the timer's own reopen did
      expect(transactions()).toBe(1)
      view.unmount()
    })

    it('mined (flag true by then): stays Cancelled after its one read', async () => {
      const { view, readsBefore } = await cancelHere()
      h.chain.cancelled.add(L.hash)
      await until(() => expect(readsOf(L.hash)).toBe(readsBefore + 1))
      const after = byHashRequests()
      await until(() => expect(byHashRequests()).toBeGreaterThanOrEqual(after + 3))
      expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled')
      expect(view.result.current.activeOrders).toEqual([])
      expect(readsOf(L.hash)).toBe(readsBefore + 1)
      view.unmount()
    })

    // ── [round 3, T2, A115b R2-2] the cancelled mark is never lost: a "live" or failed chain answer changes only the screen ──────
    // Every reload below is a new mount over the store as the previous one left it: NOTHING IS RE-PLANTED. The reload is made with
    // and without the read signature; the cancel itself is made without one (cancelHere), so its row stays live, as in production.
    describe.each([['with', 'sign'], ['without', 'refuse']] as const)('T2: the reload %s the read signature', (_label, reloadPrompt) => {
      /** Every write the mount has made so far has landed: React's effects run (the save effect queues its write), then the queue. */
      async function written() {
        await act(async () => {})
        await flushOrderWrites()
      }
      async function reload() {
        readPromptOnly(reloadPrompt)
        const view = renderHook(() => useOrderEngine())
        await until(() => expect(view.result.current.isLoading).toBe(false))
        return view
      }

      it('the 60 s check while the cancel is pending (live again, Cancel offered, the store still cancelled), then mined, then a reload: Cancelled', async () => {
        const { view, readsBefore } = await cancelHere()
        await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash)) // the minute's read: live
        expect(readsOf(L.hash)).toBe(readsBefore + 1)
        await written()
        expect((await storedCopy(L.hash))?.status).toBe('cancelled') // display only
        view.unmount()
        h.chain.cancelled.add(L.hash) // it mines
        const reads = readsOf(L.hash)
        const again = await reload()
        await until(() => expect(readsOf(L.hash)).toBe(reads + 1)) // one read this load
        await until(() => expect(pick(again.result.current.orders, L.hash)?.status).toBe('cancelled'))
        expect(again.result.current.activeOrders).toEqual([])
        expect(transactions()).toBe(1) // the one cancel
        again.unmount()
      })

      it('a reload before mining (live again, the store still cancelled), then mined, then a reload: Cancelled', async () => {
        const { view } = await cancelHere()
        await written()
        view.unmount() // before the minute's read
        const pending = await reload()
        await until(() => expect(pending.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
        await written()
        expect((await storedCopy(L.hash))?.status).toBe('cancelled')
        pending.unmount()
        h.chain.cancelled.add(L.hash) // it mines
        const reads = readsOf(L.hash)
        const again = await reload()
        await until(() => expect(readsOf(L.hash)).toBe(reads + 1))
        await until(() => expect(pick(again.result.current.orders, L.hash)?.status).toBe('cancelled'))
        expect(again.result.current.activeOrders).toEqual([])
        expect(transactions()).toBe(1)
        again.unmount()
      })

      it('a failed chain read (live, labelled, Cancel offered, the store still cancelled), then a reload once the chain answers: Cancelled', async () => {
        readPromptOnly(reloadPrompt)
        h.chain.mode = 'fail'
        h.chain.cancelled.add(Z.hash) // mined, but the read fails
        const view = await start([Z])
        await until(() => expect(pick(view.result.current.orders, Z.hash)?.notRefreshed).toBe(true))
        expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(Z.hash)
        await written()
        expect((await storedCopy(Z.hash))?.status).toBe('cancelled')
        view.unmount()
        h.chain.mode = 'ok'
        const again = await reload()
        await until(() => expect(pick(again.result.current.orders, Z.hash)?.status).toBe('cancelled'))
        expect(again.result.current.activeOrders).toEqual([])
        expect(transactions()).toBe(0)
        again.unmount()
      })
    })
  })
})

describe('R3 (A115 S-3): Cancel All checks the server first (copies loaded while the server was out of reach, no read signature)', () => {
  /** Finished on the server, the copy still active 1 of 3: X completed, W cancelled elsewhere. Y is live on both. */
  const X = OWNERS_ORDER
  const W: OrderSpec = { id: '8b3d4e5f-6071-4c8d-ae9f-2a3b4c5d6e7f', hash: `0x${'d00d'.repeat(16)}`, owner: A, server: { status: 'cancelled', executed: 1 }, local: { status: 'active', executed: 1 } }
  const Y: OrderSpec = { id: '9c4e5f60-7182-4d9e-bfa0-3b4c5d6e7f80', hash: `0x${'be11'.repeat(16)}`, owner: A, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  const V3_BASE_EXECUTOR = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'

  async function loadedStale(specs: OrderSpec[]) {
    readPromptOnly('refuse')
    h.net.offline = true
    const view = await start(specs)
    await until(() => expect(view.result.current.isLoading).toBe(false))
    for (const s of specs) expect(progress(pick(view.result.current.orders, s.hash))).toBe('active 1 of 3') // stale: nothing could be read
    return view
  }

  it('only finished orders: no review, zero signatures, zero transactions, the screen says why', async () => {
    const view = await loadedStale([X, W])
    h.net.offline = false
    const before = { signatures: signatureRequests(), transactions: transactions() }
    await act(async () => { await view.result.current.cancelAllOrders() })
    expect(view.result.current.pendingCancel).toBeNull()
    await act(async () => { await view.result.current.confirmCancel() })
    expect(signatureRequests() - before.signatures).toBe(0)
    expect(transactions() - before.transactions).toBe(0)
    expect(view.result.current.latestEvent?.type).toBe('order_already_finished')
    expect(view.result.current.latestEvent).toMatchObject({ orderId: 'all' })
    // One sentence per status, in the order the server listed the rows.
    expect([
      'This order had already completed. This order was already cancelled. Nothing was signed or sent.',
      'This order was already cancelled. This order had already completed. Nothing was signed or sent.',
    ]).toContain((view.result.current.latestEvent as { message: string }).message)
    expect(progress(pick(view.result.current.orders, X.hash))).toBe('filled 3 of 3')
    expect(progress(pick(view.result.current.orders, W.hash))).toBe('cancelled 1 of 3')
    expect(view.result.current.activeOrders).toEqual([])
    view.unmount()
  })

  it('mixed: the review lists only the live order, and Confirm sends ONE transaction, for it; none for the finished one', async () => {
    const view = await loadedStale([X, Y])
    h.net.offline = false
    await act(async () => { await view.result.current.cancelAllOrders() })
    const plan = view.result.current.pendingCancel
    expect(plan?.action).toBe('invalidate')
    if (plan?.action !== 'invalidate') throw new Error('no invalidate plan')
    expect(plan.affectedOrders.map((o) => o.orderHash)).toEqual([Y.hash])
    expect(plan.v3DcaOrders.map((d) => d.order.orderHash)).toEqual([Y.hash])
    expect(plan.skippedOrders).toEqual([])
    expect(progress(pick(view.result.current.orders, X.hash))).toBe('filled 3 of 3') // its row was updated on the way
    await act(async () => { await view.result.current.confirmCancel() })
    expect(transactions()).toBe(1)
    expect(h.write.mock.calls[0][0]).toMatchObject({ address: V3_BASE_EXECUTOR, functionName: 'cancelOrder' })
    expect(pick(view.result.current.orders, Y.hash)?.status).toBe('cancelled')
    expect(progress(pick(view.result.current.orders, X.hash))).toBe('filled 3 of 3')
    view.unmount()
  })

  it('the finished read cannot be made (server still out of reach): the review opens as before, with every live copy', async () => {
    const view = await loadedStale([X, Y])
    await act(async () => { await view.result.current.cancelAllOrders() })
    const plan = view.result.current.pendingCancel
    expect(plan?.action).toBe('invalidate')
    if (plan?.action !== 'invalidate') throw new Error('no invalidate plan')
    expect(plan.affectedOrders.map((o) => o.orderHash).sort()).toEqual([X.hash, Y.hash].sort())
    expect(transactions()).toBe(0) // the review only: nothing is sent before Confirm
    view.unmount()
  })

  it('[R2] a live-on-server copy the chain holds cancelled leaves the plan too; alone, nothing is asked or sent', async () => {
    h.chain.cancelled.add(Y.hash)
    const view = await loadedStale([Y])
    h.net.offline = false
    const before = { signatures: signatureRequests(), transactions: transactions() }
    await act(async () => { await view.result.current.cancelAllOrders() })
    expect(view.result.current.pendingCancel).toBeNull()
    expect(signatureRequests() - before.signatures).toBe(0)
    expect(transactions() - before.transactions).toBe(0)
    expect(view.result.current.latestEvent).toEqual({ type: 'order_already_finished', orderId: 'all', message: 'This order was already cancelled. Nothing was signed or sent.' })
    expect(pick(view.result.current.orders, Y.hash)?.status).toBe('cancelled')
    view.unmount()
  })
})

describe('R5 (A115 S-5): the pre-cancel reads wait at most 4 s, then the review opens as before; one check at a time', () => {
  /** Two live orders (server and copy active, 1 of 3), no read signature. */
  const L: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  const L2: OrderSpec = { id: 'ad5f6071-8293-4eaf-80b1-4c5d6e7f8091', hash: `0x${'ab1e'.repeat(16)}`, owner: A, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  let asked = 0

  /** The finished read (the request with `status=`) answers after `delay` ms of (fake) time, or never; `asked` counts them. */
  function slowServer(delay: number | 'never') {
    const inner = globalThis.fetch
    asked = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      if (new URL(String(input), 'http://localhost').searchParams.get('status')) {
        asked += 1
        if (delay === 'never') return new Promise<Response>(() => {})
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      return inner(input, init)
    }))
  }
  async function loaded(specs: OrderSpec[]) {
    readPromptOnly('refuse')
    const view = await start(specs)
    await until(() => expect(view.result.current.isLoading).toBe(false))
    for (const s of specs) await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(s.hash))
    return view
  }
  /** From here on, setTimeout is the test's: the server's delay and the 4 s deadline both run on it. */
  const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  afterEach(() => { vi.useRealTimers() })

  it.each([[5_000], [30_000], ['never']] as const)(
    'Cancel, the server answering after %s ms: busy until 4 s, then the review opens; clicks meanwhile are ignored; one read',
    async (delay) => {
      const view = await loaded([L, L2])
      slowServer(delay)
      fakeClock()
      let settled = false
      const clicked = idOf(view, L)
      await act(async () => { void view.result.current.cancelOrder(clicked).then(() => { settled = true }) })
      await advance(100)
      expect(view.result.current.cancelChecking).toBe(clicked) // the clicked control shows itself busy
      await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) }) // ignored
      await act(async () => { await view.result.current.cancelOrder(idOf(view, L2)) }) // ignored
      await act(async () => { await view.result.current.cancelAllOrders() }) // ignored
      expect(asked).toBe(1) // one read in flight
      await advance(3_890) // 3.99 s
      expect(settled).toBe(false)
      expect(view.result.current.pendingCancel).toBeNull()
      await advance(20) // 4.01 s
      expect(settled).toBe(true)
      expect(view.result.current.pendingCancel).toMatchObject({ action: 'cancel', orderId: clicked }) // the review, as before
      expect(view.result.current.cancelChecking).toBeNull()
      if (delay !== 'never') await advance(delay) // the late answer (live) changes nothing
      expect(view.result.current.pendingCancel).toMatchObject({ action: 'cancel', orderId: clicked })
      expect(asked).toBe(1)
      expect(transactions()).toBe(0)
      vi.useRealTimers()
      view.unmount()
    },
  )

  it('Cancel, the chain never answering (the server at once): the review opens at 4 s', async () => {
    const view = await loaded([L])
    h.chain.mode = 'hang'
    fakeClock()
    let settled = false
    const clicked = idOf(view, L)
    await act(async () => { void view.result.current.cancelOrder(clicked).then(() => { settled = true }) })
    await advance(3_990)
    expect(settled).toBe(false)
    expect(view.result.current.cancelChecking).toBe(clicked)
    await advance(20)
    expect(settled).toBe(true)
    expect(view.result.current.pendingCancel).toMatchObject({ action: 'cancel', orderId: clicked })
    expect(view.result.current.cancelChecking).toBeNull()
    vi.useRealTimers()
    view.unmount()
  })

  it('Cancel All, the server never answering: busy ("all") until 4 s, then the review opens with every live order; one read', async () => {
    const view = await loaded([L, L2])
    slowServer('never')
    fakeClock()
    let settled = false
    await act(async () => { void view.result.current.cancelAllOrders().then(() => { settled = true }) })
    await advance(100)
    expect(view.result.current.cancelChecking).toBe('all')
    await act(async () => { await view.result.current.cancelAllOrders() }) // ignored
    await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) }) // ignored
    expect(asked).toBe(1)
    await advance(3_890)
    expect(settled).toBe(false)
    await advance(20)
    expect(settled).toBe(true)
    const plan = view.result.current.pendingCancel
    expect(plan?.action).toBe('invalidate')
    if (plan?.action !== 'invalidate') throw new Error('no invalidate plan')
    expect(plan.affectedOrders.map((o) => o.orderHash).sort()).toEqual([L.hash, L2.hash].sort())
    expect(view.result.current.cancelChecking).toBeNull()
    expect(transactions()).toBe(0)
    vi.useRealTimers()
    view.unmount()
  })
})

describe('R6 (A115 S-6): the wallet or its chain changes while the pre-cancel reads are out: nothing opens, nothing is sent', () => {
  const L: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  const L2: OrderSpec = { id: 'be607182-93a4-4fb0-91c2-5d6e7f8091a2', hash: `0x${'f00d'.repeat(16)}`, owner: A, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  /** Anvil/Hardhat default account #1 (public test key's address). */
  const OTHER_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'

  /** The finished read (`status=`) waits for `release()`. */
  function heldServer() {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      if (new URL(String(input), 'http://localhost').searchParams.get('status')) await held
      return inner(input, init)
    }))
    return () => act(async () => { release() })
  }

  it.each([
    ['Cancel', 'wallet'], ['Cancel', 'chain'], ['Cancel All', 'wallet'], ['Cancel All', 'chain'],
  ] as const)('%s, then the %s changes before the server answers', async (control, what) => {
    readPromptOnly('refuse')
    const view = await start([L, L2])
    await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash).sort()).toEqual([L.hash, L2.hash].sort()))
    const release = heldServer()
    let done!: Promise<void>
    await act(async () => { done = control === 'Cancel' ? view.result.current.cancelOrder(idOf(view, L)) : view.result.current.cancelAllOrders() })
    if (what === 'wallet') h.wallet.address = OTHER_WALLET
    else h.wallet.chainId = 1
    view.rerender()
    await release()
    await act(async () => { await done })
    expect(view.result.current.pendingCancel).toBeNull() // no review of the old wallet's / chain's order
    expect(view.result.current.latestEvent?.type ?? null).not.toBe('order_already_finished')
    expect(transactions()).toBe(0)
    view.unmount()
  })
})

describe('R6 (A115 S-8, M16): a heal by the public read never replays a completion for an old fill', () => {
  it('copy active 1 of 3, server executed 3 of 3, no read signature: healed to 3 of 3 with no order_filled event', async () => {
    readPromptOnly('refuse')
    h.db = makeFinishedDcaDb([OWNERS_ORDER])
    await plantLocal([OWNERS_ORDER])
    const events: unknown[] = []
    const view = renderHook(() => {
      const engine = useOrderEngine()
      events.push(engine.latestEvent)
      return engine
    })
    await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('filled 3 of 3'))
    expect(events.filter((e) => (e as { type?: string } | null)?.type === 'order_filled')).toEqual([])
    view.unmount()
  })
})

// ── Round 3 (goal 154c, audit A115b) ────────────────────────────────────────────────────────────────────────────────────────

/** A new tab: no read signature in its sessionStorage (`_readAuthInternal.reset()` alone does not clear it), the prompt refused. */
function newTabWithoutReadSignature() {
  sessionStorage.clear()
  _readAuthInternal.reset()
  _readAuthInternal.clearSigner()
  readPromptOnly('refuse')
}

describe('T1 (A115b R2-1): one order = one stored copy, by orderHash (a copy and its row have different ids)', () => {
  /** Live on the server and in the copy, 1 of 3; the copy's id is its own (localIdOf), the row's is L.id. */
  const L: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  /** An order the server holds no row for (a submission that failed here): no read may change its stored copy. */
  const LOCAL_ONLY: OrderSpec = { id: 'cf6071a2-93b4-4c05-91d6-6e7f8091a2b3', hash: `0x${'10ca'.repeat(16)}`, owner: A, server: { status: 'active', executed: 0 }, local: { status: 'error', executed: 0 } }

  it('a signed load, then a new tab without the read signature: ONE stored copy (the row\'s id), ONE row, and Cancel All sends ONE transaction', async () => {
    readPromptOnly('sign')
    const first = await start([L])
    await until(() => expect(idOf(first, L)).toBe(L.id)) // the signed list: the row's id replaces the copy's
    first.unmount()
    expect((await storedCopies()).map((o) => o.id)).toEqual([L.id])

    newTabWithoutReadSignature()
    const second = renderHook(() => useOrderEngine())
    await until(() => expect(second.result.current.isLoading).toBe(false))
    await until(() => expect(second.result.current.activeOrders.map((o) => o.orderHash)).toEqual([L.hash]))
    await act(async () => { await second.result.current.cancelAllOrders() })
    const plan = second.result.current.pendingCancel
    if (plan?.action !== 'invalidate') throw new Error('no invalidate plan')
    expect(plan.v3DcaOrders.map((d) => d.order.orderHash)).toEqual([L.hash])
    await act(async () => { await second.result.current.confirmCancel() })
    expect(h.write.mock.calls.map(([call]) => call.functionName)).toEqual(['cancelOrder']) // ONE paid transaction
    expect(pick(second.result.current.orders, L.hash)?.status).toBe('cancelled')
    expect(await storedCopy(L.hash)).toBeDefined()
    second.unmount()
  })

  it.each([['with', 'sign'], ['without', 'refuse']] as const)(
    '%s the read signature: a store already holding two copies of one order is healed to one on load (the row\'s id); no other order is touched',
    async (_label, prompt) => {
      readPromptOnly(prompt)
      h.db = makeFinishedDcaDb([OWNERS_ORDER]) // executed, 3 of 3: the public read sees it too
      initSecureStorage(A)
      // As round 2 left it: the signed load wrote the row's copy (row id) in front of the copy confirmOrder had made (own id).
      await saveOrders([{ ...localCopy(OWNERS_ORDER), id: OWNERS_ORDER.id }, localCopy(LOCAL_ONLY), localCopy(OWNERS_ORDER)])
      const before = JSON.stringify(await storedCopy(LOCAL_ONLY.hash))
      const view = renderHook(() => useOrderEngine())
      await until(() => expect(progress(pick(view.result.current.orders, OWNERS_ORDER.hash))).toBe('filled 3 of 3')) // one row
      expect(idOf(view, OWNERS_ORDER)).toBe(OWNERS_ORDER.id)
      await flushOrderWrites()
      const stored = await storedCopies()
      expect(stored.filter((o) => o.orderHash === OWNERS_ORDER.hash).map((o) => `${o.id} ${progress(o)}`)).toEqual([`${OWNERS_ORDER.id} filled 3 of 3`])
      expect(JSON.stringify(await storedCopy(LOCAL_ONLY.hash))).toBe(before)
      expect(stored).toHaveLength(2)
      view.unmount()
    },
  )

  it('without the read signature, the row live (no row can be seen): one row, and the cancelled mark either copy held is kept', async () => {
    readPromptOnly('refuse')
    h.chain.cancelled.add(L.hash) // the cancel made in the other copy landed
    h.db = makeFinishedDcaDb([L])
    initSecureStorage(A)
    await saveOrders([{ ...localCopy(L), id: L.id }, { ...localCopy(L), status: 'cancelled' }])
    const view = renderHook(() => useOrderEngine())
    await until(() => expect(view.result.current.isLoading).toBe(false))
    await until(() => expect(h.chain.reads.length).toBe(1)) // the mark is asked about once, as any copy cancelled here
    await until(() => expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled'))
    expect(view.result.current.activeOrders).toEqual([])
    await flushOrderWrites()
    expect(progress(await storedCopy(L.hash))).toBe('cancelled 1 of 3')
    view.unmount()
  })

  it('Confirm marks the order cancelled even when a read gave its copy the row\'s id after the review opened (by orderHash, not id)', async () => {
    readPromptOnly('refuse')
    const view = await start([L])
    await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toEqual([L.hash]))
    expect(idOf(view, L)).toBe(localIdOf(L)) // no read could see the row yet
    await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) })
    expect(view.result.current.pendingCancel?.action).toBe('cancel')
    // "Sign to view" while the review is open: the signed list gives the copy the row's id.
    readPromptOnly('sign')
    await act(async () => { await view.result.current.requestOrdersReadAuth() })
    await until(() => expect(idOf(view, L)).toBe(L.id))
    expect(view.result.current.pendingCancel?.action).toBe('cancel')
    await act(async () => { await view.result.current.confirmCancel() })
    expect(h.write.mock.calls.map(([call]) => call.functionName)).toEqual(['cancelOrder'])
    expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled')
    expect(view.result.current.activeOrders).toEqual([]) // Cancel is not offered a second time
    view.unmount()
  })
})

describe('T3 (A115b R2-3): nothing of wallet A under wallet B (owner filter; the own-cancel timer after a switch)', () => {
  const B_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
  /** A's live order, 1 of 3; A cancels it without a read signature (its row stays live, as in production). */
  const L: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }
  const readsOf = (hash: string) => h.chain.reads.filter((r) => r.calls.some((c) => c.includes(hash))).length
  const offeredOfA = (view: { result: { current: { activeOrders: AutonomousOrder[] } } }) =>
    view.result.current.activeOrders.filter((o) => o.order.owner.toLowerCase() === A.toLowerCase()).map((o) => o.orderHash)

  /** A cancels L (the wallet returns the hash), then switches to B at once (well within 3 s). */
  async function cancelThenSwitch() {
    readPromptOnly('refuse')
    h.interval = 40
    h.ownCancelMs = 600
    const view = await start([L])
    await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
    await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) })
    let hashAt = 0
    h.write.mockImplementationOnce(async () => { hashAt = performance.now(); return `0x${'ab'.repeat(32)}` })
    await act(async () => { await view.result.current.confirmCancel() })
    expect(transactions()).toBe(1)
    const readsAtCancel = readsOf(L.hash)
    h.wallet.address = B_WALLET
    view.rerender()
    expect(performance.now() - hashAt).toBeLessThan(3_000)
    await until(() => expect(view.result.current.isLoading).toBe(false))
    return { view, readsAtCancel, due: () => hashAt + h.ownCancelMs }
  }
  /** Until the minute's timer is past and several poll ticks have run after it (the scenario's time, not a retry). */
  async function pastTheMinute(due: number) {
    await until(() => expect(performance.now()).toBeGreaterThan(due + 6 * h.interval))
    await act(async () => {})
  }

  it('under B, through the minute and the polls after it: zero chain reads for A\'s order, no row of A offered for Cancel, zero transactions', async () => {
    const { view, readsAtCancel, due } = await cancelThenSwitch()
    await pastTheMinute(due())
    expect(readsOf(L.hash)).toBe(readsAtCancel)
    expect(offeredOfA(view)).toEqual([])
    expect(transactions()).toBe(1) // A's own cancel; none under B
    view.unmount()
  })

  it('back on A within the minute: still Cancelled with no read until the minute, then ONE read, and live again with Cancel (never mined)', async () => {
    const { view, readsAtCancel, due } = await cancelThenSwitch()
    h.wallet.address = A
    view.rerender()
    await until(() => expect(view.result.current.isLoading).toBe(false))
    expect(performance.now()).toBeLessThan(due())
    expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled')
    await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash)) // the minute's read: live
    expect(readsOf(L.hash)).toBe(readsAtCancel + 1)
    expect(h.chain.reads[h.chain.reads.length - 1].at).toBeGreaterThanOrEqual(due() - 1)
    expect(transactions()).toBe(1)
    view.unmount()
  })

  it('back on A after the minute (its timer did nothing under B): ONE read on A\'s load, and the cancel that mined meanwhile shows Cancelled', async () => {
    const { view, readsAtCancel, due } = await cancelThenSwitch()
    h.chain.cancelled.add(L.hash) // it mines while B is connected
    await pastTheMinute(due())
    expect(readsOf(L.hash)).toBe(readsAtCancel)
    h.wallet.address = A
    view.rerender()
    await until(() => expect(readsOf(L.hash)).toBe(readsAtCancel + 1))
    await until(() => expect(pick(view.result.current.orders, L.hash)?.status).toBe('cancelled'))
    await pastTheMinute(performance.now())
    expect(view.result.current.activeOrders).toEqual([])
    expect(readsOf(L.hash)).toBe(readsAtCancel + 1)
    expect(transactions()).toBe(1)
    view.unmount()
  })

  it('the chain changes (same wallet) before the minute: the timer does nothing then, and the next poll reads ONCE (never mined: live with Cancel)', async () => {
    readPromptOnly('refuse')
    h.interval = 40
    h.ownCancelMs = 600
    const view = await start([L])
    await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
    await act(async () => { await view.result.current.cancelOrder(idOf(view, L)) })
    let hashAt = 0
    h.write.mockImplementationOnce(async () => { hashAt = performance.now(); return `0x${'ab'.repeat(32)}` })
    await act(async () => { await view.result.current.confirmCancel() })
    const readsAtCancel = readsOf(L.hash)
    h.wallet.chainId = 1
    view.rerender()
    await until(() => expect(view.result.current.activeOrders.map((o) => o.orderHash)).toContain(L.hash))
    expect(readsOf(L.hash)).toBe(readsAtCancel + 1) // one read, by the poll, after the minute
    expect(h.chain.reads[h.chain.reads.length - 1].at).toBeGreaterThanOrEqual(hashAt + h.ownCancelMs - 1)
    await pastTheMinute(performance.now())
    expect(readsOf(L.hash)).toBe(readsAtCancel + 1)
    expect(transactions()).toBe(1)
    view.unmount()
  })
})
