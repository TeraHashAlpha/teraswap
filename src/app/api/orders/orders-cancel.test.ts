// @vitest-environment node
/**
 * [FULL-H-01] PATCH /api/orders/[id] — EIP-712 owner-only cancel auth, plus GET.
 *
 * This module had 0% coverage. We exercise the full PATCH validation/auth ladder
 * (wallet/signature/chainId shape → supabase configured → EIP-712 signer recovery
 * == declared wallet → atomic conditional UPDATE → 404/403/409 disambiguation) and
 * the GET read path (wallet-gated, configured, single() outcomes).
 *
 * Boundaries mocked deterministically:
 *   - @supabase/supabase-js createClient → a chainable query-builder spy whose
 *     terminal results we set per test (the UPDATE…select() promise, the probe
 *     .single(), and the GET .single()).
 *   - viem recoverTypedDataAddress → we control the recovered signer so we can
 *     drive the owner-only branch without real signatures.
 *
 * No wall-clock, no network. recoverTypedDataAddress's call args are asserted to
 * be the byte-identical per-chain EIP-712 domain + CANCEL_ORDER_TYPES + message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
// [goal 144] These cases test what the routes answer, not their per-client limits (route-limits.routes.test.ts does):
// every limit lets the request through, as it does for one client under its limit.
vi.mock('@/lib/route-limits', async (importOriginal) =>
  (await import('@/test-utils/route-limits-off')).routeLimitsOff(await importOriginal<typeof import('@/lib/route-limits')>()))
import { NextRequest } from 'next/server'

// ── viem boundary ────────────────────────────────────────
const mockRecover = vi.fn()
vi.mock('viem', () => ({
  recoverTypedDataAddress: (...args: unknown[]) => mockRecover(...args),
}))

// ── supabase boundary ────────────────────────────────────
// One chainable builder. Every chaining method returns `this`. Three terminals
// resolve configurable results:
//   - the UPDATE chain ends in .select('id') which is awaited directly (thenable)
//   - the probe / GET chains end in .single() (returns a promise)
// `selectResult` is the awaited result of the builder when used as the UPDATE's
// terminal .select(); `singleResult` is what .single() resolves to. We let each
// test set them. The builder also records the call chain for assertions.
type QueryResult = { data: unknown; error: unknown }

let selectResult: QueryResult // resolved when UPDATE chain is awaited (.select('id'))
let singleResult: QueryResult // resolved by .single() (probe + GET)
let updateMode = false // true once .update() seen → the terminal .select() is the awaited UPDATE result
const calls = {
  from: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  single: vi.fn(),
}

function makeBuilder() {
  const builder: Record<string, unknown> = {}
  // Each new query starts with .from(); reset the per-query mode so the probe /
  // GET selects (which run AFTER the UPDATE in the same request) chain normally.
  builder.from = (...a: unknown[]) => { calls.from(...a); updateMode = false; return builder }
  builder.update = (...a: unknown[]) => { calls.update(...a); updateMode = true; return builder }
  builder.eq = (...a: unknown[]) => { calls.eq(...a); return builder }
  builder.single = (...a: unknown[]) => { calls.single(...a); return Promise.resolve(singleResult) }
  builder.select = (...a: unknown[]) => {
    calls.select(...a)
    if (updateMode) {
      // Terminal of the UPDATE chain: the route awaits this directly.
      return Promise.resolve(selectResult)
    }
    // GET's .select('*') is followed by .eq().eq().single() — keep chaining.
    return builder
  }
  return builder
}

const mockCreateClient = vi.fn((..._args: unknown[]) => makeBuilder())
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => mockCreateClient(...args),
}))

import { PATCH, GET } from './[id]/route'
import { CANCEL_ORDER_TYPES, getOrderExecutorDomain } from '@/lib/order-engine/config'

const ENV0 = { ...process.env }
const WALLET = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const SIG = '0x' + 'ab'.repeat(65)
const ORDER_ID = 'ord-uuid-1234'

beforeEach(() => {
  vi.clearAllMocks()
  updateMode = false
  selectResult = { data: [{ id: ORDER_ID }], error: null }
  singleResult = { data: null, error: null }
  process.env.SUPABASE_URL = 'https://fake.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-role-key'
  delete process.env.NEXT_PUBLIC_SUPABASE_URL
  // Default: recovered signer == declared wallet (owner) for happy paths.
  mockRecover.mockResolvedValue(WALLET)
})
afterEach(() => { process.env = { ...ENV0 } })

function patchReq(body: unknown) {
  return new NextRequest('http://localhost/api/orders/' + ORDER_ID, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
function getReq(wallet?: string) {
  const u = new URL('http://localhost/api/orders/' + ORDER_ID)
  if (wallet !== undefined) u.searchParams.set('wallet', wallet)
  return new NextRequest(u, { method: 'GET' })
}
const ctx = (id = ORDER_ID) => ({ params: Promise.resolve({ id }) })

function validPatchBody(overrides: Record<string, unknown> = {}) {
  return { wallet: WALLET, signature: SIG, chainId: 1, ...overrides }
}

describe('PATCH /api/orders/[id] — input validation', () => {
  it('rejects a missing wallet with 400 "Invalid wallet"', async () => {
    const res = await PATCH(patchReq(validPatchBody({ wallet: undefined })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid wallet')
    expect(mockRecover).not.toHaveBeenCalled()
  })

  it('rejects a malformed (non-40-hex) wallet with 400 "Invalid wallet"', async () => {
    const res = await PATCH(patchReq(validPatchBody({ wallet: '0xnothex' })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid wallet')
  })

  it('rejects a non-hex-string signature with 400 "Invalid signature"', async () => {
    const res = await PATCH(patchReq(validPatchBody({ signature: 'not-a-hex' })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid signature')
    expect(mockRecover).not.toHaveBeenCalled()
  })

  it('rejects a non-string (numeric) signature with 400 "Invalid signature"', async () => {
    const res = await PATCH(patchReq(validPatchBody({ signature: 12345 })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid signature')
  })

  it('rejects a non-integer chainId with 400 "Invalid chainId"', async () => {
    const res = await PATCH(patchReq(validPatchBody({ chainId: 1.5 })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid chainId')
  })

  it('rejects a string chainId with 400 "Invalid chainId"', async () => {
    const res = await PATCH(patchReq(validPatchBody({ chainId: '1' })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid chainId')
    expect(mockRecover).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/orders/[id] — supabase configuration', () => {
  it('returns 503 when supabase is not configured', async () => {
    delete process.env.SUPABASE_URL
    delete process.env.NEXT_PUBLIC_SUPABASE_URL
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(503)
    expect((await res.json()).error).toBe('Not configured')
    expect(mockCreateClient).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/orders/[id] — [FULL-H-01] owner-only EIP-712 auth', () => {
  it('rejects when the recovered signer != declared wallet (non-owner) with 400 "Signature verification failed"', async () => {
    mockRecover.mockResolvedValue(OTHER) // a valid signature, but NOT the wallet's owner
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Signature verification failed')
    // Crucially: never reached the UPDATE — no one else's order touched.
    expect(calls.update).not.toHaveBeenCalled()
  })

  it('accepts an owner signature that differs only in address casing (case-insensitive match)', async () => {
    mockRecover.mockResolvedValue(WALLET.toUpperCase().replace('0X', '0x'))
    selectResult = { data: [{ id: ORDER_ID }], error: null }
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('verifies against the byte-identical per-chain domain + CANCEL_ORDER_TYPES + {id, action:"cancel"} message', async () => {
    await PATCH(patchReq(validPatchBody({ chainId: 1 })), ctx(ORDER_ID))
    expect(mockRecover).toHaveBeenCalledTimes(1)
    const arg = mockRecover.mock.calls[0][0] as Record<string, unknown>
    // [feat/arbitrum-dca-gates — third gate] The route now calls getCancelOrderDomain, which on a
    // chain WITH a v2 executor returns this exact getOrderExecutorDomain object — pinned as such.
    expect(arg.domain).toEqual(getOrderExecutorDomain(1))
    // Sanity-pin the mainnet verifyingContract inside that domain.
    expect((arg.domain as { verifyingContract: string }).verifyingContract).toBe(
      '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130',
    )
    expect(arg.types).toBe(CANCEL_ORDER_TYPES)
    expect(arg.primaryType).toBe('CancelOrder')
    expect(arg.message).toEqual({ id: ORDER_ID, action: 'cancel' })
    expect(arg.signature).toBe(SIG)
  })

  it('a chain with NEITHER executor (42161 with its v3 env slot UNSET in this file) → getCancelOrderDomain throws → caught → 400 "Invalid cancel signature" (never verifies against a non-existent executor)', async () => {
    // [feat/arbitrum-dca-gates — third gate] chainId 42161 (Arbitrum) is not in
    // ORDER_EXECUTOR_BY_CHAIN (v2) and NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM is
    // unset here, so getCancelOrderDomain (v2's domain where v2 exists, else v3's)
    // has nothing to resolve and throws synchronously inside the try — recover is
    // never reached. With the slot SET, 42161 recovers under the v3 domain instead:
    // orders-cancel.arbitrum-v3-only.test.ts.
    expect(process.env.NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM).toBeUndefined()
    mockRecover.mockResolvedValue(WALLET) // would pass if it were ever called
    const res = await PATCH(patchReq(validPatchBody({ chainId: 42161 })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid cancel signature')
    expect(mockRecover).not.toHaveBeenCalled()
    expect(calls.update).not.toHaveBeenCalled()
  })

  it('a verification throw (recover rejects) → 400 "Invalid cancel signature"', async () => {
    mockRecover.mockRejectedValue(new Error('bad sig encoding'))
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Invalid cancel signature')
  })
})

describe('PATCH /api/orders/[id] — atomic cancel outcomes', () => {
  it('happy path: owner verified + UPDATE returns a non-empty row → { ok: true }, wallet lowercased in WHERE', async () => {
    selectResult = { data: [{ id: ORDER_ID }], error: null }
    const mixed = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa'
    mockRecover.mockResolvedValue(mixed)
    const res = await PATCH(patchReq(validPatchBody({ wallet: mixed })), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    // The atomic UPDATE gates on status='active' AND the lowercased wallet.
    expect(calls.update).toHaveBeenCalledWith({ status: 'cancelled' })
    const eqArgs = calls.eq.mock.calls.map((c) => c)
    expect(eqArgs).toContainEqual(['id', ORDER_ID])
    expect(eqArgs).toContainEqual(['wallet', mixed.toLowerCase()])
    expect(eqArgs).toContainEqual(['status', 'active'])
  })

  // CHANGED EXPECTATION (goal 143 §2 / A110 P-11): THE ANSWER IS A FIXED TEXT, NEVER THE DATABASE'S MESSAGE (this test
  // used to pin the leak: the body was 'db exploded'). The database's text goes to the server log only.
  it('UPDATE error → 500 with a fixed text; the supabase error message only in the server log', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      selectResult = { data: null, error: { message: 'db exploded' } }
      const res = await PATCH(patchReq(validPatchBody()), ctx())
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'Could not cancel the order. Try again.' })
      expect(logged.mock.calls.map((c) => c.map(String).join(' '))).toEqual(['[orders/id] cancel update failed: db exploded'])
    } finally {
      logged.mockRestore()
    }
  })

  it('UPDATE matched nothing + probe finds no order → 404 "Order not found"', async () => {
    selectResult = { data: [], error: null }
    singleResult = { data: null, error: null }
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(404)
    expect((await res.json()).error).toBe('Order not found')
  })

  it('UPDATE matched nothing + probe order belongs to a different wallet → 403 "Not authorized"', async () => {
    selectResult = { data: [], error: null }
    singleResult = { data: { wallet: OTHER.toLowerCase(), status: 'active' }, error: null }
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('Not authorized')
  })

  it('UPDATE matched nothing + probe order is owned but already filled → 409 "Cannot cancel order in status"', async () => {
    selectResult = { data: [], error: null }
    singleResult = { data: { wallet: WALLET.toLowerCase(), status: 'filled', chain_id: 1 }, error: null }
    const res = await PATCH(patchReq(validPatchBody()), ctx())
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('Cannot cancel order in status: filled')
  })

  it('[fix/cross-chain-order-cancel] a proof recovered under the wrong chain\'s domain never flips the order: the UPDATE (gated on chain_id = the declared chainId) matches nothing, the probe shows the order really lives on a DIFFERENT chain, and the response is 400 — never a silent cancel', async () => {
    // The order really lives on chain 8453, but the client declared chainId 1 — the ownership
    // proof still recovers fine (the wallet DID sign that CancelOrder message under SOME domain;
    // mockRecover is unconditional here), but the atomic UPDATE's extra .eq('chain_id', chainId)
    // can only ever match a row whose real chain_id is 1, so it matches nothing.
    selectResult = { data: [], error: null }
    singleResult = { data: { wallet: WALLET.toLowerCase(), status: 'active', chain_id: 8453 }, error: null }
    const res = await PATCH(patchReq(validPatchBody({ chainId: 1 })), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('This order is on chain 8453, not chain 1')
    const eqArgs = calls.eq.mock.calls.map((c) => c)
    expect(eqArgs).toContainEqual(['chain_id', 1])
    // The UPDATE was attempted (chain_id gate included) but its terminal .select('id') resolved to
    // zero rows (selectResult above) — nothing was actually written.
    expect(calls.update).toHaveBeenCalledWith({ status: 'cancelled' })
  })

  it('[fix/cross-chain-order-cancel] matching chainId (the honest case) still cancels normally — the chain_id gate is a no-op when the client got it right', async () => {
    selectResult = { data: [{ id: ORDER_ID }], error: null }
    const res = await PATCH(patchReq(validPatchBody({ chainId: 8453 })), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    const eqArgs = calls.eq.mock.calls.map((c) => c)
    expect(eqArgs).toContainEqual(['chain_id', 8453])
  })
})

describe('GET /api/orders/[id]', () => {
  it('rejects a missing wallet param with 400', async () => {
    const res = await GET(getReq(undefined), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Missing or invalid wallet parameter')
    expect(mockCreateClient).not.toHaveBeenCalled()
  })

  it('rejects a malformed wallet param with 400', async () => {
    const res = await GET(getReq('0xdeadbeef'), ctx())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Missing or invalid wallet parameter')
  })

  it('returns 503 when supabase is not configured', async () => {
    delete process.env.SUPABASE_URL
    delete process.env.NEXT_PUBLIC_SUPABASE_URL
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    const res = await GET(getReq(WALLET), ctx())
    expect(res.status).toBe(503)
    expect((await res.json()).error).toBe('Not configured')
  })

  it('returns 404 when .single() reports an error', async () => {
    singleResult = { data: null, error: { message: 'no rows' } }
    const res = await GET(getReq(WALLET), ctx())
    expect(res.status).toBe(404)
    expect((await res.json()).error).toBe('Order not found')
  })

  it('returns 404 when .single() yields no data', async () => {
    singleResult = { data: null, error: null }
    const res = await GET(getReq(WALLET), ctx())
    expect(res.status).toBe(404)
  })

  it('returns 200 { order } when the row is found, gating on the lowercased wallet', async () => {
    // [AUDIT-W6 / W6-M-01] Fixture uses a TERMINAL status: live rows now
    // additionally require the session read signature (401 without it —
    // pinned by route.hardening.test.ts). This test pins the wallet-scoping.
    const row = { id: ORDER_ID, wallet: WALLET.toLowerCase(), status: 'executed' }
    singleResult = { data: row, error: null }
    const res = await GET(getReq(WALLET.toUpperCase().replace('0X', '0x')), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ order: row })
    // The read is scoped to id + the caller's lowercased wallet (no data leakage).
    const eqArgs = calls.eq.mock.calls.map((c) => c)
    expect(eqArgs).toContainEqual(['id', ORDER_ID])
    expect(eqArgs).toContainEqual(['wallet', WALLET.toLowerCase()])
  })
})
