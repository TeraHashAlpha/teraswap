/**
 * [CHORE-TOKEN-CATALOG-PIPELINE] Category resolution:
 * seed (hand-curated DEFAULT_TOKENS) > token-category-overrides > tokenized-stock name > symbol heuristic > 'Other'.
 * Both maps are keyed `${chainId}:${lowercaseAddress}` — overrides are chain-scoped so a
 * colliding address on another chain never inherits a mainnet category.
 */

// Light symbol heuristic — cosmetic grouping only (mirrors chains/tokens.ts inferCategory,
// extended with the current DEFAULT_TOKENS stable/staking sets).
const STABLES = new Set([
  'USDC', 'USDT', 'DAI', 'USDbC', 'USDC.e', 'USDe', 'FRAX', 'LUSD', 'EURC', 'PYUSD', 'USDS', 'GHO', 'crvUSD', 'BOLD', 'TUSD', 'USDP',
])
const LIQUID_STAKING = new Set([
  'cbETH', 'wstETH', 'stETH', 'rETH', 'weETH', 'rsETH', 'sfrxETH', 'ezETH', 'mETH', 'ETHx', 'swETH',
])

// [feat/token-selector-arrows-stocks] Tokenized stocks, by the issuers' own naming. Each marker is a fixed phrase that an
// ordinary token's name does not carry ("Rootstock", "Stock" and "xStocks Fan Token" miss all three). The Coinbase marker
// stops at "Stoc": it covers "Stock)", "Stocks)" and a name cut at the 60-character limit.
// Only catalog rows reach this resolver (assembleCatalog), never an imported or pasted token.
function isTokenizedStock(name: string): boolean {
  return (
    name.endsWith(' xStock') ||
    name.includes('(Coinbase Tokenized Stoc') ||
    name.endsWith(' Tokenized Stock (Reality)')
  )
}

function heuristic(symbol: string): string {
  if (symbol === 'ETH' || symbol === 'WETH') return 'Native'
  if (STABLES.has(symbol)) return 'Stablecoin'
  if (LIQUID_STAKING.has(symbol)) return 'Liquid Staking'
  // TODO: 0xBitcoin (Arbitrum 0x7cb16cb78ea464ad35c8a50abf95dff3c9e09d5d, symbol 0xBTC) is a
  // distinct legitimate PoW token, not a wrapped-BTC bridge asset — this keyword match
  // mis-buckets it. Separate triage; not fixed here (see fix/catalog-seeds-include-unverified-rows).
  if (symbol.toUpperCase().includes('BTC')) return 'Wrapped BTC'
  return 'Other'
}

export function makeCategoryResolver(opts: {
  seedCategories: Map<string, string>
  overrides: Map<string, string>
}): (chainId: number, address: string, symbol: string, name?: string) => string {
  const { seedCategories, overrides } = opts
  return (chainId, address, symbol, name = '') => {
    const k = `${chainId}:${address.toLowerCase()}`
    return seedCategories.get(k) ?? overrides.get(k) ?? (isTokenizedStock(name) ? 'Stocks' : heuristic(symbol))
  }
}
