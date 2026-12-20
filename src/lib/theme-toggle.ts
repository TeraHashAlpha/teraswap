/**
 * [light mode] The gate for the light theme and its toggle. ON only when `NEXT_PUBLIC_THEME_TOGGLE` is exactly 'true' at build time.
 * OFF (the default): no toggle, no `data-theme`, no light `theme-color` of ours and no pre-paint script, so the site behaves as it did
 * before for every stored theme choice. Written as a function so the literal is still inlined by Next and a test can set it.
 */
export function themeToggleEnabled(): boolean {
  return process.env.NEXT_PUBLIC_THEME_TOGGLE === 'true'
}

/** The browser chrome colour of the light theme (the paper of tokens.light.css). */
export const LIGHT_THEME_COLOR = '#F4F1EA'

/**
 * Runs in <head> before the first paint, only in a build with the gate on: applies a stored (or system) light choice to <html> so the
 * page never flashes dark first. It does what ThemeContext does once React is up, from the same key; ThemeContext stays the owner.
 * The policy already allows inline scripts (csp-policy.js `script-src 'self' 'unsafe-inline'`): nothing there changes.
 */
export const THEME_PREPAINT_SCRIPT = `(function(){try{var m=localStorage.getItem('teraswap-theme');var r=m==='light'||(m==='system'&&!window.matchMedia('(prefers-color-scheme: dark)').matches)?'light':'dark';var d=document.documentElement;d.classList.remove('dark','light');d.classList.add(r);d.setAttribute('data-theme',r);if(r==='light'){var t=document.querySelector('meta[name="theme-color"]');if(t)t.setAttribute('content','${LIGHT_THEME_COLOR}')}}catch(e){}})()`
