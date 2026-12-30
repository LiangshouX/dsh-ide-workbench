/**
 * Phase 4 UI & UX verification suite:
 * - Two-column card-based Settings architecture, sculpted keycaps,
 *   NumberStepper, SegmentedControl, and zero double-scrollbar / zero black-patch CSS
 * - Global `.iwb-root[data-density]` synchronization
 * - Command Palette (`Ctrl+Shift+P` / `>` mode in `QuickOpen`) command registry & execution
 * - Tab reordering (`reorderTabs`), `closeTabsToRight`, `closeSavedTabs`, `closeAllTabs`
 * - Integrated Commit composer + Split Commit button & custom `SelectPopover` (zero raw '▤')
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'esbuild'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

import { CSS } from '../src/client/styles.js'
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
async function loadPhase4Bundle() {
  if (bundlePromise !== undefined) return bundlePromise
  bundlePromise = (async () => {
    const dir = join(pkgRoot, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'phase4-ui-ux.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: `
          export { QuickOpen, buildWorkbenchCommands } from './src/client/QuickOpen.jsx'
          export { SettingsForm } from './src/client/SettingsPanel.jsx'
          export { CommitPanel } from './src/client/CommitPanel.jsx'
          export { NumberStepper, SegmentedControl, SelectPopover, ShortcutCapture } from './src/client/ui.jsx'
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

test('P4-01: Settings redesign uses two-column grid, elevated cards, keycap shortcuts, steppers, and segmented pills', async () => {
  const { SettingsForm } = await loadPhase4Bundle()
  const store = {
    t: key => en[key] ?? key,
    updateSettings: async () => {},
    getSnapshot: () => ({ settings: {} }),
  }
  const state = {
    settings: {
      ui: { density: 'comfortable' },
      editor: { fontSize: 14, openMode: 'auto', editableMaxBytes: 1048576, markdownPreview: true, highlight: true },
      layout: { entrySide: 'right' },
      shortcuts: { quickOpen: 'Ctrl+Shift+N', project: 'Alt+1' },
    },
    terminal: { shells: [{ id: 'pwsh', label: 'PowerShell 7' }] },
  }
  const html = renderToStaticMarkup(React.createElement(SettingsForm, { store, state, compact: true }))

  // Search box with leading icon + slash shortcut hint
  assert.match(html, /iwb-settings-search-box/)
  assert.match(html, /iwb-settings-slash-hint/)
  // Category tabs carry vector icons and count badges
  assert.match(html, /iwb-settings-tab-icon/)
  assert.match(html, /iwb-settings-tab-count/)
  // Group cards carry icons & elevated card rows
  assert.match(html, /iwb-settings-group-head/)
  assert.match(html, /iwb-settings-rows/)
  // Individual keycaps + sr-only accessible full text
  assert.match(html, /iwb-keycaps/)
  assert.match(html, /<kbd class="iwb-keycap">Ctrl<\/kbd>/)
  assert.match(html, /<span class="iwb-sr-only">Ctrl\+Shift\+N<\/span>/)
  // NumberStepper with unit & SegmentedControl pills
  assert.match(html, /iwb-number-stepper/)
  assert.match(html, /iwb-stepper-unit/)
  assert.match(html, /iwb-seg-pill/)
  // Changed row carries left-bar class & inline badges
  assert.match(html, /iwb-settings-row-changed/)
  assert.match(html, /iwb-settings-title-line/)

  // CSS rules enforce two-column grid in workbench modal, transparent header (no dark patch),
  // single scroll container, and proper typography hierarchy (14px group title > 13px row title).
  assert.match(CSS, /\.iwb-root \.iwb-settings \{[^}]*grid-template-columns:\s*(?:196|204)px minmax\(0, 1fr\)/)
  assert.match(CSS, /\.iwb-modal\.iwb-settings-modal \.iwb-modal-body \{[^}]*overflow:\s*hidden/)
  assert.match(CSS, /\.iwb-settings-group-title \{[^}]*font-size:\s*14px/)
  assert.match(CSS, /\.iwb-root\[data-density='compact'\] \.iwb-topbar/)
})

test('P4-02: Command Palette (`>` mode in QuickOpen) lists and filters live workbench commands', async () => {
  const { QuickOpen, buildWorkbenchCommands } = await loadPhase4Bundle()
  let settingsOpened = 0
  const store = {
    t: key => en[key] ?? key,
    openSettingsModal: () => { settingsOpened += 1 },
    set: () => {},
    setQuickOpenQuery: () => {},
    moveQuickOpen: () => {},
    closeQuickOpen: () => {},
  }
  const state = {
    quickOpen: true,
    quickOpenQuery: '>settings',
    quickOpenIndex: 0,
    fileIndex: ['src/index.js'],
    fileIndexLoading: false,
    fileIndexError: null,
    tabs: [],
    activeId: null,
    settings: { ui: { density: 'comfortable' }, layout: { entrySide: 'right' }, shortcuts: {} },
    status: { isRepo: true },
  }

  const commands = buildWorkbenchCommands(store, state)
  assert.ok(commands.length >= 20, `expected >= 20 commands, got ${commands.length}`)
  const openSettingsCmd = commands.find(cmd => cmd.id === 'settings.open')
  assert.ok(openSettingsCmd !== undefined)
  openSettingsCmd.run()
  assert.equal(settingsOpened, 1)

  const html = renderToStaticMarkup(React.createElement(QuickOpen, { store, state }))
  assert.match(html, /Command Palette/)
  assert.match(html, /iwb-quick-cmd-row/)
  assert.match(html, /Ctrl\+,/)
})

test('P4-03: Store tab management supports drag-reorder, closeTabsToRight, closeSavedTabs, and closeAllTabs', async () => {
  const { WorkbenchStore } = await import('../src/client/store.js')
  const store = new WorkbenchStore({ locale: { subscribe: () => () => {} } }, key => key)
  try {
    store.state = {
      ...store.state,
      activeId: 'file:b',
      tabs: [
        { id: 'file:a', kind: 'file', path: '/a', dirty: false },
        { id: 'file:b', kind: 'file', path: '/b', dirty: true },
        { id: 'file:c', kind: 'file', path: '/c', dirty: false },
        { id: 'file:d', kind: 'file', path: '/d', dirty: false },
      ],
    }

    // Reorder `file:d` into `file:a`'s position
    store.reorderTabs('file:d', 'file:a')
    assert.deepEqual(store.state.tabs.map(t => t.id), ['file:d', 'file:a', 'file:b', 'file:c'])

    // Close tabs to the right of `file:a` preserves dirty `file:b` and drops clean `file:c`
    store.closeTabsToRight('file:a')
    assert.deepEqual(store.state.tabs.map(t => t.id), ['file:d', 'file:a', 'file:b'])

    // Close saved tabs drops clean `file:d` and `file:a`, keeping dirty `file:b`
    store.closeSavedTabs()
    assert.deepEqual(store.state.tabs.map(t => t.id), ['file:b'])

    // Mark `file:b` clean and closeAllTabs empties the bar
    store.state = { ...store.state, tabs: [{ id: 'file:b', kind: 'file', path: '/b', dirty: false }] }
    store.closeAllTabs()
    assert.deepEqual(store.state.tabs, [])
    assert.equal(store.state.activeId, null)
  } finally {
    store.persist.cancel()
  }
})

test('P4-04: CommitPanel renders integrated composer, Split Commit button, custom SelectPopover, and zero raw "▤" glyph', async () => {
  const commitSource = await readFile(join(pkgRoot, 'src/client/CommitPanel.jsx'), 'utf8')
  assert.ok(!commitSource.includes('▤'), 'CommitPanel replaces raw text glyph ▤ with SVG IconFolderTree')

  const { CommitPanel } = await loadPhase4Bundle()
  const state = {
    workspaceRoot: '/repo',
    status: { isRepo: true, branch: 'main', detached: false, oid: 'abc1234', ahead: 2, upstream: 'origin/main', entries: [] },
    commit: { message: 'feat: polish', amend: false, committing: false, pushing: false, messages: ['prev msg'], checked: new Set(), unchecked: new Set(), buckets: {}, selectedPath: '', tasks: {}, error: null },
    settings: { commit: { groupByDirectory: true }, git: {}, changelists: {} },
  }
  const store = {
    state,
    t: key => en[key] ?? key,
    subscribe: () => () => {},
    getSnapshot: () => state,
    changedEntries: [],
    commitGroups: { changes: [], unversioned: [] },
    checkedCommitPaths: new Set(),
    changelists: { active: 'Default', lists: {} },
  }
  const html = renderToStaticMarkup(React.createElement(CommitPanel, { store, state }))
  assert.match(html, /iwb-commit-composer/)
  assert.match(html, /iwb-split-btn/)
  assert.match(html, /iwb-custom-select/)
  assert.match(html, /Push \(2\)/)

  // Bilingual dictionary parity holds after Phase 4 additions
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})
