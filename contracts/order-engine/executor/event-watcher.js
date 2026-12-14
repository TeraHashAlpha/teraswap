/**
 * On-chain event watcher for TeraSwap admin events.
 *
 * Polls for contract events every 30 seconds using viem's getLogs (every 5 minutes while the
 * keeper has no active orders — [PERF-KEEPER-IDLE-BACKOFF], see idle-backoff.js).
 * Sends Telegram alerts for governance-critical events (timelock, pause, admin transfer).
 *
 * Supports monitoring multiple contracts (e.g. OrderExecutor + FeeCollector) with ONE
 * eth_getLogs per poll. Each contract's logs are tagged with a label for clear alert attribution.
 *
 * Design:
 *   - Polling-based (getLogs), NOT WebSocket subscriptions
 *   - On first poll, records current block number — no history replay
 *   - Exponential backoff on RPC errors (5s → 80s)
 *   - After 5 consecutive failures, sends degradation alert then resets
 *   - Non-blocking: runs via setInterval, returns { stop } function
 */

import { parseAbiItem, formatEther, decodeEventLog } from "viem"
import { sendTelegramAlert, esc } from "./alert.js"
// [fix/executor-alert-masking-rpc-auth] Poll errors are viem errors whose message carries the RPC
// URL (key in the path) — INC-2026-10-30-001 logged "Poll error (5/5)" for ~20 h.
import { redactError } from "./redact.js"
// [PERF-KEEPER-IDLE-BACKOFF] The poll follows the keeper's mode: POLL_INTERVAL_MS while it has
// active orders, IDLE_POLL_INTERVAL_MS while it has none (executor.js pushes the mode via setIdle).
import { POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS } from "./idle-backoff.js"

// ── Events to monitor (OrderExecutor) ──────────────────────
const WATCHED_EVENTS = [
  parseAbiItem("event TimelockQueued(bytes32 indexed actionId, bytes32 actionHash, uint256 readyAt)"),
  parseAbiItem("event TimelockExecuted(bytes32 indexed actionId, string actionType, bytes data)"),
  parseAbiItem("event TimelockCancelled(bytes32 indexed actionId)"),
  parseAbiItem("event AdminTransferred(address indexed oldAdmin, address indexed newAdmin)"),
  parseAbiItem("event RouterWhitelisted(address indexed router, bool status)"),
  parseAbiItem("event Paused(address indexed admin)"),
  parseAbiItem("event Unpaused(address indexed admin)"),
  parseAbiItem("event SweepQueued(bytes32 indexed actionId, address token)"),
]

// ── Events to monitor (FeeCollector) ────────────────────────
const FEE_COLLECTOR_EVENTS = [
  parseAbiItem("event TimelockExecuted(bytes32 indexed actionId)"),
]

// Combined event list for decoding
const ALL_WATCHED_EVENTS = [...WATCHED_EVENTS, ...FEE_COLLECTOR_EVENTS]

// Build a lookup map: topic0 → ABI item
const EVENT_BY_TOPIC = new Map()
for (const abi of WATCHED_EVENTS) {
  // viem parseAbiItem returns { type: 'event', name, inputs }
  // We need to compute the topic hash for matching
  EVENT_BY_TOPIC.set(abi.name, abi)
}

const INITIAL_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 80_000
const MAX_CONSECUTIVE_FAILURES = 5

// [KEEPER-ENV-ORDER] Explorer resolved per alert (lazily), NOT at module scope —
// this module is evaluated before the entrypoint's body ran, so a module-scope
// CHAIN_ID capture froze the "1" default and every tx link pointed at etherscan.io
// regardless of the keeper's actual chain.
const EXPLORER_BY_CHAIN = {
  "1": "https://etherscan.io",
  "11155111": "https://sepolia.etherscan.io",
  "8453": "https://basescan.org",
  "42161": "https://arbiscan.io",
}

/**
 * Explorer base URL for a chain id, or null when the chain is unknown — an
 * unknown chain must NEVER silently fall back to etherscan.io (a link to another
 * chain's explorer 404s and reads as a lie). Exported for unit tests.
 * @param {string|undefined} chainId
 * @returns {string|null}
 */
export function explorerBase(chainId) {
  return EXPLORER_BY_CHAIN[chainId] ?? null
}

// ── Event formatters ────────────────────────────────────────

function formatTimelockQueued(args, txHash) {
  const readyAtDate = new Date(Number(args.readyAt) * 1000)
  const hoursUntilReady = Math.max(0, (Number(args.readyAt) * 1000 - Date.now()) / 3_600_000).toFixed(1)
  return [
    `<b>Timelock Queued</b>`,
    `Action ID: <code>${args.actionId.slice(0, 18)}...</code>`,
    `Ready at: ${readyAtDate.toISOString()} (~${hoursUntilReady}h)`,
    txLink(txHash),
  ].join("\n")
}

function formatTimelockExecuted(args, txHash) {
  return [
    `<b>Timelock Executed</b>`,
    `Action ID: <code>${args.actionId.slice(0, 18)}...</code>`,
    args.actionType ? `Type: ${args.actionType}` : null,
    txLink(txHash),
  ].filter(Boolean).join("\n")
}

function formatTimelockCancelled(args, txHash) {
  return [
    `<b>Timelock Cancelled</b>`,
    `Action ID: <code>${args.actionId.slice(0, 18)}...</code>`,
    txLink(txHash),
  ].join("\n")
}

function formatAdminTransferred(args, txHash) {
  return [
    `<b>ADMIN TRANSFERRED</b>`,
    `Old: <code>${args.oldAdmin}</code>`,
    `New: <code>${args.newAdmin}</code>`,
    txLink(txHash),
  ].join("\n")
}

function formatRouterWhitelisted(args, txHash) {
  return [
    `<b>Router Whitelist Updated</b>`,
    `Router: <code>${args.router}</code>`,
    `Status: ${args.status ? "ENABLED" : "REMOVED"}`,
    txLink(txHash),
  ].join("\n")
}

function formatPaused(args, txHash) {
  return [
    `<b>CONTRACT PAUSED</b>`,
    `By: <code>${args.admin}</code>`,
    txLink(txHash),
  ].join("\n")
}

function formatUnpaused(args, txHash) {
  return [
    `<b>Contract Unpaused</b>`,
    `By: <code>${args.admin}</code>`,
    txLink(txHash),
  ].join("\n")
}

function formatSweepQueued(args, txHash) {
  return [
    `<b>Sweep Queued</b>`,
    `Action ID: <code>${args.actionId.slice(0, 18)}...</code>`,
    `Token: <code>${args.token}</code>`,
    txLink(txHash),
  ].join("\n")
}

function txLink(txHash) {
  // [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] No "1" fallback: an unset CHAIN_ID resolves to no
  // explorer (explorerBase(undefined) → null → raw hash below), never to etherscan.io.
  const base = explorerBase(process.env.CHAIN_ID)
  if (!base) {
    // Unknown chain: show the raw hash rather than a wrong-explorer link.
    return `Tx: <code>${txHash}</code>`
  }
  return `Tx: <a href="${base}/tx/${txHash}">${txHash.slice(0, 18)}...</a>`
}

// Map event name → { emoji, severity, formatter }
const EVENT_CONFIG = {
  TimelockQueued:     { emoji: "\u23F3", severity: "INFO",     format: formatTimelockQueued },
  TimelockExecuted:   { emoji: "\u2705", severity: "INFO",     format: formatTimelockExecuted },
  TimelockCancelled:  { emoji: "\uD83D\uDEAB", severity: "WARN",     format: formatTimelockCancelled },
  AdminTransferred:   { emoji: "\uD83D\uDD34", severity: "CRITICAL", format: formatAdminTransferred },
  RouterWhitelisted:  { emoji: "\uD83D\uDD27", severity: "INFO",     format: formatRouterWhitelisted },
  Paused:             { emoji: "\uD83D\uDD34", severity: "CRITICAL", format: formatPaused },
  Unpaused:           { emoji: "\u2705", severity: "INFO",     format: formatUnpaused },
  SweepQueued:        { emoji: "\uD83E\uDDF9", severity: "INFO",     format: formatSweepQueued },
}

// ── Main watcher ────────────────────────────────────────────

/**
 * Start polling for on-chain admin events.
 *
 * @param {import('viem').PublicClient} publicClient — viem public client
 * @param {Array<{ address: string, label: string }>|string} contracts — contracts to monitor
 * @param {import('./monitor.js').ExecutorMonitor|null} monitor — optional Prometheus monitor
 * @param {ReturnType<import('./rpc-auth.js').createRpcAuthMonitor>|null} rpcAuth — optional
 *   [fix/executor-alert-masking-rpc-auth] the keeper's RPC-auth monitor: every poll outcome is
 *   reported to it, and an error IT classifies as an auth rejection is alerted by it (rate-limited)
 *   instead of by the Degraded alert below. Transient errors — and a watcher started without a
 *   monitor — keep today's backoff + Degraded alert exactly.
 * @returns {{ stop: () => void, setIdle: (idle: boolean) => void }}
 */
export function startEventWatcher(publicClient, contracts, monitor = null, rpcAuth = null) {
  // Backward compatibility: accept a single address string
  if (typeof contracts === 'string') {
    contracts = [{ address: contracts, label: 'OrderExecutor' }]
  }

  let lastBlock = null
  let consecutiveFailures = 0
  let backoffMs = INITIAL_BACKOFF_MS
  let timer = null
  let stopped = false
  let idle = false

  async function poll() {
    if (stopped) return

    // [A71 M-1] Which RPC method is in flight: the auth monitor keeps one streak per method, so a
    // provider that answers getBlockNumber but refuses getLogs still reaches the threshold.
    let rpcCall = "getBlockNumber"
    try {
      const currentBlock = await publicClient.getBlockNumber()
      // This method answered: ITS auth streak (if any) is over. Never throws (rpc-auth.js).
      if (rpcAuth) await rpcAuth.onRpcSuccess("event-watcher:getBlockNumber")

      // First poll: just record the block, don't replay history
      if (lastBlock === null) {
        lastBlock = currentBlock
        console.log(`[EVENT-WATCHER] Initialized at block ${currentBlock}`)
        consecutiveFailures = 0
        backoffMs = INITIAL_BACKOFF_MS
        return
      }

      // No new blocks
      if (currentBlock <= lastBlock) return

      // [PERF-KEEPER-IDLE-BACKOFF] ONE eth_getLogs for ALL monitored contracts over the range —
      // viem accepts `address: Address[]`. The provider bills eth_getLogs per CALL, so the previous
      // one-call-per-contract loop cost N× for the same blocks. The union is partitioned back into
      // the same per-contract buckets (by log.address, lower-cased — nodes return it lower-case,
      // env addresses may be checksummed) and processed contract-by-contract in `contracts` order,
      // exactly as the per-contract calls did. Pinned by event-watcher.test.mjs.
      rpcCall = "getLogs"
      const unionLogs = await publicClient.getLogs({
        address: contracts.map((c) => c.address),
        fromBlock: lastBlock + 1n,
        toBlock: currentBlock,
      })
      if (rpcAuth) await rpcAuth.onRpcSuccess("event-watcher:getLogs")
      rpcCall = "poll"
      const logsByAddress = new Map(contracts.map((c) => [c.address.toLowerCase(), []]))
      for (const log of unionLogs) {
        const bucket = logsByAddress.get(String(log.address).toLowerCase())
        if (bucket) bucket.push(log) // a log from an unwatched address is never processed
      }

      for (const { address, label } of contracts) {
        const logs = logsByAddress.get(address.toLowerCase())

        for (const log of logs) {
          // Tag with contract label for alert attribution
          log._contractLabel = label

          try {
            // Try to decode against each watched event ABI
            let decoded = null
            let matchedName = null

            for (const abi of ALL_WATCHED_EVENTS) {
              try {
                decoded = decodeEventLog({
                  abi: [abi],
                  data: log.data,
                  topics: log.topics,
                })
                matchedName = decoded.eventName
                break
              } catch {
                // Not this event, try next
              }
            }

            if (!decoded || !matchedName) continue

            const config = EVENT_CONFIG[matchedName]
            if (!config) continue

            const message = [
              `${config.emoji} <b>${config.severity}</b> — [${log._contractLabel}] On-chain Event`,
              ``,
              config.format(decoded.args, log.transactionHash),
              `Block: ${log.blockNumber}`,
            ].join("\n")

            console.log(`[EVENT-WATCHER] [${log._contractLabel}] ${matchedName} at block ${log.blockNumber}`)
            await sendTelegramAlert(message, { kind: `onchain-event-${matchedName}` }) // [goal 168b S-2] named in a failed send's line

            // Report to Prometheus monitor
            if (monitor?.onAdminEvent) {
              monitor.onAdminEvent(matchedName)
            }
          } catch (decodeErr) {
            // Skip unrecognized events silently
          }
        }
      }

      // [A71b S-1] The processing phase is its own origin (`event-watcher:poll`, see rpcCall above): a
      // poll that got this far ended its streak, or a pause could never clear once it holds one.
      if (rpcAuth) await rpcAuth.onRpcSuccess("event-watcher:poll")
      lastBlock = currentBlock
      consecutiveFailures = 0
      backoffMs = INITIAL_BACKOFF_MS
    } catch (err) {
      consecutiveFailures++
      let verdict = null
      if (rpcAuth) {
        try {
          verdict = await rpcAuth.onRpcError(`event-watcher:${rpcCall}`, err)
        } catch {
          verdict = null // a broken monitor must not silence the Degraded alert
        }
      }
      console.error(
        `[EVENT-WATCHER] Poll error (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES})${verdict?.kind === "auth" ? " [rpc auth rejected]" : ""}: ${redactError(err)}`,
      )

      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        // [A71 M-1] Muted ONLY while the monitor is paused (it already sent the rate-limited auth
        // alert); repeating it here every 5 polls is the "keeps logging, nobody acts" loop of
        // INC-2026-10-30-001. An auth error below the threshold still gets today's Degraded alert.
        if (verdict?.muted !== true) {
          await sendTelegramAlert(
            `\u26A0\uFE0F <b>Event Watcher Degraded</b>\n${MAX_CONSECUTIVE_FAILURES} consecutive RPC failures.\nLast error: ${esc(redactError(err))}`,
            { kind: "event-watcher-degraded" },
          )
        }
        consecutiveFailures = 0
        backoffMs = INITIAL_BACKOFF_MS
      } else {
        // Exponential backoff: schedule next poll sooner
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS)
      }
    }
  }

  // [PERF-KEEPER-IDLE-BACKOFF] (Re)arm the interval for the current mode. Called once at start and
  // ONLY on a mode change (see setIdle) — re-arming on every idle cycle would reset the pending
  // idle poll just before it was due and the watcher would never fire.
  function schedule() {
    if (timer) clearInterval(timer)
    timer = setInterval(poll, idle ? IDLE_POLL_INTERVAL_MS : POLL_INTERVAL_MS)
    if (timer.unref) timer.unref()
  }

  // Start polling
  poll() // Initial poll (records block number)
  schedule()

  const contractList = contracts.map(c => `${c.label}(${c.address})`).join(', ')
  console.log(`[EVENT-WATCHER] Started — polling every ${POLL_INTERVAL_MS / 1000}s (${IDLE_POLL_INTERVAL_MS / 1000}s while the keeper is idle) for: ${contractList}`)

  return {
    stop() {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      console.log("[EVENT-WATCHER] Stopped")
    },
    /**
     * Follow the keeper's mode: idle ⇒ poll every IDLE_POLL_INTERVAL_MS, active ⇒ POLL_INTERVAL_MS.
     * Idempotent — an unchanged mode leaves the pending poll untouched.
     * @param {boolean} nextIdle
     */
    setIdle(nextIdle) {
      const next = nextIdle === true
      if (next === idle || stopped) return
      idle = next
      schedule()
      console.log(`[EVENT-WATCHER] ${idle ? "Idle" : "Active"} — polling every ${(idle ? IDLE_POLL_INTERVAL_MS : POLL_INTERVAL_MS) / 1000}s`)
    },
  }
}
