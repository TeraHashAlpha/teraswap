// @vitest-environment node
/**
 * [goal 143 §5 / A85 SEC-16, A110 P-7] GET /api/health takes its token from the Authorization header only.
 *
 * It used to fall back to `?token=` when no Bearer header came, so the token could sit in a URL (access logs, browser
 * history, Referer). Now the query form gets the public answer (no diagnostics) even with the right token, and the
 * hint names the header. The diagnostics still open for the right Bearer token (positive control).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { randomUUID } from 'node:crypto'
import { GET } from './route'

// Built at run time (41 characters), never a credential.
const TOKEN = `tshl-${randomUUID()}`

function get(query: string, authorization?: string): NextRequest {
  return new NextRequest(`http://localhost/api/health${query}`, {
    headers: authorization === undefined ? {} : { authorization },
  })
}

beforeEach(() => {
  vi.stubEnv('HEALTH_TOKEN', TOKEN)
  // Supabase unset: the diagnostics answer is its env check, no database call.
  vi.stubEnv('SUPABASE_URL', '')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const PUBLIC_HINT = 'Send Authorization: Bearer <HEALTH_TOKEN> for detailed diagnostics.'

describe('GET /api/health: Bearer header only (goal 143 §5)', () => {
  it('the right token in ?token= gets the public answer: no diagnostics', async () => {
    for (const query of [`?token=${TOKEN}`, `?token=${encodeURIComponent(TOKEN)}&x=1`]) {
      const res = await GET(get(query))
      const body = await res.json()
      expect(body, query).toEqual({ status: 'DEGRADED', timestamp: expect.any(String), hint: PUBLIC_HINT })
      expect(body).not.toHaveProperty('supabaseUrlSet')
    }
  })

  it('a header that is not Bearer, plus the right ?token=, still gets the public answer', async () => {
    const body = await (await GET(get(`?token=${TOKEN}`, `Basic ${TOKEN}`))).json()
    expect(body).toEqual({ status: 'DEGRADED', timestamp: expect.any(String), hint: PUBLIC_HINT })
  })

  it('the right Bearer token opens the diagnostics (positive control)', async () => {
    const body = await (await GET(get('', `Bearer ${TOKEN}`))).json()
    expect(body).toMatchObject({ supabaseUrlSet: false, supabaseKeySet: false, supabaseEnabled: false, status: 'FAIL' })
    expect(body).not.toHaveProperty('hint')
  })

  it('a wrong Bearer token, or none, gets the public answer and its hint names the header', async () => {
    for (const authorization of [`Bearer wrong-${randomUUID()}`, undefined]) {
      const body = await (await GET(get('', authorization))).json()
      expect(body, String(authorization)).toEqual({ status: 'DEGRADED', timestamp: expect.any(String), hint: PUBLIC_HINT })
    }
  })
})
