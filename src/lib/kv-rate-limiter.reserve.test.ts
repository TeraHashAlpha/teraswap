// @vitest-environment node
/**
 * [goal 144b §2 / A120 S-2] reserveRateLimitWithin: a slot taken before the work it pays for, and given back when the request
 * turns out not to be one that pays. The /api/v1 gate built on it is tested through the routes
 * (src/app/api/v1-key-gate.routes.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv>,
  /** Runs before a transaction executes: reject it, or hold it back. */
  beforeMulti: async () => {},
  /** ZREM commands the KV has executed. */
  zrems: 0,
}))
vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake = createFakeKv()
  const real = h.fake.kv
  const multi = () => {
    const tx = real.multi()
    const exec = tx.exec
    tx.exec = async () => {
      await h.beforeMulti()
      return exec()
    }
    return tx
  }
  const zrem = async (key: string, ...members: string[]) => {
    const removed = await real.zrem(key, ...members)
    h.zrems++
    return removed
  }
  return { kv: { ...real, multi, zrem } }
})

import { _internal, reserveRateLimitWithin } from './kv-rate-limiter'

const WINDOW = 60_000
const units = () => h.fake!.units('gate')
const fallbackCount = () => _internal.getFallbackMap().get('gate:client')?.count

beforeEach(() => {
  h.fake!.reset()
  h.beforeMulti = async () => {}
  h.zrems = 0
  _internal.reset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('reserveRateLimitWithin', () => {
  it('grants `limit` slots, then refuses until the oldest leaves the window; a refused attempt takes no slot', async () => {
    const before = Date.now()
    for (let i = 0; i < 4; i++) expect(await reserveRateLimitWithin('gate:client', 4, WINDOW)).toMatchObject({ allowed: true, remaining: 3 - i })
    const refused = await reserveRateLimitWithin('gate:client', 4, WINDOW)
    expect(refused).toMatchObject({ allowed: false, remaining: 0 })
    expect(refused.resetAt).toBeGreaterThanOrEqual(before + WINDOW)
    expect(refused.resetAt).toBeLessThanOrEqual(Date.now() + WINDOW)
    expect(units()).toBe(4)
    await refused.release()
    expect(units(), 'releasing a refusal gives nothing back').toBe(4)
  })

  it('release gives back that one slot, once', async () => {
    const [a, b] = [await reserveRateLimitWithin('gate:client', 2, WINDOW), await reserveRateLimitWithin('gate:client', 2, WINDOW)]
    await a.release()
    await a.release()
    expect(units()).toBe(1)
    expect((await reserveRateLimitWithin('gate:client', 2, WINDOW)).allowed).toBe(true)
    expect((await reserveRateLimitWithin('gate:client', 2, WINDOW)).allowed).toBe(false)
    await b.release()
    expect((await reserveRateLimitWithin('gate:client', 2, WINDOW)).allowed).toBe(true)
  })

  it('500 attempts at once never take more than the limit, with other commands running between those of a pipeline', async () => {
    h.fake!.interleavePipelines = true
    const granted = (await Promise.all(Array.from({ length: 500 }, () => reserveRateLimitWithin('gate:client', 30, WINDOW)))).filter((r) => r.allowed)
    expect(granted).toHaveLength(30)
    expect(units()).toBe(30)
  })

  it('KV error: the fallback grants ceil(limit / 2), and release gives the slot back there', async () => {
    h.beforeMulti = async () => { throw new Error('KV down (test)') }
    const slots = []
    for (let i = 0; i < 2; i++) slots.push(await reserveRateLimitWithin('gate:client', 3, WINDOW))
    expect(slots.map((s) => s.allowed)).toEqual([true, true])
    await slots[0].release()
    await slots[0].release()
    expect(fallbackCount(), 'once, however often it is called').toBe(1)
    expect((await reserveRateLimitWithin('gate:client', 3, WINDOW)).allowed).toBe(true)
    expect((await reserveRateLimitWithin('gate:client', 3, WINDOW)).allowed).toBe(false)
  })

  it('a release after the fallback window rolled over does not touch the new window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      h.beforeMulti = async () => { throw new Error('KV down (test)') }
      const old = await reserveRateLimitWithin('gate:client', 4, WINDOW)
      vi.setSystemTime(Date.now() + WINDOW + 1)
      await reserveRateLimitWithin('gate:client', 4, WINDOW)
      await old.release()
      expect(fallbackCount()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a KV that answers after the deadline: the fallback decides, and release takes back the late record too', async () => {
    let answer = () => {}
    h.beforeMulti = () => new Promise<void>((resolve) => { answer = resolve })
    const slot = await reserveRateLimitWithin('gate:client', 4, WINDOW, 5)
    expect(slot.allowed).toBe(true)
    expect(fallbackCount()).toBe(1)
    await slot.release()
    expect(fallbackCount()).toBe(0)
    expect(h.zrems).toBe(0)
    answer() // the transaction is executed now, after the release
    await vi.waitFor(() => expect(h.zrems).toBe(1))
    expect(units()).toBe(0)
  })
})
