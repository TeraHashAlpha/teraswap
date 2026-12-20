import { darkTheme, lightTheme } from '@rainbow-me/rainbowkit'
import { v2BodyFontFamily } from '../font-loader'
import { V2_COLORS } from '../tokens'

/**
 * [ADR-025] RainbowKit connect-modal theme (pack 04): accent cream, solid --bg, square (Round 7 D3 item 13: a full-bleed sheet, hairline only), IBM Plex Sans (Round 7 D1).
 * [light mode] `light`: the same modal on paper. Its colours are the CSS tokens of tokens.light.css (the modal hangs from <body>, which
 * inherits them from <html>), so no colour is typed here.
 * Applied by a nested RainbowKitProvider inside the shell, so v1's root provider (gold accent, light/dark by user
 * preference) is untouched. The wallet list itself is `wagmiConfig`'s — nothing is re-declared here.
 */
export function createV2RainbowTheme(light = false) {
  if (light) return createV2LightRainbowTheme()
  const base = darkTheme({
    accentColor: V2_COLORS.cream,
    accentColorForeground: V2_COLORS.bg,
    borderRadius: 'none',
    overlayBlur: 'small',
  })
  return {
    ...base,
    colors: {
      ...base.colors,
      modalBackground: V2_COLORS.bg,
      modalBorder: 'rgba(234,223,182,.16)', // --hairline
      modalText: V2_COLORS.text,
      modalTextSecondary: V2_COLORS.muted,
      modalTextDim: V2_COLORS.dim,
      generalBorder: 'rgba(234,223,182,.16)', // --hairline
      menuItemBackground: 'transparent',
    },
    radii: { ...base.radii, modal: '0px' },
    fonts: { body: v2BodyFontFamily },
  }
}

function createV2LightRainbowTheme() {
  const base = lightTheme({ accentColor: 'var(--lm-cta-bg)', accentColorForeground: 'var(--lm-cta-text)', borderRadius: 'none', overlayBlur: 'small' })
  return {
    ...base,
    colors: {
      ...base.colors,
      modalBackground: 'var(--lm-overlay)',
      modalBackdrop: 'var(--lm-backdrop)',
      modalBorder: 'var(--lm-line-strong)',
      modalText: 'var(--lm-text)',
      modalTextSecondary: 'var(--lm-muted)',
      modalTextDim: 'var(--lm-dim)',
      generalBorder: 'var(--lm-line)',
      menuItemBackground: 'transparent',
      closeButton: 'var(--lm-muted)',
      closeButtonBackground: 'transparent',
    },
    radii: { ...base.radii, modal: '0px' },
    fonts: { body: v2BodyFontFamily },
  }
}
