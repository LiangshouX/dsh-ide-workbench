/**
 * Inline SVG icon set (16px grid, stroke = currentColor unless the artwork is
 * a colored file-type mark). No external icon font or package.
 *
 * The file-type marks are the exception: they come from the harness itself
 * (`@deepseek-ai/dsh-client-ui-primitives`), so the tree wears the same brand
 * logos as the DSH file explorer and `dsh-better-sidebar`.
 */
import React from 'react'
import { useHostPrimitives } from './host-primitives.js'

const S = { xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true }

/**
 * The grid of the four marks of the tool windows.
 *
 * They are drawn at 20 units and not at 16: the rail draws them at 17-20
 * pixels, and a drawing that was made for 14 pixels goes soft when it is
 * scaled up. The stroke is 1.8 units, which is the SAME optical weight as
 * the 1.35 of the 16-grid set once the mark is scaled down to the 12-13
 * pixels of a chip.
 */
const T = { xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 20 20', width: 20, height: 20, 'aria-hidden': true }

function svg(children, props = {}) {
  return React.createElement('svg', { ...S, ...props }, children)
}

/** One of the four marks of the tool windows, on the 20-grid. */
function tool(children, props = {}) {
  return React.createElement('svg', { ...T, ...props }, children)
}

function path(d, extra = {}) {
  return React.createElement('path', { key: extra.key ?? 'p', d, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round', ...extra })
}

/** A path of the 20-grid: the stroke of the tool-window marks. */
function toolPath(d, extra = {}) {
  return React.createElement('path', {
    key: extra.key ?? 'p', d, fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', ...extra,
  })
}

/** A filled dot of the 20-grid. */
function toolDot(cx, cy, r, key) {
  return React.createElement('circle', { key, cx, cy, r, fill: 'currentColor', stroke: 'none' })
}

/**
 * The Project window: the file tree.
 *
 * A spine with two arms, each ending in a node. The first version of this
 * mark was a COMB - a spine with three arms ending in three boxes - and on
 * the screen it read as a pile of books: six thin strokes at 20 pixels are
 * mush, and three boxes of 4 pixels are noise.
 *
 * The tree is therefore drawn with the fewest marks that still say "tree":
 * one spine, two arms, two SOLID nodes. A solid dot stays sharp at any size;
 * an outline of a few pixels does not.
 */
export function IconProject(props = {}) {
  return tool([
    toolPath('M5 5.2v9.2', { key: 'spine' }),
    toolPath('M5 8.4h3.9', { key: 'arm1' }),
    toolPath('M5 13.2h3.9', { key: 'arm2' }),
    toolDot(11.5, 8.4, 2.3, 'leaf1'),
    toolDot(11.5, 13.2, 2.3, 'leaf2'),
  ], props)
}

/**
 * The Commit window: the changes that are waiting to be committed.
 *
 * A sheet split down the middle, with a mark on the changed side. The old
 * mark (two dots joined by a line, with a tick) was the same drawing as the
 * Git window - two windows that look alike are two windows nobody can tell
 * apart.
 */
export function IconCommit(props = {}) {
  return tool([
    React.createElement('rect', {
      key: 'sheet', x: 2.8, y: 3.6, width: 14.4, height: 12.8, rx: 3,
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.55,
    }),
    toolPath('M10 3.6v12.8', { key: 'split' }),
    // The mark of the change: SOLID, because an outline of three pixels is
    // invisible.
    React.createElement('rect', {
      key: 'mark', x: 5.1, y: 7.5, width: 3.6, height: 2.2, rx: 1.1,
      fill: 'currentColor', stroke: 'none',
    }),
  ], props)
}

/**
 * The Git window: the history.
 *
 * A commit graph - a line with two nodes and a branch that peels off to a
 * third. It is the shape of the thing itself, which is why it reads at a
 * glance even at 13 pixels.
 */
export function IconGit(props = {}) {
  return tool([
    toolPath('M5.8 6.8v6.4', { key: 'spine' }),
    toolPath('M5.8 12.2c0-3 2.2-4.6 4.6-4.6h1.6', { key: 'branch' }),
    toolDot(5.8, 4.6, 2.2, 'head'),
    toolDot(5.8, 15.4, 2.2, 'tail'),
    toolDot(14.2, 7.6, 2.2, 'side'),
  ], props)
}

/**
 * The Terminal window: the shell.
 *
 * A screen with a prompt. The old mark drew the prompt as a thin `>_`; this
 * one gives the chevron the weight of a keystroke.
 */
export function IconTerminal(props = {}) {
  return tool([
    React.createElement('rect', {
      key: 'screen', x: 2.4, y: 3.4, width: 15.2, height: 13.2, rx: 3.2,
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.55,
    }),
    toolPath('M5.8 8l3.2 3.2-3.2 3.2', { key: 'prompt' }),
    toolPath('M11.6 13.6h4.4', { key: 'cursor' }),
  ], props)
}

/**
 * The mark of the workbench itself: a window divided into the four tool
 * windows, with one of them lit.
 *
 * It is the only mark of the set that is not about a file, a diff or a
 * commit - it is about the PLACE, and the empty state of the workbench is
 * the one place that needs to say so.
 */
export function WorkbenchMark(props = {}) {
  const size = props.size ?? 56
  const common = {
    width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true,
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
    strokeLinecap: 'round', strokeLinejoin: 'round',
  }
  return React.createElement('svg', { ...common, ...props, width: props.width ?? size, height: props.height ?? size },
    React.createElement('rect', { key: 'frame', x: 2.6, y: 2.6, width: 18.8, height: 18.8, rx: 5 }),
    React.createElement('path', { key: 'v', d: 'M12 2.6v18.8' }),
    React.createElement('path', { key: 'h', d: 'M2.6 12h18.8' }),
    React.createElement('rect', {
      key: 'lit', x: 4.8, y: 4.8, width: 5.4, height: 5.4, rx: 1.8,
      fill: 'currentColor', stroke: 'none',
    }),
  )
}

export function IconChat(props = {}) {
  return svg([
    React.createElement('path', {
      key: 'a',
      d: 'M2.6 2.8h10.8a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H6.8l-3 2.4v-2.4H2.6a1.2 1.2 0 0 1-1.2-1.2v-6a1.2 1.2 0 0 1 1.2-1.2z',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinejoin: 'round',
    }),
    path('M4.8 5.9h6.4', { key: 'b' }),
    path('M4.8 8.2h4.2', { key: 'c' }),
  ], props)
}

export function IconRefresh(props = {}) {
  return svg([
    path('M13 8a5 5 0 1 1-1.6-3.7', { key: 'a' }),
    path('M13.2 2.4v3.2H10', { key: 'b' }),
  ], props)
}

export function IconClose(props = {}) {
  return svg([path('M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8', props)])
}

/**
 * A target with four ticks: "put the cursor on this file".
 *
 * The locate button used to carry a Unicode character that renders as a
 * tiny black blob in most fonts and tells the reader nothing. A crosshair
 * says "aim here" in every script.
 */
export function IconLocate(props = {}) {
  return svg([
    React.createElement('circle', { key: 'a', cx: 8, cy: 8, r: 3.1, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35 }),
    path('M8 1.5v2.4', { key: 'b' }),
    path('M8 12.1v2.4', { key: 'c' }),
    path('M1.5 8h2.4', { key: 'd' }),
    path('M12.1 8h2.4', { key: 'e' }),
  ], props)
}

/** A sheet of paper with a folded corner. */
export function IconFile(props = {}) {
  return svg([
    path('M4 2.4h5l3 3v8.2H4z', { key: 'a' }),
    path('M9 2.4v3h3', { key: 'b' }),
  ], props)
}

/** A folder. */
export function IconFolder(props = {}) {
  return svg([path('M1.7 4.1h4.2l1.3 1.6h7.1v6.9H1.7z', { key: 'a' })], props)
}

/** A sheet of paper with a plus: "new file". */
export function IconFilePlus(props = {}) {
  return svg([
    path('M3.6 2.2h4.6l2.8 2.8v5.1', { key: 'a' }),
    path('M8.2 2.2V5h2.8', { key: 'b' }),
    path('M11.2 10.4v4.2', { key: 'c' }),
    path('M9.1 12.5h4.2', { key: 'd' }),
  ], props)
}

/** A folder with a plus: "new directory". */
export function IconFolderPlus(props = {}) {
  return svg([
    path('M1.7 4.1h4.2l1.3 1.6h6.1v3.1', { key: 'a' }),
    path('M1.7 4.1v7.5h5.6', { key: 'b' }),
    path('M11.2 10.4v4.2', { key: 'c' }),
    path('M9.1 12.5h4.2', { key: 'd' }),
  ], props)
}

/**
 * The "hide every tool window" glyph: a column of panels with the last one
 * folded away.
 */
export function IconCollapseAll(props = {}) {
  return svg([
    React.createElement('rect', { key: 'a', x: 2, y: 2.4, width: 12, height: 11.2, rx: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35 }),
    path('M2 6.1h12', { key: 'b' }),
    path('M6 9.4h8', { key: 'c' }),
  ], props)
}

/**
 * The "fold every folder" glyph: a folder with a chevron that points up.
 *
 * The tree of the Project window is the thing that is folded, so the glyph
 * shows a folder - not a panel, and not the chevron of a disclosure arrow
 * (which would read as "expand"). The chevron points UP because the folders
 * of the tree fold upwards into their parent.
 */
export function IconCollapseTree(props = {}) {
  return svg([
    path('M1.9 12.4V4.2h4.2l1.3 1.8h6.7v6.4z', { key: 'a' }),
    path('M5.6 10.6L8 8.2l2.4 2.4', { key: 'b' }),
  ], props)
}

export function IconPlus(props = {}) {
  return svg([path('M8 3v10M3 8h10', props)])
}

export function IconChevron(props = {}) {
  const down = props.down === true
  return svg([path(down ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4', props)], { style: { transform: down ? 'none' : 'none' } })
}

export function IconFit(props = {}) {
  return svg([path('M2 8h12M2 8l3-3M2 8l3 3M14 8l-3-3M14 8l-3 3', props)])
}

export function IconSearch(props = {}) {
  return svg([
    React.createElement('circle', { key: 'a', cx: 7, cy: 7, r: 4.2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35 }),
    path('M10.1 10.1l3.1 3.1', { key: 'b' }),
  ], props)
}

/** A cog: eight flat-topped teeth around a ring. The previous glyph was a
 *  circle with eight spokes, which reads as a sun/brightness mark, not as the
 *  settings gear the toolbar expects. */
export function IconGear(props = {}) {
  return svg([
    path('M6.52 3.17L6.84 1.76L9.16 1.76L9.48 3.17L10.37 3.54L11.6 2.77L13.23 4.4L12.46 5.63L12.83 6.52L14.24 6.84L14.24 9.16L12.83 9.48L12.46 10.37L13.23 11.6L11.6 13.23L10.37 12.46L9.48 12.83L9.16 14.24L6.84 14.24L6.52 12.83L5.63 12.46L4.4 13.23L2.77 11.6L3.54 10.37L3.17 9.48L1.76 9.16L1.76 6.84L3.17 6.52L3.54 5.63L2.77 4.4L4.4 2.77L5.63 3.54Z', { key: 'a' }),
    React.createElement('circle', { key: 'b', cx: 8, cy: 8, r: 2.15, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35 }),
  ], props)
}

export function IconCopy(props = {}) {
  return svg([
    React.createElement('rect', { key: 'a', x: 5.4, y: 5.4, width: 8.2, height: 8.2, rx: 1.3, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M10.6 5.2V3.8c0-.7-.6-1.3-1.3-1.3H3.8c-.7 0-1.3.6-1.3 1.3v5.5c0 .7.6 1.3 1.3 1.3h1.4', { key: 'b' }),
  ], props)
}

export function IconExternal(props = {}) {
  return svg([
    path('M9 2.6h4.4v4.4', { key: 'a' }),
    path('M13.2 2.8L8 8', { key: 'b' }),
    path('M11.6 9.4v3.2c0 .5-.4.9-.9.9H3.5c-.5 0-.9-.4-.9-.9V5.4c0-.5.4-.9.9-.9h3.2', { key: 'c' }),
  ], props)
}

export function IconPin(props = {}) {
  return svg([
    React.createElement('circle', { key: 'a', cx: 8, cy: 8, r: 2.2, fill: 'currentColor' }),
  ], props)
}

export function IconWarning(props = {}) {
  return svg([
    path('M8 2.2l6 11.2H2z', { key: 'a' }),
    path('M8 6.4v3.1', { key: 'b' }),
    React.createElement('circle', { key: 'c', cx: 8, cy: 11.6, r: 0.7, fill: 'currentColor', stroke: 'none' }),
  ], props)
}

export function IconCheck(props = {}) {
  return svg([path('M2.8 8.4l3.2 3.2 7.2-7.4', props)])
}

export function IconMore(props = {}) {
  return svg([
    React.createElement('circle', { key: 'a', cx: 3.4, cy: 8, r: 1.15, fill: 'currentColor', stroke: 'none' }),
    React.createElement('circle', { key: 'b', cx: 8, cy: 8, r: 1.15, fill: 'currentColor', stroke: 'none' }),
    React.createElement('circle', { key: 'c', cx: 12.6, cy: 8, r: 1.15, fill: 'currentColor', stroke: 'none' }),
  ], props)
}

export function IconBranch(props = {}) {
  return svg([
    React.createElement('circle', { key: 'a', cx: 4.6, cy: 3.4, r: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    React.createElement('circle', { key: 'b', cx: 4.6, cy: 12.6, r: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    React.createElement('circle', { key: 'c', cx: 11.4, cy: 6.2, r: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M4.6 4.8v6.4', { key: 'd' }),
    path('M4.6 8.4c0-2.4 1.4-3.6 3.4-3.6h2.2', { key: 'e' }),
  ], props)
}

/**
 * The harness's own file-type artwork.
 *
 * `@deepseek-ai/dsh-client-ui-primitives` ships `FileTypeIcon`: the brand
 * marks (React, Java, TypeScript, C, C++, …) that the DSH file explorer and
 * `dsh-better-sidebar` draw in front of a file, plus a category-coloured
 * sheet for everything the brands do not claim. Reusing it keeps the
 * workbench on the host's `--dsw-*` palette, so the tree follows the skin
 * instead of carrying a second, hard-coded colour set.
 *
 * The host draws ONE folder glyph — whether a directory is expanded is carried
 * by the row's chevron, exactly like `dsh-better-sidebar`. `kind: 'folder'`
 * asks for it outright; a file is classified from its path.
 *
 * @param {object} props the host's own props: `path` or `kind`, plus `size`
 * @returns {React.ReactElement} the host glyph, or a neutral local fallback
 */
export function FileTypeIcon(props = {}) {
  const { path, kind, size = 16 } = props
  const primitives = useHostPrimitives()
  const HostIcon = primitives?.FileTypeIcon ?? null
  if (HostIcon !== null) {
    const className = typeof props.className === 'string' && props.className !== ''
      ? `iwb-file-icon ${props.className}`
      : 'iwb-file-icon'
    // The host reads `path` with the `in` operator, so a present-but-empty
    // path would classify `undefined` and throw. Send exactly one of the two,
    // and only when it can actually classify something.
    if (typeof kind === 'string' && kind !== '') {
      return React.createElement(HostIcon, { kind, size, className })
    }
    if (typeof path === 'string' && path !== '') {
      return React.createElement(HostIcon, { path, size, className })
    }
  }
  return React.createElement(FallbackFileGlyph, { kind, size })
}

/**
 * The neutral glyphs used when the host primitives are unreachable.
 *
 * They ride `currentColor`, so they follow the row's own colour instead of
 * inventing a palette the host does not know about.
 *
 * @param {object} props `kind` and the square edge in px
 * @returns {React.ReactElement} the fallback glyph
 */
function FallbackFileGlyph({ kind, size }) {
  const common = {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.3,
    strokeLinejoin: 'round',
    'aria-hidden': true,
    className: 'iwb-file-icon',
  }
  return kind === 'folder'
    ? React.createElement('svg', common,
      React.createElement('path', { key: 'a', d: 'M1.7 4.1h4.2l1.2 1.5h7.2v7.1H1.7z' }))
    : React.createElement('svg', common,
      React.createElement('path', { key: 'a', d: 'M4 2.4h5l3 3v8.2H4z' }),
      React.createElement('path', { key: 'b', d: 'M9 2.4v3h3' }))
}

export function IconLock(props = {}) {
  return svg([
    React.createElement('rect', { key: 'body', x: 3.2, y: 7.2, width: 9.6, height: 6.4, rx: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M5.4 7V5.6a2.6 2.6 0 0 1 5.2 0V7', { key: 'shackle' }),
    React.createElement('circle', { key: 'dot', cx: 8, cy: 10.4, r: 0.9, fill: 'currentColor' }),
  ], props)
}

export function IconEdit(props = {}) {
  return svg([
    path('M3.2 12.8l.7-3 7.3-7.3 2.3 2.3-7.3 7.3z', { key: 'pencil' }),
    path('M9.9 3.8l2.3 2.3', { key: 'tip' }),
    path('M3.2 12.8l3 -.7', { key: 'cut' }),
  ], props)
}

export function IconSave(props = {}) {
  return svg([
    path('M2.8 2.8h9.1l1.3 1.3v9.1H2.8z', { key: 'body' }),
    path('M5 2.8v3.6h5.2V2.8', { key: 'top' }),
    React.createElement('rect', { key: 'label', x: 5, y: 9.2, width: 6, height: 3.8, rx: 0.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.1 }),
  ], props)
}

export function IconEye(props = {}) {
  return svg([
    path('M1.6 8s2.3-4.4 6.4-4.4S14.4 8 14.4 8s-2.3 4.4-6.4 4.4S1.6 8 1.6 8z', { key: 'eye' }),
    React.createElement('circle', { key: 'pupil', cx: 8, cy: 8, r: 2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
  ], props)
}

export function IconCode(props = {}) {
  return svg([
    path('M5.6 4.4L2 8l3.6 3.6', { key: 'left' }),
    path('M10.4 4.4L14 8l-3.6 3.6', { key: 'right' }),
    path('M9.2 2.8l-2.4 10.4', { key: 'slash' }),
  ], props)
}

export function IconOutline(props = {}) {
  return svg([
    path('M2.6 3.6h2M6.2 3.6h7.2', { key: 'h1' }),
    path('M2.6 7h2M6.2 7h5.4', { key: 'h2' }),
    path('M2.6 10.4h2M6.2 10.4h6.6', { key: 'h3' }),
    path('M2.6 13.4h2M6.2 13.4h4.2', { key: 'h4' }),
  ], props)
}

export function IconRestore(props = {}) {
  return svg([
    path('M2.8 8a5.2 5.2 0 1 0 1.6-3.8', { key: 'arc' }),
    path('M2.6 2.6v3.2h3.2', { key: 'arrow' }),
  ], props)
}

/** DSH's sidebar-browser guide glyph: a globe. */
export function IconGlobe(props = {}) {
  return svg([
    React.createElement('circle', { key: 'c', cx: 8, cy: 8, r: 6.2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35 }),
    path('M1.8 8h12.4M8 1.8c2.4 2 2.4 10.4 0 12.4M8 1.8c-2.4 2-2.4 10.4 0 12.4', { key: 'g' }),
  ], props)
}

/** Google Chrome mark (Simple Icons path) for "open in default browser". */
export function IconChrome(props = {}) {
  return React.createElement('svg', {
    xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 24 24', width: 16, height: 16,
    'aria-hidden': true, ...props,
  }, React.createElement('path', {
    fill: 'currentColor',
    d: 'M12 0C8.21 0 4.831 1.757 2.632 4.501l3.953 6.848A5.454 5.454 0 0 1 12 6.545h10.691A12 12 0 0 0 12 0zM1.931 5.47A11.943 11.943 0 0 0 0 12c0 6.012 4.42 10.991 10.189 11.864l3.953-6.847a5.45 5.45 0 0 1-6.865-2.29zm13.342 2.166a5.446 5.446 0 0 1 1.45 7.09l.002.001h-.002l-5.344 9.257c.206.01.413.016.621.016 6.627 0 12-5.373 12-12 0-1.54-.29-3.011-.818-4.364zM12 16.364a4.364 4.364 0 1 1 0-8.728 4.364 4.364 0 0 1 0 8.728z',
  }))
}

/** Stripe icon switch used by the left rail. */
export function StripeIcon(props = {}) {
  const size = props.size ?? 20
  const common = { width: size, height: size }
  switch (props.tool) {
    case 'project': return React.createElement(IconProject, common)
    case 'commit': return React.createElement(IconCommit, common)
    case 'git': return React.createElement(IconGit, common)
    case 'terminal': return React.createElement(IconTerminal, common)
    default: return React.createElement(IconProject, common)
  }
}

export function IconArrowLeft(props = {}) {
  return svg([
    path('M10 3.6L5.6 8l4.4 4.4', { key: 'a' }),
    path('M6 8h7.2', { key: 'b' }),
  ], props)
}

export function IconArrowRight(props = {}) {
  return svg([
    path('M6 3.6L10.4 8 6 12.4', { key: 'a' }),
    path('M2.8 8H10', { key: 'b' }),
  ], props)
}

export function IconSplit(props = {}) {
  return svg([
    React.createElement('rect', { key: 'r', x: 2.2, y: 2.6, width: 11.6, height: 10.8, rx: 1.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M8 2.8v10.4', { key: 'm' }),
  ], props)
}

export function IconReplace(props = {}) {
  return svg([
    path('M3 5.2h7.6', { key: 'a' }),
    path('M8.4 3l2.4 2.2-2.4 2.2', { key: 'b' }),
    path('M13 10.8H5.4', { key: 'c' }),
    path('M7.6 8.6L5.2 10.8 7.6 13', { key: 'd' }),
  ], props)
}

export function IconSparkles(props = {}) {
  return svg([
    path('M8 2.2l1.2 3.4 3.4 1.2-3.4 1.2L8 11.4 6.8 8 3.4 6.8 6.8 5.6z', { key: 'main' }),
    path('M12.6 10.8l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5z', { key: 'sub' }),
  ], props)
}

export function IconGitPull(props = {}) {
  return svg([
    path('M5 3v7.6', { key: 'a' }),
    path('M2.8 8.4L5 10.8l2.2-2.4', { key: 'b' }),
    React.createElement('circle', { key: 'c', cx: 11.2, cy: 4.4, r: 1.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M11.2 6v6.4', { key: 'd' }),
  ], props)
}

export function IconStash(props = {}) {
  return svg([
    React.createElement('rect', { key: 'top', x: 2.2, y: 2.8, width: 11.6, height: 3, rx: 0.9, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M3.2 5.8v6.4c0 .6.5 1.1 1.1 1.1h7.4c.6 0 1.1-.5 1.1-1.1V5.8', { key: 'box' }),
    path('M6.4 9h3.2', { key: 'slot' }),
  ], props)
}

export function IconFilter(props = {}) {
  return svg([
    path('M2.4 3.4h11.2L9.4 8.2v4.4l-2.8 1V8.2z', { key: 'f' }),
  ], props)
}

export function IconFolderTree(props = {}) {
  return svg([
    path('M2.2 3.2h3.4l1 1.2h4.2v3H2.2z', { key: 'top' }),
    path('M4.2 7.6v4.6h3', { key: 'branch' }),
    React.createElement('rect', { key: 'leaf', x: 7.2, y: 10.2, width: 6.4, height: 3.4, rx: 0.8, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
  ], props)
}

export function IconSliders(props = {}) {
  return svg([
    path('M2.4 4.4h11.2M2.4 8h11.2M2.4 11.6h11.2', { key: 'lines' }),
    React.createElement('circle', { key: 'c1', cx: 5.6, cy: 4.4, r: 1.4, fill: 'var(--iwb-bg, currentColor)', stroke: 'currentColor', strokeWidth: 1.3 }),
    React.createElement('circle', { key: 'c2', cx: 10.6, cy: 8, r: 1.4, fill: 'var(--iwb-bg, currentColor)', stroke: 'currentColor', strokeWidth: 1.3 }),
    React.createElement('circle', { key: 'c3', cx: 6.8, cy: 11.6, r: 1.4, fill: 'var(--iwb-bg, currentColor)', stroke: 'currentColor', strokeWidth: 1.3 }),
  ], props)
}

export function IconKeyboard(props = {}) {
  return svg([
    React.createElement('rect', { key: 'box', x: 1.8, y: 3.6, width: 12.4, height: 8.8, rx: 1.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
    path('M4.2 6.4h1.2M7.4 6.4h1.2M10.6 6.4h1.2M4.2 9.4h7.6', { key: 'keys' }),
  ], props)
}

export function IconTrash(props = {}) {
  return svg([
    path('M2.8 4.4h10.4', { key: 'lid' }),
    path('M6 4.4V3c0-.4.4-.8.8-.8h2.4c.4 0 .8.4.8.8v1.4', { key: 'handle' }),
    path('M4.2 4.4l.6 8.4c0 .6.5 1 1.1 1h4.2c.6 0 1-.4 1.1-1l.6-8.4', { key: 'can' }),
  ], props)
}

export function IconCommand(props = {}) {
  return svg([
    path('M5.2 5.2V3.8a1.6 1.6 0 1 0-1.6 1.6h8.8a1.6 1.6 0 1 0-1.6-1.6v8.4a1.6 1.6 0 1 0 1.6-1.6H3.6a1.6 1.6 0 1 0 1.6 1.6V5.2z', { key: 'cmd' }),
  ], props)
}
