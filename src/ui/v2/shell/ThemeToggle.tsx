'use client'

import { useTheme } from '@/contexts/ThemeContext'
import { themeToggleEnabled } from '@/lib/theme-toggle'

/**
 * [light mode] The theme toggle (component-spec 2.3): 44 x 44, no fill, no border, a 20 px / 1.5 px line icon in `currentColor`. The
 * icon names the theme on screen (moon in light, sun in dark, as the pack draws it) and the label names what a press does. It stores an
 * explicit 'dark' or 'light' through ThemeContext; a stored 'system' is followed until the first press. Nothing renders with the gate off.
 */
export function ThemeToggle() {
  const { resolved, setMode } = useTheme()
  if (!themeToggleEnabled()) return null
  const light = resolved === 'light'
  const label = light ? 'Switch to dark theme' : 'Switch to light theme'
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={light}
      title={label}
      data-theme-toggle=""
      onClick={() => setMode(light ? 'dark' : 'light')}
      className="inline-flex h-11 w-11 flex-none items-center justify-center bg-transparent text-v2-muted transition-colors hover:text-v2-cream focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-teal"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        {light ? (
          <path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2Z" />
        ) : (
          <>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M18.7 5.3l-1.8 1.8M7.1 16.9l-1.8 1.8" />
          </>
        )}
      </svg>
    </button>
  )
}
