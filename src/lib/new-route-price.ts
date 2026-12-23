/**
 * [goal 199 R4] The card's oracle check for a route that replaced a failed one. The card judged the quote the person accepted; the new
 * route pays something else, so the same evaluators judge it again on its OWN amount, against the reference prices already read.
 * Feeds that could not be read, or failed validation, stay a refusal whatever the amount.
 */
import { evaluateDeviation, evaluatePairOracle, type PriceCheck } from '@/lib/chainlink'
import { isUsdStablecoin } from '@/lib/chains/stablecoins'
import type { Token } from '@/lib/tokens'
import { safeBigInt } from '@/lib/utils'
import { formatUnits } from 'viem'

const rejudge = (check: PriceCheck, executionPrice: number | null): PriceCheck =>
  check.oracleUnavailable || check.oracleIntegrityFailed || check.chainlinkPrice === null || executionPrice === null
    ? check
    : evaluateDeviation(check.chainlinkPrice, executionPrice)

export function newRoutePairCheck(i: { inCheck: PriceCheck; outCheck: PriceCheck; tokenIn: Token; tokenOut: Token; amountIn: string; toAmount: string; chainId: number }): PriceCheck {
  const raw = safeBigInt(i.toAmount)
  const out = raw === null ? 0 : Number(formatUnits(raw, i.tokenOut.decimals))
  const sold = Number(i.amountIn)
  const known = out > 0 && sold > 0
  return evaluatePairOracle(
    rejudge(i.inCheck, known && isUsdStablecoin(i.tokenOut.symbol, i.chainId) ? out / sold : null),
    rejudge(i.outCheck, known && isUsdStablecoin(i.tokenIn.symbol, i.chainId) ? sold / out : null),
    i.tokenIn.symbol,
    i.tokenOut.symbol,
  )
}
