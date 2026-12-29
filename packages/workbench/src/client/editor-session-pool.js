/**
 * Bounded LRU pool of per-tab CodeMirror editor states (undo history, selection,
 * code-folding decorations, scroll offsets) and PDF reading positions.
 */
export class EditorSessionPool {
  /**
   * @param {number} [limit] maximum number of cached editor snapshots
   */
  constructor(limit = 20) {
    this.limit = Number.isInteger(limit) && limit > 0 ? limit : 20
    this.sessions = new Map()
    this.pdfPages = new Map()
  }

  /**
   * Read a cached CodeMirror session snapshot for `key` if it matches the
   * current `resetToken`, `readOnly` mode, and `path`.
   * @param {string} key
   * @param {{ resetToken?: number, readOnly?: boolean, path?: string }} [meta]
   */
  get(key, meta = {}) {
    const found = this.sessions.get(key)
    if (found === undefined) return null
    if (meta.resetToken !== undefined && found.resetToken !== meta.resetToken) return null
    if (meta.readOnly !== undefined && found.readOnly !== meta.readOnly) return null
    if (meta.path !== undefined && found.path !== meta.path) return null
    this.sessions.delete(key)
    this.sessions.set(key, found)
    return found
  }

  /**
   * Save a CodeMirror session snapshot into the bounded LRU pool.
   * @param {string} key
   * @param {object} snapshot
   */
  save(key, snapshot) {
    if (typeof key !== 'string' || key === '' || snapshot == null) return
    this.sessions.delete(key)
    this.sessions.set(key, snapshot)
    while (this.sessions.size > this.limit) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
  }

  /**
   * Drop cached editor/PDF session snapshots for one closed tab id.
   * @param {string} tabId
   */
  dropTab(tabId) {
    if (typeof tabId !== 'string' || tabId === '') return
    this.sessions.delete(`${tabId}:edit`)
    this.sessions.delete(`${tabId}:readonly`)
    this.pdfPages.delete(tabId)
  }

  /**
   * @param {string} tabId
   * @returns {number}
   */
  getPdfPage(tabId) {
    return this.pdfPages.get(tabId) ?? 1
  }

  /**
   * @param {string} tabId
   * @param {number} page
   */
  savePdfPage(tabId, page) {
    if (typeof tabId !== 'string' || tabId === '' || !Number.isFinite(page) || page < 1) return
    this.pdfPages.set(tabId, Math.trunc(page))
  }

  /** Drop all cached editor and PDF sessions (e.g. on project switch or store teardown). */
  clear() {
    this.sessions.clear()
    this.pdfPages.clear()
  }
}
