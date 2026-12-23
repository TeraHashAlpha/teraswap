'use client'

import { useEffect, useRef } from 'react'

/**
 * [goal 199 R4 / R6] v1's dialog for a route that failed: the question before a route that pays less (Cancel + Continue), or the word
 * that no other route is left (OK only). Same structure as SwapUnpricedConsentDialog, without the checkbox.
 */
export default function NewRouteDialog({ title, body, onContinue, onClose }: { title: string; body: string; onContinue?: () => void; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    closeRef.current?.focus()
  }, [])
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center bg-black/80 p-4 pt-[10vh]" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-route-heading"
        aria-describedby="new-route-body"
        data-testid="new-route-dialog"
        className="w-full max-w-md rounded-2xl border border-cream-08 bg-surface-secondary p-5 shadow-2xl"
      >
        <h2 id="new-route-heading" className="mb-2 text-sm font-semibold text-cream">{title}</h2>
        <p id="new-route-body" data-testid="new-route-body" className="mb-4 text-[13px] leading-relaxed text-cream-75">{body}</p>
        <div className="flex gap-3">
          <button
            ref={closeRef}
            onClick={onClose}
            className="flex-1 rounded-xl border border-cream-08 py-2.5 text-xs font-semibold text-cream-65 transition hover:bg-cream-08 hover:text-cream"
          >
            {onContinue ? 'Cancel' : 'OK'}
          </button>
          {onContinue && (
            <button onClick={onContinue} className="flex-1 rounded-xl bg-cream-gold py-2.5 text-xs font-bold text-[#080B10] transition hover:bg-gold-light">
              Continue
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
