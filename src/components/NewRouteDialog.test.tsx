// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { v1Contrast } from '@/test-utils/v1-contrast'
import NewRouteDialog from './NewRouteDialog'

afterEach(cleanup)
const question = () => render(<NewRouteDialog title="This route is no longer available" body="New route: KyberSwap." onContinue={() => {}} onClose={() => {}} />)

describe('[goal 199 R2-3] the question is readable in both v1 themes', () => {
  it.each(['dark', 'light'] as const)('%s: every text at 4.5:1 or more', async (theme) => {
    question()
    const dialog = screen.getByRole('dialog')
    const contrast = await v1Contrast(dialog)
    const texts = [screen.getByRole('heading'), screen.getByTestId('new-route-body'), ...screen.getAllByRole('button')]
    expect(texts).toHaveLength(4)
    for (const el of texts) expect(contrast(el, theme), `${theme}: ${el.textContent}`).toBeGreaterThanOrEqual(4.5)
  })
})

describe('[goal 199 R2-6] focus stays inside while the dialog is open', () => {
  /** What a browser does with Tab: our handler first, then its own step to the next button on the page, unless it was prevented. */
  const tab = (shiftKey: boolean) => {
    const event = createEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', shiftKey })
    fireEvent(document.activeElement ?? document.body, event)
    if (event.defaultPrevented) return
    const all = [...document.querySelectorAll('button')]
    const next = all[all.indexOf(document.activeElement as HTMLButtonElement) + (shiftKey ? -1 : 1)]
    if (next) next.focus()
    else (document.activeElement as HTMLElement).blur()
  }
  it.each([['Tab', false, true], ['Shift+Tab', true, true], ['Tab, one button', false, false]] as const)('8 of 8 presses of %s', (_, shift, two) => {
    render(<><button>before</button><NewRouteDialog title="t" body="b" onContinue={two ? () => {} : undefined} onClose={() => {}} /><button>after</button></>)
    const dialog = screen.getByRole('dialog')
    const inside = Array.from({ length: 8 }, () => { tab(shift); return dialog.contains(document.activeElement) })
    expect(inside).toEqual(Array(8).fill(true))
  })
  it('focus that was lost to the page comes back on the next Tab', () => {
    question()
    ;(document.activeElement as HTMLElement).blur()
    tab(false)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
  })
})
