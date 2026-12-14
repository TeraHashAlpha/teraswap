/**
 * [goal 144c §2 / A120b R2-1] A local HTTP server that speaks enough of the Upstash REST protocol for the REAL @upstash/redis
 * client to run against it: POST / (one command), /pipeline and /multi-exec, over in-memory strings and sorted sets.
 *
 * Why not a mocked `@/lib/kv`: a mock's `new Error('KV down')` has none of what the real client's errors carry. On an HTTP
 * error the client throws `<error>, command was: <the whole request body>`, and it puts every command sent in one tick in
 * one request, so that body can hold the keys of other requests too.
 *
 * `refuse(n)`: answer the n-th request (from 1) with an HTTP error, as Upstash does for a spent quota or a throttle.
 * Use: const server = await startUpstashHttpServer(); stub UPSTASH_REDIS_REST_URL with server.url BEFORE importing @/lib/kv.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

type Command = [string, ...unknown[]]

export async function startUpstashHttpServer() {
  const strings = new Map<string, { value: string; expiresAt: number }>()
  const zsets = new Map<string, Map<string, number>>()
  const zset = (key: string) => zsets.get(key) ?? zsets.set(key, new Map()).get(key)!
  /** Upstash sends strings back in base64 when the client asks for it (it does by default), except the status OK. */
  const b64 = (s: string) => Buffer.from(s).toString('base64')

  function run([name, ...args]: Command): unknown {
    const [key, ...rest] = args.map(String)
    switch (name.toUpperCase()) {
      case 'GET': {
        const hit = strings.get(key)
        return hit && hit.expiresAt > Date.now() ? b64(hit.value) : null
      }
      case 'SET': {
        const ex = rest.findIndex((a) => a.toLowerCase() === 'ex')
        strings.set(key, { value: rest[0], expiresAt: ex > 0 ? Date.now() + Number(rest[ex + 1]) * 1000 : Number.MAX_SAFE_INTEGER })
        return 'OK'
      }
      case 'DEL':
        return Number(strings.delete(key))
      case 'EXPIRE':
        return 1
      case 'ZCARD':
        return zset(key).size
      case 'ZADD':
        for (let i = 0; i < rest.length; i += 2) zset(key).set(rest[i + 1], Number(rest[i]))
        return rest.length / 2
      case 'ZREM':
        return rest.reduce((n, member) => n + Number(zset(key).delete(member)), 0)
      case 'ZREMRANGEBYSCORE': {
        const gone = [...zset(key)].filter(([, score]) => score >= Number(rest[0]) && score <= Number(rest[1]))
        for (const [member] of gone) zset(key).delete(member)
        return gone.length
      }
      case 'ZRANGE':
        return [...zset(key)].sort((a, b) => a[1] - b[1]).slice(Number(rest[0]), Number(rest[1]) + 1).flatMap(([member, score]) => [b64(member), b64(String(score))])
      default:
        throw new Error(`upstash-http-server: command ${name} is not implemented`)
    }
  }

  const api = {
    url: '',
    /** Requests answered, and how many of them with an HTTP error. */
    requests: 0,
    refused: 0,
    inFlight: 0,
    refuse: (_n: number): boolean => false,
    /** Every key any command named, refused or not. */
    keys: new Set<string>(),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
  const server = createServer((req, res) => {
    api.inFlight++
    let text = ''
    req.on('data', (chunk) => (text += chunk))
    req.on('end', () => {
      const batch = /\/(pipeline|multi-exec)$/.test(req.url ?? '')
      const body = JSON.parse(text) as Command | Command[]
      const commands = (batch ? body : [body]) as Command[]
      for (const c of commands) api.keys.add(String(c[1]))
      const refuse = api.refuse(++api.requests)
      if (refuse) api.refused++
      // The text Upstash answers a request over the plan's quota with; the client adds `, command was: <body>` to it.
      const reply = refuse
        ? { error: `ERR max daily request limit exceeded. Limit: 10000, Usage: 10001. Command: ${text}` }
        : batch ? commands.map((c) => ({ result: run(c) })) : { result: run(body as Command) }
      res.writeHead(refuse ? 400 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply), () => api.inFlight--)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return api
}
