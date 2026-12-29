/**
 * Phase 6 — JetBrains Tier-2 Parity End-to-End Verification:
 *   P6-01: Local History content-addressed snapshot engine, deduplication,
 *          bookmarks, rollback protection, and revision restore.
 *   P6-02: Multi-Project Adaptive Run Discovery (`discoverRunConfigs`) across
 *          monorepo packages, Cargo, Go, Python, Makefile, and pinned custom runs.
 *   P6-03: Git Shelf (file-granular tracked + untracked shelve & unshelve) and
 *          Profile-isolated Scratch Files (`scratches/` outside Git worktree).
 *   P6-04: Client Store PTY Run Configuration session reuse & command sequencing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { setProfileBase } from '../src/host/settings-store.js'
import {
  listFileHistory, readHistoryRevision, recordFileHistory, snapshotDiskFile,
} from '../src/host/local-history.js'
import { discoverRunConfigs } from '../src/host/run-configs.js'
import {
  createScratch, createShelf, deleteScratch, deleteShelf, getShelfDetail,
  isScratchPathCandidate, listScratches, listShelves, unshelveChanges,
} from '../src/host/shelf-scratch.js'
import { WorkbenchStore } from '../src/client/store.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  return execFileAsync('git', args, { cwd, windowsHide: true })
}

test('P6-01: Local History records content-addressed snapshots, deduplicates identical saves, supports labels, and restores', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'iwb-p6-history-'))
  const profileDir = join(tempRoot, 'profile')
  const workDir = join(tempRoot, 'workspace')
  await mkdir(profileDir, { recursive: true })
  await mkdir(workDir, { recursive: true })
  setProfileBase(profileDir)

  try {
    const file = join(workDir, 'service.ts')
    await writeFile(file, 'export const v = 1\n', 'utf8')

    // Snapshot initial disk state
    const first = await snapshotDiskFile(workDir, 'service.ts', 'before-save')
    assert.ok(first !== null)
    assert.equal(first.label, 'before-save')

    // Identical content save is deduplicated automatically
    const dup = await recordFileHistory(file, 'export const v = 1\n', { label: 'save' })
    assert.equal(dup.id, first.id)

    // Forced bookmark label creates an explicit named entry even when content matches
    const bookmarked = await recordFileHistory(file, 'export const v = 1\n', {
      label: 'Milestone Alpha',
      forceLabel: true,
    })
    assert.notEqual(bookmarked.id, first.id)
    assert.equal(bookmarked.label, 'Milestone Alpha')

    // Subsequent edit records new content hash
    const edited = await recordFileHistory(file, 'export const v = 2\n', { label: 'save' })
    assert.notEqual(edited.hash, first.hash)

    const { entries } = await listFileHistory(file)
    assert.equal(entries.length, 3)
    assert.equal(entries[0].id, edited.id)
    assert.equal(entries[1].label, 'Milestone Alpha')
    assert.equal(entries[2].id, first.id)

    const oldRev = await readHistoryRevision(file, first.id)
    assert.equal(oldRev.content, 'export const v = 1\n')
  } finally {
    setProfileBase('')
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('P6-02: Multi-Project Adaptive Run Discovery ranks active sub-project first and detects pnpm/Cargo/Makefile/Python', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'iwb-p6-runs-'))
  try {
    // Workspace root with pnpm-lock.yaml + Makefile
    await writeFile(join(tempRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8')
    await writeFile(join(tempRoot, 'package.json'), JSON.stringify({
      name: 'monorepo-root',
      scripts: { verify: 'node scripts/verify.mjs', build: 'pnpm -r build' },
    }), 'utf8')
    await writeFile(join(tempRoot, 'Makefile'), 'dev:\n\techo dev\ntest:\n\techo test\n', 'utf8')

    // Sub-project A: packages/web (Node/TS)
    const webDir = join(tempRoot, 'packages', 'web')
    await mkdir(join(webDir, 'src'), { recursive: true })
    await writeFile(join(webDir, 'package.json'), JSON.stringify({
      name: '@demo/web',
      scripts: { lint: 'eslint .', dev: 'vite', test: 'vitest' },
    }), 'utf8')
    const activeWebFile = join(webDir, 'src', 'App.tsx')
    await writeFile(activeWebFile, 'export const App = () => null\n', 'utf8')

    // Sub-project B: crates/engine (Rust Cargo)
    const rustDir = join(tempRoot, 'crates', 'engine')
    await mkdir(rustDir, { recursive: true })
    await writeFile(join(rustDir, 'Cargo.toml'), '[package]\nname = "engine"\nversion = "0.1.0"\n', 'utf8')

    // Sub-project C: services/ml (Python uv)
    const pyDir = join(tempRoot, 'services', 'ml')
    await mkdir(pyDir, { recursive: true })
    await writeFile(join(pyDir, 'pyproject.toml'), '[project]\nname = "ml"\n', 'utf8')
    await writeFile(join(pyDir, 'uv.lock'), 'version = 1\n', 'utf8')
    await writeFile(join(pyDir, 'main.py'), 'print("ok")\n', 'utf8')

    // When activePath is inside `packages/web/src/App.tsx`, `@demo/web` (`dev`) ranks #1 and uses `pnpm run`!
    const res = await discoverRunConfigs(tempRoot, {
      activePath: activeWebFile,
      customRuns: [{ id: 'custom:1', label: 'Quick Check', command: 'pnpm -F @demo/web check', cwd: webDir }],
    })

    assert.ok(res.projects.length >= 4)
    assert.equal(res.configs[0].custom, true)
    assert.equal(res.configs[0].label, 'Quick Check')

    // First discovered manifest config belongs to `packages/web` (closest ancestor of activePath)
    const firstDiscovered = res.configs.find(c => !c.custom)
    assert.equal(firstDiscovered.projectRel, 'packages/web')
    assert.equal(firstDiscovered.script, 'dev')
    assert.equal(firstDiscovered.command, 'pnpm run dev')
    assert.equal(firstDiscovered.contextual, true)

    // Rust & Python & Makefile ecosystems are also discovered cleanly
    assert.ok(res.configs.some(c => c.command === 'cargo test' && c.projectRel === 'crates/engine'))
    assert.ok(res.configs.some(c => c.command === 'uv run python main.py' && c.projectRel === 'services/ml'))
    assert.ok(res.configs.some(c => c.command === 'make dev' && c.projectRel === '.'))
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('P6-03: Git Shelf shelves & unshelves tracked + untracked files, and Scratch Files stay outside Git', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'iwb-p6-shelf-'))
  const profileDir = join(tempRoot, 'profile')
  const repoDir = join(tempRoot, 'repo')
  await mkdir(profileDir, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  setProfileBase(profileDir)

  try {
    await git(repoDir, ['init'])
    await git(repoDir, ['config', 'core.autocrlf', 'false'])
    await git(repoDir, ['config', 'user.email', 'test@example.com'])
    await git(repoDir, ['config', 'user.name', 'Tester'])
    await writeFile(join(repoDir, 'tracked.txt'), 'line 1\nline 2\n', 'utf8')
    await writeFile(join(repoDir, 'keep.txt'), 'keep untouched\n', 'utf8')
    await git(repoDir, ['add', '.'])
    await git(repoDir, ['commit', '-m', 'init'])

    // Modify tracked.txt, modify keep.txt, and create untracked draft.ts
    await writeFile(join(repoDir, 'tracked.txt'), 'line 1\nline 2 modified\nline 3\n', 'utf8')
    await writeFile(join(repoDir, 'keep.txt'), 'keep modified in worktree\n', 'utf8')
    await writeFile(join(repoDir, 'draft.ts'), 'export const draft = 42\n', 'utf8')

    const env = { root: repoDir, workspaceRoot: repoDir, gitPath: 'git', isRepo: true }
    const beforeShelveSnapshots = []

    // Shelve ONLY tracked.txt and draft.ts (file-granular!), leaving keep.txt modified in worktree
    const created = await createShelf(env, {
      name: 'WIP Auth Feature',
      paths: ['tracked.txt', 'draft.ts'],
      toRepoPath: p => p,
      removeChanges: true,
      onBeforeDiscard: async paths => { beforeShelveSnapshots.push(...paths) },
    })

    assert.equal(created.shelf.name, 'WIP Auth Feature')
    assert.equal(created.shelf.files.length, 2)
    assert.deepEqual(beforeShelveSnapshots.sort(), ['draft.ts', 'tracked.txt'])

    // Verify tracked.txt reverted to HEAD, draft.ts removed, and keep.txt stayed modified!
    assert.equal(await readFile(join(repoDir, 'tracked.txt'), 'utf8'), 'line 1\nline 2\n')
    assert.equal(await readFile(join(repoDir, 'keep.txt'), 'utf8'), 'keep modified in worktree\n')
    let draftExists = true
    try { await readFile(join(repoDir, 'draft.ts'), 'utf8') } catch { draftExists = false }
    assert.equal(draftExists, false)

    // List and inspect shelf detail
    const listed = await listShelves(repoDir)
    assert.equal(listed.shelves.length, 1)
    const detail = await getShelfDetail(repoDir, created.shelf.id)
    assert.ok(detail.shelf.files.some(f => f.path === 'tracked.txt' && f.patch.includes('+line 2 modified')))
    assert.ok(detail.shelf.files.some(f => f.path === 'draft.ts' && f.untracked === true))

    // Unshelve back into working tree
    const unshelved = await unshelveChanges(env, {
      id: created.shelf.id,
      removeAfterApply: true,
    })
    assert.deepEqual(unshelved.conflicts, [])
    assert.equal(unshelved.applied.length, 2)
    assert.equal((await readFile(join(repoDir, 'tracked.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'line 1\nline 2 modified\nline 3\n')
    assert.equal(await readFile(join(repoDir, 'draft.ts'), 'utf8'), 'export const draft = 42\n')
    assert.equal((await listShelves(repoDir)).shelves.length, 0)

    // Scratch Files: created inside profile `scratches/`, zero impact on repo `git status`
    const s1 = await createScratch({ lang: 'json', content: '{"hello":"scratch"}\n' })
    const s2 = await createScratch({ lang: 'json', content: '{"second":true}\n' })
    assert.equal(s1.scratch.name, 'scratch_1.json')
    assert.equal(s2.scratch.name, 'scratch_2.json')
    assert.equal(isScratchPathCandidate(s1.scratch.path), true)
    assert.equal(isScratchPathCandidate(join(repoDir, 'tracked.txt')), false)

    const scratches = await listScratches()
    assert.equal(scratches.scratches.length, 2)
    await deleteScratch(s1.scratch.name)
    assert.equal((await listScratches()).scratches.length, 1)
    await deleteShelf(repoDir, 'non-existent')
  } finally {
    setProfileBase('')
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('P6-04: WorkbenchStore runConfiguration spawns named PTY session at sub-project cwd and reuses running tab', () => {
  const store = new WorkbenchStore({ get: () => undefined }, key => key)
  store.set({
    root: 'C:/work/monorepo',
    workspaceRoot: 'C:/work/monorepo',
    runDiscovery: {
      projects: [{ name: '@demo/api', rel: 'packages/api', cwd: 'C:/work/monorepo/packages/api', kind: 'pnpm' }],
      configs: [{
        id: 'npm:packages/api:dev',
        projectName: '@demo/api',
        projectRel: 'packages/api',
        cwd: 'C:/work/monorepo/packages/api',
        kind: 'pnpm',
        script: 'dev',
        label: 'api / dev',
        command: 'pnpm run dev',
        contextual: true,
      }],
      selectedId: 'npm:packages/api:dev',
      pinned: false,
      loading: false,
    },
  })

  // First click spawns a new PTY terminal session bound to `packages/api` cwd with pendingCommand
  const started = store.runConfiguration()
  assert.equal(started, true)
  assert.equal(store.state.layout.bottom, 'terminal')
  assert.equal(store.state.terminal.sessions.length, 1)
  const firstSession = store.state.terminal.sessions[0]
  assert.equal(firstSession.title, 'api / dev')
  assert.equal(firstSession.cwd, 'C:/work/monorepo/packages/api')
  assert.equal(firstSession.pendingCommand, 'pnpm run dev')
  assert.equal(firstSession.commandSeq, 1)

  // Simulate terminal WebSocket ready & clear pendingCommand
  store.patchTerminal(firstSession.key, { status: 'running', pendingCommand: null })

  // Re-running the same config reuses the live PTY tab instead of spawning duplicate tabs!
  store.runConfiguration()
  assert.equal(store.state.terminal.sessions.length, 1)
  assert.equal(store.state.terminal.sessions[0].pendingCommand, 'pnpm run dev')
  assert.equal(store.state.terminal.sessions[0].commandSeq, 2)
})
