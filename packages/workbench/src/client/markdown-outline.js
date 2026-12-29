/**
 * Markdown outline extraction (pure): ATX headings outside fenced code,
 * GitHub-ish slugs with duplicate suffixes. Kept free of React so both the
 * preview and the unit tests can use it.
 */

/** Strip inline markdown decorations for outline labels. */
export function plainHeadingText(text) {
  return String(text)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\*([^*]*)\*/g, '$1')
    .replace(/~~([^~]*)~~/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
}

/** GitHub-ish slug; duplicates get -1, -2, … */
export function slugifyHeading(text, used = new Map()) {
  const base = plainHeadingText(text)
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=[\]{};:'",.<>/?\\|]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section'
  const count = used.get(base) ?? 0
  used.set(base, count + 1)
  return count === 0 ? base : `${base}-${count}`
}

/**
 * Extract the document outline with 1-based source line numbers for split-view
 * scroll synchronization, leaving `extractHeadings` return shape untouched.
 * @param {string} markdown source text
 * @returns {Array<{ line: number, level: number, text: string, slug: string }>}
 */
export function extractHeadingLines(markdown) {
  const headings = []
  const used = new Map()
  let fence = null
  const lines = String(markdown ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\s+$/, '')
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      if (fenceMatch !== null && fenceMatch[1].startsWith(fence)) fence = null
      continue
    }
    if (fenceMatch !== null) {
      fence = fenceMatch[1]
      continue
    }
    const match = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (match === null) continue
    const text = plainHeadingText(match[2])
    if (text === '') continue
    headings.push({ line: i + 1, level: match[1].length, text, slug: slugifyHeading(text, used) })
  }
  return headings
}

/**
 * Piecewise-linear scroll position interpolation across monotonic anchor pairs
 * `Array<[srcOffset, dstOffset]>`, clamped cleanly to `[0, dstMax]`.
 *
 * @param {number} srcTop
 * @param {number} srcMax
 * @param {number} dstMax
 * @param {Array<[number, number]>} [anchors]
 * @returns {number}
 */
export function interpolateScrollAnchors(srcTop, srcMax, dstMax, anchors = []) {
  if (!(srcMax > 0) || !(dstMax > 0)) return 0
  if (srcTop <= 1) return 0
  if (srcTop >= srcMax - 1) return dstMax
  const points = [[0, 0]]
  for (const pair of anchors) {
    if (!Array.isArray(pair) || pair.length < 2) continue
    const s = Math.max(0, Math.min(srcMax, Number(pair[0])))
    const d = Math.max(0, Math.min(dstMax, Number(pair[1])))
    if (!Number.isFinite(s) || !Number.isFinite(d)) continue
    const prev = points[points.length - 1]
    if (s > prev[0] + 0.5 && d >= prev[1]) {
      points.push([s, d])
    }
  }
  const last = points[points.length - 1]
  if (srcMax > last[0] + 0.5) {
    points.push([srcMax, dstMax])
  } else {
    points[points.length - 1] = [srcMax, dstMax]
  }
  for (let i = 1; i < points.length; i += 1) {
    const [s0, d0] = points[i - 1]
    const [s1, d1] = points[i]
    if (srcTop <= s1 || i === points.length - 1) {
      const span = s1 - s0
      const ratio = span > 0 ? (srcTop - s0) / span : 0
      return Math.max(0, Math.min(dstMax, d0 + ratio * (d1 - d0)))
    }
  }
  return Math.max(0, Math.min(dstMax, (srcTop / srcMax) * dstMax))
}

/**
 * Extract the document outline (ATX headings outside fenced code).
 * @param {string} markdown source text
 * @returns {Array<{ level: number, text: string, slug: string }>}
 */
export function extractHeadings(markdown) {
  return extractHeadingLines(markdown).map(({ level, text, slug }) => ({ level, text, slug }))
}
