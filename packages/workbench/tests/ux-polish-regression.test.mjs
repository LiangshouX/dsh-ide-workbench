/**
 * Regression tests for Workbench UX & visual polish:
 *   - Item 3: Canonical Windows path normalization + monotonic revealTick on repeated line jumps
 *             + CSS target-line jump arrival highlight pulse
 *   - Item 4: Comprehensive @lezer/highlight grammar tag coverage & theme-adaptive CodeMirror theme
 *   - Item 5: Project Locate File loads already-expanded unloaded directories + centers row below sticky bar
 *   - Item 6: Embedded extension settings contributor inside DSH native SettingsSection + filter matching
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

globalThis.window = globalThis.window ?? {
  innerWidth: 1440,
  innerHeight: 900,
  location: { href: 'http://localhost/' },
  addEventListener() {},
  removeEventListener() {},
}
globalThis.self = globalThis.window
globalThis.document = globalThis.document ?? {
  baseURI: 'http://localhost/',
  documentElement: { style: {} },
  head: { appendChild() {} },
  body: { style: {}, appendChild() {}, removeChild() {} },
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
}
globalThis.ResizeObserver = globalThis.ResizeObserver ?? class { observe() {} disconnect() {} }

let bundlePromise
async function loadBundle() {
  if (bundlePromise !== undefined) return bundlePromise
  bundlePromise = (async () => {
    const dir = join(pkgRoot, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'ux-polish-workbench.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: `
export { WorkbenchStore } from './src/client/store.js'
export { revealRow } from './src/client/ProjectPanel.jsx'
export { SettingsSection, SettingsForm } from './src/client/SettingsPanel.jsx'
`,
        resolveDir: pkgRoot,
        loader: 'jsx',
        sourcefile: 'ux-polish-workbench-entry.jsx',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: ['node20'],
      external: ['react', 'react-dom', 'react-dom/server'],
      jsx: 'transform',
      define: { 'process.env.NODE_ENV': '"production"' },
      outfile,
      logLevel: 'silent',
    })
    return import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)
  })()
  return bundlePromise
}

test('UX-WB-01: openFile normalizes relative & differently-cased Windows paths and increments revealTick monotonically', async () => {
  const { WorkbenchStore } = await loadBundle()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const method = String(url).split('/').pop()
    if (method === 'fs.read') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            value: {
              content: 'line1\nline2\nline3\nline4\nline5\n',
              size: 30,
              mtimeMs: 1000,
              binary: false,
              truncated: false,
              encoding: 'utf-8',
              eol: 'LF',
            },
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value: { entries: [] } } } }
  }

  try {
    const store = new WorkbenchStore({ t: k => k })
    store.state = {
      ...store.state,
      workspaceRoot: 'D:\\Work\\Demo',
      root: 'D:\\Work\\Demo',
    }

    // 1. Open via lowercase drive + forward slashes (as emitted by LSP file:///d%3A/... URIs)
    await store.openFile('d:/Work/Demo/reme/component_type.py', { line: 4, column: 12 })
    assert.equal(store.state.tabs.length, 1)
    assert.equal(store.state.tabs[0].path, 'D:\\Work\\Demo\\reme\\component_type.py', 'canonicalizes drive letter and separators to project root')
    assert.equal(store.state.tabs[0].revealLine, 4)
    assert.equal(store.state.tabs[0].revealColumn, 12)
    const firstTick = store.state.tabs[0].revealTick
    assert.ok(typeof firstTick === 'number' && firstTick >= 1)

    // 2. Jump again via relative path (as emitted by SearchPopup) to the SAME line:
    //    reuses the existing tab instead of opening a duplicate, and bumps revealTick!
    await store.openFile('reme/component_type.py', { line: 4, column: 5 })
    assert.equal(store.state.tabs.length, 1, 'reuses canonical existing tab without duplicating')
    assert.equal(store.state.tabs[0].revealLine, 4)
    assert.equal(store.state.tabs[0].revealColumn, 5)
    assert.ok(store.state.tabs[0].revealTick > firstTick, 'increments revealTick monotonically on repeated jumps')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('UX-WB-02: setSelectedPath loads unloaded directories even when already present in restored expanded set, and revealRow centers cleanly', async () => {
  const { WorkbenchStore, revealRow } = await loadBundle()
  const listedPaths = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/').pop()
    const body = init?.body ? JSON.parse(init.body) : {}
    if (method === 'fs.tree') {
      listedPaths.push(body.path)
      return { ok: true, status: 200, async json() { return { ok: true, value: { entries: [], truncated: false } } } }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value: {} } } }
  }

  try {
    const root = 'D:\\Work\\ReMe'
    const store = new WorkbenchStore({ t: k => k })
    // Simulate restored state where `plugins\home\tests` is ALREADY in `expanded`
    // (e.g. from previous search or workspaceState) but NOT yet loaded in `dirs`!
    store.state = {
      ...store.state,
      workspaceRoot: root,
      root,
      expanded: new Set([
        `${root}\\plugins`,
        `${root}\\plugins\\home`,
        `${root}\\plugins\\home\\tests`,
      ]),
      dirs: new Map([[root, { loading: false, entries: [], truncated: false, error: null }]]),
    }

    store.setSelectedPath('d:/Work/ReMe/plugins/home/tests/test_auto_bash.py')
    await new Promise(r => setTimeout(r, 20))

    assert.equal(store.state.selectedPath, `${root}\\plugins\\home\\tests\\test_auto_bash.py`)
    assert.ok(listedPaths.includes(`${root}\\plugins\\home\\tests`), 'loads unloaded ancestor directory even when already marked expanded')
    assert.ok(listedPaths.includes(`${root}\\plugins\\home`), 'loads every unloaded ancestor along the chain')

    // Centering revealRow places target row in the middle of the usable viewport below sticky folder bar
    const scroller = { clientHeight: 426, scrollTop: 0 }
    revealRow(scroller, 30, { center: true, stickyTop: 26 })
    // top = 30 * 22 = 660; usable = 400; expected = 660 - 26 - (400 - 22)/2 = 445
    assert.equal(scroller.scrollTop, 445)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('UX-WB-03: CodeEditor & styles include jump-arrival highlight pulse and expanded Lezer grammar tags without forced dark mode', async () => {
  const editorSrc = await readFile(join(pkgRoot, 'src/client/CodeEditor.jsx'), 'utf8')
  const stylesSrc = await readFile(join(pkgRoot, 'src/client/styles.js'), 'utf8')

  assert.match(stylesSrc, /\.iwb-codemirror \.cm-line\.cm-jump-arrival-line/)
  assert.match(stylesSrc, /@keyframes iwbJumpArrivalPulse/)
  assert.match(stylesSrc, /\.iwb-tree-row\.iwb-locate-flash/)

  for (const tag of [
    'tags.controlKeyword',
    'tags.moduleKeyword',
    'tags.definitionKeyword',
    'tags.self',
    'tags.meta',
    'tags.annotation',
    'tags.regexp',
    'tags.escape',
    'tags.standard(tags.variableName)',
  ]) {
    assert.ok(editorSrc.includes(tag), `HIGHLIGHT covers ${tag}`)
  }
  assert.doesNotMatch(editorSrc, /EditorView\.theme\(EDITOR_THEME_RULES,\s*\{\s*dark:\s*true\s*\}\)/)
})

test('UX-WB-04: SettingsSection embeds registered extension contributors inside IDE Workbench settings without duplicate sidebar entry', async () => {
  const { SettingsSection } = await loadBundle()
  const extSym = Symbol.for('dsh.ide-workbench.extension-settings')
  const registry = new Map()
  registry.set('demo-ext', {
    id: 'demo-ext',
    label: () => '代码智能',
    count: 8,
    keywords: () => ['语义分析', 'python', '索引'],
    render: () => React.createElement('div', { className: 'demo-embedded-ext-card' }, 'EMBEDDED_EXTENSION_SETTINGS_OK'),
  })
  globalThis[extSym] = registry

  try {
    const fakeStore = {
      t: k => k,
      subscribe: () => () => {},
      getSnapshot: () => ({
        settings: { layout: { entrySide: 'right' }, ui: { density: 'comfortable' } },
        terminal: { shells: [] },
        localeTick: 0,
      }),
      updateSettings: async () => {},
    }
    const html = renderToStaticMarkup(React.createElement(SettingsSection, {
      store: fakeStore,
      state: fakeStore.getSnapshot(),
    }))
    assert.match(html, /EMBEDDED_EXTENSION_SETTINGS_OK/, 'renders embedded extension settings inside native IDE Workbench settings page')
    assert.match(html, /代码智能/, 'includes extension category tab in category bar')
  } finally {
    delete globalThis[extSym]
  }
})

test('UX-WB-05: Settings modal uses spacious sidebar-adaptive sizing, anti-crushing row minimums, unified primary button tokens, and progressive focus-reveal hints', async () => {
  const { SettingsSection } = await loadBundle()
  const stylesSrc = await readFile(join(pkgRoot, 'src/client/styles.js'), 'utf8')

  assert.match(stylesSrc, /\.iwb-modal\.iwb-settings-modal\s*\{[^}]*width:\s*min\(960px,\s*calc\(100%\s*-\s*40px\)\)/, 'spacious 960px max width on wide containers')
  assert.match(stylesSrc, /@container iwb-settings \(max-width:\s*580px\)/, 'collapses left nav rail into top bar on narrow docked IDE sidebars')
  assert.match(stylesSrc, /\.iwb-settings-label\s*\{[^}]*min-width:\s*152px/, 'guarantees minimum reading width so Chinese titles never crush 1-char-per-line')
  assert.match(stylesSrc, /\.iwb-settings \.iwb-textbtn\.iwb-primary\s*\{[^}]*background:\s*var\(--iwb-primary-bg\)/, 'unifies primary button color inside settings')
  assert.match(stylesSrc, /\.iwb-textbtn\.iwb-danger-solid:hover:not\(:disabled\)/, 'solid danger buttons retain solid red fill and white foreground on hover')
  assert.match(stylesSrc, /\.iwb-modal-actions \.iwb-textbtn\.iwb-danger-solid:hover:not\(:disabled\)/, 'modal solid danger buttons retain solid red fill on hover')
  assert.doesNotMatch(stylesSrc, /\.(?:iwb-recent-modal|iwb-structure-modal|iwb-run-modal|iwb-scratch-modal|iwb-history-modal|iwb-problems-modal|iwb-quickfix-modal|iwb-search-popup)\s*\{[^}]*(?:100vw|92vw)/, 'all workbench-contained modals size relative to container width (100%) so docked IDE sidebars never overflow')
  assert.match(stylesSrc, /\.iwb-settings-row\[data-has-hint="true"\]:focus-within \.iwb-settings-hint/, 'reveals supplementary hints cleanly on focus/hover')

  const fakeStore = {
    t: k => k,
    subscribe: () => () => {},
    getSnapshot: () => ({
      settings: { layout: { entrySide: 'right' }, ui: { density: 'comfortable' } },
      terminal: { shells: [] },
      localeTick: 0,
    }),
    updateSettings: async () => {},
  }
  const html = renderToStaticMarkup(React.createElement(SettingsSection, {
    store: fakeStore,
    state: fakeStore.getSnapshot(),
  }))
  assert.match(html, /data-setting="editor\.keymap" data-has-hint="true"/, 'essential technical row carries progressive hint popover')
  assert.doesNotMatch(html, /data-setting="editor\.autoSave" data-has-hint="true"/, 'self-explanatory row avoids redundant hint badge clutter')
})

