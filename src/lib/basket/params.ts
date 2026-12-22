/**
 * [goal 180] The Split DCA numbers and allocation functions for the site, typed. The ONE file under src/ that imports
 * the keeper folder for them (numbers-guard.test.ts): the numbers are basket-params.js's, chooseN and legAmounts are the
 * scheduler's own, and nothing is defined here.
 * [goal 188 G] Also the coordinator's timeline of a basket, its stopped-leg rule and its reference tick, for
 * GET /api/baskets' progress; and coordinateBasket itself, so the API's tests read stored baskets the keeper's way.
 */
import * as params from '../../../contracts/order-engine/executor/basket-params.js'
import { GRACE_TICKS, chooseN as schedulerChooseN, legAmounts as schedulerLegAmounts } from '../../../contracts/order-engine/executor/basket-scheduler.js'
import * as coordinator from '../../../contracts/order-engine/executor/basket-coordinator.js'

export type FirstBuy = 'reference' | 'now'
export type Peg = 'usd' | 'eur'
/** [numerator, denominator] */
export type Weight = [number, number]
/** The weights of the three legs, in leg order. */
export type Split = Weight[]

export const MIN_FILL_USD: Readonly<{ canonicalRoute: number; otherRoute: number }> = params.MIN_FILL_USD
export const SPLITS = params.SPLITS as unknown as readonly Split[]
/** [goal 188] The legs of a basket: one weight per leg in every split (the scheduler's own LEGS is not exported). */
export const LEG_COUNT: number = SPLITS[0].length
export const CADENCES_S: readonly number[] = params.CADENCES_S
export const MIN_CYCLES: number = params.MIN_CYCLES
export const BAND_DEFAULT_BPS: number = params.BAND_DEFAULT_BPS
export const BAND_WARNING_BPS: number = params.BAND_WARNING_BPS
export const RULE9_DEFAULT_THRESHOLD_BPS: number = params.RULE9_DEFAULT_THRESHOLD_BPS
export const RULE9_DEFAULT_MODE = params.RULE9_DEFAULT_MODE as 'soft' | 'rigid'
export const EXPIRY_MARGIN_S: number = params.EXPIRY_MARGIN_S
export const PEG_BY_SYMBOL = params.PEG_BY_SYMBOL as Readonly<Record<string, Peg>>

export const dcaIntervalOf: (cadenceS: number) => number = params.dcaIntervalOf
/** The signed expiry of each leg, with the scheduler's grace cycles. */
export const legExpiry: (t0: number, cycles: number, cadenceS: number, firstBuy: FirstBuy) => number = params.legExpiryFrom(GRACE_TICKS)

export const chooseN: (weights: Split, capitalUsd: number, cycles: number, minFillUsd: number) => number[] = schedulerChooseN
export const legAmounts: (capitalUnits: bigint, weights: Split) => bigint[] = schedulerLegAmounts

/** [goal 188 G] The keeper's timeline of a basket row: tick k starts at tickTime(k); ticks run 0 … lastTick; `end` after. */
export interface BasketTimeline {
  firstTick: number
  lastTick: number
  end: number
  referenceDeadline: number | null
  tickTime: (tick: number) => number
  slotTime: (tick: number, slot: 1 | 2) => number
  decisionDeadline: (tick: number) => number
  tickAt: (now: number) => number | null
}
export const basketTimeline: (basket: { t0: number; cadence_s: number; cycles: number; first_buy: FirstBuy }) => BasketTimeline =
  coordinator.basketTimeline
/** The journal's reference row (`basket_ticks.tick`). */
export const REFERENCE_TICK: number = coordinator.REFERENCE_TICK
/** The order statuses of a stopped leg; a leg is stopped when it also has chunks left (isStoppedLeg). */
export const STOPPED_LEG_STATUSES: readonly string[] = coordinator.STOPPED_LEG_STATUSES
export const isStoppedLeg: (leg: { status: unknown; done: number; n: number }) => boolean = coordinator.isStoppedLeg
/** The keeper's coordinator, for tests that read a stored basket the keeper's way (never called by a route). */
export const coordinateBasket = coordinator.coordinateBasket
