/**
 * Phase 3 verification suite:
 * - Project-wide Replace in Files (`replaceInFiles` / `applyTextReplacement`:
 *   dryRun, literal `$` safety, regex capture groups, CRLF & UTF-16LE
 *   preservation, include/exclude file masks, symlink escape protection)
 * - Full Git workflow (`createBranch`, `deleteBranch`, `fetchRemote`, `pull`,
 *   `publishBranch`, `stashPush`/`stashList`/`stashApply`/`stashDrop`,
 *   `cherryPick`, 3-way `mergeSides`)
 * - `.svg` dual-mode preview (`readFileForPreview`), base64 binary upload
 *   (`createEntry`), and `PATH` / `WSL` / `fish` shell auto-discovery
 * - Cross-file `NavigationHistory` (`Alt+Left` / `Alt+Right`) & SVG data URLs
 * - 3-way `ConflictResolver` marker parser & hunk choice resolver
 * - QuickOpen CamelHumps fuzzy scoring & `:line:col` jump parsing
 * - Terminal ANSI stripper, `file:line:col` / `file(line,col)` stack-trace link
 *   parser & workspace-fenced resolver, and buffer search
 * - Bilingual `en` / `zh` i18n parity for all Phase 3 product keys
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

import { applyTextReplacement, replaceInFiles } from '../src/host/replace.js'
import {
  branches as listBranches,
  cherryPick,
  commit as gitCommit,
  createBranch,
  deleteBranch,
  fetchRemote,
  mergeSides,
  publishBranch,
  pull,
  stage,
  stashApply,
  stashDrop,
  stashList,
  stashPush,
} from '../src/host/git.js'
import { readFileForPreview, shellCandidates } from '../src/host/workspace.js'
import { createEntry } from '../src/host/fileops.js'
import { NavigationHistory, isSvgPath, svgPreviewSrc } from '../src/client/nav-history.js'
import { en, zh } from '../src/client/i18n.js'
import { loadTerminalModule } from './terminal-support.mjs'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function loadPhase3ClientHelpers() {
  const dir = join(pkgRoot, '.render-tmp')
  await mkdir(dir, { recursive: true })
  const outfile = join(dir, 'phase3-helpers.mjs')
  await rm(outfile, { force: true })
  await build({
    absWorkingDir: pkgRoot,
    stdin: {
      contents: `
        export { parseConflictMarkers, applyConflictChoice } from './src/client/ConflictResolver.jsx'
        export { camelHumpsInitials, quickScore } from './src/client/QuickOpen.jsx'
      `,
      resolveDir: pkgRoot,
      loader: 'js',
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
}

test('applyTextReplacement handles literal "$" safely and expands regex capture groups', () => {
  // Literal mode must NEVER treat `$&` or `$1` as regex backreferences.
  const literal = applyTextReplacement('price = COST + COST;', 'COST', '$100 ($&)', {
    caseSensitive: true,
  })
  assert.equal(literal.count, 2)
  assert.equal(literal.nextContent, 'price = $100 ($&) + $100 ($&);')

  // Regex mode expands `$1` / `$2` capture groups cleanly.
  const regex = applyTextReplacement('fn(alpha, beta)', '(\\w+),\\s*(\\w+)', '$2, $1', {
    regexp: true,
  })
  assert.equal(regex.count, 1)
  assert.equal(regex.nextContent, 'fn(beta, alpha)')
})

test('replaceInFiles supports dryRun, file masks, and preserves CRLF + UTF-16LE encoding', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'iwb-p3-replace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)

  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'tests'), { recursive: true })
  await writeFile(join(root, 'src', 'a.ts'), 'const oldName = 1;\r\nexport { oldName };\r\n', 'utf8')
  await writeFile(join(root, 'tests', 'a.test.ts'), 'const oldName = 2;\n', 'utf8')

  // UTF-16LE with BOM
  const utf16Content = 'const oldName = 3;\r\n'
  const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Content, 'utf16le')])
  await writeFile(join(root, 'src', 'utf16.ts'), utf16Buf)

  const env = { root, workspaceRoot: root, isRepo: false }

  // 1. Dry run with exclude mask skips tests/** and does not mutate disk.
  const preview = await replaceInFiles(env, {
    query: 'oldName',
    replacement: 'newName',
    exclude: ['tests/**'],
    dryRun: true,
  })
  assert.equal(preview.dryRun, true)
  assert.equal(preview.filesChanged, 1)
  assert.equal(preview.replacements, 2)
  assert.match(await readFile(join(root, 'src', 'a.ts'), 'utf8'), /oldName/)

  // 2. Project-wide replacement + targeted UTF-16LE file replacement preserve CRLF & UTF-16LE BOM.
  const applied = await replaceInFiles(env, {
    query: 'oldName',
    replacement: 'newName',
    exclude: ['tests/**'],
  })
  assert.equal(applied.filesChanged, 1)
  assert.equal(applied.replacements, 2)

  const utf16Applied = await replaceInFiles(env, {
    query: 'oldName',
    replacement: 'newName',
    paths: ['src/utf16.ts'],
  })
  assert.equal(utf16Applied.filesChanged, 1)
  assert.equal(utf16Applied.replacements, 1)

  const afterA = await readFile(join(root, 'src', 'a.ts'), 'utf8')
  assert.equal(afterA, 'const newName = 1;\r\nexport { newName };\r\n')
  // Excluded file remains untouched.
  assert.equal(await readFile(join(root, 'tests', 'a.test.ts'), 'utf8'), 'const oldName = 2;\n')

  // UTF-16LE file retains BOM + UTF-16LE encoding + CRLF.
  const rawUtf16 = await readFile(join(root, 'src', 'utf16.ts'))
  assert.equal(rawUtf16[0], 0xff)
  assert.equal(rawUtf16[1], 0xfe)
  assert.equal(rawUtf16.subarray(2).toString('utf16le'), 'const newName = 3;\r\n')
})

test('replaceInFiles refuses to mutate through a symlink', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'iwb-p3-symlink-'))
  const outside = await mkdtemp(join(tmpdir(), 'iwb-p3-outside-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const root = await realpath(dir)
  const secretPath = join(outside, 'secret.txt')
  await writeFile(secretPath, 'TOKEN = old\n', 'utf8')

  try {
    await symlink(secretPath, join(root, 'link.txt'))
  } catch {
    t.skip('symlinks require elevated privileges on this Windows host')
    return
  }

  await replaceInFiles({ root, workspaceRoot: root, isRepo: false }, {
    query: 'old',
    replacement: 'hacked',
    paths: ['link.txt'],
  })
  assert.equal(await readFile(secretPath, 'utf8'), 'TOKEN = old\n')
})

test('Git Phase 3 operations: branch create/delete, publish/fetch/pull, stash, cherry-pick, and 3-way mergeSides', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git is not installed')
    return
  }
  const baseDir = await mkdtemp(join(tmpdir(), 'iwb-p3-git-'))
  t.after(() => rm(baseDir, { recursive: true, force: true }))

  const remoteDir = join(baseDir, 'remote.git')
  const workDir = join(baseDir, 'work')
  const peerDir = join(baseDir, 'peer')
  await mkdir(remoteDir, { recursive: true })
  await mkdir(workDir, { recursive: true })

  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  run(remoteDir, 'init', '--bare', '-q', '-b', 'main')
  run(workDir, 'init', '-q', '-b', 'main')
  run(workDir, 'config', 'user.name', 'Phase3 Bot')
  run(workDir, 'config', 'user.email', 'p3@test.local')
  run(workDir, 'config', 'commit.gpgsign', 'false')
  run(workDir, 'config', 'core.autocrlf', 'false')
  run(workDir, 'remote', 'add', 'origin', remoteDir)

  await writeFile(join(workDir, 'app.txt'), 'line 1\nbase line\n', 'utf8')
  const root = await realpath(workDir)
  const env = { root, gitPath: '' }

  await stage(env, ['app.txt'])
  await gitCommit(env, 'initial commit', false)
  const published = await publishBranch(env, 'main', 'origin')
  assert.equal(published.branch, 'main')
  assert.equal(published.remote, 'origin')

  // Branch create & delete
  await createBranch(env, 'feature/temp', { checkout: false })
  let branches = await listBranches(env)
  assert.ok(branches.names.includes('feature/temp'))
  await deleteBranch(env, 'feature/temp', { force: false })
  branches = await listBranches(env)
  assert.ok(!branches.names.includes('feature/temp'))

  // Stash push / list / apply(pop) / drop
  await writeFile(join(workDir, 'untracked-stash.txt'), 'stashed note\n', 'utf8')
  await stashPush(env, { message: 'wip-note', includeUntracked: true })
  let stashes = await stashList(env)
  assert.equal(stashes.length, 1)
  assert.match(stashes[0].message, /wip-note/)

  await stashApply(env, stashes[0].index, { pop: false })
  assert.equal(await readFile(join(workDir, 'untracked-stash.txt'), 'utf8'), 'stashed note\n')
  await stashDrop(env, stashes[0].ref)
  stashes = await stashList(env)
  assert.equal(stashes.length, 0)
  await rm(join(workDir, 'untracked-stash.txt'), { force: true })

  // Peer clone pushes a commit so `fetchRemote` & `pull` bring it in
  run(baseDir, 'clone', '-q', remoteDir, peerDir)
  run(peerDir, 'config', 'user.name', 'Peer Bot')
  run(peerDir, 'config', 'user.email', 'peer@test.local')
  run(peerDir, 'config', 'commit.gpgsign', 'false')
  run(peerDir, 'config', 'core.autocrlf', 'false')
  await writeFile(join(peerDir, 'peer.txt'), 'from peer\n', 'utf8')
  run(peerDir, 'add', 'peer.txt')
  run(peerDir, 'commit', '-q', '-m', 'peer addition')
  run(peerDir, 'push', '-q', 'origin', 'main')

  await fetchRemote(env)
  await pull(env)
  assert.equal(await readFile(join(workDir, 'peer.txt'), 'utf8'), 'from peer\n')

  // Cherry-pick a commit from another branch
  await createBranch(env, 'side', { checkout: true })
  await writeFile(join(workDir, 'picked.txt'), 'cherry payload\n', 'utf8')
  await stage(env, ['picked.txt'])
  await gitCommit(env, 'side commit', false)
  const sideHash = run(workDir, 'rev-parse', 'HEAD').trim()
  run(workDir, 'checkout', '-q', 'main')
  await cherryPick(env, sideHash)
  assert.equal(await readFile(join(workDir, 'picked.txt'), 'utf8'), 'cherry payload\n')

  // Real 3-way merge conflict -> `mergeSides` extracts base, ours, theirs
  run(workDir, 'checkout', '-q', 'side')
  await writeFile(join(workDir, 'app.txt'), 'line 1\nside change\n', 'utf8')
  await stage(env, ['app.txt'])
  await gitCommit(env, 'side modifies app.txt', false)

  run(workDir, 'checkout', '-q', 'main')
  await writeFile(join(workDir, 'app.txt'), 'line 1\nmain change\n', 'utf8')
  await stage(env, ['app.txt'])
  await gitCommit(env, 'main modifies app.txt', false)

  assert.throws(() => run(workDir, 'merge', 'side'))
  const sides = await mergeSides(env, 'app.txt')
  assert.equal(sides.base, 'line 1\nbase line\n')
  assert.equal(sides.ours, 'line 1\nmain change\n')
  assert.equal(sides.theirs, 'line 1\nside change\n')
  assert.match(await readFile(join(workDir, 'app.txt'), 'utf8'), /<<<<<<< /)
})

test('SVG dual-mode preview, base64 binary upload, and shell auto-discovery work cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'iwb-p3-svg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = await realpath(dir)

  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'
  await writeFile(join(root, 'icon.svg'), svgText, 'utf8')

  const preview = await readFileForPreview(root, join(root, 'icon.svg'))
  assert.equal(preview.kind, 'text')
  assert.equal(preview.svg, true)
  assert.equal(preview.content, svgText)
  assert.ok(preview.dataUrl.startsWith('data:image/svg+xml;base64,'))

  assert.equal(isSvgPath('assets/icon.SVG'), true)
  assert.equal(isSvgPath('assets/icon.png'), false)
  assert.equal(svgPreviewSrc(preview, svgText, false), preview.dataUrl)
  assert.ok(svgPreviewSrc(preview, svgText, true).startsWith('data:image/svg+xml;charset=utf-8,'))

  // Base64 binary upload via `createEntry`
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const created = await createEntry(root, {
    parent: root,
    name: 'dropped.png',
    isDir: false,
    content: pngBytes.toString('base64'),
    encoding: 'base64',
  })
  assert.equal(created.path, 'dropped.png')
  assert.deepEqual(await readFile(join(root, 'dropped.png')), pngBytes)

  const shells = shellCandidates()
  assert.ok(Array.isArray(shells))
  const ids = new Set(shells.map(shell => shell.id))
  assert.equal(ids.size, shells.length, 'discovered shell candidate IDs are unique')
})

test('NavigationHistory records cross-file jumps, coalesces nearby lines, and replays Back/Forward', () => {
  const nav = new NavigationHistory(10)
  assert.equal(nav.canBack, false)
  assert.equal(nav.canForward, false)

  nav.record({ path: '/repo/a.ts', line: 10, column: 1 })
  // Nearby cursor movement within 5 lines updates current entry instead of spamming history.
  nav.record({ path: '/repo/a.ts', line: 12, column: 4 })
  assert.equal(nav.canBack, false)

  // Large jump within the same file pushes a new stop.
  nav.record({ path: '/repo/a.ts', line: 80, column: 1 })
  assert.equal(nav.canBack, true)

  // Cross-file jump pushes another stop.
  nav.record({ path: '/repo/b.ts', line: 5, column: 2 })
  assert.deepEqual(nav.back(), { path: '/repo/a.ts', line: 80, column: 1 })
  assert.equal(nav.canForward, true)
  assert.deepEqual(nav.back(), { path: '/repo/a.ts', line: 12, column: 4 })
  assert.equal(nav.back(), null)
  assert.deepEqual(nav.forward(), { path: '/repo/a.ts', line: 80, column: 1 })
})

test('ConflictResolver, QuickOpen CamelHumps, and Terminal stack-trace links & search work end-to-end', async () => {
  const { parseConflictMarkers, applyConflictChoice, camelHumpsInitials, quickScore } = await loadPhase3ClientHelpers()
  const term = await loadTerminalModule()

  // 1. 3-way conflict marker parsing & per-hunk resolution
  const conflicted = [
    'const header = true;',
    '<<<<<<< HEAD',
    'const mode = "ours";',
    '=======',
    'const mode = "theirs";',
    '>>>>>>> feature/branch',
    'export default mode;',
  ].join('\n')

  const parsed = parseConflictMarkers(conflicted)
  assert.equal(parsed.filter(seg => seg.kind === 'conflict').length, 1)
  const resolvedBoth = applyConflictChoice(conflicted, 'both', 0)
  assert.equal(parseConflictMarkers(resolvedBoth).filter(seg => seg.kind === 'conflict').length, 0)
  assert.match(resolvedBoth, /const mode = "ours";\nconst mode = "theirs";/)

  // 2. QuickOpen CamelHumps & `:line:col` query tolerance
  assert.equal(camelHumpsInitials('MyComponentEditor.jsx'), 'mcej')
  assert.equal(camelHumpsInitials('phase2-architecture.test.mjs'), 'p2atm')
  const camelHit = quickScore('src/client/MyComponentEditor.jsx', 'mce:42:5')
  const looseHit = quickScore('docs/misc-config-notes-extra.md', 'mce')
  assert.ok(camelHit !== null && looseHit !== null && camelHit > looseHit)

  // 3. Terminal ANSI stripping, stack-trace link parsing & workspace-fenced resolution
  const noisy = '\x1b[31mError:\x1b[0m at Object.<anonymous> (src/client/store.js:142:15) and packages\\app\\main.ts(28,7) outside http://localhost:3000'
  const clean = term.stripAnsi(noisy)
  assert.doesNotMatch(clean, /\x1b/)
  const links = term.parseStackTraceLinks(clean)
  assert.equal(links.length, 2)
  assert.deepEqual(
    links.map(item => ({ path: item.path, line: item.line, column: item.column })),
    [
      { path: 'src/client/store.js', line: 142, column: 15 },
      { path: 'packages\\app\\main.ts', line: 28, column: 7 },
    ],
  )
  assert.equal(
    term.resolveTerminalFileLink('src/client/store.js', 'D:\\work\\repo', 'D:\\work\\repo'),
    'D:\\work\\repo\\src\\client\\store.js',
  )
  assert.equal(
    term.resolveTerminalFileLink('../../outside/secret.js', 'D:\\work\\repo\\sub', 'D:\\work\\repo'),
    null,
  )

  const matches = term.findBufferMatches(['alpha beta', 'BETA gamma beta'], 'beta')
  assert.equal(matches.length, 3)
  assert.deepEqual(matches[1], { row: 1, col: 0, length: 4 })
})

test('Follow Agent mode auto-opens externally changed files while protecting dirty active buffers', async () => {
  const { WorkbenchStore } = await import('../src/client/store.js')
  const store = new WorkbenchStore({ locale: { subscribe: () => () => {} } }, key => key)
  const opened = []
  store.openFile = async (path, opts) => { opened.push({ path, opts }) }

  let statusEntries = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const method = String(url).split('/ide-workbench/api/')[1]
    const value = method === 'git.status'
      ? { isRepo: true, branch: 'main', detached: false, oid: 'abc1234', entries: statusEntries }
      : {}
    return { ok: true, status: 200, async json() { return { ok: true, value } } }
  }

  try {
    store.state = {
      ...store.state,
      workspaceRoot: 'C:\\work\\repo',
      root: 'C:\\work\\repo',
      gitRepoRoot: 'C:\\work\\repo',
      phase: 'ready',
      followAgent: false,
      status: { isRepo: true, branch: 'main', detached: false, oid: 'abc1234', entries: [] },
    }
    store.toggleFollowAgent()
    assert.equal(store.state.followAgent, true)

    // External AI change arrives while active editor is clean -> auto-opens preview tab.
    statusEntries = [{ path: 'src/agent-edit.ts', xy: '.M', staged: false, unstaged: true, untracked: false, conflict: false }]
    await store.refreshStatus({ force: true })
    assert.equal(opened.length, 1)
    assert.equal(opened[0].path, 'C:\\work\\repo\\src\\agent-edit.ts')
    assert.equal(opened[0].opts.preview, true)

    // Active tab has unsaved user edits -> Follow Agent must NOT hijack focus away!
    store.state = {
      ...store.state,
      activeId: 'file:C:\\work\\repo\\src\\user.ts',
      tabs: [{ id: 'file:C:\\work\\repo\\src\\user.ts', kind: 'file', path: 'C:\\work\\repo\\src\\user.ts', dirty: true }],
    }
    statusEntries = [
      ...statusEntries,
      { path: 'src/second-agent-edit.ts', xy: '??', staged: false, unstaged: false, untracked: true, conflict: false },
    ]
    await store.refreshStatus({ force: true })
    assert.equal(opened.length, 1, 'dirty active tab prevents Follow Agent focus steal')
  } finally {
    globalThis.fetch = originalFetch
    store.persist.cancel()
  }
})

test('English and Chinese dictionaries have 100% key parity including all Phase 3 keys', () => {
  const enKeys = Object.keys(en).sort()
  const zhKeys = Object.keys(zh).sort()
  assert.deepEqual(enKeys, zhKeys)
  for (const requiredKey of [
    'editor.navBack', 'editor.navForward', 'editor.splitRight', 'editor.splitView',
    'search.toggleReplace', 'search.replaceDone', 'git.fetch', 'git.pull', 'git.publish',
    'git.stash', 'git.cherryPick', 'git.conflictTitle', 'project.compareFiles',
    'project.uploaded', 'terminal.find', 'terminal.split', 'ai.followAgent',
    'ai.generateCommitMsg', 'ai.reviewChanges',
  ]) {
    assert.equal(typeof en[requiredKey], 'string', `missing en key: ${requiredKey}`)
    assert.equal(typeof zh[requiredKey], 'string', `missing zh key: ${requiredKey}`)
  }
})
