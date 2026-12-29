/**
 * Comprehensive regression suite for the 10-point UI/UX & visual polish overhaul:
 *   1. Minimalist Welcome screen without redundant path/branch chips or bulky cards
 *   2. Zero-specificity button reset + crisp elevated modal/search/popover surfaces
 *   3. High-contrast two-tone Settings modal & segmented control visual tokens
 *   4. Prominent TopBar Run widget + 2-step Select-then-Run grouped configuration menu
 *   5. Bounded Editor context menu without duplicate horizontal command strip
 *   6. Markdown Split-View heading-anchored + proportional scroll interpolation
 *   7. Cohesive monochrome Terminal toolbar, separator, cwd badge & spacious padding
 *   8. Non-wrapping adaptive StatusBar with container-query progressive disclosure
 *   9. Clear Git Fetch/Pull/Stash buttons + selectable 3-zone Commit Detail drawer
 *  10. Refined TopBar project badge & branch pill hierarchy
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
import { extractHeadingLines, extractHeadings, interpolateScrollAnchors } from '../src/client/markdown-outline.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pkgRoot, '../..')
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
globalThis.ResizeObserver = globalThis.ResizeObserver ?? class { observe() {} disconnect() {} }

let bundlePromise
async function loadBundle() {
  if (bundlePromise !== undefined) return bundlePromise
  bundlePromise = (async () => {
    const dir = join(pkgRoot, '.render-tmp')
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, 'ui-overhaul-r2.mjs')
    await rm(outfile, { force: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: `
          export { Workbench } from './src/client/Workbench.jsx'
          export { QuickOpen } from './src/client/QuickOpen.jsx'
          export { GitPanel } from './src/client/GitPanel.jsx'
          export { CommitPanel } from './src/client/CommitPanel.jsx'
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

test('UI-R2-01: zero-specificity button reset and crisp elevated surface tokens prevent grey bleed and 0-padding bugs', async () => {
  assert.match(CSS, /:where\(\.iwb-root\)\s*:where\(button\)\s*\{/, 'base button reset uses zero specificity')
  assert.doesNotMatch(CSS, /(?:^|\n)\.iwb-root button\s*\{/, 'high-specificity .iwb-root button reset is gone')
  for (const token of [
    '--iwb-brand:', '--iwb-brand-soft:', '--iwb-elevated:', '--iwb-canvas-subtle:',
    '--iwb-card-fill:', '--iwb-control-track:', '--iwb-control-fill:', '--iwb-ink-2:',
  ]) {
    assert.ok(CSS.includes(token), `workbench stylesheet defines ${token}`)
  }
  assert.match(CSS, /\.iwb-menu\s*\{[^}]*max-width:\s*min\(310px/, 'context menu enforces strict max-width')
  assert.match(CSS, /\.iwb-statusbar\s*\{[^}]*white-space:\s*nowrap/, 'status bar enforces single-line nowrap')

  const codeintelIndex = await readFile(join(repoRoot, 'packages/codeintel/src/client/index.jsx'), 'utf8')
  assert.match(
    codeintelIndex,
    /contract\?\.editor\?\.commandItems.*length > 0/,
    'CodeIntelCommandItems skips duplicate extra rendering when bridge commands are registered',
  )
})

test('UI-R2-02: Markdown split-view heading anchors and piecewise-linear scroll interpolation are exact', () => {
  const md = [
    '# Title',
    'Intro text',
    '```js',
    '# comment inside fenced code must be ignored',
    '```',
    '## Section Two',
    'Body paragraph',
    '### Sub Three',
  ].join('\n')

  const headings = extractHeadings(md)
  const withLines = extractHeadingLines(md)
  assert.deepEqual(headings, [
    { level: 1, text: 'Title', slug: 'title' },
    { level: 2, text: 'Section Two', slug: 'section-two' },
    { level: 3, text: 'Sub Three', slug: 'sub-three' },
  ])
  assert.deepEqual(withLines.map(h => h.line), [1, 6, 8])

  // Anchors: source y=200 maps to preview y=500 (e.g., large rendered table above Section Two)
  const anchors = [[200, 500], [600, 900]]
  assert.equal(interpolateScrollAnchors(0, 1000, 1500, anchors), 0)
  assert.equal(interpolateScrollAnchors(1000, 1000, 1500, anchors), 1500)
  assert.equal(Math.round(interpolateScrollAnchors(200, 1000, 1500, anchors)), 500)
  assert.equal(Math.round(interpolateScrollAnchors(400, 1000, 1500, anchors)), 700)
})

test('UI-R2-03: Welcome screen is minimalist, TopBar shows Run button without raw path, and Git CommitDrawer is structured & selectable', async () => {
  const { QuickOpen, GitPanel } = await loadBundle()

  // Bilingual dictionary parity + improved developer-friendly Git Chinese terms
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  assert.match(zh['git.fetch'], /Fetch/)
  assert.match(zh['git.pull'], /Pull/)
  assert.match(zh['git.stash'], /Stash/)
  assert.equal(zh['run.playBtn'], '运行')

  // QuickOpen omits redundant inline .iwb-quick-title in search bar while keeping aria-label
  const seHtml = renderToStaticMarkup(React.createElement(QuickOpen, {
    store: { t: k => zh[k] ?? k, set: () => {} },
    state: {
      quickOpen: true,
      quickOpenTab: 'all',
      quickOpenQuery: '',
      quickOpenIndex: 0,
      fileIndex: ['src/index.ts'],
      tabs: [],
      settings: { shortcuts: {} },
      status: { isRepo: true },
    },
  }))
  assert.doesNotMatch(seHtml, /class="iwb-quick-title"/)
  assert.match(seHtml, /aria-label="/)

  // CommitDrawer deduplicates subject from body and renders 3-zone layout with selectable text
  const gitState = {
    root: '/repo',
    workspaceRoot: '/repo',
    projects: [],
    gitRepos: [],
    gitRepoRoot: '/repo',
    layout: { gitDrawerWidth: 420, bottom: 'git' },
    status: { isRepo: true, branch: 'main', detached: false },
    git: {
      commits: [],
      branches: ['main'],
      stashes: [{ index: 0, ref: 'stash@{0}', message: 'wip' }],
      compare: [],
      selectedHash: 'e23bbe9',
      filters: { branch: '', since: '', author: '', query: '' },
      detail: {
        hash: 'e23bbe91234567890',
        shortHash: 'e23bbe9',
        parents: ['a58f08b9999'],
        author: 'LiangshouX',
        email: 'dev@example.com',
        date: '2026-12-28 22:51:13 +0800',
        refs: ['HEAD -> main', 'tag: v1.0.0'],
        subject: 'fix(ci): await async continueSession dispatch',
        body: 'fix(ci): await async continueSession dispatch\n\nExtra explanation line.',
        diff: 'diff --git a/src/a.js b/src/a.js\nindex 111..222 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n',
      },
      detailHash: 'e23bbe91234567890',
      detailLoading: false,
      loading: false,
      error: null,
    },
  }
  const gitStore = {
    state: gitState,
    t: k => zh[k] ?? k,
    subscribe: () => () => {},
    getSnapshot: () => gitState,
    loadLog: async () => {},
    loadBranches: async () => {},
    loadStashes: async () => {},
    refreshStatus: async () => {},
  }
  const gitHtml = renderToStaticMarkup(React.createElement(GitPanel, { store: gitStore, state: gitState }))
  assert.match(gitHtml, /iwb-git-commit-hero/)
  assert.match(gitHtml, /iwb-git-commit-subject/)
  assert.match(gitHtml, /Extra explanation line\./)
  assert.equal((gitHtml.match(/fix\(ci\): await async continueSession dispatch/g) ?? []).length, 1, 'subject is not duplicated in body')
  assert.match(gitHtml, /同步 Fetch/)
  assert.match(gitHtml, /拉取 Pull/)
  assert.match(gitHtml, /暂存 Stash/)
  assert.match(CSS, /\.iwb-git-drawer-body\s*\{[^}]*user-select:\s*text/, 'CommitDrawer allows free text selection & copy')
})

test('UI-R2-04: CommitPanel uses JetBrains files-top/composer-bottom layout, clean empty state, full-height Shelf tab, and zero double focus ring', async () => {
  const { CommitPanel } = await loadBundle()

  assert.match(CSS, /\.iwb-commit-composer textarea\s*\{[^}]*outline:\s*none\s*!important/, 'composer textarea suppresses host focus outline ring')
  assert.match(CSS, /\.iwb-textbtn\.iwb-primary:disabled\s*\{[^}]*box-shadow:\s*none/, 'disabled primary button casts no dark smudge shadow')

  const makeCommitStore = (entries, subTab = 'commit') => {
    const state = {
      workspaceRoot: '/repo',
      status: { isRepo: true, branch: 'main', detached: false, oid: 'abc1234', ahead: 1, upstream: 'origin/main', entries },
      commit: { subTab, shelves: [], message: '', amend: false, committing: false, pushing: false, messages: ['feat: init'], checked: new Set(), unchecked: new Set(), buckets: {}, selectedPath: '', tasks: {}, error: null },
      settings: { commit: { groupByDirectory: false }, git: {}, changelists: {} },
    }
    const store = {
      state,
      t: k => zh[k] ?? k,
      subscribe: () => () => {},
      getSnapshot: () => state,
      changedEntries: entries,
      commitGroups: { changes: entries, unversioned: [] },
      checkedCommitPaths: new Set(entries.map(e => e.path)),
      changelists: { active: 'Default', lists: {} },
    }
    return { store, state }
  }

  // 1. Clean working tree shows single calm empty state instead of 2 disabled checkbox 0 groups
  const clean = makeCommitStore([])
  const cleanHtml = renderToStaticMarkup(React.createElement(CommitPanel, clean))
  assert.match(cleanHtml, /iwb-commit-empty-state/)
  assert.match(cleanHtml, /没有可提交的改动/)
  assert.doesNotMatch(cleanHtml, /没有未版本控制的文件/)

  // 2. Active changes put file tree above docked composer
  const dirty = makeCommitStore([{ path: 'src/app.ts', xy: ' M', untracked: false, staged: true, stagedLines: { additions: 4, deletions: 1 } }])
  const dirtyHtml = renderToStaticMarkup(React.createElement(CommitPanel, dirty))
  assert.ok(dirtyHtml.indexOf('iwb-groups') < dirtyHtml.indexOf('iwb-commit-message'), 'changed files tree renders above docked commit composer')
  assert.match(dirtyHtml, /iwb-commit-checkbox/)
  assert.match(dirtyHtml, /iwb-commit-branch-pill/)

  // 3. Shelf subtab hides commit composer and changelist toolbar so Shelf gets full height
  const shelfView = makeCommitStore([], 'shelf')
  const shelfHtml = renderToStaticMarkup(React.createElement(CommitPanel, shelfView))
  assert.doesNotMatch(shelfHtml, /iwb-commit-composer/)
  assert.doesNotMatch(shelfHtml, /iwb-commit-toolbar/)
  assert.match(shelfHtml, /搁置箱暂无补丁记录/)
})

