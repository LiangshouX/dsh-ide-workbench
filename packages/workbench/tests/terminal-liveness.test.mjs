/**
 * Terminal liveness: the green dot means the PTY can take input again.
 *
 * Covers the input path end to end:
 *   - a write that never settles raises input-stalled after 5 s and releases
 *     the queue, a rejected write is reported instead of swallowed;
 *   - frames sent while the host is still awaiting settings/spawn are queued
 *     and replayed in order once the session is bound;
 *   - instanceId scopes persistent PTY reuse;
 *   - the client notices a dead connection after 25 s without any frame,
 *     reconnects with the same clientId, buffers input and reports the
 *     statuses reconnecting -> connecting -> running;
 *   - an error is an overlay above the terminal host, never a replacement
 *     that detaches xterm from the DOM.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { apply, createPtyWriter } from '../src/index.js'
import { shellCandidates } from '../src/host/workspace.js'
import { loadTerminalModule } from './terminal-support.mjs'
import { WorkbenchStore } from '../src/client/store.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await loadTerminalModule()
const stylesSource = await readFile(join(root, 'src/client/styles.js'), 'utf8')

const realSetTimeout = globalThis.setTimeout

async function waitFor(predicate, attempts = 300) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => realSetTimeout(resolve, 10))
  }
  throw new Error('the condition did not hold in time')
}

async function waitImmediate(predicate, attempts = 800) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('the condition did not hold in time (immediate)')
}

/* ── the host: a real socket against the real attachTerminal ─────────────── */

function createTerminalHandle() {
  const output = new EventEmitter()
  output.setEncoding = () => {}
  let finish
  const done = new Promise(resolve => { finish = resolve })
  return {
    output,
    done,
    writes: [],
    resizes: [],
    signals: [],
    terminated: false,
    write(data) { this.writes.push(data); return Promise.resolve() },
    resize(cols, rows) { this.resizes.push([cols, rows]); return Promise.resolve() },
    signalForeground(signal) { this.signals.push(signal); return Promise.resolve() },
    terminate() { this.terminated = true; return Promise.resolve() },
    finish(exitCode = 0, signal = null) { finish({ exitCode, signal }) },
  }
}

async function openHost(t, options = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-live-profile-'))
  const workspace = await mkdtemp(join(tmpdir(), 'iwb-live-work-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await mkdir(join(profile, 'ide-workbench'), { recursive: true })
  await writeFile(
    join(profile, 'ide-workbench', 'settings.json'),
    JSON.stringify({ version: 4, terminal: options.terminal ?? {} }),
    'utf8',
  )
  process.env.DSH_PROFILE_DIR = profile

  const handles = []
  const warnings = []
  const routes = []
  const upgrades = []
  const disposers = []
  const services = new Map()
  let spawnCount = 0
  let spawnStartedResolve
  const spawnStarted = new Promise(resolve => { spawnStartedResolve = resolve })
  const gate = options.gate ?? null
  const ctx = {
    logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} },
    get: (service) => services.get(service),
    provide(service, value) { services.set(service, value); return () => services.delete(service) },
    effect(execute) {
      const result = execute()
      if (typeof result === 'function') disposers.push(result)
      return () => {}
    },
    subprocess: {
      spawnTerminal: async () => {
        spawnCount += 1
        spawnStartedResolve()
        if (gate !== null) await gate
        const handle = createTerminalHandle()
        handles.push(handle)
        return handle
      },
    },
    connection: { requestRejection: () => undefined },
    workspaceRegistry: { list: () => [], create: async () => ({ id: 'x', path: workspace, title: 'x' }) },
    webServer: {
      register(spec) { routes.push(spec); return () => {} },
      registerUpgrade(spec) { upgrades.push(spec); return () => {} },
    },
  }
  t.after(() => { for (const dispose of disposers) dispose() })
  apply(ctx)

  const server = createServer()
  server.on('upgrade', (req, socket, head) => { upgrades[0].handler(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const port = server.address().port

  const connect = (params = {}) => {
    const query = new URLSearchParams({ root: workspace, ...params })
    const frames = []
    const client = new WebSocket(`ws://127.0.0.1:${port}/ide-workbench/ws/terminal?${query}`)
    client.on('message', (data) => frames.push(JSON.parse(String(data))))
    t.after(() => { try { client.close() } catch { /* closed */ } })
    return { client, frames }
  }

  return {
    workspace,
    handles,
    warnings,
    get spawnCount() { return spawnCount },
    spawnStarted,
    connect,
    setGate: null,
  }
}

function requireShell(t) {
  if (shellCandidates().length === 0) {
    t.skip('this machine has no shell the plugin can start')
    return false
  }
  return true
}

test('a stalled PTY write raises input-stalled after 5 s and does not block later input', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const { client, frames } = host.connect()
  await once(client, 'open')
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]

  // The first write never settles (ConPTY pipe stuck / handle gone).
  handle.write = function write(data) { this.writes.push(data); return new Promise(() => {}) }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    client.send(JSON.stringify({ type: 'input', data: 'a' }))
    await waitImmediate(() => handle.writes.length === 1)
    t.mock.timers.tick(4999)
    assert.equal(frames.some(frame => frame.type === 'input-stalled'), false, 'not stalled before the deadline')
    t.mock.timers.tick(1)
    await waitImmediate(() => frames.some(frame => frame.type === 'input-stalled'))
    assert.ok(host.warnings.some(line => /stalled/i.test(line)), 'the stall is logged')

    // A later write starts fresh instead of queueing behind the hung promise.
    handle.write = function write(data) { this.writes.push(data); return Promise.resolve() }
    client.send(JSON.stringify({ type: 'input', data: 'b' }))
    await waitImmediate(() => handle.writes.includes('b'))
    assert.deepEqual(handle.writes, ['a', 'b'], 'the earlier hung write does not block the next one')
  } finally {
    t.mock.timers.reset()
  }
})

test('a rejected PTY write is reported as an error frame, not swallowed', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const { client, frames } = host.connect()
  await once(client, 'open')
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]
  handle.write = function write(data) { this.writes.push(data); return Promise.reject(new Error('broken pipe')) }

  client.send(JSON.stringify({ type: 'input', data: 'x' }))
  await waitFor(() => frames.some(frame => frame.type === 'error'))
  const error = frames.find(frame => frame.type === 'error')
  assert.match(error.message, /broken pipe/)
  assert.ok(host.warnings.some(line => /write failed/i.test(line)), 'the failure is logged')
})

test('frames sent while the host awaits settings/spawn are replayed in order once bound', async (t) => {
  if (!requireShell(t)) return
  let release
  const gate = new Promise(resolve => { release = resolve })
  const host = await openHost(t, { gate })
  const { client, frames } = host.connect()
  await once(client, 'open')
  // Wait until attachTerminal is parked inside spawnTerminal (past settings.get).
  await host.spawnStarted

  client.send(JSON.stringify({ type: 'input', data: 'echo hi\r' }))
  client.send(JSON.stringify({ type: 'resize', cols: 111, rows: 33 }))
  client.send(JSON.stringify({ type: 'input', data: 'next' }))
  client.send(JSON.stringify({ type: 'ping', t: 4242 }))
  await new Promise(resolve => realSetTimeout(resolve, 80))
  assert.equal(host.handles.length, 0, 'the session is still not bound')

  release()
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]
  await waitFor(() => handle.writes.length === 2)
  assert.deepEqual(handle.writes, ['echo hi\r', 'next'], 'the queued inputs arrived in order')
  await waitFor(() => handle.resizes.some(([cols, rows]) => cols === 111 && rows === 33))
  const resizeIndex = handle.resizes.findIndex(([cols, rows]) => cols === 111 && rows === 33)
  assert.ok(resizeIndex >= 0, 'the queued resize reached the PTY')
  await waitFor(() => frames.some(frame => frame.type === 'pong' && frame.t === 4242))
  assert.ok(frames.some(frame => frame.type === 'pong' && frame.t === 4242), 'application heartbeat is answered')
})

test('persistent terminals reuse the PTY only for the same instanceId', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const clientId = `${host.workspace}::inst-A::term-1`
  const params = { clientId, instanceId: 'inst-A' }

  const first = host.connect(params)
  await once(first.client, 'open')
  await waitFor(() => first.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 1)
  const handle1 = host.handles[0]
  handle1.output.emit('data', 'old output')
  await waitFor(() => first.frames.some(frame => frame.type === 'data' && frame.data.includes('old output')))
  first.client.close()
  await new Promise(resolve => realSetTimeout(resolve, 50))

  // Same clientId + same instanceId: the PTY is reattached and replayed.
  const second = host.connect(params)
  await once(second.client, 'open')
  await waitFor(() => second.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 1, 'the same instance reused the PTY')
  const ready2 = second.frames.find(frame => frame.type === 'ready')
  assert.equal(ready2.resumed, true)
  await waitFor(() => second.frames.some(frame => frame.type === 'data' && frame.data.includes('old output')))
  second.client.close()
  await new Promise(resolve => realSetTimeout(resolve, 50))

  // Same clientId, different instanceId: never reuse the old PTY.
  const third = host.connect({ clientId, instanceId: 'inst-B' })
  await once(third.client, 'open')
  await waitFor(() => third.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 2, 'a new page instance spawned a fresh PTY')
  await waitFor(() => handle1.terminated === true)
  const handle2 = host.handles[1]
  assert.notEqual(handle2, handle1)
  assert.equal(third.frames.find(frame => frame.type === 'ready').resumed, false)
})

/* ── the client: createTerminalConnection against a fake socket + clock ──── */

function createFakeClock(start = 0) {
  let current = start
  let nextId = 0
  const timers = new Map()
  return {
    now: () => current,
    setTimeout(fn, ms = 0) {
      const id = ++nextId
      timers.set(id, { id, due: current + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    tick(ms) {
      const target = current + ms
      for (;;) {
        let next = null
        for (const timer of timers.values()) {
          if (timer.due > target) continue
          if (next === null || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) next = timer
        }
        if (next === null) break
        timers.delete(next.id)
        current = next.due
        next.fn()
      }
      current = target
    },
    pending: () => timers.size,
  }
}

function createFakeWebSocket() {
  const sockets = []
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.listeners = new Map()
      this.sent = []
      this.closed = false
      sockets.push(this)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    emit(type, event = {}) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
    }
    open() {
      this.readyState = 1
      this.emit('open')
    }
    message(frame) {
      this.emit('message', { data: JSON.stringify(frame) })
    }
    send(text) {
      if (this.readyState !== 1) throw new Error('socket is not open')
      this.sent.push(JSON.parse(text))
    }
    close() {
      if (this.closed) return
      this.closed = true
      this.readyState = 3
      this.emit('close')
    }
    serverClose() { this.close() }
  }
  return { FakeWebSocket, sockets }
}

function createClientConnection(overrides = {}) {
  const clock = createFakeClock()
  const { FakeWebSocket, sockets } = createFakeWebSocket()
  const statuses = []
  const frames = []
  const notices = []
  const urls = []
  const clientId = overrides.clientId ?? 'C:\\work\\demo::inst-1::term-1'
  const connection = mod.createTerminalConnection({
    createUrl: () => {
      const url = `ws://localhost/ide-workbench/ws/terminal?clientId=${encodeURIComponent(clientId)}`
      urls.push(url)
      return url
    },
    WebSocketImpl: FakeWebSocket,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    onStatus: (status) => statuses.push(status),
    onFrame: (frame) => frames.push(frame),
    onNotice: (line) => notices.push(line),
    ...overrides.options,
  })
  return { connection, clock, sockets, statuses, frames, notices, urls, clientId }
}

const READY = { type: 'ready', info: { id: 'pty-1', cwd: 'C:\\work\\demo', shell: { id: 'pwsh', label: 'PowerShell' } } }

test('25 s without any frame closes the socket and reconnects with the same clientId', () => {
  const { connection, clock, sockets, statuses, urls, clientId } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  assert.deepEqual(statuses, ['connecting'], 'open means connecting, not running yet')
  first.message(READY)
  assert.deepEqual(statuses, ['connecting', 'running'], 'only ready makes it running')

  // Frames keep the connection alive: after a pong the deadline is re-armed.
  clock.tick(20_000)
  first.message({ type: 'pong', t: 1 })
  clock.tick(20_000)
  assert.equal(first.closed, false, 'a frame inside the window keeps the socket alive')

  // Now 25 s pass with no frame at all (not even a pong).
  clock.tick(5000)
  assert.equal(first.closed, true, 'the dead socket is closed')
  assert.equal(statuses.at(-1), 'reconnecting')
  assert.equal(urls.length, 1)

  clock.tick(500)
  assert.equal(sockets.length, 2, 'the first backoff step (0.5 s) opens a new socket')
  const second = sockets[1]
  assert.equal(second.url, first.url, 'the reconnect keeps the same clientId')
  assert.ok(second.url.includes(encodeURIComponent(clientId)))
  second.open()
  assert.equal(statuses.at(-1), 'connecting')
  second.message(READY)
  assert.equal(statuses.at(-1), 'running')
  assert.deepEqual(statuses.slice(-3), ['reconnecting', 'connecting', 'running'])
  connection.stop()
})

test('input typed while reconnecting is buffered, flushed on ready, and never silently dropped', () => {
  const { connection, clock, sockets, notices } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  clock.tick(25_000) // dead -> reconnecting
  assert.equal(connection.status(), 'reconnecting')

  assert.equal(connection.sendInput('ab'), false, 'offline input is buffered, not sent')
  assert.equal(connection.sendInput('c'), false)
  assert.equal(connection.pendingInputBytes(), 3)
  clock.tick(500)
  const second = sockets[1]
  second.open()
  assert.deepEqual(second.sent.filter(frame => frame.type === 'input'), [], 'buffered input waits for ready')
  second.message(READY)
  assert.deepEqual(
    second.sent.filter(frame => frame.type === 'input').map(frame => frame.data),
    ['ab', 'c'],
    'the buffered input reaches the shell in order after ready',
  )
  assert.equal(connection.pendingInputBytes(), 0)

  // Overflow: the buffer is capped at 4 KiB and the user is told.
  clock.tick(25_000)
  const big = 'x'.repeat(mod.TERMINAL_INPUT_BUFFER_BYTES)
  connection.sendInput(big)
  connection.sendInput('y')
  assert.equal(connection.pendingInputBytes(), mod.TERMINAL_INPUT_BUFFER_BYTES)
  assert.ok(notices.some(line => /dropped/i.test(line)), 'dropping input prints a grey notice')
  assert.ok(notices.every(line => line.includes('\x1b[90m')))
  clock.tick(500)
  sockets[2].open()
  sockets[2].message(READY)
  const sent = sockets[2].sent.filter(frame => frame.type === 'input').map(frame => frame.data)
  assert.deepEqual(sent, [big], 'the overflowing chunk is dropped, the buffer is kept')
  connection.stop()
})

test('input-stalled marks the session degraded and tells the user how to reconnect', () => {
  const { connection, sockets, statuses, notices } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  first.message({ type: 'input-stalled' })
  assert.equal(connection.status(), 'degraded')
  assert.equal(statuses.at(-1), 'degraded')
  assert.ok(notices.some(line => /Reconnect/.test(line)), 'the notice names the Reconnect action')
  assert.equal(mod.terminalDotClass('degraded'), 'iwb-term-dot iwb-reconnecting')
  assert.equal(mod.terminalDotClass('reconnecting'), 'iwb-term-dot iwb-reconnecting')
  assert.equal(mod.terminalDotClass('connecting'), 'iwb-term-dot iwb-reconnecting')
  assert.equal(mod.terminalDotClass('running'), 'iwb-term-dot')
  assert.equal(mod.terminalDotClass('exited'), 'iwb-term-dot iwb-exited')
  // A second stall in the same episode does not spam the terminal.
  first.message({ type: 'input-stalled' })
  assert.equal(notices.length, 1)
  connection.stop()
})

test('the manual reconnect closes the current socket and comes back with the same clientId', () => {
  const { connection, clock, sockets, statuses } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  connection.reconnect()
  assert.equal(first.closed, true)
  assert.equal(statuses.at(-1), 'reconnecting')
  clock.tick(0)
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].url, first.url)
  sockets[1].open()
  sockets[1].message(READY)
  assert.deepEqual(statuses.slice(-3), ['reconnecting', 'connecting', 'running'])
  connection.stop()
})

test('an exit is final and does not trigger a reconnect', () => {
  const { connection, clock, sockets, statuses } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  first.message({ type: 'exit', exitCode: 0, signal: null })
  assert.equal(connection.status(), 'exited')
  first.serverClose()
  clock.tick(60_000)
  assert.equal(sockets.length, 1, 'no reconnect after the shell exited')
  assert.equal(statuses.at(-1), 'exited')
  connection.stop()
})

test('the reconnect backoff caps at 8 s and stops after six attempts', () => {
  const { connection, clock, sockets, statuses } = createClientConnection()
  connection.start()
  // Every socket fails right after it opens (never ready).
  const fail = (socket) => {
    socket.open()
    socket.serverClose()
  }
  clock.tick(0)
  fail(sockets[0])
  // First close schedules reconnect; the backoff delays are 500, 1s, 2s, 4s, 8s, 8s.
  const delays = mod.TERMINAL_RECONNECT_DELAYS
  assert.deepEqual([...delays], [500, 1000, 2000, 4000, 8000, 8000])
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    const before = sockets.length
    clock.tick(delays[attempt] - 1)
    assert.equal(sockets.length, before, `attempt ${attempt + 1} waits ${delays[attempt]} ms`)
    clock.tick(1)
    assert.equal(sockets.length, before + 1)
    fail(sockets[sockets.length - 1])
  }
  clock.tick(30_000)
  assert.equal(sockets.length, 1 + delays.length, 'no seventh attempt')
  assert.equal(statuses.at(-1), 'failed')
  connection.stop()
})

/* ── instanceId, clientId and the DOM contract ──────────────────────────── */

test('every store gets its own instanceId and the clientId carries it', () => {
  const ctx = { locale: { subscribe: () => () => {} } }
  const first = new WorkbenchStore(ctx, key => key)
  const second = new WorkbenchStore(ctx, key => key)
  try {
    assert.equal(typeof first.instanceId, 'string')
    assert.ok(first.instanceId.length >= 8)
    assert.notEqual(first.instanceId, second.instanceId, 'a new page (store) has a new instance id')
    assert.equal(first.instanceId, first.instanceId, 'the id is stable within one store')
    const id = mod.terminalClientId('C:\\work\\demo', first.instanceId, 'term-1')
    assert.equal(id, `C:\\work\\demo::${first.instanceId}::term-1`)
    assert.notEqual(id, mod.terminalClientId('C:\\work\\demo', second.instanceId, 'term-1'))
    assert.ok(id.endsWith('::term-1'), 'the same session key survives across DSH sessions of this store')
  } finally {
    first.persist.cancel()
    second.persist.cancel()
  }
})

test('an error is an overlay above the terminal host, which stays in the DOM', () => {
  const t = key => key
  const withError = renderToStaticMarkup(React.createElement(mod.TerminalPane, {
    t,
    active: true,
    hostRef: { current: null },
    error: 'boom',
    onReconnect: () => {},
    findBar: null,
  }))
  assert.match(withError, /class="iwb-term-host"/, 'the xterm host stays mounted while the error is shown')
  assert.match(withError, /class="iwb-term-error-overlay"/)
  assert.match(withError, /iwb-term-reconnect/)
  assert.match(withError, /terminal\.reconnect/, 'the overlay offers a Reconnect action')
  assert.match(withError, /boom/)

  const withoutError = renderToStaticMarkup(React.createElement(mod.TerminalPane, {
    t,
    active: true,
    hostRef: { current: null },
    error: null,
    onReconnect: () => {},
    findBar: null,
  }))
  assert.match(withoutError, /class="iwb-term-host"/)
  assert.doesNotMatch(withoutError, /iwb-term-error-overlay/)
})

test('the stylesheet paints the reconnecting dot yellow and layers the error overlay', () => {
  assert.match(stylesSource, /\.iwb-term-tab \.iwb-term-dot\.iwb-reconnecting \{ background: var\(--iwb-warn\); \}/)
  assert.match(stylesSource, /\.iwb-term-error-overlay \{[^}]*position: absolute; inset: 0;/)
})

test('createPtyWriter times out with the injected clock and releases the queue', async () => {
  const clock = createFakeClock()
  const writes = []
  const stalls = []
  const errors = []
  let calls = 0
  const handle = {
    write(data) {
      writes.push(data)
      calls += 1
      // The first write hangs forever, the next one resolves.
      return calls === 1 ? new Promise(() => {}) : Promise.resolve()
    },
  }
  const writer = createPtyWriter(handle, {
    timeoutMs: 5000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onStall: message => stalls.push(message),
    onError: message => errors.push(message),
  })
  const first = writer.write('a')
  const second = writer.write('b')
  let settled = null
  first.then(value => { settled = value })
  // Let the first queued write start and register its deadline.
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(writes, ['a'])
  clock.tick(4999)
  await Promise.resolve()
  assert.equal(settled, null, 'not settled before 5 s')
  clock.tick(1)
  assert.equal(await first, false)
  assert.equal(await second, true)
  assert.deepEqual(writes, ['a', 'b'], 'the hanging write does not block the next one')
  assert.equal(stalls.length, 1)
  assert.match(stalls[0], /stalled/)
  assert.equal(errors.length, 0)
})
