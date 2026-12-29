import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ReviewSnapshotStore,
  buildUntrackedDiffModel,
  classifyReviewPath,
  groupReviewFiles,
  parseAndCompactUnifiedDiff,
  prepareReviewSnapshot,
  queryReviewSnapshot,
} from '../src/host/review-snapshot.js'
import { REVIEW_TOOL_NAME, mountReviewTools } from '../src/host/review-tools.js'
import { runGit } from '../src/host/git.js'
import {
  composeAiReviewComposerPrompt,
  registerChatInput,
} from '../src/client/chat-bridge.js'
import { formatTemplate, en, zh } from '../src/client/i18n.js'
import { WorkbenchStore } from '../src/client/store.js'

test('REV-01: 5-gate deterministic path classifier blocks secrets, binaries, lockfiles, and build outputs', () => {
  assert.deepEqual(classifyReviewPath('.env'), { excluded: true, reason: 'secret' })
  assert.deepEqual(classifyReviewPath('.env.production'), { excluded: true, reason: 'secret' })
  assert.deepEqual(classifyReviewPath('config/.ssh/id_ed25519'), { excluded: true, reason: 'secret' })
  assert.deepEqual(classifyReviewPath('certs/private.key'), { excluded: true, reason: 'secret' })
  assert.deepEqual(classifyReviewPath('.env.example'), { excluded: false, reason: 'none' })

  assert.deepEqual(classifyReviewPath('assets/logo.png'), { excluded: true, reason: 'binary' })
  assert.deepEqual(classifyReviewPath('src/data.txt', { isBinary: true }), { excluded: true, reason: 'binary' })

  assert.deepEqual(classifyReviewPath('src/legacy.js', { deleted: true }), { excluded: true, reason: 'deleted' })

  assert.deepEqual(classifyReviewPath('packages/workbench/dist/client.js'), { excluded: true, reason: 'generated' })
  assert.deepEqual(classifyReviewPath('pnpm-lock.yaml'), { excluded: true, reason: 'generated' })
  assert.deepEqual(classifyReviewPath('package-lock.json'), { excluded: true, reason: 'generated' })
  assert.deepEqual(classifyReviewPath('web/app.min.js'), { excluded: true, reason: 'generated' })

  assert.deepEqual(classifyReviewPath('packages/workbench/src/client/CommitPanel.jsx'), { excluded: false, reason: 'none' })
})

test('REV-02: unified diff compactor strips plumbing headers and annotates exact new-file line numbers', () => {
  const raw = [
    'diff --git a/packages/contract/src/client-api.d.ts b/packages/contract/src/client-api.d.ts',
    'index 79bb7c7..f238bcf 100644',
    '--- a/packages/contract/src/client-api.d.ts',
    '+++ b/packages/contract/src/client-api.d.ts',
    '@@ -13,4 +13,5 @@ export interface WorkbenchClientContract {',
    '   readonly version: number',
    '-  readonly oldFlag: boolean',
    '+  readonly newFlag: boolean',
    '+  readonly reviewReady?: boolean',
    ' }',
  ].join('\n')

  const parsed = parseAndCompactUnifiedDiff(raw)
  assert.equal(parsed.isBinary, false)
  assert.equal(parsed.additions, 2)
  assert.equal(parsed.deletions, 1)
  assert.deepEqual(parsed.symbols, ['export interface WorkbenchClientContract {'])
  assert.equal(parsed.hunks.length, 1)

  const hunkText = parsed.hunks[0].text
  assert.ok(!hunkText.includes('diff --git'), 'plumbing diff header stripped')
  assert.ok(!hunkText.includes('index 79bb7c7'), 'plumbing index header stripped')
  assert.match(hunkText, /13 {3} {2}readonly version: number/)
  assert.match(hunkText, / {6}- {3}readonly oldFlag: boolean/)
  assert.match(hunkText, /14 \+ {3}readonly newFlag: boolean/)
  assert.match(hunkText, /15 \+ {3}readonly reviewReady\?: boolean/)
})

test('REV-03: 4-level affinity grouper clusters companions/imports and isolates oversized paged files', () => {
  const makeFile = (path, code, hunkCount = 1, tokensPerHunk = 120) => ({
    path,
    status: 'M',
    additions: 5 * hunkCount,
    deletions: 1,
    symbols: [],
    addedSample: [code],
    hunks: Array.from({ length: hunkCount }, (_, idx) => ({
      index: idx,
      header: `@@ -${idx * 10 + 1},3 +${idx * 10 + 1},5 @@`,
      text: `@@ -${idx * 10 + 1},3 +${idx * 10 + 1},5 @@\n   ${idx * 10 + 1} + ${code}`,
      tokens: tokensPerHunk,
    })),
  })

  const files = [
    makeFile('src/auth/token.ts', 'export function verifyTokenSignature() { return true }'),
    makeFile('tests/auth/token.test.ts', 'import { verifyTokenSignature } from "../../src/auth/token.js"'),
    makeFile('src/giant/migration.sql', 'INSERT INTO items VALUES (1);', 12, 800),
  ]

  const groups = groupReviewFiles(files, { maxGroupTokens: 2500, maxFilesPerGroup: 6 })
  assert.equal(groups.length, 2)

  const authGroup = groups.find(g => g.files.some(f => f.path === 'src/auth/token.ts'))
  assert.ok(authGroup, 'auth group exists')
  assert.deepEqual(authGroup.files.map(f => f.path), ['src/auth/token.ts', 'tests/auth/token.test.ts'])
  assert.equal(authGroup.paged, false)

  const giantGroup = groups.find(g => g.files.some(f => f.path === 'src/giant/migration.sql'))
  assert.ok(giantGroup, 'oversized file isolated in dedicated group')
  assert.equal(giantGroup.files.length, 1)
  assert.equal(giantGroup.paged, true)
  assert.ok(giantGroup.files[0].shownHunks < giantGroup.files[0].totalHunks)
})

test('REV-04: real Git snapshot preparation + native DSH tool ide_workbench_review end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'iwb-ai-review-'))
  try {
    const env = { root: dir, workspaceRoot: dir, repoRoot: dir, isRepo: true }
    await runGit(env, ['init'])
    await runGit(env, ['config', 'user.email', 'dev@example.com'])
    await runGit(env, ['config', 'user.name', 'Dev'])

    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'dist'), { recursive: true })
    await mkdir(join(dir, '.opencodereview'), { recursive: true })

    await writeFile(join(dir, 'src', 'service.js'), 'export function computeTotal(a, b) {\n  return a + b\n}\n')
    await writeFile(join(dir, 'src', 'obsolete.js'), 'export const old = 1\n')
    await writeFile(join(dir, 'dist', 'client.js'), '// initial bundle\n')
    await writeFile(
      join(dir, '.opencodereview', 'rule.json'),
      JSON.stringify([{ name: 'NoEval', pattern: 'src/**', content: 'Never use eval() in production code.' }]),
    )
    await runGit(env, ['add', '.'])
    await runGit(env, ['commit', '-m', 'chore: initial'])

    // Make workspace changes: edit service.js, add consumer.js (untracked), delete obsolete.js,
    // bloat dist/client.js with 40KB minified noise, add pnpm-lock.yaml, and create .env.local secret.
    await writeFile(
      join(dir, 'src', 'service.js'),
      'export function computeTotal(a, b) {\n  if (a < 0) throw new RangeError("negative")\n  return a + b\n}\n',
    )
    await writeFile(
      join(dir, 'src', 'consumer.js'),
      'import { computeTotal } from "./service.js"\nexport const result = computeTotal(10, 20)\n',
    )
    await unlink(join(dir, 'src', 'obsolete.js'))
    await writeFile(join(dir, 'dist', 'client.js'), `window.__BUNDLE__="${'x'.repeat(40_000)}";\n`)
    await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    await writeFile(join(dir, '.env.local'), 'SUPER_SECRET_TOKEN=sk-live-999999\n')

    const snapshotStore = new ReviewSnapshotStore()
    const registeredTools = []
    const mockCtx = {
      tools: {
        register(def) {
          registeredTools.push(def)
          return () => {
            const idx = registeredTools.indexOf(def)
            if (idx >= 0) registeredTools.splice(idx, 1)
          }
        },
      },
    }

    const toolHandle = mountReviewTools(mockCtx, snapshotStore, { defineTool: spec => spec })
    assert.equal(toolHandle.isAvailable(), true)
    assert.equal(registeredTools.length, 1)
    const reviewTool = registeredTools[0]
    assert.equal(reviewTool.name, REVIEW_TOOL_NAME)
    assert.equal(reviewTool.isConcurrencySafe(), true)

    const prepared = await prepareReviewSnapshot({
      env,
      toRepoPath: (_e, p) => p,
      fromRepoPath: (_e, p) => p,
      store: snapshotStore,
      mode: 'workspace',
      purpose: 'review',
      diagnostics: [{ path: 'src/service.js', line: 2, severity: 'warning', message: 'Check NaN input' }],
      toolAvailable: toolHandle.isAvailable(),
    })

    assert.equal(prepared.toolAvailable, true)
    assert.equal(prepared.reviewableCount, 2, 'only service.js and consumer.js enter reviewable hunks')
    assert.deepEqual(prepared.deletedFiles, ['src/obsolete.js'])
    assert.equal(prepared.excluded.length, 3, 'dist/client.js, pnpm-lock.yaml, and .env.local excluded')
    assert.equal(prepared.groupCount, 1, 'consumer.js imports service.js so affinity grouper merges them')

    // Execute native DSH tool: overview
    const overview = await reviewTool.execute(
      { snapshotId: prepared.snapshotId, action: 'overview' },
      { agent: { session: { header: { cwd: dir } } } },
    )
    assert.match(overview, /IDE Review Snapshot/)
    assert.match(overview, /NoEval/)
    assert.match(overview, /Check NaN input/)
    assert.match(overview, /src\/obsolete\.js/)
    assert.ok(!overview.includes('sk-live-999999'), 'secret content never leaked')
    assert.ok(!overview.includes('.env.local'), 'secret filename redacted in overview')

    // Execute native DSH tool: group 1
    const groupText = await reviewTool.execute({ snapshotId: prepared.snapshotId, action: 'group', groupId: 1 }, {})
    assert.match(groupText, /src\/service\.js/)
    assert.match(groupText, /src\/consumer\.js/)
    assert.match(groupText, /2 \+ {3}if \(a < 0\)/)
    assert.ok(!groupText.includes('__BUNDLE__'), '40KB dist bundle completely excluded')

    // Secret path access via action="file" is strictly forbidden
    const secretAttempt = await reviewTool.execute({ snapshotId: prepared.snapshotId, action: 'file', path: '.env.local' }, {})
    assert.match(secretAttempt, /\[forbidden\]/)
    assert.ok(!secretAttempt.includes('sk-live-999999'))

    // Commit digest covers 100% of manifest without dist bloat
    const digest = queryReviewSnapshot(snapshotStore, { snapshotId: prepared.snapshotId, action: 'commit_digest' })
    assert.match(digest, /\[M\] `src\/service\.js`/)
    assert.match(digest, /\[A\] `src\/consumer\.js`/)
    assert.match(digest, /\[D\] `src\/obsolete\.js`/)
    assert.match(digest, /\[generated\] `dist\/client\.js`/)
    assert.ok(!digest.includes('.env.local'))

    // Also verify historical commit mode (`mode: 'commit'`)
    const headRes = await runGit(env, ['rev-parse', 'HEAD'])
    const headSha = headRes.stdout.trim()
    const commitSnap = await prepareReviewSnapshot({
      env,
      toRepoPath: (_e, p) => p,
      fromRepoPath: (_e, p) => p,
      store: snapshotStore,
      mode: 'commit',
      commit: headSha,
      toolAvailable: true,
    })
    assert.equal(commitSnap.mode, 'commit')
    assert.equal(commitSnap.commitMeta.subject, 'chore: initial')
    assert.equal(commitSnap.reviewableCount, 3, 'service.js, obsolete.js, and rule.json from initial commit; dist/client.js excluded')

    toolHandle.dispose()
    assert.equal(toolHandle.isAvailable(), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('REV-05: composer prompt stays 2-line minimal regardless of diff size and honors CommitPanel checked Set', async () => {
  const tZh = key => zh[key] ?? en[key] ?? key
  const brief = composeAiReviewComposerPrompt({
    snapshotId: 'rv-7c4e1a',
    toolAvailable: true,
    mode: 'workspace',
    purpose: 'review',
    reviewableCount: 48,
    groupCount: 6,
    totalAdditions: 3420,
    totalDeletions: 890,
    excluded: [{ path: 'dist/client.js', reason: 'generated' }, { path: 'pnpm-lock.yaml', reason: 'generated' }],
    deletedFiles: ['src/old.js'],
  }, tZh, formatTemplate)

  assert.ok(brief.length < 260, `expected compact composer brief (<260 chars), got ${brief.length}`)
  assert.ok(!brief.includes('```text'), 'no raw text code fence pollution in composer')
  assert.ok(!brief.includes('diff --git'), 'no git plumbing headers in composer')
  assert.match(brief, /rv-7c4e1a/)
  assert.match(brief, /ide_workbench_review/)
  assert.match(brief, /6 个语义组/)
  assert.match(brief, /已跳过 2 个/)

  // Verify WorkbenchStore.sendCommitChangesToChat properly reads Set checkedCommitPaths (regression test for checked.length bug)
  const calls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), body })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          snapshotId: 'rv-checked1',
          toolAvailable: true,
          mode: 'workspace',
          purpose: body.purpose,
          reviewableCount: body.paths.length,
          groupCount: 1,
          totalAdditions: 12,
          totalDeletions: 3,
          excluded: [],
          deletedFiles: [],
          groups: [],
        },
      }),
    }
  }

  const inserted = []
  const disposeChat = registerChatInput('sess-rev', {
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: (text) => { inserted.push(text); return true },
    persistDraft: () => {},
  })

  const store = new WorkbenchStore({
    locale: { subscribe: () => () => {} },
    sidebarRight: { mounted: { getSnapshot: () => 'sess-rev' } },
  }, tZh)

  store.state = {
    ...store.state,
    workspaceRoot: 'C:\\repo',
    root: 'C:\\repo',
    phase: 'ready',
    status: {
      isRepo: true,
      branch: 'main',
      entries: [
        { path: 'src/a.js', xy: ' M', staged: false, unstaged: true, untracked: false },
        { path: 'src/b.js', xy: ' M', staged: false, unstaged: true, untracked: false },
        { path: 'src/c.js', xy: ' M', staged: false, unstaged: true, untracked: false },
      ],
    },
    commit: {
      ...store.state.commit,
      checked: new Set(['src/b.js']),
      unchecked: new Set(['src/a.js', 'src/c.js']),
    },
  }

  try {
    const ok = await store.sendCommitChangesToChat('review')
    assert.equal(ok, true)
    assert.equal(calls.length, 1, 'single batched review.prepare RPC instead of N serial git.diff calls')
    assert.match(calls[0].url, /review\.prepare$/)
    assert.deepEqual(calls[0].body.paths, ['src/b.js'], 'only the checked Set entry is sent!')
    assert.equal(inserted.length, 1)
    assert.match(inserted[0], /rv-checked1/)
  } finally {
    globalThis.fetch = origFetch
    disposeChat()
    if (store.toastTimer !== null) clearTimeout(store.toastTimer)
    store.persist.cancel()
  }
})

test('REV-06: untracked new file model paginates large files into 80-line synthetic hunks', () => {
  const bigContent = Array.from({ length: 195 }, (_, idx) => `export const line_${idx + 1} = ${idx + 1}`).join('\n')
  const model = buildUntrackedDiffModel(bigContent)
  assert.equal(model.isBinary, false)
  assert.equal(model.additions, 195)
  assert.equal(model.hunks.length, 3, '195 lines -> 80 + 80 + 35 synthetic hunks')
  assert.match(model.hunks[0].text, /1 \+ export const line_1 = 1/)
  assert.match(model.hunks[2].text, /195 \+ export const line_195 = 195/)
})
