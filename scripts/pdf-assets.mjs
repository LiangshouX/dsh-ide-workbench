/**
 * Build-time resources of the PDF preview.
 *
 * PDF.js needs its worker as a separate module. Instead of inlining 1.24 MiB
 * of worker source into `dist/client.js` (which forced every IDE load to
 * download and parse the PDF worker even when no PDF is ever opened), the
 * build writes `dist/pdf.worker.min.mjs` alongside `dist/client.js` and the
 * host serves it on demand over `/ide-workbench/assets/pdf.worker.mjs` behind
 * the same authentication fence.
 *
 * Both artifacts are generated from `pdfjs-dist` at build time and shipped in
 * the published package tarball, so no runtime `pdfjs-dist` dependency is
 * needed.
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const moduleRequire = createRequire(import.meta.url)

/** The virtual module id the engine imports. */
export const PDF_WORKER_MODULE = 'virtual:pdf-worker'

/** The authenticated Host asset route from which the PDF worker is fetched on demand. */
export const PDF_WORKER_ASSET_PATH = '/ide-workbench/assets/pdf.worker.mjs'

/**
 * The license banner of the bundle.
 *
 * PDF.js is Apache-2.0 and its minified file marks the notice with
 * `@licstart`, which esbuild does not treat as a legal comment. The full
 * license is therefore written into the artifact explicitly: the plugin ships
 * the parser, so it has to ship the license with it.
 * @returns {string} a JavaScript block comment
 */
export function pdfLicenseBanner() {
  const root = dirname(moduleRequire.resolve('pdfjs-dist/package.json'))
  const license = readFileSync(join(root, 'LICENSE'), 'utf8').trimEnd()
  const notice = [
    'PDF.js 6.3.289 - https://github.com/mozilla/pdf.js',
    'Copyright 2024 Mozilla Foundation',
    'Licensed under the Apache License, Version 2.0.',
    '',
    license,
  ].join('\n')
  return `/*!\n${notice.split('\n').map(line => (line === '' ? ' *' : ` * ${line}`)).join('\n')}\n */\n`
}

/**
 * Build the standalone `dist/pdf.worker.min.mjs` payload shipped with `dsh-ide-workbench`.
 * @returns {Promise<string>} the worker module source with Apache-2.0 license header
 */
export async function pdfWorkerArtifact() {
  const root = dirname(moduleRequire.resolve('pdfjs-dist/package.json'))
  const source = await readFile(join(root, 'build', 'pdf.worker.min.mjs'), 'utf8')
  return `${pdfLicenseBanner()}${source}`
}

/**
 * Compact CSS comments and redundant whitespace in `styles.js` during minified
 * builds while keeping the `/*__DSH_FONT_CSS__*\/` injection placeholder intact.
 * @param {string} jsSource the source of `styles.js`
 * @returns {string}
 */
function compactCssText(rawCss) {
  return rawCss
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,>~])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/;\}/g, '}')
    .trim()
}

function compactStylesModule(jsSource) {
  const placeholder = '/*__DSH_FONT_CSS__*/'
  const token = '__DSH_FONT_CSS_TOKEN__'
  const start = jsSource.indexOf('export const CSS = `')
  const end = jsSource.lastIndexOf('`')
  if (start < 0 || end <= start) return jsSource
  const head = jsSource.slice(0, start + 'export const CSS = `'.length)
  const tail = jsSource.slice(end)
  const rawCss = jsSource.slice(start + 'export const CSS = `'.length, end)
  const compacted = compactCssText(rawCss.replace(placeholder, token)).replace(token, placeholder)
  return `${head}${compacted}${tail}`
}

/**
 * The esbuild plugin that resolves the virtual PDF worker module to its on-demand
 * Host asset path (and compacts the embedded workbench CSS on minified builds).
 * @returns {import('esbuild').Plugin} the plugin
 */
export function pdfVirtualPlugin() {
  return {
    name: 'iwb-pdf-worker',
    setup(build) {
      build.onResolve({ filter: /^virtual:pdf-worker$/ }, () => ({ path: 'worker', namespace: 'iwb-pdf' }))
      build.onLoad({ filter: /.*/, namespace: 'iwb-pdf' }, async () => ({
        contents: `export default ${JSON.stringify(PDF_WORKER_ASSET_PATH)}`,
        loader: 'js',
      }))
      if (build.initialOptions.minify === true) {
        build.onLoad({ filter: /src[\\/]client[\\/]styles\.js$/ }, async (args) => {
          const source = await readFile(args.path, 'utf8')
          return { contents: compactStylesModule(source), loader: 'js' }
        })
        build.onLoad({ filter: /xterm\.css$/ }, async (args) => {
          const source = await readFile(args.path, 'utf8')
          return { contents: compactCssText(source), loader: 'text' }
        })
      }
    },
  }
}
