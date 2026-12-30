/**
 * End-to-end regression suite for the DSH 0.4 CodeIntel overhaul:
 *   CI-01: DSH 0.4 `connection.admit` + `auth: 'required'` HTTP & WS fence
 *   CI-02: Cross-scope `Symbol.for(HOST_SERVICE)` discovery fallback
 *   CI-03: Lazy code-file LSP activation, tight-RAM approved start & O(1) intra-workspace session reuse
 *   CI-04: Polyglot JS+TS server deduplication & JS-only monorepo scope unification
 *   CI-05: Overhauled settings drawer, plugin `meta.title`, and modal template interpolation
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'esbuild'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EditorState } from '@codemirror/state'
import { API_PATH, API_PREFIX, apply } from '../src/index.js'
import { HOST_SERVICE } from '../src/contract/index.js'
import { LSP_WS_PATH } from '../src/host/lsp-ws.js'
import { encodeFrame } from '../src/host/lsp-frame.js'
import { resolveFileScopeOf } from '../src/host/lsp.js'
import { CodeIntelStore } from '../src/client/store.js'
import { completionBoostFor, faithfulResult } from '../src/client/lsp-completion.js'
import { CSS as CODEINTEL_CSS } from '../src/client/styles.js'
import { en, zh } from '../src/client/i18n.js'
import { makeManager, sleep, waitFor } from './lsp-fixtures.mjs'
import { EditorSeam } from '../../workbench/src/client/editor-seam.js'
import { createContract } from '../../workbench/src/client/contract.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let bundledUiPromise
function loadBundledUi() {
  if (bundledUiPromise !== undefined) return bundledUiPromise
  bundledUiPromise = (async () => {
    const dir = join(pkgRoot, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'codeintel-overhaul-ui.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: [
          "export { SettingsForm, CodeIntelSettings } from './src/client/settings.jsx'",
          "export { IndexDecision, MemoryDecision } from './src/client/decision.jsx'",
          "export { WorkbenchWorkspace } from './src/client/lsp-workspace.js'",
          "export { loadLspLibrary } from './src/client/lsp-lib.js'",
          "export { bindCodemirror } from './src/client/cm-runtime.js'",
          "export { clientForFile, configureLsp, shutdownLsp } from './src/client/lsp-session.js'",
        ].join('\n'),
        resolveDir: pkgRoot,
        loader: 'jsx',
        sourcefile: 'codeintel-overhaul-ui.jsx',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: ['node20'],
      external: ['react', 'react-dom', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives'],
      loader: { '.css': 'text' },
      jsx: 'transform',
      define: { 'process.env.NODE_ENV': '"production"' },
      outfile,
      logLevel: 'silent',
    })
    return import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)
  })()
  return bundledUiPromise
}

function fakeCore(root = 'C:\\work\\demo') {
  return {
    version: 1,
    getProjectRoot: () => root,
    getScopeRoot: () => root,
    readFile: async () => '',
    searchFiles: async () => ({ files: [] }),
    onProjectChanged: () => () => {},
    health: () => ({ ok: true }),
  }
}

function fakeDsh04Context({ core, profileDir = '' } = {}) {
  const routes = []
  const upgrades = []
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(key) {
      if (key === 'profileContext') return profileDir ? { dir: profileDir } : undefined
      return core
    },
    effect(execute) {
      const result = execute()
      if (typeof result === 'function') disposers.push(result)
      return () => {}
    },
    // Exact DSH 0.4.0-rc.2 shape: `admit` exists, `requestRejection` does NOT exist.
    connection: {
      admit: () => true,
    },
    workspaceRegistry: { list: () => [] },
    subprocess: {
      spawn() { throw new Error('unexpected spawn in mount test') },
    },
    webServer: {
      register(spec) { routes.push(spec); return () => {} },
      registerUpgrade(spec) { upgrades.push(spec); return () => {} },
    },
  }
  return { ctx, routes, upgrades, disposers }
}

function fakeHttpRequest(method, payload = {}, headers = {}) {
  const body = JSON.stringify(payload)
  return {
    method: 'POST',
    url: `${API_PREFIX}${method}`,
    headers: {
      host: '127.0.0.1:17890',
      'content-type': 'application/json',
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body)
    },
  }
}

function fakeHttpResponse() {
  return {
    statusCode: 0,
    body: null,
    headersSent: false,
    writeHead(status) { this.statusCode = status; this.headersSent = true },
    end(text) { this.body = text ? JSON.parse(text) : null },
    destroy() {},
  }
}

test('CI-01: DSH 0.4 connection.admit + auth:required serves in-app HTTP/WS and blocks cross-site confused deputy', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-ci01-'))
  const { ctx, routes, upgrades, disposers } = fakeDsh04Context({ core: fakeCore(), profileDir })
  try {
    apply(ctx)
    const route = routes.find(entry => entry.kind === 'prefix')
    assert.ok(route, 'HTTP prefix route registered')
    assert.equal(route.path, API_PATH)
    assert.equal(route.auth, 'required', 'HTTP carrier declares auth: required for DSH 0.4')

    const upgrade = upgrades.find(entry => entry.path === LSP_WS_PATH)
    assert.ok(upgrade, 'WS upgrade route registered')
    assert.equal(upgrade.auth, 'required', 'WS carrier declares auth: required for DSH 0.4')

    // Valid same-host request succeeds without `connection.requestRejection`
    const okStatus = fakeHttpResponse()
    await route.handler(fakeHttpRequest('lsp.status', {}, { origin: 'http://127.0.0.1:17890' }), okStatus)
    assert.equal(okStatus.statusCode, 200)
    assert.equal(okStatus.body?.ok, true)

    const okSettings = fakeHttpResponse()
    await route.handler(fakeHttpRequest('settings.get'), okSettings)
    assert.equal(okSettings.statusCode, 200)
    assert.equal(okSettings.body?.ok, true)

    // Cross-site Fetch Metadata blocked with 403
    const crossSiteRes = fakeHttpResponse()
    await route.handler(fakeHttpRequest('lsp.status', {}, { 'sec-fetch-site': 'cross-site' }), crossSiteRes)
    assert.equal(crossSiteRes.statusCode, 403)

    // Mismatched Origin blocked on HTTP and WS upgrade
    const evilOriginRes = fakeHttpResponse()
    await route.handler(fakeHttpRequest('lsp.status', {}, { origin: 'https://evil.example' }), evilOriginRes)
    assert.equal(evilOriginRes.statusCode, 403)

    let destroyed = false
    const fakeSocket = {
      write() {},
      destroy() { destroyed = true },
    }
    upgrade.handler(
      { url: `${LSP_WS_PATH}?root=${encodeURIComponent('C:\\work\\demo')}`, headers: { host: '127.0.0.1:17890', origin: 'https://evil.example' } },
      fakeSocket,
      Buffer.alloc(0),
    )
    assert.equal(destroyed, true, 'WS upgrade immediately destroys socket on mismatched origin')
  } finally {
    for (const dispose of disposers) dispose()
    await rm(profileDir, { recursive: true, force: true })
  }
})

test('CI-02: cross-scope Symbol.for(HOST_SERVICE) fallback mounts surface when ctx.get returns undefined', () => {
  const sym = Symbol.for(HOST_SERVICE)
  const prev = globalThis[sym]
  globalThis[sym] = fakeCore()
  const { ctx, routes, upgrades, disposers } = fakeDsh04Context({ core: undefined })
  try {
    apply(ctx)
    assert.equal(routes.length, 1, 'mounts HTTP API via globalThis[Symbol.for(HOST_SERVICE)]')
    assert.equal(upgrades.length, 1, 'mounts WS relay via globalThis[Symbol.for(HOST_SERVICE)]')
  } finally {
    for (const dispose of disposers) dispose()
    if (prev === undefined) delete globalThis[sym]
    else globalThis[sym] = prev
  }
})

test('CI-03: lazy code-file LSP startup, tight-RAM approved start, and O(1) intra-workspace session reuse', async () => {
  const root = 'D:\\work\\poly-repo'
  const prevTransport = globalThis.__DSH_TRANSPORT__
  const prevFetch = globalThis.fetch
  const apiCalls = []
  let hostRunning = false

  globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'http://127.0.0.1:17890/' }
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/dsh-codeintel/api/')[1] ?? ''
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    apiCalls.push({ method, body })

    const reply = (value) => new Response(JSON.stringify({ ok: true, value }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

    if (method === 'settings.get') {
      return reply({
        lsp: {
          enabled: true,
          indexOnOpen: 'ask',
          indexedRoots: { [root]: { languageId: 'typescript', at: 1700000000000 } },
          servers: {},
        },
        shortcuts: {},
      })
    }
    if (method === 'lsp.servers') {
      return reply({
        available: [
          { languageId: 'typescript', command: 'typescript-language-server', source: 'bundled' },
          { languageId: 'python', command: 'basedpyright-langserver', source: 'bundled' },
        ],
        missing: [],
      })
    }
    if (method === 'lsp.resources') {
      // Simulate tight Windows RAM (836 MB available vs 1302 MB soft threshold)
      return reply({
        languageId: 'typescript',
        needMB: 868,
        availableBytes: 836 * 1024 * 1024,
        freeBytes: 836 * 1024 * 1024,
        thresholdBytes: 1302 * 1024 * 1024,
        hardFloorBytes: 256 * 1024 * 1024,
        hardFloorMB: 256,
        decision: 'tight',
      })
    }
    if (method === 'lsp.resolveFileScope') {
      return reply({
        scopeRoot: root,
        languageId: body.languageId === 'javascript' ? 'typescript' : body.languageId,
        poolKey: `${root.toLowerCase().replace(/\\/g, '/')}::typescript`,
      })
    }
    if (method === 'lsp.start') {
      hostRunning = true
      return reply({ state: 'starting', languageId: 'typescript', scopeRoot: root, processId: 4321 })
    }
    if (method === 'lsp.status') {
      return reply(hostRunning
        ? { state: 'ready', languageId: 'typescript', scopeRoot: root, processId: 4321, indexedRoots: [root], liveRoots: [root] }
        : { state: 'idle', languageId: '', scopeRoot: null, processId: 0, indexedRoots: [root], liveRoots: [] })
    }
    if (method === 'lsp.shutdown') {
      hostRunning = false
      return reply({ ok: true })
    }
    return reply({})
  }

  let currentDoc = null
  const seam = new EditorSeam({
    readDocument: () => currentDoc,
    reveal() {},
  })
  const fakeWbStore = {
    state: { root },
    editorSeam: seam,
    subscribe: () => () => {},
  }

  // O(1) contract reuse per WorkbenchStore across intra-workspace sessions
  const contractSession1 = createContract(fakeWbStore)
  const contractSession2 = createContract(fakeWbStore)
  assert.equal(contractSession1, contractSession2, 'same WorkbenchStore reuses identical contract instance across sessions')

  const store = new CodeIntelStore(key => zh[key] ?? key)
  try {
    store.attachContract(contractSession1)
    store.activate()
    await store.bootstrapSession()

    // 1. Welcome screen (no open document): ZERO lsp.start calls!
    assert.equal(apiCalls.filter(c => c.method === 'lsp.start').length, 0, 'Welcome screen spawns 0 LSP processes')

    // 2. Opening Markdown (`README.md`): still ZERO lsp.start calls!
    currentDoc = {
      uri: 'file:///D:/work/poly-repo/README.md',
      absolutePath: 'D:\\work\\poly-repo\\README.md',
      languageId: 'markdown',
      content: '# Hello\n',
      dirty: false,
    }
    store.setDocument(currentDoc)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(apiCalls.filter(c => c.method === 'lsp.start').length, 0, 'Markdown tab spawns 0 LSP processes')

    // 3. Opening TypeScript (`src/index.ts`): lazily triggers `lsp.start` with `force: true` on tight RAM for indexed root!
    currentDoc = {
      uri: 'file:///D:/work/poly-repo/src/index.ts',
      absolutePath: 'D:\\work\\poly-repo\\src\\index.ts',
      languageId: 'typescript',
      content: 'export const x: number = 1\n',
      dirty: false,
    }
    store.setDocument(currentDoc)
    await new Promise(r => setTimeout(r, 520))
    const starts = apiCalls.filter(c => c.method === 'lsp.start')
    assert.equal(starts.length, 1, 'Code file open triggers exactly 1 lsp.start')
    assert.equal(starts[0].body.force, true, 'Approved root passes force:true across tight-memory band')
    assert.equal(store.state.lsp.state, 'ready')

    // 4. Opening JavaScript (`scripts/build.mjs`) in same repo: reuses running TypeScript server (0 extra lsp.start)!
    currentDoc = {
      uri: 'file:///D:/work/poly-repo/scripts/build.mjs',
      absolutePath: 'D:\\work\\poly-repo\\scripts\\build.mjs',
      languageId: 'javascript',
      content: 'console.log(1)\n',
      dirty: false,
    }
    store.setDocument(currentDoc)
    await new Promise(r => setTimeout(r, 40))
    assert.equal(apiCalls.filter(c => c.method === 'lsp.start').length, 1, 'JS file reuses running TS server without spawning a second server')

    // 5. Intra-workspace session switch / sidebar collapse: suspendPolling stops background timers WITHOUT shutting down LSP
    assert.ok(store.lspPollTimer !== null, 'poll timer active while mounted')
    store.suspendPolling()
    assert.equal(store.lspPollTimer, null, 'poll timer suspended while unmounted')
    assert.equal(apiCalls.filter(c => c.method === 'lsp.shutdown').length, 0, 'warm LSP kept alive across intra-workspace session switch')

    // 6. Workspace eviction (`seam.dispose()`) tears down contract attachment cleanly
    seam.dispose()
    assert.equal(store.contract, null, 'EditorSeam.dispose() detaches contract on workspace eviction')
  } finally {
    store.dispose()
    globalThis.__DSH_TRANSPORT__ = prevTransport
    globalThis.fetch = prevFetch
  }
})

test('CI-04: resolveFileScopeOf unifies JS-only npm workspaces monorepo onto a single workspace root', async () => {
  const wsDir = await mkdtemp(join(tmpdir(), 'dsh-ci04-mono-'))
  try {
    await writeFile(join(wsDir, 'package.json'), JSON.stringify({
      name: 'js-monorepo',
      private: true,
      workspaces: ['packages/*'],
    }))
    const pkgA = join(wsDir, 'packages', 'pkg-a', 'src')
    const pkgB = join(wsDir, 'packages', 'pkg-b', 'src')
    await mkdir(pkgA, { recursive: true })
    await mkdir(pkgB, { recursive: true })
    await writeFile(join(wsDir, 'packages', 'pkg-a', 'package.json'), JSON.stringify({ name: 'pkg-a' }))
    await writeFile(join(wsDir, 'packages', 'pkg-b', 'package.json'), JSON.stringify({ name: 'pkg-b' }))
    const fileA = join(pkgA, 'index.js')
    const fileB = join(pkgB, 'helper.js')
    await writeFile(fileA, 'export const a = 1\n')
    await writeFile(fileB, 'export const b = 2\n')

    const scopeA = resolveFileScopeOf(wsDir, fileA, 'javascript')
    const scopeB = resolveFileScopeOf(wsDir, fileB, 'javascript')
    assert.equal(scopeA.scopeRoot, wsDir, 'pkg-a unifies onto JS monorepo root even without tsconfig.json')
    assert.equal(scopeB.scopeRoot, wsDir, 'pkg-b unifies onto JS monorepo root even without tsconfig.json')
    assert.equal(scopeA.poolKey, scopeB.poolKey, 'sibling JS packages share one typescript-language-server poolKey')
  } finally {
    await rm(wsDir, { recursive: true, force: true })
  }
})

test('CI-05: plugin meta.title, seconds-based request timeout, progressive advanced drawer, and decision modal interpolation', async () => {
  const zhManifest = JSON.parse(await readFile(join(pkgRoot, 'locale', 'zh.json'), 'utf8'))
  const enManifest = JSON.parse(await readFile(join(pkgRoot, 'locale', 'en.json'), 'utf8'))
  assert.equal(zhManifest.meta?.title, 'IDE 代码智能')
  assert.equal(enManifest.meta?.title, 'IDE Code Intelligence')
  assert.equal(zh['settings.lspRequestTimeout'], '单次请求超时 (秒)')
  assert.equal(en['settings.lspRequestTimeout'], 'Request timeout (seconds)')

  const ui = await loadBundledUi()
  const t = key => zh[key] ?? key
  const tpl = (key, vars = {}) => String(t(key)).replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`))
  const fakeStore = {
    t,
    tpl,
    loadLspServers: async () => {},
    loadLspResources: async () => {},
    updateSettings: async () => {},
    resolveIndexDecision() {},
    resolveMemoryDecision() {},
  }

  const settingsHtml = renderToStaticMarkup(React.createElement(ui.SettingsForm, {
    store: fakeStore,
    state: {
      degraded: false,
      settings: {
        lsp: {
          enabled: true,
          indexOnOpen: 'ask',
          idlePolicy: 'after',
          autoExit: true,
          memoryLimitMB: 2048,
          budgetRatio: 0.25,
          requestTimeoutMs: 30000,
          cancelAfterMs: 60000,
          servers: {},
        },
        shortcuts: { goToDefinition: 'F12', findUsages: 'Alt+F7', findUsagesText: 'Alt+F8', complete: 'Ctrl+Space' },
      },
      lsp: {
        servers: {
          available: [{ languageId: 'typescript', command: 'typescript-language-server', source: 'bundled' }],
          missing: [{ languageId: 'rust', command: 'rust-analyzer', hint: '需要安装 rust-analyzer', toolchain: { installable: true } }],
        },
        resources: null,
      },
    },
  }))
  assert.match(settingsHtml, /<details class="iwb-settings-advanced">/, 'advanced parameters tucked into collapsed details drawer')
  assert.match(settingsHtml, /1 \/ 2 已就绪/, 'language server matrix displays ready/total badge')
  assert.match(settingsHtml, /单次请求超时 \(秒\)/, 'timeout label clearly states seconds')
  assert.match(settingsHtml, /上限 2048 MB · 占比 25% · 超时 30s/, 'advanced drawer summary pill renders live values')

  const indexModalHtml = renderToStaticMarkup(React.createElement(ui.IndexDecision, {
    store: fakeStore,
    state: {
      indexDecision: { path: 'D:\\work\\demo-app', name: 'demo-app', language: 'typescript', needMB: 868 },
    },
  }))
  assert.match(indexModalHtml, /为 demo-app 启用语义分析/)
  assert.match(indexModalHtml, /TypeScript/)
  assert.doesNotMatch(indexModalHtml, /\{(name|language|time)\}/, 'no uninterpolated placeholders in IndexDecision')

  const memModalHtml = renderToStaticMarkup(React.createElement(ui.MemoryDecision, {
    store: fakeStore,
    state: {
      memoryDecision: { path: 'D:\\work\\demo-app', name: 'demo-app', language: 'typescript', freeMB: 836, needMB: 1302 },
    },
  }))
  assert.match(memModalHtml, /836/)
  assert.match(memModalHtml, /1302/)
  assert.doesNotMatch(memModalHtml, /\{(free|language|need)\}/, 'no uninterpolated placeholders in MemoryDecision')
})

test('CI-06: focused forced LSP on tight-RAM machine does NOT self-suspend after 1s and only yields below physical hardFloor', async () => {
  const MB = 1024 * 1024
  // 1100 MB free: well above 256 MB hard floor, inside TypeScript's tight band
  // (< 1302 MB soft threshold), AND below TypeScript's 2048 MB ceiling so
  // `safeAvailableBytes === 0` right from t=0s!
  let freeBytes = 1100 * MB
  const fixture = makeManager({
    lsp: { idleTimeoutMs: 600000, requestTimeoutMs: 100, memoryHardFloorMB: 256 },
    readMemory: () => ({ totalBytes: 16 * 1024 ** 3, freeBytes }),
  })
  const root = join(tmpdir(), `iwb-ci06-tight-${Date.now()}`)
  const detachSink = fixture.manager.attachSink(root, { send() {}, control() {} })
  try {
    await fixture.manager.start({ root, languageId: 'typescript', force: true })
    fixture.handle().stdout.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })))
    assert.ok(await waitFor(() => fixture.manager.stateOf(root).state === 'ready', 3000))

    // Wait > 1.3s so multiple 1-second pressure-valve watchdog ticks execute:
    // the focused forced server MUST stay ready (zero silent disconnect!).
    await sleep(1350)
    assert.equal(fixture.manager.stateOf(root).state, 'ready', 'focused forced server survives pressure check while 1100 MB free RAM remains')
    assert.equal(fixture.handle().terminateCalls, 0)

    // Only when actual physical free RAM drops below the 256 MB hard floor does it yield.
    freeBytes = 128 * MB
    assert.ok(await waitFor(() => fixture.manager.stateOf(root).state === 'suspended', 3500), 'yields when physical free RAM drops below 256 MB hard floor')

    // Restore tight-band RAM (1100 MB) and send a semantic request to wake it:
    // `#wakeSession` preserves `session.force === true` so it wakes cleanly instead of degrading!
    freeBytes = 1100 * MB
    fixture.manager.relayToServer(root, JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'textDocument/hover',
      params: { textDocument: { uri: 'file:///demo/app.ts' }, position: { line: 0, character: 0 } },
    }))
    assert.ok(await waitFor(() => ['starting', 'building', 'ready'].includes(fixture.manager.stateOf(root).state), 3000), 'wakes cleanly across tight memory using preserved force flag')
  } finally {
    detachSink()
    await fixture.manager.shutdown({ root }).catch(() => {})
  }
})

test('CI-07: WorkbenchWorkspace re-announces didOpen when handshake is interrupted before completion', async () => {
  const cmState = await import('@codemirror/state')
  const cmView = await import('@codemirror/view')
  const cmAuto = await import('@codemirror/autocomplete')
  const cmLang = await import('@codemirror/language')
  const ui = await loadBundledUi()
  ui.bindCodemirror({ state: cmState, view: cmView, autocomplete: cmAuto, language: cmLang })
  await ui.loadLspLibrary()

  let resolveInit = null
  const makeInit = () => new Promise(res => { resolveInit = res })
  const didOpens = []
  const fakeClient = {
    connected: true,
    initializing: makeInit(),
    didOpen(file) { didOpens.push(file.uri) },
    didClose() {},
  }
  const fakeStore = {
    state: { root: 'D:\\work\\reme', lsp: { scopeRoot: 'D:\\work\\reme' }, documents: [] },
    t: k => k,
  }
  const ws = new ui.WorkbenchWorkspace(fakeClient, fakeStore, {})
  ws.openFile('file:///D:/work/reme/agent.py', 'python', { state: { doc: { toString: () => 'x = 1\n' } } })
  assert.equal(didOpens.length, 1, 'initial didOpen queued on handshake #1')

  // Simulate `disconnect()` + `connect()` BEFORE handshake #1 resolved:
  ws.disconnected()
  fakeClient.initializing = makeInit()
  ws.connected()
  assert.equal(didOpens.length, 2, 're-announces didOpen on fresh handshake after interrupted handshake #1')

  // Once handshake #2 resolves, a later reconnect does NOT duplicate didOpen (host #reopenDocuments owns it):
  resolveInit(null)
  await sleep(10)
  ws.disconnected()
  fakeClient.initializing = makeInit()
  ws.connected()
  assert.equal(didOpens.length, 2, 'completed handshake does not send duplicate didOpen on reconnect')
})

test('CI-08: primaryLspSnapshot stays isolated when polling pooled secondary language in multi-project workspace', async () => {
  const root = 'D:\\work\\container-root'
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/dsh-codeintel/api/')[1] ?? ''
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    const reply = (value) => new Response(JSON.stringify({ ok: true, value }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (method === 'lsp.status') {
      if (body.poolLanguage === 'python') {
        return reply({
          state: 'ready',
          languageId: 'python',
          scopeRoot: 'D:\\work\\container-root\\qa-sandbox',
          processId: 9002,
        })
      }
      return reply({
        state: 'ready',
        languageId: 'typescript',
        scopeRoot: 'D:\\work\\container-root\\dsh-ide-workbench',
        processId: 9001,
      })
    }
    return reply({})
  }

  const store = new CodeIntelStore(k => k)
  try {
    store.set({ root })
    await store.refreshLspStatus()
    assert.equal(store.primaryLanguageId(), 'typescript')
    assert.equal(store.primaryProcessId(), 9001)

    // Switch active tab to pooled Python sub-project and poll status:
    store.activeFileScope = { scopeRoot: 'D:\\work\\container-root\\qa-sandbox', poolLanguage: 'python' }
    await store.refreshLspStatus()
    assert.equal(store.state.lsp.languageId, 'python', 'status bar mirrors active pooled Python server')
    assert.equal(store.primaryLanguageId(), 'typescript', 'primary TypeScript identity preserved intact')
    assert.equal(store.primaryProcessId(), 9001, 'primary processId preserved so watchServerProcess does not false-reset')
  } finally {
    store.dispose()
    globalThis.fetch = prevFetch
  }
})

test('CI-09: status dot CSS specificity, outer cm-tooltip-hover styling, and prefix-first completion ranking', () => {
  // 1. Status dot tone classes beat `.iwb-status-item.iwb-lsp-status` (0,2,0 -> 0,3,0)
  assert.match(CODEINTEL_CSS, /\.iwb-status-item\.iwb-lsp-status\.iwb-lsp-status-ready\s*\{\s*color:\s*var\(--iwb-success\)/)
  assert.match(CODEINTEL_CSS, /\.iwb-status-item\.iwb-lsp-status\.iwb-lsp-status-warn\s*\{\s*color:\s*var\(--iwb-warn\)/)
  assert.match(CODEINTEL_CSS, /\.iwb-status-item\.iwb-lsp-status\.iwb-lsp-status-error\s*\{\s*color:\s*var\(--iwb-error\)/)

  // 2. Outer `.cm-tooltip` & `.cm-tooltip.cm-tooltip-hover` are styled directly (not only `.cm-tooltip.cm-lsp-hover-tooltip`)
  assert.match(CODEINTEL_CSS, /\.iwb-codemirror\s+\.cm-tooltip\s*\{/)
  assert.match(CODEINTEL_CSS, /\.iwb-codemirror\s+\.cm-tooltip\.cm-tooltip-hover\s*\{/)
  assert.doesNotMatch(CODEINTEL_CSS, /\.cm-tooltip\.cm-lsp-hover-tooltip/, 'never assumes .cm-tooltip and .cm-lsp-hover-tooltip live on the same DOM node')

  // 3. Smart prefix-first + sortText completion ranking for `im`
  const state = EditorState.create({ doc: 'im' })
  const ranked = faithfulResult({
    from: 0,
    to: 2,
    options: [
      { label: 'RuntimeError', sortText: '09.RuntimeError' },
      { label: '__import__', sortText: '05.__import__' },
      { label: 'ImportError', sortText: '03.ImportError' },
      { label: 'import', sortText: '00.import' },
    ],
  }, { state, pos: 2 })
  const byLabel = Object.fromEntries(ranked.options.map(o => [o.label, o.boost]))
  assert.ok(byLabel.import > byLabel.ImportError, `exact case prefix (${byLabel.import}) > case-insensitive prefix (${byLabel.ImportError})`)
  assert.ok(byLabel.ImportError > byLabel.__import__, `public prefix (${byLabel.ImportError}) > dunder prefix (${byLabel.__import__})`)
  assert.ok(byLabel.__import__ > 0, `dunder prefix (${byLabel.__import__}) stays positive`)
  assert.ok(byLabel.RuntimeError < 0, `mid-word fuzzy noise RuntimeError (${byLabel.RuntimeError}) is demoted negative`)
  assert.ok(completionBoostFor({ label: 'initModel' }, 'im', 5) > completionBoostFor({ label: 'RuntimeError' }, 'im', 5), 'camelCase initialism beats arbitrary substring')
})
