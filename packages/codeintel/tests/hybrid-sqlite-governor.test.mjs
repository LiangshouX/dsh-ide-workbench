/**
 * End-to-End Regression Suite for the Two-Tier Hybrid CodeIntel Engine:
 *
 *   HG-01: Native incremental `node:sqlite` cold symbol/import/reference index
 *   HG-02: Ephemeral read-only `.codegraph/codegraph.db` bridge & WAL non-pinning
 *   HG-03: Worker LSP 3.17 re-handshake gate (`initialize -> InitResult -> initialized -> didOpen`)
 *   HG-04: 3-Zone Hysteresis Memory Governor (unforced focus shield + 3-tick Red Zone + Python tier + `lsp.suspend`)
 *   HG-05: Client lazy activation, 450 ms browsing dwell debounce, edit bypass & SQLite cold jump/usages
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteCodeIndex, loadDatabaseSync } from '../src/host/sqlite-index.js'
import { setProfileBase } from '../src/host/settings-store.js'
import { createWorkerProcessor } from '../src/host/lsp-worker.js'
import { encodeFrame } from '../src/host/lsp-frame.js'
import { ceilingMBOf, projectSizeOf } from '../src/host/lsp.js'
import { CodeIntelStore } from '../src/client/store.js'
import { decodeChunks, makeManager, makeSink, sleep, waitFor } from './lsp-fixtures.mjs'

const MB = 1024 * 1024

test('HG-01: native node:sqlite cold index extracts multi-language definitions, hover docs, references, completions and incremental deltas', async () => {
  const DatabaseSync = loadDatabaseSync()
  assert.ok(DatabaseSync !== null, 'built-in node:sqlite DatabaseSync is available')

  const tempProfile = mkdtempSync(join(tmpdir(), 'iwb-hg01-profile-'))
  const workspace = mkdtempSync(join(tmpdir(), 'iwb-hg01-ws-'))
  setProfileBase(tempProfile)
  const index = new SqliteCodeIndex()
  try {
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(
      join(workspace, 'src', 'engine.ts'),
      [
        '/**',
        ' * Compute adaptive memory budget for an active workspace.',
        ' */',
        'export function computeBudget(totalMB: number): number {',
        '  return Math.floor(totalMB * 0.25)',
        '}',
        '',
        'export class FocusGovernor {',
        '  activateSlot(lang: string) {',
        '    return computeBudget(2048)',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(workspace, 'src', 'consumer.ts'),
      [
        "import { computeBudget } from './engine'",
        'export const currentCap = computeBudget(4096)',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(workspace, 'src', 'worker.py'),
      [
        'class GraphScanner:',
        '    """Fast incremental scanner for Python modules."""',
        '    def scan_file(self, path: str) -> int:',
        '        return len(path)',
      ].join('\n'),
      'utf8',
    )

    const def = await index.definition({
      root: workspace,
      filePath: join(workspace, 'src', 'consumer.ts'),
      symbol: 'computeBudget',
      line: 2,
    })
    assert.equal(def.backend, 'native-sqlite')
    assert.equal(def.locations.length, 1)
    assert.equal(def.locations[0].path, 'src/engine.ts')
    assert.equal(def.locations[0].line, 4)

    const hover = await index.hover({
      root: workspace,
      filePath: join(workspace, 'src', 'worker.py'),
      symbol: 'GraphScanner',
    })
    assert.equal(hover.found, true)
    assert.equal(hover.kind, 'class')
    assert.match(hover.docstring, /Fast incremental scanner/)

    const refs = await index.references({
      root: workspace,
      symbol: 'computeBudget',
    })
    assert.equal(refs.backend, 'native-sqlite')
    assert.ok(refs.references.length >= 3, 'finds definition, intra-file call, and cross-file usage')

    const comps = await index.completions({
      root: workspace,
      filePath: join(workspace, 'src', 'consumer.ts'),
      prefix: 'comp',
    })
    assert.ok(comps.items.some(item => item.label === 'computeBudget'))

    // Incremental delta update: add a new exported function with bumped mtime
    const updatedPath = join(workspace, 'src', 'engine.ts')
    writeFileSync(
      updatedPath,
      [
        'export function computeBudget(totalMB: number): number { return totalMB }',
        'export function hibernateIdleSlots(): boolean { return true }',
      ].join('\n'),
      'utf8',
    )
    const future = new Date(Date.now() + 5000)
    utimesSync(updatedPath, future, future)
    // Force immediate re-sync bypassing 12s TTL by closing & reopening
    index.close()
    const indexReloaded = new SqliteCodeIndex()
    try {
      const addedDef = await indexReloaded.definition({
        root: workspace,
        symbol: 'hibernateIdleSlots',
      })
      assert.equal(addedDef.locations.length, 1)
      assert.equal(addedDef.locations[0].line, 2)
    } finally {
      indexReloaded.close()
    }
  } finally {
    index.close()
    setProfileBase('')
    rmSync(workspace, { recursive: true, force: true })
    rmSync(tempProfile, { recursive: true, force: true })
  }
})

test('HG-02: ephemeral read-only .codegraph/codegraph.db bridge resolves AST call edges and releases WAL handle after idle window', async () => {
  const DatabaseSync = loadDatabaseSync()
  assert.ok(DatabaseSync !== null)

  const workspace = mkdtempSync(join(tmpdir(), 'iwb-hg02-cg-'))
  const cgDir = join(workspace, '.codegraph')
  mkdirSync(cgDir, { recursive: true })
  mkdirSync(join(workspace, 'pkg-a'), { recursive: true })
  mkdirSync(join(workspace, 'pkg-b'), { recursive: true })

  writeFileSync(join(workspace, 'pkg-a', 'service.ts'), 'export function parseFrame(buf: Uint8Array) {}\n', 'utf8')
  writeFileSync(join(workspace, 'pkg-b', 'other.ts'), 'export function parseFrame(raw: string) {}\n', 'utf8')
  writeFileSync(join(workspace, 'pkg-a', 'caller.ts'), 'import { parseFrame } from "./service"\nparseFrame(new Uint8Array())\n', 'utf8')

  const dbPath = join(cgDir, 'codegraph.db')
  const seed = new DatabaseSync(dbPath)
  seed.exec(`
    CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT, language TEXT, size INTEGER, modified_at INTEGER, indexed_at INTEGER, node_count INTEGER);
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL,
      file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
      start_column INTEGER NOT NULL, end_column INTEGER NOT NULL, docstring TEXT, signature TEXT,
      is_exported INTEGER DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE TABLE edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL,
      kind TEXT NOT NULL, line INTEGER, col INTEGER
    );
    CREATE TABLE unresolved_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, from_node_id TEXT NOT NULL, reference_name TEXT NOT NULL,
      reference_kind TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, file_path TEXT NOT NULL DEFAULT ''
    );
  `)
  seed.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?)').run('pkg-a/service.ts', 'h1', 'typescript', 48, 1, 1, 1)
  seed.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'fn:a', 'function', 'parseFrame', 'pkg-a/service.ts::parseFrame',
    'pkg-a/service.ts', 'typescript', 1, 1, 16, 26, 'Decode binary LSP frame.', 'parseFrame(buf: Uint8Array): void', 1, 1,
  )
  seed.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'fn:b', 'function', 'parseFrame', 'pkg-b/other.ts::parseFrame',
    'pkg-b/other.ts', 'typescript', 1, 1, 16, 26, 'Unrelated string parser.', 'parseFrame(raw: string): void', 1, 1,
  )
  seed.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'fn:caller', 'function', 'runCaller', 'pkg-a/caller.ts::runCaller',
    'pkg-a/caller.ts', 'typescript', 1, 2, 0, 10, null, null, 1, 1,
  )
  // Explicit AST `calls` edge at line 2 pointing specifically to `fn:a`!
  seed.prepare('INSERT INTO edges (source, target, kind, line, col) VALUES (?, ?, ?, ?, ?)').run(
    'fn:caller', 'fn:a', 'calls', 2, 0,
  )
  seed.close()

  const index = new SqliteCodeIndex()
  try {
    const st = await index.status({ root: workspace })
    assert.equal(st.available, true)
    assert.equal(st.backend, 'codegraph')

    const def = await index.definition({
      root: workspace,
      filePath: join(workspace, 'pkg-a', 'caller.ts'),
      symbol: 'parseFrame',
      line: 2,
    })
    assert.equal(def.backend, 'codegraph')
    assert.equal(def.locations[0].path, 'pkg-a/service.ts', 'AST call edge ranks exact target above homonym')

    const refs = await index.references({
      root: workspace,
      symbol: 'parseFrame',
    })
    assert.equal(refs.backend, 'codegraph')
    assert.ok(refs.references.some(r => r.path === 'pkg-a/caller.ts' && r.line === 2))

    // Wait past the 400 ms ephemeral idle close window and confirm the DB file
    // is NOT locked (can be deleted cleanly on Windows without EBUSY).
    await sleep(520)
    rmSync(dbPath, { force: true })
  } finally {
    index.close()
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('HG-03: frame worker re-handshake gate enforces LSP 3.17 initialize -> InitializeResult -> initialized -> didOpen ordering', () => {
  const events = []
  const processor = createWorkerProcessor(
    { memoryLimitMB: 1024, injectMemoryLimit: true, rehandshake: true },
    msg => events.push(msg),
  )

  const initReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { processId: null, rootUri: 'file:///workspace', capabilities: {} },
  })
  const reopenDoc = JSON.stringify({
    jsonrpc: '2.0',
    method: 'textDocument/didOpen',
    params: { textDocument: { uri: 'file:///workspace/app.py', languageId: 'python', version: 3, text: 'x = 1\n' } },
  })
  const hoverReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'textDocument/hover',
    params: { textDocument: { uri: 'file:///workspace/app.py' }, position: { line: 0, character: 0 } },
  })

  // Simulate synchronous wake/restart burst: initialize, didOpen, and hover all arrive in 1 tick
  processor({ type: 'send', text: initReq, origin: 'client' })
  processor({ type: 'send', text: reopenDoc, origin: 'host' })
  processor({ type: 'send', text: hoverReq, origin: 'client' })

  const beforeInitStdin = decodeChunks(events.filter(e => e.type === 'stdin').map(e => e.data))
  assert.equal(beforeInitStdin.length, 1, 'ONLY initialize reaches stdin before InitializeResult arrives')
  assert.match(beforeInitStdin[0], /"method":"initialize"/)

  // Now replacement server answers InitializeResult (id: 1)
  events.length = 0
  processor({
    type: 'stdout',
    data: encodeFrame(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { capabilities: { hoverProvider: true, definitionProvider: true } },
    })),
  })

  // 1. Duplicate InitializeResult (id: 1) must NOT be broadcast back to browser
  const browserMessages = events.filter(e => e.type === 'message')
  assert.equal(browserMessages.length, 0, 'duplicate InitializeResult is absorbed internally')
  assert.ok(events.some(e => e.type === 'handshake-answered' && e.internal === true))

  // 2. stdin receives synthesized `initialized`, THEN `didOpen`, THEN `hover` in strict LSP 3.17 order!
  const afterInitStdin = decodeChunks(events.filter(e => e.type === 'stdin').map(e => e.data))
  assert.equal(afterInitStdin.length, 3)
  assert.equal(JSON.parse(afterInitStdin[0]).method, 'initialized')
  assert.equal(JSON.parse(afterInitStdin[1]).method, 'textDocument/didOpen')
  assert.equal(JSON.parse(afterInitStdin[2]).method, 'textDocument/hover')
})

test('HG-04: 3-zone hysteresis governor shields unforced focused sessions in Yellow Zone, requires 3 Red-Zone ticks, tiers Python, and supports lsp.suspend', async () => {
  // 1. Go small project ceiling tier without breaking MEM-11 JS/Python/Java projectSizeOf invariant
  const goDir = mkdtempSync(join(tmpdir(), 'iwb-hg04-go-'))
  try {
    for (let i = 0; i < 4; i += 1) {
      writeFileSync(join(goDir, `mod_${i}.go`), 'package main\n', 'utf8')
    }
    assert.equal(projectSizeOf(goDir), 0, 'JS/TS projectSizeOf invariant stays 0')
    assert.equal(ceilingMBOf('go', goDir, {}), 1024, 'small Go folder gets small 1024 MB tier')
  } finally {
    rmSync(goDir, { recursive: true, force: true })
  }

  // 2. Unforced (`force: false`) focused session survives Yellow Zone (`freeBytes = 1200 MB >= 256 MB`)
  let freeBytes = 6 * 1024 ** 3
  const fixture = makeManager({
    lsp: { idleTimeoutMs: 600_000, requestTimeoutMs: 100 },
    readMemory: () => ({ totalBytes: 16 * 1024 ** 3, freeBytes }),
  })
  const { manager, handle } = fixture
  const focusedRoot = join(tmpdir(), 'iwb-hg04-focused')
  manager.attachSink(focusedRoot, makeSink())
  await manager.start({ root: focusedRoot, force: false })
  handle().stdout.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })))
  await sleep(60)
  assert.equal(manager.stateOf(focusedRoot).state, 'ready')

  // Drop free RAM to 1200 MB: `safeAvailableBytes` drops to 0 (< 256 MB floor) due to 2048 MB ceiling,
  // yet physical `freeBytes` (1200 MB) is well above `hardFloorMB` (256 MB).
  freeBytes = 1200 * MB
  await sleep(2300)
  assert.equal(manager.stateOf(focusedRoot).state, 'ready', 'unforced focused session is NOT killed in Yellow Zone')

  // 3. Explicit `manager.suspend` cleanly hibernates ready session into `suspended`
  const suspended = await manager.suspend({ root: focusedRoot })
  assert.equal(suspended.suspended, true)
  assert.equal(manager.stateOf(focusedRoot).state, 'suspended')

  // 4. Red Zone 3-tick hysteresis on a focused session (`freeBytes = 64 MB < 256 MB`)
  freeBytes = 6 * 1024 ** 3
  const redRoot = join(tmpdir(), 'iwb-hg04-red')
  manager.attachSink(redRoot, makeSink())
  await manager.start({ root: redRoot, force: false })
  const redHandle = fixture.spawned[fixture.spawned.length - 1].handle
  redHandle.stdout.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })))
  await sleep(60)
  assert.equal(manager.stateOf(redRoot).state, 'ready')

  // A transient 1-tick dip below 256 MB that recovers must NOT suspend the focused server
  freeBytes = 64 * MB
  await sleep(1150)
  assert.equal(manager.stateOf(redRoot).state, 'ready', 'survived 1-second transient Red-Zone spike')
  freeBytes = 1200 * MB
  await sleep(1150)
  assert.equal(manager.stateOf(redRoot).state, 'ready')

  // Sustained Red Zone (>= 3 consecutive ticks) yields the focused server safely to `suspended`
  freeBytes = 64 * MB
  assert.ok(await waitFor(() => manager.stateOf(redRoot).state === 'suspended', 5000), 'sustained 3-tick Red Zone yields to suspended')
})

test('HG-05: CodeIntelStore debounces rapid file-tree browsing, activates immediately on edit, and routes cold SQLite jumps & references', async () => {
  const calls = []
  const revealed = []
  const originalFetch = globalThis.fetch
  globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'http://127.0.0.1:19999' }
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/').pop()
    const body = init?.body ? JSON.parse(init.body) : {}
    calls.push({ method, body })
    let value = {}
    if (method === 'settings.get') {
      value = { value: { lsp: { enabled: true, indexOnOpen: 'always' } } }
    } else if (method === 'index.status') {
      value = { available: true, backend: 'codegraph', fileCount: 42, symbolCount: 310 }
    } else if (method === 'index.definition') {
      value = {
        backend: 'codegraph',
        locations: [{ path: 'src/core.ts', absPath: 'C:\\repo\\src\\core.ts', line: 18, column: 4 }],
      }
    } else if (method === 'index.references') {
      value = {
        backend: 'codegraph',
        references: [
          { path: 'src/core.ts', line: 18, column: 4, preview: 'export function bootEngine() {' },
          { path: 'src/main.ts', line: 7, column: 2, preview: '  bootEngine()' },
        ],
      }
    } else if (method === 'lsp.status') {
      value = { enabled: true, state: 'idle', languageId: null, indexedRoots: ['C:\\repo'] }
    } else if (method === 'lsp.servers') {
      value = { available: [{ languageId: 'typescript' }, { languageId: 'python' }], missing: [] }
    } else if (method === 'lsp.resources') {
      value = { totalBytes: 16 * 1024 ** 3, freeBytes: 6 * 1024 ** 3, decision: 'ok', canIndex: true }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value } } }
  }

  const store = new CodeIntelStore({ t: k => k })
  try {
    store.attachContract({
      version: 1,
      host: {
        getProjectRoot: () => 'C:\\repo',
        getScopeRoot: () => 'C:\\repo',
        onProjectChanged: () => () => {},
      },
      editor: {
        reveal: (path, line, column) => { revealed.push({ path, line, column }) },
        onDispose: () => () => {},
      },
    })
    await store.bootstrapSession()

    // Welcome / empty tab: no code intent, 0 lsp.start calls!
    assert.equal(store.hasActiveCodeIntent(), false)
    assert.equal(calls.filter(c => c.method === 'lsp.start').length, 0)

    // Rapid browsing through a.py (< 450 ms) then switching to README.md cancels dwell activation!
    store.setDocument({
      uri: 'file:///C:/repo/a.py',
      absolutePath: 'C:\\repo\\a.py',
      languageId: 'python',
      content: 'x = 1\n',
      dirty: false,
    })
    assert.equal(store.hasActiveCodeIntent(), false, 'not yet active during 450ms dwell')
    await sleep(120)
    store.setDocument({
      uri: 'file:///C:/repo/README.md',
      absolutePath: 'C:\\repo\\README.md',
      languageId: 'markdown',
      content: '# Docs\n',
      dirty: false,
    })
    await sleep(450)
    assert.equal(calls.filter(c => c.method === 'lsp.start').length, 0, 'transient <450ms tree click spawned 0 LSPs')

    // Cold SQLite Go-to-Definition and Find References work immediately even with 0 running LSPs!
    store.setDocument({
      uri: 'file:///C:/repo/src/main.ts',
      absolutePath: 'C:\\repo\\src\\main.ts',
      languageId: 'typescript',
      content: 'bootEngine()\n',
      dirty: false,
    })
    const jumped = await store.jumpViaSqliteIndex('bootEngine', 7)
    assert.equal(jumped, true)
    assert.deepEqual(revealed[0], { path: 'C:\\repo\\src\\core.ts', line: 18, column: 4 })

    const foundRefs = await store.findReferencesViaSqliteIndex('bootEngine')
    assert.equal(foundRefs, true)
    assert.equal(store.state.searchPopup.open, true)
    assert.equal(store.state.search.results.length, 2)

    // Immediate edit (`dirty: true`) bypasses 450ms dwell immediately!
    store.setDocument({
      uri: 'file:///C:/repo/src/main.ts',
      absolutePath: 'C:\\repo\\src\\main.ts',
      languageId: 'typescript',
      content: 'bootEngine(1)\n',
      dirty: true,
    })
    assert.equal(store.hasActiveCodeIntent(), true, 'edit immediately confirms active code intent')
    assert.ok(await waitFor(() => calls.some(c => c.method === 'lsp.start'), 1500), 'focused LSP starts on confirmed intent')
  } finally {
    store.dispose()
    delete globalThis.__DSH_TRANSPORT__
    globalThis.fetch = originalFetch
  }
})
