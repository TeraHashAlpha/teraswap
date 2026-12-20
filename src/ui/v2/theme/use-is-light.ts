'use client'

import { useTheme } from '@/contexts/ThemeContext'
import { themeToggleEnabled } from '@/lib/theme-toggle'

/** [light mode] Is the light theme on screen? Never with the toggle gate off, whatever is stored. */
export function useIsLight(): boolean {
  const { resolved } = useTheme()
  return themeToggleEnabled() && resolved === 'light'
}
