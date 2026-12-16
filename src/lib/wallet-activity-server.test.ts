// @vitest-environment node
/**
 * [goal 176] A wallet-activity row survives the response being sent. The real supabase client runs here; only `fetch` (the network) and
 * Next's `after()` (the platform's hook) are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ after: vi.fn() }))
vi.mock('next/server', () => ({ after: h.after }))

import { _resetSupabaseClients } from './supabase'
import { trackWalletAction } from './wallet-activity-server'

const WALLET = '0xAbCd000000000000000000000000000000001234'
const PARAMS = { category: 'quote', action: 'quote_requested', source: 'uniswapv3' } as const

let fetchMock: ReturnType<typeof vi.fn>
let warn: ReturnType<typeof vi.spyOn>
let error: ReturnType<typeof vi.spyOn>

const created = () => Promise.resolve(new Response(null, { status: 201 }))
const hung = () => new Promise<Response>(() => {})
/** What Node's `fetch` throws when the socket is gone, as after a function was frozen. */
const networkFailure = (message = 'other side closed', code: string | null = 'UND_ERR_SOCKET') =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), code ? { code } : {}) })

/** What was handed to `after()`, and whether it has ended. */
function handed() {
  const state = { settled: 'no' as 'no' | 'resolved' | 'rejected' }
  const task = h.after.mock.calls[0]?.[0] as Promise<unknown>
  void task.then(() => { state.settled = 'resolved' }, () => { state.settled = 'rejected' })
  return state
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
/** Everything written to the console, as one string: the wallet must be in none of it, in any case. */
const consoleText = () => [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n').toLowerCase()

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('SUPABASE_URL', 'http://supabase.test')
  vi.stubEnv('SUPABASE_LOGGER_KEY', 'test-logger-key')
  _resetSupabaseClients()
  h.after.mockReset()
  fetchMock = vi.fn(created)
  vi.stubGlobal('fetch', fetchMock)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  _resetSupabaseClients()
})

describe('where a request scope exists, the insert is handed to after()', () => {
  it('returns at once, and what after() holds ends only when the insert does', async () => {
    let answer!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    expect(trackWalletAction(WALLET, PARAMS)).toBeUndefined()
    expect(h.after).toHaveBeenCalledTimes(1) // in the same turn: still inside the request
    const task = handed()
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(task.settled).toBe('no')
    answer(new Response(null, { status: 201 }))
    await tick()
    expect(task.settled).toBe('resolved')
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))
    expect(body).toMatchObject({ wallet: WALLET.toLowerCase(), category: 'quote', action: 'quote_requested' })
    expect(consoleText()).toBe('')
  })

  it('with no request scope, after() throws and the insert is sent as before', async () => {
    h.after.mockImplementation(() => { throw new Error('`after` was called outside a request scope.') })
    expect(() => trackWalletAction(WALLET, PARAMS)).not.toThrow()
    await tick()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(consoleText()).toBe('')
  })

  it('with no wallet, or no Supabase, nothing is sent and nothing is handed over', async () => {
    trackWalletAction('', PARAMS)
    vi.stubEnv('SUPABASE_URL', '')
    _resetSupabaseClients()
    trackWalletAction(WALLET, PARAMS)
    await tick()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.after).not.toHaveBeenCalled()
  })
})

describe('one retry after 500 ms on a network error', () => {
  it('sends the same row again at 500 ms, not before; a second try that works says nothing', async () => {
    fetchMock.mockRejectedValueOnce(networkFailure())
    trackWalletAction(WALLET, PARAMS)
    const task = handed()
    await tick(499)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(task.settled).toBe('no') // after() still holds the function through the wait
    await tick(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const bodies = fetchMock.mock.calls.map((c) => String((c[1] as RequestInit).body))
    expect(bodies[1]).toBe(bodies[0])
    expect(task.settled).toBe('resolved')
    expect(consoleText()).toBe('')
  })

  it('tries twice and no more', async () => {
    fetchMock.mockRejectedValue(networkFailure())
    trackWalletAction(WALLET, PARAMS)
    await tick(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('an answer from the database is not a network error: one try', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ code: '23514', message: 'check violation' }), { status: 400 }))
    trackWalletAction(WALLET, PARAMS)
    await tick(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('a final failure is ONE console.warn line, never the wallet', () => {
  const line = (code: string) => [[`[wallet-activity] insert failed action=quote_requested category=quote code=${code}`]]

  it('names the action, the category and the cause code; the promise after() holds still resolves', async () => {
    fetchMock.mockRejectedValue(networkFailure(`socket closed while writing ${WALLET.toLowerCase()}`))
    trackWalletAction(WALLET, PARAMS)
    const task = handed()
    await tick(500)
    expect(warn.mock.calls).toEqual(line('UND_ERR_SOCKET'))
    expect(error).not.toHaveBeenCalled()
    expect(consoleText()).not.toContain(WALLET.toLowerCase())
    expect(task.settled).toBe('resolved')
  })

  it('takes the code at the end of the cause, not a bracket inside its message', async () => {
    fetchMock.mockRejectedValue(networkFailure('Connect Timeout Error (attempted address: supabase.test:443, timeout: 10000ms)', 'UND_ERR_CONNECT_TIMEOUT'))
    trackWalletAction(WALLET, PARAMS)
    await tick(500)
    expect(warn.mock.calls).toEqual(line('UND_ERR_CONNECT_TIMEOUT'))
  })

  it('says code=unknown when the failure carries none', async () => {
    fetchMock.mockRejectedValue(networkFailure(`lost ${WALLET}`, null))
    trackWalletAction(WALLET, PARAMS)
    await tick(500)
    expect(warn.mock.calls).toEqual(line('unknown'))
    expect(consoleText()).not.toContain(WALLET.toLowerCase())
  })

  it('a database refusal whose text quotes the row logs its code alone', async () => {
    const detail = `Failing row contains (${WALLET.toLowerCase()}, quote).`
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ code: '23514', message: detail, details: detail }), { status: 400 }))
    trackWalletAction(WALLET, PARAMS)
    await tick()
    expect(warn.mock.calls).toEqual(line('23514'))
    expect(error).not.toHaveBeenCalled()
    expect(consoleText()).not.toContain(WALLET.toLowerCase())
  })
})
