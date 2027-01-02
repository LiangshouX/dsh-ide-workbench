/**
 * The smart-code colours follow the host theme (THEME-01 / THEME-02 / THEME-03).
 *
 * The completion popup, the hover card, the signature help and the reference
 * panel used to carry a hard-coded dark palette: a black code block and white
 * text in a light host theme. This file pins the fix down by scanning the
 * stylesheet and the editor for the values that must not come back, and for
 * the tokens that have to be there instead.
 *
 * The syntax palette is theme-relative: every token is a hue mixed with the
 * theme's own text colour. So the test has to resolve the mix itself, and to
 * measure the result on every surface the host can paint it on - the light
 * editor background, the dark editor background and the dark code layer.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const styles = await readFile(join(root, 'src/client/styles.js'), 'utf8')
const { CSS } = await import('../src/client/styles.js')
const editor = await readFile(join(root, 'src/client/CodeEditor.jsx'), 'utf8')
const ui = await readFile(join(root, 'src/client/ui.jsx'), 'utf8')
const settingsPanel = await readFile(join(root, 'src/client/SettingsPanel.jsx'), 'utf8')

/** The colours the smart-code widgets must not hard-code any more. */
const FORBIDDEN_IN_STYLES = [
  '#1b1e24', // the black code block of the hover card
  '#d8dce3', // its light text
  '#7fb8ff', // the active parameter of the signature help
  /rgba\(\s*255\s*,\s*255\s*,\s*255/i, // white text on a solid accent
]

/** The old syntax palette of the editor (THEME-03). */
const OLD_SYNTAX_PALETTE = [
  '#7a8596', '#5f8f3f', '#a15fb0', '#b57a2a', '#2f8f83',
  '#8a6a1f', '#3f6f9f', '#c05a63', '#3b7dd8',
]

/** The tokens that carry the smart-code surfaces; the host owns them. */
const SURFACE_TOKENS = [
  '--iwb-code-bg', '--iwb-code-fg', '--iwb-code-border', '--iwb-code-muted',
  '--iwb-on-accent', '--iwb-shadow',
]

/** The tokens that carry the syntax colours; the theme owns them. */
const SYNTAX_TOKENS = [
  '--iwb-syn-comment', '--iwb-syn-string', '--iwb-syn-keyword', '--iwb-syn-type',
  '--iwb-syn-number', '--iwb-syn-function', '--iwb-syn-property', '--iwb-syn-tag',
  '--iwb-syn-heading', '--iwb-syn-invalid',
]

/* ── the colour maths (CSS Color 4 / CSS Color 5) ───────────────────────────
   The palette is written as color-mix(in oklab, <hue> N%, var(--iwb-fg) N%),
   so a contrast can only be measured once the mix is resolved. The
   conversion below is checked against the published values in 'the oklab
   maths matches the CSS Color 4 reference' - a broken conversion would make
   every number in this file meaningless. */
const clamp = (value) => (value < 0 ? 0 : value > 1 ? 1 : value)

/** The sRGB transfer function (CSS Color 4 § 5). */
const toLinear = (channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
const toGamma = (channel) => (channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055)

const hexToRgb = (hex) => {
  const digits = hex.replace('#', '')
  return [0, 2, 4].map(index => parseInt(digits.slice(index, index + 2), 16) / 255)
}
const rgbToHex = (rgb) => '#' + rgb
  .map(channel => Math.round(clamp(channel) * 255).toString(16).padStart(2, '0'))
  .join('')

/** sRGB to oklab (CSS Color 4 § 9.2). */
const rgbToOklab = ([r, g, b]) => {
  const lr = toLinear(r), lg = toLinear(g), lb = toLinear(b)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

/** oklab to sRGB (CSS Color 4 § 9.2). */
const oklabToRgb = ([L, a, b]) => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    toGamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toGamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toGamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ]
}

/**
 * color-mix(in oklab, a, b): oklab is a rectangular space, so the mix is a
 * plain interpolation of the three components (CSS Color 5 § 3.3).
 */
const mixInOklab = (a, b, shareA) => {
  const labA = rgbToOklab(hexToRgb(a))
  const labB = rgbToOklab(hexToRgb(b))
  const mixed = labA.map((value, index) => value * shareA + labB[index] * (1 - shareA))
  return rgbToHex(oklabToRgb(mixed))
}

/** The WCAG relative luminance of a colour. */
const relativeLuminance = (hex) => {
  const [r, g, b] = hexToRgb(hex).map(toLinear)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/**
 * The WCAG contrast ratio. The general form (max over min) is the one that
 * holds for any pair of colours - the 1.05 / (L + 0.05) form is only valid
 * against white, and using it against a dark surface is what let the old
 * palette through.
 */
const contrastRatio = (a, b) => {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** The hue angle of a colour in oklch. */
const hueAngle = (hex) => {
  const [, a, b] = rgbToOklab(hexToRgb(hex))
  return (Math.atan2(b, a) * 180 / Math.PI + 360) % 360
}

/** The chroma of a colour in oklab. */
const chroma = (hex) => {
  const [, a, b] = rgbToOklab(hexToRgb(hex))
  return Math.hypot(a, b)
}

const closeTo = (actual, expected, tolerance = 0.0005) =>
  Math.abs(actual - expected) <= tolerance

/* ── the surfaces and the themes the syntax colours have to survive ──────── */

/** A light host theme paints its editor - and its code layer - white. */
const LIGHT_EDITOR = '#ffffff'
/** The fallback of --iwb-bg: the editor background. */
const DARK_EDITOR = '#15171c'
/** The fallback of --iwb-code-bg: the layer of the code blocks. */
const DARK_CODE_LAYER = '#232830'

/**
 * The foreground --iwb-fg resolves to. The two host values are the ones of
 * the harness design system (--dsw-alias-label-primary): the near-black of
 * the light theme and the near-white of the dark one.
 */
const HOST_LIGHT_FOREGROUND = '#0f1115'
const HOST_DARK_FOREGROUND = '#f9fafb'

/** The foreground of a host that brings no palette at all: the fallback. */
const fallbackForeground = () => {
  const match = /--iwb-fg:\s*var\(--dsw-alias-label-primary,\s*(#[0-9a-f]{6})\);/i.exec(styles)
  assert.ok(match !== null, '--iwb-fg has a hex fallback')
  return match[1].toLowerCase()
}

/**
 * The situations the syntax colours have to survive: the light host theme
 * (its editor is white), the dark host theme (its editor and its code layer
 * are dark) and a host without any palette (the fallbacks of the stylesheet,
 * which are dark as well).
 */
const scenarios = () => [
  {
    name: 'the light host theme',
    branch: 'light',
    foreground: HOST_LIGHT_FOREGROUND,
    backgrounds: [LIGHT_EDITOR],
  },
  {
    name: 'the dark host theme',
    branch: 'dark',
    foreground: HOST_DARK_FOREGROUND,
    backgrounds: [DARK_EDITOR, DARK_CODE_LAYER],
  },
  {
    name: 'a host without a palette',
    branch: 'dark',
    foreground: fallbackForeground(),
    backgrounds: [DARK_EDITOR, DARK_CODE_LAYER],
  },
]

/**
 * The declaration of a syntax token: the two theme branches of the palette.
 *
 * A token is written as three declarations:
 *
 *   --iwb-syn-keyword-light: color-mix(in oklab, #9455b5 80%, var(--iwb-fg) 20%);
 *   --iwb-syn-keyword-dark:  color-mix(in oklab, #9455b5 52%, var(--iwb-fg) 48%);
 *   --iwb-syn-keyword:       light-dark(var(--iwb-syn-keyword-light), var(--iwb-syn-keyword-dark));
 *
 * The branch follows the host theme (the `color-scheme` it declares), and the
 * share of the hue differs per theme - see the comment in styles.js.
 */
const readSyntaxToken = (token) => {
  const branch = (suffix) => {
    const match = new RegExp(
      `${token}-${suffix}:\\s*color-mix\\(in oklab,\\s*(#[0-9a-f]{6})\\s+(\\d+(?:\\.\\d+)?)%,\\s*var\\(--iwb-fg\\)\\s+(\\d+(?:\\.\\d+)?)%\\)\\s*;`,
      'i',
    ).exec(styles)
    assert.ok(match !== null, `${token}-${suffix} is a colour mixed with the theme text colour`)
    const hueShare = Number(match[2])
    const textShare = Number(match[3])
    assert.ok(Math.abs(hueShare + textShare - 100) < 1e-9, `${token}-${suffix} mixes its two parts to 100%`)
    return { hue: match[1].toLowerCase(), hueShare: hueShare / 100 }
  }
  const light = branch('light')
  const dark = branch('dark')
  // The identity of a token must not change with the theme: both branches
  // start from the same hue.
  assert.equal(light.hue, dark.hue, `${token} changes its hue between the themes`)
  const switcher = new RegExp(`${token}:\\s*light-dark\\(var\\(${token}-light\\),\\s*var\\(${token}-dark\\)\\)\\s*;`, 'i')
  assert.match(styles, switcher, `${token} picks its branch with light-dark()`)
  return { light, dark }
}

test('the stylesheet has no hard-coded smart-code colours left', () => {
  for (const value of FORBIDDEN_IN_STYLES) {
    const pattern = typeof value === 'string' ? value : value.source
    assert.doesNotMatch(styles, new RegExp(pattern, 'i'), `styles.js must not contain ${pattern}`)
  }
})

test('the stylesheet has no hard-coded syntax palette left', () => {
  for (const value of OLD_SYNTAX_PALETTE) {
    assert.ok(!styles.includes(value), `styles.js must not contain ${value}`)
  }
})

test('every smart-code surface token is defined through a host alias', () => {
  for (const token of SURFACE_TOKENS) {
    const declaration = new RegExp(`${token}:\\s*var\\(--dsw-alias-[a-z0-9-]+,[^;]+;`)
    assert.match(styles, declaration, `${token} must come from a --dsw-alias-* token`)
  }
})

test('every syntax token is derived from the theme text colour', () => {
  // The palette must not wait for the host: it has no syntax aliases, and
  // the fallback has to stand on its own.
  for (const token of SYNTAX_TOKENS) {
    const { light } = readSyntaxToken(token)
    assert.match(light.hue, /^#[0-9a-f]{6}$/, `${token} is built from a hue of its own`)
  }
  assert.doesNotMatch(styles, /--dsw-alias-code-/, 'the palette must not depend on a host syntax alias')
  // The host theme is not the system theme, so nothing may switch on it.
  assert.doesNotMatch(styles, /@media[^{]*prefers-color-scheme/, 'the palette must not switch on the system theme')
})

test('the text on the accent colour follows the theme instead of a fixed colour', () => {
  // The host's brand colour is theme-relative: near-black (#0f1115) in the
  // light theme, near-white (#f9fafb) in the dark one. A fixed fallback can
  // therefore only be right in one of the two themes - a dark one painted the
  // primary button black on black in the light theme. The label is the colour
  // of the surface underneath the brand colour instead.
  const declaration = /--iwb-on-accent:\s*var\(--dsw-alias-label-on-brand,\s*var\(--dsw-alias-bg-base,\s*([^)]+)\)\);/.exec(styles)
  assert.ok(declaration !== null, '--iwb-on-accent prefers the host on-brand label and falls back to the theme surface')
  // The last resort is the light surface, which is what the light theme's
  // near-black brand colour needs.
  assert.equal(declaration[1].trim().toLowerCase(), '#fff', 'the last-resort label is the light surface colour')
})

test('the oklab maths matches the CSS Color 4 reference', () => {
  // The conversion of the primaries (CSS Color 4 § 9.2).
  const red = rgbToOklab(hexToRgb('#ff0000'))
  assert.ok(closeTo(red[0], 0.62796), `red lightness is ${red[0]}`)
  assert.ok(closeTo(red[1], 0.22486), `red a is ${red[1]}`)
  assert.ok(closeTo(red[2], 0.12585), `red b is ${red[2]}`)
  const blue = rgbToOklab(hexToRgb('#0000ff'))
  assert.ok(closeTo(blue[0], 0.45201), `blue lightness is ${blue[0]}`)
  assert.ok(closeTo(blue[1], -0.03245), `blue a is ${blue[1]}`)
  assert.ok(closeTo(blue[2], -0.31153), `blue b is ${blue[2]}`)
  const white = rgbToOklab(hexToRgb('#ffffff'))
  assert.ok(closeTo(white[0], 1) && closeTo(white[1], 0) && closeTo(white[2], 0), 'white is oklab(1 0 0)')

  // CSS Color 5 § 3.3 works the mix of teal, olive and blue out and
  // publishes the coordinates of the three colours and of the result.
  const teal = rgbToOklab(hexToRgb('#008080'))
  assert.ok(closeTo(teal[0], 0.5431), `teal lightness is ${teal[0]}`)
  assert.ok(closeTo(teal[1], -0.0896), `teal a is ${teal[1]}`)
  assert.ok(closeTo(teal[2], -0.0236), `teal b is ${teal[2]}`)
  const olive = rgbToOklab(hexToRgb('#808000'))
  assert.ok(closeTo(olive[0], 0.5807), `olive lightness is ${olive[0]}`)
  const threeWay = [0, 1, 2].map(index => (teal[index] + olive[index] + blue[index]) / 3)
  assert.ok(closeTo(threeWay[0], 0.5253), `the mix lightness is ${threeWay[0]}`)
  assert.ok(closeTo(threeWay[1], -0.055), `the mix a is ${threeWay[1]}`)
  assert.ok(closeTo(threeWay[2], -0.072), `the mix b is ${threeWay[2]}`)

  // The half-and-half mix of the two primaries: the components are
  // averaged, so #ff0000 and #0000ff give oklab(0.53998 0.0962 -0.09284),
  // which is rgb(140 83 162).
  assert.equal(mixInOklab('#ff0000', '#0000ff', 0.5), '#8c53a2')
})

test('every syntax token is readable on the light and on the dark surfaces', () => {
  // Every token has to clear 4.5:1 on every surface of every theme. One
  // fixed colour cannot do that - it would need a relative luminance of
  // 0.183 or less for white and 0.269 or more for the dark code layer -
  // which is why the palette is mixed with the theme text colour, and why
  // the share of the mix differs per theme.
  for (const token of SYNTAX_TOKENS) {
    const { light, dark } = readSyntaxToken(token)
    for (const scenario of scenarios()) {
      const branch = scenario.branch === 'light' ? light : dark
      const resolved = mixInOklab(branch.hue, scenario.foreground, branch.hueShare)
      for (const background of scenario.backgrounds) {
        const ratio = contrastRatio(resolved, background)
        assert.ok(
          ratio >= 4.5,
          `${token} (${branch.hue}) is ${resolved} on ${background} in ${scenario.name}: ` +
          `${ratio.toFixed(2)}:1, it needs 4.5:1`,
        )
      }
    }
  }
})

test('the syntax palette keeps a margin over the 4.5:1 bar', () => {
  // The bar is 4.5:1; the palette is tuned to stay at 5:1 or better, so a
  // later change of a hue cannot quietly eat the margin.
  let worst = Infinity
  for (const token of SYNTAX_TOKENS) {
    const { light, dark } = readSyntaxToken(token)
    for (const scenario of scenarios()) {
      const branch = scenario.branch === 'light' ? light : dark
      const resolved = mixInOklab(branch.hue, scenario.foreground, branch.hueShare)
      for (const background of scenario.backgrounds) {
        worst = Math.min(worst, contrastRatio(resolved, background))
      }
    }
  }
  assert.ok(worst >= 5, `the worst token of the palette is ${worst.toFixed(2)}:1, it needs 5:1`)
})

test('the syntax palette keeps its hues', () => {
  // Mixing with the text colour may change the lightness of a token, but
  // not its identity: the hue angle may hardly move and the colour has to
  // keep a good part of the chroma of its hue.
  for (const token of SYNTAX_TOKENS) {
    const { light, dark } = readSyntaxToken(token)
    for (const branch of [light, dark]) {
      for (const scenario of scenarios()) {
        const resolved = mixInOklab(branch.hue, scenario.foreground, branch.hueShare)
        const shift = Math.abs(hueAngle(resolved) - hueAngle(branch.hue))
        assert.ok(
          Math.min(shift, 360 - shift) <= 8,
          `${token} (${branch.hue}) is ${resolved} in ${scenario.name}: the hue moved by ${shift.toFixed(1)}°`,
        )
        assert.ok(
          chroma(resolved) >= chroma(branch.hue) * 0.4,
          `${token} (${branch.hue}) is ${resolved} in ${scenario.name}: the colour lost its chroma`,
        )
        assert.ok(branch.hueShare > 0 && branch.hueShare < 1, `${token} mixes both of its parts`)
      }
    }
  }
})

test('the light branch keeps the colour of a token visible', () => {
  // The complaint that started this: in a light theme the tokens were mixed
  // with the near-black text colour at the dark theme's share, so the violet of
  // a keyword came out as a dull near-black and the code looked unhighlighted.
  // The light branch therefore keeps a large share of the hue - and the token
  // has to stay apart from the plain text of the line.
  for (const token of SYNTAX_TOKENS) {
    const { light } = readSyntaxToken(token)
    assert.ok(light.hueShare >= 0.75, `${token} keeps ${(light.hueShare * 100).toFixed(0)}% of its hue in the light theme`)
    const resolved = mixInOklab(light.hue, HOST_LIGHT_FOREGROUND, light.hueShare)
    const plain = mixInOklab(light.hue, HOST_LIGHT_FOREGROUND, 0)
    assert.ok(
      chroma(resolved) >= chroma(light.hue) * 0.7,
      `${token} is ${resolved} in the light theme: the colour lost its chroma`,
    )
    assert.ok(
      chroma(resolved) > chroma(plain),
      `${token} is ${resolved} in the light theme: it is not more colourful than the plain text`,
    )
  }
})

test('the stylesheet of the core has no rule of the code intelligence', () => {
  // The completion popup, the hover card, the signature help, the reference
  // panel and the status item of the semantic analysis belong to the codeintel
  // (PRD-v6 CUT-09): it injects its own `<style>`, and the core must not
  // carry their rules. The Find in Files POPUP is not one of them any more:
  // it is core UX (PRD-v5 FIND-01), and the codeintel keeps its own copy for
  // the text version of Find Usages.
  //
  // An app-region-only rule is not a visual rule: the floating layers that
  // the viewport can clamp into the host titlebar opt out of its drag strip
  // there (see styles-app-region.test.mjs). Such a rule is stripped before
  // the markers are looked for; any other declaration on a codeintel selector
  // still fails here.
  const visual = CSS
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/[^{}]+\{\s*(?:-webkit-)?app-region\s*:\s*[^;}]+;?\s*\}/g, '')
  for (const marker of [
    '.cm-tooltip',
    '.cm-completion',
    '.cm-lsp-',
    '.iwb-lsp-',
    '.iwb-index-decision',
    '.iwb-settings-language',
    '.iwb-project-index-badge',
    '.iwb-ctrl-hover-symbol',
  ]) {
    assert.ok(!visual.includes(marker), `the core stylesheet must not carry ${marker}`)
  }
})

test('the core still publishes the shadow token of the popups', () => {
  // The popup of the code intelligence takes its shadow from this token: the
  // core owns the design tokens of the workbench, and the plugin that draws
  // inside it uses them.
  assert.match(styles, /--iwb-shadow: var\(--dsw-alias-shadow-1/)
})

test('the editor syntax palette comes from the tokens', () => {
  for (const value of OLD_SYNTAX_PALETTE) {
    assert.ok(!editor.includes(value), `CodeEditor.jsx must not contain ${value}`)
  }
  assert.doesNotMatch(editor, /rgba\(\s*76\s*,\s*154\s*,\s*255/i, 'the fixed accent rgba values are gone')
  for (const token of SYNTAX_TOKENS) {
    assert.match(editor, new RegExp(`var\\(${token}\\)`), `the editor uses ${token}`)
  }
})

test('the editor selection and the search hits are mixed from the tokens', () => {
  assert.match(editor, /\.cm-selectionBackground[^{]*\{[^}]*color-mix\(in srgb, var\(--iwb-accent\)/)
  assert.match(editor, /\.cm-matchingBracket[^{]*\{[^}]*color-mix\(in srgb, var\(--iwb-accent\)/)
  assert.match(editor, /\.cm-searchMatch[^{]*\{[^}]*color-mix\(in srgb, var\(--iwb-warn\)/)
  // The host theme is not the system theme.
  assert.doesNotMatch(editor, /@media[^{]*prefers-color-scheme/)
})

test('the blocking confirmation sits above the dialog it answers', () => {
  assert.match(styles, /\.iwb-modal-backdrop\.iwb-confirm-backdrop \{[^}]*z-index: 55;/)
  assert.match(styles, /\.iwb-modal-backdrop\.iwb-confirm-backdrop \{[^}]*background: rgba\(0, 0, 0, \.6\);/)
  // The default scope of the confirmation uses the deeper backdrop, the
  // editor scope keeps its own class.
  assert.match(ui, /'iwb-modal-backdrop iwb-confirm-backdrop'/)
  assert.match(ui, /'iwb-modal-backdrop iwb-editor-scoped-backdrop'/)
})

test('the panel of the settings keeps its height in the workbench', () => {
  // The workbench modal owns a fixed height: the categories hold a different
  // number of rows, and a panel that follows its content makes the window
  // jump every time another category is picked. The rows scroll inside the
  // panel instead. The page inside the harness settings flows with that
  // window - the host owns the scroll there.
  assert.match(styles, /\.iwb-root \.iwb-settings-panel \{[^}]*height: var\(--iwb-settings-panel-height\);/)
  assert.match(styles, /\.iwb-root \.iwb-settings-panel \{[^}]*overflow-y: auto;/)
  assert.match(styles, /\.iwb-settings-panel \{[^}]*height: auto;/)
  assert.match(styles, /--iwb-settings-panel-height: min\(50vh, 520px\);/)
  // The height is a height, not a minimum: a minimum would still let the
  // window grow with the longest category.
  assert.doesNotMatch(styles, /\.iwb-settings-panel \{[^}]*min-height:/)
})

test('the settings read as a page of the harness settings window', () => {
  // The harness settings window already owns the navigation, the sections
  // and the scroll. The page the plugin contributes there drops the
  // modal-only chrome - category chips, reset, save footer - and opens with
  // the same 18px title the General section opens with. It KEEPS its search:
  // the host settings shell has no global search, and this page is long. The
  // workbench's own modal keeps all of its tools.
  const panel = settingsPanel
  assert.match(panel, /'h2', \{ className: 'iwb-settings-page-title' \}/, 'the page opens with a real heading')
  assert.match(styles, /\.iwb-settings-page-title \{[^}]*font-size: 18px;/, 'the title matches the General section')
  assert.match(styles, /\.iwb-root \.iwb-settings-page-title \{ display: none; \}/, 'the workbench modal already has its own title')
  assert.doesNotMatch(styles, /\.iwb-settings-header \{ display: none; \}/, 'the host page keeps its search row')
  assert.match(styles, /\.iwb-settings-tabs, \.iwb-settings-reset, \.iwb-settings-reset-confirm \{ display: none; \}/, 'only the modal-only chrome leaves the host page')
  assert.match(styles, /\.iwb-root \.iwb-settings-tabs \{ display: flex; \}/, 'the workbench modal keeps the categories')
  assert.match(styles, /\.iwb-root \.iwb-settings-reset \{ display: inline-flex; \}/, 'the workbench modal keeps the reset')
  assert.match(styles, /\.iwb-settings-footer \{ display: none; \}/, 'the save footer stays in the workbench')
  assert.match(styles, /\.iwb-root \.iwb-settings-footer \{ display: flex; \}/, 'the workbench modal keeps its footer')
})

test('the category bar scrolls instead of piling the chips up', () => {
  // Ten chips wrapped into a narrow sidebar read as noise, and a chip that
  // is cropped away is a category the user cannot find - so the bar is one
  // row that is dragged sideways.
  assert.match(styles, /\.iwb-settings-tabs \{[^}]*flex-wrap: nowrap;/)
  assert.match(styles, /\.iwb-settings-tabs \{[^}]*overflow-x: auto;/)
  assert.doesNotMatch(styles, /\.iwb-settings-tabs \{[^}]*flex-wrap: wrap;/)
  // The bar is scrollable, so the scrollbar is visible.
  assert.match(styles, /\.iwb-settings-tabs::\-webkit-scrollbar \{/)
})

test('a branch name never falls out of its row', () => {
  // A branch name is longer than the row of the picker. Without the ellipsis
  // it wrapped onto a second line, and the second line fell out of the fixed
  // height of the row - onto the row below it, so two names lay on top of
  // each other and neither could be read.
  assert.match(styles, /\.iwb-branch-row \.iwb-branch-name \{[^}]*white-space: nowrap;/)
  assert.match(styles, /\.iwb-branch-row \.iwb-branch-name \{[^}]*text-overflow: ellipsis;/)
  assert.match(styles, /\.iwb-branch-row \.iwb-branch-name \{[^}]*overflow: hidden;/)
  assert.match(styles, /\.iwb-branch-row \.iwb-branch-name \{[^}]*min-width: 0;/)
  // The row grows with its content instead of clipping it.
  assert.match(styles, /\.iwb-branch-row \{[^}]*min-height: 25px;/)
  assert.doesNotMatch(styles, /\.iwb-branch-row \{[^}]*(?<!min-)height: 25px;/)
})

/* ── the settings boolean control mirrors the host switch ───────────────────
   The control used to be the browser checkbox tinted with the accent. Next
   to the harness's own settings page it read as a foreign control: a square
   box whose checked state was a colour, not a position. Now it is the
   host's switch - a capsule track with a circular thumb whose states are
   the host aliases - and it stays a checkbox, so the keyboard and the
   screen-reader behaviour stay the platform's. */

/**
 * The body of one exact CSS rule.
 * @param {string} selector the selector, verbatim
 * @returns {string} the declarations
 */
const ruleOf = (selector) => {
  const pattern = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${pattern}\\s*\\{([^}]*)\\}`).exec(styles)
  assert.ok(match !== null, `the stylesheet declares ${selector}`)
  return match[1]
}

test('the settings switch takes its states from the host aliases', () => {
  // Off is the host's hairline track, on is the brand track - the same two
  // colours the General settings page of the harness paints, so the control
  // follows the light/dark theme instead of a fixed accent.
  const base = ruleOf('.iwb-switch input[type="checkbox"]')
  assert.match(base, /background: var\(--dsw-alias-border-l3,/, 'the off track is the host hairline track')
  assert.match(ruleOf('.iwb-switch input[type="checkbox"]:checked'), /background: var\(--dsw-alias-brand-primary,/, 'the on track is the host brand colour')
  assert.match(ruleOf('.iwb-switch-thumb'), /background: var\(--dsw-alias-switch-thumb,/, 'the off thumb is the host switch thumb')
  assert.match(
    ruleOf('.iwb-switch input[type="checkbox"]:checked + .iwb-switch-thumb'),
    /background: var\(--dsw-alias-label-primary-foreground,/,
    'the on thumb is the host on-brand label',
  )
})

test('the settings switch mirrors the geometry of the host switch', () => {
  // The host switch is a 36x20 capsule with a 16px thumb that travels 16px.
  // A different geometry reads as a different control even when the colours
  // match, so the numbers are pinned as well.
  const base = ruleOf('.iwb-switch input[type="checkbox"]')
  for (const declaration of ['width: 36px', 'height: 20px', 'border-radius: 999px']) {
    assert.ok(base.includes(declaration), `the track declares ${declaration}`)
  }
  const thumb = ruleOf('.iwb-switch-thumb')
  for (const declaration of ['width: 16px', 'height: 16px', 'top: 2px', 'left: 2px', 'border-radius: 50%']) {
    assert.ok(thumb.includes(declaration), `the thumb declares ${declaration}`)
  }
  assert.match(
    ruleOf('.iwb-switch input[type="checkbox"]:checked + .iwb-switch-thumb'),
    /transform: translateX\(16px\);/,
    'the thumb travels to the far end of the track',
  )
})

test('the settings switch opts out of the host superellipse', () => {
  // The harness paints every element along superellipse(1.5). On a capsule
  // track that squares off the ends, and on a circular thumb it deforms the
  // circle into a squircle - which is why the switch must pair
  // corner-shape: round with its uncapped radii, the way the host's own
  // switch does.
  assert.match(ruleOf('.iwb-switch input[type="checkbox"]'), /corner-shape: round;/, 'the track stays a capsule')
  assert.match(ruleOf('.iwb-switch-thumb'), /corner-shape: round;/, 'the thumb stays a circle')
  // Keyboard focus paints the host's ring, not the old accent outline.
  const focus = ruleOf('.iwb-switch input[type="checkbox"]:focus-visible')
  assert.match(focus, /outline: var\(--dsw-focus-ring-width, 2px\) solid/, 'the focus ring uses the host width')
  assert.match(focus, /var\(--dsw-focus-ring-color, var\(--dsw-alias-state-business-primary,/, 'the focus ring uses the host colour')
})

test('the settings switch thumb is a real element, not an input pseudo-element', () => {
  // A form control is a replaced element, and Firefox does not generate
  // ::before/::after on it: a pseudo-element thumb disappears there. The
  // control is a wrapper span with a real thumb span; the input stays the
  // control and the thumb is pointer-transparent.
  assert.match(settingsPanel, /className: 'iwb-switch'/)
  assert.match(settingsPanel, /className: 'iwb-switch-thumb'/)
  assert.doesNotMatch(styles, /input\[type="checkbox"\]::before/)
})

test('every fully round surface pairs corner-shape: round', () => {
  // The harness applies superellipse(1.5) through a universal selector and
  // its stylesheet contract asks the sheet that declares an uncapped radius
  // (a pill of 999px / --iwb-radius-pill, or a 50% circle) to pair
  // corner-shape: round with it. This scan stays true when new round
  // surfaces appear: an unpaired one fails here instead of shipping squared.
  // Comments go first: a rule's doc comment belongs to the rule, not to its
  // selector.
  const css = styles.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // The last segment after a '{' is the selector of the innermost rule,
    // which keeps the scan correct inside @media and @supports blocks.
    const selector = match[1].split('{').pop().trim()
    rules.push({ selector, body: match[2] })
  }
  const uncapped = rules.filter(({ body }) =>
    /border-radius:\s*(?:999px|50%|var\(--iwb-radius-pill\))/.test(body))
  assert.ok(uncapped.length >= 10, `the scan finds the fully round surfaces (found ${uncapped.length})`)
  const round = new Set()
  for (const { selector, body } of rules) {
    if (!/corner-shape:\s*round/.test(body)) continue
    for (const part of selector.split(',')) round.add(part.trim())
  }
  for (const { selector, body } of uncapped) {
    if (/corner-shape:\s*round/.test(body)) continue
    assert.ok(round.has(selector), `${selector} declares an uncapped radius without corner-shape: round - the host superellipse squares it off`)
  }
})
