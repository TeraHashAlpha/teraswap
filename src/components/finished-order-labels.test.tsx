// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete R4, A115 S-4] v1: a DCA row the server could not confirm prints the owner's label
 * "Last known: N of M buys. Could not be refreshed." instead of the bare count, on every v1 surface that prints a DCA count:
 * DCAOrderCard (the DCA history card) and OrderDashboard (the Orders list). DCAPanel's active card (MissionControlCard) is covered
 * end to end by case 5 of `dca-finished-order.test.tsx` (beside the v2 DCA card; v1 code never names the v2 tree, isolation.test.ts).
 * The owner's words are pinned here, independently of the code.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const useOrderEngineMock = vi.fn()

vi.mock('@/hooks/useOrderEngine', () => ({ useOrderEngine: () => useOrderEngineMock() }))
vi.mock('wagmi', () => ({
  useSwitchChain: () => ({ switchChainAsync: vi.fn().mockResolvedValue(undefined) }),
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111' }),
  useChainId: () => 8453,
  useReadContract: vi.fn(() => ({ data: undefined, isLoading: false })),
}))
vi.mock('@/lib/sounds', () => ({ playTouchMP3: vi.fn(), playClick: vi.fn() }))
vi.mock('./ExecutionTimeline', () => ({ default: () => <div data-testid="execution-timeline" /> }))

import { renderWithProviders, screen } from '@/test-utils/render'
import OrderDashboard from './OrderDashboard'
import DCAOrderCard from './dca/DCAOrderCard'
import { OrderType, PriceCondition, type AutonomousOrder } from '@/lib/order-engine'

const LAST_KNOWN_1_OF_3 = 'Last known: 1 of 3 buys. Could not be refreshed.'

function dca(over: Partial<AutonomousOrder> = {}): AutonomousOrder {
  return {
    id: over.id ?? 'dca-1',
    orderHash: `0x${'5a17'.repeat(16)}`,
    order: {
      owner: '0x1111111111111111111111111111111111111111',
      tokenIn: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      tokenOut: '0x6C240DDA6b5c336DF09A4D011139beAAa1eA2Aa2',
      amountIn: 30_000_000n,
      minAmountOut: 0n,
      maxSlippageBps: 300,
      orderType: OrderType.DCA,
      condition: PriceCondition.ABOVE,
      targetPrice: 0n,
      priceFeed: '0x0000000000000000000000000000000000000000',
      expiry: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400),
      nonce: 7n,
      router: '0x6A000F20005980200259B80c5102003040001068',
      routerDataHash: `0x${'00'.repeat(32)}`,
      dcaInterval: 3600n,
      dcaTotal: 3n,
    },
    signature: '0xdead',
    status: 'active',
    orderType: OrderType.DCA,
    chainId: 8453,
    tokenInSymbol: 'USDC',
    tokenInDecimals: 6,
    tokenOutSymbol: 'ETHFI',
    tokenOutDecimals: 18,
    dcaExecuted: 1,
    dcaTotal: 3,
    createdAt: Date.now() - 3_600_000,
    executedAt: null,
    expiresAt: Date.now() + 7 * 86_400_000,
    error: null,
    amountOut: null,
    txHash: null,
    ...over,
  }
}

function engine(orders: AutonomousOrder[]) {
  const active = orders.filter((o) => o.status === 'active' || o.status === 'executing' || o.status === 'partially_filled')
  return {
    orders,
    activeOrders: active,
    historyOrders: orders.filter((o) => !active.includes(o)),
    cancelOrder: vi.fn(),
    cancelAllOrders: vi.fn(),
    removeOrder: vi.fn(),
    isLoading: false,
    latestEvent: null,
  }
}

beforeEach(() => { vi.clearAllMocks() })

describe('v1 DCAOrderCard (DCA history card)', () => {
  it('a copy the server could not confirm: the owner\'s label, not the bare count', () => {
    renderWithProviders(<DCAOrderCard order={dca({ status: 'expired', notRefreshed: true })} />)
    expect(screen.getByText(LAST_KNOWN_1_OF_3)).toBeInTheDocument()
    expect(screen.queryByText('1 of 3 buys')).toBeNull()
  })

  it('control: a confirmed copy prints the count as before', () => {
    renderWithProviders(<DCAOrderCard order={dca({ status: 'expired' })} />)
    expect(screen.getByText('1 of 3 buys')).toBeInTheDocument()
    expect(screen.queryByText(/Could not be refreshed/)).toBeNull()
  })
})

describe('v1 OrderDashboard (Orders list)', () => {
  it('a DCA copy the server could not confirm: the owner\'s label, not the bare count', () => {
    useOrderEngineMock.mockReturnValue(engine([dca({ notRefreshed: true })]))
    renderWithProviders(<OrderDashboard />)
    expect(screen.getByText(LAST_KNOWN_1_OF_3)).toBeInTheDocument()
    expect(screen.queryByText('1/3 fills')).toBeNull()
  })

  it('control: a confirmed DCA copy prints the count as before', () => {
    useOrderEngineMock.mockReturnValue(engine([dca()]))
    renderWithProviders(<OrderDashboard />)
    expect(screen.getByText('1/3 fills')).toBeInTheDocument()
    expect(screen.queryByText(/Could not be refreshed/)).toBeNull()
  })
})
