/**
 * The workbench must neither block the host titlebar drag region nor lose
 * clicks to it.
 *
 * The host owns a 40px drag strip across the top of the window
 * (`div.mP3x-q_frame::before`, 0,0,W×40). Chromium registers a drag region
 * from an element's full rect without clipping it to an ancestor's overflow,
 * and it does not care about z-index: a no-drag box later in DOM order
 * punches through the drag strip.
 *
 * Containers must therefore never declare an app-region. `.iwb-root` and
 * `.iwb-link-shell` used to declare `-webkit-app-region: no-drag`; every
 * descendant inherited it, so editor lines, markdown preview and code blocks
 * scrolled above the viewport punched no-drag holes through the titlebar.
 *
 * Floating layers are the opposite case. Menus and popovers are clamped to
 * the top of the viewport, so when the window is short a layer is pushed
 * into the 0-40px strip: without an app-region that strip makes the top of
 * the layer drag the window instead of taking the click. Only transient
 * `position: fixed` layers that the viewport can clamp there (see
 * FLOATING_LAYERS) may opt out, and only with `no-drag`.
 *
 * Known acceptable side effect: those layers can scroll themselves
 * (`.iwb-menu` and `.iwb-select-popover` use `overflow-y: auto`). Items
 * scrolled above the layer's top edge inherit no-drag and can cover a small
 * part of the drag strip above it while the layer is open; closing the layer
 * removes them.
 *
 * The test scans the stylesheet for every rule that declares an app-region,
 * and the client sources for inline app-region styles. An app-region may
 * only sit on a selector in APP_REGION_ALLOWED_SELECTORS.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const clientDir = join(root, 'src/client')

/**
 * Selectors allowed to declare an app-region because they are docked inside
 * the host titlebar.
 *
 * Admission: only an element that is docked inside the host titlebar
 * (0-40px), does not scroll itself and holds no scrollable content may be
 * added here. A container, a root node or any ancestor of scrolling content
 * must never declare an app-region: its scrolled-out descendants inherit the
 * value and cover the titlebar drag region.
 */
const TITLEBAR_DOCKED = []

/**
 * Floating layers the viewport can clamp into the titlebar's 0-40px strip.
 *
 * Admission: `position: fixed`, clamped to the top of the viewport when
 * there is no room below, and present in the DOM only while open. These
 * selectors may ONLY declare `no-drag` - a floating layer must never declare
 * `drag`.
 */
const FLOATING_LAYER_SELECTORS = [
  '.iwb-menu',
  '.iwb-select-popover',
  '.iwb-branch-popover',
  '.iwb-root .cm-tooltip',
]
const FLOATING_LAYERS = FLOATING_LAYER_SELECTORS

/** Every selector allowed to carry an app-region: docked controls plus clamped floating layers. */
const APP_REGION_ALLOWED_SELECTORS = [...TITLEBAR_DOCKED, ...FLOATING_LAYERS]

/** Inline styles: the React camelCase spellings and the quoted CSS property keys. */
const INLINE_APP_REGION = /\b(?:WebkitAppRegion|appRegion)\b|['"](?:-webkit-)?app-region['"]/i

const { CSS } = await import('../src/client/styles.js')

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

/** The values of the app-region declarations in a block's declarations. */
const appRegionValues = (declarations) => {
  const pattern = /(?:^|[;{\s])(?:-webkit-)?app-region\s*:\s*([^;}]+)/gi
  return [...declarations.matchAll(pattern)].map(match => match[1].trim().toLowerCase())
}

/**
 * Build two same-length views of the stylesheet so every index lines up:
 * `raw` keeps selector text intact (comments blanked out), `code` also
 * blanks the inside of strings, so a `{`, `}`, `;` or property name written
 * inside a string or a comment never takes part in the scan. Escapes are
 * honoured inside strings.
 */
const scanViews = (css) => {
  const raw = css.split('')
  const code = css.split('')
  const blank = (chars, from, to) => {
    for (let index = from; index < to; index += 1) chars[index] = ' '
  }
  let index = 0
  while (index < css.length) {
    if (css[index] === '/' && css[index + 1] === '*') {
      let end = index + 2
      while (end < css.length && !(css[end] === '*' && css[end + 1] === '/')) end += 1
      const stop = Math.min(css.length, end + 2)
      blank(raw, index, stop)
      blank(code, index, stop)
      index = stop
    } else if (css[index] === '"' || css[index] === "'") {
      const quote = css[index]
      let end = index + 1
      while (end < css.length) {
        if (css[end] === '\\') { end += 2; continue }
        if (css[end] === quote) break
        end += 1
      }
      blank(code, index + 1, Math.min(end, css.length))
      index = end < css.length ? end + 1 : end
    } else {
      index += 1
    }
  }
  return { raw: raw.join(''), code: code.join('') }
}

/**
 * The blocks whose own declarations carry an app-region, as
 * `{ prelude, declarations }`. A nested block's text belongs to the nested
 * block; the declarations written before a nested selector (up to the last
 * `;`) stay with the parent.
 */
const declaredAppRegionRules = (css) => {
  const { raw, code } = scanViews(css)
  const rules = []
  const open = []
  let start = 0
  for (let index = 0; index < code.length; index += 1) {
    const ch = code[index]
    if (ch === '{') {
      const chunkCode = code.slice(start, index)
      const chunkRaw = raw.slice(start, index)
      const semi = chunkCode.lastIndexOf(';')
      if (semi >= 0) {
        if (open.length > 0) open[open.length - 1].chunks.push(chunkCode.slice(0, semi + 1))
        open.push({ prelude: normalize(chunkRaw.slice(semi + 1)), chunks: [] })
      } else {
        open.push({ prelude: normalize(chunkRaw), chunks: [] })
      }
      start = index + 1
    } else if (ch === '}') {
      const block = open.pop()
      if (block === undefined) continue
      block.chunks.push(code.slice(start, index))
      start = index + 1
      const declarations = block.chunks.join('\n')
      if (appRegionValues(declarations).length > 0) rules.push({ prelude: block.prelude, declarations })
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

test('the stylesheet scanner reads rules inside at-rules and skips comments and strings', () => {
  const sample = `
    /* .ghost { -webkit-app-region: no-drag; } */
    .a, .b:where(.c, .d) { color: red; }
    @media (min-width: 1px) {
      .e .f { -webkit-app-region: no-drag; }
    }
    .x::before { content: "{"; }
    .y { -webkit-app-region: no-drag; }
    .z { content: "-webkit-app-region: no-drag"; }
  `
  assert.deepEqual(declaredAppRegionRules(sample).map(rule => rule.prelude), ['.e .f', '.y'])
  assert.deepEqual(splitSelectors('.a, .b:where(.c, .d)'), ['.a', '.b:where(.c, .d)'])
})

test('the stylesheet scanner keeps declarations written before a nested block with their parent', () => {
  const sample = '.a { -webkit-app-region: no-drag; .b { color: red } }'
  assert.deepEqual(declaredAppRegionRules(sample).map(rule => rule.prelude), ['.a'])
})

test('the inline app-region pattern catches the camelCase and quoted spellings', () => {
  for (const sample of [
    "style={{ WebkitAppRegion: 'drag' }}",
    "style={{ appRegion: 'no-drag' }}",
    "{ '-webkit-app-region': 'no-drag' }",
    "{ 'app-region': 'no-drag' }",
    '{ "app-region": "no-drag" }',
  ]) {
    assert.match(sample, INLINE_APP_REGION, sample)
  }
  for (const sample of ['const region = "region"', "'my-app-regionish'", 'appRegionOf(node)']) {
    assert.doesNotMatch(sample, INLINE_APP_REGION, sample)
  }
})

test('floating layers that the viewport clamps into the titlebar declare no-drag', () => {
  const rules = declaredAppRegionRules(CSS)
  const problems = []
  for (const selector of FLOATING_LAYER_SELECTORS) {
    const wanted = normalize(selector)
    const values = []
    for (const rule of rules) {
      if (rule.prelude.startsWith('@')) continue
      if (!splitSelectors(rule.prelude).includes(wanted)) continue
      values.push(...appRegionValues(rule.declarations))
    }
    if (values.length === 0) problems.push(`${selector}: no app-region declaration`)
    else if (values.some(value => value !== 'no-drag')) {
      problems.push(`${selector}: app-region is ${values.join(', ')} (floating layers may only declare no-drag)`)
    }
  }
  assert.deepEqual(
    problems,
    [],
    'floating layers clamped into the 0-40px titlebar strip must declare -webkit-app-region: no-drag, ' +
      'otherwise their top rows drag the window instead of taking the click',
  )
})

test('app-region is only declared on selectors allowed to carry it', () => {
  const allowed = new Set(APP_REGION_ALLOWED_SELECTORS.map(normalize))
  const offenders = []
  for (const rule of declaredAppRegionRules(CSS)) {
    const selectors = rule.prelude.startsWith('@') ? [rule.prelude] : splitSelectors(rule.prelude)
    for (const selector of selectors) {
      if (!allowed.has(selector)) offenders.push(selector)
    }
  }
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    'app-region is allowed only on APP_REGION_ALLOWED_SELECTORS: containers and any ancestor of ' +
      'scrolling content pass the value to scrolled-out descendants, which cover the host titlebar',
  )
})

test('no client source declares an app-region through an inline style', async () => {
  const offenders = []
  for (const path of await listClientSources(clientDir)) {
    const text = await readFile(path, 'utf8')
    if (INLINE_APP_REGION.test(text)) offenders.push(relative(root, path))
  }
  assert.deepEqual(offenders, [], 'inline styles must not set an app-region either')
})

test('the built client carries the same app-region declarations as the stylesheet', async () => {
  const bundle = await readFile(join(root, 'dist/client.js'), 'utf8')
  // The build minifies the stylesheet string and strips its comments, so
  // comments are removed on both sides before the declarations are counted.
  const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')
  const count = (text) => (withoutComments(text).match(/app-region/g) ?? []).length
  const expected = count(CSS)
  const actual = count(bundle)
  assert.equal(actual, expected, 'dist/client.js is stale: rebuild it after editing the stylesheet')
})
