/**
 * [goal 199 R2] Whose failure was it? Only a failure of the SOURCE keeps it out of the next tries (failed-sources.ts): it could not
 * build, its answer was unusable, or its transaction reverts in simulation. Not the source's: the wallet's refusal, a missing
 * approval, the price guard, the unpriced-pair consent, a stale quote, an unavailable simulation, too low a slippage, balance or
 * amount (`personCanFix`), our limits and pauses, and a lost connection. Marking those would empty the list of routes for a cause no route can fix.
 */
import { erc20Abi } from 'viem'
import { getPublicClientForChain } from '@/lib/chains/clients'
import { PERSON_CAN_FIX, SIMULATION_TEXT } from '@/lib/simulation'
import { shouldFallbackToNextSource } from '@/lib/swap-fallback'

/** /api/swap refused or failed. The message is the server's own text; `status` and `code` are for the client's decisions. */
export class SwapBuildError extends Error {
  readonly status: number
  readonly code: string | undefined
  constructor(message: string, status: number, code?: unknown) {
    super(message)
    this.name = 'SwapBuildError'
    this.status = status
    this.code = typeof code === 'string' ? code : undefined
  }
}

/** Codes that say "this source, not now" on a status that otherwise means our own limits (429) or a pause (503). */
const SOURCE_CODES: ReadonlySet<string> = new Set(['ZEROX_QUOTE_CAP_EXCEEDED', 'SOURCE_UNAVAILABLE'])

const NOT_THE_SOURCE: ReadonlySet<string> = new Set([
  'PriceGuardError', 'UnpricedAckRequiredError', 'StaleOrTamperedSwapError', 'SimulationUnavailableError',
  'TypeError', // fetch: no connection
  'SyntaxError', // an answer that is not JSON: the platform's page, not the route's
])
const UNSAFE_TRANSACTION = /calldata|selector|router/i
/** The orderbook's and our own words for a wallet that has too little, or has not approved enough. */
const NOT_COWS_FAILURE = /insufficient ?(funds|balance|allowance)|funds worth at least|approve/i
const VISITOR_FUNDS = /insufficient (funds|balance)|exceeds balance/i

/**
 * [R2-2] The person can cure it themselves: more slippage, more balance, another amount. Decided by our own simulation's exact
 * sentences and by the node's words for a balance; never for an answer of /api/swap, where a vendor's "insufficient balance" can be
 * about the FeeCollector it was asked to build for.
 */
export function personCanFix(err: unknown): boolean {
  return err instanceof Error && !(err instanceof SwapBuildError) && (PERSON_CAN_FIX.has(err.message) || VISITOR_FUNDS.test(err.message))
}

export function blamesSource(err: unknown): boolean {
  if (!(err instanceof Error) || !shouldFallbackToNextSource(err)) return false
  if (err instanceof SwapBuildError) {
    if (err.code && SOURCE_CODES.has(err.code)) return true
    // 502: the vendor failed. NO_ROUTE: it has none. A 400 about its transaction: our router, selector or recipient check refused
    // it. Any other 400 or 422 is about the request or the price, the same for every source.
    return err.status === 502 || err.code === 'NO_ROUTE' || (err.status === 400 && err.code === undefined && UNSAFE_TRANSACTION.test(err.message))
  }
  return !NOT_THE_SOURCE.has(err.name) && !personCanFix(err)
}

/**
 * [goal 203 R4] Did CoW itself fail, or did the person decline its order? Not for our limits, a lost connection, a missing approval or
 * balance, or a wallet that broke: the same order can go through at the next press.
 */
export function cowItselfFailed(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (/user (rejected|denied)/i.test(err.message)) return true
  if (NOT_COWS_FAILURE.test(err.message)) return false
  if (err.name === 'PriceGuardError') return true
  if (err instanceof SwapBuildError) return blamesSource(err) || (err.status >= 400 && err.status < 500 && err.status !== 429)
  const submit = /^CoW order submit (\d{3})/.exec(err.message)?.[1]
  if (submit) return submit.startsWith('4') && submit !== '429'
  return /^CoW (order receiver|Protocol did not return)/.test(err.message)
}

/**
 * After a simulated revert: is it only that this route's spender was never approved? (A walk can reach a source with another
 * spender than the one approved, 0x above all.) An unreadable allowance answers false: the simulation did read the chain.
 */
export async function approvalMissing(i: { chainId: number; token: string; owner: string; spender: string; amount: bigint }): Promise<boolean> {
  try {
    const allowance = await getPublicClientForChain(i.chainId).readContract({
      address: i.token as `0x${string}`,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [i.owner as `0x${string}`, i.spender as `0x${string}`],
    })
    return allowance < i.amount
  } catch {
    return false
  }
}

/**
 * [goal 203 R3] The words for a simulated revert, once it is known whose tokens ran short. On a direct route the token's own "more than
 * the balance" can be about the route's contract as well as about the person. It is the person's only when the chain says that they hold
 * less than they sell; otherwise, an unreadable balance included, it is the route that failed. Selling native ETH, it never is theirs.
 */
export async function revertReason(i: { error: string | undefined; direct: boolean; native: boolean; chainId: number; token: string; owner: string; amount: bigint }): Promise<string | undefined> {
  if (!i.direct || i.error !== SIMULATION_TEXT.tokenTransfer) return i.error
  if (i.native) return SIMULATION_TEXT.reverted
  try {
    const held = await getPublicClientForChain(i.chainId).readContract({
      address: i.token as `0x${string}`,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [i.owner as `0x${string}`],
    })
    return held < i.amount ? i.error : SIMULATION_TEXT.reverted
  } catch {
    return SIMULATION_TEXT.reverted
  }
}
