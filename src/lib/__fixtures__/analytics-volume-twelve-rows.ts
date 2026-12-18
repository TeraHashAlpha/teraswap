/**
 * [goal 183] The twelve latest `swaps` rows of the owner's read of 2026-12-18 (docs: 183-details.md), as the page and the
 * backfill script see them. The owner's values are the real ones (sold token, bought token, raw amount sold, stored
 * `amount_in_usd`, status, `verified_kind`, source). EVERYTHING ELSE IS MADE UP: the wallets, hashes, token addresses, the
 * amounts bought, the one stored `amount_out_usd` (row 3), and the prices of PRICES_USD (nothing here is a real quote).
 * The ids r1 to r12 are the rows' order in the owner's table, newest first.
 */

export const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' // gitleaks:allow — the repo's native-ETH placeholder, not a secret
export const WETH_MAINNET = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' // gitleaks:allow — public WETH ERC-20 address, not a secret
export const WETH_BASE = '0x4200000000000000000000000000000000000006' // gitleaks:allow — public WETH ERC-20 address, not a secret
export const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' // gitleaks:allow — public USDC ERC-20 address, not a secret
export const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7' // gitleaks:allow — public USDT ERC-20 address, not a secret
export const SKY = '0x56072c95faa701256059aa122697b133aded9279' // gitleaks:allow — public SKY ERC-20 address, not a secret
export const EURCV = '0x5f7827fdeb7c20b443265fc2f40845b715385ff2' // gitleaks:allow — public EURCV ERC-20 address, not a secret
export const UNI_BASE = '0xc3de830ea07524a0761646a6a4e4be0e114a3c83' // gitleaks:allow — public UNI ERC-20 address, not a secret
/** Made up: the token the owner's table shows as "0x5086...0c72" (first 6 and last 4 characters of its address). */
export const T5086 = '0x5086aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0c72' // gitleaks:allow — made-up token address for a test, not a secret

/** Made-up USD price of one whole token, by chain and lowercase address. */
export const PRICES_USD: Record<string, number> = {
  [`1:${WETH_MAINNET}`]: 1400,
  [`8453:${WETH_BASE}`]: 1400,
  [`8453:${UNI_BASE}`]: 6.5,
  [`1:${USDC}`]: 1,
  [`1:${USDT}`]: 1,
  [`1:${SKY}`]: 0.07,
  [`1:${EURCV}`]: 1.1,
  [`1:${T5086}`]: 2.5,
}

/** Decimals of every token above (the script reads them from the chain; the fixture's price function knows them). */
export const DECIMALS: Record<string, number> = {
  [WETH_MAINNET]: 18, [WETH_BASE]: 18, [UNI_BASE]: 18, [USDC]: 6, [USDT]: 6, [SKY]: 18, [EURCV]: 18, [T5086]: 18,
}

export const SYMBOLS: Record<string, string> = {
  [NATIVE]: 'ETH', [USDC]: 'USDC', [USDT]: 'USDT', [SKY]: 'SKY', [EURCV]: 'EURCV', [UNI_BASE]: 'UNI', [T5086]: '0x5086...0c72',
}

const WALLET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' // gitleaks:allow — made-up wallet for a test, not a secret

interface Spec {
  id: string
  at: string
  chain: number
  sold: string
  bought: string
  rawSold: string
  rawBought: string
  status: 'confirmed' | 'pending'
  usdIn: number | null
  usdOut?: number | null
  source: string
  kind: 'fee_collector' | null
}

const SPECS: Spec[] = [
  { id: 'r1', at: '2026-12-18T10:02:00.000Z', chain: 1, sold: USDC, bought: SKY, rawSold: '692807661', rawBought: '9700000000000000000000', status: 'pending', usdIn: null, source: 'velora', kind: null },
  { id: 'r2', at: '2026-12-18T09:53:00.000Z', chain: 1, sold: SKY, bought: T5086, rawSold: '15618951006835366823986', rawBought: '437000000000000000000', status: 'confirmed', usdIn: null, source: 'kyberswap', kind: 'fee_collector' },
  { id: 'r3', at: '2026-12-16T12:16:00.000Z', chain: 8453, sold: UNI_BASE, bought: NATIVE, rawSold: '1806217274955688211', rawBought: '4500000000000000', status: 'confirmed', usdIn: null, usdOut: 6.3, source: 'velora', kind: 'fee_collector' },
  { id: 'r4', at: '2026-12-16T12:15:00.000Z', chain: 8453, sold: NATIVE, bought: UNI_BASE, rawSold: '5000000000000000', rawBought: '1050000000000000000', status: 'confirmed', usdIn: 6.87, source: 'velora', kind: 'fee_collector' },
  { id: 'r5', at: '2026-12-12T20:42:00.000Z', chain: 1, sold: EURCV, bought: USDC, rawSold: '100000000000000000000', rawBought: '116000000', status: 'confirmed', usdIn: null, source: 'kyberswap', kind: 'fee_collector' },
  { id: 'r6', at: '2026-12-12T15:09:00.000Z', chain: 1, sold: NATIVE, bought: USDC, rawSold: '10000000000000000', rawBought: '14000000', status: 'pending', usdIn: null, source: 'kyberswap', kind: null },
  { id: 'r7', at: '2026-12-11T21:15:00.000Z', chain: 1, sold: NATIVE, bought: USDC, rawSold: '10000000000000000', rawBought: '14000000', status: 'pending', usdIn: null, source: 'velora', kind: null },
  { id: 'r8', at: '2026-12-11T21:09:00.000Z', chain: 1, sold: NATIVE, bought: USDC, rawSold: '10000000000000000', rawBought: '14000000', status: 'pending', usdIn: null, source: 'uniswapv3', kind: null },
  { id: 'r9', at: '2026-12-11T07:53:00.000Z', chain: 1, sold: USDC, bought: USDT, rawSold: '100000000', rawBought: '99990000', status: 'confirmed', usdIn: 99.98, source: 'velora', kind: 'fee_collector' },
  { id: 'r10', at: '2026-12-10T09:04:00.000Z', chain: 1, sold: T5086, bought: SKY, rawSold: '57449825963825288394', rawBought: '2000000000000000000000', status: 'confirmed', usdIn: null, source: 'kyberswap', kind: 'fee_collector' },
  { id: 'r11', at: '2026-12-08T10:16:00.000Z', chain: 1, sold: SKY, bought: USDC, rawSold: '1000000000000000000', rawBought: '70000', status: 'pending', usdIn: null, source: 'velora', kind: null },
  { id: 'r12', at: '2026-12-07T17:59:00.000Z', chain: 1, sold: NATIVE, bought: SKY, rawSold: '276700000000000000', rawBought: '5700000000000000000000', status: 'confirmed', usdIn: 402.41, source: 'uniswapv3', kind: 'fee_collector' },
]

function toRow(s: Spec): Record<string, unknown> {
  return {
    id: s.id,
    created_at: s.at,
    wallet: WALLET,
    tx_hash: `0x${s.id.padStart(64, '0')}`,
    chain_id: s.chain,
    status: s.status,
    source: s.source,
    token_in: s.sold,
    token_in_symbol: SYMBOLS[s.sold],
    token_out: s.bought,
    token_out_symbol: SYMBOLS[s.bought],
    amount_in: s.rawSold,
    amount_out: s.rawBought,
    amount_in_usd: s.usdIn,
    amount_out_usd: s.usdOut ?? null,
    fee_collected: s.kind === 'fee_collector',
    // The table's NOT NULL columns, at their usual values (made up).
    slippage: 0.5,
    mev_protected: false,
    is_gasless: false,
    gas_savings_usd: 0,
    verified_kind: s.kind,
    verified_at: s.kind === null ? null : s.at,
  }
}

/** The twelve rows, newest first, as the database holds them. */
export const TWELVE_ROWS: ReadonlyArray<Record<string, unknown>> = SPECS.map(toRow)

/** The rows the page reads: status confirmed. */
export const TWELVE_CONFIRMED: ReadonlyArray<Record<string, unknown>> = TWELVE_ROWS.filter((r) => r.status === 'confirmed')
