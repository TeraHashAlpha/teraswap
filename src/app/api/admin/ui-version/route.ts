/**
 * [ADR-025] POST /api/admin/ui-version {version: 'v1' | 'v2'} — owner-only UI switch.
 *
 * Same admin gate as /api/admin/dca-freeze and /kill-switch: Bearer token, constant-time compared via
 * verifyBearerToken, secret from UI_V2_ADMIN_SECRET (401 for a bad token and, goal 143 §3, for an unset secret alike). 'v2' sets the signed
 * `ts_ui` cookie (HttpOnly, Secure, SameSite=Lax, 30 d); 'v1' clears it. Call it from the browser
 * (same-origin fetch) so the Set-Cookie lands in that browser.
 */
import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard, readJsonObject } from '@/lib/body-limit'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { limitAdminClient } from '@/lib/route-limits'
import { UI_COOKIE_MAX_AGE_S, UI_COOKIE_NAME, signUiVersionCookie } from '@/ui/v2/ui-cookie'

export const dynamic = 'force-dynamic'

const COOKIE_BASE = {
  name: UI_COOKIE_NAME,
  httpOnly: true,
  secure: true,
  sameSite: 'lax' as const,
  path: '/',
}

function authorize(req: NextRequest): NextResponse | null {
  // [goal 143 §3 / A110 P-4] An unset UI_V2_ADMIN_SECRET answers exactly as a wrong token (it was a 503 "ui-version not
  // configured"); configuredSecret logs it once per process. The cookie secret's 503 below comes after auth.
  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('UI_V2_ADMIN_SECRET'))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  return null
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  // [goal 144 §3 / A110 P-12] Per-client admin bucket (30/min) BEFORE the secret check: guessing the secret is limited.
  const limited = await limitAdminClient(req)
  if (limited) return limited
  const tooLarge = bodySizeGuard(req)
  if (tooLarge) return tooLarge
  const denied = authorize(req)
  if (denied) return denied

  // [SEC-8] Past the cap bodySizeGuard put on the request: 413. [goal 143 §1] `null` or any non-object: 400 (a
  // TypeError on `null.version`, Next's 500, before).
  const read = await readJsonObject(req, { invalidMessage: 'invalid JSON body' })
  if (!read.ok) return read.response
  const body: { version?: unknown } = read.body
  if (body.version !== 'v1' && body.version !== 'v2') {
    return NextResponse.json({ error: "version must be 'v1' or 'v2'" }, { status: 400 })
  }

  const res = NextResponse.json({ ok: true, version: body.version })
  res.headers.set('Cache-Control', 'no-store')
  if (body.version === 'v1') {
    res.cookies.set({ ...COOKIE_BASE, value: '', maxAge: 0 })
    return res
  }
  const cookieSecret = process.env.UI_V2_COOKIE_SECRET
  if (!cookieSecret) {
    return NextResponse.json({ error: 'ui-version not configured' }, { status: 503 })
  }
  res.cookies.set({ ...COOKIE_BASE, value: signUiVersionCookie(cookieSecret), maxAge: UI_COOKIE_MAX_AGE_S })
  return res
}
