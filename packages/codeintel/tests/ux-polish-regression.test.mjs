/**
 * Regression tests for real-machine CodeIntel UX & semantic usages polish:
 *   1. Per-directory code-index pause/re-enable & session-only skip (`本次跳过`)
 *   2. 3-source Hybrid Semantic Find Usages (LSP + SQLite AST + source-only whole-word)
 *      with 5-line context preview and strict exclusion of docs / pure comments
 *   3. Relative-to-absolute path canonicalization on SearchPopup jump to line/column
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SqliteCodeIndex, scanWorkspaceFiles } from '../src/host/sqlite-index.js'
import { serverRequestReplyFor } from '../src/host/lsp-worker.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let clientBundlePromise
async function loadClientBundle() {
  if (clientBundlePromise !== undefined) return clientBundlePromise
  clientBundlePromise = (async () => {
    const dir = join(pkgRoot, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'ux-polish-codeintel.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: `
export { CodeIntelStore } from './src/client/store.js'
export { LspStatus, LspDiagnosticsModal, diagnosticReasonTone, formatDiagnosticReason, showCancelButton, showReconnectButton } from './src/client/status.jsx'
export { ensurePooledLspClient, abortActiveClientConnections } from './src/client/lsp-session.js'
export { CodeIntelSettings } from './src/client/settings.jsx'
export { SearchPopup } from './src/client/SearchPopup.jsx'
export { zh, en } from './src/client/i18n.js'
`,
        resolveDir: pkgRoot,
        loader: 'jsx',
        sourcefile: 'ux-polish-codeintel-entry.jsx',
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
  return clientBundlePromise
}

test('UX-CI-01: workspaceOff renders [启用索引] instead of broken [重新连接], supports 1-click re-enable, and cancel is session-only', async () => {
  const mod = await loadClientBundle()
  const t = key => mod.zh[key] ?? key
  const rootA = 'D:\\Work\\DemoSubproject'
  const rpcCalls = []
  let savedSettings = {
    lsp: {
      enabled: true,
      indexOnOpen: 'ask',
      workspaceDefaults: { [rootA]: 'conservative' },
    },
  }

  globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'http://localhost/rpc' }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : {}
    const method = String(url).split('/').pop()
    rpcCalls.push({ method, body: parsedBody })
    if (method === 'settings.get') {
      return { ok: true, status: 200, async json() { return { ok: true, value: { value: savedSettings } } } }
    }
    if (method === 'settings.update') {
      const patch = parsedBody?.patch ?? {}
      savedSettings = {
        ...savedSettings,
        lsp: {
          ...savedSettings.lsp,
          ...(patch.lsp ?? {}),
          workspaceDefaults: patch.lsp?.workspaceDefaults ?? savedSettings.lsp.workspaceDefaults,
          memoryWarnedRoots: patch.lsp?.memoryWarnedRoots ?? savedSettings.lsp.memoryWarnedRoots,
        },
      }
      return { ok: true, status: 200, async json() { return { ok: true, value: { value: savedSettings } } } }
    }
    if (method === 'lsp.resources') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            value: { totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, decision: 'ok', canIndex: true, languageId: 'python' },
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value: { servers: [] } } } }
  }

  try {
    const contract = {
      version: 1,
      host: {
        getProjectRoot: () => rootA,
        getScopeRoot: () => 'D:\\Work',
        onProjectChanged: () => () => {},
      },
      editor: {
        reveal: () => {},
        onDispose: () => () => {},
      },
    }
    const store = new mod.CodeIntelStore({ contract, t })
    store.attachContract(contract)
    await store.init()

    assert.equal(store.isProjectIndexPaused(rootA), true, 'recognizes skipped subdirectory')
    assert.equal(mod.showReconnectButton('workspaceOff', true), false, 'broken reconnect button hidden on workspaceOff')

    store.set({
      root: rootA,
      settings: savedSettings,
      lsp: { ...store.state.lsp, state: 'idle', enabled: true },
    })
    const statusHtml = renderToStaticMarkup(React.createElement(mod.LspStatus, {
      store,
      state: store.state,
    }))
    assert.match(statusHtml, /启用索引/, 'renders dedicated [启用索引] button in status bar')
    assert.doesNotMatch(statusHtml, /重新连接/, 'does not render broken [重新连接] button when project is paused')

    // Settings page also exposes per-directory policy table with toggle & reset
    const settingsHtml = renderToStaticMarkup(React.createElement(mod.CodeIntelSettings, {
      contract,
      t,
      store,
    }))
    assert.match(settingsHtml, /项目目录索引策略/, 'renders per-directory index policy manager in settings')
    assert.match(settingsHtml, /DemoSubproject/, 'lists configured subdirectory rule')
    assert.match(settingsHtml, /恢复询问/, 'provides reset-to-ask action')

    // One-click re-enable restores indexing and starts LSP
    await store.enableWorkspaceIndex(rootA)
    assert.equal(store.isProjectIndexPaused(rootA), false)
    assert.equal(savedSettings.lsp.workspaceDefaults[rootA], 'build')
    assert.ok(rpcCalls.some(c => c.method === 'lsp.restart' || c.method === 'lsp.start'), 'restarts/starts LSP immediately on re-enable')

    // Session-only skip ('cancel' / '本次跳过') does NOT write 'conservative' to persisted workspaceDefaults
    const rootB = 'D:\\Work\\SecondSubproject'
    const decisionPromise = store.decideIndex(rootB)
    await new Promise(r => setTimeout(r, 30))
    assert.ok(store.state.indexDecision !== null, 'prompts once for unconfigured directory')
    store.resolveIndexDecision('cancel')
    const outcomeFirst = await decisionPromise
    assert.equal(outcomeFirst, 'cancel')
    assert.equal(savedSettings.lsp.workspaceDefaults[rootB], undefined, 'cancel does NOT permanently persist skip')

    store.dispose()
  } finally {
    delete globalThis.__DSH_TRANSPORT__
    globalThis.fetch = originalFetch
  }
})

test('UX-CI-02: 3-source Hybrid Semantic Find Usages merges cross-file Python imports/usages, excludes .md & comments, and jumps to exact line', async () => {
  const mod = await loadClientBundle()
  const t = key => mod.zh[key] ?? key
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-ux-usages-'))
  const cacheDir = join(tempRoot, '.sqlite-cache')
  const index = new SqliteCodeIndex({ cacheBaseDir: cacheDir })

  try {
    const pkgDir = join(tempRoot, 'reme', 'enumeration')
    await mkdir(pkgDir, { recursive: true })
    const enumFile = join(pkgDir, 'component_enum.py')
    const typeFile = join(pkgDir, 'component_type.py')
    const docFile = join(tempRoot, 'README.md')

    await writeFile(enumFile, [
      'from enum import Enum',
      '',
      'class ComponentEnum(str, Enum):',
      '    MEMORY = "memory"',
      '    TOOL = "tool"',
      '',
    ].join('\n'), 'utf8')

    await writeFile(typeFile, [
      '"""Extensible component type identifiers."""',
      'from typing import TypeAlias',
      'from .component_enum import ComponentEnum',
      '',
      '# ComponentEnum in a pure comment line should be excluded',
      'ComponentType: TypeAlias = ComponentEnum | str',
      '',
      'def component_type_name(value: ComponentType) -> str:',
      '    if isinstance(value, ComponentEnum):',
      '        return value.value',
      '    return str(value)',
      '',
    ].join('\n'), 'utf8')

    await writeFile(docFile, '# Architecture\nWe use `ComponentEnum` across plugins.\n', 'utf8')

    await index.ensureNativeSynced(tempRoot, { awaitInitial: true })

    const revealedCalls = []
    globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'http://localhost/rpc' }
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {}
      const method = String(url).split('/').pop()
      if (method === 'index.references') {
        const res = await index.references({
          root: body.root,
          filePath: body.filePath,
          symbol: body.symbol,
          limit: body.limit ?? 200,
        })
        return { ok: true, status: 200, async json() { return { ok: true, value: res } } }
      }
      return { ok: true, status: 200, async json() { return { ok: true, value: {} } } }
    }

    try {
      const contract = {
        version: 1,
        host: {
          getProjectRoot: () => tempRoot,
          getScopeRoot: () => tempRoot,
          onProjectChanged: () => () => {},
          // Simulate workspace whole-word search returning code + comment + markdown hits
          searchFiles: async () => ({
            files: [
              {
                path: 'reme/enumeration/component_enum.py',
                matches: [
                  { line: 3, column: 7, preview: 'class ComponentEnum(str, Enum):', before: [''], after: ['    MEMORY = "memory"'] },
                ],
              },
              {
                path: 'reme/enumeration/component_type.py',
                matches: [
                  { line: 3, column: 29, preview: 'from .component_enum import ComponentEnum', before: ['from typing import TypeAlias'], after: [''] },
                  { line: 5, column: 3, preview: '# ComponentEnum in a pure comment line should be excluded', before: [], after: [] },
                  { line: 6, column: 28, preview: 'ComponentType: TypeAlias = ComponentEnum | str', before: [], after: [] },
                  { line: 9, column: 26, preview: '    if isinstance(value, ComponentEnum):', before: ['def component_type_name(value: ComponentType) -> str:'], after: ['        return value.value'] },
                ],
              },
              {
                path: 'README.md',
                matches: [
                  { line: 2, column: 9, preview: 'We use `ComponentEnum` across plugins.', before: [], after: [] },
                ],
              },
            ],
            truncated: false,
          }),
        },
        editor: {
          reveal: (targetPath, line, column) => { revealedCalls.push({ targetPath, line, column }) },
          onDispose: () => () => {},
        },
      }

      const store = new mod.CodeIntelStore({ contract, t })
      store.attachContract(contract)
      store.set({ root: tempRoot })

      await store.findSemanticUsages({
        symbol: 'ComponentEnum',
        uri: pathToFileURL(enumFile).href,
        activePath: enumFile,
        line0: 2,
        character0: 8,
      })

      const results = store.state.search.results
      const allHits = results.flatMap(f => f.matches.map(m => ({ path: f.path, ...m })))

      assert.equal(allHits.length, 4, 'finds definition + import + type alias + isinstance call across both .py files')
      assert.ok(allHits.every(m => !m.path.endsWith('README.md')), 'excludes markdown documentation files')
      assert.ok(allHits.every(m => !(m.path.endsWith('component_type.py') && m.line === 5)), 'excludes pure comment line')
      assert.ok(allHits.some(m => m.path === 'reme/enumeration/component_type.py' && m.line === 3), 'includes cross-file import usage')
      assert.ok(allHits.some(m => m.path === 'reme/enumeration/component_type.py' && m.line === 9), 'includes isinstance semantic usage')

      // Verify SearchPopup renders semantic mode cleanly and resolves relative path + exact line on jump
      const popupHtml = renderToStaticMarkup(React.createElement(mod.SearchPopup, {
        store,
        state: store.state,
      }))
      assert.match(popupHtml, /ComponentEnum/, 'SearchPopup renders target symbol')
      assert.match(popupHtml, /component_type\.py/, 'SearchPopup lists cross-file Python usages')

      assert.equal(store.resolveProjectPath('reme/enumeration/component_type.py'), typeFile)
      store.openFile('reme/enumeration/component_type.py', { line: 9, column: 26 })
      assert.deepEqual(revealedCalls[0], {
        targetPath: 'reme/enumeration/component_type.py',
        line: 9,
        column: 26,
      })

      store.dispose()
    } finally {
      delete globalThis.__DSH_TRANSPORT__
      globalThis.fetch = originalFetch
    }
  } finally {
    index.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('UX-CI-03: LspDiagnosticsModal renders structured diagnostic card, suppresses trivial "ready" reason noise, and labels Close button properly', async () => {
  const mod = await loadClientBundle()
  const t = key => mod.zh[key] ?? key
  const store = new mod.CodeIntelStore({ t })
  store.set({
    root: 'D:\\Code\\Python\\REME-WORKPLACE',
    settings: { lsp: { enabled: true, workspaceDefaults: {} } },
    sqliteIndex: { available: true, backend: 'codegraph', symbolCount: 412, fileCount: 38 },
    lsp: {
      enabled: true,
      state: 'idle',
      detail: 'ready',
      consecutiveFailures: 0,
      consecutiveTimeouts: 0,
      resources: {
        availableBytes: 1946 * 1024 * 1024,
        needMB: 288,
        reservedBytes: 1014 * 1024 * 1024,
      },
    },
  })

  const html = renderToStaticMarkup(React.createElement(mod.LspDiagnosticsModal, {
    store,
    state: store.state,
    onClose: () => {},
  }))

  assert.match(html, /iwb-lsp-diag-card/, 'renders structured key-value card container')
  assert.match(html, /iwb-lsp-diag-status-pill/, 'renders semantic status pill badge')
  assert.doesNotMatch(html, /原因<\/span>/, 'suppresses trivial detail="ready" noise from Reason row')
  assert.doesNotMatch(html, /语义分析已关闭。/, 'never uses sentence "语义分析已关闭。" as the Close button label')
  assert.match(html, />关闭<\/button>/, 'uses clean "关闭" label on Close button')
  assert.match(html, /按需启用/, 'displays human-readable project index policy badge alongside project path')
  assert.match(html, /CodeGraph 已就绪/, 'surfaces local SQLite / CodeGraph cold index readiness')

  // Idle hibernation reason is localized in zh, uses calm info tone (never alarming error red), and wraps cleanly without inheriting statusbar nowrap
  store.patch('lsp', {
    state: 'suspended',
    languageId: 'python',
    detail: 'the language server was released to reclaim memory after a period of inactivity (this is not a failure)',
  })
  const suspendedHtml = renderToStaticMarkup(React.createElement(mod.LspDiagnosticsModal, {
    store,
    state: store.state,
    onClose: () => {},
  }))
  assert.match(suspendedHtml, /iwb-reason-info/, 'uses calm info tone for intentional idle sleep')
  assert.doesNotMatch(suspendedHtml, /iwb-reason-error/, 'never paints intentional idle sleep in error red')
  assert.match(suspendedHtml, /自动休眠并释放内存/, 'localizes idle hibernation detail in zh UI')
  assert.match(suspendedHtml, />Python<\/code>/, 'renders canonical language brand casing in state row')

  const stylesSrc = await readFile(join(pkgRoot, 'src/client/styles.js'), 'utf8')
  assert.match(stylesSrc, /\.iwb-lsp-diagnostics\s*\{[^}]*white-space:\s*normal/, 'resets inherited statusbar white-space: nowrap on LspDiagnosticsModal')
  assert.match(stylesSrc, /\.iwb-lsp-diag-reason-box\s*\{[^}]*overflow-wrap:\s*anywhere/, 'wraps long reason strings strictly inside the diagnostic card')

  store.dispose()
})

test('UX-CI-04: codeintel stylesheet never clobbers workbench .iwb-settings / .iwb-settings-modal, prevents black-on-black primary buttons, and formats language brand names', async () => {
  const mod = await loadClientBundle()
  const stylesSrc = await readFile(join(pkgRoot, 'src/client/styles.js'), 'utf8')

  assert.doesNotMatch(stylesSrc, /\.iwb-codeintel,\s*\.iwb-settings\s*\{/, 'never overwrites workbench .iwb-settings token scope')
  assert.doesNotMatch(stylesSrc, /\.iwb-modal\.iwb-settings-modal/, 'never shrinks workbench .iwb-settings-modal width')
  assert.doesNotMatch(stylesSrc, /^\.(?:iwb-modal|iwb-quick|iwb-textbtn|iwb-toast)\s*\{/m, 'shared standalone fallback rules use zero-specificity :where() so codeintel never clobbers workbench buttons or modal widths')
  assert.doesNotMatch(stylesSrc, /--iwb-on-accent:[^;]*#0d1117/, 'eliminates dark #0d1117 fallback that caused black-on-black primary buttons in light mode')
  assert.match(stylesSrc, /:where\(\.iwb-textbtn\.iwb-primary\)\s*\{[^}]*var\(--iwb-primary-bg/, 'uses unified brand primary button fill and white foreground')
  assert.match(stylesSrc, /\.iwb-settings-lang-badge-managed\s*\{[^}]*color:\s*var\(--iwb-brand\)/, 'managed language badge uses brand blue instead of monochrome host accent')

  const t = key => mod.zh[key] ?? key
  const store = new mod.CodeIntelStore({ t })
  store.set({
    settings: { lsp: { enabled: true } },
    lsp: {
      state: 'idle',
      servers: {
        available: [{ languageId: 'typescript', command: 'typescript-language-server', source: 'bundled' }],
        missing: [
          { languageId: 'cpp', command: 'clangd', toolchain: { installable: true, prerequisiteOk: true } },
          { languageId: 'go', command: 'gopls', toolchain: { installable: true, prerequisiteOk: false, prerequisiteHint: 'Install Go' } },
        ],
      },
    },
  })

  const html = renderToStaticMarkup(React.createElement(mod.CodeIntelSettings, {
    contract: null,
    t,
    store,
  }))

  assert.match(html, /data-brand="TypeScript"/, 'renders canonical TypeScript brand casing')
  assert.match(html, /data-brand="C \/ C\+\+"/, 'renders canonical C / C++ brand casing instead of Cpp')
  assert.match(html, /需 Go 环境/, 'replaces confusing disabled Go install button with explicit Go SDK prerequisite badge')

  store.dispose()
})

test('UX-CI-05: eliminates TDZ stuck rebuilding label, guarantees atomic stop-indexing safety, answers workspace/configuration openFilesOnly, and bounds SQLite scan', async () => {
  const mod = await loadClientBundle()
  const t = key => mod.zh[key] ?? key
  const workspaceRoot = 'D:\\Code\\Python\\REME-WORKPLACE'
  const subProjectRoot = 'D:\\Code\\Python\\REME-WORKPLACE\\ReMe'

  // 1. serverRequestReplyFor answers workspace/configuration with openFilesOnly for basedpyright
  const configReplyRaw = serverRequestReplyFor(JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'workspace/configuration',
    params: {
      items: [
        { section: 'basedpyright.analysis' },
        { section: 'python' },
        { section: 'other' },
      ],
    },
  }))
  assert.ok(configReplyRaw !== null, 'synthesizes reply for workspace/configuration')
  const configReply = JSON.parse(configReplyRaw)
  assert.equal(configReply.id, 42)
  assert.equal(configReply.result[0].diagnosticMode, 'openFilesOnly')
  assert.ok(Array.isArray(configReply.result[0].exclude) && configReply.result[0].exclude.includes('**/node_modules'))
  assert.equal(configReply.result[1].analysis.diagnosticMode, 'openFilesOnly')
  assert.deepEqual(configReply.result[2], {})

  const progressReplyRaw = serverRequestReplyFor(JSON.stringify({
    jsonrpc: '2.0',
    id: 'p-1',
    method: 'window/workDoneProgress/create',
    params: { token: 'idx-1' },
  }))
  assert.deepEqual(JSON.parse(progressReplyRaw), { jsonrpc: '2.0', id: 'p-1', result: null })

  // 2. Pooled restartLsp() never hits TDZ ReferenceError and never leaves dual status labels
  const rpcCalls = []
  let releaseShutdownGate = null
  let blockNextShutdown = false
  let hostState = 'building'

  globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'http://localhost/rpc' }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {}
    const method = String(url).split('/').pop()
    rpcCalls.push({ method, body })
    if (method === 'lsp.shutdown' && blockNextShutdown) {
      blockNextShutdown = false
      await new Promise(resolveGate => { releaseShutdownGate = resolveGate })
    }
    if (method === 'lsp.cancelIndex') {
      hostState = 'cancelled'
      return { ok: true, status: 200, async json() { return { ok: true, value: { state: 'cancelled' } } } }
    }
    if (method === 'lsp.status') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            value: {
              enabled: true,
              state: hostState,
              languageId: 'python',
              cancellable: hostState === 'building',
              buildingProgram: hostState === 'building',
              consecutiveFailures: 0,
              consecutiveTimeouts: 0,
            },
          }
        },
      }
    }
    if (method === 'lsp.resources') {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, value: { totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, decision: 'ok', canIndex: true, languageId: 'python' } }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value: { servers: [] } } } }
  }

  try {
    const contract = {
      version: 1,
      host: {
        getProjectRoot: () => workspaceRoot,
        getScopeRoot: () => workspaceRoot,
        onProjectChanged: () => () => {},
      },
      editor: {
        getActiveDocument: () => ({ path: `${subProjectRoot}\\judge.py`, languageId: 'python' }),
        reveal: () => {},
        onDispose: () => () => {},
      },
    }

    const store = new mod.CodeIntelStore({ contract, t })
    store.attachContract(contract)
    store.set({
      root: workspaceRoot,
      settings: { lsp: { enabled: true, workspaceDefaults: { [workspaceRoot]: 'build' } } },
      lsp: { ...store.state.lsp, enabled: true, state: 'ready', rebuilding: false },
    })
    store.activeFileScope = { scopeRoot: subProjectRoot, poolLanguage: 'python' }

    // Pooled restartLsp completes cleanly without throwing TDZ ReferenceError and clears rebuilding: false
    hostState = 'ready'
    await assert.doesNotReject(() => store.restartLsp())
    assert.equal(store.state.lsp.rebuilding, false, 'clears rebuilding flag after pooled restartLsp')

    // Even if rebuilding=true and state=idle/workspaceOff or state=ready simultaneously, LspStatus NEVER renders two .iwb-lsp-status-label spans
    store.set({
      root: workspaceRoot,
      settings: { lsp: { enabled: true, workspaceDefaults: { [workspaceRoot]: 'conservative' } } },
      lsp: { ...store.state.lsp, enabled: true, state: 'idle', rebuilding: true },
    })
    const offHtml = renderToStaticMarkup(React.createElement(mod.LspStatus, { store, state: store.state }))
    assert.equal((offHtml.match(/iwb-lsp-status-label/g) ?? []).length, 1, 'renders strictly a single status label span')
    assert.match(offHtml, /本项目未开启/, 'shows project disabled state')
    assert.doesNotMatch(offHtml, /正在重建索引/, 'never appends stuck rebuilding text next to workspaceOff')

    store.set({
      root: workspaceRoot,
      settings: { lsp: { enabled: true, workspaceDefaults: { [workspaceRoot]: 'build' } } },
      lsp: { ...store.state.lsp, enabled: true, state: 'ready', rebuilding: true },
    })
    const rebuildingOnlyHtml = renderToStaticMarkup(React.createElement(mod.LspStatus, { store, state: store.state }))
    assert.equal((rebuildingOnlyHtml.match(/iwb-lsp-status-label/g) ?? []).length, 1, 'renders strictly one label during rebuild')
    assert.doesNotMatch(rebuildingOnlyHtml, /语义分析：就绪/, 'never renders ready and rebuilding side-by-side')
    assert.match(rebuildingOnlyHtml, /正在重建索引/, 'shows rebuilding state cleanly')

    store.set({
      root: workspaceRoot,
      settings: { lsp: { enabled: true, workspaceDefaults: { [workspaceRoot]: 'build' } } },
      lsp: { ...store.state.lsp, enabled: true, state: 'ready', rebuilding: false, buildingProgram: true, cancellable: true },
    })
    assert.equal(mod.showCancelButton('ready', true), false, 'preserves 2-arg contract when buildingProgram is omitted')
    assert.equal(mod.showCancelButton('ready', true, true), true, 'exposes [停止索引] when ready session is still buildingProgram beyond threshold')
    const readyBuildingHtml = renderToStaticMarkup(React.createElement(mod.LspStatus, { store, state: store.state }))
    assert.equal((readyBuildingHtml.match(/iwb-lsp-status-label/g) ?? []).length, 1)
    assert.match(readyBuildingHtml, /停止索引/, 'renders [停止索引] button while background program index is still running')

    // Immediate [停止索引] is also available inside LspDiagnosticsModal even before the 60s status-bar threshold
    store.patch('lsp', { state: 'building', cancellable: false, buildingProgram: true })
    const diagHtml = renderToStaticMarkup(React.createElement(mod.LspDiagnosticsModal, {
      store,
      state: store.state,
      onClose: () => {},
    }))
    assert.match(diagHtml, /停止索引/, 'LspDiagnosticsModal exposes immediate [停止索引] button before 60s threshold')

    // 3. Atomic mid-flight cancellation: cancelling while restartLsp is awaiting shutdown aborts late lsp.start and suppresses silent auto-respawn
    rpcCalls.length = 0
    blockNextShutdown = true
    hostState = 'building'
    const inflightRestart = store.restartLsp()
    await new Promise(r => setTimeout(r, 20))
    assert.equal(store.state.lsp.rebuilding, true)

    const cancelPromise = store.cancelLspIndex()
    assert.equal(store.state.lsp.rebuilding, false, 'cancelLspIndex immediately clears rebuilding')
    if (releaseShutdownGate) releaseShutdownGate()
    await Promise.all([inflightRestart, cancelPromise])

    assert.equal(rpcCalls.some(c => c.method === 'lsp.start'), false, 'aborted in-flight restartLsp never spawns a late lsp.start after cancel')
    const cancelledRoots = rpcCalls.filter(c => c.method === 'lsp.cancelIndex').map(c => c.body.root)
    assert.ok(cancelledRoots.includes(workspaceRoot), 'cancels workspace root')
    assert.ok(cancelledRoots.includes(subProjectRoot), 'cancels pooled sub-project scopeRoot')
    assert.equal(store.state.lsp.state, 'cancelled')
    assert.equal(store.state.lsp.cancelling, false)
    assert.equal(store.state.lsp.rebuilding, false)

    const cancelledHtml = renderToStaticMarkup(React.createElement(mod.LspStatus, { store, state: store.state }))
    assert.equal((cancelledHtml.match(/iwb-lsp-status-label/g) ?? []).length, 1)
    assert.match(cancelledHtml, /已停止索引（基础模式）/)
    assert.match(cancelledHtml, /重新建立索引|重新连接/)

    // Tab focus / dwell auto-start must NOT silently respawn a session-cancelled root
    rpcCalls.length = 0
    await store.ensureActiveFileLsp()
    assert.equal(rpcCalls.some(c => c.method === 'lsp.start'), false, 'does not silently auto-respawn after explicit Stop Indexing')

    // Explicit user click on [重新连接] / [重新建立索引] lifts the session cancel fence and starts LSP cleanly
    hostState = 'ready'
    await store.reconnectLsp()
    assert.equal(rpcCalls.some(c => c.method === 'lsp.start'), true, 'explicit reconnect/rebuild resumes indexing cleanly')
    assert.equal(store.state.lsp.rebuilding, false, 'clears rebuilding flag after resume')

    mod.abortActiveClientConnections()
    store.dispose()
  } finally {
    delete globalThis.__DSH_TRANSPORT__
    globalThis.fetch = originalFetch
  }

  // 4. SqliteCodeIndex BFS scan bounds and cancel() aborts in-flight incremental sync
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-ux-scale-'))
  const index = new SqliteCodeIndex({ cacheBaseDir: join(tempRoot, '.cache') })
  try {
    await mkdir(join(tempRoot, 'subA'), { recursive: true })
    await mkdir(join(tempRoot, 'subB'), { recursive: true })
    await mkdir(join(tempRoot, 'datasets'), { recursive: true })
    await writeFile(join(tempRoot, 'subA', 'a.py'), 'def alpha():\n    return 1\n', 'utf8')
    await writeFile(join(tempRoot, 'subB', 'b.py'), 'def beta():\n    return 2\n', 'utf8')
    await writeFile(join(tempRoot, 'datasets', 'ignored_dump.py'), 'def huge():\n    return 0\n', 'utf8')

    const scanned = scanWorkspaceFiles(tempRoot, 10)
    const relPaths = scanned.map(s => s.relPath)
    assert.ok(relPaths.includes('subA/a.py') && relPaths.includes('subB/b.py'), 'BFS visits sibling sub-projects evenly')
    assert.ok(!relPaths.some(p => p.startsWith('datasets/')), 'skips excluded heavy datasets directory')

    const syncPromise = index.ensureNativeSynced(tempRoot, { force: true, awaitInitial: false })
    index.cancel(tempRoot)
    await assert.doesNotReject(async () => { await syncPromise })
  } finally {
    index.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})



