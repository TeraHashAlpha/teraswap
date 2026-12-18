/**
 * [fix/ui-v2-sheets-above-floating-buttons] Stacking does not exist in jsdom, so this pins the three facts the real-render check
 * (`__tests__/mobile/sheets-above-fabs.pw.ts`, CI job v2-mobile-parity) depends on:
 *
 *   1. the sheet root's own z-index is above the floating buttons' and below the toasts' (a toast stays visible over a sheet);
 *   2. both shells mark their `relative z-10` content layer `ts-v2-layer`;
 *   3. modals.css lets that layer drop its z-index (and so stop being a stacking context) while a sheet is inside it, which is what
 *      puts the sheet's 80 in the same context as the buttons' 50. With no sheet inside it the layer keeps `z-10`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8')
const css = read('modals.css')
const fabs = read('../shell/Fabs.tsx')
const toasts = read('../shell/toasts.tsx')

const z = (text: string, anchor: string, pattern: RegExp): number => {
  const at = text.indexOf(anchor)
  expect(at, `${anchor} is in the file`).toBeGreaterThanOrEqual(0)
  const m = pattern.exec(text.slice(at, at + 400))
  expect(m, `a z-index near ${anchor}`).not.toBeNull()
  return Number(m![1])
}

describe('a sheet is above the floating buttons and below the toasts', () => {
  const sheet = z(css, '.ts-sheet-root {', /z-index:\s*(\d+)/)
  const fab = z(fabs, "const FAB =", /\bz-(\d+)\b/)
  const toast = z(toasts, 'aria-label="Notifications"', /z-\[(\d+)\]/)

  it('reads the three values (positive control: they are the ones the browser test measures)', () => {
    expect([sheet, fab, toast]).toEqual([80, 50, 200])
  })
  it('sheet root > floating buttons, toasts > sheet root', () => {
    expect(sheet).toBeGreaterThan(fab)
    expect(toast).toBeGreaterThan(sheet)
  })
})

describe('the content layer lets the sheet reach the buttons', () => {
  for (const shell of ['AppShell.tsx', 'ContentShell.tsx']) {
    it(`${shell}: the \`relative z-10\` layer carries ts-v2-layer`, () => {
      const src = read(`../shell/${shell}`)
      expect(src).toContain('className="ts-v2-layer relative z-10 flex min-h-screen flex-col"')
    })
  }
  it('modals.css: the layer drops its z-index only while a sheet root is inside it', () => {
    expect(css).toContain('.ts-v2-layer:has(.ts-sheet-root) { z-index: auto; }')
  })
  it('negative control: no unconditional rule takes the layer\'s z-index away', () => {
    const rules = css.split('\n').filter((l) => l.startsWith('.ts-v2-layer'))
    expect(rules).toHaveLength(1)
    expect(rules[0]).toContain(':has(.ts-sheet-root)')
  })
})
