// @vitest-environment node
/**
 * [goal 201 R4] check-order-decimals: the real supabase-js client over a stand-in server that filters, orders and caps pages
 * as PostgREST does and records every request, so "writes nothing" is read off the wire.
 */
import { describe, expect, it } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { NATIVE_ETH } from '@/lib/constants'
import { missingEnv, REQUIRED_ENV, run, type OrderRow, type OrdersReadDb } from './check-order-decimals-lib'

const WETH = `0x${'11'.repeat(20)}`
const USDC = `0x${'22'.repeat(20)}`
const GONE = `0x${'33'.repeat(20)}`
const CHAIN: Record<string, number> = { [WETH]: 18, [USDC]: 6 }
type Row = OrderRow & { status: string }
let seq = 0
const row = (over: Partial<Row> = {}): Row => ({
  id: `${(++seq).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`, chain_id: 8453, status: 'active',
  token_in: WETH, token_out: USDC, token_in_decimals: 18, token_out_decimals: 6, ...over,
})

async function check(rows: Row[], { cap = 1000, fail = false } = {}) {
  let requests: string[] = []
  let reads: string[] = []
  let printed: string[] = []
  let errors: string[] = []
  const server: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests = [...requests, `${init?.method ?? 'GET'} ${url.pathname}`]
    if (fail) return new Response('{"message":"secret text"}', { status: 400 })
    const q = url.searchParams
    const statuses = q.get('status')!.replace(/^in\.\(|\)$/g, '').split(',')
    const after = q.get('id')!.replace(/^gt\./, '')
    const page = rows.filter((r) => statuses.includes(r.status) && r.id > after).sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, Math.min(cap, Number(q.get('limit'))))
    return Response.json(page)
  }
  const db = createClient('https://db.example.invalid', 'not-a-key', { auth: { persistSession: false }, global: { fetch: server } })
  const code = await run({
    db: db as unknown as OrdersReadDb,
    chainIds: [1, 8453, 42161],
    readDecimals: async (token, chainId) => {
      reads = [...reads, `${chainId}:${token}`]
      return CHAIN[token] ?? null
    },
    out: async (line) => { printed = [...printed, line] },
    err: (line) => { errors = [...errors, line] },
  })
  return { code, requests, reads, printed: printed.map((l) => JSON.parse(l) as Record<string, unknown>), errors }
}

describe('check-order-decimals [goal 201 R4]', () => {
  it('lists every planted row and no other, and only sends GET', async () => {
    const wrong = [
      row({ token_in_decimals: 19 }), row({ token_in_decimals: 20, status: 'executing' }), row({ token_out_decimals: 18 }),
      row({ chain_id: 42161, token_in_decimals: 6, token_out_decimals: 18 }), row({ token_in_decimals: null }),
    ]
    const right = [
      row(), row({ chain_id: 42161 }), row({ token_in: WETH.toUpperCase().replace('0X', '0x') }), row({ token_out: NATIVE_ETH, token_out_decimals: 18 }),
      row({ status: 'cancelled', token_in_decimals: 19 }), row({ status: 'executed', token_out_decimals: 18 }),
    ]
    const got = await check([...right, ...wrong])
    expect(got.printed).toEqual(wrong.map((r) => ({
      order: r.id.slice(0, 8), chain: r.chain_id, tokenIn: r.token_in, tokenOut: r.token_out,
      stored: [r.token_in_decimals, r.token_out_decimals], onChain: [18, 6],
    })))
    expect(got.code).toBe(1)
    expect(new Set(got.requests)).toEqual(new Set(['GET /rest/v1/orders']))
    expect(got.reads.length).toBe(new Set(got.reads).size)
  })

  it('all equal: nothing on stdout, exit 0', async () => {
    expect(await check([row(), row()])).toMatchObject({ code: 0, printed: [], errors: ['checked 2 executable orders: 0 differ, 0 not fully checked'] })
  })

  it('a server that caps pages below the asked size cuts nothing', async () => {
    const rows = Array.from({ length: 25 }, () => row({ token_in_decimals: 19 }))
    expect((await check(rows, { cap: 10 })).printed).toHaveLength(25)
  })

  it('a token or chain that cannot be read is named and is never a clean run; the other leg is still compared', async () => {
    const got = await check([row({ token_in: GONE }), row({ token_in: GONE, token_out_decimals: 18 }), row({ chain_id: 11155111 })])
    expect(got.code).toBe(1)
    expect(got.printed).toMatchObject([{ stored: [18, 18], onChain: [null, 6] }])
    expect(got.errors).toContain(`unreadable: decimals() of 8453:${GONE} (chain:token)`)
    expect(got.errors.at(-1)).toBe('checked 3 executable orders: 1 differ, 3 not fully checked')
  })

  it('orders unreadable: exit 2 in fixed words', async () => {
    expect(await check([row()], { fail: true })).toMatchObject({ code: 2, printed: [], errors: ['check-order-decimals: the orders could not be read'] })
  })

  it('names each unset variable, and only names', () => {
    const all = Object.fromEntries(REQUIRED_ENV.map((n) => [n, 'value']))
    expect(missingEnv(all)).toEqual([])
    for (const name of REQUIRED_ENV) expect(missingEnv({ ...all, [name]: '' })).toEqual([name])
  })
})
