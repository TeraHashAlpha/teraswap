// @vitest-environment node
/**
 * [goal 143 §5 / A85 SEC-16] The cron Worker's manual trigger (workers/monitor-tick-cron, POST /_cron/trigger).
 *
 * It compared `auth !== \`Bearer ${env.MONITOR_CRON_SECRET}\``: not constant-time, and with the secret unset the header
 * "Bearer undefined" matched and triggered a tick. Now bearerMatches (workers/monitor-tick-cron/src/auth.ts) refuses
 * when the secret is unset and compares two HMACs over their full length.
 *
 * The Worker lives outside src/ (the root tsconfig excludes workers/, whose types are Cloudflare's): it is loaded by a
 * computed path, so the root typecheck does not follow it; vitest transforms it like any TypeScript file. fetch is
 * stubbed: a trigger never leaves this process.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'

const WORKER_SRC = '../../workers/monitor-tick-cron/src'
interface WorkerEnv { TICK_URL: string; MONITOR_CRON_SECRET?: string }
interface WorkerModule { default: { fetch(request: Request, env: WorkerEnv): Promise<Response> } }
interface AuthModule { bearerMatches(authorization: string | null, secret: string | undefined): Promise<boolean> }
const load = async <T>(file: string): Promise<T> => (await import(/* @vite-ignore */ `${WORKER_SRC}/${file}`)) as T

const TICK_URL = 'https://tick.invalid/api/monitor/tick'
// Built at run time (41 characters), never a credential.
const SECRET = `tscw-${randomUUID()}`
let fetchCalls: Array<{ url: string; authorization: string | null }>

beforeEach(() => {
  fetchCalls = []
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') })
    return new Response('{}', { status: 200 })
  }))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function trigger(authorization?: string, method = 'POST'): Request {
  return new Request('https://worker.invalid/_cron/trigger', {
    method,
    headers: authorization === undefined ? {} : { authorization },
  })
}

describe('Worker POST /_cron/trigger (goal 143 §5)', () => {
  it('secret UNSET: "Bearer undefined" is refused (401) and no tick is sent', async () => {
    const worker = (await load<WorkerModule>('index')).default
    for (const env of [{ TICK_URL }, { TICK_URL, MONITOR_CRON_SECRET: '' }] as WorkerEnv[]) {
      for (const authorization of ['Bearer undefined', 'Bearer ', 'Bearer', undefined]) {
        const res = await worker.fetch(trigger(authorization), env)
        expect(res.status, `${JSON.stringify(env.MONITOR_CRON_SECRET)} ${String(authorization)}`).toBe(401)
        expect(await res.text()).toBe('unauthorized')
      }
    }
    expect(fetchCalls).toEqual([])
  })

  it('secret set: a wrong, shorter, longer or non-Bearer token is refused and no tick is sent', async () => {
    const worker = (await load<WorkerModule>('index')).default
    const env: WorkerEnv = { TICK_URL, MONITOR_CRON_SECRET: SECRET }
    for (const authorization of [`Bearer ${SECRET.slice(0, -1)}x`, `Bearer ${SECRET.slice(0, 8)}`, `Bearer ${SECRET}x`,
      SECRET, `Basic ${SECRET}`, `bearer ${SECRET}`]) {
      expect((await worker.fetch(trigger(authorization), env)).status, authorization).toBe(401)
    }
    expect(fetchCalls).toEqual([])
  })

  it('secret set: the right token triggers exactly one tick, sent with the secret (positive control)', async () => {
    const worker = (await load<WorkerModule>('index')).default
    const res = await worker.fetch(trigger(`Bearer ${SECRET}`), { TICK_URL, MONITOR_CRON_SECRET: SECRET })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('triggered')
    expect(fetchCalls).toEqual([{ url: TICK_URL, authorization: `Bearer ${SECRET}` }])
  })

  it('GET is still 405 and /_cron/health still answers without a secret', async () => {
    const worker = (await load<WorkerModule>('index')).default
    expect((await worker.fetch(trigger(`Bearer ${SECRET}`, 'GET'), { TICK_URL, MONITOR_CRON_SECRET: SECRET })).status).toBe(405)
    const health = await worker.fetch(new Request('https://worker.invalid/_cron/health'), { TICK_URL })
    expect(health.status).toBe(200)
    expect(fetchCalls).toEqual([])
  })
})

describe('bearerMatches (workers/monitor-tick-cron/src/auth.ts)', () => {
  it('both sides are MAC’d whatever the lengths: two HMAC signs for a short, a long, a same-length wrong and the right token', async () => {
    const { bearerMatches } = await load<AuthModule>('auth')
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const cases: Array<[string, boolean]> = [
      [`Bearer ${SECRET.slice(0, 3)}`, false],
      [`Bearer ${SECRET}${SECRET}`, false],
      [`Bearer ${SECRET.slice(0, -1)}x`, false],
      [`Bearer ${SECRET}`, true],
    ]
    for (const [authorization, expected] of cases) {
      sign.mockClear()
      expect(await bearerMatches(authorization, SECRET), authorization).toBe(expected)
      expect(sign, authorization).toHaveBeenCalledTimes(2)
      expect(sign.mock.calls.every(([algorithm]) => algorithm === 'HMAC'), authorization).toBe(true)
    }
  })

  it('an unset secret refuses before any comparison, whatever the header says', async () => {
    const { bearerMatches } = await load<AuthModule>('auth')
    for (const secret of [undefined, '']) {
      for (const authorization of ['Bearer undefined', 'Bearer ', `Bearer ${SECRET}`, null]) {
        expect(await bearerMatches(authorization, secret), `${String(secret)} ${String(authorization)}`).toBe(false)
      }
    }
  })
})
