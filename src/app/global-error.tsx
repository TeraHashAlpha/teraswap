'use client'

import { useEffect } from 'react'

import { SUPPORT_EMAIL } from '@/lib/constants'

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    // No error reporting service: the error goes to the browser console only.
    console.error(error)
  }, [error])

  return (
    <html>
      <body style={{ background: '#080B10', color: '#F5F0E8', fontFamily: 'system-ui', display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', margin: 0 }}>
        <div style={{ textAlign: 'center', maxWidth: 400, padding: 24 }}>
          <h2 style={{ fontSize: 24, marginBottom: 12 }}>Something went wrong</h2>
          <p style={{ fontSize: 14, opacity: 0.6, marginBottom: 24 }}>
            An unexpected error occurred. The team has been notified.
          </p>
          <p style={{ fontSize: 13, opacity: 0.6, marginBottom: 24 }}>
            Need help? Contact{' '}
            <a href={`mailto:${SUPPORT_EMAIL}`} style={{ color: '#C8B89A', textDecoration: 'none' }}>
              {SUPPORT_EMAIL}
            </a>
          </p>
          <button
            onClick={reset}
            style={{ background: '#C8B89A', color: '#080B10', border: 'none', borderRadius: 12, padding: '12px 24px', fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
          >
            Try Again
          </button>
        </div>
      </body>
    </html>
  )
}
