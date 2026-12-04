// @vitest-environment jsdom
/**
 * [fix/v1-maintenance C4] saveOrders write ordering.
 *
 * secureSet is async (AES-GCM) with a variable duration, so two overlapping saveOrders calls could finish
 * out of order and the OLDER list would win. Writes are now serialised per storage key: the later call is
 * always written last. Here secureSet is a controllable fake — each write stays pending until the test
 * settles it, and the test settles the NEWEST pending write first (the worst case).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface PendingWrite { key: string; value: unknown; settle: (ok: boolean) => void }
const h = vi.hoisted(() => ({
  pending: [] as Array<{ key: string; value: unknown; settle: (ok: boolean) => void }>,
  stored: new Map<string, unknown>(),
}))

vi.mock('@/lib/secure-storage', () => ({
  // [R1] persistOrderChanges reads what is stored before it writes: the stored value, as the last settled write left it.
  secureGet: vi.fn(async (key: string) => h.stored.get(key) ?? null),
  secureSet: vi.fn((key: string, value: unknown) => new Promise<void>((resolve, reject) => {
    const w: PendingWrite = {
      key, value,
      settle: (ok) => { if (ok) { h.stored.set(key, value); resolve() } else reject(new Error('write failed')) },
    }
    h.pending.push(w)
  })),
  secureRemove: vi.fn(),
}))

import { saveOrders, flushOrderWrites, persistOrderChanges } from './useOrderEngine'
import type { AutonomousOrder } from '@/lib/order-engine/types'

const KEY = 'teraswap_orders_v4'
const order = (id: string) => ({ id, amount: 10n ** 18n }) as unknown as AutonomousOrder
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const ids = (v: unknown) => (v as Array<{ id: string }>).map((o) => o.id)

/** Settle the newest pending write first, until nothing is left in flight. */
async function drainNewestFirst(ok = true) {
  for (let i = 0; i < 20; i++) {
    await flush()
    const w = h.pending.pop()
    if (w) w.settle(ok)
  }
  await flush()
}

beforeEach(() => {
  h.pending.length = 0
  h.stored.clear()
})

describe('saveOrders: serialised per storage key [fix/v1-maintenance C4]', () => {
  it('two overlapping saves → the stored state is the LATER call\'s, even if the newest write is settled first', async () => {
    const p1 = saveOrders([order('A')])
    const p2 = saveOrders([order('A'), order('B')])
    await drainNewestFirst()
    await Promise.all([p1, p2])
    expect(ids(h.stored.get(KEY))).toEqual(['A', 'B'])
  })

  it('a second write does not start until the first has settled (queued, not concurrent)', async () => {
    const p1 = saveOrders([order('A')])
    const p2 = saveOrders([order('A'), order('B')])
    await flush()
    expect(h.pending.length).toBe(1)
    expect(ids(h.pending[0].value)).toEqual(['A'])
    h.pending.pop()!.settle(true)
    await flush()
    expect(h.pending.length).toBe(1)
    expect(ids(h.pending[0].value)).toEqual(['A', 'B'])
    h.pending.pop()!.settle(true)
    await Promise.all([p1, p2])
  })

  it('a failed earlier write does not block the later one', async () => {
    const p1 = saveOrders([order('A')])
    const p2 = saveOrders([order('A'), order('B')])
    const r1 = p1.catch((e: Error) => e.message)
    await flush()
    h.pending.pop()!.settle(false)
    await flush()
    h.pending.pop()!.settle(true)
    await p2
    expect(await r1).toBe('write failed')
    expect(ids(h.stored.get(KEY))).toEqual(['A', 'B'])
  })

  it('the payload is snapshotted at call time (BigInt → string), so later mutation cannot change it', async () => {
    const list = [order('A')]
    const p1 = saveOrders(list)
    list.push(order('LATE')) // mutation after the call
    await drainNewestFirst()
    await p1
    expect(ids(h.stored.get(KEY))).toEqual(['A'])
    expect((h.stored.get(KEY) as Array<{ amount: string }>)[0].amount).toBe('1000000000000000000')
  })

  it('flushOrderWrites resolves only after every queued write has settled (including ones enqueued meanwhile)', async () => {
    void saveOrders([order('A')]).catch(() => {})
    void saveOrders([order('A'), order('B')]).catch(() => {})
    let flushed = false
    const f = flushOrderWrites().then(() => { flushed = true })
    await flush()
    expect(flushed).toBe(false)
    h.pending.pop()!.settle(true) // first write
    await flush()
    expect(flushed).toBe(false) // second still pending
    void saveOrders([order('A'), order('B'), order('C')]).catch(() => {}) // enqueued while flushing
    h.pending.pop()!.settle(true) // second write
    await flush()
    expect(flushed).toBe(false) // third now pending
    h.pending.pop()!.settle(true)
    await f
    expect(flushed).toBe(true)
    expect(ids(h.stored.get(KEY))).toEqual(['A', 'B', 'C'])
  })
})

describe('persistOrderChanges: one instance\'s changes, read-modify-write by order hash [fix/dca-finished-order-shown-incomplete R1, A115 S-1; round 3 A115b R2-1]', () => {
  // [round 3] The store names an order by its hash: each copy here gets one (`0x` + its letter), as every real copy has.
  const hashOf = (id: string) => `0x${id.toLowerCase()}`
  const v = (id: string, version: string, over: Record<string, unknown> = {}) => ({ id, orderHash: hashOf(id), version, ...over }) as unknown as AutonomousOrder
  const versions = (val: unknown) => (val as Array<{ id: string; version?: string }>).map((o) => `${o.id}${o.version ? `:${o.version}` : ''}`)

  it('keeps every stored copy it was not given, replaces only the ones it changed, adds new ones first, drops only its removals', async () => {
    h.stored.set(KEY, [v('Y', 'other-tab'), v('X', 'old'), v('W', 'old'), v('Z', 'old')])
    const p = persistOrderChanges({ upserts: [v('X', 'healed'), v('N', 'new')], removals: [hashOf('W')] })
    await drainNewestFirst()
    await p
    expect(versions(h.stored.get(KEY))).toEqual(['N:new', 'Y:other-tab', 'X:healed', 'Z:old'])
  })

  it('two instances writing one after the other: both changes land (the second reads what the first wrote)', async () => {
    h.stored.set(KEY, [v('X', 'old')])
    const a = persistOrderChanges({ upserts: [v('Y', 'created-by-A')], removals: [] })
    const b = persistOrderChanges({ upserts: [v('X', 'healed-by-B')], removals: [] })
    await drainNewestFirst()
    await Promise.all([a, b])
    expect(versions(h.stored.get(KEY))).toEqual(['Y:created-by-A', 'X:healed-by-B'])
  })

  it('nothing to write: no read, no write', async () => {
    await persistOrderChanges({ upserts: [], removals: [] })
    expect(h.pending).toEqual([])
  })

  it('with Web Locks (another tab may hold the lock), the read and the write both run inside the one lock every tab shares', async () => {
    h.stored.set(KEY, [v('Y', 'other-tab')])
    let release: () => void = () => {}
    const held = new Promise<void>((r) => { release = r })
    const names: string[] = []
    vi.stubGlobal('navigator', {
      ...navigator,
      locks: {
        request: vi.fn(async (name: string, cb: () => Promise<void>) => {
          names.push(name)
          await held // another tab is writing: nothing of ours may run yet
          return cb()
        }),
      },
    })
    try {
      const p = persistOrderChanges({ upserts: [v('X', 'mine')], removals: [] })
      await flush()
      expect(names).toEqual(['teraswap:teraswap_orders_v4'])
      expect(h.pending).toEqual([]) // no write while the lock is held elsewhere
      h.stored.set(KEY, [v('Y', 'other-tab'), v('Q', 'written-meanwhile')]) // the other tab's write lands first
      release()
      await drainNewestFirst()
      await p
      expect(versions(h.stored.get(KEY))).toEqual(['X:mine', 'Y:other-tab', 'Q:written-meanwhile'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // ── [round 3, T1, A115b R2-1] a copy and its row are two ids of ONE order ────────────────────────────────────────────────────
  it('T1: a copy and its server row (two ids, one hash, any letter case) are ONE entry: the upsert replaces every stored copy of the hash, in the first one\'s place', async () => {
    const row = (version: string) => v('R', version, { orderHash: '0xAB' }) // the row's id, the hash as the server wrote it
    const copy = (version: string) => v('L', version, { orderHash: '0xab' }) // confirmOrder's own id
    h.stored.set(KEY, [v('Y', 'other-tab'), copy('local'), v('Z', 'old'), row('stale')])
    const p = persistOrderChanges({ upserts: [row('signed-load')], removals: [] })
    await drainNewestFirst()
    await p
    expect(versions(h.stored.get(KEY))).toEqual(['Y:other-tab', 'R:signed-load', 'Z:old'])
  })

  it('T1: a removal is by hash: every copy of that order goes, whatever its id; no other order is touched', async () => {
    h.stored.set(KEY, [v('L', 'local', { orderHash: '0xab' }), v('Y', 'other-tab'), v('R', 'row', { orderHash: '0xAB' })])
    const p = persistOrderChanges({ upserts: [], removals: ['0xAb'] })
    await drainNewestFirst()
    await p
    expect(versions(h.stored.get(KEY))).toEqual(['Y:other-tab'])
  })

  // ── [round 3, T2, A115b R2-2] the cancelled mark is never lost ───────────────────────────────────────────────────────────────
  const withStatus = (id: string, version: string, status: string) => v(id, version, { status })
  const statuses = (val: unknown) => (val as Array<{ id: string; status?: string }>).map((o) => `${o.id}:${o.status}`)

  it.each(['active', 'executing', 'partially_filled'])(
    'T2: a %s copy written over a stored `cancelled` one keeps `cancelled` (another tab\'s older copy, or a reopen shown live), and takes the rest',
    async (live) => {
      h.stored.set(KEY, [withStatus('X', 'cancelled-here', 'cancelled')])
      const p = persistOrderChanges({ upserts: [withStatus('X', 'row-2-of-3', live)], removals: [] })
      await drainNewestFirst()
      await p
      expect(statuses(h.stored.get(KEY))).toEqual(['X:cancelled'])
      expect(versions(h.stored.get(KEY))).toEqual(['X:row-2-of-3'])
    },
  )

  it.each(['filled', 'expired', 'error', 'cancelled'])('T2: a %s copy (the server finished it, or a new cancel) replaces the mark', async (finished) => {
    h.stored.set(KEY, [withStatus('X', 'cancelled-here', 'cancelled')])
    const p = persistOrderChanges({ upserts: [withStatus('X', 'server', finished)], removals: [] })
    await drainNewestFirst()
    await p
    expect(statuses(h.stored.get(KEY))).toEqual([`X:${finished}`])
  })

  it('T2: the mark of either stored copy of one order survives the heal of the two into one', async () => {
    h.stored.set(KEY, [v('R', 'row', { orderHash: '0xAB', status: 'active' }), v('L', 'local', { orderHash: '0xab', status: 'cancelled' })])
    const p = persistOrderChanges({ upserts: [v('R', 'healed', { orderHash: '0xAB', status: 'active' })], removals: [] })
    await drainNewestFirst()
    await p
    expect(statuses(h.stored.get(KEY))).toEqual(['R:cancelled'])
  })
})
