'use client'

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { LIGHT_THEME_COLOR, themeToggleEnabled } from '@/lib/theme-toggle'

export type ThemeMode = 'dark' | 'light' | 'system'

interface ThemeContextType {
  mode: ThemeMode
  setMode: (mode: ThemeMode) => void
  resolved: 'dark' | 'light' // what is actually applied
}

const ThemeContext = createContext<ThemeContextType>({
  mode: 'dark',
  setMode: () => {},
  resolved: 'dark',
})

export function useTheme() {
  return useContext(ThemeContext)
}

function getSystemTheme(): 'dark' | 'light' {
  if (typeof window === 'undefined') return 'dark'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function savedMode(): ThemeMode | null {
  if (typeof window === 'undefined') return null
  try {
    const saved = localStorage.getItem('teraswap-theme') as ThemeMode | null
    return saved && ['dark', 'light', 'system'].includes(saved) ? saved : null
  } catch {
    return null
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  // [light mode] With the toggle on, the first render already holds the stored choice: the pre-paint script has put light on <html>,
  // and starting from 'dark' would take it away for a frame. With it off, the start is 'dark' and the effect below loads it.
  const [mode, setModeState] = useState<ThemeMode>(() => (themeToggleEnabled() ? (savedMode() ?? 'dark') : 'dark'))
  const [resolved, setResolved] = useState<'dark' | 'light'>(() => (themeToggleEnabled() && mode !== 'dark' ? (mode === 'system' ? getSystemTheme() : mode) : 'dark'))

  // Load saved preference on mount
  useEffect(() => {
    const saved = localStorage.getItem('teraswap-theme') as ThemeMode | null
    if (saved && ['dark', 'light', 'system'].includes(saved)) {
      setModeState(saved)
    }
  }, [])

  // Resolve theme and apply class
  useEffect(() => {
    const apply = (resolvedTheme: 'dark' | 'light') => {
      setResolved(resolvedTheme)
      const root = document.documentElement
      root.classList.remove('dark', 'light')
      root.classList.add(resolvedTheme)
      // [light mode] The light palette of UI v2 asks for this attribute, so it exists only with the toggle on.
      if (themeToggleEnabled()) root.setAttribute('data-theme', resolvedTheme)
      // Update meta theme-color for mobile browsers
      const meta = document.querySelector('meta[name="theme-color"]')
      if (meta) {
        meta.setAttribute('content', resolvedTheme === 'dark' ? '#080B10' : themeToggleEnabled() ? LIGHT_THEME_COLOR : '#F5F0E8')
      }
    }

    if (mode === 'system') {
      apply(getSystemTheme())
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const handler = (e: MediaQueryListEvent) => apply(e.matches ? 'dark' : 'light')
      mq.addEventListener('change', handler)
      return () => mq.removeEventListener('change', handler)
    } else {
      apply(mode)
    }
  }, [mode])

  function setMode(m: ThemeMode) {
    setModeState(m)
    localStorage.setItem('teraswap-theme', m)
  }

  return (
    <ThemeContext.Provider value={{ mode, setMode, resolved }}>
      {children}
    </ThemeContext.Provider>
  )
}
