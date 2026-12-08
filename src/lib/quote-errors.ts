/**
 * [goal 143 §2 / A85 SEC-7] The texts /api/quote answers when it cannot serve a quote: a FIXED text per case.
 *
 * fetchMetaQuote (lib/api.ts) throws the first four itself. Its "no quote" error used to carry the first failing
 * source's own error (friendlyError, adapters/shared.ts), cut at 80 characters, and /api/quote returned it as it was:
 * for an RPC error that can be the provider URL and the start of its key. The route now answers
 * {@link publicQuoteError}(err): one of the texts below, never the error's own text, which goes to the server log
 * through errorDetailForLog (lib/sanitize-error.ts).
 *
 * Every "no quote" answer starts with {@link NO_VALID_QUOTES}, and only those do: the order panel's route check
 * (lib/order-engine/check-route.ts) blocks an order on exactly that 502 text and fails open on any other.
 */
import { isNoRouteError } from '@/lib/adapters/shared'

export const QUOTE_RATE_LIMITED = 'Rate limited: too many requests. Please wait a moment.'
export const QUOTE_ALL_TIMED_OUT = 'All sources timed out. Check your connection and try again.'
export const QUOTE_NETWORK_ERROR = 'Network error. Check your internet connection.'
/** The start of every "no quote" text. */
export const NO_VALID_QUOTES = 'No valid quotes.'
/** fetchMetaQuote's "no quote" text when no source gave a reason (the route's own fallback for that case too). */
export const QUOTE_NO_QUOTES = `${NO_VALID_QUOTES} Try a different pair or amount.`
/** A source said the pair has no route, no pool, or not enough liquidity for the size. */
export const QUOTE_NO_ROUTE = `${NO_VALID_QUOTES} No route or not enough liquidity for this pair or amount.`
/** Anything else: a throw the route did not expect. */
export const QUOTE_FAILED = 'Quote failed. Try again shortly.'

/** Every text {@link publicQuoteError} can answer. */
export const PUBLIC_QUOTE_ERRORS: readonly string[] = [
  QUOTE_RATE_LIMITED,
  QUOTE_ALL_TIMED_OUT,
  QUOTE_NETWORK_ERROR,
  QUOTE_NO_QUOTES,
  QUOTE_NO_ROUTE,
  QUOTE_FAILED,
]

/** The fixed text for a quote failure. Reads the error only to pick the case; never returns its text. */
export function publicQuoteError(err: unknown): string {
  const msg = err instanceof Error ? err.message : ''
  if (msg === QUOTE_RATE_LIMITED) return QUOTE_RATE_LIMITED
  if (msg === QUOTE_ALL_TIMED_OUT) return QUOTE_ALL_TIMED_OUT
  if (msg === QUOTE_NETWORK_ERROR) return QUOTE_NETWORK_ERROR
  if (msg.startsWith(NO_VALID_QUOTES)) {
    return isNoRouteError(msg.slice(NO_VALID_QUOTES.length)) ? QUOTE_NO_ROUTE : QUOTE_NO_QUOTES
  }
  return QUOTE_FAILED
}
