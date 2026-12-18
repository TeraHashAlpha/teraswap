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
import { fetchErc20Decimals, readErc20Decimals } from '@/lib/chainlink'
import { getChainConfig } from '@/lib/chains/registry'
import {
  fetchDefiLlamaPriceChecked,
  fetchDefiLlamaPriceCheckedRead,
  type CheckedDefiLlamaPrice,
  type CheckedDefiLlamaRead,
} from '@/lib/defillama'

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

// ── [goal 186, commit 1] The same read, naming a FAILED read apart from "no usable price" ───────────────────────────
// Only the owner's backfill script uses this (scripts/swaps/backfill-usd.ts): a confirmation keeps `secondSourceUsd` above,
// whose behaviour and stored values are unchanged (src/lib/swap-log/confirm.second-price.test.ts pins them).

/** `answered: false` = a read FAILED, nothing is known; `answered: true` = the sources answered, `usd` null when no usable price. */
export type SecondSourceRead = { answered: true; usd: number | null } | { answered: false }

export interface SecondPriceReadDeps {
  coin: (tokenAddress: string, chainSlug: string, atSec?: number) => Promise<CheckedDefiLlamaRead>
  /** The chain's `decimals()` as it answered, with NO range check: null = the read failed (RPC error, revert, empty answer). */
  decimals: (tokenAddress: string, chainId: number) => Promise<number | null>
}

const REAL_READ_DEPS: SecondPriceReadDeps = { coin: fetchDefiLlamaPriceCheckedRead, decimals: readErc20Decimals }

/**
 * Like `secondSourceUsd`, but a side whose price read or `decimals()` read FAILED is `{ answered: false }` and not null. When
 * both reads answered, the arithmetic and every refusal (decimals outside 1 to 30, decimals the answer disagrees with, a
 * non-finite or negative result) are the ones of `secondSourceUsd`, and the answer is `{ answered: true, usd }`. An address or
 * amount that is not well formed, or a chain the registry does not know, makes no read: answered, no price.
 * A `decimals()` that reverts cannot be told from an RPC that failed (both are null there), so it counts as a failed read.
 */
export async function secondSourceUsdRead(
  chainId: number,
  tokenAddress: string,
  rawAmount: string,
  atSec?: number,
  deps: SecondPriceReadDeps = REAL_READ_DEPS,
): Promise<SecondSourceRead> {
  const noPrice: SecondSourceRead = { answered: true, usd: null }
  if (!/^0x[0-9a-fA-F]{40}$/.test(tokenAddress) || !/^\d{1,78}$/.test(rawAmount)) return noPrice
  let slug: string
  try {
    slug = getChainConfig(chainId).slug
  } catch {
    return noPrice
  }
  try {
    const [coin, decimals] = await Promise.all([deps.coin(tokenAddress, slug, atSec), deps.decimals(tokenAddress, chainId)])
    // Any failed read: nothing is known, so it is not "no price" (a failed read is worth trying again, a missing price is not).
    if (!coin.answered || decimals === null) return { answered: false }
    if (coin.price === null || !Number.isInteger(decimals) || decimals < 1 || decimals > 30) return noPrice
    if (coin.price.decimals !== null && coin.price.decimals !== decimals) return noPrice
    const raw = BigInt(rawAmount)
    const divisor = 10n ** BigInt(decimals)
    const tokenAmount = Number(raw / divisor) + Number(raw % divisor) / Number(divisor)
    const usd = tokenAmount * coin.price.price
    return { answered: true, usd: Number.isFinite(usd) && usd >= 0 ? usd : null }
  } catch {
    return { answered: false }
  }
}
