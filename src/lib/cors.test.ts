// @vitest-environment node
/**
 * [goal 144 §5 / A85 SEC-13, A110 P-8] Exact CORS origins per deployment. On origin/main `getAllowedOrigin` echoed any
 * `*.vercel.app` and `http://localhost:*` origin, and `isAllowedOrigin` (/api/monitor) any localhost and 127.0.0.1 origin,
 * whatever the deployment: the production rows below fail there.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowedOrigin, deploymentKind } from './cors'
import { isAllowedOrigin } from './validation'
import { OPTIONS as logEventOPTIONS } from '@/app/api/log-event/route'
import { OPTIONS as logActivityOPTIONS } from '@/app/api/log-activity/route'
import { OPTIONS as monitorOPTIONS } from '@/app/api/monitor/route'

const PROD = { VERCEL_ENV: 'production', NODE_ENV: 'production' }
const SELF_HOSTED = { NODE_ENV: 'production' }
const PREVIEW = {
  VERCEL_ENV: 'preview',
  NODE_ENV: 'production',
  VERCEL_URL: 'teraswap-git-fix-abc123-terahash.vercel.app',
  VERCEL_BRANCH_URL: 'teraswap-git-fix-terahash.vercel.app',
}
const DEV = { NODE_ENV: 'development' }

const STRANGERS = [
  'https://evil-project.vercel.app',
  'https://teraswap-git-other-terahash.vercel.app',
  'https://teraswap.app.evil.com',
  'http://teraswap.app',
  'https://evil.com',
]

describe('allowedOrigin: exact origins, by deployment', () => {
  it('production: only https://teraswap.app and https://www.teraswap.app', () => {
    for (const env of [PROD, SELF_HOSTED]) {
      expect(deploymentKind(env)).toBe('production')
      expect(allowedOrigin('https://teraswap.app', env)).toBe('https://teraswap.app')
      expect(allowedOrigin('https://www.teraswap.app', env)).toBe('https://www.teraswap.app')
      for (const origin of [...STRANGERS, 'http://localhost:3000', 'http://127.0.0.1:3000', `https://${PREVIEW.VERCEL_URL}`]) {
        expect(allowedOrigin(origin, env), origin).toBeNull()
      }
    }
  })

  it('preview: only the deployment\'s own origins, from VERCEL_URL and VERCEL_BRANCH_URL', () => {
    expect(allowedOrigin(`https://${PREVIEW.VERCEL_URL}`, PREVIEW)).toBe(`https://${PREVIEW.VERCEL_URL}`)
    expect(allowedOrigin(`https://${PREVIEW.VERCEL_BRANCH_URL}`, PREVIEW)).toBe(`https://${PREVIEW.VERCEL_BRANCH_URL}`)
    for (const origin of [...STRANGERS, 'http://localhost:3000', 'https://teraswap.app', `http://${PREVIEW.VERCEL_URL}`]) {
      expect(allowedOrigin(origin, PREVIEW), origin).toBeNull()
    }
    // A malformed platform value allows nothing.
    expect(allowedOrigin('https://x.vercel.app/evil', { VERCEL_ENV: 'preview', VERCEL_URL: 'x.vercel.app/evil' })).toBeNull()
    expect(allowedOrigin('https://undefined', { VERCEL_ENV: 'preview' })).toBeNull()
  })

  it('development: the production origins plus http://localhost:<port> and http://127.0.0.1:<port>, exactly', () => {
    for (const origin of ['https://teraswap.app', 'http://localhost:3000', 'http://localhost:5173', 'http://127.0.0.1:3000']) {
      expect(allowedOrigin(origin, DEV), origin).toBe(origin)
    }
    for (const origin of [...STRANGERS, 'http://localhost', 'https://localhost:3000', 'http://localhost:3000/x', 'http://localhost:3000.evil.com', 'http://localhost:@evil.com']) {
      expect(allowedOrigin(origin, DEV), origin).toBeNull()
    }
  })

  it('no origin header: nothing to echo', () => {
    for (const env of [PROD, PREVIEW, DEV]) {
      expect(allowedOrigin(null, env)).toBeNull()
      expect(allowedOrigin('', env)).toBeNull()
    }
  })
})

describe('the routes echo only an allowed origin (production)', () => {
  afterEach(() => vi.unstubAllEnvs())
  const preflight = (origin: string) => new Request('http://localhost/api/x', { method: 'OPTIONS', headers: { origin } })

  for (const [route, OPTIONS] of [
    ['/api/log-event', logEventOPTIONS],
    ['/api/log-activity', logActivityOPTIONS],
    ['/api/monitor', monitorOPTIONS],
  ] as const) {
    it(`${route}: a *.vercel.app or localhost origin gets the production origin, never its own; no credentials`, () => {
      vi.stubEnv('VERCEL_ENV', 'production')
      vi.stubEnv('NODE_ENV', 'production')
      for (const origin of ['https://evil-project.vercel.app', 'http://localhost:3000', 'http://127.0.0.1:3000']) {
        const res = OPTIONS(preflight(origin))
        expect(res.headers.get('access-control-allow-origin'), origin).toBe('https://teraswap.app')
        expect(res.headers.get('access-control-allow-credentials')).toBeNull()
      }
      expect(OPTIONS(preflight('https://www.teraswap.app')).headers.get('access-control-allow-origin')).toBe('https://www.teraswap.app')
      expect(isAllowedOrigin('http://localhost:3000')).toBe(false)
    })
  }
})
