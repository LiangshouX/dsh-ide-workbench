/**
 * Phase 5 (JetBrains Tier-1 Parity) Verification Suite:
 * - Default keymap preset = `'jetbrains'` + `'vscode'` toggle & autoSave setting parity
 * - JetBrains AST / lexical editor ergonomics:
 *   - `Ctrl+W` / `Ctrl+Shift+W` (`extendAstSelection` / `shrinkAstSelection`)
 *   - `Ctrl+D` (`duplicateLineOrSelection`)
 *   - `Ctrl+Y` (`deleteLineJetBrains`)
 *   - `Alt+Shift+Up/Down` (`moveLineDelta`)
 *   - `Shift+Enter` (`startNewLineBelow`)
 *   - `Ctrl+/` (`toggleLineComment`)
 *   - 100% compatibility with `fidelityGuard()` (`editor-fidelity.js`)
 * - Live VCS Change Gutter (`computeVcsChanges`, `rollbackVcsHunk`)
 * - Zero-overhead Document Structure (`extractFileSymbols`) & `Compare with Clipboard` (`buildClipboardUnifiedDiff`)
 * - Host `fs.symbols` workspace symbol scanner (`scanWorkspaceSymbols`)
 * - Unified Search Everywhere (`All | Files | Symbols | Actions` in `QuickOpen`),
 *   `RecentFilesModal` (`Ctrl+E`), `FileStructureModal` (`Ctrl+F12`), & bilingual `en`/`zh` parity
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'esbuild'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

import { DEFAULT_SETTINGS, migrateSettings } from '../src/host/settings-store.js'
import { scanWorkspaceSymbols } from '../src/host/symbols.js'
import { en, zh } from '../src/client/i18n.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const moduleRequire = createRequire(import.meta.url)

globalThis.window = globalThis.window ?? {
  innerWidth: 1440,
  innerHeight: 900,
  location: { href: 'http://localhost/' },
  addEventListener() {},
  removeEventListener() {},
  getComputedStyle: () => ({ getPropertyValue: () => '', fontSize: '13px' }),
  requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: id => clearTimeout(id),
}
globalThis.self = globalThis.window

let bundlePromise
async function loadPhase5Bundle() {
  if (bundlePromise !== undefined) return bundlePromise
  bundlePromise = (async () => {
    const dir = join(pkgRoot, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'phase5-jetbrains.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: `
          export { EditorState } from '@codemirror/state'
          export { javascript } from '@codemirror/lang-javascript'
          export { fidelityGuard } from './src/client/editor-fidelity.js'
          export {
            extendAstSelection, shrinkAstSelection, duplicateLineOrSelection,
            deleteLineJetBrains, moveLineDelta, startNewLineBelow, toggleLineComment,
          } from './src/client/jetbrains-editor.js'
          export { computeVcsChanges, rollbackVcsHunk } from './src/client/vcs-gutter.js'
          export { extractFileSymbols, buildClipboardUnifiedDiff, symbolBadgeOf } from './src/client/file-symbols.js'
          export { QuickOpen } from './src/client/QuickOpen.jsx'
          export { RecentFilesModal, FileStructureModal } from './src/client/JetBrainsPopups.jsx'
          export { WorkbenchStore } from './src/client/store.js'
        `,
        resolveDir: pkgRoot,
        loader: 'js',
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
    return import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)
  })()
  return bundlePromise
}

function makeFakeView(EditorState, doc, anchor, head = anchor, extensions = []) {
  const view = {
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [EditorState.allowMultipleSelections.of(true), ...extensions],
    }),
    dispatch(spec) {
      const tr = this.state.update(spec)
      this.state = tr.state
    },
  }
  return view
}

test('P5-01: Default keymap is authentic JetBrains and settings migration validates keymap & autoSave', () => {
  assert.equal(DEFAULT_SETTINGS.editor.keymap, 'jetbrains')
  assert.equal(DEFAULT_SETTINGS.editor.autoSave, 'off')
  const migrated = migrateSettings({ editor: { keymap: 'bogus', autoSave: 'invalid' } })
  assert.equal(migrated.editor.keymap, 'jetbrains')
  assert.equal(migrated.editor.autoSave, 'off')
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en/zh locale dictionaries remain 100% symmetric')
})

test('P5-02: JetBrains editor actions (Ctrl+W AST extend/shrink, Ctrl+D duplicate, Ctrl+Y delete, moveLine, Shift+Enter, Ctrl+/) pass fidelityGuard', async () => {
  const {
    EditorState, javascript, fidelityGuard,
    extendAstSelection, shrinkAstSelection, duplicateLineOrSelection,
    deleteLineJetBrains, moveLineDelta, startNewLineBelow, toggleLineComment,
  } = await loadPhase5Bundle()

  const code = 'function greet(name) {\n  const msg = "hello world"\n  return msg\n}'
  const cursorInsideHello = code.indexOf('hello') + 2
  const view = makeFakeView(EditorState, code, cursorInsideHello, cursorInsideHello, [javascript(), fidelityGuard()])

  // 1. Ctrl+W: cursor -> 'hello' -> inner string 'hello world' -> quoted '"hello world"' -> statement -> block -> function
  extendAstSelection(view)
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), 'hello')

  extendAstSelection(view)
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), 'hello world')

  extendAstSelection(view)
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), '"hello world"')

  // Ctrl+Shift+W shrinks back step-by-step down to original cursor
  shrinkAstSelection(view)
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), 'hello world')
  shrinkAstSelection(view)
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), 'hello')
  shrinkAstSelection(view)
  assert.equal(view.state.selection.main.head, cursorInsideHello)
  assert.equal(view.state.selection.main.empty, true)

  // 2. Ctrl+D duplicates line, Ctrl+Y deletes line
  const v2 = makeFakeView(EditorState, 'const a = 1\nconst b = 2', 6, 6, [fidelityGuard()])
  duplicateLineOrSelection(v2)
  assert.equal(v2.state.doc.toString(), 'const a = 1\nconst a = 1\nconst b = 2')

  deleteLineJetBrains(v2)
  assert.equal(v2.state.doc.toString(), 'const a = 1\nconst b = 2')

  // 3. Alt+Shift+Up / Down moves line (caret is currently on line 2: 'const b = 2')
  moveLineDelta(v2, -1)
  assert.equal(v2.state.doc.toString(), 'const b = 2\nconst a = 1')
  moveLineDelta(v2, 1)
  assert.equal(v2.state.doc.toString(), 'const a = 1\nconst b = 2')

  // 4. Shift+Enter starts indented line below without splitting current line
  const v3 = makeFakeView(EditorState, 'if (ok) {', 4, 4, [fidelityGuard()])
  startNewLineBelow(v3)
  assert.equal(v3.state.doc.toString(), 'if (ok) {\n  ')

  // 5. Ctrl+/ toggles comments cleanly (caret on line 2: 'const b = 2')
  toggleLineComment(v2, 'demo.ts')
  assert.equal(v2.state.doc.toString(), 'const a = 1\n// const b = 2')
  toggleLineComment(v2, 'demo.ts')
  assert.equal(v2.state.doc.toString(), 'const a = 1\nconst b = 2')
})

test('P5-03: Live VCS gutter computes added/modified/deleted hunks and rolls back single hunks cleanly', async () => {
  const { EditorState, fidelityGuard, computeVcsChanges, rollbackVcsHunk } = await loadPhase5Bundle()
  const base = 'line1\nline2\nline3\nline4'
  const current = 'line1\nline2-edited\nline2-added\nline4'

  const { hunks } = computeVcsChanges(base, current)
  assert.equal(hunks.length, 1)
  assert.equal(hunks[0].kind, 'modified')
  assert.deepEqual(hunks[0].oldLines, ['line2', 'line3'])
  assert.deepEqual(hunks[0].newLines, ['line2-edited', 'line2-added'])

  const view = makeFakeView(EditorState, current, 0, 0, [fidelityGuard()])
  rollbackVcsHunk(view, hunks[0])
  assert.equal(view.state.doc.toString(), base)
})

test('P5-04: File Structure extractor, Host workspace symbols scanner, and Compare with Clipboard diff work end-to-end', async (t) => {
  const { EditorState, javascript, extractFileSymbols, buildClipboardUnifiedDiff, WorkbenchStore } = await loadPhase5Bundle()
  const src = 'export class UserService {\n  async findUser(id) {\n    return id\n  }\n}\nexport function createApp() {}\n'
  const st = EditorState.create({ doc: src, extensions: [javascript()] })
  const symbols = extractFileSymbols(src, 'src/user-service.ts', st)
  const names = symbols.map(s => `${s.kind}:${s.name}`)
  assert.ok(names.includes('class:UserService'))
  assert.ok(names.includes('method:findUser'))
  assert.ok(names.includes('function:createApp'))

  // Compare with Clipboard unified diff + Store tab creation
  const diff = buildClipboardUnifiedDiff('config.json', '{\n  "port": 3000\n}', '{\n  "port": 8080\n}')
  assert.match(diff, /-\s*"port": 3000/)
  assert.match(diff, /\+\s*"port": 8080/)

  const store = new WorkbenchStore({ locale: { subscribe: () => () => {} } }, k => en[k] ?? k)
  try {
    await store.compareWithClipboard({ label: 'config.json', text: 'a\nb', clipboardText: 'a\nc' })
    const active = store.activeTab
    assert.ok(active !== null && active.kind === 'diff')
    assert.match(active.payload.diff, /\+c/)
  } finally {
    store.persist.cancel()
  }

  // Host `scanWorkspaceSymbols`
  const tempDir = await mkdtemp(join(tmpdir(), 'iwb-p5-sym-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))
  await writeFile(join(tempDir, 'app.ts'), src, 'utf8')
  const scanned = await scanWorkspaceSymbols({ root: tempDir, workspaceRoot: tempDir, isRepo: false }, { query: 'User' })
  assert.ok(scanned.symbols.some(s => s.name === 'UserService' && s.kind === 'class'))
})

test('P5-05: Search Everywhere 4-scope tabs, Ctrl+E Recent Files, and Ctrl+F12 File Structure render cleanly', async () => {
  const { QuickOpen, RecentFilesModal, FileStructureModal } = await loadPhase5Bundle()
  const store = {
    t: k => en[k] ?? k,
    set: () => {},
    getActiveEditorSymbols: () => [{ id: '1:1:App', name: 'App', kind: 'class', line: 1, col: 1, depth: 0 }],
  }
  const state = {
    quickOpen: true,
    quickOpenTab: 'all',
    quickOpenQuery: '',
    quickOpenIndex: 0,
    fileIndex: ['src/App.tsx'],
    workspaceSymbols: [{ name: 'App', kind: 'class', path: 'src/App.tsx', line: 1 }],
    recentFiles: [{ path: '/repo/src/App.tsx', rel: 'src/App.tsx', name: 'App.tsx' }],
    recentPopup: { open: true, editedOnly: false },
    structurePopup: { open: true },
    tabs: [{ id: 'file:/repo/src/App.tsx', kind: 'file', path: '/repo/src/App.tsx', rel: 'src/App.tsx', name: 'App.tsx', dirty: true, draft: 'export class App {}' }],
    activeId: 'file:/repo/src/App.tsx',
    status: { isRepo: true, entries: [{ path: 'src/App.tsx', xy: ' M' }] },
    settings: { editor: { keymap: 'jetbrains' }, shortcuts: {} },
  }

  const seHtml = renderToStaticMarkup(React.createElement(QuickOpen, { store, state }))
  assert.match(seHtml, /Search Everywhere/)
  assert.match(seHtml, /iwb-se-tabs/)
  assert.match(seHtml, /Shift\+Shift/)

  const recentHtml = renderToStaticMarkup(React.createElement(RecentFilesModal, { store, state }))
  assert.match(recentHtml, /Recent Files/)
  assert.match(recentHtml, /Edited Only/)
  assert.match(recentHtml, /App\.tsx/)

  const structHtml = renderToStaticMarkup(React.createElement(FileStructureModal, { store, state }))
  assert.match(structHtml, /File Structure/)
  assert.match(structHtml, /iwb-sym-class/)
  assert.match(structHtml, /:1/)
})
