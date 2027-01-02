/**
 * Regression suite for the 6-item Workbench UX & Sticky Iteration:
 *   1. Terminal bottom dock zero left blank gutter & `.iwb-term-pane` surface sync;
 *   2. Git branch popover viewport flip/scroll clamping + cloned remote-tracking
 *      branches discovery & automatic local `--track` checkout;
 *   3. Markdown edit-mode persistent `[ 预览 | 分栏 | 源码 ]` segmented switcher;
 *   4. Notepad++-style smart selection occurrence highlighting (`collectSelectionMatchRanges`);
 *   5. Codebase-wide sticky top-gap prevention audit (`.iwb-markdown`, `.iwb-groups`,
 *      and all `position: sticky` rules across `workbench` and `codeintel`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { branches as gitBranches, checkout as gitCheckout, status as gitStatus } from '../src/host/git.js'
import { createClock, createTerminalDouble, loadTerminalModule } from './terminal-support.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const moduleRequire = createRequire(import.meta.url)

let bundlePromise

async function loadClientBundle() {
  if (bundlePromise !== undefined) return bundlePromise
  bundlePromise = (async () => {
    const dir = join(root, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'ux-upgrade-iteration-entry.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: root,
      stdin: {
        contents: `
          export { CSS } from './src/client/styles.js'
          export { WorkbenchStore } from './src/client/store.js'
          export { EditorArea } from './src/client/EditorArea.jsx'
          export { MarkdownView } from './src/client/MarkdownView.jsx'
          export { branchRows, computePopoverPlacement } from './src/client/GitPanel.jsx'
          export { collectSelectionMatchRanges, editorExtensions } from './src/client/CodeEditor.jsx'
          export { EditorState, EditorSelection } from '@codemirror/state'
        `,
        resolveDir: root,
        loader: 'jsx',
        sourcefile: 'ux-upgrade-iteration-entry.jsx',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: ['node20'],
      external: ['react', 'react-dom', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives'],
      alias: {
        '@xterm/xterm/css/xterm.css': moduleRequire.resolve('@xterm/xterm/css/xterm.css'),
        '@xterm/xterm': join(root, 'tests/stubs/xterm.js'),
        '@xterm/addon-fit': join(root, 'tests/stubs/addon-fit.js'),
        'virtual:pdf-worker': join(root, 'tests/stubs/pdf-worker.js'),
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

function cssRuleBody(css, selector) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`)
  const match = re.exec(clean)
  assert.ok(match !== null, `expected CSS rule for selector: ${selector}`)
  return match[1]
}

test('Item 1: bottom dock removes 44px/48px left blank gutter and syncs terminal pane surface', async () => {
  const { CSS } = await loadClientBundle()
  const bottomBody = cssRuleBody(CSS, '.iwb-bottom-body')
  const bottomTabs = cssRuleBody(CSS, '.iwb-bottom-tabs')
  const termPane = cssRuleBody(CSS, '.iwb-term-pane')

  assert.doesNotMatch(bottomBody, /padding-left:\s*44px/, '.iwb-bottom-body must not leave a 44px left blank gutter')
  assert.match(bottomBody, /padding:\s*0\s*;/, '.iwb-bottom-body spans flush to the left edge')
  assert.doesNotMatch(bottomTabs, /48px/, '.iwb-bottom-tabs must not offset tabs by 48px on the left')
  assert.match(termPane, /background:\s*var\(--iwb-term-bg,\s*var\(--iwb-bg\)\)/, '.iwb-term-pane matches resolved xterm background')

  const termMod = await loadTerminalModule()
  const clock = createClock()
  const terminal = createTerminalDouble(clock)
  const paneProps = {}
  const fakePane = {
    style: {
      setProperty(k, v) { paneProps[k] = v },
    },
  }
  terminal.element.closest = (sel) => (sel === '.iwb-term-pane' ? fakePane : null)
  termMod.applyTerminalTheme(terminal, termMod.THEME_LIGHT, terminal.element)
  assert.equal(paneProps['--iwb-term-bg'], termMod.TERMINAL_PALETTE_LIGHT.background)
  assert.equal(paneProps['--iwb-term-fg'], termMod.TERMINAL_PALETTE_LIGHT.foreground)
})

test('Item 2a: Git branch popover flips above bottom-dock trigger and clamps scrollable list height', async () => {
  const { CSS, computePopoverPlacement } = await loadClientBundle()
  const popoverCss = cssRuleBody(CSS, '.iwb-branch-popover')
  const listCss = cssRuleBody(CSS, '.iwb-branch-list')

  assert.match(popoverCss, /display:\s*flex/, 'popover is a flex column so list scrolls within clamped maxHeight')
  assert.match(popoverCss, /flex-direction:\s*column/)
  assert.match(listCss, /overflow-y:\s*auto/, 'branch list scrolls vertically when branches exceed max height')
  assert.match(listCss, /min-height:\s*0/)

  // Trigger near bottom of an 800px window (typical bottom-dock Git toolbar at y=620..646)
  const flipped = computePopoverPlacement({
    x: 120,
    y: 650,
    anchorTop: 620,
    anchorBottom: 646,
    desiredHeight: 340,
    width: 340,
    viewportWidth: 1280,
    viewportHeight: 800,
  })
  assert.equal(flipped.flipped, true, 'flips above trigger when bottom dock lacks space below')
  assert.ok(typeof flipped.bottom === 'string' && flipped.bottom.endsWith('px'))
  assert.equal(flipped.top, undefined)
  assert.ok(parseInt(flipped.maxHeight, 10) >= 500, 'gives full upper viewport headroom above dock')

  // Trigger near top with ample room below stays below
  const below = computePopoverPlacement({
    x: 120,
    y: 90,
    anchorTop: 60,
    anchorBottom: 86,
    desiredHeight: 320,
    width: 340,
    viewportWidth: 1280,
    viewportHeight: 800,
  })
  assert.equal(below.flipped, false)
  assert.equal(below.top, '90px')
})

test('Item 2b: freshly cloned repo with 20 remote branches lists all 20 branches and checks out tracking local branch', async () => {
  const { branchRows } = await loadClientBundle()
  const sandbox = await mkdtemp(join(tmpdir(), 'iwb-git-clone20-'))
  const originDir = join(sandbox, 'origin-src')
  const cloneDir = join(sandbox, 'cloned-work')
  try {
    await mkdir(originDir, { recursive: true })
    const runGitRaw = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' })
    runGitRaw(originDir, ['init', '-b', 'main'])
    runGitRaw(originDir, ['config', 'user.email', 'qa@example.com'])
    runGitRaw(originDir, ['config', 'user.name', 'QA Bot'])
    await writeFile(join(originDir, 'README.md'), '# multi-branch fixture\n', 'utf8')
    runGitRaw(originDir, ['add', '.'])
    runGitRaw(originDir, ['commit', '-m', 'init main'])

    // Create 19 additional branches in origin (20 total branches)
    for (let i = 1; i <= 19; i += 1) {
      const bName = `feature/branch-${String(i).padStart(2, '0')}`
      runGitRaw(originDir, ['branch', bName])
    }

    // Clone into cloneDir: locally only `refs/heads/main` exists, while all 20 live in `refs/remotes/origin/*`
    runGitRaw(sandbox, ['clone', originDir, cloneDir])

    const env = { root: cloneDir }
    const listed = await gitBranches(env)
    assert.equal(listed.current, 'main')
    assert.deepEqual(listed.locals, ['main'])
    assert.equal(listed.remotes.length, 20, 'lists all 20 remote-tracking branches without origin/HEAD')
    assert.ok(!listed.remotes.some(r => r.endsWith('/HEAD')), 'filters symbolic origin/HEAD')
    assert.ok(listed.names.includes('origin/feature/branch-17'), 'merged names include cloned remote branches')
    assert.equal(listed.names.length, 21, '1 local main + 20 remote origin/* entries')

    // Verify branchRows delete button & remote badge semantics
    const remoteSet = new Set(listed.remotes)
    const deleted = []
    const rows = branchRows(['main', 'feature/local-slash', 'origin/feature/branch-17'], {
      current: 'main',
      index: 2,
      remoteSet,
      remoteLabel: '远端',
      onChoose: () => {},
      onDelete: name => deleted.push(name),
    })
    const html = renderToStaticMarkup(React.createElement('div', null, rows))
    assert.match(html, /iwb-branch-remote-tag[^>]*>远端</, 'remote branch displays localized remote tag')
    // Local slash branch CAN be deleted when remoteSet distinguishes local vs remote; remote branch CANNOT
    assert.equal(rows[1].type, 'div', 'non-current local branch with slash has delete action')
    assert.equal(rows[2].type, 'button', 'remote tracking branch does not expose local branch delete button')

    // Checking out `origin/feature/branch-17` creates & checks out local tracking branch `feature/branch-17` (NOT detached HEAD!)
    const co = await gitCheckout(env, 'origin/feature/branch-17')
    assert.equal(co.branch, 'feature/branch-17')
    const st = await gitStatus(env)
    assert.equal(st.branch, 'feature/branch-17')
    assert.equal(st.detached, false, 'HEAD must be on local tracking branch, never detached')
    const upstream = runGitRaw(cloneDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim()
    assert.equal(upstream, 'origin/feature/branch-17', 'local branch tracks origin/feature/branch-17')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})

test('Item 3: clicking Edit directly from Markdown Preview keeps [Preview | Split | Source] switcher available', async () => {
  const { WorkbenchStore, EditorArea } = await loadClientBundle()
  const store = new WorkbenchStore(null, key => key, 'D:\\work\\demo')
  try {
    store.state = {
      ...store.state,
      root: 'D:\\work\\demo',
      workspaceRoot: 'D:\\work\\demo',
      tabs: [
        {
          id: 'tab-md-1',
          kind: 'file',
          path: 'D:\\work\\demo\\src\\第三课交付.md',
          rel: 'src/第三课交付.md',
          title: '第三课交付.md',
          preview: false,
          editing: false,
          view: 'preview',
          dirty: false,
          saving: false,
          draft: '# 课 03\n\n正文内容\n',
          payload: {
            kind: 'text',
            content: '# 课 03\n\n正文内容\n',
            encoding: 'utf-8',
            eol: '\n',
            truncated: false,
          },
        },
      ],
      activeId: 'tab-md-1',
    }

    // 1. Read-only preview shows segmented switcher
    let html = renderToStaticMarkup(React.createElement(EditorArea, { store }))
    assert.match(html, /title="editor\.splitView"/, 'split option visible in preview')

    // 2. Click Edit directly from Preview -> switches to code edit AND keeps Split option visible!
    store.setTabEditing('tab-md-1', true)
    assert.equal(store.state.tabs[0].editing, true)
    assert.equal(store.state.tabs[0].view, 'code')
    html = renderToStaticMarkup(React.createElement(EditorArea, { store }))
    assert.match(html, /title="editor\.splitView"/, 'split option MUST remain visible after clicking Edit from Preview')
    assert.match(html, /title="editor\.preview"/)
    assert.match(html, /title="editor\.source"/)

    // 3. Click Split while editing -> enters dual-column live editing
    store.setTabView('tab-md-1', 'split')
    assert.equal(store.state.tabs[0].editing, true)
    assert.equal(store.state.tabs[0].view, 'split')

    // 4. Click Source while in dual-column editing -> stays editing AND keeps Split option visible
    store.setTabView('tab-md-1', 'code')
    assert.equal(store.state.tabs[0].editing, true)
    html = renderToStaticMarkup(React.createElement(EditorArea, { store }))
    assert.match(html, /title="editor\.splitView"/, 'split option remains visible when toggling back to Source in edit mode')

    // 5. Switching to pure Preview exits edit mode cleanly
    store.setTabView('tab-md-1', 'preview')
    assert.equal(store.state.tabs[0].view, 'preview')
    assert.equal(store.state.tabs[0].editing, false)
  } finally {
    store.persist.cancel()
    store.dispose?.()
  }
})

test('Item 4: selecting an identifier or chunk sequence highlights matching occurrences without false word-interior noise', async () => {
  const { EditorState, EditorSelection, collectSelectionMatchRanges, editorExtensions } = await loadClientBundle()
  const sample = [
    'private final AtomicInteger completedCount = new AtomicInteger(0);',
    'private int account = 0;',
    'public void onToolCompleted() {',
    '  int count = completedCount.incrementAndGet();',
    '  if (count == 10) {',
    '    log.error("failed at {}", count);',
    '  }',
    '}',
  ].join('\n')

  // Select whole word `count` inside `if (count == 10)`
  const ifIdx = sample.indexOf('if (count == 10)') + 4
  const stateWord = EditorState.create({
    doc: sample,
    selection: EditorSelection.range(ifIdx, ifIdx + 'count'.length),
    extensions: editorExtensions({ readOnly: false }),
  })
  const wordHits = collectSelectionMatchRanges(stateWord)
  assert.equal(wordHits.length, 2, 'highlights the 2 other whole-word `count` occurrences (`int count` and `log.error(..., count)`), excluding `completedCount` and `account`')
  for (const hit of wordHits) {
    assert.equal(stateWord.sliceDoc(hit.from, hit.to), 'count')
  }

  // Select arbitrary multi-token chunk sequence `AtomicInteger` or `.incrementAndGet()`
  const chunkSample = 'int a = running.get();\nint b = running.get();\n'
  const firstChunk = chunkSample.indexOf('running.get()')
  const stateChunk = EditorState.create({
    doc: chunkSample,
    selection: EditorSelection.range(firstChunk, firstChunk + 'running.get()'.length),
  })
  const chunkHits = collectSelectionMatchRanges(stateChunk)
  assert.equal(chunkHits.length, 1, 'highlights identical multi-token chunk sequence `running.get()`')
  assert.equal(stateChunk.sliceDoc(chunkHits[0].from, chunkHits[0].to), 'running.get()')

  // Empty selection & pure whitespace selection produce zero matches
  const stateEmpty = EditorState.create({ doc: sample, selection: EditorSelection.cursor(ifIdx) })
  assert.deepEqual(collectSelectionMatchRanges(stateEmpty), [])

  const wsIdx = sample.indexOf('  int count')
  const stateWs = EditorState.create({ doc: sample, selection: EditorSelection.range(wsIdx, wsIdx + 2) })
  assert.deepEqual(collectSelectionMatchRanges(stateWs), [])
})

test('Item 5: deep sticky top-gap audit enforces zero scroll-container top gap across workbench and codeintel stylesheets', async () => {
  const { CSS, MarkdownView } = await loadClientBundle()
  const codeintelStyles = await readFile(resolve(root, '..', 'codeintel', 'src/client/styles.js'), 'utf8')

  // 1. `.iwb-markdown` scroll container has padding-top: 0, while `.iwb-markdown-inner` carries vertical spacing
  const mdRule = cssRuleBody(CSS, '.iwb-markdown')
  assert.match(mdRule, /padding:\s*0\s+max\(/, '.iwb-markdown scroll container must keep 0 top padding so sticky code toolbars sit flush at top: 0')
  const mdInnerRule = cssRuleBody(CSS, '.iwb-markdown-inner')
  assert.match(mdInnerRule, /padding:\s*22px\s+0\s+80px/, '.iwb-markdown-inner preserves vertical document padding')

  const mdHtml = renderToStaticMarkup(React.createElement(MarkdownView, {
    text: '# Title\n\n```java\nwhile (true) {}\n```\n',
    outlineOpen: false,
    onToggleOutline: () => {},
  }))
  assert.match(mdHtml, /class="iwb-markdown"><div class="iwb-markdown-inner">/, 'MarkdownView wraps content inside .iwb-markdown-inner')

  // 2. `.iwb-groups` scroll container in CommitPanel has 0 top padding above sticky `.iwb-group-header`
  const groupsRule = cssRuleBody(CSS, '.iwb-groups')
  assert.match(groupsRule, /padding:\s*0\s+0\s+10px/, '.iwb-groups must have 0 top padding above sticky .iwb-group-header')
  const groupHeaderRule = cssRuleBody(CSS, '.iwb-group-header')
  assert.match(groupHeaderRule, /position:\s*sticky/)
  assert.match(groupHeaderRule, /top:\s*0/)

  // 3. Audit every `position: sticky` rule across both workbench & codeintel CSS
  for (const [pkgName, sheet] of [['workbench', CSS], ['codeintel', codeintelStyles]]) {
    const clean = sheet.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const match of clean.matchAll(/([^{}]+)\{([^{}]*position:\s*sticky[^{}]*)\}/g)) {
      const selector = match[1].trim()
      const body = match[2]
      assert.doesNotMatch(
        body,
        /background(?:-color)?:\s*transparent\b/,
        `[${pkgName}] sticky rule "${selector}" must have an opaque background so scrolled content never bleeds through`,
      )
      if (/(?:^|[;\s])top\s*:/.test(body) && !selector.includes('.iwb-tree-sticky')) {
        assert.match(
          body,
          /(?:^|[;\s])top:\s*0(?:px)?(?:\s*!important)?\s*;/,
          `[${pkgName}] top-sticky rule "${selector}" must stick flush at top: 0 (or use explicit negative pad-top token compensation)`,
        )
      }
    }
  }
})
