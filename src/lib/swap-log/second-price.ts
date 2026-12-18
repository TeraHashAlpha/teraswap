/**
 * [goal 183, owner decision of 2026-12-18] The SECOND price of a swap's side.
 *
 * The first source is the server's own Chainlink read (`computeTokenAmountUsd`). When it has no price for a side (no feed
 * on that chain, a stale or misidentified leg, a down sequencer, decimals not readable), a confirmation asks DefiLlama, by
 * chain and token ADDRESS (never by symbol), and accepts the answer only under the rule in `fetchDefiLlamaPriceChecked`
 * (src/lib/defillama.ts): that exact chain and address, `confidence` at least 0.9, `timestamp` no older than 1 hour, a
 * finite price above 0. On top of that, here:
 *   - the decimals are the chain's own (`fetchErc20Decimals`, 1 to 30), the same read the first source uses; when the answer
 *     states its own `decimals` and they differ from the chain's, the side stays unpriced;
 *   - the returned USD is finite and not negative. The cap (1e15) and the rounding to cents stay with the caller
 *     (`usdOfSide` in confirm.ts), so one rule covers both sources.
 * A token nobody prices stays null: the caller stores null and the trade still counts as a trade.
 *
 * The caller passes a token address that is already a validated, derived value (never the client's); this module still
 * refuses anything that is not 40 hex digits and any amount that is not a plain non-negative integer.
 */
import { fetchErc20Decimals } from '@/lib/chainlink'
import { getChainConfig } from '@/lib/chains/registry'
import { fetchDefiLlamaPriceChecked, type CheckedDefiLlamaPrice } from '@/lib/defillama'

export interface SecondPriceDeps {
  coin: (tokenAddress: string, chainSlug: string, atSec?: number) => Promise<CheckedDefiLlamaPrice | null>
  decimals: (tokenAddress: string, chainId: number) => Promise<number | null>
}

const REAL_DEPS: SecondPriceDeps = { coin: fetchDefiLlamaPriceChecked, decimals: fetchErc20Decimals }

/**
 * The USD of `rawAmount` (a token's smallest units) of `tokenAddress` on `chainId` by the second source, or null.
 * `atSec` (unix seconds) asks for the price at that time instead of now (the owner's backfill script).
 */
export async function secondSourceUsd(
  chainId: number,
  tokenAddress: string,
  rawAmount: string,
  atSec?: number,
  deps: SecondPriceDeps = REAL_DEPS,
): Promise<number | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(tokenAddress) || !/^\d{1,78}$/.test(rawAmount)) return null
  let slug: string
  try {
    slug = getChainConfig(chainId).slug
  } catch {
    return null
  }
  try {
    const [coin, decimals] = await Promise.all([deps.coin(tokenAddress, slug, atSec), deps.decimals(tokenAddress, chainId)])
    if (coin === null || decimals === null || !Number.isInteger(decimals) || decimals < 1 || decimals > 30) return null
    if (coin.decimals !== null && coin.decimals !== decimals) return null
    const raw = BigInt(rawAmount)
    const divisor = 10n ** BigInt(decimals)
    // The same two-part conversion as computeTokenAmountUsd: the integer part exactly, the fraction as a float.
    const tokenAmount = Number(raw / divisor) + Number(raw % divisor) / Number(divisor)
    const usd = tokenAmount * coin.price
    return Number.isFinite(usd) && usd >= 0 ? usd : null
  } catch {
    return null
  }
}
