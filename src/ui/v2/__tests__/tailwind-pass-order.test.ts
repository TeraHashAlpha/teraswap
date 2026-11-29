// @vitest-environment node
/**
 * [fix/remove-post-execution-claim round 2] The v1 stylesheet must not depend on which CSS file a PostCSS worker compiled first.
 *
 * Tailwind 3 keeps the config path in the plugin's closure and overwrites it with each file's `@config`
 * (node_modules/tailwindcss/lib/plugin.js:27, `configOrPath = findAtConfigPath(root, result) ?? configOrPath`). A Turbopack
 * PostCSS worker builds the plugins from postcss.config.js once and reuses them for every file it gets. So a worker that
 * compiled src/ui/v2/v2.css (which names tailwind.v2.config.ts) before src/app/globals.css built the v1 sheet with v2's config:
 * CI run 46145560620, `check-v1-css FAIL ... lacks .bg-cream-15 ... contains .text-v2-text (34034 bytes)`. On a 10-CPU Mac the
 * two files land in different workers, so local builds stayed green. globals.css now names its own config.
 *
 * Here ONE set of plugin instances compiles both files, in both orders, and the guard's own markers judge the result.
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import postcss, { type AcceptedPlugin } from 'postcss'
import { describe, expect, it } from 'vitest'
import { ANCHOR, V1_ONLY, V2_ONLY, classNames } from '../../../../scripts/check-v1-css.mjs'

const ROOT = process.cwd()
const requireFromRoot = createRequire(join(ROOT, 'package.json'))
const GLOBALS = join(ROOT, 'src/app/globals.css')
const V2 = join(ROOT, 'src/ui/v2/v2.css')

/** The plugins exactly as postcss.config.js lists them, one instance each, as one PostCSS worker holds them. */
function workerPlugins(): AcceptedPlugin[] {
  const config = requireFromRoot('./postcss.config.js') as { plugins: Record<string, object> }
  return Object.entries(config.plugins).map(([name, options]) => requireFromRoot(name)(options))
}

async function compileInOrder(files: readonly string[]): Promise<Record<string, string>> {
  const processor = postcss(workerPlugins())
  const out: Record<string, string> = {}
  for (const file of files) out[file] = (await processor.process(readFileSync(file, 'utf8'), { from: file })).css
  return out
}

const has = (css: string, cls: string) => classNames(css).has(cls)

describe('the v1 Tailwind pass compiles v1 whatever the worker compiled before it', { timeout: 30_000 }, () => {
  it.each([
    ['v2.css first (the order that crossed CI)', [V2, GLOBALS]],
    ['globals.css first', [GLOBALS, V2]],
  ])('%s: v1 has every v1 marker and no v2 marker; v2 the reverse', async (_order, files) => {
    const out = await compileInOrder(files)
    const v1 = out[GLOBALS]
    const v2 = out[V2]
    expect(v1).toContain(ANCHOR)
    for (const m of V1_ONLY) expect(has(v1, m), `v1 lacks .${m}`).toBe(true)
    for (const m of V2_ONLY) expect(has(v1, m), `v1 contains .${m}`).toBe(false)
    for (const m of V2_ONLY) expect(has(v2, m), `v2 lacks .${m}`).toBe(true)
    for (const m of V1_ONLY) expect(has(v2, m), `v2 contains .${m}`).toBe(false)
  })

  it('both orders give byte-identical sheets', async () => {
    const a = await compileInOrder([V2, GLOBALS])
    const b = await compileInOrder([GLOBALS, V2])
    expect(a[GLOBALS]).toBe(b[GLOBALS])
    expect(a[V2]).toBe(b[V2])
  })

  it('globals.css names tailwind.config.ts, and v2.css names tailwind.v2.config.ts', () => {
    const atConfig = (file: string) => {
      const m = readFileSync(file, 'utf8').match(/^@config\s+["']([^"']+)["'];/m)
      return m ? resolve(dirname(file), m[1]) : null
    }
    expect(atConfig(GLOBALS)).toBe(join(ROOT, 'tailwind.config.ts'))
    expect(atConfig(V2)).toBe(join(ROOT, 'tailwind.v2.config.ts'))
  })
})
