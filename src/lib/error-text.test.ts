// @vitest-environment node
/**
 * [goal 143 §2 / A85 SEC-7] The helpers that keep an error's own text out of a response:
 *  - publicQuoteError (lib/quote-errors.ts): /api/quote's fixed text per case;
 *  - diagErrorCase (lib/api.ts): the quote diagnostic's fixed case per failed source;
 *  - errorDetailForLog (lib/sanitize-error.ts): the detail for the server log, redacted, one line;
 *  - errorNameForLog (lib/sanitize-error.ts): the name alone, for an error whose message carries data.
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  NO_VALID_QUOTES,
  PUBLIC_QUOTE_ERRORS,
  QUOTE_ALL_TIMED_OUT,
  QUOTE_FAILED,
  QUOTE_NETWORK_ERROR,
  QUOTE_NO_QUOTES,
  QUOTE_NO_ROUTE,
  QUOTE_RATE_LIMITED,
  publicQuoteError,
} from './quote-errors'
import { DIAG_ERROR_CASES, diagErrorCase } from './api'
import { errorDetailForLog, errorNameForLog } from './sanitize-error'

// Built at run time: a key-shaped value, never a credential.
const KEY = `leak-${randomUUID()}`
const URL_WITH_KEY = `https://rpc.example.org/v2/${KEY}?apikey=${KEY}`

describe('publicQuoteError: a fixed text per case, never the error\'s text', () => {
  it.each([
    // fetchMetaQuote's own texts (lib/api.ts), answered as they are
    [QUOTE_RATE_LIMITED, QUOTE_RATE_LIMITED],
    [QUOTE_ALL_TIMED_OUT, QUOTE_ALL_TIMED_OUT],
    [QUOTE_NETWORK_ERROR, QUOTE_NETWORK_ERROR],
    [QUOTE_NO_QUOTES, QUOTE_NO_QUOTES],
    // "No valid quotes. <first source's friendlyError>": the case, never the source's text
    ['No valid quotes. Uniswap V3: Insufficient liquidity for this pair/amount.', QUOTE_NO_ROUTE],
    ['No valid quotes. Curve: No route found for this pair.', QUOTE_NO_ROUTE],
    ['No valid quotes. 1inch: Request timed out. Try again.', QUOTE_NO_QUOTES],
    ['No valid quotes. 0x: Access denied. API key may be invalid.', QUOTE_NO_QUOTES],
    ['No valid quotes. Velora: 429 rate limit, no route', QUOTE_NO_QUOTES], // an earlier friendlyError rule claims it
    [`No valid quotes. KyberSwap: ${URL_WITH_KEY}`, QUOTE_NO_QUOTES],
    // anything else
    [URL_WITH_KEY, QUOTE_FAILED],
    ['Rate limited: too many requests. Please wait a moment. (and more)', QUOTE_FAILED],
    ['no valid quotes. lower case is not fetchMetaQuote', QUOTE_FAILED],
    ['', QUOTE_FAILED],
  ])('%j → %j', (message, expected) => {
    expect(publicQuoteError(new Error(message))).toBe(expected)
  })

  it('a non-Error throw is QUOTE_FAILED', () => {
    for (const thrown of [URL_WITH_KEY, null, undefined, 42, { message: QUOTE_NO_QUOTES }]) {
      expect(publicQuoteError(thrown)).toBe(QUOTE_FAILED)
    }
  })

  it('every answer is one of the fixed texts and never holds the key', () => {
    // The key's digits can contain "429" or "403", which changes the case, never the property checked here.
    const inputs = [URL_WITH_KEY, `${NO_VALID_QUOTES} ${URL_WITH_KEY}`, `${NO_VALID_QUOTES} x: insufficient liquidity ${KEY}`]
    for (const m of inputs) {
      const out = publicQuoteError(new Error(m))
      expect(PUBLIC_QUOTE_ERRORS).toContain(out)
      expect(out).not.toContain(KEY)
    }
  })

  it('the order panel\'s route check (/no valid quotes/i) sees exactly the two no-quote texts', () => {
    expect(PUBLIC_QUOTE_ERRORS.filter((t) => /no valid quotes/i.test(t))).toEqual([QUOTE_NO_QUOTES, QUOTE_NO_ROUTE])
  })
})

describe('diagErrorCase: the quote diagnostic names a case, never the adapter\'s text', () => {
  it.each([
    ['1inch 401: Unauthorized: invalid API key', DIAG_ERROR_CASES.auth],
    ['0x 403 forbidden', DIAG_ERROR_CASES.auth],
    ['0x API key not configured', DIAG_ERROR_CASES.notConfigured],
    ['Timeout', DIAG_ERROR_CASES.timeout],
    ['Request timed out after 8000ms', DIAG_ERROR_CASES.timeout],
    ['TypeError: fetch failed', DIAG_ERROR_CASES.network],
    ['Odos 429 Too Many Requests', DIAG_ERROR_CASES.rateLimited],
    ['Insufficient liquidity for this trade', DIAG_ERROR_CASES.noRoute],
    ['no route found', DIAG_ERROR_CASES.noRoute],
    ['1inch 500: upstream error', DIAG_ERROR_CASES.upstream5xx],
    [`Velora 502 Bad Gateway at ${URL_WITH_KEY}`, DIAG_ERROR_CASES.upstream5xx],
    [URL_WITH_KEY, DIAG_ERROR_CASES.other],
  ])('%j → %j', (message, expected) => {
    const out = diagErrorCase(new Error(message))
    expect(out).toBe(expected)
    expect(out).not.toContain(KEY)
  })

  it('every case is one of the fixed texts', () => {
    const fixed = Object.values(DIAG_ERROR_CASES) as string[]
    for (const thrown of [URL_WITH_KEY, null, undefined, { message: 'x' }, new Error('')]) expect(fixed).toContain(diagErrorCase(thrown))
  })
})

describe('errorDetailForLog: the detail for the server log, redacted, on one line', () => {
  it('redacts a URL\'s path and query, a bearer token and a key assignment', () => {
    const out = errorDetailForLog(new Error(`GET ${URL_WITH_KEY} failed; Authorization: Bearer ${KEY}; secret=${KEY}`))
    expect(out).not.toContain(KEY)
    expect(out).toContain('https://rpc.example.org/[redacted]')
    expect(out).toContain('failed')
  })

  it('reads a database client\'s error object as "code: message"', () => {
    expect(errorDetailForLog({ code: '42P01', message: 'relation "orders" does not exist', details: KEY })).toBe('42P01: relation "orders" does not exist')
    expect(errorDetailForLog({ message: 'no code here' })).toBe('no code here')
  })

  it('one line: CR, LF and the other controls are removed, so no log line can be forged', () => {
    const out = errorDetailForLog('first\r\n[orders] forged line\u0007')
    expect(out).toBe('first[orders] forged line')
  })

  it('is capped', () => {
    expect(errorDetailForLog('x'.repeat(1_000))).toHaveLength(300)
    expect(errorDetailForLog('x'.repeat(1_000), 50)).toHaveLength(50)
  })

  it('anything else is its String()', () => {
    expect(errorDetailForLog(null)).toBe('')
    expect(errorDetailForLog(undefined)).toBe('')
    expect(errorDetailForLog(404)).toBe('404')
  })
})

describe('errorNameForLog: an error whose message is data, by its name and HTTP status only (goal 144c §2)', () => {
  class UpstashError extends Error {
    name = 'UpstashError'
  }
  const command = `, command was: [["zadd","ratelimit:history:${KEY}",1,"m"]]`

  it('is the name, and the HTTP status when the error has one; never the message', () => {
    expect(errorNameForLog(new UpstashError(`ERR max daily request limit exceeded${command}`))).toBe('UpstashError')
    expect(errorNameForLog(Object.assign(new UpstashError(command), { status: 429 }))).toBe('UpstashError (HTTP 429)')
    expect(errorNameForLog(new TypeError('fetch failed'))).toBe('TypeError')
  })

  it('a status that is not a number, or something thrown that is not an Error, adds none of its text', () => {
    expect(errorNameForLog(Object.assign(new Error(command), { status: command }))).toBe('Error')
    for (const thrown of [command, { name: command, message: command }, null, undefined]) expect(errorNameForLog(thrown)).toBe('not an Error')
  })

  it('one line, capped: a name cannot forge a log line', () => {
    const err = Object.assign(new Error(), { name: `Error\r\n[RATE-LIMIT] forged ${'x'.repeat(500)}` })
    expect(errorNameForLog(err)).not.toMatch(/[\r\n]/)
    expect(errorNameForLog(err).length).toBeLessThanOrEqual(100)
  })
})
