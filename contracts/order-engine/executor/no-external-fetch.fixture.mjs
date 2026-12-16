// [goal 168c R2-5] A child process's preload (`--import`): a fetch to any host but 127.0.0.1 fails at once and says so on
// stderr (`no-external-fetch: refused <host>`). A CLI run by a test can then never reach a public RPC, a refused one is
// visible, and a test can assert there was none (backfill-chain-rpc.test.mjs: on bacd3dd7 the backfill went to Base's
// public RPC whatever its env said).

const real = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input?.url ?? String(input)))
  if (url.hostname !== "127.0.0.1") {
    process.stderr.write(`no-external-fetch: refused ${url.host}\n`)
    throw new TypeError(`no-external-fetch: ${url.host} refused`)
  }
  return real(input, init)
}
