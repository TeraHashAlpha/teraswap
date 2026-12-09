// @vitest-environment jsdom
/**
 * [chore/remove-sentry-package] The root error page no longer claims a report was sent. With Sentry removed
 * (docs/security/SENTRY-STATUS.md) nobody is notified of an error, so the page says "Please try again."
 * and the error goes to the browser console only, once per error.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent } from '@testing-library/react'
import GlobalError from './global-error'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('GlobalError (src/app/global-error.tsx)', () => {
  it('says the error happened and asks to try again; it does not say anyone was notified', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { container } = render(<GlobalError error={new Error('boom')} reset={() => {}} />)
    const text = container.textContent ?? ''
    expect(text).toContain('An unexpected error occurred. Please try again.')
    expect(text).not.toMatch(/notified/i)
  })

  it('logs the error with console.error, with the error object itself', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const error = Object.assign(new Error('boom'), { digest: 'd1' })
    render(<GlobalError error={error} reset={() => {}} />)
    expect(spy.mock.calls.filter((args) => args.includes(error))).toEqual([[error]])
  })

  it('"Try Again" calls reset', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reset = vi.fn()
    const { getByText } = render(<GlobalError error={new Error('boom')} reset={reset} />)
    fireEvent.click(getByText('Try Again'))
    expect(reset).toHaveBeenCalledTimes(1)
  })
})
