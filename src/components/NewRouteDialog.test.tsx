// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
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
