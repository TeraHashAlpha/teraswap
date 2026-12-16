/**
 * Unit tests for src/lib/keeper-health-monitor.ts — [Auditor M2 / PR #497] chain-aware keeper
 * monitoring (gas balance + overdue-DCA-fill liveness), one rule iterated over KEEPER_CHAINS.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ── Mocks ────────────────────────────────────────────────

const mockGetBalance = vi.fn()
const mockGetPublicClientForChain = vi.fn((_chainId?: number) => ({ getBalance: mockGetBalance }))

vi.mock('./chains/clients', () => ({
  getPublicClientForChain: (chainId: number) => mockGetPublicClientForChain(chainId),
}))

const mockIsChainActive = vi.fn()

vi.mock('./chains/activation', () => ({
  isChainActive: (chainId: number) => mockIsChainActive(chainId),
}))

function makeSupabaseStub(rows: unknown[] | null, error: unknown = null) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            in: () => Promise.resolve({ data: rows, error }),
          }),
        }),
      }),
    }),
  }
}

const mockGetSupabase = vi.fn(() => makeSupabaseStub([]))

vi.mock('@/lib/supabase', () => ({
  getSupabase: () => mockGetSupabase(),
}))

const mockEmitTransitionAlert = vi.fn().mockResolvedValue(undefined)

vi.mock('./alert-wrapper', () => ({
  emitTransitionAlert: (...args: unknown[]) => mockEmitTransitionAlert(...args),
}))

import {
  KEEPER_CHAINS,
  checkKeeperChain,
  checkAllKeeperChains,
  alertOnKeeperTrouble,
  describeKeeperHealth,
  readKeeperPausedState,
  readAllKeeperPausedStates,
  type KeeperChainHealth,
} from './keeper-health-monitor'

const BASE_ENV = 'KEEPER_ADDRESS_BASE'
const ARBITRUM_ENV = 'KEEPER_ADDRESS_ARBITRUM'
const BASE_ADDR = '0x71f5AC191587AE132D966a719569b2468e0Aa2E5'
const ARBITRUM_ADDR = '0x5f47F6301ceD087D5e24FD15C7ff8fBF82CE39ab'

function ethToWei(eth: number): bigint {
  return BigInt(Math.round(eth * 1e18))
}

describe('keeper-health-monitor', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env[BASE_ENV]
    delete process.env[ARBITRUM_ENV]
    mockGetSupabase.mockReturnValue(makeSupabaseStub([]))
    mockIsChainActive.mockReturnValue(false)
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('the keeper table has exactly Base and Arbitrum, one rule shape each', () => {
    expect(KEEPER_CHAINS).toEqual([
      { chainId: 8453, envVar: 'KEEPER_ADDRESS_BASE' },
      { chainId: 42161, envVar: 'KEEPER_ADDRESS_ARBITRUM' },
    ])
  })

  // ── Pin: Base-only behaviour is byte-identical to today's workflow thresholds ──
  describe('Base-only (pin — matches the pre-existing 0.01 / 0.002 ETH convention)', () => {
    beforeEach(() => {
      process.env[BASE_ENV] = BASE_ADDR
      mockIsChainActive.mockImplementation((chainId: number) => chainId === 8453)
    })

    it('reports ok above the 0.01 ETH warning threshold', async () => {
      mockGetBalance.mockResolvedValueOnce(ethToWei(0.02))
      const result = await checkKeeperChain(KEEPER_CHAINS[0])
      expect(result).toEqual({
        chainId: 8453,
        monitored: true,
        gasStatus: 'ok',
        balanceEth: 0.02,
        overdueOrderCount: 0,
      })
    })

    it('reports warning between 0.002 and 0.01 ETH', async () => {
      mockGetBalance.mockResolvedValueOnce(ethToWei(0.005))
      const result = await checkKeeperChain(KEEPER_CHAINS[0])
      expect(result.gasStatus).toBe('warning')
    })

    it('reports critical below 0.002 ETH', async () => {
      mockGetBalance.mockResolvedValueOnce(ethToWei(0.001))
      const result = await checkKeeperChain(KEEPER_CHAINS[0])
      expect(result.gasStatus).toBe('critical')
    })

    it('Arbitrum is not-monitored when its env var is unset — full-table result', async () => {
      mockGetBalance.mockResolvedValueOnce(ethToWei(0.02))
      const results = await checkAllKeeperChains()
      expect(results).toEqual([
        { chainId: 8453, monitored: true, gasStatus: 'ok', balanceEth: 0.02, overdueOrderCount: 0 },
        { chainId: 42161, monitored: false },
      ])
    })
  })

  // ── Base + Arbitrum both healthy ─────────────────────────
  it('Base + Arbitrum both healthy → two monitored blocks, no alert', async () => {
    process.env[BASE_ENV] = BASE_ADDR
    process.env[ARBITRUM_ENV] = ARBITRUM_ADDR
    mockIsChainActive.mockReturnValue(true)
    mockGetBalance
      .mockResolvedValueOnce(ethToWei(0.02)) // Base
      .mockResolvedValueOnce(ethToWei(0.01)) // Arbitrum (above its 0.002 warning)

    const results = await checkAllKeeperChains()
    expect(results.every(r => r.monitored)).toBe(true)
    expect(results.map(r => r.gasStatus)).toEqual(['ok', 'ok'])

    await alertOnKeeperTrouble(results)
    expect(mockEmitTransitionAlert).not.toHaveBeenCalled()
  })

  // ── Arbitrum trouble → loud alert naming 42161 ──────────
  describe('Arbitrum keeper trouble', () => {
    beforeEach(() => {
      process.env[ARBITRUM_ENV] = ARBITRUM_ADDR
      mockIsChainActive.mockImplementation((chainId: number) => chainId === 42161)
    })

    it('balance 0 → critical + loud alert naming chain 42161', async () => {
      mockGetBalance.mockResolvedValueOnce(0n)
      const results = await checkAllKeeperChains()
      const arb = results.find(r => r.chainId === 42161)!
      expect(arb.gasStatus).toBe('critical')

      await alertOnKeeperTrouble(results)
      expect(mockEmitTransitionAlert).toHaveBeenCalledWith(
        'keeper-gas-42161',
        'active',
        'disabled',
        expect.stringContaining('42161'),
      )
    })

    it('RPC unreachable → loud alert naming chain 42161', async () => {
      mockGetBalance.mockRejectedValueOnce(new Error('RPC timeout'))
      const results = await checkAllKeeperChains()
      const arb = results.find(r => r.chainId === 42161)!
      expect(arb.gasStatus).toBe('rpc-unreachable')

      await alertOnKeeperTrouble(results)
      expect(mockEmitTransitionAlert).toHaveBeenCalledWith(
        'keeper-gas-42161',
        'active',
        'disabled',
        expect.stringContaining('42161'),
      )
    })

    it('overdue DCA fills → loud alert naming chain 42161 with the count', async () => {
      mockGetBalance.mockResolvedValueOnce(ethToWei(0.01)) // healthy gas
      const now = Date.now()
      const overdueRow = {
        // Schedule started well in the past, no fill ever recorded, 1h interval →
        // next-buy was due long ago, well past the 2-poll-interval (120s) grace.
        created_at: new Date(now - 3 * 3600_000).toISOString(),
        dca_last_exec: null,
        dca_interval: 3600, // seconds
      }
      mockGetSupabase.mockReturnValue(makeSupabaseStub([overdueRow]))

      const results = await checkAllKeeperChains()
      const arb = results.find(r => r.chainId === 42161)!
      expect(arb.overdueOrderCount).toBe(1)

      await alertOnKeeperTrouble(results)
      expect(mockEmitTransitionAlert).toHaveBeenCalledWith(
        'keeper-overdue-42161',
        'active',
        'degraded',
        expect.stringContaining('chain 42161 count=1'),
      )
    })

    it('a fill within the last poll window is NOT overdue', async () => {
      mockGetBalance.mockResolvedValueOnce(ethToWei(0.01))
      const now = Date.now()
      const freshRow = {
        created_at: new Date(now - 3 * 3600_000).toISOString(),
        // [goal 180] the column the keeper writes at every fill; executed_at is written only when the order completes
        dca_last_exec: new Date(now - 5_000).toISOString(), // fill 5s ago
        dca_interval: 3600,
      }
      mockGetSupabase.mockReturnValue(makeSupabaseStub([freshRow]))

      const results = await checkAllKeeperChains()
      const arb = results.find(r => r.chainId === 42161)!
      expect(arb.overdueOrderCount).toBe(0)

      await alertOnKeeperTrouble(results)
      expect(mockEmitTransitionAlert).not.toHaveBeenCalled()
    })
  })

  // ── Arbitrum var unset → explicit "not monitored", never silent ──
  it('Arbitrum var unset → not monitored, and never touches RPC or Supabase for it', async () => {
    process.env[BASE_ENV] = BASE_ADDR
    mockIsChainActive.mockImplementation((chainId: number) => chainId === 8453)
    mockGetBalance.mockResolvedValueOnce(ethToWei(0.02))

    const results = await checkAllKeeperChains()
    const arb = results.find(r => r.chainId === 42161)!
    expect(arb).toEqual({ chainId: 42161, monitored: false })
    expect(mockGetBalance).toHaveBeenCalledTimes(1) // Base only — Arbitrum never queried
  })

  it('Arbitrum unset when active on-chain still reports not-monitored (env var gates too)', async () => {
    mockIsChainActive.mockReturnValue(true) // chain active, but no env var set
    const results = await checkAllKeeperChains()
    const arb = results.find(r => r.chainId === 42161)!
    expect(arb.monitored).toBe(false)
  })

  // ── describeKeeperHealth — the exact reporting-line convention ──
  describe('describeKeeperHealth', () => {
    it('renders "not monitored" verbatim for an unmonitored chain', () => {
      const health: KeeperChainHealth = { chainId: 42161, monitored: false }
      expect(describeKeeperHealth(health)).toBe('42161: not monitored')
    })

    it('renders gas status + balance for a healthy monitored chain', () => {
      const health: KeeperChainHealth = {
        chainId: 8453,
        monitored: true,
        gasStatus: 'ok',
        balanceEth: 0.05,
        overdueOrderCount: 0,
      }
      expect(describeKeeperHealth(health)).toBe('8453: ok (0.05 ETH)')
    })

    it('appends the overdue-fill count when present', () => {
      const health: KeeperChainHealth = {
        chainId: 42161,
        monitored: true,
        gasStatus: 'ok',
        balanceEth: 0.01,
        overdueOrderCount: 2,
      }
      expect(describeKeeperHealth(health)).toBe('42161: ok (0.01 ETH), 2 overdue fill(s)')
    })

    it('renders rpc-unreachable without a balance figure', () => {
      const health: KeeperChainHealth = {
        chainId: 42161,
        monitored: true,
        gasStatus: 'rpc-unreachable',
        overdueOrderCount: 0,
      }
      expect(describeKeeperHealth(health)).toBe('42161: rpc-unreachable')
    })
  })

  // ── Never-throw guarantees ────────────────────────────────
  it('a Supabase error yields overdueOrderCount 0 rather than throwing', async () => {
    process.env[BASE_ENV] = BASE_ADDR
    mockIsChainActive.mockReturnValue(true)
    mockGetBalance.mockResolvedValueOnce(ethToWei(0.02))
    mockGetSupabase.mockReturnValue(makeSupabaseStub(null, { message: 'boom' }))

    const result = await checkKeeperChain(KEEPER_CHAINS[0])
    expect(result.overdueOrderCount).toBe(0)
  })

  it('a missing Supabase client yields overdueOrderCount 0 rather than throwing', async () => {
    process.env[BASE_ENV] = BASE_ADDR
    mockIsChainActive.mockReturnValue(true)
    mockGetBalance.mockResolvedValueOnce(ethToWei(0.02))
    mockGetSupabase.mockReturnValue(null as unknown as ReturnType<typeof makeSupabaseStub>)

    const result = await checkKeeperChain(KEEPER_CHAINS[0])
    expect(result.overdueOrderCount).toBe(0)
  })

  it('alertOnKeeperTrouble never throws even when emitTransitionAlert rejects', async () => {
    mockEmitTransitionAlert.mockRejectedValueOnce(new Error('telegram down'))
    const health: KeeperChainHealth[] = [
      { chainId: 42161, monitored: true, gasStatus: 'critical', balanceEth: 0, overdueOrderCount: 0 },
    ]
    await expect(alertOnKeeperTrouble(health)).resolves.toBeUndefined()
  })
})

// ── [fix/executor-alert-masking-rpc-auth] INC-2026-10-30-001 — the keeper's self-reported pause ──
// The keeper writes keeper_runtime_config.paused ('rpc-auth') when its RPC provider rejects its key;
// the monitor tick reads it back and alerts, because nothing off the keeper host could see the
// ~20 h outage.

function makeRuntimeConfigStub(row: unknown, error: unknown = null) {
  return {
    from: (table: string) =>
      table === 'keeper_runtime_config'
        ? { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: row, error }) }) }) }
        : makeSupabaseStub([]).from(),
  }
}
const PAUSED_ROW = { paused: 'rpc-auth', paused_since: '2026-10-30T15:00:00.000Z' }

describe('keeper paused state (keeper_runtime_config.paused)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env[BASE_ENV]
    delete process.env[ARBITRUM_ENV]
    mockIsChainActive.mockReturnValue(false)
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    vi.restoreAllMocks()
  })

  it('a monitored chain whose keeper reports rpc-auth carries paused + pausedSince', async () => {
    process.env[BASE_ENV] = BASE_ADDR
    mockIsChainActive.mockImplementation((chainId: number) => chainId === 8453)
    mockGetBalance.mockResolvedValueOnce(ethToWei(0.02))
    mockGetSupabase.mockReturnValue(makeRuntimeConfigStub(PAUSED_ROW) as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await checkKeeperChain(KEEPER_CHAINS[0])).toEqual({
      chainId: 8453,
      monitored: true,
      gasStatus: 'ok',
      balanceEth: 0.02,
      overdueOrderCount: 0,
      paused: 'rpc-auth',
      pausedSince: '2026-10-30T15:00:00.000Z',
    })
  })

  it('an ACTIVE chain without a keeper address still surfaces the pause (never silent); an inactive one is not read', async () => {
    mockIsChainActive.mockImplementation((chainId: number) => chainId === 8453)
    mockGetSupabase.mockReturnValue(makeRuntimeConfigStub(PAUSED_ROW) as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await checkKeeperChain(KEEPER_CHAINS[0])).toEqual({
      chainId: 8453,
      monitored: false,
      paused: 'rpc-auth',
      pausedSince: '2026-10-30T15:00:00.000Z',
    })
    mockGetSupabase.mockClear()
    expect(await checkKeeperChain(KEEPER_CHAINS[1])).toEqual({ chainId: 42161, monitored: false })
    expect(mockGetSupabase).not.toHaveBeenCalled()
  })

  it('not paused / no row / migration not applied → no paused field; only an unexpected error is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockIsChainActive.mockReturnValue(true)
    for (const [row, error] of [
      [{ paused: null, paused_since: null }, null],
      [null, null],
      [null, { code: '42703', message: 'column keeper_runtime_config.paused does not exist' }],
    ] as const) {
      mockGetSupabase.mockReturnValue(makeRuntimeConfigStub(row, error) as unknown as ReturnType<typeof makeSupabaseStub>)
      expect(await checkKeeperChain(KEEPER_CHAINS[0])).toEqual({ chainId: 8453, monitored: false })
    }
    expect(warn).not.toHaveBeenCalled()
    mockGetSupabase.mockReturnValue(makeRuntimeConfigStub(null, { code: '57014', message: 'statement timeout' }) as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await readKeeperPausedState(8453)).toEqual({ chainId: 8453, readable: false, paused: null, pausedSince: null })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('alertOnKeeperTrouble: a paused keeper → keeper-paused-<chain> active→disabled, monitored or not', async () => {
    await alertOnKeeperTrouble([
      { chainId: 8453, monitored: false, paused: 'rpc-auth', pausedSince: '2026-10-30T15:00:00.000Z' },
      { chainId: 42161, monitored: true, gasStatus: 'ok', balanceEth: 0.01, overdueOrderCount: 0 },
    ])
    expect(mockEmitTransitionAlert).toHaveBeenCalledTimes(1)
    expect(mockEmitTransitionAlert).toHaveBeenCalledWith(
      'keeper-paused-8453',
      'active',
      'disabled',
      'keeper-paused: chain 8453 rpc-auth since 2026-10-30T15:00:00.000Z',
    )
  })

  it('describeKeeperHealth appends the pause to the reporting line', () => {
    const since = '2026-10-30T15:00:00.000Z'
    expect(describeKeeperHealth({ chainId: 8453, monitored: true, gasStatus: 'ok', balanceEth: 0.05, overdueOrderCount: 0, paused: 'rpc-auth', pausedSince: since }))
      .toBe(`8453: ok (0.05 ETH), PAUSED rpc-auth since ${since}`)
    expect(describeKeeperHealth({ chainId: 8453, monitored: false, paused: 'rpc-auth', pausedSince: since }))
      .toBe(`8453: not monitored, PAUSED rpc-auth since ${since}`)
  })

  it('readAllKeeperPausedStates covers every KEEPER_CHAINS row with active + readable', async () => {
    mockIsChainActive.mockImplementation((chainId: number) => chainId === 8453)
    mockGetSupabase.mockReturnValue(makeRuntimeConfigStub(PAUSED_ROW) as unknown as ReturnType<typeof makeSupabaseStub>)
    const all = await readAllKeeperPausedStates()
    expect(all.map((s) => [s.chainId, s.active, s.readable, s.paused])).toEqual([
      [8453, true, true, 'rpc-auth'],
      [42161, false, true, 'rpc-auth'],
    ])
  })
})

// ── [ADR-026] orders with INFRA misses in the last 24 h ──
// The keeper records last_infra_miss_at on every miss that was OURS (RPC auth/transport, paused,
// Supabase or /api/swap down, keeper gas) and never counts it against the order. This is the
// off-host READ of that trail for GET /api/monitor/keepers → the daily report.

import { countInfraMissOrders24h, INFRA_MISS_WINDOW_MS } from './keeper-health-monitor'

function makeInfraMissStub({ count = 0, unfunded = 0, error = null, runtimeRow = null }: { count?: number | null; unfunded?: number | null; error?: unknown; runtimeRow?: unknown } = {}) {
  const calls: Array<{ cols: unknown; opts: unknown; chainId: unknown; since: unknown; statuses: unknown; like?: unknown }> = []
  return {
    calls,
    from: (table: string) =>
      table === 'orders'
        ? {
            select: (cols: unknown, opts: unknown) => ({
              eq: (_c: string, chainId: unknown) => ({
                gte: (_col: string, since: unknown) => ({
                  // [A73 S-6] the count is restricted to LIVE orders (status in active / executing)
                  // [goal 180] read twice: the whole trail (awaited as is), then its unfunded part (`like`)
                  in: (_col2: string, statuses: unknown) => {
                    const call: (typeof calls)[number] = { cols, opts, chainId, since, statuses }
                    calls.push(call)
                    return {
                      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve({ count, error }).then(ok, bad),
                      like: (column: string, pattern: string) => {
                        call.like = [column, pattern]
                        return Promise.resolve({ count: error ? null : unfunded, error })
                      },
                    }
                  },
                }),
              }),
            }),
          }
        : { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: runtimeRow, error: null }) }) }) },
  }
}

describe('[ADR-026] countInfraMissOrders24h', () => {
  const NOW = Date.parse('2026-11-04T12:00:00.000Z')
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.restoreAllMocks())

  it('counts orders on the chain with last_infra_miss_at within the last 24 h (head count, read-only)', async () => {
    const stub = makeInfraMissStub({ count: 3 })
    mockGetSupabase.mockReturnValue(stub as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await countInfraMissOrders24h(8453, NOW)).toEqual({ count: 3, unfunded: 0, status: 'ok' })
    // [A73 S-6] only LIVE orders: a filled, cancelled, expired or failed order's old trail does not count
    // [goal 180] two head counts over the same trail: all of it, then the unfunded part
    const trail = { cols: 'id', opts: { count: 'exact', head: true }, chainId: 8453, since: new Date(NOW - INFRA_MISS_WINDOW_MS).toISOString(), statuses: ['active', 'executing'] }
    expect(stub.calls).toEqual([trail, { ...trail, like: ['last_infra_miss_reason', 'unfunded:%'] }])
    expect(INFRA_MISS_WINDOW_MS).toBe(24 * 60 * 60 * 1000)
  })

  // [A73 S-4] tri-state: a missing column (migration pending) is "missing" and quiet; a real query
  // error is "error" and warned — the report shows ℹ️ for the first and ⚠️ for the second.
  it('migration not applied (PostgREST names the column) → status missing, quietly; any other error → status error + one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockGetSupabase.mockReturnValue(makeInfraMissStub({ count: null, error: { code: 'PGRST204', message: "Could not find the 'last_infra_miss_at' column of 'orders' in the schema cache" } }) as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await countInfraMissOrders24h(8453, NOW)).toEqual({ count: null, unfunded: null, status: 'missing' })
    expect(warn).not.toHaveBeenCalled()
    mockGetSupabase.mockReturnValue(makeInfraMissStub({ count: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await countInfraMissOrders24h(8453, NOW)).toEqual({ count: null, unfunded: null, status: 'error' })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('no Supabase client, or a throwing client → status error, never throws', async () => {
    mockGetSupabase.mockReturnValue(null as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await countInfraMissOrders24h(8453, NOW)).toEqual({ count: null, unfunded: null, status: 'error' })
    mockGetSupabase.mockReturnValue({ from: () => { throw new Error('boom') } } as unknown as ReturnType<typeof makeSupabaseStub>)
    expect(await countInfraMissOrders24h(8453, NOW)).toEqual({ count: null, unfunded: null, status: 'error' })
  })

  it('readAllKeeperPausedStates carries infraMissOrders24h + infraMissStatus per chain (the route passes them through)', async () => {
    mockIsChainActive.mockImplementation((chainId: number) => chainId === 8453)
    mockGetSupabase.mockReturnValue(makeInfraMissStub({ count: 2, runtimeRow: null }) as unknown as ReturnType<typeof makeSupabaseStub>)
    const all = await readAllKeeperPausedStates()
    expect(all.map((s) => [s.chainId, s.active, s.readable, s.paused, s.infraMissOrders24h, s.infraMissStatus])).toEqual([
      [8453, true, true, null, 2, 'ok'],
      [42161, false, true, null, 2, 'ok'],
    ])
  })
})
