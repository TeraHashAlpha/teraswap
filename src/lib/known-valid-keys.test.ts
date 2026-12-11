// @vitest-environment node
/**
 * [goal 144b §1 / A120 S-1] The known-valid record by itself: what counts as a record, the one write for requests in flight
 * together, and the cap of the in-process cache. What it does for /api/v1 is tested through the routes, in
 * src/app/api/v1-key-gate.routes.test.ts.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv> }))
vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake ??= createFakeKv()
  return { kv: h.fake.kv, kvRaw: h.fake.kv }
})

const sha256 = (key: string) => createHash('sha256').update(key).digest('hex')
const KEY = sha256('tsk_integrator')
const DAY = 24 * 60 * 60 * 1000

async function instance() {
  vi.resetModules()
  return import('./known-valid-keys')
}

beforeEach(() => {
  vi.restoreAllMocks()
  h.fake?.reset()
})

describe('known-valid API keys', () => {
  it('no record, a past expiry and a value that is not a time all mean "not known"', async () => {
    for (const value of [undefined, Date.now() - 1, 0, 'yes', true, { until: Date.now() + DAY }]) {
      const keys = await instance()
      h.fake!.reset()
      if (value !== undefined) await h.fake!.kv.set(`apikey-ok:${KEY}`, value)
      // `true` reads as the number 1: a time long past.
      expect(await keys.isKnownValidKey(KEY), JSON.stringify(value)).toBe(false)
    }
    const keys = await instance()
    h.fake!.reset()
    await h.fake!.kv.set(`apikey-ok:${KEY}`, Date.now() + DAY)
    expect(await keys.isKnownValidKey(KEY)).toBe(true)
  })

  it('requests in flight together write the record once', async () => {
    const keys = await instance()
    const set = vi.spyOn(h.fake!.kv, 'set')
    await Promise.all(Array.from({ length: 50 }, () => keys.rememberValidKey(KEY)))
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('the in-process cache holds 1,000 keys: past that the oldest leaves, and the KV still knows it', async () => {
    const keys = await instance()
    for (let i = 0; i <= 1_000; i++) await keys.rememberValidKey(sha256(`tsk_${i}`))
    const get = vi.spyOn(h.fake!.kv, 'get')
    expect(await keys.isKnownValidKey(sha256('tsk_1'))).toBe(true)
    expect(get, 'still in the cache').not.toHaveBeenCalled()
    expect(await keys.isKnownValidKey(sha256('tsk_0'))).toBe(true)
    expect(get, 'left the cache, read from the KV').toHaveBeenCalledTimes(1)
  })
})
