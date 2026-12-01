// The three things the audit found leaking, pinned so they cannot come back:
// the shared token in the pairing request, a peer writing a unit kind this
// machine turned off, and the token in the console/log. The pairing route's
// brute-force cooldown is checked against a real listener, not a mock.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const silent = { info() {}, warn() {}, error() {}, redact() {} }
const SHARED = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718' // 48 hex, as newToken()
const PEER_KEY = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa9988'
const { SyncEngine } = await import('../lib/sync.js')
const { pairingText, fingerprintOf } = await import('../lib/config.js')
const { startServer, stopServer } = await import('../lib/http.js')
const { createLog } = await import('../lib/log.js')

/** A real instance for its methods, with everything it would touch stubbed out. */
function engineOf(overrides) {
  return Object.assign(new SyncEngine(null), { log: silent, ...overrides })
}

// --- P0-1: the pairing request may not carry the shared token -----------------
{
  const calls = []
  const engine = engineOf({
    config: { self: 'here', token: SHARED, listen: { port: 4400 }, pairing: { mode: 'code', code: '424242' } },
    nodeId: 'node-aaaabbbb',
    request: async (peer, route, options) => {
      calls.push({ peer, route, body: JSON.parse(options.body), text: options.body })
      return { ok: true, peer: { id: 'peer-b', name: 'b', grant: PEER_KEY } }
    },
    upsertPeer: async () => {},
    tick: () => {},
  })
  await SyncEngine.prototype.pairWith.call(engine, {
    id: 'node-bbbbcccc',
    name: 'b',
    address: '10.0.0.2',
    httpPort: 4401,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].route, '/v1/pair')
  const body = calls[0].body
  assert.equal(body.token, undefined, 'the shared token must not travel in the pairing request')
  assert.ok(!calls[0].text.includes(SHARED), 'no form of the shared token in the wire body')
  assert.equal(body.id, 'node-aaaabbbb')
  assert.match(body.grant, /^[0-9a-f]{48}$/)
  assert.equal(body.code, '424242')
}

// --- P1: the code is compared for equality, but not with `===` ---------------
{
  const refused = []
  const engine = engineOf({
    config: {
      self: 'here',
      token: SHARED,
      listen: { port: 4400 },
      peers: [],
      pairing: { enabled: true, mode: 'code', code: '123456', trustFirstOnly: true },
    },
    log: { ...silent, warn: (line) => refused.push(line) },
    upsertPeer: async () => {},
  })
  const base = { id: 'node-bbbbcccc', name: 'b', grant: PEER_KEY, httpPort: 4402 }
  // The old protocol's only credential was the shared token; it is not one now.
  const legacy = await SyncEngine.prototype.pairRequest.call(
    engine,
    { id: 'legacy', token: SHARED, httpPort: 4402, code: '123456' },
    '10.0.0.2',
  )
  assert.equal(legacy.ok, false)
  assert.equal(legacy.reason, 'invalid', 'a shared token is not a pairing credential any more')
  // A code of the wrong length must be refused, not throw: hashing first is what
  // keeps the comparison constant time and length-agnostic.
  for (const code of ['12345', '1234567', '', undefined]) {
    const answer = await SyncEngine.prototype.pairRequest.call(engine, { ...base, code }, '10.0.0.2')
    assert.equal(answer.ok, false, `code ${String(code)} must not pair`)
    assert.equal(answer.reason, 'code-mismatch')
  }
  // Same address as a configured peer is not a way past the code.
  engine.config.peers = [{ id: 'old-peer', url: 'http://10.0.0.9:4400', token: 'old' }]
  const byAddress = await SyncEngine.prototype.pairRequest.call(
    engine,
    { ...base, id: 'spoofed-id', code: 'nope' },
    '10.0.0.9',
  )
  assert.equal(byAddress.ok, false, 'a listed address must not skip the pairing code')
  // The right code pairs, and the answer carries only a per-peer key.
  const answer = await SyncEngine.prototype.pairRequest.call(engine, { ...base, code: '123456' }, '10.0.0.2')
  assert.equal(answer.ok, true)
  assert.match(answer.peer.grant, /^[0-9a-f]{48}$/)
  assert.equal(answer.peer.token, undefined, 'the shared token is never handed out by /v1/pair')
  assert.ok(!JSON.stringify(answer).includes(SHARED))
}

// --- P0-2: a disabled `sync.*` switch refuses the write, whatever the peer ----
{
  const offline = { patch: false, credentials: false, presets: false, projects: false }
  const engine = engineOf({ applying: false, config: { sync: offline } })
  const units = [
    { id: 'patch', text: 'x: 1\n' },
    { id: 'cred:openai', text: 'sk-not-a-real-key' },
    { id: 'preset:helper.md', text: '# helper\n' },
    { id: 'proj:demo:src/a.js', text: 'console.log(1)\n' },
  ]
  for (const unit of units) {
    const answer = await SyncEngine.prototype.receive.call(engine, { from: 'peer-b', unit })
    assert.equal(answer.ok, false, `${unit.id} must be refused while its switch is off`)
    assert.equal(answer.reason, 'unit-kind-disabled')
  }
  // The gate reads the switch by kind: patch on, credentials still off.
  const half = engineOf({ applying: false, config: { sync: { ...offline, patch: true } } })
  const stillOff = await SyncEngine.prototype.receive.call(half, { from: 'peer-b', unit: units[1] })
  assert.equal(stillOff.reason, 'unit-kind-disabled', 'enabling patch must not enable credentials')
  const unknown = await SyncEngine.prototype.receive.call(engine, {
    from: 'peer-b',
    unit: { id: 'bundle:whatever', text: 'x' },
  })
  assert.equal(unknown.reason, 'unknown-unit')
}

// --- P0-3: the token never reaches the console log file ----------------------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-sync-security-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const log = createLog('security-test')
    log.redact(SHARED, PEER_KEY)
    log.info(`boot token=${SHARED}`)
    log.warn(`peer key ${PEER_KEY}`)
    const text = fs.readFileSync(path.join(home, 'peer-sync', 'sync.log'), 'utf8')
    assert.ok(!text.includes(SHARED), 'shared token must be scrubbed from the log')
    assert.ok(!text.includes(PEER_KEY), 'per-peer key must be scrubbed from the log')
    assert.ok(text.includes('[redacted]'), 'the line is kept, the credential is not')
    // The pairing block prints a fingerprint, never the value.
    const block = pairingText({
      self: 'here',
      listen: { host: 'auto', port: 4399 },
      token: SHARED,
    })
    assert.ok(!block.includes(SHARED), 'pairingText must not print the shared token')
    assert.ok(block.includes(fingerprintOf(SHARED)), 'the fingerprint stays useful for support')
    assert.match(fingerprintOf(SHARED), /^[0-9a-f]{8}$/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
}

// --- P1: /v1/pair counts failures per source and cools down ------------------
{
  const peer = { id: 'here', name: 'here', grant: PEER_KEY, httpPort: 4400 }
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    token: SHARED,
    self: 'here',
    pair: async (body) =>
      body && body.code === '123456'
        ? { ok: true, peer }
        : { ok: false, reason: 'code-mismatch' },
    log: silent,
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const attempt = async (code) => {
    const res = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'node-bbbbcccc', grant: PEER_KEY, httpPort: 4402, code }),
    })
    return { status: res.status, body: await res.json() }
  }
  try {
    for (let i = 0; i < 4; i += 1) assert.equal((await attempt('000000')).status, 403)
    // A success clears the count: the operator who mistyped four times still gets in.
    assert.equal((await attempt('123456')).status, 200)
    for (let i = 0; i < 5; i += 1) assert.equal((await attempt('000000')).status, 403)
    const locked = await attempt('123456')
    assert.equal(locked.status, 429, 'the sixth consecutive failure must lock the source')
    assert.equal(locked.body.reason, 'rate-limited')
    assert.ok(locked.body.retryAfterMs > 0)
  } finally {
    await stopServer(server)
  }
}

console.log('security: pairing, receive gate, log redaction and pair cooldown OK')
