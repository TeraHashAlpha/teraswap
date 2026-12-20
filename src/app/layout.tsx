import type { Metadata } from 'next'
import localFont from 'next/font/local'
import ClientProviders from './client-providers'
import ServiceWorkerRegistration from '@/components/ServiceWorkerRegistration'
import { SITE_META_DESCRIPTION } from '@/config/product-claims'
import { THEME_PREPAINT_SCRIPT, themeToggleEnabled } from '@/lib/theme-toggle'
import './globals.css'

// Self-hosted (src/fonts/README.md) — builds must not depend on a third-party font fetch.
const inter = localFont({
  src: '../fonts/inter/InterVariable-latin.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-inter',
})

// Clash Display (ITF FFL 2.0 permits self-hosting): reserved for the visual redesign; not applied
const clashDisplay = localFont({
  src: '../fonts/clash-display/ClashDisplay-Variable.woff2',
  weight: '200 700',
  display: 'swap',
  variable: '--font-clash',
  preload: false,
})

const jetbrainsMono = localFont({
  src: [
    { path: '../fonts/jetbrains-mono/JetBrainsMono-Regular.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/jetbrains-mono/JetBrainsMono-Medium.woff2', weight: '500', style: 'normal' },
    { path: '../fonts/jetbrains-mono/JetBrainsMono-SemiBold.woff2', weight: '600', style: 'normal' },
  ],
  display: 'swap',
  variable: '--font-mono',
})

const SITE_URL = 'https://www.teraswap.app'
const SITE_TITLE = 'TeraSwap: The Gold Standard of DeFi Trading'
const SITE_DESCRIPTION = SITE_META_DESCRIPTION

export const metadata: Metadata = {
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  metadataBase: new URL(SITE_URL),
  keywords: [
    'DeFi', 'DEX aggregator', 'meta-aggregator', 'Ethereum', 'swap',
    'TeraSwap', '1inch', '0x', 'CoW Protocol', 'Uniswap', 'ParaSwap',
    'KyberSwap', 'Chainlink', 'best rate',
    'privacy', 'IP protection', 'DefiLlama', 'non-custodial',
  ],
  authors: [{ name: 'TeraSwap' }],
  creator: 'TeraSwap',
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: SITE_URL,
    siteName: 'TeraSwap',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [
      {
        url: '/og-teraswap-v2.png',
        width: 1200,
        height: 630,
        alt: 'TeraSwap: Compare. Verify. Swap. Repeat.',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: ['/og-teraswap-v2.png'],
  },
  robots: {
    index: true,
    follow: true,
  },
  manifest: '/manifest.json',
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: 'any' },
      { url: '/favicon.svg', type: 'image/svg+xml' },
    ],
    apple: '/apple-touch-icon.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'TeraSwap',
  },
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`dark ${inter.variable} ${jetbrainsMono.variable} ${clashDisplay.variable}`} suppressHydrationWarning>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
        <meta name="theme-color" content="#080B10" />
        {/* [light mode] Only with the toggle on: a stored light theme is applied before the first paint. */}
        {themeToggleEnabled() ? <script dangerouslySetInnerHTML={{ __html: THEME_PREPAINT_SCRIPT }} /> : null}
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
      </head>
      <body>
        <ServiceWorkerRegistration />
        <ClientProviders>{children}</ClientProviders>
      </body>
    </html>
  )
}
