import { describe, expect, it, vi } from 'vitest'

const readContract = vi.fn()
vi.mock('@/lib/chains/clients', () => ({ getPublicClientForChain: () => ({ readContract }) }))

import { approvalMissing, blamesSource, personCanFix, SwapBuildError, cowItselfFailed } from './swap-build-error'
import { PERSON_CAN_FIX, SIMULATION_TEXT } from './simulation'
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
    ['its router fails, for no reason it names', new Error(SIMULATION_TEXT.routerFailed)],
    ['our FeeCollector does not know its router', new Error(SIMULATION_TEXT.routerNotWhitelisted)],
    ['its transaction reverts, for no reason we can read', new Error(SIMULATION_TEXT.reverted)],
    ['the vendor speaks of a balance: the FeeCollector it builds for has none', new SwapBuildError('1inch swap 400: insufficient balance', 502)],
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
    ...[...PERSON_CAN_FIX].map((text): [string, unknown] => [`[R2-2] the person can change it: ${text}`, new Error(text)]),
    ['our own rate limit', new SwapBuildError('Too many requests', 429)],
    ['our own pause', new SwapBuildError('Paused', 503)],
    ['a refused request (400 with a code)', new SwapBuildError('Soon', 400, 'CHAIN_COMING_SOON')],
    ['a refused request (400 about the slippage)', new SwapBuildError('Slippage must be between 0 and 15%', 400)],
    ['the price could not be checked', new SwapBuildError('Oracle', 422, 'ORACLE_UNAVAILABLE')],
    ['no connection', new TypeError('Failed to fetch')],
    ['not an error', 'text'],
  ])('does not mark: %s', (_, err) => expect(blamesSource(err)).toBe(false))
})

it('[R2-2] what the person can fix never blames a source, and the five sentences are the only ones', () => {
  expect(PERSON_CAN_FIX.size).toBe(5)
  for (const text of Object.values(SIMULATION_TEXT)) expect(personCanFix(new Error(text))).toBe(!blamesSource(new Error(text)))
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

it.each<[string, boolean, unknown]>([
  ['the wallet declines', true, new Error('User rejected the request.')],
  ['the wallet declines, in other words', true, new Error('MetaMask Tx Signature: User denied message signature.')],
  ['CoW cannot build', true, new SwapBuildError('CoW 502', 502)],
  ['CoW has no route', true, new SwapBuildError('x', 422, 'NO_ROUTE')],
  ['the server refuses its price', true, new SwapBuildError('x', 422)],
  ['CoW refuses the order', true, new Error('CoW order submit 400: quote not found')],
  ['a build without an order', true, new Error('CoW Protocol did not return order parameters')],
  ['our limit', false, new SwapBuildError('Too many requests', 429)],
  ['our pause', false, new SwapBuildError('Swaps are paused', 503)],
  ['CoW\'s limit on the submit', false, new Error('CoW order submit 429: failed')],
  ['the submit has no answer', false, new Error('CoW order submit 504: failed')],
  ['no connection', false, new TypeError('Failed to fetch')],
  ['approve again', false, new Error('Insufficient USDC allowance. Approve again.')],
  ['CoW: too little approved', false, new Error('CoW order submit 400: insufficient allowance')],
  ['CoW: too little approved, its code', false, new Error('CoW order submit 400: InsufficientAllowance')],
  ['too little balance', false, new SwapBuildError('insufficient balance', 400)],
  ['the wallet breaks', false, new Error('Internal JSON-RPC error.')],
])('[goal 203 R4] %s: ends the choice of CoW: %s', (_, ends, err) => {
  expect(cowItselfFailed(err)).toBe(ends)
})
