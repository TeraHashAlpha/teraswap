'use client'

import type { HTMLAttributes, Ref } from 'react'
import { useRowScroll } from '@/hooks/useRowScroll'

function RowArrow({ what, side, shown, buttonRef, onClick }: { what: string; side: 'left' | 'right'; shown: boolean; buttonRef: Ref<HTMLButtonElement>; onClick: () => void }) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={`Scroll ${what} ${side}`}
      onClick={onClick}
      style={{ visibility: shown ? 'visible' : 'hidden' }}
      className="ts-scroll-arrow text-v2-muted hover:text-v2-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-teal"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
        <path d={side === 'left' ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'} fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </button>
  )
}

interface Props extends Omit<HTMLAttributes<HTMLDivElement>, 'className'> {
  /** Names the arrows: "Scroll <what> left" / "Scroll <what> right". */
  what: string
  /** Changes when the chips do, so the row is measured again. */
  contentKey: unknown
  /** Spacing of the whole row (arrows included). */
  className?: string
}

/** A horizontally scrolling chip row with an arrow button at each end for a mouse. Remaining props go to the scroller itself. */
export function ScrollRow({ what, contentKey, className = '', children, ...scrollerProps }: Props) {
  const { frameRef, scrollerRef, leftRef, rightRef, overflows, canLeft, canRight, scrollRow } = useRowScroll(contentKey)
  return (
    <div ref={frameRef} className={`ts-scroll-row ${className}`}>
      {overflows && <RowArrow what={what} side="left" shown={canLeft} buttonRef={leftRef} onClick={() => scrollRow(-1)} />}
      <div ref={scrollerRef} {...scrollerProps} className="ts-scroll-x">
        {children}
      </div>
      {overflows && <RowArrow what={what} side="right" shown={canRight} buttonRef={rightRef} onClick={() => scrollRow(1)} />}
    </div>
  )
}
