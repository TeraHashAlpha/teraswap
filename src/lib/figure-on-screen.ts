/**
 * [goal 199 R2-1] THE AMOUNT LAST ACCEPTED IS THE NUMBER THE PERSON LAST PRESSED ON: the figure the review (v2) or the card (v1) was
 * showing at the press, not the live quote behind it, which moves on during an approval, a stop or any wait (audit A134, S-1).
 */
import { parseUnits } from 'viem'
import type { AggregatorName } from '@/lib/constants'

export interface FigureOnScreen {
  /** The route the figure was shown for: it says whether our 0.1% fee still comes off it. */
  source: AggregatorName
  /** The amount exactly as shown (`2 487.0000`), before any fee. */
  receive: string
}

/**
 * The shown figure in base units, or null when the screen showed no usable number (`n/a`, `<0.00000001`). It is read back from the
 * text on purpose, although format.ts is display-only: the rule is about what was on the screen, rounding included.
 */
export function shownAmount(receive: string, decimals: number): bigint | null {
  const plain = receive.replace(/\s/g, '')
  if (!/^\d+(\.\d+)?$/.test(plain)) return null
  const amount = parseUnits(plain, decimals)
  return amount > 0n ? amount : null
}
