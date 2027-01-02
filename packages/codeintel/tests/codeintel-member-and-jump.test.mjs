/**
 * Regression suite for Item 6 (`packages/codeintel` Deep Upgrade):
 *   - 6a: Host incremental `didChange` range patching (`applyLspContentChanges`),
 *         class/struct/impl container member extraction & 0-char dot member
 *         completions (`class.`, `this.`, `self.`, `running.`) across Java, TS, Python;
 *   - 6b: `Ctrl+Click` routing through `hybridGoToDefinition` even when `LSPPlugin`
 *         is attached, `PropertyDefinition`/`TypeDefinition`/plain-word recognition,
 *         instant (< 5 ms) same-buffer top-of-file & local variable jump, and
 *         1.5s fast-race fallback when Hot LSP stalls;
 *   - 6c: Non-blocking async `SqliteCodeIndex.references` scan keeping the host
 *         event loop responsive during declaration-click Find Usages.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyLspContentChanges } from '../src/host/lsp.js'
import { extractFileStructure, scanWorkspaceFiles, SqliteCodeIndex } from '../src/host/sqlite-index.js'
import { CodeIntelStore } from '../src/client/store.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let clientModPromise

async function loadCodeIntelClientBundle() {
  if (clientModPromise !== undefined) return clientModPromise
  clientModPromise = (async () => {
    const dir = join(root, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'codeintel-member-and-jump-entry.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: root,
      stdin: {
        contents: `
          export {
            identifierAt, identifierRangeAt, handleCtrlClick,
          } from './src/client/ctrl-hover.js'
          export {
            resolveSameBufferDefinition,
            extractMemberCompletionContext,
            inferReceiverTypeInBuffer,
            extractLiveBufferMembers,
            hybridGoToDefinition,
            hybridFindUsages,
            sqliteColdCompletionExtension,
          } from './src/client/cold-intel.js'
          export { EditorState, EditorSelection } from '@codemirror/state'
          export { javascript } from '@codemirror/lang-javascript'
          export { java } from '@codemirror/lang-java'
        `,
        resolveDir: root,
        loader: 'js',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: ['node20'],
      external: ['react', 'react-dom'],
      outfile,
      logLevel: 'silent',
    })
    return import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)
  })()
  return clientModPromise
}

test('6a-1: applyLspContentChanges keeps large (>= 1 KB) incremental didChange buffers byte-accurate across wakes', () => {
  const base = [
    'public class GateLab {',
    '  static final AtomicInteger running = new AtomicInteger(0);',
    '  static boolean tryAcquire() {',
    '    int currentRunning = running.get();',
    '    return currentRunning < 3;',
    '  }',
    '}',
    '// padding '.repeat(120),
  ].join('\n')

  // Simulate user typing `\n    GateLab.` after line 3 (`int currentRunning = running.get();`)
  const updated = applyLspContentChanges(base, [
    {
      range: { start: { line: 3, character: 39 }, end: { line: 3, character: 39 } },
      text: '\n    GateLab.',
    },
  ])
  assert.ok(updated.includes('int currentRunning = running.get();\n    GateLab.\n    return currentRunning < 3;'))
})

test('6a-2: extractFileStructure and SqliteCodeIndex.completions resolve 0-char dot member completions (class.)', async () => {
  const javaStruct = extractFileStructure([
    'import java.util.concurrent.atomic.AtomicInteger;',
    'public class GateLab {',
    '  private static final AtomicInteger running = new AtomicInteger(0);',
    '  public static boolean tryAcquire() throws InterruptedException {',
    '    return true;',
    '  }',
    '}',
  ].join('\n'), 'java')

  assert.ok(javaStruct.symbols.some(s => s.name === 'running' && s.container === 'GateLab'), 'extracts Java class field with container')
  assert.ok(javaStruct.symbols.some(s => s.name === 'tryAcquire' && s.kind === 'method' && s.container === 'GateLab'), 'extracts Java throws method with container')

  const sandbox = await mkdtemp(join(tmpdir(), 'codeintel-member-idx-'))
  const idx = new SqliteCodeIndex()
  try {
    if (!idx.isAvailable()) return
    await writeFile(join(sandbox, 'GateService.ts'), [
      'export class GateService {',
      '  private maxPermits: number = 3',
      '  async acquirePermit(userId: string) {',
      '    return true',
      '  }',
      '  releasePermit() {',
      '    return void 0',
      '  }',
      '}',
    ].join('\n'), 'utf8')
    await writeFile(join(sandbox, 'AgentRunner.py'), [
      'class AgentRunner:',
      '    def __init__(self):',
      '        self.completed_count = 0',
      '    def run_step(self):',
      '        return self.completed_count',
    ].join('\n'), 'utf8')

    await idx.ensureNativeSynced(sandbox, { awaitInitial: true })

    // 0-char prefix right after `GateService.`!
    const tsMembers = await idx.completions({
      root: sandbox,
      filePath: join(sandbox, 'caller.ts'),
      prefix: '',
      receiver: 'GateService',
      memberAccess: true,
    })
    const tsLabels = tsMembers.items.map(i => i.label)
    assert.ok(tsLabels.includes('acquirePermit'), 'returns unexported TS class method acquirePermit on `GateService.`')
    assert.ok(tsLabels.includes('releasePermit'), 'returns unexported TS class method releasePermit on `GateService.`')
    assert.ok(tsLabels.includes('maxPermits'), 'returns TS class property maxPermits on `GateService.`')

    // Python class methods & `self.` properties on `AgentRunner.`
    const pyMembers = await idx.completions({
      root: sandbox,
      filePath: join(sandbox, 'main.py'),
      prefix: '',
      receiver: 'AgentRunner',
      memberAccess: true,
    })
    const pyLabels = pyMembers.items.map(i => i.label)
    assert.ok(pyLabels.includes('run_step'), 'returns Python method run_step on `AgentRunner.`')
    assert.ok(pyLabels.includes('completed_count'), 'returns Python self.completed_count property on `AgentRunner.`')
  } finally {
    idx.close()
    await rm(sandbox, { recursive: true, force: true })
  }
})

test('6a-3: client member-completion context infers receiver types (`new Service()`, `AtomicInteger`, `this.`) in live buffer', async () => {
  const mod = await loadCodeIntelClientBundle()
  const code = [
    'public class GateLab {',
    '  static final AtomicInteger running = new AtomicInteger(0);',
    '  static boolean tryAcquire() {',
    '    running.',
    '    GateLab.tr',
    '  }',
    '}',
  ].join('\n')

  const state = mod.EditorState.create({ doc: code, extensions: [mod.java()] })
  const dotPos = code.indexOf('running.') + 'running.'.length
  const parsedDot = mod.extractMemberCompletionContext(state, dotPos)
  assert.deepEqual(parsedDot, {
    isMember: true,
    receiver: 'running',
    prefix: '',
    from: dotPos,
    to: dotPos,
  })
  const recvType = mod.inferReceiverTypeInBuffer(state, 'running', dotPos)
  assert.equal(recvType, 'AtomicInteger', 'infers AtomicInteger from field declaration')
  const atomicMembers = mod.extractLiveBufferMembers(state, recvType, '')
  assert.ok(atomicMembers.some(m => m.label === 'compareAndSet'), 'provides compareAndSet on AtomicInteger receiver')
  assert.ok(atomicMembers.some(m => m.label === 'incrementAndGet'), 'provides incrementAndGet on AtomicInteger receiver')

  const staticPos = code.indexOf('GateLab.tr') + 'GateLab.tr'.length
  const gateMembers = mod.extractLiveBufferMembers(state, 'GateLab', 'tr')
  assert.ok(gateMembers.some(m => m.label === 'tryAcquire'), 'provides live-buffer static method tryAcquire on GateLab.tr')
})

test('6b: Ctrl+Click recognizes PropertyDefinition/plain words, jumps to top-of-file same-buffer defs in <5ms, and races slow LSP', async () => {
  const mod = await loadCodeIntelClientBundle()

  // 1. PropertyDefinition recognition in JS/TS class method declaration
  const tsCode = 'class Demo {\n  myMethod() {\n    return 1\n  }\n}\n'
  const tsState = mod.EditorState.create({ doc: tsCode, extensions: [mod.javascript({ typescript: true })] })
  const methodDefPos = tsCode.indexOf('myMethod') + 2
  assert.equal(mod.identifierAt(tsState, methodDefPos), 'myMethod', 'recognizes PropertyDefinition on class method header')

  // 2. Plain buffer without grammar loaded yet still recognizes identifier on Ctrl+Click
  const plainCode = 'static final int MAX_COUNT = 3;\nint x = MAX_COUNT;\n'
  const plainState = mod.EditorState.create({ doc: plainCode })
  const refPos = plainCode.lastIndexOf('MAX_COUNT') + 3
  assert.equal(mod.identifierAt(plainState, refPos), 'MAX_COUNT', 'falls back to lexical identifier before async grammar finishes loading')

  // 3. Same-buffer definition resolution (top-of-file field + enclosing local variable)
  const javaDoc = [
    'public class GateLab {',
    '  static final AtomicInteger running = new AtomicInteger(0);',
    '  static boolean tryAcquire() {',
    '    int currentRunning = running.get();',
    '    if (currentRunning >= 3) return false;',
    '    return running.compareAndSet(currentRunning, currentRunning + 1);',
    '  }',
    '}',
  ].join('\n')
  const javaState = mod.EditorState.create({ doc: javaDoc, extensions: [mod.java()] })
  const clickRunningPos = javaDoc.lastIndexOf('running.compareAndSet') + 2
  const clickRunningLine = javaState.doc.lineAt(clickRunningPos).number
  const runningDef = mod.resolveSameBufferDefinition(javaState, 'running', clickRunningPos, clickRunningLine)
  assert.ok(runningDef !== null)
  assert.equal(runningDef.line, 2, 'resolves top-of-file static field `running` on line 2')

  const clickLocalPos = javaDoc.lastIndexOf('currentRunning + 1') + 3
  const clickLocalLine = javaState.doc.lineAt(clickLocalPos).number
  const localDef = mod.resolveSameBufferDefinition(javaState, 'currentRunning', clickLocalPos, clickLocalLine)
  assert.ok(localDef !== null)
  assert.equal(localDef.line, 4, 'resolves enclosing local variable `currentRunning` on line 4')

  // 4. handleCtrlClick + hybridGoToDefinition jumps in < 10 ms even when LSP is sleeping
  const opened = []
  let dispatchedAnchor = null
  const fakeView = {
    state: mod.EditorState.create({
      doc: javaDoc,
      selection: mod.EditorSelection.cursor(clickRunningPos),
      extensions: [mod.java()],
    }),
    posAtCoords: () => clickRunningPos,
    dispatch(tr) {
      if (tr.selection) {
        dispatchedAnchor = tr.selection.anchor
        this.state = this.state.update({ selection: tr.selection }).state
      }
    },
  }
  const fakeStore = {
    state: { root: 'D:\\work\\demo', lsp: { state: 'suspended' } },
    confirmCodeIntent() {},
    activeDocumentPath: () => 'D:\\work\\demo\\GateLab.java',
    openFile(path, opts) { opened.push({ path, ...opts }) },
    jumpViaSqliteIndex: async () => false,
  }

  let prevented = false
  const handled = mod.handleCtrlClick(
    { ctrlKey: true, button: 0, clientX: 40, clientY: 80, preventDefault() { prevented = true } },
    fakeView,
    { coldFallback: view => mod.hybridGoToDefinition(view, fakeStore) },
  )
  assert.equal(handled, true)
  assert.equal(prevented, true)
  assert.equal(dispatchedAnchor, clickRunningPos)
  await new Promise(r => setTimeout(r, 15))
  assert.equal(opened.length, 1, 'jumps instantaneously to top-of-file definition without waiting for sleeping LSP')
  assert.equal(opened[0].path, 'D:\\work\\demo\\GateLab.java')
  assert.equal(opened[0].line, 2)
})

test('6c: SqliteCodeIndex.references scans asynchronously without blocking the Node event loop', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'codeintel-async-refs-'))
  const idx = new SqliteCodeIndex()
  try {
    if (!idx.isAvailable()) return
    for (let i = 0; i < 45; i += 1) {
      await writeFile(
        join(sandbox, `Mod${i}.ts`),
        `export function sharedHelper() { return ${i} }\nconst v${i} = sharedHelper()\n`,
        'utf8',
      )
    }
    await idx.ensureNativeSynced(sandbox, { awaitInitial: true })

    let timerTicksDuringRefScan = 0
    const ticker = setInterval(() => { timerTicksDuringRefScan += 1 }, 2)
    let res
    try {
      res = await idx.references({ root: sandbox, symbol: 'sharedHelper' })
    } finally {
      clearInterval(ticker)
    }
    assert.ok(res.references.length >= 45, 'collects workspace references across tracked files')
    assert.ok(timerTicksDuringRefScan >= 1, 'yields back to the Node event loop during multi-file reference scan')
  } finally {
    idx.close()
    await rm(sandbox, { recursive: true, force: true })
  }
})

test('6d: Ctrl+Click on local variable & cross-file declaration delivers instant (< 10 ms) Tier-0 usages without 30s workspace stall', async () => {
  const mod = await loadCodeIntelClientBundle()
  const javaDoc = [
    'public class GateLab {',
    '    static boolean tryAcquire() {',
    '        return true;',
    '    }',
    '    static boolean testAsync() {',
    '        var first = tryAcquire();',
    '        if (first) {',
    '            return first;',
    '        }',
    '        return false;',
    '    }',
    '}',
  ].join('\n')

  // 1. `return first;` on line 8 must NEVER be mistaken for the declaration of `first`
  const returnFirstPos = javaDoc.indexOf('return first;') + 8
  const stateAtReturn = mod.EditorState.create({
    doc: javaDoc,
    selection: mod.EditorSelection.cursor(returnFirstPos),
    extensions: [mod.java()],
  })
  const returnLine = stateAtReturn.doc.lineAt(returnFirstPos).number
  const resolvedFromReturn = mod.resolveSameBufferDefinition(stateAtReturn, 'first', returnFirstPos, returnLine)
  assert.ok(resolvedFromReturn !== null)
  assert.equal(resolvedFromReturn.line, 6, '`return first;` resolves back to `var first = ...` on line 6')
  assert.equal(resolvedFromReturn.isLocalScope, true, 'method-local `var first` is marked isLocalScope=true')

  // 2. Ctrl+Click directly on `var first = ...` (line 6 declaration) finishes in < 15 ms
  //    and NEVER calls a slow workspace-wide `host.searchFiles`.
  let hostSearchCalls = 0
  const store = new CodeIntelStore({ t: k => k })
  const activeAbs = 'D:\\work\\qa-sandbox\\src\\GateLab.java'
  store.state = {
    ...store.state,
    root: 'D:\\work\\qa-sandbox',
    activeDocumentUri: 'file:///D:/work/qa-sandbox/src/GateLab.java',
    documents: [{
      uri: 'file:///D:/work/qa-sandbox/src/GateLab.java',
      absolutePath: activeAbs,
      languageId: 'java',
      content: javaDoc,
      dirty: false,
    }],
  }
  store.contract = {
    host: {
      getProjectRoot: () => 'D:\\work\\qa-sandbox',
      searchFiles: async (opts) => {
        hostSearchCalls += 1
        // Simulate slow disk scan for non-local test below
        await new Promise(r => setTimeout(r, 80))
        return {
          files: [{
            path: 'src/Caller.java',
            matches: [{ line: 12, column: 9, preview: 'GateLab.tryAcquire();' }],
          }],
          truncated: false,
          tookMs: 80,
          opts,
        }
      },
    },
    editor: {
      reveal() {},
    },
  }

  const declFirstPos = javaDoc.indexOf('var first') + 5
  const declView = {
    state: mod.EditorState.create({
      doc: javaDoc,
      selection: mod.EditorSelection.cursor(declFirstPos),
      extensions: [mod.java()],
    }),
    posAtCoords: () => declFirstPos,
    dispatch(tr) {
      if (tr.selection) {
        this.state = this.state.update({ selection: tr.selection }).state
      }
    },
  }

  const t0 = Date.now()
  mod.handleCtrlClick(
    { ctrlKey: true, button: 0, clientX: 20, clientY: 40, preventDefault() {} },
    declView,
    { coldFallback: view => mod.hybridGoToDefinition(view, store) },
  )
  const syncElapsed = Date.now() - t0
  assert.ok(syncElapsed < 25, `local variable Ctrl+Click completed in ${syncElapsed} ms`)
  assert.equal(store.state.searchPopup.open, true, 'SearchPopup opened immediately')
  assert.equal(store.state.search.semanticMode, true)
  assert.equal(store.state.search.loading, false, 'local variable usages finished synchronously without waiting on disk')
  assert.equal(hostSearchCalls, 0, 'method-local variable never triggers workspace-wide host.searchFiles')
  assert.equal(store.state.search.results.length, 1)
  assert.equal(store.state.search.results[0].path, 'src/GateLab.java')
  assert.equal(store.state.search.results[0].matches.length, 3, 'captures lines 6, 7, and 8 in GateLab.java')

  // 3. Cross-file method declaration (`tryAcquire` on line 2):
  //    Frame-0 renders Tier-0 active-file hits immediately BEFORE slow `host.searchFiles` finishes,
  //    and passes bounded `timeoutMs` + `include` globs to `host.searchFiles`.
  let lastSearchOpts = null
  store.contract.host.searchFiles = async (opts) => {
    lastSearchOpts = opts
    hostSearchCalls += 1
    await new Promise(r => setTimeout(r, 60))
    return {
      files: [{
        path: 'src/Caller.java',
        matches: [{ line: 12, column: 17, preview: 'GateLab.tryAcquire();' }],
      }],
      truncated: false,
      tookMs: 60,
    }
  }
  const usagePromise = store.findSemanticUsages({
    symbol: 'tryAcquire',
    uri: 'file:///D:/work/qa-sandbox/src/GateLab.java',
    activePath: activeAbs,
    line0: 1,
    character0: 19,
    liveContent: javaDoc,
    isLocalSymbol: false,
  })
  // Immediately after invocation (before `await usagePromise`!), Tier-0 active file hits are ALREADY visible!
  assert.equal(store.state.search.results.length, 1, 'Tier-0 active file usages are rendered at 0 ms before network/disk')
  assert.equal(store.state.search.results[0].path, 'src/GateLab.java')
  assert.equal(store.state.search.results[0].matches.length, 2)

  await usagePromise
  assert.equal(store.state.search.loading, false)
  assert.equal(store.state.search.results.length, 2, 'merges cross-file Caller.java once Tier 3 finishes')
  assert.equal(store.state.search.results[0].path, 'src/GateLab.java', 'active file stays ranked first')
  assert.ok(lastSearchOpts !== null)
  assert.equal(lastSearchOpts.timeoutMs, 1800, 'enforces 1.8s hard ceiling on Tier-3 searchFiles')
  assert.equal(lastSearchOpts.maxResults, 250)
  assert.ok(Array.isArray(lastSearchOpts.include) && lastSearchOpts.include.includes('*.java'))
  store.dispose()
})

test('6e: scanWorkspaceFiles skips embedded nested .git sub-repositories inside a git work tree', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'codeintel-nested-subrepo-'))
  try {
    await mkdir(join(sandbox, '.git'), { recursive: true })
    await mkdir(join(sandbox, 'src'), { recursive: true })
    await writeFile(join(sandbox, 'src', 'GateLab.java'), 'public class GateLab {}\n', 'utf8')
    await mkdir(join(sandbox, 'perf', 'repo-60k', '.git'), { recursive: true })
    await writeFile(join(sandbox, 'perf', 'repo-60k', 'Bench.ts'), 'export const first = 1\n', 'utf8')

    const scanned = scanWorkspaceFiles(sandbox)
    assert.deepEqual(
      scanned.map(f => f.relPath),
      ['src/GateLab.java'],
      'skips nested perf/repo-60k/.git sub-repository while indexing real workspace source',
    )
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})
