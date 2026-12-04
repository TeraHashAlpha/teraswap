// @vitest-environment jsdom
/**
 * [fix/dca-finished-order-shown-incomplete R4, A115 S-4] v2: a DCA row the server could not confirm prints the owner's label
 * "Last known: N of M buys. Could not be refreshed." instead of the bare count, on every v2 surface that prints a DCA count:
 * DcaHistoryRow (the DCA history row) and OrdersTab (the Orders list). DcaPositionCard (active DCA) is covered end to end by
 * `../dca/dca-finished-order.test.tsx` case 5. The owner's words are pinned here, independently of the code.
 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fake, resetFake } from '../dca/dca-engine-fake'
import { A1, H3, NOW, PRICES } from '../dca/positions-fixtures'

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
  useV2Toast: () => ({ toast: () => 'toast-id', dismiss: () => {}, update: () => {} }),
}))

import { OrdersTab } from './OrdersTab'
import { DcaHistoryRow } from '../dca/DcaOrdersList'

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
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const lastKnown = (n: number, m: number) => `Last known: ${n} of ${m} buys. Could not be refreshed.`

describe('v2 DcaHistoryRow (DCA history row)', () => {
  it('a copy the server could not confirm: the owner\'s label, not the bare count', () => {
    render(<DcaHistoryRow order={{ ...H3, notRefreshed: true }} />)
    expect(screen.getByTestId('order-progress').textContent).toBe(lastKnown(H3.dcaExecuted, H3.dcaTotal))
  })

  it('control: a confirmed copy prints the count as before', () => {
    render(<DcaHistoryRow order={H3} />)
    expect(screen.getByTestId('order-progress').textContent).toBe(`${H3.dcaExecuted} of ${H3.dcaTotal} buys`)
  })
})

describe('v2 OrdersTab (Orders list)', () => {
  it('a DCA copy the server could not confirm: the owner\'s label, not the bare count', () => {
    fake.orders = [{ ...A1, notRefreshed: true }]
    render(<OrdersTab />)
    expect(screen.getByText(lastKnown(A1.dcaExecuted, A1.dcaTotal))).toBeTruthy()
    expect(screen.queryByText(`${A1.dcaExecuted}/${A1.dcaTotal} fills`)).toBeNull()
  })

  it('control: a confirmed DCA copy prints the count as before', () => {
    fake.orders = [A1]
    render(<OrdersTab />)
    expect(screen.getByText(`${A1.dcaExecuted}/${A1.dcaTotal} fills`)).toBeTruthy()
    expect(screen.queryByText(/Could not be refreshed/)).toBeNull()
  })
})
