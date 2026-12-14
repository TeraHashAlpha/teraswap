// main-copy.fixture.mjs — TEST-ONLY (not a test): origin/main's keeper as it was when goal 167's branch was cut
// (8ebeac6e, PR #771), for a differential against this tree.
//
// fixtures/main-8ebeac6e/ holds main's text of EVERY keeper module this branch changes (`<name>.js.txt`, written by
// `git show 8ebeac6e:contracts/order-engine/executor/<name>.js`). They are written to a scratch directory as modules
// whose imports name, by absolute URL: main's copy of a module that has one, else this tree's module (unchanged by the
// branch, so the same text as main's), else the package this directory resolves. executor.js is then loaded from there
// by the cycle fixture (loadExecutor `source`), so the main keeper runs main's modules, never this tree's changes.
// main-copy.test.mjs checks that every changed module has its copy.

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

export const MAIN_SHA = "8ebeac6e"
const FROZEN = new URL(`./fixtures/main-${MAIN_SHA}/`, import.meta.url)
const HERE = new URL("./", import.meta.url)

/** The module names main's copies exist for (e.g. "executor.js"). */
export const frozenNames = () => readdirSync(FROZEN).filter((f) => f.endsWith(".js.txt")).map((f) => f.slice(0, -".txt".length)).sort()

let made = null
/** The file URL of main's executor.js in the scratch directory (written once per process). */
export function mainExecutorSource() {
  if (made) return made
  const names = frozenNames()
  const dir = mkdtempSync(join(tmpdir(), `keeper-main-${MAIN_SHA}-`))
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
  made = pathToFileURL(join(dir, "executor.js"))
  return made
}
