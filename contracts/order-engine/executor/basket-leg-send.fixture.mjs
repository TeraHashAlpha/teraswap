// basket-leg-send.fixture.mjs — TEST-ONLY helpers (not a test) for goal 167, a Split DCA leg's send path, through the
// SHIPPED cycle (executor-cycle.fixture.mjs and basket-cycle.fixture.mjs, setTimeout faked by the test).
//
// The cycle fixture's fake chain answers canExecute from a flag the test sets. Here that flag follows the V3 executor's
// own rules for a DCA order, from the chain's state and never from the database:
//   - the executor's count (`dcaExecutions`) is below the signed total;
//   - the order's last fill on the chain is at least `dcaInterval` old (TeraSwapOrderExecutorV3.sol:387 and :482);
//   - the owner's balance and allowance cover a chunk (:400-409); `short` names the orders whose owner is short now.
// A fill's time is the keeper clock's when its transaction was sent (the fake chain mines it in the same block).
// `restart(world)` is a new keeper process (empty memory) on the same database, chain and APIs.
// `simulationRevert(abi, error)` is the error viem's writeContract really throws when the send's own gas estimate reverts
// with one of the executor's custom errors (made by viem itself, against a transport that answers as a node does).

import { createWalletClient, custom, keccak256, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"

import { FAKE_API_URL, V3_EXECUTOR, loadExecutor } from "./executor-cycle.fixture.mjs"
import { BASKET_EXPORTS, basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"

/** One day: the cadence of every basket here. */
export const T = 86_400

/** The order hash the fake chain keys a row's count by (the V3 executor's getOrderHash of its signed struct). */
export const chainHashOf = (world, row) => world.chain.orderHashOf(buildStruct(row.order_data)).toLowerCase()

function buildStruct(od) {
  return {
    owner: od.owner,
    tokenIn: od.tokenIn,
    tokenOut: od.tokenOut,
    amountIn: BigInt(od.amountIn),
    minAmountOut: BigInt(od.minAmountOut),
    ...(od.maxSlippageBps !== undefined ? { maxSlippageBps: Number(od.maxSlippageBps) } : {}),
    orderType: Number(od.orderType),
    condition: Number(od.condition),
    targetPrice: BigInt(od.targetPrice),
    priceFeed: od.priceFeed,
    expiry: BigInt(od.expiry),
    nonce: BigInt(od.nonce),
    router: od.router,
    routerDataHash: od.routerDataHash,
    dcaInterval: BigInt(od.dcaInterval),
    dcaTotal: BigInt(od.dcaTotal),
  }
}

/**
 * The executor's DCA gate on the fake chain. Installed once per chain (a restarted keeper shares it).
 * `gate.apply()` sets every order row's canExecute answer from the chain's state; call it before each cycle.
 * `gate.short`: nonces whose owner is short of balance (`balance`) or allowance (`allowance`) right now.
 */
export function contractGate(world) {
  if (world.chain.gate) return world.chain.gate
  const lastFillSec = new Map() // nonce -> keeper clock (s) of its last successful fill
  const real = world.chain.walletClient.writeContract.bind(world.chain.walletClient)
  world.chain.walletClient.writeContract = async (req) => {
    const hash = await real(req)
    const receipt = world.chain.receipts.get(hash)
    if (receipt?.status === "success") lastFillSec.set(req.args[0].nonce.toString(), Math.floor(gate.world.clock.now / 1000))
    return hash
  }
  const gate = {
    world, // the keeper process whose cycle runs now (cycleAt sets it): its clock is the chain's time
    short: new Map(), // nonce -> "balance" | "allowance"
    lastFillSec,
    apply() {
      const { world } = gate
      const nowSec = Math.floor(world.clock.now / 1000)
      for (const row of world.db.tables.orders) {
        const od = row.order_data
        if (!od || Number(od.orderType) !== 2) continue
        const nonce = String(od.nonce)
        const count = world.chain.dcaCount.get(chainHashOf(world, row)) ?? 0
        const last = lastFillSec.get(nonce)
        let reason = null
        if (count >= Number(od.dcaTotal)) reason = "DCA complete"
        else if (last !== undefined && nowSec < last + Number(od.dcaInterval)) reason = "DCA interval not reached"
        else if (gate.short.get(nonce) === "balance") reason = "Insufficient balance"
        else if (gate.short.get(nonce) === "allowance") reason = "Insufficient allowance"
        world.chain.set(row, reason === null ? { ready: true } : { ready: false, reason })
      }
    },
  }
  world.chain.gate = gate
  return gate
}

/** `count` baskets of 3 + 2 + 1 chunks over 6 daily cycles, `now` mode, t0 100 s ago (tick 0 current). */
export async function legWorld(count = 1, { rows = [] } = {}) {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = Array.from({ length: count }, (_, i) => makeBasket(i + 1, { firstBuy: "now", t0, cadence: T }))
  const world = await basketWorld({ loaded, baskets: made, rows })
  contractGate(world)
  return { world, made, t0 }
}

/** A new keeper process on the same database, chain, swap API and Telegram; its clock starts at the old one's. */
export async function restart(world) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: world.clock.now })
  const next = await basketWorld({ loaded, from: world })
  contractGate(next)
  return next
}

/** One shipped cycle at `offset` seconds into `tick`, the chain's gate applied first. */
export async function cycleAt(world, t0, tick, offset) {
  world.clock.now = (t0 + tick * T + offset) * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}

/** The transactions sent for a row (each one a send by the keeper). */
export const sendsOf = (world, row) => world.chain.fills.filter((f) => f.nonce === String(row.order_data.nonce))
/** The order_executions rows of an order. */
export const executionsOf = (world, row) => world.db.tables.order_executions.filter((e) => e.order_id === row.id)
/** The chain's own count for a row. */
export const chainCountOf = (world, row) => world.chain.dcaCount.get(chainHashOf(world, row)) ?? 0

/**
 * The error viem's writeContract throws, with the keeper's own executor ABI, when eth_estimateGas answers as a Base node
 * does for a revert with the executor's custom error `signature` (e.g. "InsufficientBalance()"): JSON-RPC code 3,
 * "execution reverted", the 4-byte selector as data. Nothing is broadcast (asserted).
 */
export async function simulationRevert(abi, signature) {
  const selector = keccak256(toHex(signature)).slice(0, 10)
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`)
  let broadcast = 0
  const client = createWalletClient({
    account,
    chain: { id: 8453, name: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["http://rpc.invalid"] } } },
    transport: custom({
      async request({ method }) {
        if (method === "eth_chainId") return "0x2105"
        if (method === "eth_getTransactionCount") return "0x1"
        if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x1", number: "0x10", timestamp: "0x1", transactions: [] }
        if (method === "eth_maxPriorityFeePerGas") return "0x1"
        if (method === "eth_estimateGas") throw Object.assign(new Error("execution reverted"), { code: 3, data: selector })
        if (method === "eth_sendRawTransaction") broadcast++
        throw new Error(`not modelled: ${method}`)
      },
    }, { retryCount: 0 }), // no retry timer: the tests fake setTimeout
  })
  const zero = "0x0000000000000000000000000000000000000000"
  const order = { owner: zero, tokenIn: zero, tokenOut: zero, amountIn: 3n, minAmountOut: 1n, maxSlippageBps: 50, orderType: 2, condition: 0, targetPrice: 0n, priceFeed: zero, expiry: 1n, nonce: 1n, router: zero, routerDataHash: `0x${"00".repeat(32)}`, dcaInterval: 1n, dcaTotal: 3n }
  try {
    await client.writeContract({ address: zero, abi, functionName: "executeOrder", args: [order, "0x", "0x"], maxFeePerGas: 2n, maxPriorityFeePerGas: 1n })
  } catch (err) {
    if (broadcast !== 0) throw new Error("the simulation revert was broadcast")
    return err
  }
  throw new Error("writeContract did not throw")
}

/**
 * A fill of `row` made by someone other than this keeper (another process, an operator): the same transaction on the
 * same executor, mined at the world's clock. The database knows nothing of it. Returns its hash.
 */
export async function fillElsewhere(world, row) {
  world.chain.gate.world = world
  return world.chain.walletClient.writeContract({ address: V3_EXECUTOR, functionName: "executeOrder", args: [buildStruct(row.order_data), row.signature, "0x"] })
}

/** The ops alerts of one kind sent to Telegram. */
export const opsAlertsOf = (world, kind) => world.telegram.filter((t) => t.includes(`Ops issue: ${kind}`))

/** [goal 167 B] The revert texts a node gives for the text rules, and a router revert (any other cause). */
export const RACE_TEXTS = Object.freeze({
  "text-balance": "execution reverted: ERC20: transfer amount exceeds balance",
  "text-allowance": "execution reverted: ERC20: insufficient allowance",
  "text-nonce": "execution reverted: InvalidNonce",
  router: "execution reverted: UniswapV2: K",
})

/**
 * [goal 167 B] The race of commit 1: an owner short ONLY at the send's own gas estimate (the scan's and the path's
 * canExecute both passed). Returns `short`, changeable during a test: nonce -> "balance" | "allowance" (the executor's
 * InsufficientBalance() / InsufficientAllowance(), made by viem against a node: simulationRevert) or a key of RACE_TEXTS.
 * `short.attempts` counts the sends tried per nonce while short (nothing is broadcast for them). Installed once per chain
 * (a restarted keeper shares it).
 */
export async function raceShort(world) {
  if (world.chain.raceShort) return world.chain.raceShort
  const abi = world.mod.ORDER_EXECUTOR_V3_ABI
  const errors = {
    balance: await simulationRevert(abi, "InsufficientBalance()"),
    allowance: await simulationRevert(abi, "InsufficientAllowance()"),
  }
  const short = new Map()
  short.attempts = new Map()
  const prev = world.chain.fail
  world.chain.fail = (info) => {
    if (info.method === "writeContract") {
      const nonce = String(info.ids[0])
      const cause = short.get(nonce)
      if (cause) {
        short.attempts.set(nonce, (short.attempts.get(nonce) ?? 0) + 1)
        return errors[cause] ?? Object.assign(new Error(RACE_TEXTS[cause]), { name: "ContractFunctionExecutionError" })
      }
    }
    return prev ? prev(info) : null
  }
  world.chain.raceShort = short
  return short
}
