/**
 * [goal 199 R5] What the person reads when a swap stops and no other route is tried. Each text says what happened and what to do next.
 * The stale-quote texts (minimum-output.ts) and the unavailable simulation (swap-simulation-gate.ts) already did, and are unchanged.
 */
import { fmtPct } from '@/lib/format'

export const WALLET_DECLINED_TEXT = 'You declined in your wallet, so nothing was sent. You can try again when you are ready.'

export const approvalNeededText = (symbol: string) => `${symbol} still needs your approval for this route. Approve it, then swap again.`

export const PRICE_NOT_CHECKED_TEXT = 'We could not check the market price, so the swap was stopped. Try again in a few minutes.'

/** `deviation` 0 is the server's "no price to compare with" (defillama.ts, ORACLE_UNAVAILABLE), not a price that matched. */
export const priceGuardText = (deviation: number) =>
  deviation === 0
    ? PRICE_NOT_CHECKED_TEXT
    : `You would receive ${fmtPct(Math.abs(deviation) * 100, 1)} less than the market price, so the swap was stopped. Try a smaller amount or another token.`
