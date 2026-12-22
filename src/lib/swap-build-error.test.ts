import { describe, expect, it, vi } from 'vitest'

const readContract = vi.fn()
vi.mock('@/lib/chains/clients', () => ({ getPublicClientForChain: () => ({ readContract }) }))

import { approvalMissing, blamesSource, SwapBuildError } from './swap-build-error'
import { StaleOrTamperedSwapError } from './minimum-output'
import { SimulationUnavailableError } from './swap-simulation-gate'

const named = (name: string) => Object.assign(new Error('x'), { name })

describe('[goal 199 R2] which failures keep a source out of the next tries', () => {
  it.each<[string, unknown]>([
    ['the vendor refused the build (Velora tx 400 → 502)', new SwapBuildError('Velora tx 400', 502)],
    ['the source has no route', new SwapBuildError('No route', 422, 'NO_ROUTE')],
    ['its recipient failed the server check', new SwapBuildError('Swap calldata recipient does not match your wallet. Possible API compromise.', 400)],
    ['its selector failed the server check', new SwapBuildError('Unknown swap function selector', 400)],
    ['its quota is used up', new SwapBuildError('Quota', 429, 'ZEROX_QUOTE_CAP_EXCEEDED')],
    ['its breaker is open and there is another source', new SwapBuildError('This route is not available right now.', 503, 'SOURCE_UNAVAILABLE')],
    ['its transaction reverts in simulation', new Error('Transaction simulation failed: swap would revert on-chain.')],
  ])('marks: %s', (_, err) => expect(blamesSource(err)).toBe(true))

  it.each<[string, unknown]>([
    ['the wallet was refused', new Error('User rejected the request')],
    ['an approval is missing', new Error('Insufficient allowance for USDC. Please approve the FeeCollector first.')],
    ['the price guard blocked it', named('PriceGuardError')],
    ['the pair needs consent', named('UnpricedAckRequiredError')],
    ['the answer does not match the accepted quote', new StaleOrTamperedSwapError(3)],
    ['the simulation is unavailable', new SimulationUnavailableError()],
    ['the visitor has too little of the token', new Error('ERC20: transfer amount exceeds balance')],
    ['our own rate limit', new SwapBuildError('Too many requests', 429)],
    ['our own pause', new SwapBuildError('Paused', 503)],
    ['a refused request (400 with a code)', new SwapBuildError('Soon', 400, 'CHAIN_COMING_SOON')],
    ['a refused request (400 about the slippage)', new SwapBuildError('Slippage must be between 0 and 15%', 400)],
    ['the price could not be checked', new SwapBuildError('Oracle', 422, 'ORACLE_UNAVAILABLE')],
    ['no connection', new TypeError('Failed to fetch')],
    ['not an error', 'text'],
  ])('does not mark: %s', (_, err) => expect(blamesSource(err)).toBe(false))
})

describe('[goal 199 R2] a revert that is only a missing approval', () => {
  const ask = () => approvalMissing({ chainId: 8453, token: '0x1', owner: '0x2', spender: '0x3', amount: 10n })
  it('compares the allowance of THIS spender with the amount', async () => {
    readContract.mockResolvedValueOnce(9n)
    expect(await ask()).toBe(true)
    readContract.mockResolvedValueOnce(10n)
    expect(await ask()).toBe(false)
  })
  it('an unreadable allowance does not excuse the source', async () => {
    readContract.mockRejectedValueOnce(new Error('rpc'))
    expect(await ask()).toBe(false)
  })
})
