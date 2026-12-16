/**
 * [goal 174, commit 5] A DIRECT route does not go to the wallet unsimulated.
 *
 * simulateSwapTx fails OPEN: an `eth_call` that fails for a reason it cannot parse returns `{ success: true, simulated: false }`
 * and the swap goes on with "Simulation unavailable: proceed with caution". For a FeeCollector-wrapped transaction that stays
 * so (owner decision): the FeeCollector and its on-chain minimumOutput stand behind it, and it catches a router it does not
 * whitelist. A DIRECT transaction (`routeViaFeeCollector` false: 0x today) has no contract of ours in its path, so nothing stood
 * behind an unsimulated one. Here it gets ONE automatic retry; still inconclusive → `stopped`, and the caller stops before the
 * wallet prompt with SIMULATION_STOPPED_MESSAGE (single swap: an error, no walk to another source; split: that leg is skipped).
 *
 * Kept apart from swap-simulation.ts so that it calls simulateSwapTx through the module's export (the hooks' tests mock it).
 */
import { simulateSwapTx, type SimulationResult, type SimulationTx } from '@/lib/swap-simulation'

/** What the person sees when a direct route's simulation stays inconclusive (v1 and v2, single swap and split leg). */
export const SIMULATION_STOPPED_MESSAGE = 'Simulation unavailable. Swap stopped for safety. Try again.'

/** Thrown by the single-swap path when simulateBeforeWallet says `stopped`. Not walked to another source (owner 2026-12-15). */
export class SimulationUnavailableError extends Error {
  constructor() {
    super(SIMULATION_STOPPED_MESSAGE)
    this.name = 'SimulationUnavailableError'
  }
}

export type GatedSimulationResult = SimulationResult & {
  /** true only for a direct route whose simulation was inconclusive twice: it must not reach the wallet. */
  stopped: boolean
}

const inconclusive = (r: SimulationResult): boolean => r.success && r.simulated === false

/**
 * simulateSwapTx with the direct-route rule. Fee-routed: exactly one call, its result unchanged. Direct: an inconclusive answer
 * is retried once at once (no wait); the second answer stands, and if it is inconclusive too the result is `stopped`.
 */
export async function simulateBeforeWallet(tx: SimulationTx, routeViaFeeCollector: boolean): Promise<GatedSimulationResult> {
  const first = await simulateSwapTx(tx)
  if (routeViaFeeCollector || !inconclusive(first)) return { ...first, stopped: false }
  const second = await simulateSwapTx(tx)
  return { ...second, stopped: inconclusive(second) }
}
