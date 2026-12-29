/**
 * Phase 8 regression suite — Managed LSP Toolchain Installer, Mirror Failover,
 * Cancellation, Offline Importer, Java/Go Integration, and Smart Client Prompt UX.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'esbuild'

import { LspManager } from '../src/host/lsp.js'
import { jdtlsConfigDirName, resolveJdtls } from '../src/host/java-runtime.js'
import { setProfileBase } from '../src/host/settings-store.js'
import {
  ToolchainInstaller,
  managedKeyOf,
  resolveDownloadPlan,
  resolveManagedToolchain,
  sanitizeMirrorPrefix,
  toolchainsRootDir,
} from '../src/host/toolchain-installer.js'
import { CodeIntelStore, canonicalRegistryLanguage } from '../src/client/store.js'
import { en, zh } from '../src/client/i18n.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function withTempProfile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ci-p8-'))
  const prevEnv = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = dir
  setProfileBase(dir)
  t.after(async () => {
    setProfileBase('')
    if (prevEnv === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prevEnv
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeStreamingResponse(buffer, status = 200) {
  if (status !== 200) {
    return { ok: false, status, body: null, headers: new Map() }
  }
  const mid = Math.max(1, Math.floor(buffer.length / 2))
  const chunks = [buffer.subarray(0, mid), buffer.subarray(mid)]
  let index = 0
  return {
    ok: true,
    status: 200,
    headers: new Map([['content-length', String(buffer.length)]]),
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined }
            const chunk = chunks[index++]
            return { done: false, value: chunk }
          },
          async cancel() {},
        }
      },
    },
  }
}

test('P8-01: ToolchainInstaller fails over across mirrors, streams gzip binary, integrates with LspManager, and supports cancel & uninstall', async (t) => {
  const profileDir = await withTempProfile(t)
  const gzPayload = gzipSync(Buffer.from('#!/bin/sh\necho rust-analyzer-mock\n', 'utf8'))
  const attemptedUrls = []

  const installer = new ToolchainInstaller({
    profileDir,
    platform: 'linux',
    arch: 'x64',
    findRustupImpl: () => null,
    getSettings: async () => ({ lsp: { downloadMirrorPrefix: 'https://mirror-bad.example.com' } }),
    fetchImpl: async (url) => {
      attemptedUrls.push(url)
      if (url.startsWith('https://mirror-bad.example.com/')) {
        return makeStreamingResponse(Buffer.alloc(0), 502)
      }
      return makeStreamingResponse(gzPayload, 200)
    },
  })

  const started = await installer.startInstall({ languageId: 'rust' })
  assert.equal(started.job.languageId, 'rust')
  const finished = await installer.waitForJob('rust')
  assert.equal(finished.status, 'completed')
  assert.equal(finished.percent, 100)
  assert.equal(attemptedUrls.length, 2, 'must fail over from broken mirror #1 to official/mirror #2')
  assert.match(attemptedUrls[0], /^https:\/\/mirror-bad\.example\.com\//)

  const resolved = resolveManagedToolchain('rust', { profileDir, platform: 'linux' })
  assert.ok(resolved !== null)
  assert.equal(resolved.source, 'managed')
  assert.equal(existsSync(resolved.entryPath), true)
  assert.equal(existsSync(join(toolchainsRootDir(profileDir), '.staging')), true)

  // If installed for the current host platform as well, LspManager.servers() sees `source: 'managed'`.
  const hostBin = process.platform === 'win32' ? 'clangd.exe' : 'clangd'
  const rawBinSource = join(profileDir, `local-${hostBin}`)
  await writeFile(rawBinSource, 'mock-clangd-binary', 'utf8')
  await installer.importLocal({ languageId: 'c', sourcePath: rawBinSource })

  const manager = new LspManager({
    ctx: {},
    getSettings: async () => ({}),
    persistIndexedRoots: async () => {},
  })
  const servers = await manager.servers()
  const cppEntry = servers.available.find(item => item.languageId === 'cpp')
  assert.ok(cppEntry, 'imported clangd makes cpp available in LspManager')
  assert.equal(cppEntry.source, 'managed')
  assert.equal(cppEntry.toolchain.installable, true)
  assert.equal(cppEntry.toolchain.managed, true)

  // Uninstall reclaims managed directory cleanly.
  const uninstalled = await installer.uninstall({ languageId: 'cpp' })
  assert.equal(uninstalled.removed, true)
  assert.equal(resolveManagedToolchain('cpp', { profileDir }), null)

  // In-flight cancellation aborts cleanly and leaves no installed binary.
  let unblockFetch = null
  const slowInstaller = new ToolchainInstaller({
    profileDir,
    platform: 'linux',
    arch: 'x64',
    getSettings: async () => ({}),
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      unblockFetch = () => reject(new Error('cancelled'))
      opts?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    }),
  })
  await slowInstaller.startInstall({ languageId: 'cpp' })
  const cancelRes = slowInstaller.cancelInstall({ languageId: 'cpp' })
  assert.equal(cancelRes.cancelled, true)
  unblockFetch?.()
  const cancelledJob = await slowInstaller.waitForJob('cpp')
  assert.equal(cancelledJob.status, 'cancelled')
  assert.equal(resolveManagedToolchain('cpp', { profileDir, platform: 'linux' }), null)
})

test('P8-02: Managed Java (JDT.LS) layout import, Go (gopls) goproxy builder, and security fences', async (t) => {
  const profileDir = await withTempProfile(t)

  // 1. Local directory import of an extracted Eclipse JDT.LS distribution
  const fakeJdtlsSrc = join(profileDir, 'extracted-jdtls')
  const cfgName = jdtlsConfigDirName(process.platform)
  await mkdir(join(fakeJdtlsSrc, cfgName), { recursive: true })
  await mkdir(join(fakeJdtlsSrc, 'plugins'), { recursive: true })
  await writeFile(join(fakeJdtlsSrc, cfgName, 'config.ini'), 'osgi.bundles=...\n', 'utf8')
  await writeFile(join(fakeJdtlsSrc, 'plugins', 'org.eclipse.equinox.launcher_1.8.0.v2024.jar'), 'jar', 'utf8')

  const installer = new ToolchainInstaller({ profileDir })
  await installer.importLocal({ languageId: 'java', sourcePath: fakeJdtlsSrc })

  const discoveredJdtls = resolveJdtls({ profileBase: profileDir, env: {} })
  assert.ok(discoveredJdtls !== null, 'resolveJdtls discovers managed toolchains/java/current automatically')
  assert.equal(discoveredJdtls.source, 'managed')

  // Java download plan prioritizes domestic TUNA & USTC mirrors ahead of eclipse.org.
  const javaPlan = resolveDownloadPlan('java')
  assert.match(javaPlan.urls[0], /mirrors\.tuna\.tsinghua\.edu\.cn/)
  assert.match(javaPlan.urls[1], /mirrors\.ustc\.edu\.cn/)

  // 2. `gopls` missing Go SDK prerequisite guard vs `goproxy.cn` build
  const noGoInstaller = new ToolchainInstaller({
    profileDir,
    findGoImpl: () => null,
  })
  await assert.rejects(
    () => noGoInstaller.startInstall({ languageId: 'go' }),
    error => error.code === 'prerequisite-missing' && error.status === 409,
  )

  let capturedGoEnv = null
  const goBinName = process.platform === 'win32' ? 'gopls.exe' : 'gopls'
  const withGoInstaller = new ToolchainInstaller({
    profileDir,
    findGoImpl: () => (process.platform === 'win32' ? 'C:\\Go\\bin\\go.exe' : '/usr/local/go/bin/go'),
    execFileImpl: async (_cmd, args, opts) => {
      assert.deepEqual(args, ['install', 'golang.org/x/tools/gopls@latest'])
      capturedGoEnv = opts.env
      await writeFile(join(opts.env.GOBIN, goBinName), 'mock-gopls', 'utf8')
      return { stdout: '', stderr: '' }
    },
  })
  await withGoInstaller.startInstall({ languageId: 'go' })
  const goDone = await withGoInstaller.waitForJob('go')
  assert.equal(goDone.status, 'completed')
  assert.ok(capturedGoEnv?.GOPROXY?.includes('goproxy.cn') || Boolean(process.env.GOPROXY))
  assert.ok(resolveManagedToolchain('go', { profileDir }) !== null)

  // 3. Security fences: reject arbitrary URLs, prototype pollution keys, and UNC network paths
  assert.equal(managedKeyOf('__proto__'), null)
  assert.equal(managedKeyOf('arbitrary'), null)
  assert.equal(sanitizeMirrorPrefix('http://evil.example.com'), '')
  assert.equal(sanitizeMirrorPrefix('javascript:alert(1)'), '')
  assert.equal(sanitizeMirrorPrefix('https://ghfast.top/'), 'https://ghfast.top')

  await assert.rejects(
    () => installer.importLocal({ languageId: 'cpp', sourcePath: '\\\\10.0.0.5\\share\\clangd.exe' }),
    error => error.code === 'forbidden' && error.status === 403,
  )
})

test('P8-03: Client store & UI surface contextual missing-LSP prompt, progress status, and Settings actions', async () => {
  assert.equal(canonicalRegistryLanguage('c'), 'cpp')
  assert.equal(canonicalRegistryLanguage('typescriptreact'), 'typescript')

  const t = key => zh[key] ?? en[key] ?? key
  const store = new CodeIntelStore({ t })
  try {
    store.patch('lsp', {
      servers: {
        available: [],
        missing: [{
          languageId: 'cpp',
          command: 'clangd',
          enabled: true,
          hint: 'Install LLVM and make sure clangd is on PATH.',
          toolchain: {
            installable: true,
            managed: false,
            managedVersion: null,
            strategy: 'download',
            approxSizeMB: 28,
            prerequisiteOk: true,
            prerequisiteHint: null,
          },
        }],
      },
    })

    // Opening a `.c` file maps to `cpp` and triggers the contextual missing-LSP prompt once.
    store.setDocument({
      uri: 'file:///workspace/main.c',
      absolutePath: '/workspace/main.c',
      languageId: 'c',
      text: 'int main() { return 0; }\n',
    })
    assert.ok(store.state.missingToolchainPrompt !== null)
    assert.equal(store.state.missingToolchainPrompt.languageId, 'cpp')
    assert.equal(store.state.missingToolchainPrompt.approxSizeMB, 28)

    // Render UI components via esbuild bundle to verify SSR markup & action buttons.
    const tmpOut = join(pkgRoot, '.render-tmp', 'phase8-ui-entry.mjs')
    await mkdir(dirname(tmpOut), { recursive: true })
    await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: [
          "export { LspStatus, MissingToolchainPrompt, ImportToolchainModal, lspStatusView } from './src/client/status.jsx'",
          "export { SettingsForm } from './src/client/settings.jsx'",
        ].join('\n'),
        resolveDir: pkgRoot,
        loader: 'jsx',
        sourcefile: 'phase8-ui-entry.jsx',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: ['node20'],
      external: ['react', 'react-dom', 'react-dom/server'],
      outfile: tmpOut,
      logLevel: 'silent',
    })
    const ui = await import(`${pathToFileURL(tmpOut).href}?t=${Date.now()}`)

    const missingView = ui.lspStatusView(store, store.state)
    assert.equal(missingView.key, 'missing')
    const statusHtml = renderToStaticMarkup(React.createElement(ui.LspStatus, { store, state: store.state }))
    assert.match(statusHtml, /一键安装/)

    const bannerHtml = renderToStaticMarkup(React.createElement(ui.MissingToolchainPrompt, { store, state: store.state }))
    assert.match(bannerHtml, /clangd/)
    assert.match(bannerHtml, /28 MB/)
    assert.match(bannerHtml, /本地导入/)

    const settingsHtml = renderToStaticMarkup(React.createElement(ui.SettingsForm, { store, state: store.state }))
    assert.match(settingsHtml, /GitHub 下载镜像前缀/)
    assert.match(settingsHtml, /一键安装/)

    // Simulating an active download switches status bar to live progress + Cancel button.
    store.set({
      toolchainJobs: {
        cpp: { languageId: 'cpp', status: 'running', percent: 64, message: 'Downloading clangd…' },
      },
    })
    const installingView = ui.lspStatusView(store, store.state)
    assert.equal(installingView.key, 'installing')
    assert.match(installingView.text, /64%/)

    // Opening local import modal renders path input cleanly.
    store.openImportToolchainPopup('cpp', 'clangd')
    const importHtml = renderToStaticMarkup(React.createElement(ui.ImportToolchainModal, { store, state: store.state }))
    assert.match(importHtml, /从本地导入语言服务器/)
  } finally {
    store.dispose()
  }
})
