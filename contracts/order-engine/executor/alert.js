/**
 * Telegram alerting for the TeraSwap executor.
 * Fail-safe: never throws — if Telegram is unreachable, logs warning and continues.
 *
 * Required env vars:
 *   TELEGRAM_BOT_TOKEN — Bot token from @BotFather
 *   TELEGRAM_CHAT_ID  — Chat/group ID for alerts
 */

import { hostname } from "os"
import { scoreTier } from "./freeze-score.js"
// [fix/executor-alert-masking-rpc-auth] INC-2026-10-30-001: an alertOps detail carried viem's
// `URL: https://<provider>/v2/<key>` line to Telegram. Every free-text field is redacted here, and
// sendTelegramAlert redacts the whole outgoing text as a last line of defence.
import { redactError, redactUrl, ALERT_LINK_HOSTS, ALERT_TEXT_MAX, capAlertText } from "./redact.js"

const HOST = hostname()

/**
 * Minimal HTML escaping for values interpolated into a Telegram HTML body.
 * Telegram's HTML parse_mode only requires &, <, > to be escaped. Exported for the other alert
 * builders (event-watcher.js, monitor.js): an RPC error whose Details is an HTML page (a 403
 * challenge) is invalid Telegram HTML, and Telegram rejects the whole message — the alert is lost.
 * @param {unknown} v
 * @returns {string}
 */
export function esc(v) {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

/**
 * Build the "Freeze-urgency: N/20 (tier)" line plus an escalation tail whose
 * tone is driven by scoreTier(score):
 *   - info     ⇒ neutral, no tail
 *   - warn     ⇒ "⚠️ consider freezing — POST /api/admin/dca-freeze"
 *   - critical ⇒ "🛑 strongly consider freezing NOW — POST /api/admin/dca-freeze"
 * Returned as an array of lines (so callers can spread it into the body).
 * @param {number} score
 * @returns {string[]}
 */
function scoreLines(score) {
  const tier = scoreTier(score)
  const lines = [`Freeze-urgency: ${score}/20 (${tier})`]
  if (tier === "critical") {
    lines.push("🛑 strongly consider freezing NOW — POST /api/admin/dca-freeze")
  } else if (tier === "warn") {
    lines.push("⚠️ consider freezing — POST /api/admin/dca-freeze")
  }
  return lines
}

/**
 * [goal 168b S-2, A123] One line for a Telegram send that did not deliver: the alert's kind and its basket or order id
 * ("none" when the alert has neither), and why (an HTTP status, the redacted error, or "not configured").
 */
function sendFailedLine(level, { kind, id }, why) {
  console[level](`[ALERT] Telegram send failed: kind=${kind} id=${id ?? "none"} (${why})`)
}

/**
 * Send a Telegram alert message. Never throws.
 * [goal 168b S-2, A123] Resolves true only when Telegram answered OK (an HTTP 2xx); false when it answered anything
 * else, the request failed, or Telegram is not configured, each with ONE line naming the alert's `kind` and its basket
 * or order `id`. Before, the answer was never read: a 429 or a 502 counted as sent.
 * @param {string} message — Alert body (HTML allowed)
 * @param {{ kind?: string, id?: string|null }} [what] — the alert's kind and its basket or order id, for that line
 * @returns {Promise<boolean>}
 */
export async function sendTelegramAlert(message, what = {}) {
  return (await telegramSend(message, what)) === TELEGRAM_DELIVERED // [goal 168d R3-2] the same send, the same lines
}

/**
 * [goal 168d R3-2, audit A123c] How a Telegram send ended (TELEGRAM_OUTCOMES); the lines are sendTelegramAlert's.
 * "timeout": no answer within the 10 s time limit (the request aborted by it). A Telegram that delivers but answers
 * late looks exactly like this, so a Split DCA leg alert backs off on it (executor.js legAlertRetryDelayMs).
 */
export const TELEGRAM_DELIVERED = "delivered"
export const TELEGRAM_OUTCOMES = Object.freeze({
  delivered: TELEGRAM_DELIVERED, // an HTTP 2xx
  timeout: "timeout", // no answer in 10 s
  rateLimited: "rate-limited", // 429
  refused: "refused", // another 4xx
  failed: "failed", // a 5xx or another answer, or the request failed
  notConfigured: "not-configured",
})
async function telegramSend(message, { kind = "unnamed", id = null } = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  // [KEEPER-ENV-ORDER] Read at SEND time, like token/chatId above — a module-scope
  // capture ran before .env.executor was loaded and froze the "1" default (a Base
  // keeper alerting "Chain: 1"). Lazy reads are evaluation-order-proof.
  // [FIX-KEEPER-MULTICHAIN-INSTANCE-IDENTITY] No "1" fallback any more: an unset CHAIN_ID
  // cannot reach this line from the keeper (executor.js refuses to boot without it), and a
  // direct caller with no chain must not be stamped as mainnet — say "unset" instead.
  const chainId = process.env.CHAIN_ID || "unset"

  if (!token || !chatId) {
    sendFailedLine("warn", { kind, id }, "Telegram not configured, alert skipped")
    return TELEGRAM_OUTCOMES.notConfigured
  }

  const now = new Date().toISOString()
  // Last line of defence: whatever a caller put in `message`, no URL path/query/userinfo leaves the
  // host — except a public tx link to one of the keeper's own block explorers (event-watcher.js).
  // [fix/keeper-errors-no-signature] Then the cap: Telegram refuses a text over 4,096 characters and the
  // alert is lost; a longer one is cut (tags closed, entities whole) and ends with a visible marker.
  // [A93 R2-1] redactUrl's last step removes every configured secret by value (`html`: as `&lt;redacted&gt;`, a raw
  // `<redacted>` is a tag Telegram refuses). It runs before the cap, which only removes characters.
  const text = capAlertText(
    redactUrl(
      [
        `🚨 <b>TeraSwap Executor Alert</b>`,
        `Host: ${HOST}`,
        `Time: ${now}`,
        `Chain: ${chainId}`,
        ``,
        message,
      ].join("\n"),
      { allowHosts: ALERT_LINK_HOSTS, html: true },
    ),
    ALERT_TEXT_MAX,
  )

  let timedOut = false // [goal 168d R3-2] the time limit ended the request
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 10_000)

    let res
    try {
      res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: "HTML",
        }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timeout)
    }
    if (!res || !res.ok) {
      const status = res ? Number(res.status) : NaN
      sendFailedLine("error", { kind, id }, `HTTP ${res ? status : "no answer"}`)
      if (status === 429) return TELEGRAM_OUTCOMES.rateLimited
      return status >= 400 && status < 500 ? TELEGRAM_OUTCOMES.refused : TELEGRAM_OUTCOMES.failed
    }
    return TELEGRAM_DELIVERED
  } catch (err) {
    sendFailedLine("error", { kind, id }, redactError(err)) // the bot token is in the URL path
    return timedOut ? TELEGRAM_OUTCOMES.timeout : TELEGRAM_OUTCOMES.failed
  }
}

/**
 * Send a heartbeat message with executor stats. Never throws.
 * @param {object} stats — The executor stats object
 */
export async function sendTelegramHeartbeat(stats) {
  const msg = [
    // [fix/executor-alert-masking-rpc-auth] INC-2026-10-30-001: "alive" arrived on schedule for the
    // whole ~20 h the provider rejected every call. Alive is not the same as working.
    stats.paused ? `⏸️ Executor alive but PAUSED: ${esc(stats.paused)} since ${esc(stats.rpcAuth?.pausedSince || "?")}` : `✅ Executor alive`,
    `Cycles: ${stats.totalCycles}`,
    `Executed: ${stats.totalExecuted}`,
    `Errors: ${stats.totalErrors}`,
    `Last cycle: ${stats.lastCycleAt || "never"}`,
  ].join(" — ")

  await sendTelegramAlert(msg, { kind: "heartbeat" })
}

// ─── Freeze-observability alert builders ────────────────────────────────────
// Each builder RECEIVES a numeric `score` (0..20, from computeFreezeScore in
// freeze-score.js — the bot NEVER auto-freezes) and uses scoreTier() to set the
// tone. Each builds an HTML body that INCLUDES the "Freeze-urgency: N/20 (tier)"
// line + an escalation tail, calls sendTelegramAlert(body) (already fail-safe),
// and RETURNS the body string so it is unit-testable. None of them throw.

/**
 * Alert: a new DCA position was detected/created.
 * @param {{tokenInSymbol:string, tokenOutSymbol:string, amountInHuman:string|number,
 *   dcaInterval:number, dcaTotal:number, perChunkHuman:string|number}} p
 * @param {number} score — freeze-urgency score 0..20
 * @returns {Promise<string>} the HTML body that was sent
 */
export async function alertNewDcaPosition(
  { tokenInSymbol, tokenOutSymbol, amountInHuman, dcaInterval, dcaTotal, perChunkHuman },
  score,
) {
  const durationSeconds = Number(dcaInterval) * Number(dcaTotal)
  const body = [
    `🆕 <b>New DCA position</b>`,
    `Pair: ${esc(tokenInSymbol)} → ${esc(tokenOutSymbol)}`,
    `Total in: ${esc(amountInHuman)} ${esc(tokenInSymbol)}`,
    `Schedule: ${esc(dcaTotal)} parts × ${esc(dcaInterval)}s (duration ${esc(durationSeconds)}s)`,
    `Per chunk: ${esc(perChunkHuman)} ${esc(tokenInSymbol)}`,
    ``,
    ...scoreLines(score),
  ].join("\n")

  await sendTelegramAlert(body, { kind: "new-dca-position" })
  return body
}

/**
 * [goal 158 details D.3] A new Split DCA basket: ONE alert for the basket, not one per leg (its three leg orders are
 * never announced by alertNewDcaPosition). Built from the leg rows: the token sold, the capital (the three legs'
 * amounts), and what each leg buys.
 * @param {{ tokenInSymbol: string, capitalHuman: string, legs: Array<{ symbol: string, parts: number }>, cadence: number, cycles: number, basketId?: string|null }} p
 *   basketId: [goal 168b S-2] named in the line a failed send logs (it is not in the alert's text)
 * @param {number} score
 * @returns {Promise<string>} the HTML body that was sent
 */
export async function alertNewSplitDcaBasket({ tokenInSymbol, capitalHuman, legs, cadence, cycles, basketId = null }, score) {
  const body = [
    `🆕 <b>New Split DCA basket</b>`,
    `Sells: ${esc(capitalHuman)} ${esc(tokenInSymbol)}`,
    `Buys: ${legs.map((l) => `${esc(l.symbol)} (${esc(l.parts)} parts)`).join(", ")}`,
    `Schedule: ${esc(cycles)} ticks × ${esc(cadence)}s`,
    ``,
    ...scoreLines(score),
  ].join("\n")

  await sendTelegramAlert(body, { kind: "new-split-dca-basket", id: basketId })
  return body
}

// ─── Low-gas alert: per-process cooldown + recovery ──────────────────────────
// [fix/keeper-alert-cooldown-and-dca-debug-read] Seen in production 2026-09-13 (Arbitrum keeper,
// day one): alertLowGas had NO cooldown and executor.js called it every cycle the USD gas value
// sat under LOW_GAS_USD_THRESHOLD — with an active order a cycle is 30 s, so a signer at $4.98
// sent one Telegram message every 30 s for hours (Base never showed it only because its signer
// is above $5). The alerter below is per-process state — one process = one chain
// (ecosystem.config.cjs), so there is no per-chain map — and the Host/Time/Chain envelope stays
// sendTelegramAlert's. executor.js calls alertLowGas EVERY cycle the USD value is known, breach
// or not, passing the threshold; the alerter decides:
//   first breach                     ⇒ send
//   breach inside the cooldown       ⇒ suppress + count (returns null)
//   breach once the cooldown elapsed ⇒ send, with "N suppressed since HH:MM UTC", count reset
//   first reading back ≥ threshold   ⇒ send ONE "Gas balance recovered" (+ pending count), reset
//   healthy with no prior breach     ⇒ nothing

/** Default re-send interval while a breach persists: 1 hour. */
export const LOW_GAS_ALERT_COOLDOWN_MS_DEFAULT = 3_600_000

/**
 * LOW_GAS_ALERT_COOLDOWN_MS from the env: a non-negative integer number of milliseconds
 * (0 ⇒ every breach sends, the pre-cooldown behaviour). Blank / non-numeric / negative /
 * fractional ⇒ the default. Read at ALERT time, never at module scope — env.js loads
 * .env.executor after this module is imported (see the note in sendTelegramAlert).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function readLowGasCooldownMs(env = process.env) {
  const raw = env.LOW_GAS_ALERT_COOLDOWN_MS
  if (raw === undefined || !/^\d+$/.test(String(raw).trim())) return LOW_GAS_ALERT_COOLDOWN_MS_DEFAULT
  return Number(String(raw).trim())
}

/** "HH:MM UTC" for the suppressed-since stamp — same clock as the Time: header (ISO, UTC). */
function hhmmUtc(ms) {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`
}

/** A USD number renders with 2 decimals; a pre-formatted string renders verbatim (legacy callers). */
function usd(v) {
  return typeof v === "number" ? v.toFixed(2) : String(v)
}

/**
 * Build a low-gas alerter with its own cooldown/recovery state (unit-tested in alert.test.mjs
 * with a faked Date; the module-level alertLowGas below is the keeper's single instance).
 * @param {{ cooldownMs?: number }} [opts] — cooldownMs: fixed interval; omitted ⇒
 *   LOW_GAS_ALERT_COOLDOWN_MS from the env, read at alert time (default 1 h).
 * @returns {{ alert: (p: {balanceEth:string|number, gasUsdValue:string|number, thresholdUsd?:string|number},
 *   score:number) => Promise<string|null> }}
 */
export function createLowGasAlerter({ cooldownMs } = {}) {
  let inBreach = false
  let lastSentAt = 0
  let suppressed = 0
  let suppressedSince = 0

  const suppressedLine = () =>
    suppressed > 0 ? [`${suppressed} suppressed since ${hhmmUtc(suppressedSince)}`] : []

  /**
   * @param {{balanceEth:string|number, gasUsdValue:string|number, thresholdUsd?:string|number}} p —
   *   thresholdUsd omitted ⇒ the caller already decided this is a breach (the pre-cooldown contract).
   * @param {number} score — freeze-urgency score 0..20
   * @returns {Promise<string|null>} the HTML body that was sent, or null when nothing was sent
   */
  async function alert({ balanceEth, gasUsdValue, thresholdUsd }, score) {
    const now = Date.now()
    const breached = thresholdUsd === undefined ? true : Number(gasUsdValue) < Number(thresholdUsd)
    const thresholdTail = thresholdUsd === undefined ? "" : ` (threshold $${esc(thresholdUsd)})`

    if (!breached) {
      if (!inBreach) return null
      const body = [
        `✅ <b>Gas balance recovered</b>`,
        `Balance: ${esc(balanceEth)} ETH`,
        `≈ $${esc(usd(gasUsdValue))} for gas${thresholdTail}`,
        ...suppressedLine(),
        ``,
        ...scoreLines(score),
      ].join("\n")
      inBreach = false
      lastSentAt = 0
      suppressed = 0
      suppressedSince = 0
      await sendTelegramAlert(body, { kind: "gas-recovered" })
      return body
    }

    if (inBreach && now - lastSentAt < (cooldownMs ?? readLowGasCooldownMs())) {
      suppressed += 1
      if (suppressed === 1) suppressedSince = now
      return null
    }

    const body = [
      `⛽ <b>Low gas balance</b>`,
      `Balance: ${esc(balanceEth)} ETH`,
      `≈ $${esc(usd(gasUsdValue))} for gas${thresholdTail}`,
      ...suppressedLine(),
      ``,
      ...scoreLines(score),
    ].join("\n")
    inBreach = true
    lastSentAt = now
    suppressed = 0
    suppressedSince = 0
    await sendTelegramAlert(body, { kind: "low-gas" })
    return body
  }

  return { alert }
}

const lowGasAlerter = createLowGasAlerter()

/**
 * Alert: the executor wallet is low on gas — cooled down + recovery-aware (createLowGasAlerter).
 * Call it EVERY cycle the USD value is known, breach or not; it decides whether anything is sent.
 * @param {{balanceEth:string|number, gasUsdValue:string|number, thresholdUsd?:string|number}} p
 * @param {number} score — freeze-urgency score 0..20
 * @returns {Promise<string|null>} the HTML body that was sent, or null when nothing was sent
 */
export async function alertLowGas(p, score) {
  return lowGasAlerter.alert(p, score)
}

/**
 * Alert: unexplained ETH outflow from the executor wallet (possible drain).
 * @param {{outflowEth:string|number, thresholdEth:string|number, walletAddress:string}} p
 * @param {number} score — freeze-urgency score 0..20
 * @returns {Promise<string>} the HTML body that was sent
 */
export async function alertUnexplainedOutflow({ outflowEth, thresholdEth, walletAddress }, score) {
  const body = [
    `💸 <b>Unexplained outflow</b>`,
    `Wallet: <code>${esc(walletAddress)}</code>`,
    `Outflow: ${esc(outflowEth)} ETH (threshold ${esc(thresholdEth)} ETH)`,
    ``,
    ...scoreLines(score),
  ].join("\n")

  await sendTelegramAlert(body, { kind: "unexplained-outflow" })
  return body
}

/**
 * [fix/executor-alert-masking-rpc-auth] Alert: the RPC provider REJECTS this keeper's credentials
 * (rpc-auth.js — FATAL-OPS, never transient). Urgency is stated, not scored: no Freeze-urgency line,
 * because freezing DCA does not fix a key — a human fixing the key/allowlist does. The second line is
 * the same grep-able line the keeper logs.
 * @param {{ phase: 'boot'|'runtime'|'recovered', chainId: number|string, source: string,
 *   signal?: string|null, consecutive?: number, threshold?: number, origin?: string,
 *   since?: string|null, suppressed?: number }} p
 * @returns {Promise<string>} the HTML body that was sent
 */
export async function alertRpcAuth({ phase, chainId, source, signal, consecutive, threshold, origin, since, suppressed = 0 }) {
  const suppressedLine = suppressed > 0 ? [`${esc(suppressed)} repeat(s) suppressed since the last alert`] : []
  const body =
    phase === "recovered"
      ? [
          `✅ <b>RPC auth recovered</b>`,
          `chain=${esc(chainId)} source=${esc(source)} — paused: rpc-auth cleared (paused since ${esc(since || "?")})`,
          ...suppressedLine,
        ]
      : [
          `🔐 <b>RPC AUTH REJECTED</b> — Urgency: HIGH`,
          `rpc: AUTH REJECTED chain=${esc(chainId)} source=${esc(source)} — check provider allowlist/key`,
          `Signal: ${esc(signal || "?")}`,
          phase === "boot"
            ? `Phase: boot — chain-verify refused; the keeper is NOT running and will not start until the key/allowlist is fixed`
            : `Phase: runtime — ${esc(consecutive)} consecutive auth errors (threshold ${esc(threshold)}), last from ${esc(origin)}`,
          `State: paused: rpc-auth${since ? ` since ${esc(since)}` : ""} — every RPC call is refused; no order can execute`,
          ...suppressedLine,
          `Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § Changing an RPC key`,
        ]
  const text = body.join("\n")
  await sendTelegramAlert(text, { kind: `rpc-auth-${phase}` })
  return text
}

// ─── [goal 150b R5.3 / A114 S-5] alertOps: one alert of a kind per cooldown ─────────────────────────────
// A114 measured 14.7 Telegram alerts per cycle (`pinned-route-unusable`, one per order, every cycle). The keeper now
// sends ops alerts through createOpsAlertGate: at most one alert of a KIND per cooldown (10 minutes); the alerts
// suppressed meanwhile are counted, and the next alert of that kind says how many. Never suppressed, whatever the
// cooldown: the alerts about a sent transaction, a freeze or a reconcile (OPS_ALERT_NEVER_SUPPRESSED).

/** Default cooldown of an ops alert kind: 10 minutes. */
export const OPS_ALERT_COOLDOWN_MS_DEFAULT = 600_000

/**
 * The kinds the cooldown never holds back: `dca-frozen` (the DCA freeze), `pinned-route-revert` (a sent transaction
 * reverted), `dca-deviation` (a DCA fill sent at its window's end while still below the best quote), the reconcile
 * kinds and `long-cycle` (a cycle that may be waiting for a transaction it sent).
 * [goal 150c R2-1(c) / audit A114b] The freeze has its own kind; `failed-exec` (an order failed at the retry ladder's
 * cap, one per order) follows the cooldown: A114b measured 1,080 of them, 15 per cycle, all sent.
 * [goal 150c R2-3 / audit A114b] `dca-deviation` is about a fill the keeper sends: never held back.
 * [goal 158 details D.3] `basket-leg-without-pick`: a Split DCA leg found executed with no stored pick for it (a leg that
 * took the ordinary path): never held back. The keeper sends it once per leg and fill count (basket-wiring.js).
 * [goal 162 C] `basket-leg-stopped`: sent once per basket and process, so one held back would be lost, not late.
 * [goal 167 A] `basket-leg-chain-behind` (the executor counts fewer fills of a leg than the database) and
 * `basket-leg-fill-unrecorded` (it counts more and the missing fills were not found in the logs): once per order and process.
 * [goal 167 B] `basket-leg-unfunded` (a leg's owner short of balance or allowance before its send): once per basket and process.
 * [goal 168 S-5] These four leg kinds (`basket-leg-stopped`, `-chain-behind`, `-fill-unrecorded`, `-unfunded`) are also
 * not sent again by a later process on the same machine (a restart loop): executor.js keeps a mark per kind and basket
 * or order under ~/.teraswap-keeper. [goal 168b S-2] The mark is written only once Telegram answered OK; a send that
 * failed is tried again by the same process every 10 minutes, and a later process sends it. They go through
 * deliverOpsAlert, not this gate; never held back here either.
 * [goal 184 C3] `order-cancelled-on-chain` (an order the executor holds cancelled while its row was not: the row is now
 * cancelled): once per order, as the keeper moves a row once; one held back would be lost.
 */
export const OPS_ALERT_NEVER_SUPPRESSED = Object.freeze(["dca-frozen", "pinned-route-revert", "dca-deviation", "reconcile-pending", "reconcile-unresolved", "boot-reconcile-unresolved", "basket-leg-stopped", "long-cycle", "basket-leg-without-pick", "basket-leg-chain-behind", "basket-leg-fill-unrecorded", "basket-leg-unfunded", "order-cancelled-on-chain"])

/**
 * OPS_ALERT_COOLDOWN_MS from the env: a non-negative integer number of milliseconds (0 ⇒ every alert sends, the
 * behaviour before the cooldown). Blank / non-numeric / negative / fractional ⇒ the default.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function readOpsAlertCooldownMs(env = process.env) {
  const raw = env.OPS_ALERT_COOLDOWN_MS
  if (raw === undefined || !/^\d+$/.test(String(raw).trim())) return OPS_ALERT_COOLDOWN_MS_DEFAULT
  return Number(String(raw).trim())
}

/**
 * @param {{ send?: (p: { kind: string, detail: string }, score: number) => Promise<unknown>, cooldownMs?: number, now?: () => number, neverSuppressed?: readonly string[] }} [opts]
 * @returns {{ alert: (p: { kind: string, detail: string }, score: number) => Promise<unknown>, suppressedOf: (kind: string) => number }}
 *   alert resolves to what `send` resolved to, or null when the alert was suppressed
 */
export function createOpsAlertGate({ send = (p, score) => alertOps(p, score), cooldownMs = OPS_ALERT_COOLDOWN_MS_DEFAULT, now = Date.now, neverSuppressed = OPS_ALERT_NEVER_SUPPRESSED } = {}) {
  /** kind → { at: when the last one was sent, suppressed: how many since, since: when the first of those was } */
  const last = new Map()
  return {
    async alert(p, score) {
      // [goal 168b S-2] the alert whole (its `id`, when it has one, names it in a failed send's line), as before otherwise
      const { kind, detail } = p
      if (cooldownMs <= 0 || neverSuppressed.includes(kind)) return send({ ...p }, score)
      const t = now()
      const s = last.get(kind)
      if (s && t - s.at < cooldownMs) {
        s.suppressed += 1
        if (s.suppressed === 1) s.since = t
        return null
      }
      const tail =
        s && s.suppressed > 0
          ? ` (${s.suppressed} more alert(s) of this kind were suppressed since ${hhmmUtc(s.since)}: one per ${Math.round(cooldownMs / 60_000)} min)`
          : ""
      last.set(kind, { at: t, suppressed: 0, since: 0 })
      return send({ ...p, detail: `${detail}${tail}` }, score)
    },
    suppressedOf(kind) {
      return last.get(kind)?.suppressed ?? 0
    },
  }
}

function opsBody({ kind, detail }, score) {
  return [
    `🛠️ <b>Ops issue: ${esc(kind)}</b>`,
    // Redacted BEFORE escaping and in the RETURNED body too — callers interpolate error text here.
    `Detail: ${esc(redactUrl(detail))}`,
    ``,
    ...scoreLines(score),
  ].join("\n")
}

/**
 * Alert: an operational issue (crash, RPC loss, failed exec, stale lock).
 * @param {{kind:'crash'|'rpc'|'failed-exec'|'stale-lock', detail:string, id?:string|null}} p — id: [goal 168b S-2] the
 *   basket or order the alert is about, named in the line a failed send logs
 * @param {number} score — freeze-urgency score 0..20
 * @returns {Promise<string>} the HTML body that was sent
 */
export async function alertOps({ kind, detail, id = null }, score) {
  const body = opsBody({ kind, detail }, score)
  await sendTelegramAlert(body, { kind, id })
  return body
}

/**
 * [goal 168b S-2, A123] alertOps, answering whether Telegram took it (sendTelegramAlert's answer): a Split DCA leg
 * alert's "sent" mark is written only then (executor.js).
 * @param {{ kind: string, detail: string, id?: string|null }} p
 * @param {number} score
 * @returns {Promise<boolean>}
 */
export async function deliverOpsAlert({ kind, detail, id = null }, score) {
  return sendTelegramAlert(opsBody({ kind, detail }, score), { kind, id })
}

/**
 * [goal 168d R3-2] deliverOpsAlert, answering how the send ended (TELEGRAM_OUTCOMES): a Split DCA leg alert whose send
 * timed out is retried later and later (executor.js), a refusal or a 429 every 10 minutes.
 * @param {{ kind: string, detail: string, id?: string|null }} p
 * @param {number} score
 * @returns {Promise<string>}
 */
export async function deliverOpsAlertOutcome({ kind, detail, id = null }, score) {
  return telegramSend(opsBody({ kind, detail }, score), { kind, id })
}
