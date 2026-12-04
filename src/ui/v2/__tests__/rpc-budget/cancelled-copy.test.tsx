// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete round 3, T5, A115b R2-7] The browser-RPC budget of the chain's cancel check: the Orders tab
 * (v1 and v2) with a copy cancelled here whose server row is still LIVE, against the same tab with that copy live (the control).
 *
 * The REAL provider tree and wagmi config with the counting transport (`rpc-harness.ts`), the REAL useOrderEngine, the REAL order
 * routes over a fake PostgREST (the row: active, 2 of 3, on Base), a connected wallet that refuses every prompt (Anvil #0). Signed =
 * a read signature already cached in the session (real, by that key), so the live row is seen; unsigned = none, so it is not.
 *
 * Budget: the cancelled copy costs ONE JSON-RPC call per load (one Multicall3 `eth_call` on the order's own chain, Base, carrying
 * cancelledOrders(hash)), and NONE per poll tick: the steady minute (six polls) is the control's, call for call.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'

// Published Anvil/Hardhat default account #0 (value-allowlisted in .gitleaks.toml): NOT a secret.
const KEY_A = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const A = KEY_A.address

const h = vi.hoisted(() => {
  // Base runs OrderExecutor V3 (docs/DEPLOYMENTS.md): the real config reads this at module load.
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', '0x686b4f812291F4De238E59ED00BA6dD6129e60a0')
  vi.stubEnv('SUPABASE_URL', 'https://stub.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-stub')
  return { db: null as unknown as ReturnType<typeof import('@/test-utils/finished-dca-fixture').makeFinishedDcaDb> }
})

vi.mock('@/lib/rpc-guarded-transport', async () => (await import('@/test-utils/rpc-harness')).mockGuardedTransportModule())
vi.mock('@/components/BackgroundMusic', () => ({ default: () => null }))
vi.mock('@/lib/sounds', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/sounds')
  return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v]))
})
vi.mock('@/ui/v2/font-loader', () => ({ v2FontClassNames: 'font-vars', v2BodyFontFamily: 'body-font' }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/orders' }))
vi.mock('@/components/ParticleNetwork', () => ({ default: () => null, setParticleTurbo: vi.fn() }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => h.db.client }))
vi.mock('@/lib/kv-rate-limiter', async () => ({
  ...(await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')),
  checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: Date.now() + 60_000 }),
}))

import { installHarnessGlobals, runOrdersScenario, type Ui } from './scenarios'
import { saveOrders, flushOrderWrites } from '@/hooks/useOrderEngine'
import { initSecureStorage } from '@/lib/secure-storage'
import { _readAuthInternal, buildOrdersReadTypedData, storeOrdersReadAuth } from '@/lib/order-engine/read-auth'
import { GET as LIST } from '@/app/api/orders/route'
import { GET as BY_ID, PATCH } from '@/app/api/orders/[id]/route'
import { GET as EXECUTIONS } from '@/app/api/orders/[id]/executions/route'
import { localCopy, makeFinishedDcaDb, routeFetch, type OrderSpec, type SeenRequest } from '@/test-utils/finished-dca-fixture'

const BASE = 8453
/** The owner's DCA shape (finished-dca-fixture), live on the server at 2 of 3. */
const ROW_LIVE: Omit<OrderSpec, 'local'> = {
  id: '6f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d',
  hash: `0x${'5a17'.repeat(16)}`,
  owner: A,
  server: { status: 'active', executed: 2 },
}

beforeAll(() => installHarnessGlobals())

async function run(ui: Ui, copy: 'cancelled' | 'active', signed: boolean) {
  const spec: OrderSpec = { ...ROW_LIVE, local: { status: copy, executed: 1 } }
  const seen: SeenRequest[] = []
  const result = await runOrdersScenario({
    ui,
    account: A,
    prepare: async () => {
      h.db = makeFinishedDcaDb([spec])
      _readAuthInternal.reset()
      _readAuthInternal.clearSigner()
      initSecureStorage(A)
      await saveOrders([localCopy(spec)])
      await flushOrderWrites()
      if (signed) {
        const issuedAt = Math.floor(Date.now() / 1000)
        storeOrdersReadAuth(A, { issuedAt, signature: await KEY_A.signTypedData(buildOrdersReadTypedData(A, issuedAt)) })
      }
    },
    ordersFetch: routeFetch({ LIST, BY_ID, PATCH, EXECUTIONS }, { offline: false, seen }) as unknown as (input: string, init?: RequestInit) => Promise<Response>,
  })
  return { ...result, seen }
}

/** Calls in `b` beyond `a`, per method. */
function extra(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const m of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = (b[m] ?? 0) - (a[m] ?? 0)
    if (d) out[m] = d
  }
  return out
}

describe.each(['v1', 'v2'] as Ui[])('Orders tab %s: a copy cancelled here against a LIVE row', (ui) => {
  it.each([['signed', true], ['unsigned', false]] as const)('%s: ONE extra JSON-RPC call on load (Base, eth_call), NONE per poll tick', async (_label, signed) => {
    const control = await run(ui, 'active', signed)
    const cancelled = await run(ui, 'cancelled', signed)
    // The load: one Multicall3 eth_call on the order's own chain, nothing else beyond the control (measured 2026-12-04: 4 vs 3).
    expect(extra(control.mount, cancelled.mount), JSON.stringify({ control: control.mount, cancelled: cancelled.mount })).toEqual({ eth_call: 1 })
    expect(control.byChain.mount[BASE] ?? 0).toBe(0)
    expect(cancelled.byChain.mount[BASE] ?? 0).toBe(1)
    // The minute after it: the polls ran (the by-hash read every 10 s), and the chain was not asked again.
    expect(cancelled.seen.filter((s) => s.route === 'by-hash' && s.status === '').length).toBeGreaterThanOrEqual(6)
    expect(cancelled.steady, JSON.stringify({ control: control.steady, cancelled: cancelled.steady })).toEqual(control.steady)
    expect(cancelled.byChain.steady[BASE] ?? 0).toBe(0)
  }, 120_000)
})
