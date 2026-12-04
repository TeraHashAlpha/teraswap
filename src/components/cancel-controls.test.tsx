// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete] v1's Cancel controls outside DCA: LimitOrderPanel, ConditionalOrderPanel and
 * OrderDashboard, each over a mocked useOrderEngine (the hook itself is covered by useOrderEngine.finished-dca.test.ts).
 *   R5 (A115 S-5): while a pre-cancel check is in flight, the control that was clicked (its order's Cancel, or Cancel All) is
 *   disabled and aria-busy, the others are not, and no text is added.
 *   R6 (A115 S-8, M29 to M31): the engine's `order_already_finished` event shows "Nothing to cancel" and the owner's sentence, once.
 * The v1 DCA screen (DCAPanel) is covered end to end by `dca-finished-order.test.tsx`, beside the v2 DCA card.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const useOrderEngineMock = vi.fn()
const toastSpy = vi.fn()

vi.mock('@/hooks/useOrderEngine', () => ({ useOrderEngine: () => useOrderEngineMock() }))
vi.mock('wagmi', () => ({
  useSwitchChain: () => ({ switchChainAsync: vi.fn().mockResolvedValue(undefined) }),
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111' }),
  useChainId: () => 8453,
  useReadContract: vi.fn(() => ({ data: undefined, isLoading: false })),
}))
vi.mock('@rainbow-me/rainbowkit', () => ({
  useConnectModal: () => ({ openConnectModal: vi.fn() }),
  ConnectButton: () => <button data-testid="rk-connect">Connect</button>,
}))
vi.mock('@/lib/limit-order-api', () => ({
  fetchCurrentPrice: vi.fn().mockResolvedValue('0'),
  buildLimitOrderParams: vi.fn(),
  submitLimitOrder: vi.fn(),
  fetchLimitOrderStatus: vi.fn(),
}))
vi.mock('@/lib/price-monitor', () => ({ getTokenPriceUSD: vi.fn().mockResolvedValue(0) }))
vi.mock('@/lib/sounds', () => ({
  playSwapConfirmMP3: vi.fn(),
  playCancelOrderMP3: vi.fn(),
  playClick: vi.fn(),
  stopWaitingSound: vi.fn(),
  playTouchMP3: vi.fn(),
}))
vi.mock('@/components/TokenSelector', () => ({
  default: ({ selected }: { selected: { symbol?: string } | null }) => <div data-testid="token-selector">{selected?.symbol ?? 'Select'}</div>,
}))
vi.mock('@/components/BetaDisclaimer', () => ({ default: () => <div data-testid="beta-disclaimer" /> }))
vi.mock('@/components/ExecutionTimeline', () => ({ default: () => <div data-testid="execution-timeline" /> }))
vi.mock('./ExecutionTimeline', () => ({ default: () => <div data-testid="execution-timeline" /> }))
vi.mock('@/hooks/useOrderNotifications', () => ({ useOrderNotifications: vi.fn() }))
vi.mock('@/lib/analytics-tracker', () => ({ trackTrade: vi.fn() }))
vi.mock('@/hooks/useDepegCheck', () => ({ useDepegCheck: () => ({ mode: 'ok', divergence: 0, symbol: '', message: null }) }))
vi.mock('@/hooks/useOrderExecutions', () => ({ useOrderExecutions: () => ({ executions: [], loading: false, error: null }) }))
vi.mock('@/components/ToastProvider', async (orig) => ({
  ...(await orig<typeof import('@/components/ToastProvider')>()),
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn() }),
}))

import { renderWithProviders, fireEvent, screen } from '@/test-utils/render'
import LimitOrderPanel from './LimitOrderPanel'
import ConditionalOrderPanel from './ConditionalOrderPanel'
import OrderDashboard from './OrderDashboard'
import DCADashboard from './dca/DCADashboard'
import { OrderType, PriceCondition, type AutonomousOrder, type OrderEngineEvent } from '@/lib/order-engine'

function makeOrder(id: string, symbol: string, over: Partial<AutonomousOrder> = {}): AutonomousOrder {
  const orderType = over.orderType ?? OrderType.LIMIT
  return {
    id,
    orderHash: `0x${id.padEnd(64, '0')}`,
    order: {
      owner: '0x1111111111111111111111111111111111111111',
      tokenIn: '0x4200000000000000000000000000000000000006',
      tokenOut: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amountIn: 10n ** 18n,
      minAmountOut: 2_900_000_000n,
      orderType,
      condition: orderType === OrderType.STOP_LOSS ? PriceCondition.BELOW : PriceCondition.ABOVE,
      targetPrice: 300_000_000_000n,
      priceFeed: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70',
      expiry: BigInt(Math.floor(Date.now() / 1000) + 86_400),
      nonce: 0n,
      router: '0x6A000F20005980200259B80c5102003040001068',
      routerDataHash: `0x${'00'.repeat(32)}`,
      dcaInterval: 0n,
      dcaTotal: 1n,
    },
    signature: '0xdead',
    status: 'active',
    orderType,
    chainId: 8453,
    tokenInSymbol: symbol,
    tokenInDecimals: 18,
    tokenOutSymbol: 'USDC',
    tokenOutDecimals: 6,
    dcaExecuted: 0,
    dcaTotal: 1,
    createdAt: Date.now(),
    executedAt: null,
    expiresAt: Date.now() + 86_400_000,
    error: null,
    amountOut: null,
    txHash: null,
    ...over,
  }
}

const LIMIT_1 = makeOrder('l1', 'WETH')
const LIMIT_2 = makeOrder('l2', 'CBBTC')
const SL_1 = makeOrder('s1', 'WETH', { orderType: OrderType.STOP_LOSS })
const SL_2 = makeOrder('s2', 'CBBTC', { orderType: OrderType.STOP_LOSS })

function engine(orders: AutonomousOrder[], over: { cancelChecking?: string | null; latestEvent?: OrderEngineEvent | null } = {}) {
  return {
    orders,
    activeOrders: orders,
    historyOrders: [],
    limitOrders: orders.filter((o) => o.orderType === OrderType.LIMIT),
    stopLossOrders: orders.filter((o) => o.orderType === OrderType.STOP_LOSS),
    dcaOrders: [],
    latestEvent: over.latestEvent ?? null,
    isSubmitting: false,
    isLoading: false,
    currentNonce: 0n,
    createOrder: vi.fn(),
    cancelOrder: vi.fn(),
    cancelAllOrders: vi.fn(),
    removeOrder: vi.fn(),
    pendingCancel: null,
    confirmCancel: vi.fn(),
    clearPendingCancel: vi.fn(),
    cancelChecking: over.cancelChecking ?? null,
  }
}

const busy = (el: HTMLElement) => ({ busy: el.getAttribute('aria-busy') === 'true', disabled: (el as HTMLButtonElement).disabled })
const IDLE = { busy: false, disabled: false }
const BUSY = { busy: true, disabled: true }

beforeEach(() => { vi.clearAllMocks() })

describe('R5: the clicked control shows itself busy while its pre-cancel check is in flight', () => {
  it('LimitOrderPanel: the checked order\'s Cancel only, then Cancel All only', () => {
    useOrderEngineMock.mockReturnValue(engine([LIMIT_1, LIMIT_2], { cancelChecking: LIMIT_1.id }))
    const { rerender } = renderWithProviders(<LimitOrderPanel />)
    fireEvent.click(screen.getByRole('button', { name: /^Orders/ }))
    const [c1, c2] = screen.getAllByRole('button', { name: 'Cancel' })
    expect([busy(c1), busy(c2), busy(screen.getByRole('button', { name: 'Cancel All' }))]).toEqual([BUSY, IDLE, IDLE])
    useOrderEngineMock.mockReturnValue(engine([LIMIT_1, LIMIT_2], { cancelChecking: 'all' }))
    rerender(<LimitOrderPanel />)
    const [d1, d2] = screen.getAllByRole('button', { name: 'Cancel' })
    expect([busy(d1), busy(d2), busy(screen.getByRole('button', { name: 'Cancel All' }))]).toEqual([IDLE, IDLE, BUSY])
  })

  it('ConditionalOrderPanel: the checked order\'s Cancel only', () => {
    useOrderEngineMock.mockReturnValue(engine([SL_1, SL_2], { cancelChecking: SL_2.id }))
    renderWithProviders(<ConditionalOrderPanel />)
    fireEvent.click(screen.getByRole('button', { name: /^Orders/ }))
    const [c1, c2] = screen.getAllByRole('button', { name: 'Cancel' })
    expect([busy(c1), busy(c2)]).toEqual([IDLE, BUSY])
  })

  it('OrderDashboard: the checked order\'s Cancel Order only, then Cancel All only', () => {
    useOrderEngineMock.mockReturnValue(engine([LIMIT_1, LIMIT_2], { cancelChecking: LIMIT_2.id }))
    const { rerender } = renderWithProviders(<OrderDashboard />)
    fireEvent.click(screen.getByText(/CBBTC/).closest('button')!)
    expect(busy(screen.getByRole('button', { name: 'Cancel Order' }))).toEqual(BUSY)
    expect(busy(screen.getByRole('button', { name: /^Cancel All/ }))).toEqual(IDLE)
    fireEvent.click(screen.getByText(/CBBTC/).closest('button')!) // collapse
    fireEvent.click(screen.getByText(/WETH/).closest('button')!)
    expect(busy(screen.getByRole('button', { name: 'Cancel Order' }))).toEqual(IDLE)
    useOrderEngineMock.mockReturnValue(engine([LIMIT_1, LIMIT_2], { cancelChecking: 'all' }))
    rerender(<OrderDashboard />)
    expect(busy(screen.getByRole('button', { name: /^Cancel All/ }))).toEqual(BUSY)
    expect(busy(screen.getByRole('button', { name: 'Cancel Order' }))).toEqual(IDLE)
  })

  it('DCADashboard (DCAPanel > Positions): the checked position\'s Cancel only, then Cancel All only', () => {
    const D1 = makeOrder('d1', 'WETH', { orderType: OrderType.DCA, dcaTotal: 3, dcaExecuted: 1 })
    const D2 = makeOrder('d2', 'CBBTC', { orderType: OrderType.DCA, dcaTotal: 3, dcaExecuted: 1 })
    const props = { active: [D1, D2], history: [], onCancel: vi.fn(), onCancelAll: vi.fn(), onRemove: vi.fn(), connectedChainId: 8453 }
    const { rerender } = renderWithProviders(<DCADashboard {...props} cancelChecking={D2.id} />)
    const states = () => [...screen.getAllByRole('button', { name: 'Cancel' }).map(busy), busy(screen.getByRole('button', { name: 'Cancel All' }))]
    expect(states()).toEqual([IDLE, BUSY, IDLE])
    rerender(<DCADashboard {...props} cancelChecking="all" />)
    expect(states()).toEqual([IDLE, IDLE, BUSY])
  })

  it('no check in flight: nothing is busy (the controls are as before)', () => {
    useOrderEngineMock.mockReturnValue(engine([LIMIT_1, LIMIT_2]))
    renderWithProviders(<LimitOrderPanel />)
    fireEvent.click(screen.getByRole('button', { name: /^Orders/ }))
    expect(document.querySelectorAll('[aria-busy]')).toHaveLength(0)
    expect(screen.getAllByRole('button', { name: /^Cancel/ }).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true)
  })
})

describe('R6 (M29 to M31): Cancel on an order already finished says so, on every v1 surface with a Cancel', () => {
  const MESSAGE = 'This order had already completed. Nothing was signed or sent.'
  const finished = (orderId: string): OrderEngineEvent => ({ type: 'order_already_finished', orderId, message: MESSAGE })
  const NOTHING_TO_CANCEL = { type: 'info', title: 'Nothing to cancel', description: MESSAGE }

  it.each([
    ['LimitOrderPanel', () => <LimitOrderPanel />, [LIMIT_1]],
    ['ConditionalOrderPanel', () => <ConditionalOrderPanel />, [SL_1]],
    ['OrderDashboard', () => <OrderDashboard />, [LIMIT_1]],
  ] as const)('%s: "Nothing to cancel" with the owner\'s sentence, once (a re-render does not replay it)', (_name, ui, orders) => {
    useOrderEngineMock.mockReturnValue(engine([...orders], { latestEvent: finished(orders[0].id) }))
    const { rerender } = renderWithProviders(ui())
    expect(toastSpy.mock.calls).toEqual([[NOTHING_TO_CANCEL]])
    rerender(ui())
    expect(toastSpy).toHaveBeenCalledTimes(1)
  })

  it('control: any other event shows no "Nothing to cancel"', () => {
    useOrderEngineMock.mockReturnValue(engine([LIMIT_1], { latestEvent: { type: 'order_cancelled', orderId: LIMIT_1.id } }))
    renderWithProviders(<OrderDashboard />)
    expect(toastSpy.mock.calls.filter(([t]) => (t as { title?: string }).title === 'Nothing to cancel')).toEqual([])
  })
})
