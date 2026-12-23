'use client'

import { useEffect, useRef } from 'react'

/**
 * [goal 199 R4 / R6] v1's dialog for a route that failed: the question before a route that pays less (Cancel + Continue), the offer
 * of CoW (R2-5: Cancel + Use CoW Swap), or the word that no other route is left (OK only). Same structure as SwapUnpricedConsentDialog, without the checkbox. Focus stays inside.
 */
export default function NewRouteDialog({ title, body, continueLabel = 'Continue', onContinue, onClose }: { title: string; body: string; continueLabel?: string; onContinue?: () => void; onClose: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    closeRef.current?.focus()
  }, [])
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') { onClose(); return }
      if (e.key !== 'Tab' || !panelRef.current) return
      const buttons = [...panelRef.current.querySelectorAll('button')]
      const at = buttons.findIndex((b) => b === document.activeElement)
      const edge = e.shiftKey ? 0 : buttons.length - 1
      if (at !== -1 && at !== edge) return // the browser's own step stays inside
      e.preventDefault()
      buttons[e.shiftKey ? buttons.length - 1 : 0].focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center bg-black/80 p-4 pt-[10vh]" role="presentation">
      <div
        ref={panelRef}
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
              {continueLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
