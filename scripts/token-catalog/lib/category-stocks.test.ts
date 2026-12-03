/**
 * [feat/token-selector-arrows-stocks] Tokenized stocks → 'Stocks'.
 *
 * Three issuer naming families, each a fixed marker in the token NAME (owner decision):
 *   `… xStock` (suffix) · `(Coinbase Tokenized Stoc…` (also "Stocks)", and the 60-character cut "…Stoc") ·
 *   `… Tokenized Stock (Reality)` (suffix).
 * Seeds and overrides still win. The rule only ever runs on rows the pipeline is putting INTO the catalog.
 */
import { describe, it, expect } from 'vitest'
import { makeCategoryResolver } from './category'
import { assembleCatalog } from './verify'
import { PIPELINE_CONFIG } from './config'
import type { Candidate, GuardOutcome, MarketSignal, SeedToken } from './types'
import base from '@/config/generated/token-catalog.8453.json'
import arbitrum from '@/config/generated/token-catalog.42161.json'
import mainnet from '@/config/generated/token-catalog.1.json'

const ADDR = '0x0000000000000000000000000000000000000001'
const bare = makeCategoryResolver({ seedCategories: new Map(), overrides: new Map() })

describe('tokenized-stock category rule', () => {
  it('catches each naming family, and no look-alike', () => {
    for (const [symbol, name] of [
      ['AAPLx', 'Apple xStock'],
      ['AAPLC', 'Apple (Coinbase Tokenized Stock)'],
      ['TSLAC', 'Tesla (Coinbase Tokenized Stocks)'],
      ['TTWOC', 'Take-Two Interactive Software, Inc. (Coinbase Tokenized Stoc'],
      ['RAMD', 'AMD Tokenized Stock (Reality)'],
    ]) {
      expect(bare(8453, ADDR, symbol, name), name).toBe('Stocks')
    }
    for (const [symbol, name] of [
      ['RIF', 'Rootstock Infrastructure Framework'],
      ['STOCK', 'Stock'],
      ['XSF', 'xStocks Fan Token'],
      ['XS', 'xStock'],
      ['AXS', 'Apple xStock Fan Token'],
      ['MyxStock', 'MyxStock'],
      ['TSI', 'Tokenized Stock Index'],
      ['CBT', 'Coinbase Tokenized Stock Tracker'],
      ['RTS', 'Tokenized Stock (Reality) Rewards'],
    ]) {
      expect(bare(8453, ADDR, symbol, name), name).toBe('Other')
    }
  })

  it('wins over the symbol heuristic: a stock whose symbol reads like BTC is not "Wrapped BTC"', () => {
    expect(bare(42161, ADDR, 'BTCSx', 'BTCS Inc xStock')).toBe('Stocks')
  })

  it('seeds and overrides still win over the rule', () => {
    const key = `8453:${ADDR}`
    const other = '0x0000000000000000000000000000000000000002'
    const resolver = makeCategoryResolver({
      seedCategories: new Map([[key, 'DeFi']]),
      overrides: new Map([
        [key, 'Memecoin'],
        [`8453:${other}`, 'Gold'],
      ]),
    })
    expect(resolver(8453, ADDR, 'AAPLx', 'Apple xStock')).toBe('DeFi')
    expect(resolver(8453, other, 'AAPLx', 'Apple xStock')).toBe('Gold')
    // the control: the same name with neither map entry IS a stock
    expect(resolver(8453, '0x0000000000000000000000000000000000000003', 'AAPLx', 'Apple xStock')).toBe('Stocks')
  })
})

describe('assembleCatalog hands the row name to the category rule', () => {
  const NEW = '0x1111111111111111111111111111111111111111' as const
  const SEEDED = '0x2222222222222222222222222222222222222222' as const
  const SILENT_SEED = '0x3333333333333333333333333333333333333333' as const
  const CORE = '0x4444444444444444444444444444444444444444' as const

  it('new candidate, qualified seed, never-qualified seed and core all resolve by name', () => {
    const candidate = (address: `0x${string}`, symbol: string, name: string): Candidate => ({
      chainId: 8453,
      address,
      sources: ['uniswap', 'coingecko'],
      symbol,
      name,
      decimals: 18,
      decimalsDisagree: false,
    })
    const seed = (address: `0x${string}`, symbol: string, name: string): SeedToken => ({ address, symbol, name, decimals: 18 })
    const pass: GuardOutcome = { status: 'pass' }
    const { tokens } = assembleCatalog({
      chainId: 8453,
      qualified: [candidate(NEW, 'NEWx', 'New Co xStock'), candidate(SEEDED, 'SEEDC', 'Seed Co (Coinbase Tokenized Stock)')],
      // SEEDED fails the guard → the seedRow path; NEW passes → the qualified path
      guard: new Map<string, GuardOutcome>([
        [NEW, pass],
        [SEEDED, { status: 'fatal', detail: 'x' }],
        [CORE, pass],
      ]),
      seeds: new Map([
        [SEEDED, seed(SEEDED, 'SEEDC', 'Seed Co (Coinbase Tokenized Stock)')],
        [SILENT_SEED, seed(SILENT_SEED, 'RSIL', 'Silent Co Tokenized Stock (Reality)')],
      ]),
      cores: [{ address: CORE, symbol: 'COREx', name: 'Core Co xStock', decimals: 18 }],
      market: new Map<string, MarketSignal>(),
      config: PIPELINE_CONFIG,
      categoryFor: bare,
      logoFor: () => '/api/token-logo',
      builtAt: '2026-01-01',
    })
    expect(Object.fromEntries(tokens.map((t) => [t.symbol, t.category]))).toEqual({
      NEWx: 'Stocks',
      SEEDC: 'Stocks',
      RSIL: 'Stocks',
      COREx: 'Stocks',
    })
  })
})

describe('the committed catalogs', () => {
  // The three families, written out again here (NOT imported from category.ts): this is the owner's spec checked against the files.
  const isNamedStock = (name: string) => / xStock$|\(Coinbase Tokenized Stoc| Tokenized Stock \(Reality\)$/.test(name)

  it('on all three chains: every tokenized stock is "Stocks", nothing else is, and the resolver agrees', () => {
    for (const [chainId, catalog] of [[1, mainnet], [8453, base], [42161, arbitrum]] as const) {
      const rows = catalog.tokens as Array<{ address: string; symbol: string; name: string; category: string }>
      const named = rows.filter((t) => isNamedStock(t.name))
      // No exact count: the weekly catalog refresh adds and removes rows. Base and Arbitrum list stocks today.
      if (chainId !== 1) expect(named.length, `chain ${chainId}`).toBeGreaterThan(0)
      expect(rows.filter((t) => t.category === 'Stocks').map((t) => t.symbol), `chain ${chainId}`).toEqual(named.map((t) => t.symbol))
      for (const t of named) expect(bare(chainId, t.address, t.symbol, t.name), t.name).toBe('Stocks')
    }
  })
})
