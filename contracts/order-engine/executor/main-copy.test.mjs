// [goal 167] main-copy.fixture.mjs runs origin/main 8ebeac6e's keeper with main's own text of every module this branch
// changes. This file checks that claim: every keeper module that carries a `[goal 167` mark (each change of this goal
// does) has main's copy, unless it is new in this branch; and no copy carries the mark (it is main's text).
//
// Run: node --test contracts/order-engine/executor/main-copy.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"

import { MAIN_SHA, frozenNames, mainExecutorSource } from "./main-copy.fixture.mjs"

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
