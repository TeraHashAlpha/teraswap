// CORS origin allow-list — used by public logging endpoints (EXT-L-01) and, through isAllowedOrigin (validation.ts),
// by /api/monitor. Browsers enforce CORS; we default to the production origin for non-allowed
// requesters rather than returning 403, so server-to-server callers still work.
//
// [goal 144 §5 / A85 SEC-13, A110 P-8] Exact origins, chosen by the deployment, never by a pattern: this used to echo ANY
// `*.vercel.app` origin (anyone can deploy one) and any `http://localhost:*` origin, in production too.
//   production   https://teraswap.app and https://www.teraswap.app, nothing else
//   preview      only the deployment's own origins: https://$VERCEL_URL and https://$VERCEL_BRANCH_URL (the platform's own env)
//   development  the two production origins, plus http://localhost:<port> and http://127.0.0.1:<port>
// A deployment is production when VERCEL_ENV says so, or when NODE_ENV is production with no VERCEL_ENV (a self-hosted
// `next start`): an unknown deployment gets the strict list. No route allows credentials (no Access-Control-Allow-Credentials
// anywhere in src).

export const PRODUCTION_ORIGINS: readonly string[] = ['https://teraswap.app', 'https://www.teraswap.app']

type Env = Readonly<Record<string, string | undefined>>
export type DeploymentKind = 'production' | 'preview' | 'development'

export function deploymentKind(env: Env = process.env): DeploymentKind {
  const vercelEnv = env.VERCEL_ENV
  if (vercelEnv === 'production') return 'production'
  if (vercelEnv === 'preview') return 'preview'
  if (vercelEnv === 'development') return 'development'
  return env.NODE_ENV === 'production' ? 'production' : 'development'
}

/** A bare host name as the platform gives it in VERCEL_URL / VERCEL_BRANCH_URL (no scheme, path or port). */
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i

function previewOrigins(env: Env): string[] {
  return [env.VERCEL_URL, env.VERCEL_BRANCH_URL]
    .filter((host): host is string => typeof host === 'string' && HOST.test(host))
    .map((host) => `https://${host.toLowerCase()}`)
}

/** http://localhost:<port> or http://127.0.0.1:<port>, exactly (an origin, so no path, user or trailing text). */
function isLoopbackOrigin(origin: string): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
    url.port !== '' &&
    url.origin === origin
  )
}

/** The origin to echo in Access-Control-Allow-Origin, or null when this deployment does not allow it. */
export function allowedOrigin(origin: string | null | undefined, env: Env = process.env): string | null {
  if (!origin) return null
  switch (deploymentKind(env)) {
    case 'production':
      return PRODUCTION_ORIGINS.includes(origin) ? origin : null
    case 'preview':
      return previewOrigins(env).includes(origin) ? origin : null
    case 'development':
      return PRODUCTION_ORIGINS.includes(origin) || isLoopbackOrigin(origin) ? origin : null
  }
}

/** Returns CORS origin header value, or null if origin not allowed */
export function getAllowedOrigin(request: Request): string | null {
  return allowedOrigin(request.headers.get('origin'))
}
