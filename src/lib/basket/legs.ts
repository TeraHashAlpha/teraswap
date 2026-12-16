/**
 * [goal 180] Server only. The tokens a Split DCA may use on a chain today: USDC sold, and as legs the ENABLED rows of
 * src/config/dca-feed-registrations.json that the chain's OrderExecutorV3 confirms registered. The file only names
 * candidates; what is registered is the chain's answer (readTrustRegistry, with its hourly cache), so a token stays
 * listed for up to that hour, longer while reads fail, after the chain stops confirming it. Whatever creates a basket
 * checks its own legs.
 */
import registrations from '@/config/dca-feed-registrations.json'
import { getChainConfig } from '@/lib/chains/registry'
import { getChainTokenList } from '@/lib/chains/tokens'
import { normalizeTrustAddress, readTrustRegistry } from '@/lib/order-engine/trust-class'
import { PEG_BY_SYMBOL, type Peg } from './params'

export interface BasketToken {
  /** lowercase */
  address: string
  symbol: string
  decimals: number
}

export interface BasketLeg extends BasketToken {
  /** What a stable leg is pegged to; null for every other token. */
  peg: Peg | null
}

export interface BasketTokens {
  tokenIn: BasketToken
  legs: BasketLeg[]
}

interface Row {
  symbol: string
  token: string
  tokenDecimals: number
  enabled: boolean
}

/**
 * null: the list cannot be given now. That is when the chain confirmed no leg at all: the registry read answers an empty
 * set when it fails, and a list taken from the file alone is never an answer.
 */
export async function readBasketTokens(chainId: number): Promise<BasketTokens | null> {
  const sold = getChainConfig(chainId).tokens.USDC.toLowerCase()
  const listed = getChainTokenList(chainId).find((t) => t.address.toLowerCase() === sold)
  if (!listed) return null
  const rows: Row[] = (registrations.chains as Record<string, { rows: Row[] }>)[String(chainId)]?.rows ?? []
  const confirmed = await readTrustRegistry(chainId)

  const legs: BasketLeg[] = []
  for (const row of rows) {
    const address = normalizeTrustAddress(row.token)
    if (row.enabled !== true || !address || address === sold || !confirmed.has(address)) continue
    legs.push({
      address,
      symbol: row.symbol,
      decimals: row.tokenDecimals,
      peg: Object.hasOwn(PEG_BY_SYMBOL, row.symbol) ? PEG_BY_SYMBOL[row.symbol] : null,
    })
  }
  if (legs.length === 0) return null
  return { tokenIn: { address: sold, symbol: listed.symbol, decimals: listed.decimals }, legs }
}
