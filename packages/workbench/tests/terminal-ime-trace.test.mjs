/**
 * Task C step 1 - the input-method trace.
 *
 * The guard of the IME was written from assumptions about Chromium's event
 * order. Before it is redesigned, the real sequence produced by Microsoft
 * Pinyin has to be captured. The trace is off by default and costs nothing
 * then; with `localStorage['iwb.debug.ime'] === '1'` it records every
 * textarea input event in the capture phase plus xterm's onData stream,
 * keeps the last 200 records on `window.__iwbImeTrace` and logs each one.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTerminalModule } from './terminal-support.mjs'

const mod = await loadTerminalModule()
const { createImeTrace, IME_TRACE_LIMIT } = mod

function createTraceTerminal() {
  const listeners = new Map()
  const dataListeners = []
  const textarea = {
    value: '',
    selectionStart: 0,
    addEventListener(type, fn, capture = false) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push({ fn, capture })
    },
    removeEventListener(type, fn, capture = false) {
      const list = listeners.get(type)
      if (list === undefined) return
      const index = list.findIndex(entry => entry.fn === fn && entry.capture === capture)
      if (index >= 0) list.splice(index, 1)
    },
    dispatch(type, event = {}) {
      for (const entry of [...(listeners.get(type) ?? [])]) entry.fn(event)
    },
  }
  const terminal = {
    textarea,
    onData(fn) {
      dataListeners.push(fn)
      return { dispose() { const index = dataListeners.indexOf(fn); if (index >= 0) dataListeners.splice(index, 1) } }
    },
    send(text) { for (const fn of [...dataListeners]) fn(text) },
  }
  return { terminal, textarea, listeners, dataListeners }
}

const storageWith = (value) => ({ getItem: key => (key === 'iwb.debug.ime' ? value : null) })

test('the trace is off by default: no listeners, no onData, no console noise', () => {
  const { terminal, textarea, listeners, dataListeners } = createTraceTerminal()
  const win = {}
  const logs = []
  const handle = createImeTrace(terminal, {
    localStorage: storageWith(null),
    window: win,
    console: { debug: (...args) => logs.push(args) },
  })
  assert.equal(handle.enabled, false)
  assert.equal(listeners.size, 0, 'no textarea listener is registered while the flag is off')
  assert.equal(dataListeners.length, 0, 'onData is not subscribed while the flag is off')
  assert.equal(win.__iwbImeTrace, undefined)
  textarea.dispatch('keydown', { key: 'a', code: 'KeyA', keyCode: 65 })
  terminal.send('a')
  assert.equal(logs.length, 0)
  handle.dispose()
})

test('a storage that throws is treated as off', () => {
  const { terminal, listeners } = createTraceTerminal()
  const storage = { getItem() { throw new Error('denied') } }
  const handle = createImeTrace(terminal, { localStorage: storage, window: {}, console: { debug() {} } })
  assert.equal(handle.enabled, false)
  assert.equal(listeners.size, 0)
  handle.dispose()
})

test('with the flag on, every textarea event is captured and logged', () => {
  const { terminal, textarea, listeners, dataListeners } = createTraceTerminal()
  const win = {}
  const logs = []
  const handle = createImeTrace(terminal, {
    localStorage: storageWith('1'),
    window: win,
    console: { debug: (...args) => logs.push(args) },
    now: () => 1234,
    sessionKey: 'term-1',
  })
  assert.equal(handle.enabled, true)
  assert.equal(win.__iwbImeTrace, handle.trace, 'the live trace is published on the window')
  const expectedTypes = ['keydown', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input']
  for (const type of expectedTypes) {
    const list = listeners.get(type) ?? []
    assert.equal(list.length, 1, `${type} is listened to`)
    assert.equal(list[0].capture, true, `${type} is listened to in the capture phase`)
  }
  assert.equal(dataListeners.length, 1, 'xterm onData is subscribed')

  textarea.value = 'j'
  textarea.dispatch('keydown', { key: 'Process', code: 'KeyJ', keyCode: 229, isComposing: true })
  textarea.dispatch('compositionstart', { data: '' })
  textarea.value = 'javac'
  textarea.dispatch('compositionupdate', { data: 'javac' })
  textarea.value = ''
  textarea.dispatch('compositionend', { data: '' })
  textarea.dispatch('keyup', { key: 'Shift', code: 'ShiftLeft', keyCode: 16 })
  textarea.dispatch('beforeinput', { data: 'javac', inputType: 'insertText' })
  textarea.dispatch('input', { data: 'javac', inputType: 'insertText', isComposing: false })
  terminal.send('javac')

  const types = handle.trace.map(record => record.type)
  assert.deepEqual(types, ['keydown', 'compositionstart', 'compositionupdate', 'compositionend', 'keyup', 'beforeinput', 'input', 'onData'])
  for (const record of handle.trace) {
    for (const field of ['t', 'type', 'sessionKey', 'key', 'code', 'keyCode', 'isComposing', 'data', 'inputType', 'value', 'selStart']) {
      assert.ok(field in record, `every record carries ${field}`)
    }
    assert.equal(record.sessionKey, 'term-1')
  }
  assert.equal(handle.trace[0].keyCode, 229)
  assert.equal(handle.trace[0].key, 'Process')
  assert.equal(handle.trace[0].code, 'KeyJ')
  assert.equal(handle.trace[0].isComposing, true)
  assert.equal(handle.trace[0].value, 'j')
  assert.equal(handle.trace[2].data, 'javac')
  assert.equal(handle.trace[5].inputType, 'insertText')
  const onData = handle.trace.at(-1)
  assert.equal(onData.type, 'onData')
  assert.equal(onData.data, 'javac')
  assert.equal(logs.length, handle.trace.length, 'every record is logged')
  for (const entry of logs) assert.equal(entry[0], '[iwb-ime]')
})

test('the trace keeps only the last 200 records', () => {
  const { terminal, textarea } = createTraceTerminal()
  const win = {}
  const logs = []
  const handle = createImeTrace(terminal, {
    localStorage: storageWith('1'),
    window: win,
    console: { debug: (...args) => logs.push(args) },
  })
  for (let index = 0; index < 260; index += 1) {
    textarea.dispatch('keydown', { key: `k${index}`, code: 'KeyA', keyCode: 65 })
  }
  assert.equal(IME_TRACE_LIMIT, 200)
  assert.equal(handle.trace.length, IME_TRACE_LIMIT)
  assert.equal(win.__iwbImeTrace, handle.trace)
  assert.equal(win.__iwbImeTrace.length, IME_TRACE_LIMIT)
  assert.equal(handle.trace[0].key, 'k60', 'the oldest records are dropped')
  assert.equal(handle.trace.at(-1).key, 'k259')
})

test('split terminals share one window trace and record their sessionKey', () => {
  const win = {}
  const first = createTraceTerminal()
  const second = createTraceTerminal()
  const logs = []
  const deps = (sessionKey) => ({
    localStorage: storageWith('1'),
    window: win,
    console: { debug: (...args) => logs.push(args) },
    sessionKey,
  })
  const traceA = createImeTrace(first.terminal, deps('term-1'))
  const traceB = createImeTrace(second.terminal, deps('term-2'))
  assert.equal(traceA.trace, traceB.trace, 'both terminals write the same array')
  assert.equal(win.__iwbImeTrace, traceA.trace, 'mounting the second terminal does not replace the array')
  first.textarea.dispatch('keydown', { key: 'a', code: 'KeyA', keyCode: 65 })
  second.textarea.dispatch('keydown', { key: 'b', code: 'KeyB', keyCode: 66 })
  second.terminal.send('b')
  assert.deepEqual(win.__iwbImeTrace.map(record => [record.type, record.sessionKey]), [
    ['keydown', 'term-1'],
    ['keydown', 'term-2'],
    ['onData', 'term-2'],
  ])
  // The shared ring is still bounded as a whole.
  for (let index = 0; index < 220; index += 1) {
    first.textarea.dispatch('keydown', { key: `k${index}`, code: 'KeyA', keyCode: 65 })
  }
  assert.equal(win.__iwbImeTrace.length, IME_TRACE_LIMIT)
  traceA.dispose()
  second.textarea.dispatch('keydown', { key: 'still', code: 'KeyS', keyCode: 83 })
  assert.equal(win.__iwbImeTrace.length, IME_TRACE_LIMIT, 'the ring stays bounded')
  const last = win.__iwbImeTrace.at(-1)
  assert.equal(last.key, 'still', 'the other terminal keeps recording after one is disposed')
  assert.equal(last.sessionKey, 'term-2')
  traceB.dispose()
})

test('dispose removes the listeners and the onData subscription', () => {
  const { terminal, textarea, listeners, dataListeners } = createTraceTerminal()
  const handle = createImeTrace(terminal, {
    localStorage: storageWith('1'),
    window: {},
    console: { debug() {} },
  })
  handle.dispose()
  for (const list of listeners.values()) assert.equal(list.length, 0)
  assert.equal(dataListeners.length, 0)
  const before = handle.trace.length
  textarea.dispatch('keydown', { key: 'a', code: 'KeyA', keyCode: 65 })
  terminal.send('a')
  assert.equal(handle.trace.length, before, 'no record after dispose')
})
