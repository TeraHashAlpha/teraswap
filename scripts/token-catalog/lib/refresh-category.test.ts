/**
 * [feat/token-selector-arrows-stocks] The weekly refresh writes tokenized stocks as 'Stocks' by itself.
 *
 * This runs the refresh's OWN entrypoint (build.ts run(), what `npm run tokens:sync` and the workflow execute), from the
 * source fetch to the catalog file on disk. Only I/O is replaced: the source lists, the guard's on-chain probes, the
 * trust-fixture write and the previous catalog. Nothing here picks a category; the pipeline does.
 * It runs inside a temporary directory (build.ts writes relative paths), and fetch throws.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const fx = vi.hoisted(() => {
  const row = (digit: string, symbol: string, name: string) => ({
    address: `0x${digit.repeat(40)}` as `0x${string}`,
    symbol,
    name,
    decimals: 18,
  })
  return {
    chainId: 42161,
    /** One new token per naming family, then a name that only looks like one. */
    fresh: [
      row('1', 'AAAx', 'Alpha xStock'),
      row('2', 'BBBC', 'Beta (Coinbase Tokenized Stock)'),
      row('3', 'RCCC', 'Gamma Tokenized Stock (Reality)'),
      row('4', 'XSF', 'xStocks Fan Token'),
    ],
    /** Already on the site as 'Other', the state a refresh that ran without the rule leaves behind (PR #745). */
    carried: row('5', 'DDDx', 'Delta xStock'),
    finished: { done: () => {}, failed: (_e: Error) => {} },
  }
})

const listed = () => [...fx.fresh, fx.carried]

vi.mock('./fetch-sources', () => ({
  makeFetchers: () => ({
    fetchers: (['coingecko', 'uniswap', 'oneinch'] as const).map(
      (source) => async () => ({ source, entries: listed().map((t) => ({ ...t, chainId: fx.chainId, source })) }),
    ),
    getCgSet: () => null,
  }),
  makeMarketFetcher: () => async () => ({ source: 'defillama', entries: [], market: new Map() }),
  makeVolumeFetcher: () => async () => ({ source: 'coingecko', entries: [], market: new Map() }),
  makeVolumeHistoryFetcher: () => async () => new Map(),
}))

vi.mock('./verdicts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./verdicts')>()),
  // every token the pipeline asks about reads clean on-chain, so the real guard passes it
  collectVerdicts: async (tokens: Array<{ chainId: number; address: string; symbol: string; decimals?: number }>) =>
    tokens.map((t) => ({
      chainId: t.chainId,
      address: t.address,
      symbol: t.symbol,
      inTrustedList: true,
      hasBytecode: true,
      transferable: true,
      onchainSymbol: t.symbol,
      decimals: t.decimals ?? 18,
    })),
  writeTrustFixture: () => {
    fx.finished.done() // the last thing run() does
    return { file: 'not-written', count: 0 }
  },
}))

vi.mock('@/lib/chains/token-catalog.generated', () => ({
  GENERATED_TOKEN_CATALOG: {
    1: [],
    8453: [],
    42161: [
      {
        ...fx.carried,
        category: 'Other',
        logoURI: '/api/token-logo',
        verified: true,
        sources: ['coingecko', 'uniswap', 'oneinch'],
      },
    ],
  },
}))

vi.mock('../seed-baseline.json', () => ({ default: {} }))

describe('tokens:sync writes the tokenized-stock category itself', () => {
  const buildEntry = resolve(__dirname, '../build.ts')
  const realCwd = process.cwd()
  const realArgv1 = process.argv[1]
  let dir = ''
  let rows: Array<{ address: string; symbol: string; name: string; category: string; verified: boolean }> = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tokens-sync-category-'))
    process.chdir(dir)
    process.argv[1] = buildEntry // build.ts runs only when it is the entrypoint
    vi.stubEnv('TOKENS_SYNC_CHAINS', String(fx.chainId))
    vi.stubEnv('TOKENS_SYNC_REPORT_DIR', 'report')
    vi.stubGlobal('fetch', () => {
      throw new Error('this test is offline')
    })
    const logs: string[] = []
    vi.spyOn(console, 'error').mockImplementation((m: unknown) => void logs.push(String(m)))
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      fx.finished.failed(new Error(`tokens:sync exited ${code}\n${logs.join('\n')}`))
    }) as typeof process.exit)
    const run = new Promise<void>((done, failed) => {
      fx.finished = { done: () => done(), failed }
    })
    await import('../build')
    expect(logs[0], 'run() did not start on import').toContain('scoped run: chain(s) 42161')
    await run
    const file = join(dir, 'src', 'config', 'generated', `token-catalog.${fx.chainId}.json`)
    rows = JSON.parse(readFileSync(file, 'utf8')).tokens
  })

  afterAll(() => {
    process.chdir(realCwd)
    process.argv[1] = realArgv1
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const written = (symbol: string) => rows.find((t) => t.symbol === symbol)

  it('a new row of each naming family is written as "Stocks"; a look-alike is not', () => {
    const got = fx.fresh.map((t) => [t.symbol, written(t.symbol)?.category, written(t.symbol)?.verified])
    expect(got).toEqual([
      ['AAAx', 'Stocks', true],
      ['BBBC', 'Stocks', true],
      ['RCCC', 'Stocks', true],
      ['XSF', 'Other', true],
    ])
  })

  it('a stock already on the site as "Other" is written back as "Stocks"', () => {
    expect(written(fx.carried.symbol)?.category).toBe('Stocks')
  })

  it('in the whole written file, "Stocks" is exactly the rows the three name patterns name', () => {
    const isNamedStock = (name: string) => / xStock$|\(Coinbase Tokenized Stoc| Tokenized Stock \(Reality\)$/.test(name)
    expect(rows.filter((t) => t.category === 'Stocks').map((t) => t.symbol)).toEqual(
      rows.filter((t) => isNamedStock(t.name)).map((t) => t.symbol),
    )
    expect(rows.filter((t) => t.category === 'Stocks')).toHaveLength(4)
  })
})
