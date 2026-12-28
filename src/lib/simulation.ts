/**
 * [P140] Pure parser for pre-swap simulation errors.
 *
 * simulateSwapTx in useSwap.ts catches the viem `client.call()` rejection
 * and forwards it here. We pull this out so the substring/selector matching
 * — including the FeeCollector custom-error handling added in P139 — can be
 * tested without spinning up a viem client.
 *
 * Returns:
 *   - { success: false, error }  when the message matches a known revert
 *     pattern and we can surface a human-readable hint.
 *   - { success: true }          when the error is unrecognised. Pre-swap
 *     simulation is best-effort: when we can't tell *why* the call failed
 *     (RPC timeout, gas estimation glitch, etc.) we don't block the swap.
 */
import { BaseError, decodeErrorResult, parseAbi, toFunctionSelector, type Hex } from 'viem'

/** Module-level selector table — computed once via keccak256 of the
 *  canonical custom-error signatures from
 *  contracts/order-engine/src/TeraSwapFeeCollector.sol. */
export const FEE_COLLECTOR_ERROR_SELECTORS = {
  RouterNotWhitelisted: toFunctionSelector('RouterNotWhitelisted()'),
  InsufficientOutput: toFunctionSelector('InsufficientOutput(uint256,uint256)'),
  SwapFailed: toFunctionSelector('SwapFailed(bytes)'),
  ZeroAmount: toFunctionSelector('ZeroAmount()'),
} as const

/** The words for a revert, by what it means. A caller that must decide on the cause compares with these, never with a fragment. */
export const SIMULATION_TEXT = {
  routerNotWhitelisted: 'Router not whitelisted on FeeCollector contract. Contact support.',
  belowMinimum: 'Swap output below minimum: price moved since quote. Try again or increase slippage.',
  routerFailed: 'DEX router call failed. Try a different route or increase slippage.',
  zeroAmount: 'Swap amount is zero.',
  noEthForGas: 'Insufficient ETH balance for this swap + gas.',
  tokenTransfer: 'Token transfer would fail: check approval or balance.',
  slippage: 'Swap would fail due to slippage: price moved since quote. Try again.',
  reverted: 'Simulation reverted: swap would fail on-chain. Try a different route or amount.',
} as const

/** [goal 199 R2-2] Reverts whose cause the person can change: slippage, balance, amount. */
export const PERSON_CAN_FIX: ReadonlySet<string> = new Set([
  SIMULATION_TEXT.belowMinimum, SIMULATION_TEXT.slippage, SIMULATION_TEXT.zeroAmount, SIMULATION_TEXT.noEthForGas, SIMULATION_TEXT.tokenTransfer,
])

const REVERT_ABI = parseAbi(['error SwapFailed(bytes reason)', 'error Error(string reason)'])
/** How the DEX routers themselves say "less than the minimum": a word in Error(string), or their own error. */
const ROUTER_MINIMUM_WORDS = /too little received|insufficient_?output|return amount is not enough/i
const ROUTER_MINIMUM_SELECTORS: readonly string[] = [
  'ReturnAmountIsNotEnough()', 'ReturnAmountIsNotEnough(uint256,uint256)', // 1inch
  'InsufficientReturnAmount()', // Velora
  'MinimalOutputBalanceViolation(uint256)', // SushiSwap
  'TooMuchSlippage(address,uint256,uint256)', // 0x Settler
].map((signature) => toFunctionSelector(signature))

/**
 * [goal 199 R3-2] How a token says "you hold less than that", each copied from its published contract:
 * - OpenZeppelin v4.9.6 ERC20.sol:229, and Circle stablecoin-evm v2.2.0 FiatTokenV1.sol:312 (USDC, EURC)
 * - DAI: makerdao/dss src/dai.sol:81
 * - UNI: Uniswap/governance contracts/Uni.sol:331
 * - COMP: compound-protocol contracts/Governance/Comp.sol:237
 */
const TOKEN_BALANCE_REASONS: readonly string[] = [
  'ERC20: transfer amount exceeds balance',
  'Dai/insufficient-balance',
  'Uni::_transferTokens: transfer amount exceeds balance',
  'Comp::_transferTokens: transfer amount exceeds balance',
]
/** OpenZeppelin v5.0.2 interfaces/draft-IERC6093.sol:16, thrown at token/ERC20/ERC20.sol:195. */
const TOKEN_BALANCE_SELECTOR = toFunctionSelector('ERC20InsufficientBalance(address,uint256,uint256)')

/**
 * Did the sold token refuse because the person holds too little of it? Only when that is the outermost revert: the same words inside
 * SwapFailed(bytes) are about a balance of the router or a pool. Without data, the node's message is all there is to read.
 */
function tokenBalanceTooLow(data: Hex | null, message: string): boolean {
  if (!data) return TOKEN_BALANCE_REASONS.some((reason) => message.includes(reason))
  if (data.slice(0, 10).toLowerCase() === TOKEN_BALANCE_SELECTOR) return true
  try {
    const revert = decodeErrorResult({ abi: REVERT_ABI, data })
    return revert.errorName === 'Error' && TOKEN_BALANCE_REASONS.includes(revert.args[0])
  } catch {
    return false
  }
}

/** The revert's own data. viem keeps it on an inner error and does not put it in the message. */
function revertData(error: unknown): Hex | null {
  if (!(error instanceof BaseError)) return null
  let data: Hex | null = null
  error.walk((inner) => {
    const found = (inner as { data?: unknown } | null)?.data
    if (typeof found === 'string' && /^0x[0-9a-f]{8}/i.test(found)) data = found as Hex
    return false
  })
  return data
}

/** Did the router refuse because the output was under the minimum? `data` is its own revert, or ours around it (SwapFailed(bytes)). */
function routerMinimumNotMet(data: Hex): boolean {
  if (ROUTER_MINIMUM_SELECTORS.includes(data.slice(0, 10).toLowerCase())) return true
  try {
    const revert = decodeErrorResult({ abi: REVERT_ABI, data })
    return revert.errorName === 'SwapFailed' ? routerMinimumNotMet(revert.args[0]) : ROUTER_MINIMUM_WORDS.test(revert.args[0])
  } catch {
    return false // empty, or an error we have no name for
  }
}

export interface ParsedSimulationResult {
  success: boolean
  error?: string
}

export function parseSimulationError(error: unknown): ParsedSimulationResult {
  const msg = error instanceof Error ? error.message : String(error)
  const data = revertData(error)
  const matchesSelector = (sel: string): boolean => msg.toLowerCase().includes(sel.toLowerCase()) || data?.slice(0, 10).toLowerCase() === sel.toLowerCase()

  // FeeCollector-specific reverts — match either the decoded name (when
  // the RPC recognises it) or the raw 4-byte selector in the revert data.
  if (msg.includes('RouterNotWhitelisted') || matchesSelector(FEE_COLLECTOR_ERROR_SELECTORS.RouterNotWhitelisted)) {
    return { success: false, error: SIMULATION_TEXT.routerNotWhitelisted }
  }
  if (msg.includes('InsufficientOutput') || matchesSelector(FEE_COLLECTOR_ERROR_SELECTORS.InsufficientOutput)) {
    return { success: false, error: SIMULATION_TEXT.belowMinimum }
  }
  // [goal 199 R2-2] Before SwapFailed, which wraps it: the router's own minimum was not met, so slippage is the cause.
  if (data && routerMinimumNotMet(data)) {
    return { success: false, error: SIMULATION_TEXT.slippage }
  }
  if (msg.includes('SwapFailed') || matchesSelector(FEE_COLLECTOR_ERROR_SELECTORS.SwapFailed)) {
    return { success: false, error: SIMULATION_TEXT.routerFailed }
  }
  if (msg.includes('ZeroAmount') || matchesSelector(FEE_COLLECTOR_ERROR_SELECTORS.ZeroAmount)) {
    return { success: false, error: SIMULATION_TEXT.zeroAmount }
  }
  // Generic reverts — heuristics that pre-date the FeeCollector custom errors.
  if (msg.includes('insufficient funds')) {
    return { success: false, error: SIMULATION_TEXT.noEthForGas }
  }
  if (msg.includes('STF') || msg.includes('TRANSFER_FROM_FAILED') || tokenBalanceTooLow(data, msg)) {
    return { success: false, error: SIMULATION_TEXT.tokenTransfer }
  }
  if (msg.includes('Too little received') || msg.includes('INSUFFICIENT_OUTPUT')) {
    return { success: false, error: SIMULATION_TEXT.slippage }
  }
  if (msg.includes('execution reverted')) {
    return { success: false, error: SIMULATION_TEXT.reverted }
  }
  // Unrecognised — caller decides whether to log+continue or block.
  return { success: true }
}

/**
 * [P140] Pure helper for the FeeCollector sender/recipient switch.
 *
 * When `routeViaFeeCollector` is true the on-chain msg.sender hitting the
 * DEX router is the FeeCollector contract, not the user wallet, so the
 * aggregator must build router calldata expecting FeeCollector as the
 * source of funds. The user wallet becomes the explicit `recipient` so
 * output tokens still land in their wallet.
 *
 * Direct (non-FeeCollector) routes pass the user as `from` and omit
 * `recipient` (the adapter defaults recipient = from).
 */
export interface FeeCollectorSwapArgs {
  from: string
  recipient: string | undefined
}

export function buildFeeCollectorSwapArgs(
  routeViaFeeCollector: boolean,
  userWallet: string,
  feeCollectorAddress: string,
): FeeCollectorSwapArgs {
  return routeViaFeeCollector
    ? { from: feeCollectorAddress, recipient: userWallet }
    : { from: userWallet, recipient: undefined }
}
