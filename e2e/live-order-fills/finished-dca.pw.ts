/**
 * [fix/dca-finished-order-shown-incomplete] The owner's DCA in a real browser, v1 and v2, against a production build whose
 * orders routes are the REAL ones on the local PostgREST shim (this folder's playwright.config.ts). LOCAL ONLY: no workflow
 * runs it. It produces the goal's evidence 4: screenshots, before (CAPTURE_APP_DIR=origin/main tree) and after (this tree).
 *
 * The owner's order: USDC to ETHFI on Base, 3 buys, created 2026-11-16 14:44 UTC, fills 14:45 / 15:46 / 16:47.
 * Every scenario starts the same way: the browser stores its copy while the order is live at 1 of 3 (the wallet signs the
 * read message, the signed list answers). Then the keeper finishes it (row `executed`, 3 of 3, three confirmed fills) and a
 * NEW tab opens DCA > Positions with no read signature in its sessionStorage (the stored copy still decrypts: its key is
 * derived from the wallet address) and a wallet that REFUSES the read prompt, the owner's situation.
 *   a. stale active copy: the copy still says active 1 of 3. origin/main also gets Cancel pressed (the review only).
 *   b. cancelled copy: before the keeper finishes, Cancel is confirmed in the first tab (the stub wallet accepts the
 *      transaction and signs the removal message), so the copy says `cancelled` 1 of 3: on origin/main that is the owner's
 *      screen of 2026-11-29 ("CANCELLED", REMOVE, a receipt listing 3 fills).
 * [round 2, A115 S-2] c and d: Cancel is confirmed in the first tab as in b, but the keeper does NOT finish the order: the row stays
 * live at 1 of 3 (the keeper never writes `cancelled`), and the executor's own record decides (`cancelledOrders[hash]`, read through
 * Multicall3 by src/lib/order-engine/chain-cancelled.ts; this stub chain answers it). Same new tab, no read signature.
 *   c. cancel never mined: `cancelledOrders[hash]` is false. After: live again, "Last known: 1 of 3 buys. Could not be refreshed.",
 *      Cancel offered (pressed: the review opens, nothing is confirmed).
 *   d. cancel mined, the row still live: `cancelledOrders[hash]` is true. After: Cancelled, no Cancel.
 * The stub chain serves each fill's receipt with its `OrderExecuted` log from the V3 executor, so "View receipt" builds.
 *
 * Out: `ORDERS_E2E_OUT` (default: no files), `<tree>-<ui>-<scenario>-<step>.png` and `report-<tree>-<ui>-<scenario>.json`
 * (row text, receipt text, prompts and transactions in the new tab, the orders reads). No signature value is ever written.
 * The wallet stub holds the published Anvil key #0. Nothing leaves the machine: the capture refuses every third-party host.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, multicall3Abi, parseAbi, toFunctionSelector, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Capture, launchApp, settle, type ApiOverride } from '../third-party-hosts/rig'
import { answerRpc, cowFlowOverride } from '../third-party-hosts/cow-flow'
import { makeExecutionRow, makeOrderRow, prng } from '../../src/test-utils/orders-db-fixture'
import type { Row } from '../../src/test-utils/fake-postgrest'
import { startPostgrestStub, type StubDb } from './postgrest-stub'
import { DB_PORT, UPSTREAM_PORT, V1_URL, V2_URL } from './playwright.config'

// Published Anvil/Hardhat default account #0 (value-allowlisted in .gitleaks.toml): NOT a secret.
const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const WALLET = account.address.toLowerCase()
const CONNECTED = /0xf3(9f)?(…|\.\.\.)2266/i
const TREE = process.env.CAPTURE_APP_DIR ? 'before' : 'after'

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const ETHFI_BASE = '0x6C240DDA6b5c336DF09A4D011139beAAa1eA2Aa2'
// The build's NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE (docs/DEPLOYMENTS.md, Base OrderExecutor V3): the receipt builder only
// decodes an `OrderExecuted` log emitted by a wired executor.
const V3_BASE = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'
const ROUTER = '0x6A000F20005980200259B80c5102003040001068'
const KEEPER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const ZERO = '0x0000000000000000000000000000000000000000'
const CREATED_AT = '2026-11-16T14:44:00.000Z'
const FILL_TIMES = ['2026-11-16T14:45:00.000Z', '2026-11-16T15:46:00.000Z', '2026-11-16T16:47:00.000Z']
// Live long enough that origin/main has no other reason to treat the copy as over.
const EXPIRY_S = Math.floor(Date.now() / 1000) + 30 * 86_400
const CANCEL_TX = `0x${'c4'.repeat(32)}`

const ORDER_EXECUTED = {
  type: 'event',
  name: 'OrderExecuted',
  inputs: [
    { name: 'orderHash', type: 'bytes32', indexed: true },
    { name: 'owner', type: 'address', indexed: true },
    { name: 'orderType', type: 'uint8', indexed: true },
    { name: 'tokenIn', type: 'address', indexed: false },
    { name: 'tokenOut', type: 'address', indexed: false },
    { name: 'amountIn', type: 'uint256', indexed: false },
    { name: 'amountOut', type: 'uint256', indexed: false },
    { name: 'fee', type: 'uint256', indexed: false },
  ],
} as const

let db: StubDb
let upstream: Server
const orders: Row[] = []
const fills: Row[] = []
let order: Row
let allFills: Row[] = []
const chainReceipts = new Map<string, Record<string, unknown>>()

function ownersOrder(rand: () => number): Row {
  return makeOrderRow(rand, {
    id: '6f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d',
    wallet: WALLET,
    status: 'active',
    order_type: 'dca',
    chain_id: 8453,
    token_in: USDC_BASE.toLowerCase(),
    token_out: ETHFI_BASE.toLowerCase(),
    token_in_symbol: 'USDC',
    token_out_symbol: 'ETHFI',
    token_in_decimals: 6,
    token_out_decimals: 18,
    amount_in: '30000000',
    min_amount_out: '0',
    target_price: '0',
    price_feed: ZERO,
    expiry: EXPIRY_S,
    nonce: 7,
    router: ROUTER.toLowerCase(),
    order_hash: `0x${'5a17'.repeat(16)}`,
    dca_interval: 3600,
    dca_total: 3,
    dca_executed: 1,
    floor_tier: null,
    floor_ack_at: null,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    // The browser reads `order_data` as the on-chain order: bigints are stored as decimal strings.
    order_data: {
      owner: account.address, tokenIn: USDC_BASE, tokenOut: ETHFI_BASE, amountIn: '30000000', minAmountOut: '0', maxSlippageBps: 300,
      orderType: 2, condition: 0, targetPrice: '0', priceFeed: ZERO, expiry: String(EXPIRY_S), nonce: '7', router: ROUTER,
      routerDataHash: `0x${'00'.repeat(32)}`, dcaInterval: '3600', dcaTotal: '3',
    },
  })
}

/** The fill's transaction receipt as Base would return it: one `OrderExecuted` log from the V3 executor, its amounts = the row's. */
function fillReceipt(fill: Row, n: number): Record<string, unknown> {
  const blockNumber = toHex(23_000_000 + n)
  const blockHash = `0x${String(n).repeat(64)}`
  const topics = encodeEventTopics({
    abi: [ORDER_EXECUTED],
    eventName: 'OrderExecuted',
    args: { orderHash: order.order_hash as Hex, owner: account.address, orderType: 2 },
  })
  const amountIn = BigInt(String(fill.amount_in))
  const data = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
    [USDC_BASE, ETHFI_BASE, amountIn, BigInt(String(fill.amount_out)), amountIn / 1000n],
  )
  const tx = fill.tx_hash as string
  return {
    transactionHash: tx, transactionIndex: '0x0', blockHash, blockNumber, from: KEEPER, to: V3_BASE, contractAddress: null,
    cumulativeGasUsed: '0x493e0', gasUsed: '0x493e0', effectiveGasPrice: '0x989680', status: '0x1', type: '0x2', logsBloom: `0x${'00'.repeat(256)}`,
    logs: [{ address: V3_BASE.toLowerCase(), topics, data, blockNumber, blockHash, transactionHash: tx, transactionIndex: '0x0', logIndex: '0x0', removed: false }],
  }
}

// [round 2] The executor's cancel records, as src/lib/order-engine/abi.ts names them (v2 and v3).
const CANCEL_RECORDS = parseAbi([
  'function cancelledOrders(bytes32 orderHash) view returns (bool)',
  'function isNonceUsed(address owner, uint256 nonce) view returns (bool)',
  'function invalidatedNonces(address owner) view returns (uint256)',
])
const CANCEL_SELECTORS = new Set(CANCEL_RECORDS.map((f) => toFunctionSelector(f)))
/** Order hashes (lowercase) the executor records as cancelled, per scenario. */
const chainCancelled = new Set<string>()
/** Every read of the cancel records (one Multicall3 eth_call each): the order hashes it asked about. */
const chainCancelReads: string[][] = []

const isCancelRecord = (data: Hex) => CANCEL_SELECTORS.has(data.slice(0, 10).toLowerCase())
/** The calls of a Multicall3 aggregate3, or null for any other call. */
function aggregate3Calls(data: Hex) {
  try {
    const outer = decodeFunctionData({ abi: multicall3Abi, data })
    return outer.functionName === 'aggregate3' ? outer.args[0] : null
  } catch {
    return null
  }
}
/** Whether this call reads a cancel record, itself or inside a (nested: the client may batch) aggregate3. */
function readsCancelRecords(data: Hex): boolean {
  if (isCancelRecord(data)) return true
  return (aggregate3Calls(data) ?? []).some((c) => readsCancelRecords(c.callData))
}

/**
 * One eth_call. The executor's cancel records are answered from `chainCancelled` (no nonce is used); an aggregate3 holding one is
 * answered call by call (the app's other reads may share it: the client batches); every other call is the shared stub chain's.
 */
function answerEthCall(chainId: number, to: string, data: Hex): Hex | null {
  if (isCancelRecord(data)) {
    const inner = decodeFunctionData({ abi: CANCEL_RECORDS, data })
    if (inner.functionName === 'cancelledOrders') {
      return encodeFunctionResult({ abi: CANCEL_RECORDS, functionName: 'cancelledOrders', result: chainCancelled.has(String(inner.args[0]).toLowerCase()) })
    }
    if (inner.functionName === 'isNonceUsed') return encodeFunctionResult({ abi: CANCEL_RECORDS, functionName: 'isNonceUsed', result: false })
    return encodeFunctionResult({ abi: CANCEL_RECORDS, functionName: 'invalidatedNonces', result: 0n })
  }
  const calls = readsCancelRecords(data) ? aggregate3Calls(data) : null
  if (calls) {
    const results = calls.map((c) => {
      const r = answerEthCall(chainId, c.target, c.callData)
      return { success: r !== null, returnData: r ?? ('0x' as Hex) }
    })
    return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results })
  }
  const shared = answerRpc(chainId, { id: 0, method: 'eth_call', params: [{ to, data }, 'latest'] }) as { result?: Hex }
  return shared.result ?? null
}

/** The order hashes one eth_call asks `cancelledOrders` about (nested aggregate3 included). */
function cancelHashesAsked(data: Hex): string[] {
  if (isCancelRecord(data)) {
    const inner = decodeFunctionData({ abi: CANCEL_RECORDS, data })
    return inner.functionName === 'cancelledOrders' ? [String(inner.args[0]).toLowerCase()] : []
  }
  return (aggregate3Calls(data) ?? []).flatMap((c) => cancelHashesAsked(c.callData))
}

function answerChain(chainId: number, call: { id?: unknown; method?: string; params?: unknown[] }) {
  if (call.method === 'eth_call') {
    const [tx] = (call.params ?? []) as Array<{ to?: string; data?: Hex; input?: Hex }>
    const data = (tx?.data ?? tx?.input ?? '0x') as Hex
    if (tx?.to && readsCancelRecords(data)) {
      // Only the app's cancelled-order read (it always asks `cancelledOrders`); its nonce reads of before round 2 are not counted.
      const asked = cancelHashesAsked(data)
      if (asked.length > 0) chainCancelReads[chainCancelReads.length] = asked
      const result = answerEthCall(chainId, tx.to, data)
      return result === null
        ? { jsonrpc: '2.0', id: call.id, error: { code: 3, message: 'execution reverted', data: '0x' } }
        : { jsonrpc: '2.0', id: call.id, result }
    }
  }
  if (call.method === 'eth_getTransactionReceipt') {
    const known = chainReceipts.get(String(call.params?.[0]).toLowerCase())
    if (known) return { jsonrpc: '2.0', id: call.id, result: known }
  }
  return answerRpc(chainId, call as never)
}

test.beforeAll(async () => {
  const rand = prng(20261204)
  order = ownersOrder(rand)
  allFills = [1, 2, 3].map((n) => ({ ...makeExecutionRow(rand, order, n), created_at: FILL_TIMES[n - 1], amount_in: '10000000' }))
  allFills.forEach((f, i) => chainReceipts.set(String(f.tx_hash).toLowerCase(), fillReceipt(f, i + 1)))
  db = await startPostgrestStub(DB_PORT, { orders, order_executions: fills })
  upstream = createServer((req, res) => {
    const chainId = Number(req.url?.split('/')[1]) || 1
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      if (req.method !== 'POST') return void res.writeHead(200).end('upstream stub ok')
      let body: unknown
      try {
        body = JSON.parse(raw)
      } catch {
        return void res.writeHead(400).end()
      }
      const answer = Array.isArray(body) ? body.map((b) => answerChain(chainId, b)) : answerChain(chainId, body as never)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((done) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', done))
})

test.afterAll(async () => {
  await db.close()
  await new Promise<void>((done) => upstream.close(() => done()))
})

/** The database as it was while the order ran, then as the keeper left it. Rows are served by reference. */
function serverHolds(state: 'live 1 of 3' | 'executed 3 of 3') {
  orders.length = 0
  fills.length = 0
  if (state === 'live 1 of 3') {
    orders.push({ ...order, status: 'active', dca_executed: 1, tx_hash: allFills[0].tx_hash, amount_out: allFills[0].amount_out, executed_at: null })
    fills.push(allFills[0])
  } else {
    orders.push({ ...order, status: 'executed', dca_executed: 3, tx_hash: allFills[2].tx_hash, amount_out: allFills[2].amount_out, executed_at: FILL_TIMES[2] })
    fills.push(...allFills)
  }
}

type Wallet = { refuse: boolean; prompts: string[]; sends: string[] }

/** A wallet stub on Base. `refuse`: every prompt (typed data and transactions) is refused the way an injected wallet refuses (4001). */
async function installWallet(context: BrowserContext, wallet: Wallet) {
  await context.exposeBinding('__e2eSign', async (_src, typedJson: string) => {
    const typed = JSON.parse(typedJson) as { domain: Record<string, unknown>; types: Record<string, Array<{ name: string; type: string }>>; primaryType: string; message: Record<string, unknown> }
    wallet.prompts.push(typed.primaryType)
    if (wallet.refuse) return null
    const { EIP712Domain: _domain, ...types } = typed.types
    const message: Record<string, unknown> = { ...typed.message }
    for (const f of types[typed.primaryType] ?? []) if (/^u?int/.test(f.type)) message[f.name] = BigInt(String(message[f.name]))
    return account.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message } as never)
  })
  await context.exposeBinding('__e2eSend', async (_src, method: string) => {
    wallet.sends.push(method)
    return wallet.refuse ? null : CANCEL_TX
  })
  await context.addInitScript(
    ({ address }) => {
      let chain = '0x2105'
      const listeners: Record<string, Array<(...a: unknown[]) => void>> = {}
      const w = window as unknown as { __e2eSign: (j: string) => Promise<string | null>; __e2eSend: (m: string) => Promise<string | null> }
      const refused = () => Object.assign(new Error('User rejected the request.'), { code: 4001 })
      const provider = {
        isMetaMask: true,
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          switch (method) {
            case 'eth_accounts':
            case 'eth_requestAccounts':
              return [address]
            case 'eth_chainId':
              return chain
            case 'net_version':
              return String(parseInt(chain, 16))
            case 'wallet_switchEthereumChain':
              chain = (params?.[0] as { chainId: string }).chainId
              for (const l of listeners.chainChanged ?? []) l(chain)
              return null
            case 'wallet_getPermissions':
            case 'wallet_requestPermissions':
              return [{ parentCapability: 'eth_accounts' }]
            case 'eth_signTypedData_v4': {
              const sig = await w.__e2eSign(String(params?.[1]))
              if (sig === null) throw refused()
              return sig
            }
            case 'eth_sendTransaction':
            case 'eth_sendRawTransaction': {
              const hash = await w.__e2eSend(method)
              if (hash === null) throw refused()
              return hash
            }
            default:
              return null
          }
        },
        on: (event: string, l: (...a: unknown[]) => void) => void (listeners[event] ??= []).push(l),
        removeListener: (event: string, l: (...a: unknown[]) => void) => void (listeners[event] = (listeners[event] ?? []).filter((x) => x !== l)),
      }
      const info = { uuid: '00000000-0000-4000-8000-0000000000ab', name: 'MetaMask', icon: 'data:image/svg+xml;base64,PHN2Zy8+', rdns: 'io.metamask' }
      const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }))
      window.addEventListener('eip6963:requestProvider', announce)
      announce()
      ;(window as unknown as { ethereum: unknown }).ethereum = provider
      try {
        localStorage.setItem('wagmi.recentConnectorId', '"io.metamask"')
        localStorage.setItem('wagmi.io.metamask.connected', 'true')
      } catch {}
    },
    { address: account.address },
  )
}

const UIS = [{ ui: 'v1', baseURL: V1_URL }, { ui: 'v2', baseURL: V2_URL }] as const
const SCENARIOS = [
  { key: 'a', name: 'stale active copy' },
  { key: 'b', name: 'copy cancelled while the order ran' },
  { key: 'c', name: 'cancel never mined, the row still live' },
  { key: 'd', name: 'cancel mined, the row still live' },
] as const

/** DCA > Positions. */
async function openPositions(page: Page, ui: 'v1' | 'v2', baseURL: string) {
  await page.goto(`${baseURL}${ui === 'v2' ? '/dca' : '/'}`, { waitUntil: 'load' })
  await settle(page, 2_000)
  await launchApp(page)
  await expect.poll(() => page.locator('header').first().innerText(), { message: 'the wallet is connected', timeout: 20_000 }).toMatch(CONNECTED)
  if (ui === 'v1') await page.getByRole('button', { name: /^DCA$/ }).first().click({ timeout: 10_000 })
  const positions = ui === 'v2' ? page.getByRole('tab', { name: /^Positions/ }) : page.getByRole('button', { name: /^Positions/ })
  await positions.first().click({ timeout: 15_000 })
}
/** The owner's row (v2: its `data-order-id`; v1: the smallest card naming the pair and its buys). */
function rowText(page: Page, ui: 'v1' | 'v2'): Promise<string> {
  if (ui === 'v2') return page.locator(`[data-order-id="${order.id}"]`).first().innerText().catch(() => '')
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll('div,article,li')].filter((el) => /USDC/.test(el.textContent ?? '') && /ETHFI/.test(el.textContent ?? '') && / buys/.test(el.textContent ?? ''))
    const smallest = cards.sort((a, b) => (a.textContent ?? '').length - (b.textContent ?? '').length)[0]
    return (smallest as HTMLElement | undefined)?.innerText ?? ''
  })
}
const cancelButton = (page: Page, ui: 'v1' | 'v2') => (ui === 'v2' ? page.getByTestId('order-cancel') : page.getByRole('button', { name: /^Cancel$/ }))
const REVIEW = '[data-sheet="dca-cancel"], [role="dialog"][aria-label="Review order cancellation"]'

for (const { ui, baseURL } of UIS) {
  for (const scenario of SCENARIOS) {
    const finishes = scenario.key === 'a' || scenario.key === 'b'
    test(`${TREE} · ${ui} · ${scenario.key}: ${scenario.name}, ${finishes ? 'the keeper finishes' : 'the row stays live'}, a new tab with no read signature`, async ({ browser }) => {
      chainCancelled.clear()
      const out = process.env.ORDERS_E2E_OUT
      const shot = async (page: Page, step: string) => {
        if (!out) return
        mkdirSync(out, { recursive: true })
        await page.screenshot({ path: join(out, `${TREE}-${ui}-${scenario.key}-${step}.png`), fullPage: true }).catch(() => {})
      }
      const context = await browser.newContext({ viewport: { width: 1280, height: 1100 }, serviceWorkers: 'block' })
      const wallet: Wallet = { refuse: false, prompts: [], sends: [] }
      const reads: string[] = []
      const capture = new Capture(new URL(baseURL).origin)
      const override: ApiOverride = (url, request) => (url.pathname === '/api/rpc' ? null : cowFlowOverride(url, request))
      capture.apiOverride = override
      await capture.install(context)
      // Registered AFTER the capture's catch-all, so it runs first: the orders routes are the REAL ones.
      await context.route(/\/api\/orders(\/|\?|$)/, (route) => route.continue())
      await installWallet(context, wallet)
      try {
        // 1. The copy is stored while the order is live at 1 of 3 (the wallet signs; the signed list answers).
        serverHolds('live 1 of 3')
        const first = await context.newPage()
        await capture.installPage(first)
        await openPositions(first, ui, baseURL)
        await expect.poll(() => rowText(first, ui), { message: 'the live order shows 1 of 3', timeout: 30_000 }).toMatch(/1 of 3 buys/)
        await settle(first, 1_500)
        await shot(first, '1-stored-while-live')
        if (scenario.key !== 'a') {
          await cancelButton(first, ui).first().click({ timeout: 10_000 })
          await first.getByRole('button', { name: /^Confirm: Cancel Order$/i }).first().click({ timeout: 10_000 })
          await expect.poll(() => rowText(first, ui), { message: 'the copy is cancelled', timeout: 20_000 }).toMatch(/cancelled/i)
          await settle(first, 1_500)
          await shot(first, '1b-cancelled-while-live')
        }
        await first.close()

        // 2. a, b: the keeper finishes it. c, d: the row stays live, and the chain says whether the cancel landed.
        // 3. A new tab, no read signature, every prompt refused.
        serverHolds(finishes ? 'executed 3 of 3' : 'live 1 of 3')
        if (scenario.key === 'd') chainCancelled.add(String(order.order_hash).toLowerCase())
        const chainReadsBefore = chainCancelReads.length
        wallet.refuse = true
        const promptsBefore = wallet.prompts.length
        const sendsBefore = wallet.sends.length
        // Scenario b's setup (Cancel confirmed while the order ran) PATCHes the row through the cancel route; the shim has no
        // PATCH, and the row is replaced right above anyway. The check below covers the new tab; the setup's are reported.
        const unmappedBefore = db.unmapped.length
        const page = await context.newPage()
        await capture.installPage(page)
        page.on('response', (res) => {
          const u = new URL(res.url())
          if (u.pathname.startsWith('/api/orders')) reads.push(`${res.request().method()} ${u.pathname.replace(order.id, ':id')}${u.searchParams.get('hashes') ? ' hashes' : ''}${u.searchParams.get('status') ? ` status=${u.searchParams.get('status')}` : ''} -> ${res.status()}`)
        })
        await openPositions(page, ui, baseURL)
        await expect.poll(() => rowText(page, ui), { message: 'the owner\'s row is on screen', timeout: 30_000 }).toMatch(/of 3 buys/)
        if (TREE === 'after' && !finishes) {
          await expect.poll(() => chainCancelReads.length - chainReadsBefore, { message: 'the new tab reads the executor\'s record', timeout: 30_000 }).toBeGreaterThan(0)
        }
        await settle(page, 4_000)
        const row = await rowText(page, ui)
        await shot(page, finishes ? '2-after-the-keeper-finished' : '2-new-tab-row-still-live')

        let receiptText = 'no View receipt'
        const receipt = page.getByRole('button', { name: 'View receipt' })
        if ((await receipt.count()) > 0) {
          await receipt.first().click()
          await settle(page, 4_000)
          receiptText = await page.locator('[role="dialog"]').last().innerText().catch(() => 'no dialog')
          await shot(page, '3-receipt')
          await page.getByRole('button', { name: /^close$/i }).last().click({ timeout: 5_000 }).catch(() => page.keyboard.press('Escape'))
          await settle(page, 1_000)
        }

        const cancelOffered = (await cancelButton(page, ui).count()) > 0
        let cancelReview = 'not offered'
        if (cancelOffered) {
          await cancelButton(page, ui).first().click()
          await settle(page, 2_000)
          cancelReview = (await page.locator(REVIEW).count()) > 0 ? 'review opened (not confirmed)' : 'no review'
          await shot(page, '4-cancel-pressed')
        }

        const report = {
          tree: TREE, ui, scenario: scenario.name, row, receipt: receiptText, cancelOffered, cancelReview,
          promptsInTheNewTab: wallet.prompts.slice(promptsBefore), transactionsInTheNewTab: wallet.sends.slice(sendsBefore),
          chainCancelled: [...chainCancelled], chainCancelReadsInTheNewTab: chainCancelReads.slice(chainReadsBefore),
          transactionsInTheFirstTab: wallet.sends.slice(0, sendsBefore), ordersReads: reads, dbUnmappedInTheNewTab: db.unmapped.slice(unmappedBefore), dbUnmappedInTheSetup: db.unmapped.slice(0, unmappedBefore),
        }
        if (out) writeFileSync(join(out, `report-${TREE}-${ui}-${scenario.key}.json`), `${JSON.stringify(report, null, 1)}\n`)
        expect(db.unmapped.slice(unmappedBefore), 'the PostgREST shim served every request the new tab made').toEqual([])
        expect(wallet.sends.slice(sendsBefore), 'no transaction is sent from the new tab').toEqual([])
        if (TREE === 'after' && finishes) {
          expect(row).toMatch(/3 of 3 buys/)
          expect(row).toMatch(/Completed/i)
          expect(cancelOffered).toBe(false)
          expect(receiptText).toMatch(/Completed/)
          expect(receiptText).toMatch(/#3/)
        }
        if (TREE === 'after' && scenario.key === 'c') {
          expect(row).toMatch(/Last known: 1 of 3 buys\. Could not be refreshed\./)
          expect(row).not.toMatch(/cancelled/i)
          expect(cancelOffered).toBe(true)
          expect(cancelReview).toBe('review opened (not confirmed)')
          // one read at the load (once per load, whatever the poll does), one when Cancel is pressed
          expect(chainCancelReads.slice(chainReadsBefore)).toEqual([[String(order.order_hash).toLowerCase()], [String(order.order_hash).toLowerCase()]])
        }
        if (TREE === 'after' && scenario.key === 'd') {
          expect(row).toMatch(/cancelled/i)
          expect(row).toMatch(/1 of 3 buys/)
          expect(cancelOffered).toBe(false)
          expect(chainCancelReads.slice(chainReadsBefore)).toEqual([[String(order.order_hash).toLowerCase()]]) // once per load
        }
      } catch (err) {
        // What the page showed when a step failed (screenshots only, under ORDERS_E2E_OUT).
        for (const [i, p] of context.pages().entries()) await shot(p, `failed-${i}`)
        throw err
      } finally {
        await capture.close(context)
      }
    })
  }
}
