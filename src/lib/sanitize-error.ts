import { forLog } from './log-sanitize'

/**
 * [SPRINT-9J J2] Redact secrets from an error message before returning it to the
 * client (e.g. /api/swap's `{ error }` body). An upstream adapter error can
 * embed a request URL with an `?apiKey=…`, an `Authorization: Bearer …` header,
 * or a `key=…` assignment. Strip those while keeping the readable failure reason.
 */
export function sanitizeUpstreamError(message: unknown): string {
  let s =
    typeof message === 'string'
      ? message
      : message instanceof Error
        ? message.message
        : String(message ?? '')

  // 1. Any URL: keep scheme+host but drop the path AND query — a secret can sit
  //    in either (?apiKey=… or /v1/<key>/…). [review F4] Path-segment keys are
  //    now covered too. The host alone is enough for a client-facing error.
  s = s.replace(/(https?:\/\/[^\s/?]+)\/\S*/gi, '$1/[redacted]')
  s = s.replace(/(https?:\/\/[^\s/?]+)\?\S*/gi, '$1?[redacted]')
  // 2. Bearer tokens (run before the generic assignment rule below).
  s = s.replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  // 3. key / secret / token / password / authorization assignments.
  s = s.replace(
    /\b(api[-_]?key|key|secret|token|password|authorization)\b\s*[:=]\s*[^\s,&)"']+/gi,
    '$1=[redacted]',
  )
  return s
}

/**
 * [goal 143 §2 / A85 SEC-7] An error's detail for a SERVER LOG line, never for a response: the routes answer a fixed
 * text per case and log this. Reads an Error, a string, or a database client's error object ({ code?, message }),
 * redacts it as {@link sanitizeUpstreamError} does, and strips CR/LF and the other controls (forLog) so it cannot
 * forge a log line. Capped at `max` characters.
 */
export function errorDetailForLog(err: unknown, max = 300): string {
  let text: string
  if (err instanceof Error) text = err.message
  else if (typeof err === 'string') text = err
  else if (typeof err === 'object' && err !== null && 'message' in err) {
    const { code, message } = err as { code?: unknown; message?: unknown }
    text = `${typeof code === 'string' && code ? `${code}: ` : ''}${String(message ?? '')}`
  } else text = String(err ?? '')
  return forLog(sanitizeUpstreamError(text), max)
}

/**
 * [goal 144c §2 / A120b R2-1] An error for a SERVER LOG line when its MESSAGE is data: its name and, when it has one, its HTTP
 * status. For every error of the KV client: @upstash/redis ends the message of an HTTP error with the whole request body
 * (`…, command was: [["zadd","ratelimit:history:…"]]`), and sends the commands of one tick together, so the message holds the
 * keys of this request and may hold another's. {@link errorDetailForLog} does not fit there: it takes credentials out of a text,
 * and a key is not one.
 */
export function errorNameForLog(err: unknown): string {
  if (!(err instanceof Error)) return 'not an Error'
  const { status } = err as { status?: unknown }
  return `${forLog(err.name, 80)}${typeof status === 'number' ? ` (HTTP ${status})` : ''}`
}
