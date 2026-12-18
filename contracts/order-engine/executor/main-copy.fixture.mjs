// main-copy.fixture.mjs — TEST-ONLY (not a test): origin/main's keeper as it was when goal 167's branch was cut
// (8ebeac6e, PR #771), for a differential against this tree.
//
// fixtures/main-8ebeac6e/ holds main's text of EVERY keeper module this branch changes (`<name>.js.txt`, written by
// `git show 8ebeac6e:contracts/order-engine/executor/<name>.js`). They are written to a scratch directory as modules
// whose imports name, by absolute URL: main's copy of a module that has one, else this tree's module (unchanged by the
// branch, so the same text as main's), else the package this directory resolves. executor.js is then loaded from there
// by the cycle fixture (loadExecutor `source`), so the main keeper runs main's modules, never this tree's changes.
// main-copy.test.mjs checks that every changed module has its copy.
// [goal 168] The same for origin/main 08c697db (PR #773, when goal 168's branch was cut): fixtures/main-08c697db/ holds its
// text of every keeper module goal 168 changes; `mainExecutorSource(MAIN_SHA_168)` loads that keeper.
// [goal 184] The same for origin/main 20e1d1a5 (PR #792, when goal 184's branch was cut): fixtures/main-20e1d1a5/ holds its
// text of every keeper module goal 184 changes (alert.js, basket-db.js, executor.js; order-status.js is new);
// `mainExecutorSource(MAIN_SHA_184)` loads that keeper.

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

export const MAIN_SHA = "8ebeac6e"
export const MAIN_SHA_168 = "08c697db"
export const MAIN_SHA_184 = "20e1d1a5"
const frozenDir = (sha) => new URL(`./fixtures/main-${sha}/`, import.meta.url)
const HERE = new URL("./", import.meta.url)

/** The module names main's copies exist for (e.g. "executor.js"). */
export const frozenNames = (sha = MAIN_SHA) => readdirSync(frozenDir(sha)).filter((f) => f.endsWith(".js.txt")).map((f) => f.slice(0, -".txt".length)).sort()

const made = new Map()
/** The file URL of main's executor.js in the scratch directory (written once per process and SHA). */
export function mainExecutorSource(sha = MAIN_SHA) {
  if (made.has(sha)) return made.get(sha)
  const FROZEN = frozenDir(sha)
  const names = frozenNames(sha)
  const dir = mkdtempSync(join(tmpdir(), `keeper-main-${sha}-`))
  const resolve = (spec) => {
    if (spec.startsWith("./")) {
      const name = spec.slice(2)
      return names.includes(name) ? pathToFileURL(join(dir, name)).href : new URL(spec, HERE).href
    }
    if (spec.startsWith("../")) return new URL(spec, HERE).href
    if (spec.startsWith("node:") || builtinModules.includes(spec)) return spec
    return import.meta.resolve(spec)
  }
  for (const name of names) {
    const src = readFileSync(new URL(`${name}.txt`, FROZEN), "utf8").replace(
      /^((?:import\b[^\n]*?\bfrom|import|export\b[^\n]*?\bfrom|\}\s*from)\s*)"([^"\n]+)"/gm,
      (_m, head, spec) => `${head}"${resolve(spec)}"`,
    )
    writeFileSync(join(dir, name), src)
  }
  made.set(sha, pathToFileURL(join(dir, "executor.js")))
  return made.get(sha)
}
