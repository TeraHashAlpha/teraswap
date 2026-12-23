/**
 * WCAG contrast of a rendered v1 element in v1's dark and light themes, from the CSS v1 really ships: globals.css through Tailwind.
 * v1's light theme is a list of `html.light .<class>` overrides, so a class without one (an arbitrary `bg-[#…]`) keeps its dark colour
 * there, and a class Tailwind does not know (`text-cream-70`) paints nothing and the text inherits. Both are followed here.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import postcss, { type Rule } from 'postcss'
import tailwindcss from 'tailwindcss'

type Theme = 'dark' | 'light'
type Rgba = [number, number, number, number]
type Styles = Map<string, Map<string, { value: string; important: boolean }>>

const GLOBALS = join(process.cwd(), 'src/app/globals.css')
const THEMES: Record<Theme, string> = { dark: 'html.dark', light: 'html.light' }

/** Every single-class rule (`.x`, and `html.light .x` for light) of v1's stylesheet, for the classes `element` uses. */
export async function v1Contrast(root: Element) {
  const classes = [root, ...root.querySelectorAll('*')].flatMap((e) => [...e.classList])
  const { default: config } = await import('../../tailwind.config')
  const css = readFileSync(GLOBALS, 'utf8').replace(/@config [^;]+;/, '')
  const sheet = (await postcss([tailwindcss({ ...config, content: [{ raw: classes.join(' '), extension: 'html' }] })]).process(css, { from: GLOBALS })).root

  const variables: Record<Theme, Map<string, string>> = { dark: new Map(), light: new Map() }
  const rules: Record<Theme | 'base', Styles> = { base: new Map(), dark: new Map(), light: new Map() }
  sheet.walkRules((rule: Rule) => {
    if (rule.parent?.type === 'atrule') return // media queries: none of them is about colour
    for (const selector of rule.selectors) {
      for (const theme of ['dark', 'light'] as const) {
        if (selector === THEMES[theme]) rule.walkDecls(/^--/, (d) => { variables[theme].set(d.prop, d.value) })
      }
      const [, light, name] = /^(html\.light )?\.((?:\\.|[\w-])+)$/.exec(selector) ?? []
      if (!name) continue
      const styles = rules[light ? 'light' : 'base']
      const own = styles.get(name.replace(/\\/g, '')) ?? new Map<string, { value: string; important: boolean }>()
      rule.walkDecls(/^(color|background-color)$/, (d) => { own.set(d.prop, { value: d.value, important: d.important ?? false }) })
      styles.set(name.replace(/\\/g, ''), own)
    }
  })

  const parse = (value: string, theme: Theme): Rgba => {
    const plain = value.replace(/var\((--[\w-]+)(?:,\s*([^)]+))?\)/g, (_, name: string, fallback?: string) => variables[theme].get(name) ?? fallback ?? '1')
    const hex = /^#([0-9a-f]{6})$/i.exec(plain)
    if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1) as Rgba
    const parts = plain.match(/[\d.]+/g)?.map(Number)
    if (!/^rgba?\(/.test(plain) || !parts || parts.length < 3) throw new Error(`unreadable colour: ${value}`)
    return [parts[0], parts[1], parts[2], parts[3] ?? 1]
  }
  const own = (el: Element, prop: 'color' | 'background-color', theme: Theme): Rgba | null => {
    const of = (styles: Styles) => [...el.classList].map((c) => styles.get(c)?.get(prop)).findLast(Boolean)
    const found = (theme === 'light' ? of(rules.light) : undefined) ?? of(rules.base)
    return found ? parse(found.value, theme) : null
  }
  const up = (el: Element): Element[] => (el === root || !el.parentElement ? [el] : [el, ...up(el.parentElement)])
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba
  const luminance = (c: Rgba) => {
    const [r, g, b] = c.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }

  return (el: Element, theme: Theme): number => {
    const line = up(el)
    const page = parse('var(--bg-primary)', theme)
    const back = line.map((e) => own(e, 'background-color', theme)).filter((c): c is Rgba => c !== null).reduceRight((under, top) => over(top, under), page)
    const text = line.map((e) => own(e, 'color', theme)).find((c) => c !== null) ?? parse('var(--text-primary)', theme)
    const [hi, lo] = [luminance(over(text, back)), luminance(back)].sort((a, b) => b - a)
    return (hi + 0.05) / (lo + 0.05)
  }
}
