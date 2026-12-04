// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete] The owner's finished DCA (USDC to ETHFI on Base, 3 buys, 2026-11-16), on the screens the
 * owner used: v1's DCAPanel and v2's DcaCard, each with its REAL useOrderEngine, the REAL order routes over a fake PostgREST holding
 * the owner's rows (`src/test-utils/finished-dca-fixture.ts`), and the browser's stale copy planted in `teraswap_orders_v4`.
 * The B6a harness (`dca-harness.tsx`) answers everything the create form reads; nothing of the order list is mocked. The on-chain
 * receipt decoder is the one mocked boundary (as in dca-positions.test.tsx): it returns one fill per fill it is given, so the
 * receipt's status and fill count are exactly what the row's data path handed it.
 *
 * Owner answers 2026-12-04 (docs/feedback/fix-dca-finished-order-shown-incomplete.md): Cancel on a finished order says
 * "Nothing to cancel" + the status sentence + "Nothing was signed or sent."; a row the server could not confirm says
 * "Last known: N of M buys. Could not be refreshed."
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'
import { BASE, h, onchainInfo, resetHarness } from './dca-harness'

// Published Anvil/Hardhat default account #0 (value-allowlisted in .gitleaks.toml): NOT a secret.
const KEY_A = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const A = KEY_A.address

const w = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', '0x686b4f812291F4De238E59ED00BA6dD6129e60a0')
  vi.stubEnv('SUPABASE_URL', 'https://stub.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-stub')
  return {
    readPrompt: 'refuse' as 'sign' | 'refuse',
    net: { offline: false, seen: [] as import('@/test-utils/finished-dca-fixture').SeenRequest[] },
    db: null as unknown as ReturnType<typeof import('@/test-utils/finished-dca-fixture').makeFinishedDcaDb>,
    sign: null as unknown as ReturnType<typeof vi.fn<(args: Record<string, unknown>) => Promise<string>>>,
    write: null as unknown as ReturnType<typeof vi.fn<(args: Record<string, unknown>) => Promise<string>>>,
    // [R2] What the order's executor says (cancelledOrders[hash]) behind getPublicClientForChain(...).multicall, the browser's /api/rpc.
    chain: { cancelled: new Set<string>(), mode: 'ok' as 'ok' | 'fail', reads: 0 },
  }
})
vi.mock('@/lib/chains/clients', async (orig) => {
  const actual = await orig<typeof import('@/lib/chains/clients')>()
  return {
    ...actual,
    getPublicClientForChain: (chainId?: number) => ({
      ...actual.getPublicClientForChain(chainId),
      multicall: async ({ contracts }: { contracts: Array<{ functionName: string; args: readonly unknown[] }> }) => {
        w.chain.reads += 1
        if (w.chain.mode === 'fail') throw new Error('HTTP request failed')
        return contracts.map((c) =>
          c.functionName === 'cancelledOrders'
            ? { status: 'success', result: w.chain.cancelled.has(String(c.args[0])) }
            : { status: 'failure', error: new Error(`unexpected ${c.functionName}`) },
        )
      },
    }),
  }
})

vi.mock('wagmi', async () => {
  const { h } = await import('./dca-harness')
  const actual = await vi.importActual<typeof import('wagmi')>('wagmi')
  return {
    ...actual,
    useAccount: () => h.account,
    useChainId: () => 8453,
    useSwitchChain: () => ({ switchChain: h.switchChain, switchChainAsync: vi.fn() }),
    useSignTypedData: () => ({ signTypedDataAsync: (args: Record<string, unknown>) => w.sign(args) }),
    useWriteContract: () => ({ writeContractAsync: (args: Record<string, unknown>) => w.write(args) }),
    useReadContract: () => ({ data: 7n, isLoading: false, refetch: async () => ({ data: 7n }) }),
  }
})
vi.mock('@rainbow-me/rainbowkit', async () => {
  const { h } = await import('./dca-harness')
  return { ConnectButton: () => <button data-testid="rk-connect">Connect</button>, useConnectModal: () => ({ openConnectModal: h.openConnectModal }) }
})
vi.mock('@/hooks/useOrderApproval', async () => {
  const { h } = await import('./dca-harness')
  return { useOrderApproval: () => h.approval }
})
vi.mock('@/hooks/useTokenBalances', async () => {
  const { h } = await import('./dca-harness')
  return { useTokenBalances: () => ({ balances: h.balances }) }
})
vi.mock('@/hooks/useTokenBalance', async () => {
  const { h } = await import('./dca-harness')
  return { useTokenBalance: () => h.direct }
})
vi.mock('@/hooks/useChainlinkPrice', async () => {
  const { h } = await import('./dca-harness')
  return { useChainlinkPrice: () => h.oracle }
})
vi.mock('@/hooks/useDepegCheck', async () => {
  const { h } = await import('./dca-harness')
  return { useDepegCheck: () => h.depeg }
})
vi.mock('@/components/dca/pair-floor-info', async () => {
  const { h } = await import('./dca-harness')
  const actual = await vi.importActual<typeof import('@/components/dca/pair-floor-info')>('@/components/dca/pair-floor-info')
  return { ...actual, fetchPairFloorInfo: async () => h.floor }
})
vi.mock('@/lib/order-engine/check-route', () => ({ checkRoute: async () => ({ routable: true }) }))
vi.mock('@/lib/defillama-client', () => ({ fetchDefiLlamaPriceViaApi: async () => null }))
vi.mock('@/lib/sounds', async () => {
  const { h } = await import('./dca-harness')
  return { ...h.sounds }
})
vi.mock('@/lib/analytics-tracker', () => ({ trackTrade: () => {} }))
vi.mock('@/hooks/useOrderNotifications', () => ({ useOrderNotifications: () => {} }))
vi.mock('@/components/ToastProvider', async () => {
  const { h } = await import('./dca-harness')
  return { useToast: () => ({ toast: h.toast, dismiss: () => {} }) }
})
vi.mock('../shell/toasts', async () => {
  const { h } = await import('./dca-harness')
  return { useV2Toast: () => ({ toast: h.toast, dismiss: () => {}, update: () => {} }) }
})
vi.mock('@/components/TokenSelector', () => ({ default: ({ selected }: { selected: { symbol: string } | null }) => <button type="button">{selected?.symbol ?? 'Select'}</button> }))
vi.mock('../modals/TokenSheet', () => ({ TokenSheet: () => null }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => w.db.client }))
vi.mock('@/lib/kv-rate-limiter', async () => ({
  ...(await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')),
  checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: Date.now() + 60_000 }),
}))
// The receipt's on-chain decoder: one decoded fill per fill handed to it (amounts are not what these tests read).
vi.mock('@/lib/dca/settlement-receipt', async (orig) => {
  const actual = await orig<typeof import('@/lib/dca/settlement-receipt')>()
  return {
    ...actual,
    buildSettlementReceipt: async (p: Parameters<typeof actual.buildSettlementReceipt>[0]) => ({
      orderHash: p.orderHash, status: p.status, chainId: p.chainId,
      tokenInSymbol: p.tokenInSymbol, tokenOutSymbol: p.tokenOutSymbol, tokenInDecimals: p.tokenInDecimals, tokenOutDecimals: p.tokenOutDecimals,
      networkCostLabel: 'Paid by the executor (L2 gas + L1 data fee)',
      totals: { totalInvestedRaw: '30000000', totalReceivedRaw: '3000000000000000000', avgPrice: 10, totalProtocolFeeRaw: '0', totalNetworkCostWeiRaw: '0', totalAggregationValueRaw: null },
      estimate: { maxSlippageBps: 300, realizedFeeBps: 0 },
      fills: p.fills.map((f) => ({
        executionNumber: f.executionNumber, txHash: f.txHash, txUrl: `https://basescan.org/tx/${f.txHash}`,
        timestamp: f.createdAt ? Date.parse(f.createdAt) : null, amountInRaw: '10000000', amountOutRaw: '1000000000000000000',
        effectivePrice: 10, protocolFeeRaw: '0', networkCostWeiRaw: '0', nextBestOutRaw: null, nextBestSource: null, aggregationValueRaw: null,
      })),
    }),
  }
})

import DCAPanel from '@/components/DCAPanel'
import { DcaCard } from './DcaCard'
import { flushOrderWrites, saveOrders } from '@/hooks/useOrderEngine'
import { initSecureStorage } from '@/lib/secure-storage'
import { _readAuthInternal } from '@/lib/order-engine/read-auth'
import { GET as LIST } from '@/app/api/orders/route'
import { GET as BY_ID, PATCH } from '@/app/api/orders/[id]/route'
import { GET as EXECUTIONS } from '@/app/api/orders/[id]/executions/route'
import { localCopy, localIdOf, makeFinishedDcaDb, routeFetch, type OrderSpec } from '@/test-utils/finished-dca-fixture'

vi.setConfig({ testTimeout: 60_000 })
const until = (check: () => void) => waitFor(check, { timeout: 15_000, interval: 20 })

const OWNERS_ORDER: OrderSpec = {
  id: '6f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d',
  hash: `0x${'5a17'.repeat(16)}`,
  owner: A,
  server: { status: 'executed', executed: 3 },
  local: { status: 'active', executed: 1 },
}
/** The owner's answers, 2026-12-04: copy pinned here, independently of the code that prints it. */
const NOTHING_TO_CANCEL = { type: 'info', title: 'Nothing to cancel', description: 'This order had already completed. Nothing was signed or sent.' }
const LAST_KNOWN_1_OF_3 = 'Last known: 1 of 3 buys. Could not be refreshed.'

type Tree = 'v1' | 'v2'
function mount(tree: Tree) {
  return tree === 'v1' ? render(<DCAPanel chainId={BASE} />) : render(<DcaCard chainId={BASE} />)
}
function openPositions(tree: Tree) {
  const tab = tree === 'v1' ? screen.getByRole('button', { name: /^Positions/ }) : screen.getByRole('tab', { name: /^Positions/ })
  fireEvent.click(tab)
}
/** The order's row (v1: its card; v2: `dca-order-row`), found by the pair it prints. */
// [round 3, A115b R2-1] v2: by either of the order's ids. The copy has its own id (localIdOf) until a read sees its row, then the row's.
const V2_ROW = `[data-order-id="${OWNERS_ORDER.id}"], [data-order-id="${localIdOf(OWNERS_ORDER)}"]`
function rowText(tree: Tree): string {
  if (tree === 'v2') {
    const rows = document.querySelectorAll(V2_ROW)
    if (rows.length > 1) throw new Error(`${rows.length} rows of the owner's order on screen`)
    return (rows[0] as HTMLElement | undefined)?.textContent ?? ''
  }
  const pair = screen.getAllByText((_, el) => !!el && /USDC/.test(el.textContent ?? '') && /ETHFI/.test(el.textContent ?? '') && /buys/.test(el.textContent ?? ''))
  return pair[pair.length - 1]?.textContent ?? ''
}
function cancelButton(tree: Tree): HTMLElement | null {
  return tree === 'v2' ? screen.queryByTestId('order-cancel') : screen.queryByRole('button', { name: 'Cancel' })
}
function cancelReviewOpen(tree: Tree): boolean {
  return tree === 'v2' ? !!document.querySelector('[data-sheet="dca-cancel"]') : !!screen.queryByRole('dialog', { name: 'Review order cancellation' })
}
async function openReceipt(): Promise<{ subtitle: string; fills: string }> {
  fireEvent.click(screen.getByRole('button', { name: 'View receipt' }))
  const table = await screen.findByTestId('settlement-fills-table', undefined, { timeout: 15_000 })
  const dialog = table.closest('[role="dialog"]') as HTMLElement
  const subtitle = within(dialog).getByText((_, el) => !!el && el.children.length === 0 && /USDC → ETHFI · /.test(el.textContent ?? '')).textContent ?? ''
  return { subtitle, fills: within(table).getByText(/^Fills \(\d+\)$/).textContent ?? '' }
}

async function plant(specs: OrderSpec[]) {
  w.db = makeFinishedDcaDb(specs)
  initSecureStorage(A)
  await saveOrders(specs.filter((s) => s.local).map(localCopy))
  await flushOrderWrites()
}

beforeEach(() => {
  resetHarness()
  h.account = { address: A, isConnected: true, chain: { id: BASE } }
  h.floor = onchainInfo()
  localStorage.clear()
  sessionStorage.clear()
  _readAuthInternal.reset()
  _readAuthInternal.clearSigner()
  w.readPrompt = 'refuse'
  w.net.offline = false
  w.net.seen = []
  w.chain.cancelled.clear()
  w.chain.mode = 'ok'
  w.chain.reads = 0
  w.write = vi.fn(async () => `0x${'ab'.repeat(32)}`)
  w.sign = vi.fn(async (args: Record<string, unknown>) => {
    if (w.readPrompt === 'refuse') throw new Error('User rejected the request')
    const { account: _account, ...typed } = args
    return KEY_A.signTypedData(typed as Parameters<typeof KEY_A.signTypedData>[0])
  })
  vi.stubGlobal('fetch', vi.fn(routeFetch({ LIST, BY_ID, PATCH, EXECUTIONS }, w.net)))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await flushOrderWrites()
})
afterAll(() => vi.unstubAllEnvs())

describe.each<Tree>(['v1', 'v2'])('%s DCA > Positions, the owner\'s order (no read signature in the session)', (tree) => {
  it('1. stale copy active 1 of 3, server executed 3 of 3: completed, 3 of 3, no Cancel; the receipt says Completed with 3 fills', async () => {
    await plant([OWNERS_ORDER])
    mount(tree)
    openPositions(tree)
    await until(() => expect(rowText(tree)).toContain('3 of 3 buys'))
    expect(rowText(tree)).toContain('Completed')
    expect(cancelButton(tree)).toBeNull()
    const receipt = await openReceipt()
    expect(receipt.subtitle).toContain('Completed')
    expect(receipt.fills).toBe('Fills (3)') // the row and its receipt agree: completed, 3 fills
    expect(w.write).not.toHaveBeenCalled()
  })

  it('2. the screen the owner saw after Cancel (copy cancelled, server executed 3 of 3): healed, the row and its receipt agree', async () => {
    await plant([{ ...OWNERS_ORDER, local: { status: 'cancelled', executed: 1 } }])
    mount(tree)
    openPositions(tree)
    await until(() => expect(rowText(tree)).toContain('3 of 3 buys'))
    expect(rowText(tree)).toContain('Completed')
    expect(rowText(tree)).not.toContain('Cancelled')
    const receipt = await openReceipt()
    expect(receipt.subtitle).toContain('Completed')
    expect(receipt.fills).toBe('Fills (3)')
  })

  it('4. Cancel pressed on a stale active copy (loaded while the server was out of reach): no review, zero signatures, zero transactions, "Nothing to cancel"', async () => {
    await plant([OWNERS_ORDER])
    w.net.offline = true
    mount(tree)
    openPositions(tree)
    await until(() => expect(rowText(tree)).toContain('1 of 3 buys'))
    await until(() => expect(cancelButton(tree)).not.toBeNull())
    w.net.offline = false
    const signaturesBefore = w.sign.mock.calls.length
    await act(async () => { fireEvent.click(cancelButton(tree)!) })
    await until(() => expect(rowText(tree)).toContain('3 of 3 buys'))
    expect(cancelReviewOpen(tree)).toBe(false)
    expect(w.sign.mock.calls.length - signaturesBefore).toBe(0)
    expect(w.write).not.toHaveBeenCalled()
    expect(h.toast).toHaveBeenCalledWith(NOTHING_TO_CANCEL)
    expect(cancelButton(tree)).toBeNull()
  })

  it('5. server unreachable: nothing invented or overwritten, and the count is labelled as the last known one', async () => {
    await plant([OWNERS_ORDER])
    w.net.offline = true
    mount(tree)
    openPositions(tree)
    await until(() => expect(rowText(tree)).toContain(LAST_KNOWN_1_OF_3))
    expect(rowText(tree)).not.toContain('Completed')
    expect(w.sign).not.toHaveBeenCalled()
    expect(w.write).not.toHaveBeenCalled()
  })
})

/**
 * [R2, A115 S-2] "Cancelled" is the chain's fact. The owner pressed Cancel on a live order and the wallet returned the transaction's
 * hash (the copy says cancelled, 1 of 3); the server row is still live (the keeper never writes `cancelled`). No read signature, as
 * the owner's session: the live row cannot be seen, so its count is the copy's, labelled (owner answer 2).
 */
describe.each<Tree>(['v1', 'v2'])('%s DCA > Positions, R2: a copy cancelled here against a live row', (tree) => {
  const CANCELLED_HERE: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'cancelled', executed: 1 } }

  it('cancel never mined (cancelledOrders false): the row is live, labelled, Cancel offered, and Cancel opens the review', async () => {
    await plant([CANCELLED_HERE])
    mount(tree)
    openPositions(tree)
    await until(() => expect(cancelButton(tree)).not.toBeNull())
    await until(() => expect(rowText(tree)).toContain(LAST_KNOWN_1_OF_3))
    expect(rowText(tree)).not.toContain('Cancelled')
    expect(w.chain.reads).toBe(1)
    await act(async () => { fireEvent.click(cancelButton(tree)!) })
    await until(() => expect(cancelReviewOpen(tree)).toBe(true)) // a live order can always be cancelled
    expect(w.write).not.toHaveBeenCalled() // the review only: nothing is sent before Confirm
  })

  it('cancel mined, row still live (cancelledOrders true): Cancelled, no Cancel, no second transaction', async () => {
    await plant([CANCELLED_HERE])
    w.chain.cancelled.add(CANCELLED_HERE.hash)
    mount(tree)
    openPositions(tree)
    await until(() => expect(w.chain.reads).toBe(1))
    await until(() => expect(rowText(tree)).toContain('Cancelled'))
    expect(rowText(tree)).toContain('1 of 3 buys')
    expect(cancelButton(tree)).toBeNull()
    expect(w.write).not.toHaveBeenCalled()
    // The only signature asked for is the read signature every load asks for (refused here): no cancel proof, no new prompt.
    expect(w.sign.mock.calls.map(([a]) => a.primaryType)).toEqual(['OrdersReadAccess'])
  })

  it('the chain read fails: the row is live, labelled as not refreshed, Cancel offered', async () => {
    await plant([CANCELLED_HERE])
    w.chain.mode = 'fail'
    mount(tree)
    openPositions(tree)
    await until(() => expect(cancelButton(tree)).not.toBeNull())
    await until(() => expect(rowText(tree)).toContain(LAST_KNOWN_1_OF_3))
    expect(rowText(tree)).not.toContain('Cancelled')
  })
})

/** [R5, A115 S-5] The clicked Cancel shows itself busy (disabled, aria-busy; no new text) while its pre-cancel check is in flight. */
describe.each<Tree>(['v1', 'v2'])('%s DCA > Positions, R5: Cancel is busy while its check is in flight', (tree) => {
  const LIVE: OrderSpec = { ...OWNERS_ORDER, server: { status: 'active', executed: 1 }, local: { status: 'active', executed: 1 } }

  it('busy until the server answers, a second click asks nothing more; then the review opens and nothing is busy', async () => {
    await plant([LIVE])
    mount(tree)
    openPositions(tree)
    await until(() => expect(cancelButton(tree)).not.toBeNull())
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const inner = globalThis.fetch
    let asked = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (new URL(String(input), 'http://localhost').searchParams.get('status')) {
        asked += 1
        await held
      }
      return inner(input, init)
    }))
    await act(async () => { fireEvent.click(cancelButton(tree)!) })
    await until(() => expect(cancelButton(tree)?.getAttribute('aria-busy')).toBe('true'))
    expect(cancelButton(tree)).toBeDisabled()
    expect(rowText(tree)).not.toMatch(/checking|loading|wait/i) // no new visible text
    await act(async () => { fireEvent.click(cancelButton(tree)!) })
    expect(asked).toBe(1)
    expect(cancelReviewOpen(tree)).toBe(false)
    await act(async () => { release() })
    await until(() => expect(cancelReviewOpen(tree)).toBe(true))
    expect(document.querySelectorAll('[aria-busy="true"]')).toHaveLength(0)
    expect(w.write).not.toHaveBeenCalled()
  })
})
