/**
 * TeraSwapOrderExecutor v2 — ABI (subset for frontend)
 *
 * Only includes the functions/events the UI needs:
 * - canExecute, executeOrder, cancelOrder, getOrderHash, getNonce
 * - domainSeparator, ORDER_TYPEHASH, FEE_BPS, MIN_ORDER_AMOUNT
 * - nonces, invalidatedNonces, dcaExecutions
 * - OrderExecuted, OrderCancelled events
 */

export const ORDER_EXECUTOR_ABI = [
  // ── View functions ──
  {
    inputs: [
      { components: [
        { name: 'owner', type: 'address' },
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'minAmountOut', type: 'uint256' },
        { name: 'orderType', type: 'uint8' },
        { name: 'condition', type: 'uint8' },
        { name: 'targetPrice', type: 'uint256' },
        { name: 'priceFeed', type: 'address' },
        { name: 'expiry', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'router', type: 'address' },
        { name: 'routerDataHash', type: 'bytes32' },  // [C-05] Must match contract Order struct
        { name: 'dcaInterval', type: 'uint256' },
        { name: 'dcaTotal', type: 'uint256' },
      ], name: 'order', type: 'tuple' },
      { name: 'signature', type: 'bytes' },
    ],
    name: 'canExecute',
    outputs: [
      { name: '', type: 'bool' },
      { name: '', type: 'string' },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      { components: [
        { name: 'owner', type: 'address' },
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'minAmountOut', type: 'uint256' },
        { name: 'orderType', type: 'uint8' },
        { name: 'condition', type: 'uint8' },
        { name: 'targetPrice', type: 'uint256' },
        { name: 'priceFeed', type: 'address' },
        { name: 'expiry', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'router', type: 'address' },
        { name: 'routerDataHash', type: 'bytes32' },  // [C-05] Must match contract Order struct
        { name: 'dcaInterval', type: 'uint256' },
        { name: 'dcaTotal', type: 'uint256' },
      ], name: 'order', type: 'tuple' },
    ],
    name: 'getOrderHash',
    outputs: [{ name: '', type: 'bytes32' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: 'owner', type: 'address' }],
    name: 'getNonce',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: '', type: 'address' }],
    name: 'nonces',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: '', type: 'address' }],
    name: 'invalidatedNonces',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: '', type: 'bytes32' }],
    name: 'dcaExecutions',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: '', type: 'bytes32' }],
    name: 'cancelledOrders',
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'domainSeparator',
    outputs: [{ name: '', type: 'bytes32' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'ORDER_TYPEHASH',
    outputs: [{ name: '', type: 'bytes32' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'FEE_BPS',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'MIN_ORDER_AMOUNT',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  // [Audit] Pause state check
  {
    inputs: [],
    name: 'paused',
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'view',
    type: 'function',
  },
  // ── Write functions ──
  {
    inputs: [
      { components: [
        { name: 'owner', type: 'address' },
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'minAmountOut', type: 'uint256' },
        { name: 'orderType', type: 'uint8' },
        { name: 'condition', type: 'uint8' },
        { name: 'targetPrice', type: 'uint256' },
        { name: 'priceFeed', type: 'address' },
        { name: 'expiry', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'router', type: 'address' },
        { name: 'routerDataHash', type: 'bytes32' },  // [C-05] Must match contract Order struct
        { name: 'dcaInterval', type: 'uint256' },
        { name: 'dcaTotal', type: 'uint256' },
      ], name: 'order', type: 'tuple' },
    ],
    name: 'cancelOrder',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [{ name: 'newNonce', type: 'uint256' }],
    name: 'invalidateNonces',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  // ── Events ──
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'orderHash', type: 'bytes32' },
      { indexed: true, name: 'owner', type: 'address' },
      { indexed: true, name: 'orderType', type: 'uint8' },
      { indexed: false, name: 'tokenIn', type: 'address' },
      { indexed: false, name: 'tokenOut', type: 'address' },
      { indexed: false, name: 'amountIn', type: 'uint256' },
      { indexed: false, name: 'amountOut', type: 'uint256' },
      { indexed: false, name: 'fee', type: 'uint256' },
    ],
    name: 'OrderExecuted',
    type: 'event',
  },
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'orderHash', type: 'bytes32' },
      { indexed: true, name: 'owner', type: 'address' },
    ],
    name: 'OrderCancelled',
    type: 'event',
  },
] as const

/**
 * [SPRINT-V3-P3] TeraSwapOrderExecutorV3 — ABI subset for the cancel/invalidate write path
 * ONLY (cancelOrder, invalidateUnorderedNonces). The v3 Order tuple mirrors
 * TeraSwapOrderExecutorV3.sol's struct field-for-field (audited SHA 954c415): identical to v2's
 * tuple with `maxSlippageBps` (uint16) inserted right after `minAmountOut`. No read/execute
 * functions here — signing (ORDER_V3_EIP712_TYPES) and execution (keeper's
 * executor-routing.js/executor.js) already have their own v3 ABIs; this one exists purely so the
 * frontend can cancel a v3 order without touching the v2 ABI/contract.
 */
export const ORDER_EXECUTOR_V3_ABI = [
  // [FIX-DCA-NOFEED-FAIL-CLOSED] The executor's OWN per-token fair-value feed registry — the exact
  // mapping `_fairValueOut` consults through `_readFeedUsd` (TeraSwapOrderExecutorV3.sol:1046,
  // 1076-1090). `registered` is the bit that decides `hasFeed`, and therefore whether the on-chain
  // floor is max(oracleFloor, scaledMin) or the signed `scaledMin` alone (V3:540-554). Read-only;
  // added so the client can ask the contract rather than a frontend table.
  {
    inputs: [{ name: '', type: 'address' }],
    name: 'tokenUsdFeeds',
    outputs: [
      { name: 'feed', type: 'address' },
      { name: 'feedDecimals', type: 'uint8' },
      { name: 'tokenDecimals', type: 'uint8' },
      { name: 'maxStaleness', type: 'uint256' },
      { name: 'registered', type: 'bool' },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      { components: [
        { name: 'owner', type: 'address' },
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'minAmountOut', type: 'uint256' },
        { name: 'maxSlippageBps', type: 'uint16' },
        { name: 'orderType', type: 'uint8' },
        { name: 'condition', type: 'uint8' },
        { name: 'targetPrice', type: 'uint256' },
        { name: 'priceFeed', type: 'address' },
        { name: 'expiry', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'router', type: 'address' },
        { name: 'routerDataHash', type: 'bytes32' },
        { name: 'dcaInterval', type: 'uint256' },
        { name: 'dcaTotal', type: 'uint256' },
      ], name: 'order', type: 'tuple' },
    ],
    name: 'cancelOrder',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [
      { name: 'wordPos', type: 'uint256' },
      { name: 'mask', type: 'uint256' },
    ],
    name: 'invalidateUnorderedNonces',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  // [fix/dca-finished-order-shown-incomplete R2] Where V3 records a cancelled order, read-only: `cancelledOrders[orderHash]`
  // (public mapping, TeraSwapOrderExecutorV3.sol:173, set by cancelOrder :639, checked :453) and, for a non-DCA order, the
  // unordered nonce bit (isNonceUsed :661, set by invalidateUnorderedNonces :650 and by a fill :499, checked :377).
  {
    inputs: [{ name: '', type: 'bytes32' }],
    name: 'cancelledOrders',
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'nonce', type: 'uint256' },
    ],
    name: 'isNonceUsed',
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'orderHash', type: 'bytes32' },
      { indexed: true, name: 'owner', type: 'address' },
    ],
    name: 'OrderCancelled',
    type: 'event',
  },
] as const
