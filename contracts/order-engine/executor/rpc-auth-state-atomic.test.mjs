// [goal 168d R3-3, audit A123c] The keeper's state files (the pending leg alerts, the boot searches' entries, the leg
// alert marks and the boot auth gate: every one is written by rpc-auth.js writeOwnedState, executor.js writes no file
// otherwise) were truncated, then written, in place (f12409b8 rpc-auth.js:398-400): a crash or a full disk between
// the two left an empty or half-written file, and a reader in between saw one. Now the text is written to a temporary
// file in the same folder, flushed, and renamed over the state file.
//   A1  a crash halfway through the write (the process killed): the state file still reads the old text, whole;
//   A2  a crash at each other step (the temporary file opened, written, flushed, just before the rename): the old text;
//       right after the rename: the new; each time the next process writes, and no temporary file is left;
//   A3  the steps, in order: opened, written, flushed, renamed; the state file is never truncated;
//   A4  a full disk (a file-size limit, EFBIG; ENOSPC takes the same path): the write fails, the old text whole, no
//       temporary file left; with no state file yet, none appears;
//   A5  a reader in another process, during 300 writes: never an empty or half-written file (the old text or a new one,
//       or a refusal of A74 S-12's checks when the rename lands between its open and its check);
//   A6  what a crash leaves at the temporary name is removed by the next write: a file, a link (removed, its target
//       untouched); a directory there refuses the write (the old text whole);
//   A7  the folder replaced after the temporary file is opened, that file moved into the new folder: refused, nothing
//       renamed over either folder's state file (A74 S-12's swap, with the rename as the last step);
//   A9  [goal 168e R4-5, audit A123d Q10 Q11] the temporary FILE swapped after it is opened (moved away, another file put
//       at its name): refused, nothing renamed over the state file, and the clean-up removes only its own file (by
//       inode): the other one stays, whole.
// Each crash is a real one: a child process killed (SIGKILL) at that step, its `node:fs` calls observed through
// syncBuiltinESMExports. HOME is a temp directory, so nothing touches the real home.
// [goal 168e CI, audit A123d] A5 failed on Linux with `spawn E2BIG` (both keeper CI jobs; macOS passed): Linux refuses a
// single argument or environment value over 128 KB, and A5 gave its child the texts (about 350 KB) in an environment
// value. The child's program and its case now reach it through files in a temporary folder of this test, its
// environment is HOME and two short values, and every child call is checked: no argument and no environment value
// over CHILD_VALUE_MAX_BYTES (A8 is that check's negative control).
//
// Run: node --test contracts/order-engine/executor/rpc-auth-state-atomic.test.mjs

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readOwnedState, writeOwnedState } from "./rpc-auth.js"

const RPC_AUTH_URL = new URL("./rpc-auth.js", import.meta.url).href
const temps = []
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true })
})

/** [goal 168e CI] The longest argument or environment value (`NAME=value`, in bytes) this file gives a child. */
const CHILD_VALUE_MAX_BYTES = 4096

/** [goal 168e CI] Every argument and every environment value of a child call: at most CHILD_VALUE_MAX_BYTES. */
function childCall(argv, vars) {
  for (const [what, v] of [...argv.map((a, i) => [`argument ${i}`, a]), ...Object.entries(vars).map(([k, v]) => [`environment value ${k}`, `${k}=${v}`])]) {
    const n = Buffer.byteLength(String(v), "utf8")
    assert.ok(n <= CHILD_VALUE_MAX_BYTES, `the child's ${what} is ${n} bytes (at most ${CHILD_VALUE_MAX_BYTES}: Linux refuses one over 128 KB, E2BIG)`)
  }
  return { argv, vars }
}

/** [goal 168e CI] This test's temporary folder for the child's program and its cases (0700). */
const CHILD_DIR = mkdtempSync(join(tmpdir(), "keeper-atomic-child-"))
temps.push(CHILD_DIR)
let cases = 0
/** A child's case, written to a file of CHILD_DIR: its path goes to the child, never the case itself. */
function caseFile(c) {
  const f = join(CHILD_DIR, `case-${++cases}.json`)
  writeFileSync(f, JSON.stringify(c), { mode: 0o600 })
  return f
}

const OLD = JSON.stringify({ v: "old", pad: "o".repeat(64_000) })
const NEW = JSON.stringify({ v: "new", pad: "n".repeat(96_000) })
const TMP = (file) => `${file}.tmp`

/** A keeper state folder (0700, under a 0700 HOME) holding `text` (none: no file yet). */
function stateFile(text = OLD) {
  const home = mkdtempSync(join(tmpdir(), "keeper-atomic-"))
  temps.push(home)
  const dir = join(home, ".teraswap-keeper")
  mkdirSync(dir, { mode: 0o700 })
  const file = join(dir, "pending-leg-alerts-8453.json")
  if (text !== null) writeOwnedState(file, text)
  return { home, dir, file }
}

/** The child: writeOwnedState(file, text), its `node:fs` calls listed, killed (SIGKILL) at `killAt`. */
const CHILD = `
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
const { file, text, killAt, loop } = JSON.parse(fs.readFileSync(process.env.STATE_CASE_FILE, "utf8"))
const real = { openSync: fs.openSync, writeFileSync: fs.writeFileSync, writeSync: fs.writeSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync, ftruncateSync: fs.ftruncateSync }
const calls = []
const die = () => process.kill(process.pid, "SIGKILL")
fs.openSync = (p, ...a) => {
  const fd = real.openSync(p, ...a)
  if (String(p).endsWith(".tmp")) {
    calls[calls.length] = "open-tmp"
    if (killAt === "open") die()
  }
  return fd
}
fs.ftruncateSync = (fd, n) => {
  real.ftruncateSync(fd, n)
  calls[calls.length] = "truncate"
}
fs.writeFileSync = (fd, d, ...a) => {
  const mine = d === text
  if (mine) {
    calls[calls.length] = "write"
    if (killAt === "half") {
      real.writeSync(fd, d.slice(0, d.length >> 1))
      die()
    }
  }
  real.writeFileSync(fd, d, ...a)
  if (mine && killAt === "written") die()
}
fs.fsyncSync = (fd) => {
  real.fsyncSync(fd)
  calls[calls.length] = "fsync"
  if (killAt === "synced") die()
}
fs.renameSync = (a, b) => {
  calls[calls.length] = "rename"
  if (killAt === "before-rename") die()
  real.renameSync(a, b)
  if (killAt === "after-rename") die()
}
syncBuiltinESMExports()
const { writeOwnedState } = await import(process.env.RPC_AUTH_URL)
if (loop) {
  for (let i = 0; i < loop.n; i++) writeOwnedState(file, loop.texts[i % loop.texts.length])
  process.stdout.write(JSON.stringify({ ok: true }))
} else {
  let out
  try {
    writeOwnedState(file, text)
    out = { ok: true }
  } catch (e) {
    out = { ok: false, code: e?.code ?? null, message: String(e?.message).slice(0, 200) }
  }
  process.stdout.write(JSON.stringify({ ...out, calls }))
}
`

/** [goal 168e CI] The child's program, a file of CHILD_DIR (never an `-e` argument). */
const CHILD_FILE = join(CHILD_DIR, "child.mjs")
writeFileSync(CHILD_FILE, CHILD, { mode: 0o600 })

/** [goal 168e CI] The child's environment: HOME, the module's URL and its case's file; nothing inherited. */
const childEnv = (home, c) => ({ HOME: home, RPC_AUTH_URL, STATE_CASE_FILE: caseFile(c) })

/** Runs the child; `blocks`: a file-size limit (512-byte blocks, `ulimit -f`), as a full disk. */
function runChild(s, { text, killAt = null, blocks = null }) {
  const vars = childEnv(s.home, { file: s.file, text, killAt })
  let r
  if (blocks === null) {
    const c = childCall([CHILD_FILE], vars)
    r = spawnSync(process.execPath, c.argv, { env: c.vars, encoding: "utf8" })
  } else {
    // [verify run 1: CodeQL js/shell-command-injection-from-environment] a constant command: the limit, node's path and
    // the child's program file reach the shell as environment variables, never in its text
    const c = childCall(["-c", 'ulimit -f "$FSIZE_BLOCKS" && exec "$NODE_BIN" "$CHILD_FILE"'], { ...vars, FSIZE_BLOCKS: String(blocks), NODE_BIN: process.execPath, CHILD_FILE })
    r = spawnSync("/bin/sh", c.argv, { env: c.vars, encoding: "utf8" })
  }
  let out = null
  try {
    out = JSON.parse(r.stdout)
  } catch {
    out = null
  }
  return { signal: r.signal, status: r.status, out, stderr: r.stderr }
}

/** What a reader gets: the text, or the refusal's message. */
function read(file) {
  try {
    return readOwnedState(file)
  } catch (e) {
    return `refused: ${e.message}`
  }
}

describe("[168d R3-3] a state file is written to a temporary file and renamed over, never truncated in place", () => {
  test("A1: a crash halfway through the write: the state file still reads the old text, whole; the next process writes", () => {
    const s = stateFile()
    const r = runChild(s, { text: NEW, killAt: "half" })
    assert.equal(r.signal, "SIGKILL", `control: the process died halfway through the write (${r.stderr})`)
    const got = read(s.file)
    assert.equal(got.length, OLD.length, `the state file is ${got.length} characters after the crash (the old text: ${OLD.length})`)
    assert.equal(got, OLD)
    const next = runChild(s, { text: NEW })
    assert.equal(next.out?.ok, true, `the next process's write: ${JSON.stringify(next.out)}`)
    assert.equal(read(s.file), NEW)
    assert.equal(existsSync(TMP(s.file)), false, "no temporary file left")
  })

  for (const [killAt, expected] of [["open", "old"], ["written", "old"], ["synced", "old"], ["before-rename", "old"], ["after-rename", "new"]]) {
    test(`A2: a crash at '${killAt}': the ${expected} text, whole; the next process writes, no temporary file left`, () => {
      const s = stateFile()
      const r = runChild(s, { text: NEW, killAt })
      assert.equal(r.signal, "SIGKILL", `control: the process died at '${killAt}' (${r.status} ${JSON.stringify(r.out)})`)
      assert.equal(read(s.file), expected === "old" ? OLD : NEW)
      const third = JSON.stringify({ v: "third", pad: "t".repeat(10_000) })
      const next = runChild(s, { text: third })
      assert.equal(next.out?.ok, true, `the next process's write: ${JSON.stringify(next.out)}`)
      assert.equal(read(s.file), third)
      assert.equal(existsSync(TMP(s.file)), false, "no temporary file left")
    })
  }

  test("A3: the steps in order: the temporary file opened, written, flushed, renamed over; the state file never truncated", () => {
    const s = stateFile()
    const r = runChild(s, { text: NEW })
    assert.equal(r.out?.ok, true, JSON.stringify(r.out))
    assert.deepEqual(r.out.calls.slice(0, 4), ["open-tmp", "write", "fsync", "rename"])
    assert.equal(r.out.calls.includes("truncate"), false, "never truncated in place")
    assert.equal(read(s.file), NEW)
    assert.equal(lstatSync(s.file).mode & 0o777, 0o600)
  })

  test("A4: a full disk (a file-size limit: EFBIG): the write fails, the old text whole, no temporary file left", () => {
    const s = stateFile()
    const r = runChild(s, { text: NEW, blocks: 16 }) // 8 KB: the old text (64 KB) fits no longer, the new (96 KB) neither
    assert.equal(r.out?.ok, false, `control: the write failed (${JSON.stringify(r.out)})`)
    assert.equal(r.out.code, "EFBIG")
    assert.equal(read(s.file), OLD)
    assert.equal(existsSync(TMP(s.file)), false, "no temporary file left")
    const none = stateFile(null)
    const r2 = runChild(none, { text: NEW, blocks: 16 })
    assert.equal(r2.out?.ok, false)
    assert.equal(existsSync(none.file), false, "no state file appears")
    assert.equal(existsSync(TMP(none.file)), false, "no temporary file left")
  })

  test("A5: a reader in another process, during 300 writes: never an empty or half-written file", async () => {
    const s = stateFile()
    const A = JSON.stringify({ v: "A", pad: "a".repeat(200_000) })
    const B = JSON.stringify({ v: "B", pad: "b".repeat(150_000) })
    const c = childCall([CHILD_FILE], childEnv(s.home, { file: s.file, text: null, killAt: null, loop: { n: 300, texts: [A, B] } }))
    const child = spawn(process.execPath, c.argv, { env: c.vars, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    child.stdout.on("data", (d) => (stdout += d))
    let exited = false
    const done = new Promise((resolve) => child.on("exit", (code) => ((exited = true), resolve(code))))
    const seen = { old: 0, A: 0, B: 0, refused: 0, bad: [] }
    while (!exited) {
      const got = read(s.file)
      if (got === OLD) seen.old++
      else if (got === A) seen.A++
      else if (got === B) seen.B++
      else if (got.startsWith("refused: ")) seen.refused++
      else seen.bad[seen.bad.length] = got.length
      await new Promise((r) => setImmediate(r))
    }
    assert.equal(await done, 0, `the writer exited 0 (${stdout})`)
    assert.ok(seen.A > 0 && seen.B > 0, `control: the reader read during the writes (${JSON.stringify({ ...seen, bad: seen.bad.length })})`)
    assert.deepEqual(seen.bad, [], `reads that were neither text, whole (their lengths): ${JSON.stringify({ ...seen, bad: seen.bad.length })}`)
    console.log(`# [168d R3-3 A5] reads during 300 writes: ${JSON.stringify({ ...seen, bad: seen.bad.length })}`)
  })

  test("A6: a crash's leftover at the temporary name is removed by the next write; a link there is removed, never followed; a directory refuses", () => {
    const s = stateFile()
    writeFileSync(TMP(s.file), "half a te", { mode: 0o600 })
    writeOwnedState(s.file, NEW)
    assert.equal(read(s.file), NEW)
    assert.equal(existsSync(TMP(s.file)), false, "the leftover was removed")

    const elsewhere = mkdtempSync(join(tmpdir(), "keeper-elsewhere-"))
    temps.push(elsewhere)
    const planted = join(elsewhere, "planted.json")
    writeFileSync(planted, "planted")
    symlinkSync(planted, TMP(s.file))
    writeOwnedState(s.file, OLD)
    assert.equal(read(s.file), OLD)
    assert.equal(readFileSync(planted, "utf8"), "planted", "the link's target untouched")
    assert.equal(existsSync(TMP(s.file)), false)

    mkdirSync(TMP(s.file))
    assert.throws(() => writeOwnedState(s.file, NEW), /temporary name is a directory/)
    assert.equal(read(s.file), OLD, "the old text whole")
  })

  test("A7: the folder replaced after the temporary file is opened, that file moved into the new one: refused, nothing renamed", () => {
    const s = stateFile()
    const fresh = JSON.stringify({ v: "fresh" })
    assert.throws(
      () =>
        writeOwnedState(s.file, NEW, {
          afterOpen: () => {
            renameSync(s.dir, `${s.dir}.old`)
            mkdirSync(s.dir, { mode: 0o700 })
            writeFileSync(s.file, fresh, { mode: 0o600 })
            renameSync(TMP(join(`${s.dir}.old`, "pending-leg-alerts-8453.json")), TMP(s.file)) // the same inode, in the new folder
          },
        }),
      /state directory changed/,
    )
    assert.equal(readFileSync(s.file, "utf8"), fresh, "the new folder's file untouched")
    assert.equal(readFileSync(join(`${s.dir}.old`, "pending-leg-alerts-8453.json"), "utf8"), OLD, "the old folder's file untouched")
  })

  test("A9: the temporary file swapped after it is opened: refused, the state file whole, the other file at that name never removed", () => {
    const s = stateFile()
    const other = JSON.stringify({ v: "other" })
    const away = `${TMP(s.file)}.moved`
    assert.throws(
      () =>
        writeOwnedState(s.file, NEW, {
          afterOpen: () => {
            renameSync(TMP(s.file), away) // the opened file, moved away (its descriptor still writes it)
            writeFileSync(TMP(s.file), other, { mode: 0o600 }) // another file at its name, ours by owner and mode
          },
        }),
      /state file changed while it was written/,
    )
    assert.equal(read(s.file), OLD, "nothing renamed over the state file (Q10: the identity re-check)")
    assert.equal(existsSync(TMP(s.file)), true, "the other file at the temporary name is not removed (Q11: the clean-up by inode)")
    assert.equal(readFileSync(TMP(s.file), "utf8"), other, "and it is whole")
    assert.equal(readFileSync(away, "utf8"), NEW, "control: the descriptor wrote the file it opened, moved away")
    // the next write removes the leftover at the temporary name (A6) and lands
    writeOwnedState(s.file, NEW)
    assert.equal(read(s.file), NEW)
  })

  test("A8: no argument or environment value over 4096 bytes reaches a child: the check refuses one (A5's old case), passes this file's", () => {
    const A = JSON.stringify({ v: "A", pad: "a".repeat(200_000) })
    const B = JSON.stringify({ v: "B", pad: "b".repeat(150_000) })
    // negative controls: A5's case as dc887eba gave it (an environment value), the program as an `-e` argument, one byte over
    assert.throws(() => childCall([CHILD_FILE], { STATE_CASE: JSON.stringify({ loop: { n: 300, texts: [A, B] } }) }), /environment value STATE_CASE is 350\d{3} bytes/)
    assert.throws(() => childCall(["--input-type=module", "-e", CHILD.repeat(3)], {}), /argument 2 is \d+ bytes/)
    assert.throws(() => childCall([], { X: "x".repeat(CHILD_VALUE_MAX_BYTES - 1) }), /environment value X is 4097 bytes/)
    assert.doesNotThrow(() => childCall([], { X: "x".repeat(CHILD_VALUE_MAX_BYTES - 2) }), "4096 bytes: passed")
    // this file's: A5's case through its file
    const s = stateFile(null)
    const big = childEnv(s.home, { file: s.file, text: null, killAt: null, loop: { n: 300, texts: [A, B] } })
    assert.doesNotThrow(() => childCall([CHILD_FILE], big))
    assert.ok(readFileSync(big.STATE_CASE_FILE, "utf8").length > 350_000, "control: the case reaches the child through its file, whole")
  })
})
