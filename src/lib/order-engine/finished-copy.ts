/**
 * [fix/dca-finished-order-shown-incomplete] The words the screens print for goal 154, as the owner chose them on 2026-12-04
 * (docs/feedback/fix-dca-finished-order-shown-incomplete.md): Cancel on an order the server holds as finished, and a row whose
 * count the server could not confirm. No runtime imports: v1 and v2 components take these without the order-engine reads.
 */
import type { AutonomousOrder, OrderEngineEvent } from './types'

// ── The owner's sentences (2026-12-04) ─────────────────────────────────────────────────────────────────────────────────────

/** Toast title when Cancel finds the order already finished. */
export const ALREADY_FINISHED_TITLE = 'Nothing to cancel'

const FINISHED_SENTENCE: Record<string, string> = {
  executed: 'This order had already completed.',
  cancelled: 'This order was already cancelled.',
  expired: 'This order had already expired.',
  failed: 'This order had already failed.',
}
const NOTHING_SENT = 'Nothing was signed or sent.'

/**
 * The toast body: the sentence for the server's status, then "Nothing was signed or sent." Cancel All that finds several
 * orders finished in different states says each state's sentence once, in the order met.
 */
export function alreadyFinishedMessage(dbStatuses: readonly string[]): string {
  const sentences = [...new Set(dbStatuses)].map((s) => FINISHED_SENTENCE[s]).filter((s): s is string => !!s)
  return [...sentences, NOTHING_SENT].join(' ')
}

/** The toast every surface with a Cancel shows for `order_already_finished` (v1 and v2, same words); null for any other event. */
export function alreadyFinishedToast(
  event: OrderEngineEvent | null | undefined,
): { type: 'info'; title: string; description: string } | null {
  return event?.type === 'order_already_finished' ? { type: 'info', title: ALREADY_FINISHED_TITLE, description: event.message } : null
}

/** What a DCA row prints for its fill count when the server could not confirm it. */
export function lastKnownProgress(executed: number, total: number): string {
  return `Last known: ${executed} of ${total} buys. Could not be refreshed.`
}

/** A DCA row's fill count: "N of M buys", or, for a copy the server could not confirm, the last known count, labelled. */
export function dcaProgressText(order: Pick<AutonomousOrder, 'dcaExecuted' | 'dcaTotal' | 'notRefreshed'>): string {
  return order.notRefreshed ? lastKnownProgress(order.dcaExecuted, order.dcaTotal) : `${order.dcaExecuted} of ${order.dcaTotal} buys`
}
