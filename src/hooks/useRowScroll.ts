'use client'

/**
 * [feat/token-selector-arrows-stocks] The state behind the arrow buttons at the two ends of a horizontally scrolling chip row
 * (v1 CategoryChips, v2 ScrollRow). Layout: frame [ left arrow | scroller | right arrow ]. The arrows sit BESIDE the scroller,
 * so they never cover a chip, focused or not.
 *
 *  - no overflow ⇒ no arrows at all (the row looks as it did before);
 *  - overflow ⇒ both arrows take their space, and only the side with more content is visible. Keeping the space means the
 *    chips do not jump when a side runs out;
 *  - a chip reached with the keyboard is scrolled fully into the row. Chromium leaves a partly visible chip where it is, and
 *    next to an arrow that would hide nearly all of it;
 *  - wheel, trackpad and drag are the row's own business: this only listens to `scroll`.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** One click moves this share of the row's visible width. */
const SCROLL_FRACTION = 0.8

function isKeyboardFocus(el: Element): boolean {
  try {
    return el.matches(':focus-visible')
  } catch {
    return false // an engine without :focus-visible keeps the browser's own focus scrolling
  }
}

export function useRowScroll(contentKey: unknown) {
  const frameRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const leftRef = useRef<HTMLButtonElement>(null)
  const rightRef = useRef<HTMLButtonElement>(null)
  const [overflows, setOverflows] = useState(false)
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)

  const measure = useCallback(() => {
    const frame = frameRef.current
    const el = scrollerRef.current
    if (!frame || !el) return
    // Overflow is judged against the FRAME (the row without arrows). Judged against the scroller the arrows have narrowed, a
    // row that would fit without them would keep them for ever.
    const over = el.scrollWidth > frame.clientWidth + 1
    const max = el.scrollWidth - el.clientWidth
    setOverflows(over)
    setCanLeft(over && el.scrollLeft > 1)
    setCanRight(over && el.scrollLeft < max - 1)
  }, [])

  // After the chips change, and after the arrows appear or leave (the scroller's width changes with them).
  useLayoutEffect(() => {
    measure()
  }, [measure, contentKey, overflows])

  useEffect(() => {
    const frame = frameRef.current
    const el = scrollerRef.current
    if (!frame || !el) return
    // Keyboard only: moving the row on mouse-down would slide the chip out from under the click.
    const revealFocused = (event: FocusEvent) => {
      const chip = event.target as HTMLElement
      if (chip === el || !isKeyboardFocus(chip)) return
      const row = el.getBoundingClientRect()
      const box = chip.getBoundingClientRect()
      if (box.left < row.left) el.scrollLeft -= row.left - box.left
      else if (box.right > row.right) el.scrollLeft += Math.min(box.right - row.right, box.left - row.left)
    }
    el.addEventListener('focusin', revealFocused)
    el.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    // Chips can change width with no event of ours (web font arriving, the sheet resizing).
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    for (const node of [frame, el, ...Array.from(el.children)]) observer?.observe(node)
    return () => {
      el.removeEventListener('focusin', revealFocused)
      el.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [measure, contentKey])

  // An arrow that is about to hide while it holds keyboard focus would drop focus on the page: hand it to the other arrow.
  useLayoutEffect(() => {
    const focused = document.activeElement
    if (!canRight && canLeft && focused === rightRef.current) leftRef.current?.focus()
    else if (!canLeft && canRight && focused === leftRef.current) rightRef.current?.focus()
  }, [canLeft, canRight])

  const scrollRow = useCallback((direction: -1 | 1) => {
    const el = scrollerRef.current
    if (!el) return
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollBy({ left: direction * Math.round(el.clientWidth * SCROLL_FRACTION), behavior: reduced ? 'instant' : 'smooth' })
  }, [])

  return { frameRef, scrollerRef, leftRef, rightRef, overflows, canLeft, canRight, scrollRow }
}
