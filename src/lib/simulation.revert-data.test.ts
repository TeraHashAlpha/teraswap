// @vitest-environment node
/**
 * [goal 199 R2-2] A revert's reason, as a node really sends it: `execution reverted` in the message and the reason in the DATA. viem keeps
 * that data on an inner error, so a parser that reads only the message called every FeeCollector revert "Simulation reverted".
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createPublicClient, encodeErrorResult, http, parseAbi, type Hex } from 'viem'
import { afterEach, expect, it } from 'vitest'
import { parseSimulationError, SIMULATION_TEXT } from './simulation'
import { blamesSource } from './swap-build-error'

const abi = parseAbi([
  'error RouterNotWhitelisted()', 'error InsufficientOutput(uint256 actual, uint256 minimum)', 'error SwapFailed(bytes reason)', 'error ZeroAmount()',
  'error Error(string)', 'error ReturnAmountIsNotEnough(uint256 result, uint256 minReturn)', 'error InsufficientReturnAmount()',
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
])
const why = (reason: string) => encodeErrorResult({ abi, errorName: 'Error', args: [reason] })
const failed = (reason: Hex) => encodeErrorResult({ abi, errorName: 'SwapFailed', args: [reason] })
const oneInch = encodeErrorResult({ abi, errorName: 'ReturnAmountIsNotEnough', args: [1n, 2n] })
const tooLittle = encodeErrorResult({ abi, errorName: 'ERC20InsufficientBalance', args: ['0x000000000000000000000000000000000000dEaD', 1n, 2n] })
let server: Server | undefined
afterEach(() => { server?.close() })

/** What the real client throws when the node answers eth_call with this revert. */
async function thrown(data: Hex | undefined, message = 'execution reverted'): Promise<unknown> {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, error: { code: 3, message, data } })) })
  })
  await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready))
  const client = createPublicClient({ transport: http(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { retryCount: 0 }) })
  return client.call({ to: '0x000000000000000000000000000000000000dEaD', data: '0x12345678' }).then(() => null, (e: unknown) => e)
}

it.each<[string, Hex, string]>([
  ['the FeeCollector: less than the minimum', encodeErrorResult({ abi, errorName: 'InsufficientOutput', args: [1n, 2n] }), SIMULATION_TEXT.belowMinimum],
  ['the FeeCollector: a router it does not know', encodeErrorResult({ abi, errorName: 'RouterNotWhitelisted' }), SIMULATION_TEXT.routerNotWhitelisted],
  ['the FeeCollector: nothing to swap', encodeErrorResult({ abi, errorName: 'ZeroAmount' }), SIMULATION_TEXT.zeroAmount],
  ['a router inside it: Uniswap, less than the minimum', failed(why('Too little received')), SIMULATION_TEXT.slippage],
  ['a router inside it: KyberSwap, less than the minimum', failed(why('Return amount is not enough')), SIMULATION_TEXT.slippage],
  ['a router inside it: 1inch, less than the minimum', failed(oneInch), SIMULATION_TEXT.slippage],
  ['a router inside it: Velora, less than the minimum', failed(encodeErrorResult({ abi, errorName: 'InsufficientReturnAmount' })), SIMULATION_TEXT.slippage],
  ['a router inside it, another reason', failed(why('EXPIRED')), SIMULATION_TEXT.routerFailed],
  ['a router inside it, no reason', failed('0x'), SIMULATION_TEXT.routerFailed],
  ['a direct route, less than the minimum', oneInch, SIMULATION_TEXT.slippage],
  ['a direct route, another reason', why('EXPIRED'), SIMULATION_TEXT.reverted],
])('%s', async (_, data, text) => {
  expect(parseSimulationError(await thrown(data))).toEqual({ success: false, error: text })
})

/** [R3-2] The sold token refuses to move more than the person holds. Topping up is the cure, so no source is kept out of the next try. */
it.each<[string, Hex | undefined, string?]>([
  ['OpenZeppelin 4, USDC', why('ERC20: transfer amount exceeds balance')],
  ['OpenZeppelin 5', tooLittle],
  ['DAI', why('Dai/insufficient-balance')],
  ['UNI', why('Uni::_transferTokens: transfer amount exceeds balance')],
  ['COMP', why('Comp::_transferTokens: transfer amount exceeds balance')],
  ['a node that sends the words without the data', undefined, 'execution reverted: ERC20: transfer amount exceeds balance'],
])('[R3-2] the token itself, more than the balance: %s', async (_, data, message) => {
  const result = parseSimulationError(await thrown(data, message))
  expect(result).toEqual({ success: false, error: SIMULATION_TEXT.tokenTransfer })
  expect(blamesSource(new Error(result.error))).toBe(false)
})

it.each<[string, Hex]>([
  ['the same words inside the router: a balance that is not the person\'s', failed(why('ERC20: transfer amount exceeds balance'))],
  ['the same error inside the router', failed(tooLittle)],
  ['a contract\'s own words around the token\'s', why('Router: ERC20: transfer amount exceeds balance')],
  ['words we have no source for', why('BEP20: transfer amount exceeds balance')],
])('[R3-2] still the route\'s failure: %s', async (_, data) => {
  const result = parseSimulationError(await thrown(data))
  expect(blamesSource(new Error(result.error))).toBe(true)
})
