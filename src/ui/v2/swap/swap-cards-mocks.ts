/**
 * [goal 199 round 2] The module edges of BOTH swap cards (v1's SwapBox and v2's SwapCard) mocked in one place, for the tests that press
 * real buttons over the real useSwap. Import this first. The state behind the mocks is `S` in swap-cards-rig.tsx.
 */
import { createElement } from 'react'
import { vi } from 'vitest'
import type { RigState } from './swap-cards-rig'

process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0x000000000000000000000000000000000000dEaD'
const s = () => (globalThis as unknown as { __swapCards: RigState }).__swapCards

vi.mock('wagmi', () => ({
  // `walletChainId`: the wallet sits on another network than the one the site is on (the cards' "Switch to ..." state)
  useAccount: () => (s().walletChainId === null ? s().account : { ...s().account, chain: { id: s().walletChainId } }),
  useBalance: () => (s().balanceUnread ? { data: undefined } : { data: { value: s().balance, decimals: 18 } }),
  useChains: () => [{ id: 8453, name: 'Base' }],
  useSwitchChain: () => ({ switchChain: () => {} }),
  useSendTransaction: () => ({ sendTransaction: (tx: RigState['sent'][number]) => { s().sent = [...s().sent, tx] }, data: undefined, error: s().sendError, reset: () => { s().sendError = null } }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false }),
  useSignTypedData: () => ({ signTypedDataAsync: async () => { s().signed++; if (s().wallet === 'sign') return `0x${'1'.repeat(130)}`; throw new Error('User rejected the request.') } }),
}))
vi.mock('@rainbow-me/rainbowkit', () => ({ useConnectModal: () => ({ openConnectModal: () => {} }) }))
vi.mock('@/hooks/useQuote', () => ({ useQuote: () => s().quote }))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => s().account.chain.id, useActiveChainId: () => s().account.chain.id, useResolvedChainId: () => s().account.chain.id }))
vi.mock('@/hooks/useChainlinkPrice', async () => {
  const { evaluateDeviation } = await import('@/lib/chainlink')
  const { NO_ORACLE } = await import('./test-fixtures')
  return {
    useChainlinkPrice: (_: string, exec: number | null) => {
      const price = s().oraclePrice
      if (price === null) return { ...NO_ORACLE }
      return exec === null ? { ...NO_ORACLE, chainlinkPrice: 1 } : evaluateDeviation(price, exec)
    },
  }
})
vi.mock('@/hooks/useEthGasCost', () => ({ useEthGasCost: () => ({ ethPrice: 2490, gasPriceGwei: 0.1, estimate: () => ({ eth: 0.000012, usd: 0.03 }) }) }))
vi.mock('@/hooks/useApproval', () => ({
  useApproval: () => ({ plan: { method: 'exact', needsOnChainApprove: false, label: 'No approval needed', extraGas: 0 }, status: s().approved ? 'ready' : 'needs-approval', error: null, isReady: s().approved, approve: async () => { s().approvals++ } }),
}))
vi.mock('@/hooks/useSwapPriceTier', () => ({ useSwapPriceTier: () => ({ data: null, loading: false }) }))
vi.mock('@/hooks/useDepegCheck', () => ({ useDepegCheck: () => ({ mode: 'ok', divergence: 0, symbol: '', message: null }) }))
vi.mock('@/hooks/useSplitRoute', () => ({ useSplitRoute: () => ({ splitResult: s().split, analyzing: false, useSplit: !!s().split, toggleSplit: () => {}, fallBackToSingle: () => {} }) }))
vi.mock('@/hooks/useCowChoice', async (orig) => {
  const real = await orig<typeof import('@/hooks/useCowChoice')>()
  return { ...real, useCowChoice: (t: Parameters<typeof real.useCowChoice>[0]) => { s().choiceFor = t; return real.useCowChoice(t) } }
})
// The real hook runs; the rig keeps what it returned, to call a step of it without the button in front (`S().swapHook`).
vi.mock('@/hooks/useSwap', async (orig) => {
  const real = await orig<typeof import('@/hooks/useSwap')>()
  return { ...real, useSwap: (...args: Parameters<typeof real.useSwap>) => { const hook = real.useSwap(...args); s().swapHook = hook; return hook } }
})
// The real v1 button and the real v2 lifecycle run; the rig keeps the handlers behind them, to call one with the button's own
// disabling out of the way (`S().v1Button`, `S().lifecycle`).
vi.mock('@/components/SwapButton', async (orig) => {
  const real = await orig<typeof import('@/components/SwapButton')>()
  type Props = Parameters<typeof real.default>[0]
  return { ...real, default: (props: Props) => { s().v1Button = props; return createElement(real.default, props) } }
})
vi.mock('./lifecycle/use-swap-lifecycle', async (orig) => {
  const real = await orig<typeof import('./lifecycle/use-swap-lifecycle')>()
  return { ...real, useSwapLifecycle: (...args: Parameters<typeof real.useSwapLifecycle>) => { const lc = real.useSwapLifecycle(...args); s().lifecycle = lc; return lc } }
})
vi.mock('@/hooks/useSplitSwap', () => {
  const split = { status: 'idle', legs: [], completedLegs: 0, totalLegs: 0, errorMessage: null, plannedLegs: [], unpricedAckRequired: false, execute: () => { s().splits++ }, confirmPlan: () => {}, reset: () => {} }
  return { useSplitSwap: () => split }
})
vi.mock('@/hooks/useSwapHistory', () => ({ useSwapHistory: () => ({ addRecord: (r: { amountOut: string }) => { s().records = [...s().records, r] } }) }))
vi.mock('@/hooks/useActiveApprovals', () => ({ useActiveApprovals: () => ({ addApproval: () => {} }) }))
vi.mock('@/components/ActiveApprovals', () => ({ default: () => null }))
vi.mock('@/components/ParticleNetwork', () => ({ setParticleTurbo: () => {} }))
const toast = (t: { title?: string; description?: string }) => { s().toasts = [...s().toasts, t]; return 'id' }
vi.mock('@/components/ToastProvider', () => ({ useToast: () => ({ toast, dismiss: () => {} }) }))
vi.mock('../shell/toasts', () => ({ useV2Toast: () => ({ toast, dismiss: () => {}, update: () => {} }) }))
// Both token pickers draw nothing and hand their `onSelect` to the rig (`sellToken` there): v1's selector, v2's sheet once it is opened.
type Pickable = HTMLElement & { __pick?: (token: unknown) => void }
vi.mock('@/components/TokenSelector', async () => {
  const { createElement } = await import('react')
  return { default: (p: { onSelect: (t: unknown) => void; selected: { symbol: string } | null }) => createElement('span', { 'data-tok': p.selected?.symbol ?? '', ref: (e: Pickable | null) => { if (e) e.__pick = p.onSelect } }) }
})
vi.mock('../modals/TokenSheet', async () => {
  const { createElement } = await import('react')
  return { TokenSheet: (p: { onSelect: (t: unknown) => void; onClose: () => void }) => createElement('span', { 'data-tok-sheet': '', ref: (e: Pickable | null) => { if (e) e.__pick = (t) => { p.onSelect(t); p.onClose() } } }) }
})
vi.mock('@/lib/analytics', () => ({ updateSwapStatus: () => {}, logQuoteToSupabase: () => {}, logSwapToSupabase: (r: { source: string; amountOut: string }) => { s().requested = [...s().requested, r] } }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: () => {} }))
vi.mock('@/lib/sounds', () => ({ playQuoteReceived: () => {}, playTouchMP3: () => {}, playSwapConfirmMP3: () => {}, playCancelOrderMP3: () => {}, startWaitingSound: () => {}, stopWaitingSound: () => {} }))
vi.mock('@/lib/chains/clients', async (orig) => ({ ...(await orig<object>()), getPublicClientForChain: () => ({ readContract: async (c: { functionName: string }) => (c.functionName === 'balanceOf' ? s().held() : s().allowance) }) }))
vi.mock('@/lib/calldata-recipient', async (orig) => ({ ...(await orig<object>()), validateCallDataRecipientAsync: async () => ({ valid: true, extracted: null, implicitRecipient: true }) }))
vi.mock('@/lib/swap-simulation', async (orig) => ({ ...(await orig<object>()), simulateSwapTx: async () => s().sim[s().builds.at(-1)?.source ?? ''] ?? { success: true, simulated: true } }))
