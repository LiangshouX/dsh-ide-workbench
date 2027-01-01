/**
 * Toast placement and save feedback.
 *
 * The save-success toast used to sit on top of the Git / Terminal buttons of
 * the right-hand entry stripe. The fix is twofold: the toast clears the
 * stripe (and stops catching clicks), and a successful save no longer raises
 * a toast at all - the dirty dot clearing is the feedback, like JetBrains.
 * Save failures and conflicts keep their notices.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CSS } from '../src/client/styles.js'
import { STACK_WIDTH } from '../src/client/layout.js'
import { WorkbenchStore } from '../src/client/store.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workbench = await readFile(join(root, 'src/client/Workbench.jsx'), 'utf8')
const ui = await readFile(join(root, 'src/client/ui.jsx'), 'utf8')

const ruleOf = (selector) => {
  const at = CSS.indexOf(`\n${selector}`)
  assert.ok(at >= 0, `missing rule ${selector}`)
  return CSS.slice(at + 1, CSS.indexOf('}', at) + 1)
}

const STACK_QUERY = `@container ide-workbench (max-width: ${STACK_WIDTH}px)`
const stackAt = CSS.indexOf(STACK_QUERY)
assert.ok(stackAt >= 0, 'the stylesheet still has the stacking container query')
const stacked = CSS.slice(stackAt)

test('the entry stripe width comes from one theme token', () => {
  assert.match(CSS, /--iwb-stripe-w:\s*44px;/, 'the stripe width is a token')
  const stripe = ruleOf('.iwb-stripe {')
  assert.match(stripe, /width:\s*var\(--iwb-stripe-w\)/, 'the stripe width reads the token')
  assert.match(stripe, /flex:\s*0 0 var\(--iwb-stripe-w\)/, 'the stripe flex basis reads the token')
})

test('the toast clears the right-hand entry stripe', () => {
  assert.match(
    CSS,
    /\.iwb-side-right \.iwb-toast \{ right: calc\(var\(--iwb-stripe-w\) \+ 14px\); \}/,
    'right-handed layout offsets the toast by the stripe width',
  )
  const toast = ruleOf('.iwb-toast {')
  assert.match(
    toast,
    /max-width:\s*min\(420px, calc\(100% - var\(--iwb-stripe-w\) - 28px\)\)/,
    'the toast never extends over the stripe on a narrow pane',
  )
  // No left-side override: the left layout is the untouched base rule.
  assert.ok(!CSS.includes('.iwb-side-left .iwb-toast'), 'the left layout keeps the base toast position')
})

test('stacked, the toast goes back to the original right margin', () => {
  assert.match(
    stacked,
    /\.iwb-side-right \.iwb-toast \{ right: 14px; max-width: min\(420px, calc\(100% - 28px\)\); \}/,
    'the stacked query resets the stripe offset',
  )
})

test('the toast lets clicks through except on its actionable parts', () => {
  assert.match(ruleOf('.iwb-toast {'), /pointer-events:\s*none;/, 'the toast box does not catch clicks')
  assert.match(ruleOf('.iwb-toast-detail {'), /pointer-events:\s*auto;/, 'the detail text stays selectable')
  assert.match(ruleOf('.iwb-toast-action {'), /pointer-events:\s*auto;/, 'the action button stays clickable')
  // The Toast renders inside the workbench root, which carries iwb-side-*;
  // the side selector only reaches it because of that nesting.
  assert.match(workbench, /iwb-root iwb-side-\$\{entrySide\}/, 'the root carries the side class')
  assert.match(workbench, /React\.createElement\(Toast, \{ toast: state\.toast \}\)/, 'the shell renders the toast inside the root')
  assert.match(ui, /className: `iwb-toast iwb-\$\{toast\.kind\}`/, 'ui.jsx renders the toast skin')
})

/* ── save feedback ─────────────────────────────────────────────────────────── */

function fakeStore(rootPath = 'C:\\work\\demo') {
  const ctx = { locale: { subscribe: () => () => {} } }
  const store = new WorkbenchStore(ctx, key => key)
  store.state = {
    ...store.state,
    workspaceRoot: rootPath,
    root: rootPath,
    phase: 'ready',
    settings: { editor: { openMode: 'auto', editableMaxBytes: 1 << 20 }, shortcuts: {} },
  }
  store.refreshStatus = async () => {}
  return store
}

function mockWrite(result) {
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/ide-workbench/api/')[1]
    assert.equal(method, 'fs.write')
    const body = JSON.parse(init.body)
    if (result instanceof Error) {
      return { ok: false, status: 500, async json() { return { ok: false, error: { code: result.code ?? 'error', message: result.message } } } }
    }
    return { ok: true, status: 200, async json() { return { ok: true, value: result(body) } } }
  }
  return () => { globalThis.fetch = original }
}

const tab = {
  id: 'file:a',
  kind: 'file',
  path: 'C:\\work\\demo\\a.txt',
  dirty: true,
  draft: 'hello',
  content: 'old',
  payload: { kind: 'text', content: 'old', mtimeMs: 1, encoding: 'utf-8', eol: '\n' },
}

test('a successful save raises no toast', async () => {
  const store = fakeStore()
  store.state.tabs = [{ ...tab }]
  store.state.activeId = tab.id
  const restore = mockWrite(() => ({ path: tab.path, size: 5, mtimeMs: 2, encoding: 'utf-8' }))
  try {
    await store.saveTab(tab.id)
    const latest = store.state.tabs[0]
    assert.equal(latest.dirty, false, 'the dirty dot clears')
    assert.equal(store.state.toast, null, 'a successful save is silent')
  } finally {
    restore()
    store.persist.cancel()
  }
})

test('a failed save still shows an error toast', async () => {
  const store = fakeStore()
  store.state.tabs = [{ ...tab }]
  store.state.activeId = tab.id
  const restore = mockWrite(new Error('disk full'))
  try {
    await store.saveTab(tab.id)
    assert.equal(store.state.toast?.kind, 'error')
    assert.equal(store.state.toast?.text, 'editor.saveFailed')
    assert.equal(store.state.tabs[0].dirty, true, 'the draft stays dirty after a failed save')
  } finally {
    restore()
    if (store.toastTimer !== null) clearTimeout(store.toastTimer)
    store.persist.cancel()
  }
})
