/**
 * [ADR-028 §4.4 / goal 150 details C] For a route test's in-memory `orders` table: the reads the two creation
 * ceilings add to POST /api/orders (src/lib/order-engine/order-ceilings.ts), answered from the table's rows.
 *
 *   from('orders').select('id').eq('wallet', w).or('and(chain_id.eq.<n>,status.in.(active,executing))').limit(36)
 *   from('orders').select('id').eq('chain_id', n).or('status.in.(active,executing)').limit(400)
 *   from('orders').select('id').eq('chain_id', n).or('and(status.in.(active,executing),<untrusted filter>)').limit(400)
 *
 * The filter is EVALUATED (eq / in / not.in inside and(…) / or(…)), not pattern-matched to an answer, so a
 * ceiling that sends the wrong filter gets the wrong rows here as it would from PostgREST. A filter that uses
 * anything else throws: the fake refuses what it does not model.
 */

const LIVE = 'status.in.(active,executing)'

/** Is this `or` filter one of the ceiling reads (as opposed to the signature lookup)? */
export function isCeilingFilter(filter: string): boolean {
  return filter === LIVE || filter.startsWith(`and(${LIVE},`) || (filter.startsWith('and(chain_id.eq.') && filter.endsWith(`,${LIVE})`))
}

/** Split `a,b(c,d),e` at the commas that are outside every parenthesis. */
function splitTop(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

const same = (a: unknown, b: string) => String(a) === b

/** Does `row` match one PostgREST filter expression? */
export function matchesFilter(row: Record<string, unknown>, expr: string): boolean {
  if (expr.startsWith('and(') && expr.endsWith(')')) return splitTop(expr.slice(4, -1)).every((e) => matchesFilter(row, e))
  if (expr.startsWith('or(') && expr.endsWith(')')) return splitTop(expr.slice(3, -1)).some((e) => matchesFilter(row, e))
  const dot = expr.indexOf('.')
  if (dot <= 0) throw new Error(`fake orders table: not a filter: ${expr}`)
  const column = expr.slice(0, dot)
  let rest = expr.slice(dot + 1)
  let negate = false
  if (rest.startsWith('not.')) {
    negate = true
    rest = rest.slice(4)
  }
  let hit: boolean
  if (rest.startsWith('eq.')) {
    hit = same(row[column], rest.slice(3))
  } else if (rest.startsWith('in.(') && rest.endsWith(')')) {
    hit = rest.slice(4, -1).split(',').some((v) => same(row[column], v))
  } else {
    throw new Error(`fake orders table: operator not modelled in ${expr}`)
  }
  return negate ? !hit : hit
}

/**
 * The answer to a ceiling read, or undefined when `filter` is not one (the caller then handles its own query).
 * `column` / `value` are the `.eq()` the read starts with.
 */
export function answerCeilingRead(
  rows: readonly Record<string, unknown>[],
  q: { column: string; value: unknown; filter: string; limit: number },
): { data: { id: unknown }[]; error: null } | undefined {
  if (!isCeilingFilter(q.filter)) return undefined
  if (q.column !== 'wallet' && q.column !== 'chain_id') throw new Error(`fake orders table: unexpected ceiling column ${q.column}`)
  const hits = rows.filter((r) => String(r[q.column]) === String(q.value) && matchesFilter(r, q.filter))
  return { data: hits.slice(0, q.limit).map((r) => ({ id: r.id })), error: null }
}
