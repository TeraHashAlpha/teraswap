// basket-params.js — Split DCA: the numbers the product sets, defined once (SPEC-BASKET-DCA §2, §3, §4, §4a).
// Pure: no imports, no I/O, no clock. The site reads it through src/lib/basket/params.ts. The keeper does not: it takes
// a basket's numbers from the basket's own row. src/lib/basket/numbers-guard.test.ts fails when one is typed again.

/** §3.3: minFill in USD, by the leg's signed router. */
export const MIN_FILL_USD = Object.freeze({ canonicalRoute: 3, otherRoute: 16 })

/** §2 "Splits" as [numerator, denominator] weights, the shape chooseN and legAmounts take. 33-33-33 is thirds. */
export const SPLITS = Object.freeze(
  [
    [[1, 4], [1, 4], [1, 2]],
    [[2, 5], [2, 5], [1, 5]],
    [[1, 3], [1, 3], [1, 3]],
    [[3, 10], [3, 10], [2, 5]],
  ].map((split) => Object.freeze(split.map((weight) => Object.freeze(weight)))),
)

/** §2 "Cadence T", in seconds: daily, every 3 days, weekly. */
export const CADENCES_S = Object.freeze([86_400, 259_200, 604_800])

/** §2 "Cycles N": the minimum. The maximum follows from legExpiry and the order's expiry limit. */
export const MIN_CYCLES = 6

/** §4a: the peg band by default, and the band above which the user is warned once. In basis points. */
export const BAND_DEFAULT_BPS = 100
export const BAND_WARNING_BPS = 1_000

/** §2 "Rule 9": the protection threshold and mode by default. */
export const RULE9_DEFAULT_THRESHOLD_BPS = 2_500
export const RULE9_DEFAULT_MODE = "soft"

/** §3.5: the room after the last cycle, in seconds. */
export const EXPIRY_MARGIN_S = 3_600

/** §4a "The peg", by token symbol: what each stable leg is pegged to. A symbol not here is not a stable leg. */
export const PEG_BY_SYMBOL = Object.freeze({ USDT: "usd", DAI: "usd", USDS: "usd", EURC: "eur" })

/** §3.4: every leg's dcaInterval is half the cadence. */
export function dcaIntervalOf(cadenceS) {
  if (!Number.isSafeInteger(cadenceS) || cadenceS <= 0 || cadenceS % 2 !== 0) {
    throw new RangeError("basket-params: the cadence must be a positive even number of seconds")
  }
  return cadenceS / 2
}

/**
 * §3.5: the signed expiry of each leg. The number of grace cycles is the scheduler's (GRACE_TICKS): this file imports
 * nothing, so whoever builds legExpiry hands it over, and there is no second copy of it here.
 * In the default ("reference") mode the reference cycle comes before the N cycles; in "now" mode it does not exist.
 * @param {number} graceTicks basket-scheduler.js GRACE_TICKS
 * @returns {(t0: number, cycles: number, cadenceS: number, firstBuy: "reference"|"now") => number} unix seconds
 */
export function legExpiryFrom(graceTicks) {
  if (!Number.isSafeInteger(graceTicks) || graceTicks < 0) throw new RangeError("basket-params: graceTicks must be a whole number")
  return function legExpiry(t0, cycles, cadenceS, firstBuy) {
    if (![t0, cycles, cadenceS].every((x) => Number.isSafeInteger(x) && x > 0)) {
      throw new RangeError("basket-params: t0, cycles and cadence must be positive whole numbers")
    }
    if (firstBuy !== "reference" && firstBuy !== "now") throw new RangeError("basket-params: firstBuy must be 'reference' or 'now'")
    const referenceCycles = firstBuy === "reference" ? 1 : 0
    return t0 + (cycles + graceTicks + referenceCycles) * cadenceS + EXPIRY_MARGIN_S
  }
}
