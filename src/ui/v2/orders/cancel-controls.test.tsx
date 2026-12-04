// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete] v2's Cancel controls: the Orders tab (OrdersTab) and the DCA Positions list
 * (DcaOrdersList), over the fake engine (`../dca/dca-engine-fake`; the hook itself is covered by useOrderEngine.finished-dca.test.ts).
 *   R5 (A115 S-5): while a pre-cancel check is in flight, the control that was clicked (its order's Cancel, or Cancel All) is
 *   disabled and aria-busy, the others are not, and no text is added.
 *   R6 (A115 S-8, M33): Cancel on an order already finished says "Nothing to cancel" and the owner's sentence (a toast).
 * The v2 DCA card's single Cancel is covered end to end by `../dca/dca-finished-order.test.tsx`.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fake, resetFake } from '../dca/dca-engine-fake'
import { A1, A4, NOW, PRICES } from '../dca/positions-fixtures'

const v = vi.hoisted(() => ({ toast: [] as unknown[] }))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0xd44d00000000000000000000000000000000962d', isConnected: true }),
  useChainId: () => 8453,
  useReadContract: () => ({ data: [1n, 245_000_000_000n, 0n, 0n, 1n] }),
}))
vi.mock('@/hooks/useOrderEngine', async () => {
  const { useFakeOrderEngine } = await import('../dca/dca-engine-fake')
  return { useOrderEngine: useFakeOrderEngine }
})
vi.mock('@/hooks/useOrderExecutions', async () => {
  const { useOrderExecutionsFixture } = await import('../dca/positions-fixtures')
  return { useOrderExecutions: useOrderExecutionsFixture }
})
vi.mock('@/lib/sounds', () => ({ playTouchMP3: () => {}, playClick: () => {} }))
vi.mock('../shell/toasts', async () => ({
  ...(await vi.importActual<typeof import('../shell/toasts')>('../shell/toasts')),
  useV2Toast: () => ({ toast: (t: unknown) => { v.toast.push(t); return 'toast-id' }, dismiss: () => {}, update: () => {} }),
}))

import { OrdersTab } from './OrdersTab'
import { DcaOrdersList } from '../dca/DcaOrdersList'

const fetchMock = vi.fn(async (url: string) => {
  const { pathname } = new URL(url, 'http://localhost')
  if (pathname === '/api/portfolio/prices') return { ok: true, json: async () => ({ prices: PRICES }) } as Response
  if (/^\/api\/orders\/[^/]+\/executions/.test(pathname)) return { ok: true, json: async () => ({ executions: [], order: null }) } as Response
  throw new Error(`unexpected fetch ${url}`)
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  resetFake()
  v.toast = []
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const busy = (el: HTMLElement | null) => ({ busy: el?.getAttribute('aria-busy') === 'true', disabled: !!(el as HTMLButtonElement | null)?.disabled })
const IDLE = { busy: false, disabled: false }
const BUSY = { busy: true, disabled: true }
/** Expand one Orders row and return its Cancel Order button. */
function rowCancel(id: string): HTMLElement {
  const row = document.querySelector(`[data-testid="order-row"][data-order-id="${id}"]`) as HTMLElement
  const toggle = row.querySelector('[data-order-toggle]') as HTMLElement
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
  return row.querySelector('[data-testid="order-cancel"]') as HTMLElement
}

describe('R5: the clicked control shows itself busy while its pre-cancel check is in flight', () => {
  it('OrdersTab: the checked order\'s Cancel Order only, then Cancel All only', () => {
    fake.orders = [A1, A4]
    fake.cancelChecking = A4.id
    const { rerender } = render(<OrdersTab />)
    expect([busy(rowCancel(A1.id)), busy(rowCancel(A4.id)), busy(screen.getByTestId('orders-cancel-all'))]).toEqual([IDLE, BUSY, IDLE])
    fake.cancelChecking = 'all'
    rerender(<OrdersTab />)
    expect([busy(rowCancel(A1.id)), busy(rowCancel(A4.id)), busy(screen.getByTestId('orders-cancel-all'))]).toEqual([IDLE, IDLE, BUSY])
  })

  it('DcaOrdersList (Positions): the checked position\'s Cancel only, then Cancel All only', () => {
    const props = { active: [A1, A4], history: [], connectedChainId: 8453, onCancel: () => {}, onCancelAll: () => {}, onRemove: () => {}, onCreate: () => {} }
    const { rerender } = render(<DcaOrdersList {...props} cancelChecking={A1.id} />)
    const cancels = () => screen.getAllByTestId('order-cancel')
    expect([...cancels().map(busy), busy(screen.getByTestId('orders-cancel-all'))]).toEqual([BUSY, IDLE, IDLE])
    rerender(<DcaOrdersList {...props} cancelChecking="all" />)
    expect([...cancels().map(busy), busy(screen.getByTestId('orders-cancel-all'))]).toEqual([IDLE, IDLE, BUSY])
    rerender(<DcaOrdersList {...props} />)
    expect(document.querySelectorAll('[aria-busy]')).toHaveLength(0)
  })
})

describe('R6 (M33): Cancel on an order already finished says so on the Orders tab', () => {
  it('OrdersTab: Cancel Order on a finished order shows "Nothing to cancel" with the owner\'s sentence, once', async () => {
    fake.orders = [A1]
    fake.alreadyFinished = 'This order had already completed. Nothing was signed or sent.'
    render(<OrdersTab />)
    const cancel = rowCancel(A1.id)
    await act(async () => { fireEvent.click(cancel) })
    expect(v.toast).toEqual([{ type: 'info', title: 'Nothing to cancel', description: 'This order had already completed. Nothing was signed or sent.' }])
  })
})
