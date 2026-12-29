/**
 * Semantic regression suite for the 12 P0 security, data-integrity, lifecycle,
 * and UI hardening fixes (Phase 1 / v0.8.4).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'esbuild'
import { WebSocket } from 'ws'
import { EditorState } from '@codemirror/state'
import { history, historyField, undo } from '@codemirror/commands'

import { apply } from '../src/index.js'
import { assertSafeGitRef, checkout, diffRefs, diffRev, log as gitLog } from '../src/host/git.js'
import {
  canonicalRoot, expandWin32ShortPath, isInsidePath, readFileForPreview,
  resolveInside, resolveRealInside, samePath, writeFileText,
} from '../src/host/workspace.js'
import { createEntry, deleteEntries, moveEntries, renameEntry } from '../src/host/fileops.js'
import { openExternalUrl } from '../src/host/shell.js'
import { StatusCache } from '../src/host/status-cache.js'
import { claimFaultOwnership, ownerOf, registry } from '../src/contract/fault-registry.js'
import { WorkbenchStore } from '../src/client/store.js'
import { isModifiedOrFunctionShortcut, normalizeShortcut } from '../src/client/util.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const moduleRequire = createRequire(import.meta.url)

function fakeHostContext({ workspaces = [], terminalFactory = null } = {}) {
  const routes = []
  const upgrades = []
  const disposers = []
  const services = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: name => services.get(name),
    provide(name, value) {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    subprocess: {
      spawnTerminal: async (spec) => {
        if (terminalFactory === null) throw new Error('unexpected terminal spawn')
        return terminalFactory(spec)
      },
    },
    connection: { requestRejection: () => undefined },
    workspaceRegistry: {
      list: () => workspaces,
      create: async path => ({ id: 'added', path, title: 'added' }),
    },
    webServer: {
      register(spec) { routes.push(spec); return () => {} },
      registerUpgrade(spec) { upgrades.push(spec); return () => {} },
    },
  }
  return { ctx, routes, upgrades, disposers }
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

// ── P0 #1: Git CLI argument injection prevention ────────────────────────────

test('P0-01: git revision and branch helpers reject leading-dash option injection', async () => {
  assert.throws(() => assertSafeGitRef('--output=C:/pwn.txt'), error => error.code === 'bad-request')
  assert.throws(() => assertSafeGitRef('-f'), error => error.code === 'bad-request')
  assert.throws(() => assertSafeGitRef('main\0--output=x'), error => error.code === 'bad-request')
  assert.equal(assertSafeGitRef('feature/login'), 'feature/login')

  const dummyEnv = { root: pkgRoot, gitPath: 'git' }
  await assert.rejects(() => diffRev(dummyEnv, 'a.js', '--output=pwn'), error => error.code === 'bad-request')
  await assert.rejects(() => diffRefs(dummyEnv, '--output=pwn', 'HEAD'), error => error.code === 'bad-request')
  await assert.rejects(() => diffRefs(dummyEnv, 'HEAD', '--ext-diff'), error => error.code === 'bad-request')
  await assert.rejects(() => checkout(dummyEnv, '--force'), error => error.code === 'bad-request')
  await assert.rejects(() => gitLog(dummyEnv, { branch: '--output=pwn' }), error => error.code === 'bad-request')
})

// ── P0 #2: Workspace registry containment & symlink / junction escape fence ─

test('P0-02: host API refuses unregistered roots and intermediate directory symlink/junction escapes', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-p02-prof-'))
  const registered = await mkdtemp(join(tmpdir(), 'iwb-p02-ws-'))
  const outside = await mkdtemp(join(tmpdir(), 'iwb-p02-out-'))
  t.after(async () => {
    await rm(profile, { recursive: true, force: true })
    await rm(registered, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = profile

  const secretFile = join(outside, 'secret.txt')
  await writeFile(secretFile, 'top-secret', 'utf8')
  await writeFile(join(registered, 'safe.txt'), 'hello', 'utf8')

  const { ctx, routes, disposers } = fakeHostContext({
    workspaces: [{ id: 'ws-1', path: registered, title: 'ws-1' }],
  })
  t.after(() => { for (const d of disposers) d() })
  apply(ctx)

  // Unregistered outside root is rejected with 403.
  const deniedRoot = await callApiRoute(routes, 'fs.read', { root: outside, path: 'secret.txt' })
  assert.equal(deniedRoot.status, 403)
  assert.equal(deniedRoot.json.ok, false)

  // Registered root works.
  const allowedRead = await callApiRoute(routes, 'fs.read', { root: registered, path: 'safe.txt' })
  assert.equal(allowedRead.status, 200)
  assert.equal(allowedRead.json.value.content, 'hello')

  // Create an intermediate directory link (junction on Windows, symlink on POSIX) pointing outside.
  const escapeLink = join(registered, 'linked-outside')
  await symlink(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
  const canonWs = await canonicalRoot(registered)

  await assert.rejects(
    () => readFileForPreview(canonWs, join(escapeLink, 'secret.txt')),
    error => error.status === 403,
  )
  await assert.rejects(
    () => writeFileText(canonWs, join(escapeLink, 'secret.txt'), 'overwritten'),
    error => error.status === 403,
  )
  await assert.rejects(
    () => createEntry(canonWs, { parent: canonWs, name: 'linked-outside/nested/new.txt', content: 'x' }),
    error => error.status === 403,
  )
  const delOutcome = await deleteEntries(canonWs, { paths: [join(escapeLink, 'secret.txt')], trash: false })
  assert.equal(delOutcome.results[0].ok, false)
  assert.equal(await readFile(secretFile, 'utf8'), 'top-secret', 'outside file was never touched')
})

// ── P0 #3: run.command task whitelist & shell.openExternal file restrictions ─

test('P0-03: run.command blocks arbitrary shell strings and openExternal blocks executables & UNC', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-p03-prof-'))
  const ws = await mkdtemp(join(tmpdir(), 'iwb-p03-ws-'))
  t.after(async () => {
    await rm(profile, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = profile
  await mkdir(join(profile, 'ide-workbench'), { recursive: true })
  await writeFile(
    join(profile, 'ide-workbench', 'settings.json'),
    JSON.stringify({ version: 4, commit: { testCommand: 'node -e "process.stdout.write(\'ok-task\')"' } }),
    'utf8',
  )

  const { ctx, routes, disposers } = fakeHostContext({ workspaces: [{ id: 'w', path: ws, title: 'w' }] })
  t.after(() => { for (const d of disposers) d() })
  apply(ctx)

  const blocked = await callApiRoute(routes, 'run.command', { root: ws, command: 'echo pwned' })
  assert.equal(blocked.status, 403)

  const allowedTask = await callApiRoute(routes, 'run.command', { root: ws, task: 'tests' })
  assert.equal(allowedTask.status, 200)
  assert.equal(allowedTask.json.value.code, 0)
  assert.match(allowedTask.json.value.output, /ok-task/)

  await assert.rejects(
    () => openExternalUrl({ url: 'file://attacker.example/share/index.html' }, { platform: 'win32' }),
    error => error.status === 403,
  )
  await assert.rejects(
    () => openExternalUrl({ url: 'file:///C:/work/payload.exe' }, { platform: 'win32' }),
    error => error.status === 403,
  )
  await assert.rejects(
    () => openExternalUrl({ url: 'file:///C:/work/script.ps1' }, { platform: 'win32' }),
    error => error.status === 403,
  )
})

// ── P0 #4: Case-aware & inode file identity (root delete, overwrite self, case rename) ─

test('P0-04: fileops prevents case-mismatch root delete and overwrite self-destruction, allows case rename', async (t) => {
  const rawRoot = await mkdtemp(join(tmpdir(), 'iwb-p04-'))
  t.after(() => rm(rawRoot, { recursive: true, force: true }))
  const root = await canonicalRoot(rawRoot)
  const fileA = join(root, 'hello.txt')
  await writeFile(fileA, 'precious-data', 'utf8')

  const altCaseRoot = process.platform === 'win32'
    ? (root[0] === root[0].toUpperCase() ? root[0].toLowerCase() + root.slice(1) : root[0].toUpperCase() + root.slice(1))
    : root

  const delRoot = await deleteEntries(root, { paths: [altCaseRoot], trash: false })
  assert.equal(delRoot.results[0].ok, false)
  assert.equal(delRoot.results[0].code, 'forbidden')

  if (process.platform === 'win32') {
    const altCaseFile = join(altCaseRoot, 'HELLO.TXT')
    const selfMove = await moveEntries(root, {
      paths: [altCaseFile],
      target: root,
      conflict: 'overwrite',
    })
    assert.equal(selfMove.results[0].ok, false)
    assert.equal(await readFile(fileA, 'utf8'), 'precious-data', 'source file survived overwrite move into same dir')

    await renameEntry(root, { path: fileA, name: 'Hello.txt' })
    const names = await readdir(root)
    assert.deepEqual(names, ['Hello.txt'])
    assert.equal(await readFile(join(root, 'Hello.txt'), 'utf8'), 'precious-data')
  }
})

// ── P0 #5: Monorepo sub-package repoEnv mapping ─────────────────────────────

test('P0-05: selecting a monorepo sub-package as project root maps git status/diff/stage/files without 403', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-p05-prof-'))
  const mono = await mkdtemp(join(tmpdir(), 'iwb-p05-mono-'))
  t.after(async () => {
    await rm(profile, { recursive: true, force: true })
    await rm(mono, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = profile

  const pkgA = join(mono, 'packages', 'pkg-a')
  const pkgB = join(mono, 'packages', 'pkg-b')
  await mkdir(join(pkgA, 'src'), { recursive: true })
  await mkdir(pkgB, { recursive: true })
  await writeFile(join(pkgA, 'src', 'index.js'), 'export const a = 1\n', 'utf8')
  await writeFile(join(pkgB, 'other.js'), 'export const b = 1\n', 'utf8')

  execFileSync('git', ['init'], { cwd: mono, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mono, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mono, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: mono, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: mono, stdio: 'ignore' })

  await writeFile(join(pkgA, 'src', 'index.js'), 'export const a = 2\n', 'utf8')
  await writeFile(join(pkgB, 'other.js'), 'export const b = 2\n', 'utf8')

  const { ctx, routes, disposers } = fakeHostContext({ workspaces: [{ id: 'm', path: mono, title: 'm' }] })
  t.after(() => { for (const d of disposers) d() })
  apply(ctx)

  const statusRes = await callApiRoute(routes, 'git.status', { root: pkgA, numstat: true })
  assert.equal(statusRes.status, 200)
  assert.deepEqual(statusRes.json.value.entries.map(e => e.path), ['src/index.js'])

  const diffRes = await callApiRoute(routes, 'git.diff', { root: pkgA, path: 'src/index.js' })
  assert.equal(diffRes.status, 200)
  assert.match(diffRes.json.value.diff, /\+export const a = 2/)

  const stageRes = await callApiRoute(routes, 'git.stage', { root: pkgA, paths: ['src/index.js'] })
  assert.equal(stageRes.status, 200)
  const unstageRes = await callApiRoute(routes, 'git.unstage', { root: pkgA, paths: ['src/index.js'] })
  assert.equal(unstageRes.status, 200)

  const filesRes = await callApiRoute(routes, 'fs.files', { root: pkgA })
  assert.equal(filesRes.status, 200)
  assert.deepEqual(filesRes.json.value.files, ['src/index.js'])
})

// ── P0 #6: Non-UTF-8 (GBK/GB18030) lossless protection ──────────────────────

test('P0-06: non-UTF-8 GBK text opens read-only without U+FFFD corruption and refuses destructive overwrite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'iwb-p06-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await canonicalRoot(dir)
  const gbkPath = join(root, 'legacy-gbk.txt')
  // GBK bytes for "你好世界" (invalid UTF-8 sequence)
  const gbkBytes = Buffer.from([0xC4, 0xE3, 0xBA, 0xC3, 0xCA, 0xC0, 0xBD, 0xE7])
  await writeFile(gbkPath, gbkBytes)

  const preview = await readFileForPreview(root, gbkPath)
  assert.equal(preview.kind, 'text')
  assert.equal(preview.readOnly, true)
  assert.notEqual(preview.encoding, 'utf-8')
  if (preview.encoding === 'gb18030') {
    assert.equal(preview.content, '你好世界')
  }

  await assert.rejects(
    () => writeFileText(root, gbkPath, preview.content, preview.encoding),
    error => error.code === 'unsupported-encoding' && error.status === 409,
  )
  assert.deepEqual(await readFile(gbkPath), gbkBytes, 'original GBK bytes remain intact on disk')
})

// ── P0 #7: StatusCache watcher error guard & fault-registry URL / top-frame ─

test('P0-07: StatusCache absorbs async FSWatcher error events and fault-registry matches percent-encoded paths & top frame', () => {
  let fakeWatcher = null
  const cache = new StatusCache({
    watch: () => {
      fakeWatcher = new EventEmitter()
      fakeWatcher.close = () => { fakeWatcher.closed = true }
      return fakeWatcher
    },
  })
  const entry = cache.entry('D:\\Repo')
  assert.equal(cache.watchTree(entry, 'D:\\Repo', true), true)
  assert.doesNotThrow(() => {
    fakeWatcher.emit('error', Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
  })
  assert.equal(fakeWatcher.closed, true)
  assert.equal(entry.watched, false)

  registry().owners.clear()
  const outerHandler = () => {}
  const innerHandler = () => {}
  const releaseOuter = claimFaultOwnership('C:/Users/John Doe/中文/workbench/src', outerHandler)
  const releaseInner = claimFaultOwnership('C:/Users/John Doe/中文/codeintel/src', innerHandler)
  try {
    const encodedUrl = pathToFileURL('C:/Users/John Doe/中文/codeintel/src/host/lsp.js').href
    const outerUrl = pathToFileURL('C:/Users/John Doe/中文/workbench/src/index.js').href
    const err = new Error('inner fault')
    err.stack = `Error: inner fault\n    at run (${encodedUrl}:42:9)\n    at dispatch (${outerUrl}:100:5)`
    const found = ownerOf(err)
    assert.ok(found !== null)
    assert.equal(found.owner, innerHandler, 'top-most plugin frame wins over outer caller frame')
  } finally {
    releaseOuter()
    releaseInner()
  }
})

// ── P0 #8, #9, #10: EditorSessionPool, O(1) broadcast, AI disk refresh & Store dispose ─

test('P0-08/09/10: EditorSessionPool keeps undo stack across tab switches, EditorSeam avoids JSON.stringify, clean tabs auto-reload on AI edit, and dispose releases listeners', async () => {
  let localeListeners = 0
  const ctx = {
    locale: {
      subscribe: () => {
        localeListeners += 1
        return () => { localeListeners -= 1 }
      },
    },
  }
  const store = new WorkbenchStore(ctx, key => key, 'C:/ws')

  // 1. EditorSessionPool preserves CodeMirror Undo history across unmount/remount.
  const state1 = EditorState.create({ doc: 'const x = 1\n', extensions: [history()] })
  const tr = state1.update({ changes: { from: 11, to: 11, insert: '0' }, selection: { anchor: 12 } })
  assert.equal(tr.state.doc.toString(), 'const x = 10\n')
  store.saveEditorSession('file:C:/ws/a.js:edit', {
    json: tr.state.toJSON({ history: historyField }),
    folds: [{ from: 0, to: 5 }],
    scrollTop: 180,
    scrollLeft: 0,
    resetToken: 0,
    readOnly: false,
    path: 'C:/ws/a.js',
  })

  const snap = store.getEditorSession('file:C:/ws/a.js:edit', { resetToken: 0, readOnly: false, path: 'C:/ws/a.js' })
  assert.ok(snap !== null)
  assert.equal(snap.scrollTop, 180)
  let restoredState = EditorState.fromJSON(snap.json, { extensions: [history()] }, { history: historyField })
  assert.equal(restoredState.selection.main.head, 12)
  let undone = false
  undo({
    state: restoredState,
    dispatch(transaction) {
      restoredState = transaction.state
      undone = true
    },
  })
  assert.equal(undone, true)
  assert.equal(restoredState.doc.toString(), 'const x = 1\n', 'Ctrl+Z undo history survived tab unmount/remount')

  // 2. Keystroke batching + O(1) EditorSeam broadcast (no JSON.stringify on document).
  store.state = {
    ...store.state,
    phase: 'ready',
    active: true,
    workspaceRoot: 'C:/ws',
    root: 'C:/ws',
    gitRepoRoot: 'C:/ws',
    tabs: [{
      id: 'file:C:/ws/a.js',
      kind: 'file',
      path: 'C:/ws/a.js',
      rel: 'a.js',
      name: 'a.js',
      editing: true,
      dirty: false,
      content: 'const x = 1\n',
      draft: 'const x = 1\n',
      payload: { kind: 'text', content: 'const x = 1\n', mtimeMs: 1000, size: 12, encoding: 'utf-8' },
    }],
    activeId: 'file:C:/ws/a.js',
  }
  const seenDocs = []
  store.editorSeam.onDocument(doc => seenDocs.push(doc))
  let notifications = 0
  store.subscribe(() => { notifications += 1 })

  const origStringify = JSON.stringify
  let stringifiedDoc = false
  JSON.stringify = function (value, ...rest) {
    if (value !== null && typeof value === 'object' && 'absolutePath' in value && 'languageId' in value) {
      stringifiedDoc = true
    }
    return origStringify.call(this, value, ...rest)
  }
  try {
    store.updateDraft('file:C:/ws/a.js', 'const x = 2\n', { line: 1, col: 12 })
    store.setCursor({ line: 1, col: 5 })
  } finally {
    JSON.stringify = origStringify
  }
  assert.equal(stringifiedDoc, false, 'EditorSeam never calls JSON.stringify on DocumentInfo')
  assert.equal(notifications, 2, 'batched updateDraft+cursor took 1 notify, cursor move took 1 notify')
  assert.equal(seenDocs.at(-1)?.content, 'const x = 2\n')

  // 3. Clean editable tab reloads silently on external AI edit (no false conflict!).
  store.updateDraft('file:C:/ws/a.js', 'const x = 1\n', { line: 1, col: 1 })
  assert.equal(store.state.tabs[0].dirty, false)
  assert.equal(store.state.tabs[0].editing, true)

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const method = String(url).split('/ide-workbench/api/')[1]
    if (method === 'fs.stat') {
      return { ok: true, status: 200, async json() { return { ok: true, value: { mtimeMs: 2000, size: 20, isDirectory: false } } } }
    }
    if (method === 'fs.read') {
      return { ok: true, status: 200, async json() { return { ok: true, value: { kind: 'text', content: 'const aiEdited = 42\n', mtimeMs: 2000, size: 20, encoding: 'utf-8' } } } }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value: {} } } }
  }
  try {
    await store.pollStatus()
    const updated = store.state.tabs[0]
    assert.equal(updated.conflict, null, 'clean editable tab must NOT show false conflict modal')
    assert.equal(updated.payload.content, 'const aiEdited = 42\n', 'clean tab auto-refreshed to AI disk edit')
  } finally {
    globalThis.fetch = origFetch
  }

  // 4. alwaysSelectOpened = false keeps tree selection untouched.
  store.state = {
    ...store.state,
    selectedPath: 'C:/ws/keep-me.js',
    settings: { ...store.state.settings, project: { alwaysSelectOpened: false } },
  }
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { ok: true, value: { kind: 'text', content: 'hi', mtimeMs: 1, size: 2, encoding: 'utf-8' } } },
  })
  try {
    store.openFile('C:/ws/other.js')
    assert.equal(store.state.selectedPath, 'C:/ws/keep-me.js')
  } finally {
    globalThis.fetch = origFetch
  }

  // 5. Store.dispose() drains external subscriptions (zero leak on LRU eviction).
  store.unsubscribers.push(ctx.locale.subscribe(() => {}))
  assert.equal(localeListeners, 1)
  store.dispose()
  assert.equal(localeListeners, 0)
})

// ── P0 #11: Persistent workspace terminal survives DSH session switch ───────

test('P0-11: persistent workspace terminal survives WebSocket disconnect and replays output on reconnect', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-p11-prof-'))
  const wsDir = await mkdtemp(join(tmpdir(), 'iwb-p11-ws-'))
  t.after(async () => {
    await rm(profile, { recursive: true, force: true })
    await rm(wsDir, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = profile
  await mkdir(join(profile, 'ide-workbench'), { recursive: true })
  await writeFile(join(profile, 'ide-workbench', 'settings.json'), JSON.stringify({ version: 4 }), 'utf8')

  let terminated = 0
  let spawns = 0
  const output = new EventEmitter()
  output.setEncoding = () => {}
  const fakePty = {
    output,
    done: new Promise(() => {}),
    write() { return Promise.resolve() },
    resize() { return Promise.resolve() },
    signalForeground() { return Promise.resolve() },
    terminate() { terminated += 1; return Promise.resolve() },
  }

  const { ctx, routes, upgrades, disposers } = fakeHostContext({
    workspaces: [{ id: 'w', path: wsDir, title: 'w' }],
    terminalFactory: () => { spawns += 1; return fakePty },
  })
  t.after(() => { for (const d of disposers) d() })
  apply(ctx)

  const server = createServer()
  server.on('upgrade', (req, socket, head) => upgrades[0].handler(req, socket, head))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const port = server.address().port
  const clientId = `${wsDir}::term-1`
  const wsEndpoint = `ws://127.0.0.1:${port}/ide-workbench/ws/terminal?root=${encodeURIComponent(wsDir)}&clientId=${encodeURIComponent(clientId)}`

  // Session A connects and receives dev-server output.
  const frames1 = []
  const sock1 = new WebSocket(wsEndpoint)
  sock1.on('message', raw => frames1.push(JSON.parse(raw.toString('utf8'))))
  await new Promise(resolve => sock1.once('open', resolve))
  while (!frames1.some(f => f.type === 'ready')) await new Promise(r => setTimeout(r, 10))
  output.emit('data', 'Dev server listening on :5173\r\n')
  while (!frames1.some(f => f.type === 'data')) await new Promise(r => setTimeout(r, 10))

  // Session A unmounts -> socket closes without terminate.
  sock1.close()
  await new Promise(resolve => sock1.once('close', resolve))
  await new Promise(r => setTimeout(r, 30))
  assert.equal(terminated, 0, 'PTY stays alive across DSH session switch')

  // Session B in the same workspace connects with the same clientId -> resumes & replays!
  const frames2 = []
  const sock2 = new WebSocket(wsEndpoint)
  sock2.on('message', raw => frames2.push(JSON.parse(raw.toString('utf8'))))
  await new Promise(resolve => sock2.once('open', resolve))
  while (!frames2.some(f => f.type === 'data')) await new Promise(r => setTimeout(r, 10))

  assert.equal(spawns, 1, 'reused the existing PTY process instead of spawning a blank shell')
  assert.equal(frames2.find(f => f.type === 'ready')?.resumed, true)
  assert.match(frames2.filter(f => f.type === 'data').map(f => f.data).join(''), /Dev server listening on :5173/)

  // Explicit close terminates the PTY.
  const closed = await callApiRoute(routes, 'terminal.close', { id: clientId })
  assert.equal(closed.status, 200)
  assert.equal(closed.json.value.closed, true)
  assert.equal(terminated, 1)
  sock2.close()
})

// ── P0 #12: Folder rename input, git.colors, shortcut safety & ErrorBoundary ─

test('P0-12: folder rename renders input, git.colors disables tree status classes, Ctrl++ normalizes, and ErrorBoundary isolates crashes', async (t) => {
  assert.equal(normalizeShortcut('Ctrl++'), 'ctrl+plus')
  assert.equal(normalizeShortcut('Ctrl+Plus'), 'ctrl+plus')
  assert.equal(isModifiedOrFunctionShortcut('Alt+1'), true)
  assert.equal(isModifiedOrFunctionShortcut('F12'), true)
  assert.equal(isModifiedOrFunctionShortcut('P'), false)
  assert.equal(isModifiedOrFunctionShortcut('Shift+P'), false)

  // Bundle UI & ProjectPanel to verify SSR rendering of folder rename input & ErrorBoundary.
  const tmpDir = join(pkgRoot, '.render-tmp')
  await mkdir(tmpDir, { recursive: true })
  const outfile = join(tmpDir, 'p0-12-entry.mjs')
  t.after(() => rm(outfile, { force: true }))

  await build({
    absWorkingDir: pkgRoot,
    stdin: {
      contents: `
export { ErrorBoundary, safeRenderSlot } from './src/client/ui.jsx'
export { ProjectPanel } from './src/client/ProjectPanel.jsx'
`,
      resolveDir: pkgRoot,
      loader: 'jsx',
      sourcefile: 'p0-12-entry.jsx',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node20'],
    external: ['react', 'react-dom', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives'],
    alias: {
      '@xterm/xterm/css/xterm.css': moduleRequire.resolve('@xterm/xterm/css/xterm.css'),
      '@xterm/xterm': join(pkgRoot, 'tests/stubs/xterm.js'),
      '@xterm/addon-fit': join(pkgRoot, 'tests/stubs/addon-fit.js'),
      'virtual:pdf-worker': join(pkgRoot, 'tests/stubs/pdf-worker.js'),
    },
    loader: { '.css': 'text' },
    jsx: 'transform',
    define: { 'process.env.NODE_ENV': '"production"' },
    outfile,
    logLevel: 'silent',
  })

  const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)

  // ErrorBoundary & safeRenderSlot isolate both synchronous slot call throws
  // and React render-phase errors (with automatic recovery on resetKey change).
  const slotHtml = renderToStaticMarkup(
    React.createElement('div', { className: 'host-shell' },
      mod.safeRenderSlot(() => { throw new Error('sync-slot-throw') }, 'test-slot', {}),
      React.createElement('span', null, 'workbench-alive'),
    ),
  )
  assert.match(slotHtml, /workbench-alive/)

  const derived = mod.ErrorBoundary.getDerivedStateFromError(new Error('broken-viewer'))
  assert.equal(derived.error.message, 'broken-viewer')
  const boundary = new mod.ErrorBoundary({ resetKey: 'tab-2', retryLabel: 'Retry' })
  boundary.state = derived
  const fallbackHtml = renderToStaticMarkup(boundary.render())
  assert.match(fallbackHtml, /broken-viewer/)
  assert.match(fallbackHtml, /Retry/)
  let clearedState = null
  boundary.setState = (next) => { clearedState = next }
  boundary.componentDidUpdate({ resetKey: 'tab-1' })
  assert.deepEqual(clearedState, { error: null })

  // ProjectPanel git.colors: false suppresses git status class on modified files.
  const ROOT = 'C:\\work\\demo'
  const state = {
    root: ROOT,
    gitRepoRoot: ROOT,
    dirs: new Map([[ROOT, {
      loading: false,
      entries: [
        { name: 'src', path: `${ROOT}\\src`, rel: 'src', isDir: true, isSymlink: false, hidden: false, ext: '' },
        { name: 'a.ts', path: `${ROOT}\\a.ts`, rel: 'a.ts', isDir: false, isSymlink: false, hidden: false, ext: '.ts' },
      ],
    }]]),
    expanded: new Set([ROOT]),
    filter: '',
    filterMode: 'files',
    fileIndex: [],
    fileIndexLoading: false,
    fileIndexError: null,
    status: { isRepo: true, branch: 'main', entries: [{ path: 'a.ts', xy: '.M', untracked: false }] },
    settings: { git: { colors: false }, project: { excluded: [] } },
    selectedPath: '',
    selectedPaths: new Set(),
    tabs: [],
    activeId: null,
    treeFocusTick: 0,
    clipboard: null,
    pasteBusy: false,
  }
  const fakeStore = {
    t: k => k,
    state,
    getSnapshot: () => state,
    subscribe: () => () => {},
  }
  const uncoloredHtml = renderToStaticMarkup(React.createElement(mod.ProjectPanel, { store: fakeStore }))
  assert.doesNotMatch(uncoloredHtml, /iwb-git-modified/, 'git.colors=false disables git status coloring')

  // Verify ProjectPanel source renders rename input even when isDir is true.
  const projectSource = await readFile(join(pkgRoot, 'src/client/ProjectPanel.jsx'), 'utf8')
  assert.doesNotMatch(
    projectSource,
    /isDir\s*\?\s*React\.createElement\('span',\s*\{\s*className:\s*'iwb-tree-name iwb-dir'\s*\}/,
    'folder rows must not bypass the editing rename input branch',
  )
})

test('P0-02b: Windows 8.3 short paths (RUNNER~1) resolve inside canonical workspace without weakening junction checks', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'iwb-8dot3-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const longWs = join(base, 'runneradmin_shortpath_workspace')
  const outside = join(base, 'runneradmin_shortpath_outside')
  await mkdir(join(longWs, 'sub'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(longWs, 'sub', 'ok.txt'), 'ok', 'utf8')
  await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8')

  const canonWs = await canonicalRoot(longWs)
  let shortWs = longWs
  if (process.platform === 'win32') {
    try {
      const queried = execFileSync(
        'cmd.exe',
        ['/d', '/c', `for %I in ("${longWs}") do @echo %~sI`],
        { encoding: 'utf8', windowsVerbatimArguments: true },
      ).trim()
      if (queried && !queried.includes('"')) shortWs = queried
    } catch {
      shortWs = longWs
    }
  }

  assert.equal(samePath(shortWs, canonWs), true)
  assert.equal(isInsidePath(shortWs, join(canonWs, 'sub', 'ok.txt')), true)
  assert.equal(isInsidePath(canonWs, join(shortWs, 'sub', 'ok.txt')), true)
  assert.equal(resolveInside(canonWs, join(shortWs, 'sub', 'ok.txt')), join(canonWs, 'sub', 'ok.txt'))
  assert.equal(expandWin32ShortPath(join(shortWs, 'sub', 'nonexistent.txt')), join(canonWs, 'sub', 'nonexistent.txt'))

  // A junction whose own name contains `~` must NEVER be bypassed by 8.3 expansion.
  const tildeEscape = join(longWs, 'evil~junction')
  await symlink(outside, tildeEscape, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(
    () => resolveRealInside(canonWs, join(shortWs, 'evil~junction', 'secret.txt')),
    error => error.status === 403,
  )
})

test('P0-02c: persisted settings roots and host sessionPaths are authorized while unreferenced outside paths remain 403', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'iwb-p02c-prof-'))
  const registered = await mkdtemp(join(tmpdir(), 'iwb-p02c-reg-'))
  const persistedLast = await mkdtemp(join(tmpdir(), 'iwb-p02c-last-'))
  const sessionDir = await mkdtemp(join(tmpdir(), 'iwb-p02c-sess-'))
  const outside = await mkdtemp(join(tmpdir(), 'iwb-p02c-out-'))
  t.after(async () => {
    await rm(profile, { recursive: true, force: true })
    await rm(registered, { recursive: true, force: true })
    await rm(persistedLast, { recursive: true, force: true })
    await rm(sessionDir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = profile

  await mkdir(join(profile, 'ide-workbench'), { recursive: true })
  await writeFile(
    join(profile, 'ide-workbench', 'settings.json'),
    JSON.stringify({
      version: 4,
      lastRoot: persistedLast,
      projectRoots: { [persistedLast]: persistedLast },
    }),
    'utf8',
  )
  await writeFile(join(persistedLast, 'from-last.txt'), 'persisted-ok', 'utf8')
  await writeFile(join(sessionDir, 'from-session.txt'), 'session-ok', 'utf8')
  await writeFile(join(outside, 'secret.txt'), 'blocked', 'utf8')

  const { ctx, routes, disposers } = fakeHostContext({
    workspaces: [{ id: 'ws-1', path: registered, title: 'ws-1' }],
  })
  ctx.workspaceRegistry.sessionPaths = new Map([['sess-1', sessionDir]])
  t.after(() => { for (const d of disposers) d() })
  apply(ctx)

  const readPersisted = await callApiRoute(routes, 'fs.read', { root: persistedLast, path: 'from-last.txt' })
  assert.equal(readPersisted.status, 200)
  assert.equal(readPersisted.json.value.content, 'persisted-ok')

  const readSession = await callApiRoute(routes, 'fs.read', { root: sessionDir, path: 'from-session.txt' })
  assert.equal(readSession.status, 200)
  assert.equal(readSession.json.value.content, 'session-ok')

  const deniedOutside = await callApiRoute(routes, 'fs.read', { root: outside, path: 'secret.txt' })
  assert.equal(deniedOutside.status, 403)
  assert.equal(deniedOutside.json.ok, false)

  // UI regression guardrails for Welcome smudge removal & DSH native Settings non-overlapping header.
  const stylesSource = await readFile(join(pkgRoot, 'src/client/styles.js'), 'utf8')
  assert.doesNotMatch(stylesSource, /\.iwb-welcome::before/, 'welcome screen must not paint a radial ::before smudge')
  assert.match(stylesSource, /\.iwb-settings-header\s*\{[^}]*position:\s*relative/, 'native settings header must not float transparently over scrolled rows')
  const editorAreaSource = await readFile(join(pkgRoot, 'src/client/EditorArea.jsx'), 'utf8')
  assert.match(editorAreaSource, /iwb-welcome-shortcuts/, 'welcome screen renders quick-action shortcut rows')
})
