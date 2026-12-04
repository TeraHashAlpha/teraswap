/**
 * [fix/dca-finished-order-shown-incomplete] The owner's order (production, seen 2026-11-29 and 2026-12-04) as a fixture, and a
 * `fetch` that answers the browser through the REAL order routes over `fake-postgrest.ts`:
 *   a DCA USDC to ETHFI on Base, 3 buys, created 2026-11-16 14:44 UTC; the database holds it `executed`, dca_executed 3, with three
 *   `confirmed` order_executions rows (14:45, 15:46, 16:47 UTC). The browser's own copy (`teraswap_orders_v4`) still says 1 of 3.
 *
 * Shared by the hook tests (`src/hooks/useOrderEngine.finished-dca.test.ts`) and the v1/v2 render tests
 * (`dca-finished-order.test.tsx`, beside the v2 DCA card; v1 code never names the v2 tree, isolation.test.ts). Not a test file:
 * each test file mocks `@supabase/supabase-js` to `db.client`.
 */
import { NextRequest } from 'next/server'
import type { AutonomousOrder, OnChainOrder } from '@/lib/order-engine/types'
import type { Row } from './fake-postgrest'
import { makeExecutionRow, makeOrderRow, makeOrdersDb, prng } from './orders-db-fixture'

export const BASE = 8453
export const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const ETHFI_BASE = '0x6C240DDA6b5c336DF09A4D011139beAAa1eA2Aa2'
/** docs/DEPLOYMENTS.md: OrderExecutor V3 (conditional orders, oracle floor), Base (8453). */
export const V3_BASE = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'
/** A whitelisted Base router is not needed by anything here: the order only has to carry one. */
const ROUTER = '0x6A000F20005980200259B80c5102003040001068'

export const CREATED_AT = '2026-11-16T14:44:00.000Z'
export const FILL_TIMES = ['2026-11-16T14:45:00.000Z', '2026-11-16T15:46:00.000Z', '2026-11-16T16:47:00.000Z'] as const
const EXPIRY_S = Math.floor(Date.parse(CREATED_AT) / 1000) + 7 * 86_400

export interface OrderSpec {
  /** The database row's id (`orders.id`, gen_random_uuid()). */
  id: string
  /**
   * [round 3, A115b R2-1] The browser copy's own id. A real order has two: confirmOrder gives the copy crypto.randomUUID(), the
   * database gives the row gen_random_uuid(). The fixture used to give both the same id, which hid the store holding two copies of
   * one order. Default: `localIdOf(spec)`, never the row's.
   */
  localId?: string
  hash: string
  owner: string
  /** The database row's status and fill count. */
  server: { status: 'active' | 'executing' | 'executed' | 'cancelled' | 'expired' | 'failed'; executed: number }
  /** The browser's copy (null: the browser holds none). */
  local: { status: AutonomousOrder['status']; executed: number } | null
}

/** 30 USDC over 3 buys of 10, Base, v3 (maxSlippageBps set: Base runs V3 since the 2026-07-21 cutover). */
function onChainOrder(owner: string): OnChainOrder {
  return {
    owner: owner as `0x${string}`,
    tokenIn: USDC_BASE as `0x${string}`,
    tokenOut: ETHFI_BASE as `0x${string}`,
    // As the encrypted store holds them: JSON, so every uint256 is a decimal string.
    amountIn: '30000000' as unknown as bigint,
    minAmountOut: '0' as unknown as bigint,
    maxSlippageBps: 300,
    orderType: 2,
    condition: 0,
    targetPrice: '0' as unknown as bigint,
    priceFeed: '0x0000000000000000000000000000000000000000',
    expiry: String(EXPIRY_S) as unknown as bigint,
    nonce: '7' as unknown as bigint,
    router: ROUTER as `0x${string}`,
    routerDataHash: `0x${'00'.repeat(32)}`,
    dcaInterval: '3600' as unknown as bigint,
    dcaTotal: '3' as unknown as bigint,
  }
}

/** The browser copy's id: `spec.localId`, else the row's id with its first 8 characters replaced (always a different id). */
export function localIdOf(spec: Pick<OrderSpec, 'id' | 'localId'>): string {
  const id = spec.localId ?? `c0c0c0c0${spec.id.slice(8)}`
  if (id === spec.id) throw new Error(`${spec.id}: a copy and its row never share an id`)
  return id
}

/** The browser's stored copy of an order, as confirmOrder made it (its own id) and the poll left it. */
export function localCopy(spec: OrderSpec): AutonomousOrder {
  if (!spec.local) throw new Error(`${spec.id} has no local copy`)
  return {
    id: localIdOf(spec),
    orderHash: spec.hash,
    order: onChainOrder(spec.owner),
    signature: '',
    status: spec.local.status,
    orderType: 2,
    chainId: BASE,
    tokenInSymbol: 'USDC',
    tokenInDecimals: 6,
    tokenOutSymbol: 'ETHFI',
    tokenOutDecimals: 18,
    dcaExecuted: spec.local.executed,
    dcaTotal: 3,
    floorTier: null,
    createdAt: Date.parse(CREATED_AT),
    executedAt: null,
    expiresAt: EXPIRY_S * 1000,
    error: null,
    amountOut: null,
    txHash: null,
  }
}

/**
 * The database: one `orders` row per spec and one `confirmed` order_executions row per fill. `advance(hash, server)` moves a row
 * on in place, as the keeper would (more fills, the order finishing): its status, its count and the fills it was missing.
 */
export function makeFinishedDcaDb(specs: OrderSpec[]) {
  const rand = prng(20261204)
  const orders: Row[] = []
  const fills: Row[] = []
  const advance = (hash: string, server: OrderSpec['server']) => {
    const row = orders.find((r) => r.order_hash === hash)
    if (!row) throw new Error(`no row for ${hash}`)
    const own = fills.filter((f) => f.order_id === row.id)
    for (let n = own.length + 1; n <= server.executed; n++) {
      const fill = makeExecutionRow(rand, row, n)
      fill.created_at = FILL_TIMES[n - 1]
      fill.amount_in = '10000000'
      own.push(fill)
      fills.push(fill)
    }
    const last = own[own.length - 1]
    row.status = server.status
    row.dca_executed = server.executed
    row.tx_hash = last ? last.tx_hash : null
    row.amount_out = last ? last.amount_out : null
    row.executed_at = server.status === 'executed' && last ? last.created_at : null
  }
  for (const spec of specs) {
    const row = makeOrderRow(rand, {
      id: spec.id,
      wallet: spec.owner.toLowerCase(),
      status: spec.server.status,
      order_type: 'dca',
      chain_id: BASE,
      token_in: USDC_BASE.toLowerCase(),
      token_out: ETHFI_BASE.toLowerCase(),
      token_in_symbol: 'USDC',
      token_out_symbol: 'ETHFI',
      token_in_decimals: 6,
      token_out_decimals: 18,
      amount_in: '30000000',
      min_amount_out: '0',
      target_price: '0',
      price_feed: '0x0000000000000000000000000000000000000000',
      expiry: EXPIRY_S,
      nonce: 7,
      router: ROUTER.toLowerCase(),
      order_hash: spec.hash,
      dca_interval: 3600,
      dca_total: 3,
      dca_executed: spec.server.executed,
      floor_tier: null,
      floor_ack_at: null,
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
      order_data: { ...onChainOrder(spec.owner) },
    })
    const own: Row[] = []
    for (let n = 1; n <= spec.server.executed; n++) {
      const fill = makeExecutionRow(rand, row, n)
      fill.created_at = FILL_TIMES[n - 1]
      fill.amount_in = '10000000'
      own.push(fill)
    }
    const last = own[own.length - 1]
    row.tx_hash = last ? last.tx_hash : null
    row.amount_out = last ? last.amount_out : null
    row.executed_at = spec.server.status === 'executed' && last ? last.created_at : null
    row.error = spec.server.status === 'failed' ? 'SWAP_REVERTED' : null
    orders.push(row)
    fills.push(...own)
  }
  return Object.assign(makeOrdersDb({ orders, order_executions: fills }), { advance })
}

/** One request the browser made, as the server saw it (never a header value). */
export interface SeenRequest {
  method: string
  route: 'list' | 'by-hash' | 'executions' | 'by-id' | 'other'
  /** `status` query parameter, as sent ('' when none). */
  status: string
  /** A read signature header was attached. */
  signed: boolean
  /** The answer's HTTP status (0: the network failed). */
  answer: number
}

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
export interface OrderRoutes {
  LIST: (req: NextRequest) => Promise<Response>
  EXECUTIONS: Handler
  BY_ID: Handler
  PATCH: Handler
}

/**
 * A `fetch` for the browser code under test: `/api/orders…` goes to the REAL route handlers; anything else is a 404.
 * `net.offline` makes every request fail the way a dropped network does (fetch rejects with a TypeError).
 */
export function routeFetch(routes: OrderRoutes, net: { offline: boolean; seen: SeenRequest[] }) {
  return async (input: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const url = new URL(String(input), 'http://localhost')
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = init?.headers ?? {}
    const signed = Object.keys(headers).some((k) => k.toLowerCase().includes('signature'))
    const exec = url.pathname.match(/^\/api\/orders\/([^/]+)\/executions$/)
    const byId = url.pathname.match(/^\/api\/orders\/([^/]+)$/)
    const route: SeenRequest['route'] =
      url.pathname === '/api/orders' ? (url.searchParams.get('hashes') ? 'by-hash' : 'list') : exec ? 'executions' : byId ? 'by-id' : 'other'
    const note = (answer: number) => net.seen.push({ method, route, status: url.searchParams.get('status') ?? '', signed, answer })
    if (net.offline) {
      note(0)
      throw new TypeError('fetch failed')
    }
    const req = new NextRequest(url, { method, headers, body: init?.body })
    let res: Response
    if (route === 'list' || route === 'by-hash') res = await routes.LIST(req)
    else if (exec) res = await routes.EXECUTIONS(req, { params: Promise.resolve({ id: exec[1] }) })
    else if (byId && method === 'PATCH') res = await routes.PATCH(req, { params: Promise.resolve({ id: byId[1] }) })
    else if (byId) res = await routes.BY_ID(req, { params: Promise.resolve({ id: byId[1] }) })
    else res = new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    note(res.status)
    return res
  }
}
