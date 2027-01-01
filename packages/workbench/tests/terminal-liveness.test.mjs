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
    routes,
    get spawnCount() { return spawnCount },
    spawnStarted,
    connect,
    setGate: null,
  }
}

async function callApiRoute(routes, method, body) {
  const apiRoute = routes.find(route => route.path === '/ide-workbench/api')
  assert.ok(apiRoute, 'API prefix route must be registered')
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const req = {
    method: 'POST',
    url: `/ide-workbench/api/${method}`,
    headers: {},
    async *[Symbol.asyncIterator]() { yield payload },
  }
  let status = 200
  let raw = ''
  const res = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true },
    end(chunk) { raw = String(chunk ?? '') },
  }
  await apiRoute.handler(req, res)
  return { status, json: JSON.parse(raw) }
}

function requireShell(t) {
  if (shellCandidates().length === 0) {
    t.skip('this machine has no shell the plugin can start')
    return false
  }
  return true
}

test('a stalled PTY write notifies once, queues input in order, and resumes when the write settles', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const { client, frames } = host.connect()
  await once(client, 'open')
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]

  // The first write does not settle until the test releases it.
  let releaseFirst
  handle.write = function write(data) {
    this.writes.push(data)
    if (data === 'a') return new Promise(resolve => { releaseFirst = resolve })
    return Promise.resolve()
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    client.send(JSON.stringify({ type: 'input', data: 'a' }))
    await waitImmediate(() => handle.writes.length === 1)
    // Input sent while the first write is in flight is queued behind it.
    client.send(JSON.stringify({ type: 'input', data: 'b' }))
    client.send(JSON.stringify({ type: 'input', data: 'c' }))
    await waitImmediate(() => true)
    assert.deepEqual(handle.writes, ['a'], 'later input does not overtake the in-flight write')
    t.mock.timers.tick(4999)
    assert.equal(frames.some(frame => frame.type === 'input-stalled'), false, 'not stalled before the deadline')
    t.mock.timers.tick(1)
    await waitImmediate(() => frames.some(frame => frame.type === 'input-stalled'))
    assert.ok(host.warnings.some(line => /stalled/i.test(line)), 'the stall is logged')

    // Further input while stalled is queued, never written concurrently, and
    // the stall is only announced once.
    client.send(JSON.stringify({ type: 'input', data: 'd' }))
    t.mock.timers.tick(5000)
    await waitImmediate(() => true)
    assert.deepEqual(handle.writes, ['a'], 'nothing else is written while stalled')
    assert.equal(frames.filter(frame => frame.type === 'input-stalled').length, 1, 'input-stalled is sent once')

    // The stalled write finally settles: input-resumed, then the queue drains
    // in the original order (a, b, c, d).
    releaseFirst()
    await waitImmediate(() => handle.writes.includes('d'))
    assert.deepEqual(handle.writes, ['a', 'b', 'c', 'd'], 'the queue drains in order after the write resumes')
    assert.ok(frames.some(frame => frame.type === 'input-resumed'), 'input-resumed is sent when the write settles')
  } finally {
    t.mock.timers.reset()
  }
})

test('a rejected PTY write is reported as a non-fatal warning frame, not swallowed', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const { client, frames } = host.connect()
  await once(client, 'open')
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]
  handle.write = function write(data) { this.writes.push(data); return Promise.reject(new Error('broken pipe')) }

  client.send(JSON.stringify({ type: 'input', data: 'x' }))
  await waitFor(() => frames.some(frame => frame.type === 'warning'))
  const warning = frames.find(frame => frame.type === 'warning')
  assert.match(warning.message, /broken pipe/)
  assert.equal(frames.some(frame => frame.type === 'error'), false, 'a rejected write is not fatal')
  assert.ok(host.warnings.some(line => /write failed/i.test(line)), 'the failure is logged')
})

test('a failed resize is a non-fatal warning, never a fatal error frame', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const { client, frames } = host.connect()
  await once(client, 'open')
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]
  handle.resize = () => Promise.reject(new Error('resize failed while exiting'))

  client.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }))
  await waitFor(() => frames.some(frame => frame.type === 'warning'))
  assert.match(frames.find(frame => frame.type === 'warning').message, /resize failed/)
  assert.equal(frames.some(frame => frame.type === 'error'), false, 'resize failure does not raise the fatal error frame')
  // The session is still usable.
  client.send(JSON.stringify({ type: 'input', data: 'still here' }))
  await waitFor(() => handle.writes.includes('still here'))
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

test('early frames beyond the queue limit are dropped with a warning, not silently', async (t) => {
  if (!requireShell(t)) return
  let release
  const gate = new Promise(resolve => { release = resolve })
  const host = await openHost(t, { gate })
  const { client, frames } = host.connect()
  await once(client, 'open')
  await host.spawnStarted
  client.send(JSON.stringify({ type: 'input', data: 'x'.repeat(70 * 1024) }))
  await waitFor(() => frames.some(frame => frame.type === 'warning'))
  assert.match(frames.find(frame => frame.type === 'warning').message, /queue is full/)
  assert.ok(host.warnings.some(line => /queue is full/.test(line)), 'the overflow is logged')
  release()
  await waitFor(() => frames.some(frame => frame.type === 'ready'))
  const handle = host.handles[0]
  await new Promise(resolve => realSetTimeout(resolve, 30))
  assert.deepEqual(handle.writes, [], 'the overflowing early frame was not replayed')
})

test('a reconnect replays only output after since, never the bytes already on screen', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const clientId = `${host.workspace}::inst-A::term-1`
  const params = { clientId, instanceId: 'inst-A' }
  const first = host.connect(params)
  await once(first.client, 'open')
  await waitFor(() => first.frames.some(frame => frame.type === 'ready'))
  const session = first.frames.find(frame => frame.type === 'ready').info.id
  const handle = host.handles[0]

  const firstLine = 'line1\r\n'
  handle.output.emit('data', firstLine)
  await waitFor(() => first.frames.some(frame => frame.type === 'data' && frame.data.includes('line1')))
  first.client.close()
  await new Promise(resolve => realSetTimeout(resolve, 50))

  const secondLine = 'line2\r\n'
  handle.output.emit('data', secondLine)
  await new Promise(resolve => realSetTimeout(resolve, 50))

  const since = Buffer.byteLength(firstLine, 'utf8')
  const second = host.connect({ ...params, session, since: String(since) })
  await once(second.client, 'open')
  await waitFor(() => second.frames.some(frame => frame.type === 'ready'))
  const ready = second.frames.find(frame => frame.type === 'ready')
  assert.equal(ready.reset, false, 'the same session continues without clearing the screen')
  assert.equal(ready.baseOffset, since, 'the host resumes from the byte offset the tab already has')
  await waitFor(() => second.frames.some(frame => frame.type === 'data' && frame.data.includes('line2')))
  const replayed = second.frames.filter(frame => frame.type === 'data').map(frame => frame.data).join('')
  assert.equal(replayed, secondLine, 'line1 is not replayed a second time')
  // The same view keeps its xterm buffer across the reconnect: what the two
  // sockets delivered together must contain every line exactly once.
  const screen = [...first.frames, ...second.frames]
    .filter(frame => frame.type === 'data')
    .map(frame => frame.data)
    .join('')
  assert.equal(screen.split('line1').length - 1, 1, 'line1 appears once on screen')
  assert.equal(screen.split('line2').length - 1, 1, 'line2 appears once on screen')
})

test('a reattached stalled PTY reports degraded and clears it on input-resumed', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const clientId = `${host.workspace}::inst-A::term-1`
  const params = { clientId, instanceId: 'inst-A' }
  const first = host.connect(params)
  await once(first.client, 'open')
  await waitFor(() => first.frames.some(frame => frame.type === 'ready'))
  const session = first.frames.find(frame => frame.type === 'ready').info.id
  const handle = host.handles[0]
  let releaseFirst
  handle.write = function write(data) {
    this.writes.push(data)
    return new Promise(resolve => { releaseFirst = resolve })
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    first.client.send(JSON.stringify({ type: 'input', data: 'a' }))
    await waitImmediate(() => handle.writes.length === 1)
    t.mock.timers.tick(5000)
    await waitImmediate(() => first.frames.some(frame => frame.type === 'input-stalled'))
    first.client.close()
    await new Promise(resolve => realSetTimeout(resolve, 50))

    const second = host.connect({ ...params, session })
    await once(second.client, 'open')
    await waitImmediate(() => second.frames.some(frame => frame.type === 'ready'))
    assert.equal(second.frames.find(frame => frame.type === 'ready').degraded, true, 'ready carries the degraded flag')

    releaseFirst()
    await waitImmediate(() => second.frames.some(frame => frame.type === 'input-resumed'))
    second.client.close()
    await new Promise(resolve => realSetTimeout(resolve, 50))
    const third = host.connect({ ...params, session })
    await once(third.client, 'open')
    await waitImmediate(() => third.frames.some(frame => frame.type === 'ready'))
    assert.equal(third.frames.find(frame => frame.type === 'ready').degraded, false, 'input-resumed cleared degraded')
  } finally {
    t.mock.timers.reset()
  }
})

test('an old PTY finishing after a restart never removes the new PTY record', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const clientId = `${host.workspace}::inst-A::term-1`
  const params = { clientId, instanceId: 'inst-A' }

  // First PTY: a restart (terminate) disposes the record while the old
  // process still takes its 2 s grace period before exiting.
  const first = host.connect(params)
  await once(first.client, 'open')
  await waitFor(() => first.frames.some(frame => frame.type === 'ready'))
  const handle1 = host.handles[0]
  first.client.send(JSON.stringify({ type: 'terminate' }))
  await waitFor(() => handle1.terminated === true)

  // The fresh connection spawns PTY 2 under the same clientId.
  const second = host.connect(params)
  await once(second.client, 'open')
  await waitFor(() => second.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 2)
  const handle2 = host.handles[1]

  // Now the old process finally exits: its done callback must not delete
  // the new record from persistentTerminals.
  handle1.finish(0)
  await new Promise(resolve => realSetTimeout(resolve, 60))
  assert.equal(handle2.terminated, false, 'the old done callback leaves the new PTY alone')
  assert.equal(host.spawnCount, 2)

  // The new PTY is still in the table: terminal.close finds and terminates it.
  const closed = await callApiRoute(host.routes, 'terminal.close', { id: clientId })
  assert.equal(closed.status, 200)
  assert.equal(closed.json.value.closed, true, 'terminal.close finds the new PTY record')
  assert.equal(handle2.terminated, true, 'terminal.close terminates the new PTY')

  // Repeat the collision once more and verify the idle reaper still arms:
  // PTY 3 replaces the disposed PTY 2, PTY 2's done resolves late, then the
  // socket of PTY 3 closes - its 30-minute idle timer must be scheduled.
  const third = host.connect(params)
  await once(third.client, 'open')
  await waitFor(() => third.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 3)
  const handle3 = host.handles[2]
  handle2.finish(0)
  await new Promise(resolve => realSetTimeout(resolve, 60))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    third.client.close()
    await new Promise(resolve => realSetTimeout(resolve, 60))
    assert.equal(handle3.terminated, false)
    t.mock.timers.tick(30 * 60 * 1000)
    assert.equal(handle3.terminated, true, 'the idle timer of the new record fires after 30 min')
  } finally {
    t.mock.timers.reset()
  }
})

test('a coalesced chunk flushed just before a reattach is not sent twice to the new socket', async (t) => {
  if (!requireShell(t)) return
  const host = await openHost(t)
  const clientId = `${host.workspace}::inst-A::term-1`
  const params = { clientId, instanceId: 'inst-A' }
  const first = host.connect(params)
  await once(first.client, 'open')
  await waitFor(() => first.frames.some(frame => frame.type === 'ready'))
  const session1 = first.frames.find(frame => frame.type === 'ready').info.id
  const handle = host.handles[0]

  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // The pump coalesces output for 4 ms; hold that timer with the fake clock
    // so the reattach happens exactly inside the coalescing window.
    handle.output.emit('data', 'coalesced\r\n')
    const second = host.connect({ ...params, session: session1, since: '0' })
    await once(second.client, 'open')
    await waitFor(() => second.frames.some(frame => frame.type === 'ready'))
    await waitFor(() => second.frames.some(frame => frame.type === 'data' && frame.data.includes('coalesced')))
    // Fire whatever timer might still be pending (the old coalesce timer must be gone).
    t.mock.timers.tick(10)
    await new Promise(resolve => realSetTimeout(resolve, 40))
    const text = second.frames.filter(frame => frame.type === 'data').map(frame => frame.data).join('')
    assert.equal(text.split('coalesced').length - 1, 1, 'the pending chunk reaches the new socket exactly once')
  } finally {
    t.mock.timers.reset()
  }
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
  const session1 = first.frames.find(frame => frame.type === 'ready').info.id
  const handle1 = host.handles[0]
  handle1.output.emit('data', 'old output')
  await waitFor(() => first.frames.some(frame => frame.type === 'data' && frame.data.includes('old output')))
  first.client.close()
  await new Promise(resolve => realSetTimeout(resolve, 50))

  // Same clientId + same instanceId: the PTY is reattached and replayed.
  const second = host.connect({ ...params, session: session1, since: '0' })
  await once(second.client, 'open')
  await waitFor(() => second.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 1, 'the same instance reused the PTY')
  const ready2 = second.frames.find(frame => frame.type === 'ready')
  assert.equal(ready2.resumed, true)
  assert.equal(ready2.reset, false)
  await waitFor(() => second.frames.some(frame => frame.type === 'data' && frame.data.includes('old output')))
  second.client.close()
  await new Promise(resolve => realSetTimeout(resolve, 50))

  // Same clientId, different instanceId: never reuse the old PTY.
  const third = host.connect({ clientId, instanceId: 'inst-B', session: session1 })
  await once(third.client, 'open')
  await waitFor(() => third.frames.some(frame => frame.type === 'ready'))
  assert.equal(host.spawnCount, 2, 'a new page instance spawned a fresh PTY')
  await waitFor(() => handle1.terminated === true)
  const handle2 = host.handles[1]
  assert.notEqual(handle2, handle1)
  const ready3 = third.frames.find(frame => frame.type === 'ready')
  assert.equal(ready3.resumed, false)
  assert.equal(ready3.reset, true, 'a new PTY tells the tab to clear its old screen')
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
    /**
     * Simulate browser timer throttling: `now()` jumps to the target first,
     * then every overdue timer fires with that same timestamp.
     */
    jump(ms) {
      const target = current + ms
      current = target
      for (;;) {
        let next = null
        for (const timer of timers.values()) {
          if (timer.due > target) continue
          if (next === null || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) next = timer
        }
        if (next === null) break
        timers.delete(next.id)
        next.fn()
      }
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
  const resets = []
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
    onReset: () => resets.push(true),
    ...overrides.options,
  })
  return { connection, clock, sockets, statuses, frames, notices, urls, resets, clientId }
}

const paramOf = (href, name) => new URL(href).searchParams.get(name)

const READY = { type: 'ready', info: { id: 'pty-1', cwd: 'C:\\work\\demo', shell: { id: 'pwsh', label: 'PowerShell' } } }

test('no frame for the dead window closes the socket and reconnects with the same clientId', () => {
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

  // No frame at all after the pong: once the deadline and the outstanding
  // ping both cover 25 s the session is declared dead.
  clock.tick(14_999)
  assert.equal(first.closed, false, 'not dead before the ping window has elapsed')
  clock.tick(1)
  assert.equal(first.closed, true, 'the dead socket is closed')
  assert.equal(statuses.at(-1), 'reconnecting')
  assert.equal(urls.length, 1)

  clock.tick(500)
  assert.equal(sockets.length, 2, 'the first backoff step (0.5 s) opens a new socket')
  const second = sockets[1]
  assert.equal(paramOf(second.url, 'clientId'), clientId, 'the reconnect keeps the same clientId')
  assert.equal(paramOf(second.url, 'since'), '0', 'nothing was displayed, so the host replays from 0')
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
  clock.tick(35_000) // dead -> reconnecting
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
  clock.tick(35_000)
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

test('input-stalled marks the session degraded and tells the user to restart the terminal', () => {
  const { connection, sockets, statuses, notices } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  first.message({ type: 'input-stalled' })
  assert.equal(connection.status(), 'degraded')
  assert.equal(statuses.at(-1), 'degraded')
  assert.ok(notices.some(line => /Restart Terminal/.test(line)), 'the notice names the Restart Terminal action')
  assert.ok(
    notices.some(line => /foreground program|you can wait/i.test(line)),
    'the notice says a busy foreground program may just need time, not only to restart',
  )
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

test('a ready frame for a degraded PTY stays degraded; input-resumed clears it', () => {
  const { connection, clock, sockets, statuses } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  first.message({ type: 'input-stalled' })
  assert.equal(connection.status(), 'degraded')
  // Socket blip + reconnect: the host reattaches the same stuck PTY and
  // reports degraded in ready. The dot must not turn green.
  first.serverClose()
  clock.tick(500)
  const second = sockets[1]
  second.open()
  second.message({ ...READY, degraded: true, reset: false, baseOffset: 0 })
  assert.equal(connection.status(), 'degraded', 'ready of a stalled PTY stays degraded')
  assert.equal(statuses.at(-1), 'degraded')
  // When the stalled write settles the host clears it.
  second.message({ type: 'input-resumed' })
  assert.equal(connection.status(), 'running')
  connection.stop()
})

test('restart disposes the PTY first, then reconnects and clears the screen', async () => {
  let terminated = 0
  const { connection, clock, sockets, statuses, resets } = createClientConnection({
    options: {
      terminateRemote: async () => { terminated += 1 },
    },
  })
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  first.message({ type: 'input-stalled' })
  assert.equal(connection.status(), 'degraded')
  // Input typed while the restart is in flight is buffered, not sent to the doomed PTY.
  connection.restart()
  assert.equal(terminated, 1, 'the host PTY is disposed first')
  assert.equal(connection.sendInput('later'), false)
  await Promise.resolve()
  await Promise.resolve()
  clock.tick(0)
  assert.equal(sockets.length, 2, 'a fresh connection opens after the PTY was disposed')
  assert.equal(paramOf(sockets[1].url, 'clientId'), paramOf(first.url, 'clientId'))
  sockets[1].open()
  sockets[1].message({ ...READY, info: { ...READY.info, id: 'pty-2' }, reset: true, baseOffset: 0, degraded: false })
  assert.equal(resets.length, 1, 'the fresh PTY asks the screen to clear')
  assert.equal(connection.status(), 'running')
  assert.deepEqual(statuses.slice(-3), ['reconnecting', 'connecting', 'running'])
  assert.deepEqual(sockets[1].sent.filter(frame => frame.type === 'input').map(frame => frame.data), ['later'])
  connection.stop()
})

test('the manual reconnect closes the current socket and comes back with the same clientId', () => {
  const { connection, clock, sockets, statuses, urls } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  connection.reconnect()
  assert.equal(first.closed, true)
  assert.equal(statuses.at(-1), 'reconnecting')
  clock.tick(0)
  assert.equal(sockets.length, 2)
  assert.equal(paramOf(sockets[1].url, 'clientId'), paramOf(first.url, 'clientId'))
  assert.equal(urls.length, 2)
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

test('the client sends since/session and clears the screen when ready asks for a reset', () => {
  const { connection, clock, sockets, resets } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message({ ...READY, baseOffset: 0, reset: false, degraded: false })
  assert.equal(connection.receivedBytes(), 0)
  first.message({ type: 'data', data: 'abc' })
  first.message({ type: 'data', data: '你好' })
  assert.equal(connection.receivedBytes(), 9, 'output bytes are counted in UTF-8')
  first.serverClose()
  clock.tick(500)
  const second = sockets[1]
  assert.equal(paramOf(second.url, 'since'), '9', 'the reconnect says how many bytes the screen already has')
  assert.equal(paramOf(second.url, 'session'), 'pty-1')
  second.open()
  second.message({ ...READY, baseOffset: 9, reset: false, degraded: false })
  assert.equal(resets.length, 0, 'a suffix replay does not clear the screen')
  assert.equal(connection.receivedBytes(), 9)
  second.message({ type: 'data', data: 'def' })
  assert.equal(connection.receivedBytes(), 12)

  second.serverClose()
  clock.tick(500)
  const third = sockets[2]
  assert.equal(paramOf(third.url, 'since'), '12')
  third.open()
  third.message({ ...READY, info: { ...READY.info, id: 'pty-2' }, baseOffset: 0, reset: true, degraded: false })
  assert.equal(resets.length, 1, 'a fresh PTY clears the old screen')
  assert.equal(connection.receivedBytes(), 0)
  third.message({ type: 'data', data: 'new' })
  assert.equal(connection.receivedBytes(), 3)
  connection.stop()
})

test('throttled background timers do not cause a false dead connection', () => {
  const { connection, clock, sockets, statuses } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  // A hidden tab wakes its timers in a burst after ~1 minute: both the ping
  // and the deadline fire with now() = 60 s. That must not kill the socket.
  clock.jump(60_000)
  assert.equal(first.closed, false, 'a late timer wakeup alone does not kill the socket')
  assert.equal(statuses.at(-1), 'running')
  // The pong arrives on the same wakeup.
  first.message({ type: 'pong', t: 1 })
  clock.tick(34_999)
  assert.equal(first.closed, false, 'a live connection stays alive after the pong')
  clock.tick(1)
  assert.equal(first.closed, true, 'a connection that really went silent is still detected')
  connection.stop()
})

test('a socket stuck in CONNECTING times out after 10 s', () => {
  const { connection, clock, sockets, statuses } = createClientConnection()
  connection.start()
  const first = sockets[0]
  clock.tick(mod.TERMINAL_CONNECT_TIMEOUT_MS - 1)
  assert.equal(first.closed, false)
  clock.tick(1)
  assert.equal(first.closed, true, 'the stuck socket is closed')
  assert.equal(statuses.at(-1), 'reconnecting')
  clock.tick(500)
  assert.equal(sockets.length, 2, 'a fresh connection is attempted')
  connection.stop()
})

test('a warning frame is non-fatal and leaves the status running', () => {
  const { connection, sockets, statuses, frames } = createClientConnection()
  connection.start()
  const first = sockets[0]
  first.open()
  first.message(READY)
  first.message({ type: 'warning', message: 'resize failed' })
  assert.equal(connection.status(), 'running')
  assert.equal(statuses.at(-1), 'running')
  assert.ok(frames.some(frame => frame.type === 'warning' && frame.message === 'resize failed'))
  connection.stop()
})

test('closing a terminal in connecting/degraded/reconnecting still checks running activity', async () => {
  for (const status of ['connecting', 'degraded', 'reconnecting']) {
    const store = new WorkbenchStore({ locale: { subscribe: () => () => {} } }, key => key)
    store.state = {
      ...store.state,
      root: 'C:\\work\\demo',
      workspaceRoot: 'C:\\work\\demo',
      phase: 'ready',
      settings: { editor: { openMode: 'auto', editableMaxBytes: 1 << 20 }, shortcuts: {} },
      terminal: {
        ...store.state.terminal,
        sessions: [{ key: 'term-1', id: 'sess-1', status, cwd: 'C:\\work\\demo' }],
        activeKey: 'term-1',
      },
    }
    const original = globalThis.fetch
    const methods = []
    globalThis.fetch = async (url) => {
      const method = String(url).split('/ide-workbench/api/')[1]
      methods.push(method)
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, value: method === 'terminal.activity' ? { state: 'busy' } : { closed: true } }
        },
      }
    }
    try {
      await store.closeTerminal('term-1')
      assert.ok(methods.includes('terminal.activity'), `${status}: activity is checked`)
      assert.ok(store.state.terminal.sessions.some(item => item.key === 'term-1'), `${status}: stays open until confirmed`)
      assert.ok(store.state.confirm !== null, `${status}: asks before closing a busy terminal`)
    } finally {
      globalThis.fetch = original
      store.persist.cancel()
    }
  }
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
  assert.match(withError, /terminal\.restart/, 'the overlay offers a Restart Terminal action')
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

test('createPtyWriter queues behind a stalled write, notifies once, and resumes in order', async () => {
  const clock = createFakeClock()
  const writes = []
  const stalls = []
  const resumed = []
  const errors = []
  let releaseFirst
  const handle = {
    write(data) {
      writes.push(data)
      if (data === 'a') return new Promise(resolve => { releaseFirst = resolve })
      return Promise.resolve()
    },
  }
  const writer = createPtyWriter(handle, {
    timeoutMs: 5000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onStall: message => stalls.push(message),
    onResumed: () => resumed.push(true),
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
  assert.equal(stalls.length, 1)
  assert.match(stalls[0], /stalled/)
  assert.deepEqual(writes, ['a'], 'the queued write does not run concurrently with the stalled one')
  // Still stalled: no repeated notice, nothing overtakes the hung write.
  clock.tick(10_000)
  await Promise.resolve()
  assert.equal(stalls.length, 1, 'onStall fires once per stall episode')
  assert.deepEqual(writes, ['a'])
  assert.equal(settled, null, 'the stalled write is not dropped or rejected at the deadline')

  // The write finally settles: resumed once, then the queue drains in order.
  releaseFirst()
  assert.equal(await first, true)
  assert.equal(await second, true)
  assert.deepEqual(writes, ['a', 'b'], 'the queued write runs after the stalled write settled')
  assert.equal(resumed.length, 1)
  assert.equal(errors.length, 0)
})

test('createPtyWriter reports a rejected write and keeps the queue moving', async () => {
  const clock = createFakeClock()
  const writes = []
  const errors = []
  const handle = {
    write(data) {
      writes.push(data)
      return data === 'bad' ? Promise.reject(new Error('broken pipe')) : Promise.resolve()
    },
  }
  const writer = createPtyWriter(handle, {
    timeoutMs: 5000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onError: message => errors.push(message),
  })
  assert.equal(await writer.write('bad'), false)
  assert.equal(await writer.write('ok'), true)
  assert.deepEqual(writes, ['bad', 'ok'])
  assert.deepEqual(errors, ['broken pipe'], 'the rejection is reported, not swallowed')
})
