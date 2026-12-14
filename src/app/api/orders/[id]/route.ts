/**
 * PATCH /api/orders/:id — Cancel an order
 * GET   /api/orders/:id — Get order details
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { recoverTypedDataAddress } from 'viem'
import { CANCEL_ORDER_TYPES, getCancelOrderDomain } from '@/lib/order-engine/config'
import {
  verifyOrdersReadAccess,
  PUBLIC_ORDER_STATUSES,
  ORDERS_READ_HEADER_ISSUED,
  ORDERS_READ_HEADER_SIGNATURE,
} from '@/lib/order-engine/read-auth'
import { bodySizeGuard, readJsonObject } from '@/lib/body-limit'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { withOrderReadColumns, type OrderReadRow } from '../order-read-columns'
import { withOrdersReadCacheControl } from '../read-cache'
import { limitClient } from '@/lib/route-limits'

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const SIGNATURE_RE = /^0x[0-9a-fA-F]+$/

function getSupabase() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null
  return createClient(url, key, { auth: { persistSession: false } })
}

// [A97 S-7] Every answer of the read, 4xx included: Cache-Control: private, no-store (read-cache.ts). PATCH is unchanged.
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  // [goal 144 §1 / A85 SEC-6] Per-client limit before any database read (the 429 carries the read's Cache-Control too).
  const limited = await limitClient(req, 'order-read')
  if (limited) return withOrdersReadCacheControl(limited)
  return withOrdersReadCacheControl(await readOrder(req, ctx))
}

async function readOrder(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  // [BUGFIX] Require wallet param for authentication — prevent data leakage
  const wallet = req.nextUrl.searchParams.get('wallet')
  if (!wallet || !ADDRESS_RE.test(wallet)) {
    return NextResponse.json({ error: 'Missing or invalid wallet parameter' }, { status: 400 })
  }

  const supabase = getSupabase()
  if (!supabase) return NextResponse.json({ error: 'Not configured' }, { status: 503 })

  // [fix/order-signature-not-returned] Explicit allow-list, never `*`: the EIP-712 `signature` is never returned,
  // for a public terminal row or for an authenticated live one (order-read-columns.ts).
  const { data, error } = await withOrderReadColumns((columns) =>
    supabase
      .from('orders')
      .select(columns)
      .eq('id', id)
      .eq('wallet', wallet.toLowerCase())
      .single<OrderReadRow>(),
  )

  if (error || !data) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 })
  }

  // [AUDIT-W6 / W6-M-01] A row in a live (non-terminal) status still carries
  // unexecuted strategy — same ownership proof as the list route. Terminal
  // rows stay public (owner-decided boundary).
  if (!PUBLIC_ORDER_STATUSES.has(data.status)) {
    const auth = await verifyOrdersReadAccess({
      wallet,
      issuedAt: req.headers.get(ORDERS_READ_HEADER_ISSUED),
      signature: req.headers.get(ORDERS_READ_HEADER_SIGNATURE),
    })
    if (!auth.ok) {
      return NextResponse.json(
        {
          error: `Reading an active order requires a wallet signature: ${auth.error}`,
          code: 'READ_AUTH_REQUIRED',
        },
        { status: 401 },
      )
    }
  }

  return NextResponse.json({ order: data })
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  // [goal 144 §1 / A85 SEC-6] Per-client limit before the body, the signature check or the database.
  const limited = await limitClient(req, 'order-cancel')
  if (limited) return limited
  const { id } = await params
  // [W6-L-01] Oversized body → 413 before any read.
  const tooLarge = bodySizeGuard(req)
  if (tooLarge) return tooLarge

  const supabase = getSupabase()
  if (!supabase) return NextResponse.json({ error: 'Not configured' }, { status: 503 })

  // [goal 143 §1 / A110 P-3] Not JSON: 400; `null` or any non-object: 400; past the cap while streaming: 413. A bare
  // `req.json()` here threw out of the handler (Next's 500, a stack in the log) and `null.wallet` did the same.
  const read = await readJsonObject(req)
  if (!read.ok) return read.response
  const body = read.body
  const wallet = body.wallet
  const signature = body.signature
  const chainId = body.chainId

  if (!wallet || !ADDRESS_RE.test(wallet)) {
    return NextResponse.json({ error: 'Invalid wallet' }, { status: 400 })
  }

  // [FULL-H-01] Require a cryptographic proof of ownership. Without this,
  // anyone knowing a wallet address + order ID can cancel another user's
  // active orders (wallet addresses are public; IDs are listable via GET).
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }
  if (typeof chainId !== 'number' || !Number.isInteger(chainId)) {
    return NextResponse.json({ error: 'Invalid chainId' }, { status: 400 })
  }

  // [FULL-H-01] Recover the signer from the CancelOrder typed-data message
  // and require it to match the declared wallet. Mirrors the create-order
  // verification in orders/route.ts.
  // [feat/arbitrum-dca-gates — third gate] The domain is the ONE rule the client signs under
  // (getCancelOrderDomain, shared through config.ts): the chain's v2 executor where one exists —
  // Mainnet and Base recover under the exact getOrderExecutorDomain object they always did — else
  // its v3 executor (Arbitrum One is v3-only), else it throws into the catch below (400, never
  // verified against a non-existent executor). Hard-coding the v2 domain here made every Arbitrum
  // cancel a 400 while the on-chain cancel had already landed: DB/chain divergence.
  try {
    const recovered = await recoverTypedDataAddress({
      domain: getCancelOrderDomain(chainId),
      types: CANCEL_ORDER_TYPES,
      primaryType: 'CancelOrder',
      message: { id, action: 'cancel' },
      signature: signature as `0x${string}`,
    })
    if (recovered.toLowerCase() !== wallet.toLowerCase()) {
      return NextResponse.json({ error: 'Signature verification failed' }, { status: 400 })
    }
  } catch {
    return NextResponse.json({ error: 'Invalid cancel signature' }, { status: 400 })
  }

  // [BUGFIX] Atomic cancel: use WHERE status='active' AND wallet=? in a single
  // UPDATE to prevent TOCTOU race condition where an executor changes status
  // between our check and update.
  // [fix/cross-chain-order-cancel] Also gate on chain_id = the chainId the ownership proof was
  // just recovered under. The client is supposed to derive that chainId from order.chain_id (never
  // its active chain — see useOrderEngine cancelOrder), but the server must not simply trust it: a
  // wallet CAN produce a validly-signed CancelOrder message under any domain it likes, since it's
  // signing over its own id/action pair. Without this, a client that got its own chainId wrong (or
  // deliberately declared a different one) would still flip this row to cancelled even though the
  // domain it verified under names a chain this order doesn't live on. This condition can only
  // ever match a row whose chain_id equals the declared chainId, so a mismatch always falls
  // through to the probe below instead of ever cancelling anything.
  const { data: updated, error } = await supabase
    .from('orders')
    .update({ status: 'cancelled' })
    .eq('id', id)
    .eq('wallet', wallet.toLowerCase())
    .eq('status', 'active')
    .eq('chain_id', chainId)
    .select('id')

  if (error) {
    // [goal 143 §2 / A110 P-11] A fixed text: the database's message goes to the server log.
    console.error('[orders/id] cancel update failed:', errorDetailForLog(error))
    return NextResponse.json({ error: 'Could not cancel the order. Try again.' }, { status: 500 })
  }

  if (!updated || updated.length === 0) {
    // Determine why it failed: order not found, wrong wallet, wrong chain, or wrong status
    const { data: order } = await supabase
      .from('orders')
      .select('wallet, status, chain_id')
      .eq('id', id)
      .single()

    if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    if (order.wallet !== wallet.toLowerCase()) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 })
    }
    // [fix/cross-chain-order-cancel] The ownership proof recovered correctly, but the domain it
    // recovered under (this chainId) isn't the chain this order actually lives on — refuse by
    // name rather than flip status against a chain the order was never signed for.
    if (order.chain_id !== chainId) {
      return NextResponse.json(
        { error: `This order is on chain ${order.chain_id}, not chain ${chainId}` },
        { status: 400 },
      )
    }
    return NextResponse.json(
      { error: `Cannot cancel order in status: ${order.status}` },
      { status: 409 },
    )
  }

  return NextResponse.json({ ok: true })
}
