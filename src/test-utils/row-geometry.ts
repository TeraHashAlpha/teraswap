/**
 * [feat/token-selector-arrows-stocks] jsdom does no layout: every element is 0 px wide and cannot scroll. This gives every
 * element one visible width and one content width, a scrollLeft that clamps like a real scroll container, and a scrollBy that
 * moves it and fires `scroll`. The real layout (arrows beside the row, touch hiding, the animation) is checked in Chromium.
 */
import { act } from '@testing-library/react'
import { vi } from 'vitest'

export interface RowGeometry {
  /** Width every element reports as its visible width. */
  visible: number
  /** Width every element reports as its content width. */
  content: number
}

export function installRowGeometry(initial: RowGeometry) {
  const geometry: RowGeometry = { ...initial }
  const offsets = new WeakMap<Element, number>()
  const clamp = (x: number) => Math.max(0, Math.min(x, Math.max(0, geometry.content - geometry.visible)))
  const scrollBy = vi.fn(function (this: HTMLElement, options: ScrollToOptions) {
    this.scrollLeft = this.scrollLeft + (options.left ?? 0)
  })
  const proto = HTMLElement.prototype
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => geometry.visible })
  Object.defineProperty(proto, 'scrollWidth', { configurable: true, get: () => Math.max(geometry.content, geometry.visible) })
  Object.defineProperty(proto, 'scrollLeft', {
    configurable: true,
    get(this: Element) {
      return clamp(offsets.get(this) ?? 0)
    },
    set(this: Element, x: number) {
      offsets.set(this, clamp(x))
      this.dispatchEvent(new Event('scroll'))
    },
  })
  Object.defineProperty(proto, 'scrollBy', { configurable: true, writable: true, value: scrollBy })

  return {
    scrollBy,
    /** Change the widths and let the rows re-measure (what a window resize does). */
    resize(next: Partial<RowGeometry>) {
      Object.assign(geometry, next)
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    },
    restore() {
      for (const key of ['clientWidth', 'scrollWidth', 'scrollLeft', 'scrollBy']) delete (proto as unknown as Record<string, unknown>)[key]
    },
  }
}

/** matchMedia that answers `true` only for the reduced-motion query, when `reduced`. */
export function stubReducedMotion(reduced: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion: reduce'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }))
}
