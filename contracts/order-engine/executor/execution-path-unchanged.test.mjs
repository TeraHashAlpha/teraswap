// [ADR-028 §4.5 / goal 150 hard rule] "The execution path (lock, second canExecute, router constraint, deviation
// guard, oracle floor, freeze, retry ladder, ADR-024 quorum, ADR-026) is not weakened."
//
// This is the TEXT half of the proof (the behaviour half is execution-path-differential.test.mjs): the body of
// the order loop in executor.js is compared, character for character, with the same loop in origin/main's
// executor.js as it was when this branch was cut (fixtures/executor.main-03308a89.js.txt, a frozen copy:
// sha256 6b3efe53…0d2d0ae4, the file of commit 03308a89). Every difference must be one of the few listed
// below, each of them written out here. A change to the path that is not on the list fails this test, on
// purpose: change the path only with an Auditor, then refresh the frozen copy in the same PR.
//
// Run: node --test contracts/order-engine/executor/execution-path-unchanged.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

const MAIN = readFileSync(new URL("./fixtures/executor.main-03308a89.js.txt", import.meta.url), "utf-8")
const NOW = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")

/** From the loop header to the loop's own closing brace (the first line that is exactly two spaces and `}`). */
function loopBody(src, header) {
  const a = src.indexOf(header)
  assert.ok(a >= 0, `loop header not found: ${header}`)
  const b = src.indexOf("\n  }\n", a)
  assert.ok(b > a, "the loop's closing brace was not found")
  return src.slice(a + header.length, b)
}

// The lines this change ADDS inside the loop. Each carries the marker `[ADR-028` and does one of two things:
// tells the ready list what the path did with a row, or hands a sent transaction to the reconcile step.
// [goal 150b R3.4] CHANGED EXPECTATION: ONE MORE ADDED LINE, THE FIRST: A STOP SIGNAL TAKES NO NEW ORDER (the one before
// it finished its send and its writes). It only ends the loop early, before a row is taken, as MAX_BATCH does.
// [goal 158 details B.2] CHANGED EXPECTATION: ONE MORE ADDED LINE, BEFORE THE LOCK: A SPLIT DCA LEG RUNS ONLY ON A PICK OF
// THIS CYCLE WHOSE TICK IS STILL CURRENT (basket-legs.js legRefusal, the basket clock read again); ANY OTHER LEG, OR ANY
// DOUBT, IS SKIPPED WITH ITS REASON. A ROW THAT IS NOT A LEG GETS null AND GOES ON EXACTLY AS BEFORE. THE ONLY CHANGE TO
// THE PATH (details B.2); its behaviour for ordinary rows is the differential's (execution-path-differential.test.mjs).
// [goal 158 F.1] CHANGED EXPECTATION: THAT LINE NOW AWAITS THE CHECK, WHICH READS A PICK'S ROW AGAIN JUST BEFORE THE LOCK
// (the path's rows are read once before the loop; the property test's two processes ran one pick twice through that
// gap). A ROW THAT IS NOT A PICK IS NOT READ AGAIN.
// [goal 167 A] CHANGED EXPECTATION: ONE MORE ADDED LINE, JUST BEFORE THE SEND: A SPLIT DCA LEG IS SENT ONLY WHEN THE V3
// EXECUTOR'S OWN COUNT FOR IT, READ WITH THE ROW LOCKED, EQUALS ITS PICK'S (leg-chain-count.js); OTHERWISE NOTHING IS SENT
// AND NOTHING IS COUNTED ON THE LADDER. A ROW THAT IS NOT A LEG GETS null AND GOES ON EXACTLY AS BEFORE (the
// differential: leg-send-ordinary-differential.test.mjs).
// [goal 167 B] CHANGED EXPECTATION: ONE MORE ADDED LINE, IN THE CATCH, JUST BEFORE THE FAILURE HANDLER: A SPLIT DCA LEG
// WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE BEFORE ANY TRANSACTION (THE EXECUTOR'S TWO SELECTORS, OR THE TEXT RULES) IS
// NOT FAILED AND NOT COUNTED: THE ROW STAYS ACTIVE WITH THE ADR-026 TRAIL (owner decisions 2026-12-12). A ROW THAT IS NOT A
// LEG, AND ANY OTHER MISS, GET null AND GO TO THE HANDLER EXACTLY AS BEFORE (leg-unfunded.test.mjs T5, the differential).
// [goal 168b S-2] CHANGED EXPECTATION: SIX MORE ADDED LINES, EACH `id: dbOrder.id` IN AN ALERT'S ARGUMENT (ID_LINE): A TELEGRAM
// SEND THAT FAILS LOGS ONE LINE NAMING THE ALERT'S KIND AND ITS ORDER (alert.js sendFailedLine). THE ALERT'S MESSAGE, AND
// EVERY DECISION OF THE PATH, ARE UNCHANGED (the message is built from kind and detail only: alert-send-failed.test.mjs).
// [goal 184 C3] CHANGED EXPECTATION: ONE MORE ADDED LINE, WHERE THE PATH'S canExecute REFUSED: THE EXECUTOR'S cancelledOrders IS
// READ FOR THE ORDER; TRUE, THE ROW (LOCKED BY THE KEEPER) BECOMES `cancelled` AND THE PATH GOES ON TO THE NEXT ROW; FALSE, OR
// A FAILED READ, THE UNLOCK BELOW AS BEFORE (cancel-on-chain.test.mjs). ONE READ MORE PER REFUSAL AT THE PATH.
const ID_LINE = "id: dbOrder.id, // [ADR-028 / goal 168b S-2] named in a failed send's line"
const ADDED_LINES = [
  "if (shutdown.requested) break // [ADR-028 / goal 150b R3.4] a stop was asked: no new order is started (the one before finished)",
  "pathTook.push(dbOrder.id) // [ADR-028 §4.5] the ready list learns which rows the path took",
  "if ((await basketRefusal(dbOrder)) !== null) { skipped++; continue } // [ADR-028 / goal 158 B.2] a Split DCA leg runs only on a pick of THIS cycle whose tick is still current and whose row, read again, has not run it: else skipped, with its reason",
  "pathNotReady.add(dbOrder.id) // [ADR-028 §4.5] no longer executable: it leaves the ready list",
  `if (await cancelledOnChain(publicClient, dbOrder, "executing", { orderHash: orderHashOf(execAbi, orderStruct), address: execAddress })) { skipped++; continue } // [ADR-028 / goal 184 C3] canExecute refused: the executor's own cancelled state is read; a cancel made on the chain becomes a cancelled row`,
  ID_LINE,
  ID_LINE,
  ID_LINE,
  ID_LINE,
  ID_LINE,
  'if (gasTier.tier === "SKIP") pathStoppedAt = dbOrder.id // [ADR-028 §4.5] this row and the rows after it keep their place',
  "if ((await legSendRefusal(publicClient, dbOrder, execAddress, isV3)) !== null) { skipped++; continue } // [ADR-028 / goal 167 A] a Split DCA leg is sent only when the executor's own count, read now with the row locked, equals the pick's: else nothing is sent and nothing is counted",
  "const fill = fillWrites() // [ADR-028 §4.7] the two writes below record this fill; no time limit; a failed one is reconciled from the chain",
  "if (!fill.ok()) holdForReconcile(dbOrder, { txHash, kind: RECONCILE_FILL, execAddress, nextBestOut: dcaNextBestOut, nextBestSource: dcaNextBestSource }) // [ADR-028 §4.7]",
  "pathFilled.add(dbOrder.id) // [ADR-028 §4.5] executed: it leaves the ready list",
  "if (sentTxHash !== null) holdForReconcile(dbOrder, { txHash: sentTxHash, kind: RECONCILE_RECEIPT }) // [ADR-028 §4.7] sent, outcome unread: the chain is asked first next cycle (owner answer 4a)",
  ID_LINE,
  "if ((await legUnfundedMiss(dbOrder, { err, swapReason, executorErrorName, txSent: sentTxHash !== null })) !== null) continue // [ADR-028 / goal 167 B] a Split DCA leg short of balance or allowance before any transaction: not failed, not counted, the chunk stays due",
]

// The lines this change REWRITES inside the loop: the three writes that record a confirmed fill are the same
// calls with the same arguments, now passed through `fill` (which only notes whether each one landed).
// [goal 150b R5.2] CHANGED EXPECTATION: TWO MORE REWRITTEN LINES, THE ONE CHANGED DECISION OF THE PATH. An order whose
// own stored route can never be used (a pinned route that does not hash to the signed hash, or a built route that
// does not) went straight back to `active`; it now walks the retry ladder (an `order` miss: backoff, failed at the cap).
// [goal 167 A.3] CHANGED EXPECTATION: TWO OF THE FILL'S REWRITTEN LINES CHANGE. A DCA fill's patch goes through
// legRowFirst: for a Split DCA leg the execution row is written FIRST and the patch only once it has landed (a failed write
// leaves the row `executing`, where a restart's boot reconcile finds it); an ordinary order gets the patch as before. The
// execution row's line then takes the leg's result (`fill.legRec`) instead of writing the row again; an ordinary order has
// none and writes it as before.
// [goal 167 C] CHANGED EXPECTATION: THE TWO FILL PATCHES GO THROUGH patchFillRow (SAME PATCH, SAME ARGUMENTS): THE STATUS
// LANDS ONLY ON A ROW STILL `active` OR `executing`; A ROW THE USER OR THE KEEPER MOVED TO `cancelled`, `expired` OR
// `failed` KEEPS ITS STATUS AND GETS THE REST OF THE PATCH (fill-keeps-closed-status.test.mjs).
const REWRITTEN = [
  [
    "          await handleExecutionFailure(dbOrder, { noRoute: true, noRouteCause: OWN_REFUSAL.pinnedRouteUnusable }, obsCtx) // [A114 R5.2] the order's own refusal: the retry ladder (backoff, then failed)",
    '          await updateOrderStatus(dbOrder.id, "active") // Unlock',
  ],
  [
    "            await handleExecutionFailure(dbOrder, { noRoute: true, noRouteCause: OWN_REFUSAL.routerDataMismatch }, obsCtx) // [A114 R5.2] the order's own refusal: the retry ladder (backoff, then failed)",
    '            await updateOrderStatus(dbOrder.id, "active") // Unlock',
  ],
  ["          await fill.patch(legRowFirst(dbOrder, fill, { txHash, receipt, execAddress, nextBestOut: dcaNextBestOut, nextBestSource: dcaNextBestSource }, () => patchFillRow(dbOrder.id, orderPatch)))", "          await patchOrderRow(dbOrder.id, orderPatch)"],
  ["          await fill.patch(patchFillRow(dbOrder.id, {", "          await patchOrderRow(dbOrder.id, {"],
  ["          }))", "          })"],
  ["        const rec = fill.legRec ?? (await fill.record(recordExecutionRow(supabaseFetch, execRow)))", "        const rec = await recordExecutionRow(supabaseFetch, execRow)"],
  // [goal 168b S-2] CHANGED EXPECTATION: FOUR MORE REWRITTEN LINES, THE ONE-LINE ALERTS OF THE PATH WITH `id: dbOrder.id` AFTER
  // THEIR KIND (the same reason as ID_LINE above); nothing else on the line changes
  ...[
    "{ kind: \"submission-blocked\", detail: `v3 order ${dbOrder.id} received but ORDER_EXECUTOR_V3_ADDRESS is unset for chain ${CHAIN_ID} -- v3 not deployed/configured here yet` },",
    "{ kind: \"submission-blocked\", detail: `v2 order ${dbOrder.id} received but ORDER_EXECUTOR_ADDRESS is unset for chain ${CHAIN_ID} -- this keeper is v3-only` },",
    "  { kind: \"pinned-route-unusable\", detail: `Order ${dbOrder.id}: ${pinned.reason}` },",
    "{ kind: \"submission-blocked\", detail: `Order ${dbOrder.id} not submitted: ${submission.reason}` },",
  ].map((main) => [`            ${main.replace(/^(\s*\{ kind: "[a-z-]+",) /, "$1 id: dbOrder.id, ")}`, `            ${main}`]),
  // [goal 184 C1] CHANGED EXPECTATION: THREE MORE REWRITTEN LINES, THE LOCK'S. lockOrder NOW ANSWERS { locked, why }: locked ONLY
  // WHEN THE DATABASE CHANGED EXACTLY THIS ONE ROW (count=exact; before, `*/*`, PostgREST's no-row answer without a count, was
  // a lock). A LOCK THAT TOOK NO ROW, AN ANSWER THAT CANNOT BE READ, OR A REFUSED REQUEST: SKIPPED AS BEFORE ("already
  // locked"), ITS LINE NOW SAYS WHY (lock-takes-the-row.test.mjs).
  ["      const lock = await lockOrder(dbOrder.id) // [goal 184 C1] { locked, why }: true only when the database changed this one row", "      const locked = await lockOrder(dbOrder.id)"],
  ["      if (!lock.locked) {", "      if (!locked) {"],
  ["        log(`  Order ${dbOrder.id.slice(0, 8)}... not locked: ${lock.why}`) // [goal 184 C1] the reason, in the cycle's log", "        log(`  Order ${dbOrder.id.slice(0, 8)}... already locked`)"],
]

describe("the order loop is origin/main's, plus the listed lines", () => {
  test("the frozen copy is origin/main's executor.js at 03308a89", () => {
    assert.equal(createHash("sha256").update(MAIN).digest("hex"), "6b3efe5372ff1e70b7e859ff9b6cbfc723d0ccb2c58105e7778f47e70d2d0ae4")
  })

  test("removing the added lines and undoing the rewritten ones gives origin/main's loop, character for character", () => {
    const main = loopBody(MAIN, "  for (const dbOrder of orders) {")
    let now = loopBody(NOW, "  for (const dbOrder of readyBatch) {")

    const added = []
    now = now
      .split("\n")
      .filter((line) => {
        if (!line.includes("[ADR-028")) return true
        added.push(line.trim())
        return false
      })
      .join("\n")
    assert.deepEqual(added, ADDED_LINES, "the lines marked [ADR-028] inside the order loop are not exactly the listed ones")

    for (const [after, before] of REWRITTEN) {
      assert.equal(now.split(`\n${after}\n`).length - 1, 1, `expected exactly one rewritten line: ${after.trim()}`)
      now = now.replace(`\n${after}\n`, `\n${before}\n`)
    }
    if (now !== main) {
      const a = now.split("\n")
      const b = main.split("\n")
      const at = a.findIndex((line, i) => line !== b[i])
      assert.fail(`the order loop differs from origin/main's at its line ${at + 1}:\n  now : ${a[at]}\n  main: ${b[at]}`)
    }
    assert.ok(main.length > 30_000, "the loop body read from origin/main is implausibly short")
  })

  test("the loop still stops at MAX_BATCH executions and MAX_BATCH is still 5", () => {
    assert.match(NOW, /^const MAX_BATCH = 5 {13}\/\/ Max orders per cycle$/m)
    assert.ok(loopBody(NOW, "  for (const dbOrder of readyBatch) {").startsWith("\n    if (executed >= MAX_BATCH) break\n"))
  })

  test("the scan hands the path at most MAX_BATCH * 3 rows, the number of rows main read per cycle", () => {
    assert.ok(MAIN.includes("&order=created_at.asc&limit=${MAX_BATCH * 3}`"))
    assert.ok(NOW.includes("scanState.ready.batch({ rowsById, limit: MAX_BATCH * 3, skip: (row) => inRetryBackoff(row, nowMs) })"))
  })
})

/** A top-level function's whole text, from its declaration to its closing brace at column 0. */
function functionText(src, declaration) {
  const a = src.indexOf(`\n${declaration}`)
  assert.ok(a >= 0, `function not found: ${declaration}`)
  const b = src.indexOf("\n}\n", a)
  assert.ok(b > a)
  return src.slice(a + 1, b + 2)
}

describe("the functions the path calls are origin/main's, byte for byte", () => {
  const UNCHANGED = [
    "async function fetchSwapRoute(tokenIn, tokenOut, amount, from, chainId, srcDecimals, dstDecimals, router) {",
    "async function fetchBestQuote(tokenIn, tokenOut, amount, chainId, srcDecimals, dstDecimals) {",
    "function classifyOrderUrgency(dbOrder, orderStruct) {",
    "function resolveGasTier(currentGasPrice, baseFee, urgency) {",
    "function scoreFromContext(ctx) {",
    "async function maybeAlertNewDca(dbOrder, ctx) {",
    "async function endCycleObservability(ctx, publicClient, ownGasSpentWei, { idle = false } = {}) {",
    "async function checkUnexplainedOutflow(ctx, endBalanceWei, ownGasSpentWei) {",
    "function orderTypeToEnum(type) {",
  ]
  for (const declaration of UNCHANGED) {
    test(declaration.replace(/\s*\{$/, ""), () => {
      assert.equal(functionText(NOW, declaration), functionText(MAIN, declaration))
    })
  }

  // [goal 187 §5] CHANGED EXPECTATION: supabaseFetch WAS IN THE LIST ABOVE (BYTE FOR BYTE). IT NOW GIVES EVERY REQUEST A TIME
  // LIMIT: ONE LINE, `signal: options.signal ?? AbortSignal.timeout(DB_REQUEST_TIMEOUT_MS)`, AFTER `...options` (A CALLER'S OWN
  // SIGNAL IS KEPT) AND BEFORE THE HEADERS. Undoing exactly that line gives main's function, byte for byte.
  test("async function supabaseFetch(path, options = {}): origin/main's, plus one line, the default time limit (goal 187 §5)", () => {
    const declaration = "async function supabaseFetch(path, options = {}) {"
    const now = functionText(NOW, declaration)
    const added = now.split("\n").filter((line) => line.includes("[goal 187 §5]"))
    assert.deepEqual(added, ["    signal: options.signal ?? AbortSignal.timeout(DB_REQUEST_TIMEOUT_MS), // [goal 187 §5]"])
    assert.equal(now.split("\n").filter((line) => !line.includes("[goal 187 §5]")).join("\n"), functionText(MAIN, declaration))
    assert.match(NOW, /^const DB_REQUEST_TIMEOUT_MS = 15_000$/m)
  })

  // [goal 167 C] CHANGED EXPECTATION: patchOrderRow TAKES TWO OPTIONAL ARGUMENTS, `where` (A FURTHER CONDITION ON THE ROW)
  // AND `prefer` (WHAT THE ANSWER HOLDS), FOR patchFillRow. THEIR DEFAULTS ARE MAIN'S REQUEST ("" AND "return=minimal"), AND
  // EVERY CALLER BUT patchFillRow PASSES NEITHER. Undoing exactly these lines gives main's function, byte for byte.
  test("async function patchOrderRow(orderId, patch): origin/main's, plus two optional arguments whose defaults are main's request", () => {
    const rewritten = [
      ['async function patchOrderRow(orderId, patch, { where = "", prefer = "return=minimal" } = {}) {', "async function patchOrderRow(orderId, patch) {"],
      ["    supabaseFetch(`orders?id=eq.${orderId}${where}`, {", "    supabaseFetch(`orders?id=eq.${orderId}`, {"],
      ["      headers: { Prefer: prefer },", '      headers: { Prefer: "return=minimal" },'],
    ]
    let now = functionText(NOW, rewritten[0][0])
    const added = now.split("\n").filter((line) => line.includes("[goal 167 C]"))
    assert.deepEqual(added, ["  // [goal 167 C] `where`: a further condition on the row (patchFillRow's status condition); `prefer`: what the answer holds"])
    now = now.split("\n").filter((line) => !line.includes("[goal 167 C]")).join("\n")
    for (const [after, before] of rewritten) {
      assert.equal(now.split(after).length - 1, 1, `expected exactly one rewritten line: ${after}`)
      now = now.replace(after, before)
    }
    assert.equal(now, functionText(MAIN, "async function patchOrderRow(orderId, patch) {"))
    // only patchFillRow passes the third argument
    // [goal 184 C2] CHANGED EXPECTATION: AND moveOrderStatus, TWICE: ITS MOVE (THE STATUS IT REPLACES, AND THE COUNT) AND, WHEN
    // THE MOVE CHANGED NO ROW, THE ATTEMPT'S RECORD WITHOUT THE STATUS (ANSWERING THE STATUS).
    const calls = [...NOW.matchAll(/patchOrderRow\([^()]*(?:\([^()]*\)[^()]*)*\)/g)].map((m) => m[0]).filter((c) => c.includes("{ where:"))
    assert.deepEqual(calls, [
      'patchOrderRow(orderId, patch, { where: `&status=eq.${from}`, prefer: "return=minimal,count=exact" })',
      'patchOrderRow(orderId, record, { where: "&select=status", prefer: "return=representation" })',
      'patchOrderRow(orderId, patch, { where: FILL_MAY_MOVE, prefer: "return=representation" })',
      "patchOrderRow(orderId, kept, { where: FILL_KEEPS_STATUS })",
    ])
  })

  // [goal 184 C1] CHANGED EXPECTATION: lockOrder ASKS THE DATABASE HOW MANY ROWS ITS PATCH CHANGED (`count=exact` IN ITS PREFER
  // HEADER: THE QUERY AND THE BODY ARE MAIN'S) AND ANSWERS { locked, why } THROUGH order-status.js lockAnswer: locked ONLY FOR
  // EXACTLY ONE ROW. Undoing exactly these two lines gives main's function, byte for byte.
  test("async function lockOrder(orderId): origin/main's request plus count=exact; its answer read by lockAnswer", () => {
    let now = functionText(NOW, "async function lockOrder(orderId) {")
    const rewritten = [
      ['      headers: { Prefer: "return=headers-only,count=exact" }, // [goal 184 C1] the answer counts the rows changed', '      headers: { Prefer: "return=headers-only" },'],
      ["  return lockAnswer(res) // [goal 184 C1] { locked, why }", '  const contentRange = res.headers.get("content-range")\n  if (contentRange && contentRange.includes("/0")) return false\n  return res.ok'],
    ]
    for (const [after, before] of rewritten) {
      assert.equal(now.split(after).length - 1, 1, `expected exactly one rewritten line: ${after}`)
      now = now.replace(after, before)
    }
    assert.equal(now, functionText(MAIN, "async function lockOrder(orderId) {"))
  })

  // [goal 168b S-2] CHANGED EXPECTATION: handleExecutionFailure IS origin/main's PLUS TWO ADDED LINES, `id: dbOrder.id` IN ITS
  // TWO ALERTS' ARGUMENTS (ID_LINE): a failed Telegram send names the order. Removing exactly them gives main's function.
  // [goal 184 C2] CHANGED EXPECTATION: AND ONE REWRITTEN LINE: THE PLAN'S PATCH GOES THROUGH moveOrderStatus, ONLY OUT OF THE
  // KEEPER'S OWN `executing` (THE SAME PATCH; A STATUS SOMEONE ELSE WROTE IS KEPT, THE REST OF THE PATCH STILL WRITTEN).
  // [goal 184b §5, audit A127 L-2] CHANGED EXPECTATION (ROUND 2): THE CAP'S failed-exec ALERT IS SENT AFTER THE MOVE, ONLY WHEN
  // THE ROW MOVED, AND SAYS "flagged FAILED" (WAS: BEFORE THE MOVE, "flagging FAILED", WHATEVER THE MOVE FOUND); THE FAIL'S
  // "FAILED —" LINE IS WRITTEN ONLY WHEN THE ROW MOVED, A ROW NOT MOVED GETS ITS OWN LINE SAYING WHOSE STATUS IT HAS. Undoing
  // exactly these rewrites (each found once) gives round 1's function, which the steps below turn into main's.
  const L2_MOVE_NOW = [
    "  // Apply the Supabase patch (status [+ error] + updated_at + consecutive_failures/last_attempt_at).",
    "  const move = await moveOrderStatus(dbOrder.id, \"executing\", plan.patch) // [goal 184 C2] only out of the keeper's own lock: a status someone else wrote is kept",
    "",
    "  // [goal 184b §5, audit A127 L-2] whose status the row has when the move did not land (null: it landed)",
    "  const notMoved = move.moved",
    "    ? null",
    "    : !move.res.ok",
    "      ? `the move was refused (HTTP ${move.res.status}), the row is not flagged`",
    "      : move.now === null || move.now === undefined",
    "        ? \"the row's status after the move cannot be read, so it is not known to be the keeper's\"",
    "        : `the row keeps ${shownStatus(move.now)}, a status another party wrote`",
    "",
    "  // [#201] One-shot Telegram alert at the cap.",
    "  // [goal 184b §5, audit A127 L-2] AFTER the move, and only when the row moved to the keeper's FAILED. A row that kept another",
    "  // party's status (or a move the database refused) gets no alert; the fail's line says whose status the row has. Before",
    "  // (943e2bac): sent before the move, \"flagging FAILED\", whatever the move then found.",
    "  if (plan.alert && move.moved) {",
    "",
  ].join("\n")
  const L2_MOVE_ROUND1 = [
    "  // [#201] One-shot Telegram alert at the cap, BEFORE flagging failed.",
    "  if (plan.alert) {",
    "",
  ].join("\n")
  const L2_AFTER_ALERT_NOW = "  }\n\n  // [A73 S-1] An ORDER miss"
  const L2_AFTER_ALERT_ROUND1 = [
    "  }",
    "",
    "  // Apply the Supabase patch (status [+ error] + updated_at + consecutive_failures/last_attempt_at).",
    "  await moveOrderStatus(dbOrder.id, \"executing\", plan.patch) // [goal 184 C2] only out of the keeper's own lock: a status someone else wrote is kept",
    "",
    "  // [A73 S-1] An ORDER miss",
  ].join("\n")
  const L2_FAIL_NOW = [
    "  } else if (plan.kind === \"fail\" && notMoved === null) {",
    "    log(`  Order ${dbOrder.id.slice(0, 8)}... FAILED — reason=${plan.reason} cause=${plan.cause}:${plan.causeReason} (after ${plan.failures} attempt(s))`)",
    "  } else if (plan.kind === \"fail\") {",
    "    // [goal 184b §5, audit A127 L-2] FAILED only when the row moved to it",
    "    log(`  Order ${dbOrder.id.slice(0, 8)}... not moved to failed (reason=${plan.reason} cause=${plan.cause}:${plan.causeReason}, after ${plan.failures} attempt(s))${plan.alert ? \", no failed-exec alert\" : \"\"} -- ${notMoved}`)",
    "",
  ].join("\n")
  const L2_FAIL_ROUND1 = [
    "  } else if (plan.kind === \"fail\") {",
    "    log(`  Order ${dbOrder.id.slice(0, 8)}... FAILED — reason=${plan.reason} cause=${plan.cause}:${plan.causeReason} (after ${plan.failures} attempt(s))`)",
    "",
  ].join("\n")
  const undoL2 = (text) => {
    let out = text
    for (const [after, before] of [
      [L2_MOVE_NOW, L2_MOVE_ROUND1],
      ["consecutive transient failures — flagged FAILED (", "consecutive transient failures — flagging FAILED ("],
      [L2_AFTER_ALERT_NOW, L2_AFTER_ALERT_ROUND1],
      [L2_FAIL_NOW, L2_FAIL_ROUND1],
    ]) {
      assert.equal(out.split(after).length - 1, 1, `[184b L-2] expected exactly one rewritten block: ${after.slice(0, 80)}`)
      out = out.replace(after, before)
    }
    return out
  }
  test("async function handleExecutionFailure(dbOrder, {: origin/main's, plus two id lines in its alerts and its patch moved only out of executing", () => {
    let now = undoL2(functionText(NOW, "async function handleExecutionFailure(dbOrder, {")).split("\n")
    const added = now.filter((line) => line.includes("[ADR-028 / goal 168b S-2]")).map((line) => line.trim())
    assert.deepEqual(added, [ID_LINE, ID_LINE])
    now = now.filter((line) => !line.includes("[ADR-028 / goal 168b S-2]")).join("\n")
    const after = '  await moveOrderStatus(dbOrder.id, "executing", plan.patch) // [goal 184 C2] only out of the keeper\'s own lock: a status someone else wrote is kept'
    assert.equal(now.split(after).length - 1, 1, "the one rewritten line")
    assert.equal(now.replace(after, "  await patchOrderRow(dbOrder.id, plan.patch)"), functionText(MAIN, "async function handleExecutionFailure(dbOrder, {"))
  })

  // [goal 184 C2] CHANGED EXPECTATION: updateOrderStatus IS NO LONGER origin/main's. MAIN SENT `{ status, updated_at }` ON
  // `orders?id=eq.<id>` (THE ID ALONE); IT NOW SENDS THE SAME BODY THROUGH moveOrderStatus, ON THE ROW ONLY WHILE IT IS IN THE
  // STATUS THE KEEPER PUT IT IN (MOVES_FROM: `active` FROM `executing`, `expired` FROM `active`). Its 15 call sites are main's.
  test("async function updateOrderStatus(orderId, status): main's body, moved only out of the status the keeper put the row in", () => {
    assert.ok(functionText(MAIN, "async function updateOrderStatus(orderId, status) {").includes("    body: JSON.stringify({ status, updated_at: new Date().toISOString() }),\n"))
    assert.ok(functionText(MAIN, "async function updateOrderStatus(orderId, status) {").includes("  await supabaseFetch(`orders?id=eq.${orderId}`, {\n"))
    assert.equal(
      functionText(NOW, "async function updateOrderStatus(orderId, status) {"),
      [
        "async function updateOrderStatus(orderId, status) {",
        "  const from = MOVES_FROM[status]",
        "  if (from === undefined) throw new TypeError(`updateOrderStatus: the keeper never moves a row to ${status} this way`)",
        "  await moveOrderStatus(orderId, from, { status, updated_at: new Date().toISOString() })",
        "}",
      ].join("\n"),
    )
    const calls = (src) => [...src.matchAll(/updateOrderStatus\(dbOrder\.id, "([a-z]+)"\)/g)].map((m) => m[1])
    // the 15 call sites of 20e1d1a5 (FEEDBACK commit 0: U1a-U1e), unchanged; main 03308a89 had only these two statuses too
    assert.deepEqual(calls(NOW).sort(), [...Array(14).fill("active"), "expired"])
    assert.deepEqual([...new Set(calls(MAIN))].sort(), ["active", "expired"])
  })

  test("the two executor ABIs and the price-feed ABI are origin/main's", () => {
    const abis = (src) => src.slice(src.indexOf("const ORDER_EXECUTOR_ABI = ["), src.indexOf("// ---- Types ---"))
    assert.equal(abis(NOW), abis(MAIN))
    assert.ok(abis(MAIN).length > 4_000)
  })

  test("the modules the path decides with are imported from the same files", () => {
    for (const file of ["retry-policy.js", "deviation-guard.js", "order-floor.js", "price-sources.js", "pinned-route.js", "gas-tier.js", "submission-policy.js", "executor-routing.js", "swap-route.js", "revert-decode.js", "record-execution.js", "rpc-auth.js"]) {
      assert.ok(MAIN.includes(`from "./${file}"`) && NOW.includes(`from "./${file}"`), file)
    }
  })
})
