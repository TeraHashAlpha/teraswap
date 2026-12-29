/**
 * [203b R2] What time it is on our own server, as far as this page has heard: the `Date` header of an answer of our own API, kept as
 * the distance to this device's clock. A CoW order's `validTo` is judged by CoW's clock, not by the device's, and a device clock that
 * runs fast ended the hold of an open order minutes early (audit A136 S-2).
 *
 * No request is made for it: the header is read off answers the page asks for anyway (the status reads of /api/cow). The header has
 * whole seconds and the answer took time to arrive, so the server's time read here is never ahead of the true one: a hold judged by it
 * ends a moment late, never early. Nothing is stored: a reload starts without a reading.
 */
let deviceAhead: number | null = null
const listeners = new Set<() => void>()

export function noteServerDate(res: { headers: { get(name: string): string | null } }): void {
  const at = Date.parse(res.headers.get('date') ?? '')
  if (!Number.isFinite(at)) return
  const before = deviceAhead
  deviceAhead = Date.now() - at
  // What the page shows of it is in minutes: it is told of the first reading, and of one that has moved by a minute.
  if (before === null || Math.abs(deviceAhead - before) >= 60_000) listeners.forEach((notify) => notify())
}

/** Our server's time now, or null when none of its answers has been read since the page loaded. */
export const serverNow = (): number | null => (deviceAhead === null ? null : Date.now() - deviceAhead)

/** How far this device's clock is ahead of our server's, in ms (negative: behind), or null without a reading. */
export const deviceAheadMs = (): number | null => deviceAhead

export function subscribeServerClock(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Tests only: a page that has heard nothing yet. */
export function forgetServerClock(): void {
  deviceAhead = null
}
