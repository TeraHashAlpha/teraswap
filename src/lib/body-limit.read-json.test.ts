/**
 * [goal 143 §1] readJsonBody / readJsonObject: the one guarded reader of a JSON request body. Never throws; 413 past
 * the cap bodySizeGuard put on the request; 400 for a body that is not JSON or not an object.
 */
import { describe, expect, it } from 'vitest'
import {
  bodySizeGuard,
  INVALID_JSON_BODY,
  isJsonObject,
  JSON_BODY_NOT_AN_OBJECT,
  readJsonBody,
  readJsonObject,
} from './body-limit'

const CAP = 64

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  } as RequestInit)
}

function chunked(bytes: number): ReadableStream<Uint8Array> {
  const data = new TextEncoder().encode(JSON.stringify({ pad: 'x'.repeat(bytes) }))
  let at = 0
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= data.length) return c.close()
      c.enqueue(data.subarray(at, at + 16))
      at += 16
    },
  })
}

describe('readJsonBody', () => {
  it('returns what parses, whatever it is', async () => {
    for (const [text, value] of [['{"a":1}', { a: 1 }], ['null', null], ['[1]', [1]], ['3', 3], ['"s"', 's'], ['true', true]] as const) {
      expect(await readJsonBody(post(text))).toEqual({ ok: true, body: value })
    }
  })

  it('a body that is not JSON, or none at all, is invalid_json (never a throw)', async () => {
    for (const text of ['{', '', 'nul', '{"a":}']) {
      expect(await readJsonBody(post(text))).toEqual({ ok: false, reason: 'invalid_json' })
    }
    expect(await readJsonBody(post(null))).toEqual({ ok: false, reason: 'invalid_json' })
  })

  it('a chunked body past the cap bodySizeGuard put on the request is too_large', async () => {
    const req = post(chunked(CAP * 4))
    expect(req.headers.get('content-length')).toBeNull()
    expect(bodySizeGuard(req, CAP)).toBeNull()
    expect(await readJsonBody(req)).toEqual({ ok: false, reason: 'too_large' })
  })

  it('a body within the cap reads as before', async () => {
    const req = post('{"a":[1,2]}')
    expect(bodySizeGuard(req, CAP)).toBeNull()
    expect(await readJsonBody(req)).toEqual({ ok: true, body: { a: [1, 2] } })
  })
})

describe('isJsonObject', () => {
  it('only a non-null, non-array object', () => {
    expect([{}, { a: 1 }].map(isJsonObject)).toEqual([true, true])
    expect([null, [], [1], 1, 's', true, undefined].map(isJsonObject)).toEqual([false, false, false, false, false, false, false])
  })
})

describe('readJsonObject', () => {
  async function refusal(r: Awaited<ReturnType<typeof readJsonObject>>) {
    if (r.ok) throw new Error('expected a refusal')
    return [r.response.status, await r.response.json(), r.response.headers.get('x-test')]
  }

  it('an object is handed back', async () => {
    expect(await readJsonObject(post('{"wallet":"0x1"}'))).toEqual({ ok: true, body: { wallet: '0x1' } })
  })

  it('not JSON: 400 "Invalid JSON body", or the route\'s own text', async () => {
    expect(await refusal(await readJsonObject(post('{')))).toEqual([400, { error: INVALID_JSON_BODY }, null])
    expect(INVALID_JSON_BODY).toBe('Invalid JSON body')
    expect(await refusal(await readJsonObject(post('{'), { invalidMessage: 'invalid JSON body' }))).toEqual([400, { error: 'invalid JSON body' }, null])
  })

  it('null, an array, a number, a string: 400 with the not-an-object text', async () => {
    for (const text of ['null', '[]', '1', '"x"', 'false']) {
      expect(await refusal(await readJsonObject(post(text)))).toEqual([400, { error: JSON_BODY_NOT_AN_OBJECT }, null])
    }
    expect(await refusal(await readJsonObject(post('null'), { notObjectMessage: 'own' }))).toEqual([400, { error: 'own' }, null])
  })

  it('past the cap: 413 "Request body too large", with the route\'s headers', async () => {
    const req = post(chunked(CAP * 4))
    expect(bodySizeGuard(req, CAP)).toBeNull()
    expect(await refusal(await readJsonObject(req, { headers: { 'x-test': 'kept' } }))).toEqual([413, { error: 'Request body too large' }, 'kept'])
  })
})
