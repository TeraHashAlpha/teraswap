// [goal 167] main-copy.fixture.mjs runs origin/main 8ebeac6e's keeper with main's own text of every module this branch
// changes. This file checks that claim: every keeper module that carries a `[goal 167` mark (each change of this goal
// does) has main's copy, unless it is new in this branch; and no copy carries the mark (it is main's text).
//
// Run: node --test contracts/order-engine/executor/main-copy.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"

import { MAIN_SHA, MAIN_SHA_168, MAIN_SHA_184, frozenNames, mainExecutorSource } from "./main-copy.fixture.mjs"

/** Modules this branch adds (main has none to copy). */
const NEW_IN_THIS_BRANCH = ["leg-chain-count.js", "leg-unfunded.js"] // [goal 167 B] CHANGED EXPECTATION: AND leg-unfunded.js (NEW: NOTHING ON MAIN TO FREEZE)
const MARK = "[goal 167"

test(`every keeper module this goal changes has origin/main ${MAIN_SHA}'s copy, and no copy is this tree's`, () => {
  const dir = new URL("./", import.meta.url)
  const modules = readdirSync(dir).filter((f) => f.endsWith(".js"))
  const changed = modules.filter((f) => readFileSync(new URL(f, dir), "utf8").includes(MARK) && !NEW_IN_THIS_BRANCH.includes(f))
  const frozen = frozenNames()
  assert.ok(changed.length >= 4, `only ${changed.length} marked module(s)`)
  assert.deepEqual(changed.filter((f) => !frozen.includes(f)), [], "a changed module has no copy of main's text")
  for (const f of frozen) assert.ok(!readFileSync(new URL(`fixtures/main-${MAIN_SHA}/${f}.txt`, dir), "utf8").includes(MARK), `${f}'s copy carries this goal's mark`)
  for (const f of NEW_IN_THIS_BRANCH) assert.ok(modules.includes(f), `${f} is not in this tree`)
  // main's executor, as the differential loads it, imports none of this branch's new modules
  const src = readFileSync(mainExecutorSource(), "utf8")
  for (const f of NEW_IN_THIS_BRANCH) assert.ok(!src.includes(f), `main's executor imports ${f}`)
})

// [goal 168] The same claim for origin/main 08c697db (PR #773), the base of goal 168's differentials: every keeper module
// carrying a `[goal 168` mark has 08c697db's copy, and no copy carries the mark. Goal 168 adds no keeper module.
test(`[168] every keeper module goal 168 changes has origin/main ${MAIN_SHA_168}'s copy, and no copy is this tree's`, () => {
  const MARK_168 = "[goal 168"
  const dir = new URL("./", import.meta.url)
  const modules = readdirSync(dir).filter((f) => f.endsWith(".js"))
  const changed = modules.filter((f) => readFileSync(new URL(f, dir), "utf8").includes(MARK_168))
  const frozen = frozenNames(MAIN_SHA_168)
  assert.ok(changed.length >= 1, `only ${changed.length} marked module(s)`)
  assert.deepEqual(changed.filter((f) => !frozen.includes(f)), [], "a changed module has no copy of main's text")
  for (const f of frozen) {
    const text = readFileSync(new URL(`fixtures/main-${MAIN_SHA_168}/${f}.txt`, dir), "utf8")
    assert.ok(!text.includes(MARK_168), `${f}'s copy carries this goal's mark`)
    assert.ok(text.length > 1_000, `${f}'s copy is implausibly short (${text.length})`)
  }
  // 08c697db's keeper is the one PR #773 merged: its executor imports the two modules goal 167 added
  const src = readFileSync(mainExecutorSource(MAIN_SHA_168), "utf8")
  for (const f of NEW_IN_THIS_BRANCH) assert.ok(src.includes(f), `08c697db's executor does not import ${f}`)
})

// [goal 184] The same claim for origin/main 20e1d1a5 (PR #792), the base of goal 184's property and differential: every
// keeper module carrying a `[goal 184` mark has 20e1d1a5's copy, but order-status.js, which goal 184 adds; no copy carries
// the mark; main's executor, as loaded, imports no order-status.js and reads no cancelledOrders.
// One more rule here: every keeper module that imports a copied module is copied too (main's text, the same as this
// tree's: basket-wiring.js and basket-capability.js import basket-db.js, event-watcher.js and monitor.js import alert.js).
// Without it main's keeper would run TWO instances of basket-db.js (its BasketDbError class, so `instanceof` fails) and of
// alert.js (two cooldown maps): a differential then reports a difference that is the fixture's.
test(`[184] every keeper module goal 184 changes has origin/main ${MAIN_SHA_184}'s copy, and no copy is this tree's`, () => {
  const MARK_184 = "[goal 184"
  const NEW_184 = ["order-status.js"]
  const dir = new URL("./", import.meta.url)
  const modules = readdirSync(dir).filter((f) => f.endsWith(".js"))
  const changed = modules.filter((f) => readFileSync(new URL(f, dir), "utf8").includes(MARK_184) && !NEW_184.includes(f))
  const frozen = frozenNames(MAIN_SHA_184)
  // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): AND boot-reconcile.js (ITS readMarked STEP; ITS 20e1d1a5 COPY ADDED,
  // WITH leg-chain-count.js, WHICH IMPORTS IT: THE CLOSURE BELOW)
  assert.deepEqual(changed.sort(), ["alert.js", "basket-db.js", "boot-reconcile.js", "executor.js"])
  assert.deepEqual(changed.filter((f) => !frozen.includes(f)), [], "a changed module has no copy of main's text")
  for (const f of frozen) {
    const text = readFileSync(new URL(`fixtures/main-${MAIN_SHA_184}/${f}.txt`, dir), "utf8")
    assert.ok(!text.includes(MARK_184), `${f}'s copy carries this goal's mark`)
    assert.ok(text.length > 1_000, `${f}'s copy is implausibly short (${text.length})`)
    const here = readFileSync(new URL(f, dir), "utf8")
    if (changed.includes(f)) assert.notEqual(text, here, `${f}'s copy is this tree's text`)
    else assert.equal(text, here, `${f} is not changed by goal 184: its copy is main's text, the same as this tree's`)
  }
  // the importers' closure: a module (not a test, not a fixture) importing a copied module is copied
  const imports = (f) => [...readFileSync(new URL(f, dir), "utf8").matchAll(/from "\.\/([a-z0-9-]+\.js)"/g)].map((m) => m[1])
  const keeperModules = modules.filter((f) => !f.includes(".test.") && !f.includes("fixture"))
  const missing = keeperModules.filter((f) => !frozen.includes(f) && imports(f).some((i) => frozen.includes(i)))
  assert.deepEqual(missing, [], "a module importing a copied module has no copy (main's keeper would mix two instances)")
  assert.ok(frozen.length > changed.length, "control: the closure added the importers")
  for (const f of NEW_184) assert.ok(modules.includes(f), `${f} is not in this tree`)
  const src = readFileSync(mainExecutorSource(MAIN_SHA_184), "utf8")
  for (const f of NEW_184) assert.ok(!src.includes(f), `main's executor imports ${f}`)
  assert.ok(!src.includes("cancelledOrders"), "main's executor reads cancelledOrders")
})
