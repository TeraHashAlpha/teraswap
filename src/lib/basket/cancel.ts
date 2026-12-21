/**
 * [goal 193 A.2 to A.6] POST /api/baskets/[id]/cancel after its route's own gates (the body cap, the rate limit, the
 * pinned chain): the owner's ONE signature marks a Split DCA basket and its live leg orders cancelled in the database,
 * so the keeper stops at its next look; no gas, nothing sent. The three on-chain `cancelOrder` transactions are the user's
 * own backstop afterwards (or revoking the USDC allowance): the answer holds what the wallet needs for them.
 *
 *   A.2  the signature: CancelBasket { id, action: 'cancel' } under getCancelOrderDomain(chainId), recovered; the signer
 *        must be the declared wallet, and the function finds only that wallet's basket;
 *   A.3  one call of cancel_basket (cancel-store.ts): the only write. An unknown id, another wallet's basket, another
 *        chain's and an id that is not a UUID are one same 404;
 *   A.4  a basket already cancelled answers as the first time (the function writes nothing); completed or expired: 409;
 *   A.5  200: the basket, its three legs, and per leg `onChain`, the owner's own signed order fields.
 *
 * NOT asked, on purpose: BASKET_DCA_ENABLED, the keeper's capability, `paused`, the DCA freeze flag. They stop baskets
 * from being created; a user must be able to cancel whatever they say.
 *
 * Every refusal is fixed words with a field's NAME at most (CANCEL_WORDS): no value the client sent, no database text.
 * Never a signature in an answer: the function does not return one, and `onChain` is built from sixteen named fields.
 */
import { recoverTypedDataAddress } from 'viem'
import { CANCEL_BASKET_TYPES, getCancelOrderDomain, getOrderExecutorV3 } from '@/lib/order-engine/config'
import type { OrdersRpcDb } from '@/lib/order-engine/order-ceilings'
import { ORDER_ADDRESS_RE } from '@/lib/order-engine/order-create-checks'
import { computeOrderHash } from '@/lib/order-engine/order-hash'
import { ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { cancelBasketAndLegs } from './cancel-store'
import { BASKET_WORDS, type BasketAnswer } from './create'

/** The words of every refusal of the cancel itself. */
export const CANCEL_WORDS = {
  invalidAddress: BASKET_WORDS.invalidAddress,
  invalidValue: BASKET_WORDS.invalidValue,
  /** The words of PATCH /api/orders/[id] for the same two failures. */
  badSignature: 'Invalid cancel signature',
  wrongSigner: 'Signature verification failed',
  notFound: 'Basket not found',
  notActive: 'Basket is not active',
  unavailable: 'Could not cancel the basket right now. Try again shortly.',
} as const

type Row = Record<string, unknown>
type OrderField = (typeof ORDER_V3_EIP712_TYPES.Order)[number]
/** The executor's `Order` struct, field by field in its own order: uint256 as decimal text, uint8 / uint16 as numbers. */
export type OnChainOrder = Record<OrderField['name'], string | number>

export interface CancelledLeg {
  index: unknown
  tokenOut: unknown
  symbol: unknown
  orderId: unknown
  orderHash: unknown
  status: unknown
  executed: unknown
  n: unknown
  /** true: the keeper held this order when it was cancelled, so one more fill may still arrive and be recorded. */
  wasExecuting: boolean
  onChain: OnChainOrder | null
}

const SIGNATURE_RE = /^0x[0-9a-fA-F]+$/
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

const answer = (status: number, body: Record<string, unknown>): BasketAnswer => ({ status, body })

/**
 * What the wallet passes to TeraSwapOrderExecutorV3.cancelOrder(Order) for this leg: the sixteen fields the owner signed,
 * read from the stored `order_data` by name, nothing else of it. The contract takes no signature: it checks that the sender
 * is the order's owner and marks getOrderHash(order), so every field must be exactly what was signed. null when the row is
 * missing or its fields do not hash to the leg's order hash: such a transaction would cost gas and cancel another hash.
 */
export function onChainOrderOf(orderData: unknown, orderHash: unknown): OnChainOrder | null {
  if (typeof orderData !== 'object' || orderData === null || typeof orderHash !== 'string') return null
  const stored = orderData as Row
  const fields: [string, string | number][] = []
  for (const { name } of ORDER_V3_EIP712_TYPES.Order) {
    const value = stored[name]
    if (typeof value !== 'string' && typeof value !== 'number') return null
    fields.push([name, value])
  }
  const order = Object.fromEntries(fields) as OnChainOrder
  try {
    return computeOrderHash({ types: ORDER_V3_EIP712_TYPES, message: order }).toLowerCase() === orderHash.toLowerCase() ? order : null
  } catch {
    return null
  }
}

function legOf(row: Row): CancelledLeg {
  return {
    index: row.index,
    tokenOut: row.token_out,
    symbol: row.symbol,
    orderId: row.order_id,
    orderHash: row.order_hash,
    status: row.status,
    executed: row.executed,
    n: row.n,
    wasExecuting: row.was_executing === true,
    onChain: onChainOrderOf(row.order_data, row.order_hash),
  }
}

/** A.2 to A.6. `id` is the path's, as signed; `body` the parsed JSON object; `chainId` the route's pinned chain. */
export async function cancelBasket(id: string, body: Row, chainId: number, deps: { db: OrdersRpcDb | null }): Promise<BasketAnswer> {
  const { wallet, signature } = body
  if (typeof wallet !== 'string' || !ORDER_ADDRESS_RE.test(wallet)) return answer(400, { error: CANCEL_WORDS.invalidAddress, field: 'wallet' })
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return answer(400, { error: CANCEL_WORDS.invalidValue, field: 'signature' })

  // A.2 the signer is the declared wallet.
  let signer: string
  try {
    signer = await recoverTypedDataAddress({
      domain: getCancelOrderDomain(chainId),
      types: CANCEL_BASKET_TYPES,
      primaryType: 'CancelBasket',
      message: { id, action: 'cancel' },
      signature: signature as `0x${string}`,
    })
  } catch {
    return answer(400, { error: CANCEL_WORDS.badSignature })
  }
  if (signer.toLowerCase() !== wallet.toLowerCase()) return answer(400, { error: CANCEL_WORDS.wrongSigner })

  // An id no basket can have (the column is a uuid): the answer of an unknown basket, without a call.
  if (!UUID_RE.test(id)) return answer(404, { error: CANCEL_WORDS.notFound })

  // A.3 the one write. The function looks for the basket of THIS signer on THIS chain.
  if (!deps.db) return answer(503, { error: CANCEL_WORDS.unavailable })
  const done = await cancelBasketAndLegs(deps.db, { id, wallet: signer.toLowerCase(), chainId })
  switch (done.kind) {
    case 'cancelled': {
      const legs = done.legs.map(legOf)
      legs.forEach((leg, i) => {
        if (leg.onChain === null) console.error(`[baskets] cancel: leg ${i} has no signed order that hashes to its order hash`)
      })
      return answer(200, { basket: { id: done.id, status: 'cancelled' }, legs, executor: getOrderExecutorV3(chainId) })
    }
    case 'not_found':
      return answer(404, { error: CANCEL_WORDS.notFound })
    case 'not_active':
      return answer(409, { error: CANCEL_WORDS.notActive, status: done.status })
    default:
      // The function missing (PGRST202), an error, a timeout, an unknown shape: nothing is cancelled another way.
      console.error('[baskets] cancel unavailable:', done.error ? errorDetailForLog(done.error) : 'no answer')
      return answer(503, { error: CANCEL_WORDS.unavailable })
  }
}
