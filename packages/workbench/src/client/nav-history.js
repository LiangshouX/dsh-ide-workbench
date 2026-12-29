/**
 * Cross-file & cross-jump navigation history stack (`Alt+Left` / `Alt+Right`)
 * plus `.svg` dual-mode preview helpers.
 */

const MAX_HISTORY = 60
const NEARBY_LINE_DELTA = 8

export function isSvgPath(path) {
  return typeof path === 'string' && /\.svg$/i.test(path)
}

/**
 * Build a live preview `src` for an `.svg` file: uses the Host `dataUrl` when
 * unmodified, or encodes the live XML draft directly when edited in CodeMirror.
 * @param {object} payload
 * @param {string} liveText
 * @param {boolean} dirty
 * @returns {string}
 */
export function svgPreviewSrc(payload, liveText, dirty) {
  if (!dirty && typeof payload?.dataUrl === 'string' && payload.dataUrl !== '') {
    return payload.dataUrl
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(String(liveText ?? ''))}`
}

export class NavigationHistory {
  constructor(limit = MAX_HISTORY) {
    this.limit = Number.isInteger(limit) && limit > 2 ? limit : MAX_HISTORY
    /** @type {Array<{ path: string, line: number, column: number }>} */
    this.entries = []
    this.index = -1
    this.navigating = false
  }

  get canBack() {
    return this.index > 0
  }

  get canForward() {
    return this.index >= 0 && this.index < this.entries.length - 1
  }

  /**
   * Record a navigation target (`openFile`, `activateTab`, search hit jump, or
   * significant line jump > 8 lines). Ignored while replaying `back`/`forward`.
   * @param {{ path: string, line?: number|null, column?: number|null }} target
   * @param {{ coalesceNearby?: boolean }} [options]
   * @returns {boolean} true when `canBack` / `canForward` changed or entry pushed
   */
  record(target, options = {}) {
    if (this.navigating) return false
    const path = typeof target?.path === 'string' ? target.path : ''
    if (path === '') return false
    const line = Number.isInteger(target?.line) && target.line > 0 ? target.line : 1
    const column = Number.isInteger(target?.column) && target.column > 0 ? target.column : 1

    const current = this.index >= 0 ? this.entries[this.index] : null
    if (current !== null && current.path === path) {
      if (current.line === line && current.column === column) return false
      if (options.coalesceNearby !== false && Math.abs(current.line - line) <= NEARBY_LINE_DELTA) {
        this.entries[this.index] = { path, line, column }
        return false
      }
    }

    if (this.index < this.entries.length - 1) {
      this.entries = this.entries.slice(0, this.index + 1)
    }
    this.entries.push({ path, line, column })
    while (this.entries.length > this.limit) {
      this.entries.shift()
    }
    this.index = this.entries.length - 1
    return true
  }

  /** Move one step back and return the target `{ path, line, column }`, or `null`. */
  back() {
    if (!this.canBack) return null
    this.index -= 1
    return this.entries[this.index] ?? null
  }

  /** Move one step forward and return the target `{ path, line, column }`, or `null`. */
  forward() {
    if (!this.canForward) return null
    this.index += 1
    return this.entries[this.index] ?? null
  }

  /** Drop entries whose paths were deleted or closed on project switch. */
  clear() {
    this.entries = []
    this.index = -1
    this.navigating = false
  }
}
