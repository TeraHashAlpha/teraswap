/**
 * POST /api/orders — Create a new autonomous order
 * GET  /api/orders?wallet=0x... — List orders for a wallet
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import {
  verifyOrdersReadAccess,
  PUBLIC_ORDER_STATUSES,
  ORDERS_READ_HEADER_ISSUED,
  ORDERS_READ_HEADER_SIGNATURE,
  ORDER_POLL_MAX_HASHES,
} from '@/lib/order-engine/read-auth'
// [ADR-028 §4.4 / goal 150 details C, goal 150b R1-R2] The class of a new order and the three ceilings at creation.
import { classifyNewOrder } from '@/lib/order-engine/trust-class'
import {
  createOrderWithinCeilings,
  WALLET_ORDER_LIMIT_MESSAGE, UNTRUSTED_POOL_FULL_MESSAGE, TRUSTED_POOL_FULL_MESSAGE,
  type OrdersRpcDb,
} from '@/lib/order-engine/order-ceilings'
// [goal 188 D] The checks of a new order, shared with POST /api/baskets (one definition).
import {
  checkNewOrder, checkActiveOrderLimit, prepareOrder, findOrderBySignature, orderRow, readOrderDecimals, ORDER_ADDRESS_RE as ADDRESS_RE,
  type SignatureLookupDb,
} from '@/lib/order-engine/order-create-checks'
import { siteOrderRefusal } from '@/lib/order-engine/site-orders'
import { withOrderReadColumns } from './order-read-columns'
import { withOrdersReadCacheControl } from './read-cache'
import { limitClient } from '@/lib/route-limits'
import { checkRateLimitWithin, ORDER_CREATE_RATE_LIMIT } from '@/lib/kv-rate-limiter'
import { bodySizeGuard, clientIp, readJsonObject } from '@/lib/body-limit'
import { errorDetailForLog } from '@/lib/sanitize-error'

// [A89 R2-3] A deadline for the whole function (owner decision 2026-11-18: 30 s). Before it the route had none, so a hung
// dependency held the request for the platform's default. The signature lookup has its own 3 s deadline
// (order-create-checks.ts SIGNATURE_LOOKUP_TIMEOUT_MS).
export const maxDuration = 30

/** [A76 S-6] An order hash as the poll sends it (keccak256 of the signed order). */
const ORDER_HASH_RE = /^0x[0-9a-fA-F]{64}$/

function getSupabase() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null
  return createClient(url, key, { auth: { persistSession: false } })
}

// ── POST — Create order ────────────────────────────────────
export async function POST(req: NextRequest) {
  try {
    // [W6-L-01] Oversized body → 413 before any read (header-only check).
    const tooLarge = bodySizeGuard(req)
    if (tooLarge) return tooLarge

    // [W6-M-02] Per-IP creation limit BEFORE body parse / signature work.
    // Complements the per-wallet DB limit below (self-signed spam needs
    // neither a new wallet nor a new signature to hammer this route).
    // [goal 150b R2.5] checkRateLimitWithin, as src/app/api/CLAUDE.md asks of a touched route: a hung KV is waited
    // for 1 s at most, then the in-memory fallback decides (degraded, never unlimited).
    const rate = await checkRateLimitWithin(
      `orders:${clientIp(req)}`,
      ORDER_CREATE_RATE_LIMIT.limit,
      ORDER_CREATE_RATE_LIMIT.windowMs,
    )
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Try again in 60 seconds.' },
        { status: 429, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(rate.resetAt) } },
      )
    }

    // [goal 143 §1 / A110 P-3] Not JSON: 400; `null` or any non-object: 400; past the cap while streaming: 413. It used
    // to throw here (SyntaxError, or a TypeError on `null.wallet` below) into the outer catch, a 500.
    const read = await readJsonObject(req)
    if (!read.ok) return read.response
    const body = read.body
    const supabase = getSupabase()
    if (!supabase) {
      return NextResponse.json({ error: 'Supabase not configured' }, { status: 503 })
    }

    // [goal 188 D] Steps 5 to 22 (formats, discriminators, amounts, expiry, DCA rules and the freeze flag, the chain's
    // executor, token on chain, signature recovery and the server's hash, SL deferral, Limit/TP chain, orderData, pinned
    // route, floor consent, dust floor): one definition shared with POST /api/baskets, moved without a change of
    // behaviour (route.create-differential.test.ts).
    const result = await checkNewOrder(body)
    if (!result.ok) return NextResponse.json(result.body, { status: result.status })
    const checked = result.checked
    const { chainId } = checked

    // [goal 200] Only what the site can submit, read from the panels' own launch gates (site-orders.ts) and keyed on the
    // verified order; a DCA's signed fields are the ones the DCA panels sign. Before any database call: a refused order writes no row and reaches no keeper.
    const notOffered = siteOrderRefusal(checked, body.targetPrice)
    if (notOffered) return NextResponse.json(notOffered.body, { status: notOffered.status })

    // [goal 201 R1] The decimals the row stores are the chain's. The checks read them for every v3 order; for any other (none
    // passes the table above today) they are read here, so no row can be built without them.
    let decimals = checked.decimals
    if (!decimals) {
      const readNow = await readOrderDecimals(body, chainId)
      if (!readNow.ok) return NextResponse.json(readNow.body, { status: readNow.status })
      decimals = readNow.decimals
    }

    // Step 23: 20 active orders per wallet.
    const activeLimit = await checkActiveOrderLimit(supabase, body.wallet)
    if (activeLimit) return NextResponse.json(activeLimit.body, { status: activeLimit.status })

    // Step 24: the canonical signature, the order_data built from the signed fields, the observe-mode log lines.
    const prepared = prepareOrder(body, checked)
    const { logOutcome } = prepared

    // Step 25: one signed order is stored once (order-create-checks.ts findOrderBySignature).
    const existing = await findOrderBySignature(supabase as unknown as SignatureLookupDb, body.wallet, prepared.signatureTexts)
    if (existing === 'error') {
      logOutcome('error')
      return NextResponse.json({ error: 'Could not check for an existing order. Try again shortly.' }, { status: 503 })
    }
    if (existing === 'exists') {
      logOutcome('exists')
      return NextResponse.json({ error: 'Order already exists' }, { status: 409 })
    }

    // ── [ADR-028 §4.4 / goal 150 details C, goal 150b R1-R2] Three ceilings and the insert, ATOMIC ────────
    // Anyone can create orders for free (this route checks the signature and the rate limits, never funds), and
    // the keeper has to ask the chain about every active order. Three ceilings bound that work:
    //   1. a wallet holds at most 36 live orders on a chain, whatever their class;
    //   2. a chain holds at most 400 live UNTRUSTED orders (tokenIn has no feed registered in the chain's
    //      executor, or priceFeed is neither zero nor that feed: trust-class.ts). The keeper asks those one at
    //      a time, 25 per cycle, so 400 keeps an honest one's wait at 16 cycles;
    //   3. a chain holds at most 2,000 live TRUSTED orders, the number the keeper asks every cycle.
    // "Live" = active or executing. [goal 150b R2 / A114 S-3] The counts and the insert are ONE database function
    // (create_order_within_ceilings, order-ceilings.ts) under advisory locks per chain and per wallet: requests that
    // arrive together cannot all pass a ceiling. It fails CLOSED: missing, an error or a timeout is a 503, never an
    // insert without the ceilings.
    // The class is decided from the SIGNED tokenIn and priceFeed (the message the signer was recovered from), and
    // only when the function says it is needed (the chain holds 400 live orders of any class): below that no pool
    // can be full, so the class (an on-chain read of the executor's feed registry) is not read.
    // The 503 answer reuses the sentence of the lookup above on purpose (no new text on the site); its `code`
    // tells the two apart.
    const ceilingUnavailable = () => {
      logOutcome('error')
      return NextResponse.json(
        { error: 'Could not check for an existing order. Try again shortly.', code: 'order_limits_unavailable' },
        { status: 503 },
      )
    }
    // Step 26: the row (order-create-checks.ts orderRow; never a basket_id).
    const newRow = orderRow(body, checked, prepared, decimals)

    const ordersDb = supabase as unknown as OrdersRpcDb
    let created = await createOrderWithinCeilings(ordersDb, { row: newRow, trust: null })
    if (created.kind === 'class_needed') {
      const orderTrust = await classifyNewOrder({ chainId, tokenIn: body.tokenIn, priceFeed: body.priceFeed })
      created = await createOrderWithinCeilings(ordersDb, { row: newRow, trust: orderTrust.trust, registry: orderTrust.countRegistry })
    }
    switch (created.kind) {
      case 'created':
        logOutcome('stored')
        return NextResponse.json({ order: created.order }, { status: 201 })
      case 'refused':
        if (created.ceiling === 'wallet') {
          return NextResponse.json({ error: WALLET_ORDER_LIMIT_MESSAGE, code: 'wallet_order_limit' }, { status: 409 })
        }
        if (created.ceiling === 'untrusted') {
          return NextResponse.json({ error: UNTRUSTED_POOL_FULL_MESSAGE, code: 'untrusted_pool_full' }, { status: 409 })
        }
        return NextResponse.json({ error: TRUSTED_POOL_FULL_MESSAGE, code: 'trusted_pool_full' }, { status: 409 })
      case 'duplicate':
        // [S-5] unique_order_hash (schema.sql) fires when a row already holds this SERVER hash: one written by this
        // code, including a concurrent request for the same order that passed the signature lookup at the same time.
        // A row written before PR #708 under other text does not fire it; the lookup above refuses that case [A86 S-3].
        logOutcome('exists')
        return NextResponse.json({ error: 'Order already exists (duplicate hash)' }, { status: 409 })
      case 'insert_error':
        // The insert refused the row's own data. [goal 143 §2 / A110 P-11] A fixed text: the database's message goes to
        // the server log, never to the caller (it named columns and constraints).
        logOutcome('error')
        console.error('[orders] insert refused:', errorDetailForLog(created.message))
        return NextResponse.json({ error: 'Could not save the order. Try again.' }, { status: 500 })
      default:
        // unavailable, or a second `class_needed` (the class was given): fail closed.
        return ceilingUnavailable()
    }
  } catch (err: unknown) {
    // [goal 143 §2 / A110 P-11] A fixed text; the throw's detail goes to the server log.
    console.error('[orders] POST failed:', errorDetailForLog(err))
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

// ── GET — List user's orders ───────────────────────────────
// [A97 S-7] Every answer, 4xx included: Cache-Control: private, no-store (read-cache.ts).
export async function GET(req: NextRequest) {
  // [goal 144 §1 / A85 SEC-6] Per-client limit before any database read (the 429 carries the read's Cache-Control too).
  const limited = await limitClient(req, 'orders-read')
  if (limited) return withOrdersReadCacheControl(limited)
  return withOrdersReadCacheControl(await listOrders(req))
}

async function listOrders(req: NextRequest) {
  const wallet = req.nextUrl.searchParams.get('wallet')
  const status = req.nextUrl.searchParams.get('status')

  if (!wallet || !ADDRESS_RE.test(wallet)) {
    return NextResponse.json({ error: 'Invalid or missing wallet' }, { status: 400 })
  }

  // Support comma-separated statuses: ?status=active,executing,partially_filled
  const statuses = (status ?? '').split(',').map(s => s.trim()).filter(Boolean)

  // [fix/user-ip-privacy A76 S-6] ?hashes=<h1>,<h2>,… — the status poll (useOrderEngine → fetchActiveOrders) asks for
  // the orders the browser is TRACKING, by order hash, whatever their status now. It used to ask for the wallet's 50
  // newest rows in seven statuses: an order older than the 50 newest (a long DCA under many later orders) never got
  // its update, and every tick re-read up to 50 terminal rows the browser had no use for. No status filter here, so
  // the read needs the ownership proof below (it can include live strategy).
  const hashesParam = req.nextUrl.searchParams.get('hashes')
  let hashes: string[] | null = null
  if (hashesParam !== null) {
    const list = [...new Set(hashesParam.split(',').map(h => h.trim()).filter(Boolean))]
    if (list.length === 0 || list.length > ORDER_POLL_MAX_HASHES || !list.every(h => ORDER_HASH_RE.test(h))) {
      return NextResponse.json({ error: `hashes must be 1-${ORDER_POLL_MAX_HASHES} order hashes (0x + 64 hex)` }, { status: 400 })
    }
    hashes = list
  }

  // [AUDIT-W6 / W6-M-01] Reads that include ACTIVE/PENDING order strategy
  // (targetPrice / amounts / type, pre-execution) require proof of wallet
  // ownership — one lightweight session signature (read-auth.ts), same trust
  // anchor as the write path. No status filter defaults to "everything",
  // which includes live orders → protected. Unknown statuses are protected
  // too (default-deny). Terminal-only reads stay public — the owner-decided
  // boundary (on-chain history is public; matches /history + analytics).
  const needsOwnershipProof =
    statuses.length === 0 || statuses.some(s => !PUBLIC_ORDER_STATUSES.has(s))
  if (needsOwnershipProof) {
    const auth = await verifyOrdersReadAccess({
      wallet,
      issuedAt: req.headers.get(ORDERS_READ_HEADER_ISSUED),
      signature: req.headers.get(ORDERS_READ_HEADER_SIGNATURE),
    })
    if (!auth.ok) {
      return NextResponse.json(
        {
          error: `Reading active orders requires a wallet signature: ${auth.error}`,
          code: 'READ_AUTH_REQUIRED',
        },
        { status: 401 },
      )
    }
  }

  const supabase = getSupabase()
  if (!supabase) {
    return NextResponse.json({ orders: [] })
  }

  // [fix/order-signature-not-returned] An explicit column allow-list (order-read-columns.ts), never `*`: the order's
  // EIP-712 `signature` stays on the server for every caller, with or without the read signature.
  const { data, error } = await withOrderReadColumns((columns) => {
    let query = supabase
      .from('orders')
      .select(columns)
      .eq('wallet', wallet.toLowerCase())
      .order('created_at', { ascending: false })
    // [A76 S-6] By hash: exactly the tracked rows (at most one per hash). Otherwise: the 50 newest, as before.
    query = hashes ? query.in('order_hash', hashes).limit(hashes.length) : query.limit(50)

    if (statuses.length === 1) {
      query = query.eq('status', statuses[0])
    } else if (statuses.length > 1) {
      query = query.in('status', statuses)
    }
    return query
  })
  if (error) {
    // [goal 143 §2 / A110 P-11] Still a 200 with no rows and an `error` (the client then leaves "Sign to view" up), but a
    // fixed text: the database's message goes to the server log.
    console.error('[orders] GET read failed:', errorDetailForLog(error))
    return NextResponse.json({ orders: [], error: 'Could not read orders.' })
  }
  return NextResponse.json({ orders: data ?? [] })
}
