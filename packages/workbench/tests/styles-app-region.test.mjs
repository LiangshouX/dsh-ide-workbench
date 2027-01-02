/**
 * The workbench must not block the drag region of the host titlebar.
 *
 * The host owns a 40px drag strip across the top of the window
 * (`div.mP3x-q_frame::before`, 0,0,W×40). `.iwb-root` and `.iwb-link-shell`
 * used to declare `-webkit-app-region: no-drag`. The value is inherited by
 * every descendant, and Chromium registers a drag region from an element's
 * full rect without clipping it to an ancestor's `overflow` - so editor
 * lines, markdown preview and code blocks scrolled above the viewport still
 * punched no-drag holes through the titlebar. Neither the root nor the
 * carrier page is docked in the titlebar, so the declaration had no use.
 *
 * The test scans the stylesheet for every rule that declares an app-region,
 * and the client sources for inline `WebkitAppRegion` styles. An app-region
 * may only sit on a selector listed in TITLEBAR_DOCKED_SELECTORS.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const clientDir = join(root, 'src/client')

/**
 * Selectors allowed to declare `-webkit-app-region`.
 *
 * Admission: only an element that is docked inside the host titlebar
 * (0-40px), does not scroll itself and holds no scrollable content may be
 * added here. A container, a root node or any ancestor of scrolling content
 * must never declare an app-region: its scrolled-out descendants inherit the
 * value and cover the titlebar drag region.
 */
const TITLEBAR_DOCKED_SELECTORS = []

const { CSS } = await import('../src/client/styles.js')

/** A declaration of the prefixed or the unprefixed property. */
const APP_REGION_DECLARATION = /(?:^|[;{\s])(?:-webkit-)?app-region\s*:/i

const normalize = (selector) => selector.replace(/\s+/g, ' ').trim()

/** Split a selector list on the commas outside `:where(...)` / attribute brackets. */
const splitSelectors = (prelude) => {
  const parts = []
  let depth = 0
  let start = 0
  for (let index = 0; index < prelude.length; index += 1) {
    const ch = prelude[index]
    if (ch === '(' || ch === '[') depth += 1
    else if (ch === ')' || ch === ']') depth -= 1
    else if (ch === ',' && depth === 0) {
      parts.push(prelude.slice(start, index))
      start = index + 1
    }
  }
  parts.push(prelude.slice(start))
  return parts.map(normalize).filter(Boolean)
}

/**
 * The preludes (selector lists or at-rule headers) of every block whose own
 * declarations carry an app-region. Comments are dropped first; a nested
 * block's text is attributed to the nested block, not to its parent.
 */
const declaredAppRegionRules = (css) => {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  const open = []
  let start = 0
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (ch === '{') {
      open.push({ prelude: normalize(source.slice(start, index)), chunks: [] })
      start = index + 1
    } else if (ch === '}') {
      const block = open.pop()
      if (block === undefined) continue
      block.chunks.push(source.slice(start, index))
      start = index + 1
      if (APP_REGION_DECLARATION.test(block.chunks.join('\n'))) rules.push(block.prelude)
    }
  }
  return rules
}

const listClientSources = async (dir) => {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await listClientSources(path))
    else if (/\.jsx?$/.test(entry.name)) found.push(path)
  }
  return found
}

test('the stylesheet scanner reads selectors inside at-rules and skips comments', () => {
  const sample = `
    /* .ghost { -webkit-app-region: no-drag; } */
    .a, .b:where(.c, .d) { color: red; }
    @media (min-width: 1px) {
      .e .f { -webkit-app-region: no-drag; }
    }
  `
  assert.deepEqual(declaredAppRegionRules(sample), ['.e .f'])
  assert.deepEqual(splitSelectors('.a, .b:where(.c, .d)'), ['.a', '.b:where(.c, .d)'])
})

test('app-region is only declared on elements docked in the host titlebar', () => {
  const allowed = new Set(TITLEBAR_DOCKED_SELECTORS.map(normalize))
  const offenders = []
  for (const prelude of declaredAppRegionRules(CSS)) {
    const selectors = prelude.startsWith('@') ? [prelude] : splitSelectors(prelude)
    for (const selector of selectors) {
      if (!allowed.has(selector)) offenders.push(selector)
    }
  }
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    'app-region is allowed only on TITLEBAR_DOCKED_SELECTORS: containers and any ancestor of ' +
      'scrolling content pass the value to scrolled-out descendants, which cover the host titlebar',
  )
})

test('no client source declares an app-region through an inline style', async () => {
  const offenders = []
  for (const path of await listClientSources(clientDir)) {
    const text = await readFile(path, 'utf8')
    if (/WebkitAppRegion/.test(text)) offenders.push(`${relative(root, path)}: WebkitAppRegion`)
    if (/['"]-webkit-app-region['"]/.test(text)) offenders.push(`${relative(root, path)}: '-webkit-app-region'`)
  }
  assert.deepEqual(offenders, [], 'inline styles must not set an app-region either')
})

test('the built client carries no app-region while the whitelist is empty', async () => {
  if (TITLEBAR_DOCKED_SELECTORS.length > 0) return
  const bundle = await readFile(join(root, 'dist/client.js'), 'utf8')
  assert.ok(!bundle.includes('app-region'), 'dist/client.js is stale: rebuild it after editing the stylesheet')
})
