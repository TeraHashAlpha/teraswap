/**
 * [fix/script-stdout-truncated-on-exit] Test preload for plan.ts and verify.ts (`node --import <this> ...`): replaces globalThis.fetch
 * with an in-process JSON-RPC node, so the scripts run offline against the REAL config and docs/DEPLOYMENTS.md.
 *
 * What it answers: eth_chainId (by the RPC URL), eth_getCode (empty only for the sentinel's dead address), and the eth_calls plan.ts
 * makes: admin, TIMELOCK_*, tokenUsdFeeds (registered exactly as the config says for the enabled phase-0 rows, unregistered for the
 * rest), ERC-20 and feed decimals, latestRoundData (fresh, 1.00), and description(). description() returns the config text followed by
 * PAD_CHARS filler for the rows that are not phase-0: that row is then BLOCKED, and plan.ts prints the long text in its JSON (twice),
 * which is what makes the report bigger than a pipe. Nothing here is a claim about a chain.
 *
 * [goal 160c] It also answers `owner()` and `aggregator()` of a feed proxy with addresses DERIVED from the feed (keccak of a label and
 * the feed; none typed), each with one byte of code. Options, read from the script's argv (SYMBOL = a row of the config, RPC 2 = the
 * second URL of the chain, publicnode):
 *   --pad=N                     filler length; 0 = the config's description exactly, so no row is BLOCKED for it
 *   --unregistered=A,B          every enabled row is registered as the config says EXCEPT these (empty = all registered);
 *                               without the option only the phase-0 rows are
 *   --owner-no-code=SYMBOL      the owner of that row's feed has no code (both RPCs)
 *   --owner-differs=SYMBOL      RPC 2 names another owner
 *   --aggregator-differs=SYMBOL RPC 2 names another aggregator
 *   --owner-fails=SYMBOL        RPC 2 answers owner() with an error
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const viem = createRequire(resolve(ROOT, 'package.json'))('viem')
const { parseAbi, decodeFunctionData, encodeFunctionResult, keccak256, toBytes, getAddress } = viem
const config = JSON.parse(readFileSync(resolve(ROOT, 'src/config/dca-feed-registrations.json'), 'utf8'))
const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const PAD_CHARS = Number(option('pad') ?? 8000)
const UNREGISTERED = option('unregistered')?.split(',')

const ABI = parseAbi([
  'function admin() view returns (address)',
  'function TIMELOCK_ORACLE_CHANGE() view returns (uint256)',
  'function TIMELOCK_GRACE() view returns (uint256)',
  'function tokenUsdFeeds(address) view returns (address feed,uint8 feedDecimals,uint8 tokenDecimals,uint256 maxStaleness,bool registered)',
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
  'function owner() view returns (address)',
  'function aggregator() view returns (address)',
])

const deployments = readFileSync(resolve(ROOT, 'docs/DEPLOYMENTS.md'), 'utf8').split('\n')
const hex = /`(0x[0-9a-fA-F]{40})`/
const admin = deployments.find((l) => l.startsWith('|') && l.includes('Contract admin')).match(hex)[1]
const dead = getAddress('0x' + keccak256(toBytes('dca-feeds negative control')).slice(26)).toLowerCase()

// Keyed per chain: one token address can be a row of both chains (ZRO), enabled on one and disabled on the other.
const BASE = '8453', ARBITRUM = '42161'
const chainOf = (url) => (String(url).includes('base') ? BASE : ARBITRUM)
const rowsByToken = new Map()
const rowsByFeed = new Map()
for (const [chainId, chain] of Object.entries(config.chains)) {
  for (const r of chain.rows) { rowsByToken.set(`${chainId}|${r.token.toLowerCase()}`, r); rowsByFeed.set(`${chainId}|${r.feed.toLowerCase()}`, r) }
}
const ZERO = '0x' + '00'.repeat(20)
const derived = (what, feed) => getAddress('0x' + keccak256(toBytes(`plan-rpc-stub ${what} ${feed.toLowerCase()}`)).slice(26))
const bareOwners = new Set(Object.values(config.chains).flatMap((c) => c.rows)
  .filter((r) => r.symbol === option('owner-no-code')).map((r) => derived('owner', r.feed).toLowerCase()))
const isRegistered = (r) => r.enabled && (UNREGISTERED ? !UNREGISTERED.includes(r.symbol) : r.phase === 0)

function ethCall(url, to, data) {
  const { functionName, args } = decodeFunctionData({ abi: ABI, data })
  const second = String(url).includes('publicnode')
  const rowOfToken = (a) => rowsByToken.get(`${chainOf(url)}|${String(a).toLowerCase()}`)
  const rowOfFeed = (a) => rowsByFeed.get(`${chainOf(url)}|${String(a).toLowerCase()}`)
  const enc = (result) => encodeFunctionResult({ abi: ABI, functionName, result })
  const now = BigInt(Math.floor(Date.now() / 1000))
  switch (functionName) {
    case 'admin': return enc(admin)
    case 'TIMELOCK_ORACLE_CHANGE': return enc(172800n)
    case 'TIMELOCK_GRACE': return enc(604800n)
    case 'tokenUsdFeeds': {
      const r = rowOfToken(args[0])
      return r && isRegistered(r)
        ? enc([r.feed, r.decimals, r.tokenDecimals, BigInt(r.maxStaleness ?? 0), true])
        : enc([ZERO, 0, 0, 0n, false])
    }
    case 'decimals': {
      const feed = rowOfFeed(to)
      if (feed) return enc(feed.decimals)
      return enc(rowOfToken(to)?.tokenDecimals ?? 18)
    }
    case 'description': {
      const r = rowOfFeed(to)
      return enc(r && (r.phase === 0 || PAD_CHARS === 0) ? r.description : `${r?.description ?? 'X / USD'} ${'x'.repeat(PAD_CHARS)}`)
    }
    case 'owner':
    case 'aggregator': {
      const hit = (name) => second && option(name) !== undefined && rowOfFeed(to)?.symbol === option(name)
      if (functionName === 'owner' && hit('owner-fails')) throw new Error('plan-rpc-stub: owner() refused on purpose')
      return enc(derived(hit(`${functionName}-differs`) ? `other ${functionName}` : functionName, to))
    }
    case 'latestRoundData': return enc([1n, 100000000n, now, now, 1n])
    default: throw new Error(`plan-rpc-stub: no answer for ${functionName}`)
  }
}

function answer(url, call) {
  const id = call.id
  try {
    const [p0] = call.params ?? []
    switch (call.method) {
      case 'eth_chainId': return { jsonrpc: '2.0', id, result: `0x${Number(chainOf(url)).toString(16)}` }
      case 'eth_getCode': return { jsonrpc: '2.0', id, result: String(p0).toLowerCase() === dead || bareOwners.has(String(p0).toLowerCase()) ? '0x' : '0x60' }
      case 'eth_call': return { jsonrpc: '2.0', id, result: ethCall(url, p0.to, p0.data) }
      default: return { jsonrpc: '2.0', id, error: { code: -32601, message: `plan-rpc-stub: no ${call.method}` } }
    }
  } catch (e) {
    return { jsonrpc: '2.0', id, error: { code: -32000, message: e.message } }
  }
}

globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body)
  const payload = Array.isArray(body) ? body.map((c) => answer(url, c)) : answer(url, body)
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}
