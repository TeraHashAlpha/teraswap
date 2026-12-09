// [goal 158 details F.5] Fork test: the shipped keeper cycle against the REAL V3 executor on a local fork of Base.
//
// One basket (three legs signed by a real key for the real executor), ticks 0, 1 and 3 run with the chain's clock moved
// to each slot; tick 2 runs no cycle (the keeper is stopped). Asserted: the journal holds ticks 0, 1 and 3 and never
// tick 2 (a missed tick is not replayed), every fill on the chain lies in a tick whose stored row picked that leg (and no
// more fills than picks in it), and for every leg the executor's own `dcaExecutions` equals the row's `dca_executed`
// equals the leg's picks in the journal. The owner's tokens really move (USDC out, the three tokens in).
//
// What is real: the V3 executor (signature, router whitelist, DCA interval, fee, oracle floor when its feeds are fresh,
// balances), Multicall3, the tokens, the Chainlink feeds, the chain's clock; the keeper is executor.js as shipped. What
// is not: Supabase, the swap API and the two off-chain price sources are the cycle fixture's (prices = the fork's
// Chainlink answers); the whitelisted Velora router's code is replaced, on the fork only, by a 623-byte router that pays
// the quoted amount from its own balance (source below); the keeper's address is the production Base keeper's
// (DEPLOYMENTS.md "Keeper registry"), impersonated on the fork: no key is used, nothing is sent to Base; and
// eth_gasPrice answers the fork block's base fee plus a 0.001 gwei tip, as Base does (anvil adds 1 gwei).
//
// Runs only with BASE_FORK_RPC_URL set (the RPC the fork reads from; a public one is enough) and anvil found (ANVIL_BIN,
// ~/.foundry/bin/anvil or PATH): set but anvil missing FAILS. BASE_FORK_BLOCK pins the block (default: latest). The URL
// is never printed: anvil runs --silent and a failure reports its exit code only.
//
// Run: BASE_FORK_RPC_URL=https://mainnet.base.org node --test contracts/order-engine/executor/basket-fork.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { createPublicClient, createWalletClient, custom, encodeAbiParameters, http, keccak256, maxUint256, numberToHex, pad, parseAbi, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { base } from "viem/chains"

import { buildOrderStruct } from "./order-scan.js"
import { BASE, BASE_DECIMALS, BASE_FEEDS, V3_ORDER_FIELDS, makeBasket } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { FAKE_API_URL, V3_EXECUTOR, loadExecutor } from "./executor-cycle.fixture.mjs"

const FORK_RPC = process.env.BASE_FORK_RPC_URL || ""
const realFetch = globalThis.fetch

// Base, read on-chain 2026-12-08 (public RPC, `cast call`): whitelistedExecutors(KEEPER) = true,
// whitelistedRouters(VELORA) = true, paused() = false, tokenUsdFeeds registered for USDC, WETH, cbBTC and USDT.
const KEEPER = "0x71f5AC191587AE132D966a719569b2468e0Aa2E5" // DEPLOYMENTS.md "Keeper registry", Base
const VELORA = "0x6A000F20005980200259B80c5102003040001068" // Velora Augustus V6.2 (swap-route.js: "velora")
const T = 86_400
const HALF = T / 2

// ForkTestRouter, solc 0.8.28, optimizer 200 runs, no metadata (forge build --offline):
//   fallback() external payable {
//     (address tokenIn, address tokenOut, uint256 amountOut) = abi.decode(msg.data, (address, address, uint256));
//     uint256 amountIn = IERC20(tokenIn).allowance(msg.sender, address(this));
//     require(IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "pull");
//     require(IERC20(tokenOut).transfer(msg.sender, amountOut), "pay");
//   }
const ROUTER_RUNTIME =
  "0x60806040525f808061001136826101f9565b604051636eb1769f60e11b815233600482015230602482015292955090935091505f906001600160a01b0385169063dd62ed3e90604401602060405180830381865afa158015610063573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100879190610232565b6040516323b872dd60e01b8152336004820152306024820152604481018290529091506001600160a01b038516906323b872dd906064016020604051808303815f875af11580156100da573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100fe9190610249565b61013c5760405162461bcd60e51b8152600401610133906020808252600490820152631c1d5b1b60e21b604082015260600190565b60405180910390fd5b60405163a9059cbb60e01b8152336004820152602481018390526001600160a01b0384169063a9059cbb906044016020604051808303815f875af1158015610186573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906101aa9190610249565b6101dc5760405162461bcd60e51b815260206004820152600360248201526270617960e81b6044820152606401610133565b005b80356001600160a01b03811681146101f4575f5ffd5b919050565b5f5f5f6060848603121561020b575f5ffd5b610214846101de565b9250610222602085016101de565b9150604084013590509250925092565b5f60208284031215610242575f5ffd5b5051919050565b5f60208284031215610259575f5ffd5b81518015158114610268575f5ffd5b939250505056"

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
])
const FEED = parseAbi(["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"])
const ORDER_EXECUTED = parseAbi(["event OrderExecuted(bytes32 indexed orderHash, address indexed owner, uint8 indexed orderType, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, uint256 fee)"])
const V3_READ = parseAbi(["function dcaExecutions(bytes32) view returns (uint256)", "function whitelistedExecutors(address) view returns (bool)", "function whitelistedRouters(address) view returns (bool)"])

function findAnvil() {
  for (const p of [process.env.ANVIL_BIN, join(homedir(), ".foundry", "bin", "anvil")]) if (p && existsSync(p)) return p
  const which = spawnSync("which", ["anvil"], { encoding: "utf8" })
  return which.status === 0 ? which.stdout.trim() : null
}

/** anvil forked from FORK_RPC on a free-ish port; resolves once it answers. */
async function startAnvil(bin) {
  const port = 20_000 + (process.pid % 20_000)
  const args = ["--fork-url", FORK_RPC, "--port", String(port), "--chain-id", "8453", "--silent"]
  if (process.env.BASE_FORK_BLOCK) args.push("--fork-block-number", String(Number(process.env.BASE_FORK_BLOCK)))
  const proc = spawn(bin, args, { stdio: "ignore" })
  let exited = null
  proc.on("exit", (code) => (exited = code))
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 300; i++) {
    if (exited !== null) throw new Error(`anvil exited with code ${exited}`)
    try {
      const r = await realFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) })
      if (r.ok) return { proc, url }
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  proc.kill()
  throw new Error("anvil did not answer in 30 s")
}

const anvilFile = FORK_RPC ? findAnvil() : null
const skip = !FORK_RPC ? "BASE_FORK_RPC_URL is not set (CI has no RPC): the fork test is not run" : false

test("F.5 fork: one basket on the real V3 executor, ticks 0, 1 and 3 (tick 2 missed), every fill on a stored pick of its tick", { skip, timeout: 900_000 }, async (t) => {
  assert.ok(anvilFile, "BASE_FORK_RPC_URL is set but anvil was not found (ANVIL_BIN, ~/.foundry/bin, PATH)")
  const { proc, url } = await startAnvil(anvilFile)
  try {
    let rid = 0
    const rpc = async (method, params = []) => {
      const r = await realFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) })
      const j = await r.json()
      if (j.error) throw new Error(`${method}: ${j.error.message}`)
      return j.result
    }
    // eth_gasPrice: anvil answers base fee + 1 gwei (its fixed tip suggestion; --gas-price does not change it, measured),
    // which the keeper's Base gas tier rightly SKIPs (NORMAL is 0.05 gwei). The fork answers as Base does: the block's
    // own base fee plus a 0.001 gwei tip. Every other call goes to anvil unchanged.
    const inner = http(url, { fetchFn: realFetch, timeout: 60_000 })({ chain: base })
    const transport = custom({
      async request({ method, params }) {
        if (method !== "eth_gasPrice") return inner.request({ method, params })
        const block = await inner.request({ method: "eth_getBlockByNumber", params: ["latest", false] })
        return numberToHex(BigInt(block.baseFeePerGas) + 1_000_000n)
      },
    })
    const pub = createPublicClient({ chain: base, transport, pollingInterval: 50 })
    const keeperWallet = createWalletClient({ chain: base, account: KEEPER, transport })
    const owner = privateKeyToAccount(keccak256(toHex("teraswap goal 158 fork test: the basket owner (a throwaway key)")))
    const ownerWallet = createWalletClient({ chain: base, account: owner, transport })

    // The fork as found: the keeper and the router are whitelisted, the chain is Base.
    const forkBlock = await pub.getBlock()
    assert.equal(await pub.getChainId(), 8453)
    assert.equal(await pub.readContract({ address: V3_EXECUTOR, abi: V3_READ, functionName: "whitelistedExecutors", args: [KEEPER] }), true)
    assert.equal(await pub.readContract({ address: V3_EXECUTOR, abi: V3_READ, functionName: "whitelistedRouters", args: [VELORA] }), true)

    // deal: write a balance slot found by probing (mapping at slot 0..20, or OpenZeppelin 5's ERC-7201 slot)
    const OZ5 = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n
    const deal = async (token, who, amount) => {
      for (const slot of [...Array.from({ length: 21 }, (_, i) => BigInt(i)), OZ5]) {
        const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, slot]))
        const before = await rpc("eth_getStorageAt", [token, key, "latest"])
        await rpc("anvil_setStorageAt", [token, key, pad(numberToHex(amount), { size: 32 })])
        if ((await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] })) === amount) return
        await rpc("anvil_setStorageAt", [token, key, before])
      }
      throw new Error(`no balance slot found for ${token}`)
    }

    const legTokens = [BASE.WETH, BASE.CBBTC, BASE.USDT]
    await rpc("anvil_impersonateAccount", [KEEPER])
    await rpc("anvil_setBalance", [KEEPER, numberToHex(10n ** 19n)])
    await rpc("anvil_setBalance", [owner.address, numberToHex(10n ** 18n)])
    await rpc("anvil_setCode", [VELORA, ROUTER_RUNTIME])
    await deal(BASE.USDC, owner.address, 10_000n * 10n ** 6n)
    for (const token of legTokens) await deal(token, VELORA, 10n ** BigInt(BASE_DECIMALS[token] + 6))
    const approveHash = await ownerWallet.writeContract({ address: BASE.USDC, abi: ERC20, functionName: "approve", args: [V3_EXECUTOR, maxUint256] })
    assert.equal((await pub.waitForTransactionReceipt({ hash: approveHash })).status, "success")

    // prices: the fork's own Chainlink answers (the keeper's off-chain sources say the same)
    const prices = {}
    for (const token of [BASE.USDC, ...legTokens]) {
      const [, answer] = await pub.readContract({ address: BASE_FEEDS[token], abi: FEED, functionName: "latestRoundData" })
      const dec = await pub.readContract({ address: BASE_FEEDS[token], abi: FEED, functionName: "decimals" })
      prices[token] = Number(answer) / 10 ** Number(dec)
    }

    // the keeper, its clock at the fork's time; the basket's first tick starts two minutes later
    const forkSec = Number(forkBlock.timestamp)
    const t0 = forkSec + 120
    const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: forkSec * 1000 })
    const made = makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 6, tokens: legTokens, router: VELORA, wallet: owner.address.toLowerCase(), referenceUsd: prices })
    const domain = { name: "TeraSwapOrderExecutor", version: "3", chainId: 8453, verifyingContract: V3_EXECUTOR }
    for (const leg of made.legs) {
      leg.signature = await owner.signTypedData({ domain, types: { Order: V3_ORDER_FIELDS }, primaryType: "Order", message: buildOrderStruct(leg.order_data, true) })
    }
    const world = await basketWorld({ loaded, baskets: [made] })
    world.chain.publicClient = pub
    world.chain.walletClient = keeperWallet
    for (const [token, usd] of Object.entries(prices)) world.api.prices.set(token, usd)
    const fakeOut = world.api.out
    world.api.swap = (body) => {
      const quoted = fakeOut(body)
      if (quoted === null) return { status: 422, json: { error: "no route", code: "NO_ROUTE" } }
      const amountOut = (BigInt(quoted) * 1002n) / 1000n // 0.2% over fair: above the executor's oracle floor
      const data = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [body.src, body.dst, amountOut])
      return { status: 200, json: { tx: { to: VELORA, data }, toAmount: amountOut.toString() } }
    }

    // keeper clock and chain clock together; a slot runs three cycles 30 s apart
    const at = async (sec) => {
      world.clock.now = sec * 1000
      const head = Number((await pub.getBlock()).timestamp)
      if (sec > head) {
        await rpc("evm_setNextBlockTimestamp", [numberToHex(sec)])
        await rpc("evm_mine")
      }
    }
    const slot = async (startSec) => {
      for (let k = 0; k < 3; k++) {
        await at(startSec + k * 30)
        await world.cycle({ advanceMs: 0 })
      }
    }
    for (const tick of [0, 1, 3]) {
      await slot(t0 + tick * T + 60)
      await slot(t0 + tick * T + HALF + 60)
    }

    // on a failure below, the keeper's own lines say why (they are redacted: no URL, key or provider text)
    try {
      await checks()
    } catch (err) {
      t.diagnostic(`KEEPER LOG (last 120 lines)\n${world.logs.slice(-120).join("\n")}`)
      // a reverted send, replayed at the block before it: the executor's revert data
      for (const line of world.logs.filter((l) => l.includes("TX reverted: ")).slice(0, 3)) {
        const hash = line.slice(line.indexOf("TX reverted: ") + 13).trim()
        try {
          const tx = await pub.getTransaction({ hash })
          await pub.call({ account: tx.from, to: tx.to, data: tx.input, blockNumber: tx.blockNumber - 1n })
          t.diagnostic(`REPLAY ${hash}: no revert at the block before`)
        } catch (e) {
          let walk = e
          while (walk && !walk.data && walk.cause) walk = walk.cause
          t.diagnostic(`REPLAY ${hash}: ${walk?.data ?? e.shortMessage ?? e.name}`)
        }
      }
      throw err
    }
    async function checks() {
    // the journal: ticks 0, 1 and 3, one row each; tick 2 never written
    const rows = world.db.tables.basket_ticks.filter((r) => r.basket_id === made.basket.id)
    assert.deepEqual(rows.map((r) => r.tick).sort((a, b) => a - b), [0, 1, 3])
    const posted = world.db.requests.filter((q) => q.method === "POST" && q.table === "basket_ticks").map((q) => q.body?.tick ?? (Array.isArray(q.body) ? q.body[0]?.tick : undefined))
    assert.ok(!posted.includes(2), "a row for the missed tick 2 was written")
    const picksIn = (tick, leg) => (rows.find((r) => r.tick === tick)?.picks ?? []).filter((p) => p.leg === leg).length

    // the chain's fills: each in a tick whose row picked that leg, never more than its picks there
    const logs = await pub.getContractEvents({ address: V3_EXECUTOR, abi: ORDER_EXECUTED, eventName: "OrderExecuted", fromBlock: forkBlock.number + 1n })
    const legOf = new Map(made.legs.map((l, i) => [l.order_hash.toLowerCase(), i]))
    const fills = []
    for (const log of logs) {
      const hash = String(log.args?.orderHash ?? "").toLowerCase()
      if (!legOf.has(hash)) continue
      const block = await pub.getBlock({ blockNumber: log.blockNumber })
      fills.push({ leg: legOf.get(hash), tick: Math.floor((Number(block.timestamp) - t0) / T), amountIn: log.args.amountIn.toString(), amountOut: log.args.amountOut.toString() })
    }
    const perTickLeg = new Map()
    for (const f of fills) perTickLeg.set(`${f.tick}:${f.leg}`, (perTickLeg.get(`${f.tick}:${f.leg}`) ?? 0) + 1)
    for (const [key, n] of perTickLeg) {
      const [tick, leg] = key.split(":").map(Number)
      assert.notEqual(tick, 2, "a fill in the missed tick 2")
      assert.ok(n <= picksIn(tick, leg), `tick ${tick} leg ${leg}: ${n} fill(s), ${picksIn(tick, leg)} pick(s)`)
    }

    // per leg: the executor's count = the row's dca_executed = the leg's picks in the journal
    const perLeg = []
    for (const [i, leg] of made.legs.entries()) {
      const onChain = Number(await pub.readContract({ address: V3_EXECUTOR, abi: V3_READ, functionName: "dcaExecutions", args: [leg.order_hash] }))
      const row = world.db.tables.orders.find((o) => o.id === leg.id)
      const picks = rows.reduce((n, r) => n + (r.picks ?? []).filter((p) => p.leg === i).length, 0)
      perLeg.push({ leg: i, onChain, dcaExecuted: row.dca_executed, picks })
      assert.equal(onChain, row.dca_executed, `leg ${i}: ${onChain} on the chain, ${row.dca_executed} in its row`)
      assert.equal(row.dca_executed, picks, `leg ${i}: ${row.dca_executed} executed, ${picks} picks in the journal`)
    }
    assert.ok(fills.length >= 3, `only ${fills.length} fill(s) on the chain`)
    // the owner's tokens moved: USDC out, every leg that filled delivered its token
    const usdcLeft = await pub.readContract({ address: BASE.USDC, abi: ERC20, functionName: "balanceOf", args: [owner.address] })
    assert.ok(usdcLeft < 10_000n * 10n ** 6n)
    const received = []
    for (const [i, token] of legTokens.entries()) {
      const bal = await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [owner.address] })
      received.push(bal.toString())
      if (perLeg[i].onChain > 0) assert.ok(bal > 0n, `leg ${i} filled but the owner holds none of its token`)
    }
    t.diagnostic(`FORK ${JSON.stringify({ forkBlock: Number(forkBlock.number), ticks: rows.map((r) => ({ tick: r.tick, picks: (r.picks ?? []).map((p) => p.leg) })), fills, perLeg, usdcSpent: (10_000n * 10n ** 6n - usdcLeft).toString(), received, cycles: world.cycles })}`)
    }
  } finally {
    proc.kill()
  }
})
