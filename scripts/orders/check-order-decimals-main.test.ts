// @vitest-environment node
/**
 * [goal 201 R4] scripts/orders/check-order-decimals.ts itself, with the real decimals reader and RPC resolver over a stubbed
 * network: stdout holds the rows that differ and nothing else (the resolver's own console.info line goes to stderr).
 */
import { afterAll, expect, it, vi } from 'vitest'

const WETH = `0x${'11'.repeat(20)}`
const USDC = `0x${'22'.repeat(20)}`
const exitCodeBefore = process.exitCode
const consoleInfoBefore = console.info
vi.hoisted(() => {
  vi.stubEnv('SUPABASE_URL', 'https://db.example.invalid')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'not-a-key')
  for (const id of [1, 8453, 42161]) vi.stubEnv(`RPC_URL_${id}`, `https://rpc-${id}.example.invalid/secret-path`)
})
afterAll(() => {
  process.exitCode = exitCodeBefore
  console.info = consoleInfoBefore
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// [goal 204 S-3]
it.each(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'RPC_URL_1', 'RPC_URL_8453', 'RPC_URL_42161'])(
  'does not start with %s unset: exit 2, the name on stderr, nothing asked', async (name) => {
    vi.resetModules()
    const kept = process.env[name]!
    vi.stubEnv(name, '')
    const network = vi.fn(async () => Response.json([]))
    vi.stubGlobal('fetch', network)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    process.exitCode = undefined
    try {
      await import('./check-order-decimals')
      await vi.waitFor(() => expect(process.exitCode).toBeDefined())
      expect(process.exitCode).toBe(2)
      expect(errors.mock.calls.flat()).toEqual([`check-order-decimals: not started, unset: ${name}`])
      expect(network).not.toHaveBeenCalled()
      expect(stdout).not.toHaveBeenCalled()
    } finally {
      vi.stubEnv(name, kept)
      errors.mockRestore()
      stdout.mockRestore()
      vi.resetModules()
    }
  })

it('stdout is the report, stderr the rest, no value of a variable on either', async () => {
  const row = { id: '1a2b3c4d-0000-4000-8000-000000000000', chain_id: 8453, token_in: WETH, token_out: USDC, token_in_decimals: 19, token_out_decimals: 6 }
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.host === 'db.example.invalid') return Response.json(url.searchParams.get('id') === 'gt.00000000-0000-0000-0000-000000000000' ? [row] : [])
    expect(url.host).toBe('rpc-8453.example.invalid')
    const { params } = JSON.parse(String(init?.body)) as { params: [{ to: string }] }
    return Response.json({ jsonrpc: '2.0', id: 1, result: `0x${(params[0].to === WETH ? 18 : 6).toString(16).padStart(64, '0')}` })
  })
  let stdout = ''
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const infos = vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk)
    return true
  })
  process.exitCode = undefined
  await import('./check-order-decimals')
  await vi.waitFor(() => expect(process.exitCode).toBe(1))
  expect(stdout).toBe(`${JSON.stringify({ order: '1a2b3c4d', chain: 8453, tokenIn: WETH, tokenOut: USDC, stored: [19, 6], onChain: [18, 6] })}\n`)
  expect(infos).not.toHaveBeenCalled()
  const said = errors.mock.calls.flat().join('\n')
  expect(said).toContain('rpc: chain=8453 source=RPC_URL_8453')
  expect(said).toContain('checked 1 executable orders: 1 differ, 0 not fully checked')
  expect(`${stdout}${said}`).not.toMatch(/secret-path|not-a-key/)
})
