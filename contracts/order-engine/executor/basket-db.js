// basket-db.js — Split DCA ("basket"): the keeper's PostgREST side. Goal 158 details C; SPEC-BASKET-DCA §5, §6;
// the adapter duties of docs/feedback/feat-split-dca-coordinator.md (Test gap, "The fake database is not PostgREST")
// and of its evidence R2.3 rows 9 to 11.
//
// Every request goes through the keeper's own `supabaseFetch` (service role), which returns the response and never
// throws on a non-2xx: every function here reads the status itself. A failure rejects with a BasketDbError whose
// message holds a kind and an HTTP status only: nothing a database or a provider said reaches a log line or an alert.
//
//   probeBasketTables   one row of `baskets` and of `basket_ticks`, read with the SAME column lists as the cycle's reads
//                       (BASKET_COLUMNS, JOURNAL_COLUMNS: goal 158b §2): present, missing (PGRST205 / 42P01), drift (a
//                       column the keeper reads is not there: 42703 / PGRST204) or error
//   readBaskets         this chain's baskets whose legs can still be live (owner answer 4): status 'active', or
//                       created in the last LEG_HASH_WINDOW_DAYS days. Keyset pages of BASKET_PAGE_SIZE.
//   readJournals        EVERY basket_ticks row of the given baskets (one read per cycle for all of them), keyset
//                       pages; the rows read must add up to the count PostgREST gives, else the read is partial and
//                       rejects (a truncated journal would rebuild the wrong state)
//   readLegRows         the orders rows carrying the given order hashes, WHATEVER their status (`select=*`: the
//                       column `basket_id` is read from these rows, never named in a request: owner answer 3)
//   insertTick          a plain INSERT with `return=representation`; the row AS STORED; any non-2xx rejects; a
//                       unique violation on (basket_id, tick) reads the stored row back and returns THAT (C.1)
//   setBasketStatus     only where status = 'active' (and this chain); true only if exactly one row changed
//   readBasketStatus    [goal 184 C4] one basket's status, read again (a pick's basket, just before its leg's lock):
//                       the status; any failure, or not exactly that one row of this chain, rejects
//   publishBasketCapable keeper_runtime_config.basket_capable and basket_capable_at for this chain (D.1; 158b §3: the
//                        ONE writer of both, basket-capability.js decides when)
//
// Every column read or written is written out in the request text below, where the schema guard
// (scripts/orders/orders-columns.ts, production-columns.test.ts) reads it (C.4).

/** Rows per page of every basket read (the scan's page size). */
export const BASKET_PAGE_SIZE = 500
/** Each page, the probe and the read-back have this long to answer (the scan's SCAN_READ_TIMEOUT_MS). */
export const BASKET_READ_TIMEOUT_MS = 10_000
/** Basket ids per journal request, and order hashes per leg request: the URL stays far below 8 KB. */
export const BASKET_IDS_PER_REQUEST = 50
export const LEG_HASHES_PER_REQUEST = 60
/** Owner answer 4: a basket's legs can be live until their signed expiry, at most 90 days after creation. */
export const LEG_HASH_WINDOW_DAYS = 91
/** SQLSTATE / PostgREST codes of a table that is not there. */
export const MISSING_TABLE_CODES = Object.freeze(["PGRST205", "42P01"])
/** [goal 158b §2] SQLSTATE / PostgREST codes of a column that is not there (column drift): 42703 undefined_column, and
 *  PGRST204 (a column PostgREST's schema cache does not have). */
export const MISSING_COLUMN_CODES = Object.freeze(["42703", "PGRST204"])
/**
 * [goal 158b §2] The columns the keeper reads on `baskets`: the cycle's basket read AND the boot probe (one list, so a
 * column the read names and the table lacks is found at boot, not first by the cycle).
 */
export const BASKET_COLUMNS =
  "id,created_at,wallet,chain_id,token_in,cadence_s,cycles,t0,first_buy,mode,threshold_bps,stable_leg,band_bps,status," +
  "leg0_token_out,leg0_n,leg0_order_hash,leg1_token_out,leg1_n,leg1_order_hash,leg2_token_out,leg2_n,leg2_order_hash"
/** [goal 158b §2] The columns the keeper reads on `basket_ticks`: the journal read, the read-back, the insert's answer
 *  AND the boot probe. */
export const JOURNAL_COLUMNS = "basket_id,tick,leg0_price,leg1_price,leg2_price,picks,next_state,idle_reason"
export const MIGRATION_FILE = "supabase/migrations/20261116120000_baskets_split_dca.sql"

/** A failed basket request. `kind` and `status` only: never a body, a URL or a provider's text. */
export class BasketDbError extends Error {
  constructor(kind, status = null) {
    super(status === null ? kind : `${kind} (HTTP ${status})`)
    this.name = "BasketDbError"
    this.kind = kind
    this.status = status
  }
}

/** A call that has not answered after `ms` rejects with a TimeoutError, and its fetch is aborted. */
export async function withTimeLimit(ms, run) {
  const controller = new AbortController()
  let timer = null
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`no answer within ${ms} ms`)
      err.name = "TimeoutError"
      controller.abort(err)
      reject(err)
    }, ms)
  })
  try {
    return await Promise.race([Promise.resolve().then(() => run(controller.signal)), expired])
  } finally {
    clearTimeout(timer)
  }
}

async function bodyOf(res) {
  try {
    return await res.json()
  } catch {
    return null
  }
}

/** The error code of a failed answer (its body is read once), or null. Read from the code only, never the message. */
async function codeOf(res) {
  if (!res || res.ok) return null
  const body = await bodyOf(res)
  return body !== null && typeof body === "object" && typeof body.code === "string" ? body.code : null
}

/** What a failed answer says: a missing table, a missing column (drift), or `what`. Kind and HTTP status only. */
async function failure(res, what) {
  const code = await codeOf(res)
  if (MISSING_TABLE_CODES.includes(code)) return new BasketDbError("missing-table", res.status)
  if (MISSING_COLUMN_CODES.includes(code)) return new BasketDbError("column-drift", res.status)
  return new BasketDbError(what, Number.isFinite(res?.status) ? res.status : null)
}

/**
 * [goal 158b §2] A failure as a log line or an alert may name it: one of a few kinds and the HTTP status (or null). Never
 * a message, a body or a URL.
 *   missing-table  column-drift  http (any other non-2xx)  bad-answer (2xx that is not what was asked: not a list,
 *   partial, no count, a page that did not advance)  timeout (the time limit ended it)  transport  error
 * @returns {{ kind: string, status: number|null }}
 */
export function failureOf(err) {
  if (err instanceof BasketDbError) {
    if (err.kind === "missing-table" || err.kind === "column-drift") return { kind: err.kind, status: err.status }
    return { kind: err.status !== null && (err.status < 200 || err.status > 299) ? "http" : "bad-answer", status: err.status }
  }
  const name = errorName(err)
  if (name === "TimeoutError") return { kind: "timeout", status: null }
  if (name === "AbortError" || name === "TypeError") return { kind: "transport", status: null }
  return { kind: "error", status: null }
}

/** `kind <kind>, HTTP <status>` (or `HTTP -`): the reason a log line gives. */
export function failureText(err) {
  const { kind, status } = failureOf(err)
  return `${kind}, HTTP ${status === null ? "-" : status}`
}

async function rowsOf(res, what) {
  if (!res || !res.ok) throw await failure(res, what)
  const body = await bodyOf(res)
  if (!Array.isArray(body)) throw new BasketDbError(`${what}: not a list`, res.status)
  return body
}

/** The total of a `Prefer: count=exact` answer ("0-499/1234" or "*\/0"), or null. */
function totalOf(res) {
  const range = res.headers?.get?.("content-range") ?? ""
  const m = /\/(\d+)$/.exec(range)
  return m ? Number(m[1]) : null
}

const quoted = (value) => encodeURIComponent(`"${value}"`)
const isUuidLike = (id) => typeof id === "string" && /^[0-9a-f-]{1,64}$/i.test(id)
const isHash = (h) => typeof h === "string" && /^0x[0-9a-f]{64}$/.test(h)
const chunks = (list, size) => {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/** A timestamp in the shape PostgREST writes one: 2026-12-08T10:00:00+00:00. */
function isoSeconds(ms) {
  return `${new Date(ms).toISOString().slice(0, 19)}+00:00`
}

/**
 * Is the basket schema there, with every column the keeper reads? Both tables are asked for one row, each with the SAME
 * column list as the cycle's read of it (BASKET_COLUMNS, JOURNAL_COLUMNS: goal 158b §2). Never throws.
 *   present  both answered       missing  PGRST205 / 42P01       drift  42703 / PGRST204 (a column is not there)
 *   error    anything else (no answer, another status): the state stays unknown
 * `kind` and `status` are failureOf's (null when present).
 * @returns {Promise<{ state: "present"|"missing"|"drift"|"error", table: string|null, reason: string, kind: string|null, status: number|null }>}
 */
export async function probeBasketTables({ supabaseFetch, timeoutMs = BASKET_READ_TIMEOUT_MS }) {
  const ask = async (table, read) => {
    const res = await withTimeLimit(timeoutMs, read)
    if (res && res.ok) return null
    const err = await failure(res, `${table} probe failed`)
    const { kind, status } = failureOf(err)
    if (kind === "missing-table") return { state: "missing", table, reason: `${table} is not there (HTTP ${status})`, kind, status }
    if (kind === "column-drift") return { state: "drift", table, reason: `a column the keeper reads on ${table} is not there (HTTP ${status})`, kind, status }
    return { state: "error", table, reason: `${table} answered HTTP ${status === null ? "-" : status}`, kind, status }
  }
  try {
    const baskets = await ask("baskets", (signal) => supabaseFetch(`baskets?select=${BASKET_COLUMNS}&limit=1`, { signal }))
    if (baskets) return baskets
    const ticks = await ask("basket_ticks", (signal) => supabaseFetch(`basket_ticks?select=${JOURNAL_COLUMNS}&limit=1`, { signal }))
    if (ticks) return ticks
    return { state: "present", table: null, reason: "both tables answered", kind: null, status: null }
  } catch (err) {
    const { kind, status } = failureOf(err)
    return { state: "error", table: null, reason: `the read failed (${errorName(err)})`, kind, status }
  }
}

/** The name of an error and nothing else (its message may hold a URL with a key). */
export function errorName(err) {
  return err !== null && typeof err === "object" && typeof err.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(err.name)
    ? err.name
    : "Error"
}

/**
 * The adapter for one chain.
 * @param {{ supabaseFetch: Function, chainId: number, readTimeoutMs?: number, pageSize?: number }} p
 */
export function createBasketDb({ supabaseFetch, chainId, readTimeoutMs = BASKET_READ_TIMEOUT_MS, pageSize = BASKET_PAGE_SIZE }) {
  const chain = Number(chainId)
  if (!Number.isSafeInteger(chain) || chain <= 0) throw new TypeError("basket-db: chainId must be a positive integer")
  const page = (run) => withTimeLimit(readTimeoutMs, run)

  /**
   * This chain's baskets whose legs can still be live: status 'active', or created within LEG_HASH_WINDOW_DAYS.
   * Rejects on any failed page (nothing partial is returned).
   * @param {{ nowMs: number }} p
   */
  async function readBaskets({ nowMs }) {
    const cut = quoted(isoSeconds(nowMs - LEG_HASH_WINDOW_DAYS * 86_400_000))
    const rows = []
    let after = null
    for (;;) {
      const keyset = after ? `,or(created_at.gt.${quoted(after.created_at)},and(created_at.eq.${quoted(after.created_at)},id.gt.${encodeURIComponent(after.id)}))` : ""
      const res = await page((signal) =>
        supabaseFetch(
          `baskets?chain_id=eq.${chain}&and=(or(status.eq.active,created_at.gte.${cut})${keyset})` +
            `&select=${BASKET_COLUMNS}` +
            `&order=created_at.asc,id.asc&limit=${pageSize}`,
          { signal },
        ),
      )
      const got = await rowsOf(res, "baskets read failed")
      for (const row of got) {
        if (!row || !isUuidLike(row.id) || typeof row.created_at !== "string") throw new BasketDbError("baskets read: a row has no id or created_at")
      }
      rows.push(...got)
      if (got.length < pageSize) return rows
      const last = got[got.length - 1]
      if (after && last.created_at === after.created_at && last.id === after.id) throw new BasketDbError("baskets read did not advance")
      after = { created_at: last.created_at, id: last.id }
    }
  }

  /**
   * Every journal row of the given baskets, as a Map basketId → rows (every given id is a key). One read for all of
   * them, by keyset pages; each request's rows must add up to the count PostgREST answers with, else it rejects.
   * @param {string[]} basketIds
   */
  async function readJournals(basketIds) {
    const out = new Map()
    for (const id of basketIds) {
      if (!isUuidLike(id)) throw new BasketDbError("journal read: a basket id is not an id")
      out.set(id, [])
    }
    for (const ids of chunks([...out.keys()], BASKET_IDS_PER_REQUEST)) {
      const list = ids.map((id) => encodeURIComponent(id)).join(",")
      let expected = null
      let read = 0
      let after = null
      for (;;) {
        const keyset = after ? `&or=(basket_id.gt.${encodeURIComponent(after.basket_id)},and(basket_id.eq.${encodeURIComponent(after.basket_id)},tick.gt.${Number(after.tick)}))` : ""
        const res = await page((signal) =>
          supabaseFetch(
            `basket_ticks?basket_id=in.(${list})${keyset}` +
              `&select=${JOURNAL_COLUMNS}` +
              `&order=basket_id.asc,tick.asc&limit=${pageSize}`,
            { signal, headers: after ? {} : { Prefer: "count=exact" } },
          ),
        )
        const got = await rowsOf(res, "journal read failed")
        if (after === null) {
          expected = totalOf(res)
          if (expected === null) throw new BasketDbError("journal read: no count", res.status)
        }
        for (const row of got) {
          const rows = row && out.get(row.basket_id)
          if (!rows || !Number.isSafeInteger(row.tick)) throw new BasketDbError("journal read: a row of another basket or with no tick")
          rows.push(row)
        }
        read += got.length
        if (got.length < pageSize) break
        const last = got[got.length - 1]
        if (after && last.basket_id === after.basket_id && last.tick === after.tick) throw new BasketDbError("journal read did not advance")
        after = { basket_id: last.basket_id, tick: last.tick }
      }
      if (read !== expected) throw new BasketDbError("journal read is partial")
    }
    return out
  }

  /**
   * The orders rows that carry these order hashes, whatever their status, on this chain. `select=*`: the leg's
   * `basket_id` comes with the row (owner answer 3). Rejects on any failed page.
   * @param {string[]} orderHashes lowercase 0x hashes
   */
  async function readLegRows(orderHashes) {
    const hashes = [...new Set(orderHashes)]
    for (const h of hashes) if (!isHash(h)) throw new BasketDbError("leg read: not an order hash")
    const rows = []
    for (const part of chunks(hashes, LEG_HASHES_PER_REQUEST)) {
      let after = null
      for (;;) {
        const keyset = after ? `&id=gt.${encodeURIComponent(after)}` : ""
        const res = await page((signal) =>
          supabaseFetch(`orders?order_hash=in.(${part.join(",")})&chain_id=eq.${chain}${keyset}&select=*&order=id.asc&limit=${pageSize}`, { signal }),
        )
        const got = await rowsOf(res, "leg read failed")
        for (const row of got) if (!row || typeof row.id !== "string") throw new BasketDbError("leg read: a row has no id")
        rows.push(...got)
        if (got.length < pageSize) break
        const last = got[got.length - 1].id
        if (after !== null && last <= after) throw new BasketDbError("leg read did not advance")
        after = last
      }
    }
    return rows
  }

  /** The stored row of (basket, tick), or a rejection. */
  async function readTick(basketId, tick) {
    const res = await page((signal) =>
      supabaseFetch(
        `basket_ticks?basket_id=eq.${encodeURIComponent(basketId)}&tick=eq.${Number(tick)}` +
          `&select=${JOURNAL_COLUMNS}`,
        { signal },
      ),
    )
    const got = await rowsOf(res, "journal read-back failed")
    if (got.length !== 1) throw new BasketDbError("journal read-back found no single row")
    return got[0]
  }

  /**
   * Store one journal row (a plain INSERT, never an upsert) and resolve with the row AS STORED. Any non-2xx
   * rejects; a unique violation on (basket_id, tick) means another keeper (or an earlier poll whose answer was lost)
   * stored this tick: its row is read back and returned, and its picks are the ones used (details C.1).
   * @param {object} row the coordinator's row
   */
  async function insertTick(row, { signal } = {}) {
    if (!row || typeof row !== "object") throw new BasketDbError("insertTick: no row")
    const res = await supabaseFetch(`basket_ticks?select=${JOURNAL_COLUMNS}`, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      signal,
      body: JSON.stringify({
        basket_id: row.basket_id,
        tick: row.tick,
        decided_at: row.decided_at,
        leg0_price: row.leg0_price,
        leg0_price_source: row.leg0_price_source,
        leg1_price: row.leg1_price,
        leg1_price_source: row.leg1_price_source,
        leg2_price: row.leg2_price,
        leg2_price_source: row.leg2_price_source,
        band_add: row.band_add,
        per_leg: row.per_leg,
        picks: row.picks,
        next_state: row.next_state,
        idle_reason: row.idle_reason,
      }),
    })
    if (res && res.status === 409) {
      const body = await bodyOf(res)
      // 23505 only: a 409 is also a foreign-key violation (23503), which is a failure, not "already stored".
      if (body && body.code === "23505") return readTick(row.basket_id, row.tick)
      throw new BasketDbError("insertTick refused", 409)
    }
    const got = await rowsOf(res, "insertTick failed")
    if (got.length !== 1) throw new BasketDbError("insertTick: the database did not return the stored row", res.status)
    return got[0]
  }

  /** Move an ACTIVE basket of this chain to `status`. True only when exactly one row changed. */
  async function setBasketStatus(basketId, status, { signal } = {}) {
    if (status !== "completed" && status !== "expired") throw new BasketDbError("setBasketStatus: not a keeper status")
    const res = await supabaseFetch(`baskets?id=eq.${encodeURIComponent(basketId)}&status=eq.active&chain_id=eq.${chain}&select=id`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      signal,
      body: JSON.stringify({ status }),
    })
    const got = await rowsOf(res, "setBasketStatus failed")
    return got.length === 1
  }

  /**
   * keeper_runtime_config.basket_capable for this chain (the row the boot publish created). Never throws.
   * @returns {Promise<{ ok: boolean, rows: number|null, reason: string }>}
   */
  /**
   * [goal 158b §3 / audit A118 S-2] THE one write of the capability: basket_capable and basket_capable_at (the keeper's
   * clock) together, nothing else of the row (the boot's no_price_fill_cap_usd upsert owns `updated_at`). Never throws.
   * A failure is named by its kind and HTTP status only (failureText), never a body or a URL.
   * @param {boolean} capable
   * @param {string} nowIso the stamp
   * @param {{ timeoutMs?: number }} [opts] the shutdown's write has its own, shorter limit
   * @returns {Promise<{ ok: boolean, rows: number|null, reason: string }>}
   */
  async function publishBasketCapable(capable, nowIso, { timeoutMs = readTimeoutMs } = {}) {
    try {
      const res = await withTimeLimit(timeoutMs, (signal) =>
        supabaseFetch(`keeper_runtime_config?chain_id=eq.${chain}&select=chain_id`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          signal,
          body: JSON.stringify({ basket_capable: capable === true, basket_capable_at: nowIso }),
        }),
      )
      if (!res.ok) return { ok: false, rows: null, reason: failureText(await failure(res, "capability write failed")) }
      const body = await bodyOf(res)
      const rows = Array.isArray(body) ? body.length : null
      return rows === 1 ? { ok: true, rows, reason: "published" } : { ok: false, rows, reason: "no keeper_runtime_config row for this chain" }
    } catch (err) {
      return { ok: false, rows: null, reason: failureText(err) }
    }
  }

  /** [goal 158b §2] The boot probe (probeBasketTables) under this adapter's time limit: the boot and the cycles of a
   *  state that is not `present` ask the same question. Never throws. */
  const probe = () => probeBasketTables({ supabaseFetch, timeoutMs: readTimeoutMs })

  /**
   * [goal 184 C4] One basket's status, read again just before a pick's lock: a basket the API cancelled after the
   * cycle's decision is seen here. Rejects on any failed read, and unless the answer is exactly that one row of this
   * chain with a status.
   * @param {string} basketId
   * @returns {Promise<string>}
   */
  async function readBasketStatus(basketId) {
    if (!isUuidLike(basketId)) throw new BasketDbError("basket status read: not a basket id")
    const res = await page((signal) =>
      supabaseFetch(`baskets?id=eq.${encodeURIComponent(basketId)}&chain_id=eq.${chain}&select=id,status`, { signal }),
    )
    const got = await rowsOf(res, "basket status read failed")
    if (got.length !== 1 || !got[0] || got[0].id !== basketId || typeof got[0].status !== "string") {
      throw new BasketDbError("basket status read: not exactly that basket", res.status)
    }
    return got[0].status
  }

  return { chainId: chain, probe, readBaskets, readJournals, readLegRows, insertTick, setBasketStatus, readBasketStatus, publishBasketCapable }
}
