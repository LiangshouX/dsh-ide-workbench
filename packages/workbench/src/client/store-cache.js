/**
 * The resident workspace stores, ordered least recently used first.
 *
 * One store holds the whole file tree, the tab list and the git snapshot of
 * its workspace, so keeping one per visited workspace grows the memory
 * without bound. Only the most recent workspaces stay resident; an older one
 * is deactivated and dropped. Its persisted state (expanded folders, open
 * tabs, dock geometry) survives, so re-entering the workspace restores it.
 *
 * A workspace whose Session is still mounted keeps its store: the mounted
 * body would lose its in-memory state when the store disappears.
 */
export class StoreCache {
  /**
   * @param {{
   *   limit?: number,
   *   isMounted?: (sessionId: string) => boolean,
   *   onResize?: (size: number) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 3
    this.isMounted = typeof options.isMounted === 'function' ? options.isMounted : () => false
    this.onResize = typeof options.onResize === 'function' ? options.onResize : null
    /** workspace key -> store, in least-recently-used order. */
    this.stores = new Map()
    /** workspace key -> the Sessions that share that store. */
    this.sessions = new Map()
  }

  /** How many stores are resident. */
  get size() {
    return this.stores.size
  }

  /** The store of one workspace key, moved to the most recent slot. */
  get(key) {
    const store = this.stores.get(key)
    if (store === undefined) return undefined
    this.stores.delete(key)
    this.stores.set(key, store)
    return store
  }

  /**
   * Remember that one Session uses the store of one workspace key.
   * A workspace can be shared by several Sessions; every one of them must be
   * known before the store may be evicted.
   * @param {string} key workspace key
   * @param {string} sessionId the Session that uses the store
   */
  claim(key, sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const sessions = this.sessions.get(key)
    if (sessions === undefined) this.sessions.set(key, new Set([sessionId]))
    else sessions.add(sessionId)
  }

  /**
   * Remember the store of one workspace key and the Session that uses it.
   * @param {string} key workspace key
   * @param {any} store the workspace store
   * @param {string} sessionId the Session that uses it
   * @param {{ evict?: boolean }} [options] `evict: false` keeps the cache as
   *   it is; the caller evicts later (outside a render).
   */
  set(key, store, sessionId, options = {}) {
    this.stores.delete(key)
    this.stores.set(key, store)
    this.claim(key, sessionId)
    if (options.evict !== false) this.evict()
    this.onResize?.(this.stores.size)
    return store
  }

  /**
   * Drop the least recently used stores until the cache fits its limit.
   *
   * A workspace that still has a mounted Session keeps its store, and so does
   * a store with unsaved edits: the persisted workspace state does not carry
   * the draft, so evicting it would lose the content silently (PRD-v4 review
   * R1).
   */
  evict() {
    if (this.stores.size <= this.limit) return
    for (const [key, store] of [...this.stores]) {
      if (this.stores.size <= this.limit) break
      const sessions = this.sessions.get(key)
      const alive = sessions !== undefined && [...sessions].some(id => this.isMounted(id))
      if (alive) continue
      const tabs = store?.state?.tabs ?? []
      if (tabs.some(tab => tab.dirty === true)) continue
      if (typeof store.dispose === 'function') store.dispose()
      else store.deactivate()
      this.stores.delete(key)
      this.sessions.delete(key)
    }
    this.onResize?.(this.stores.size)
  }

  /** Deactivate and drop every store (plugin teardown). */
  clear() {
    for (const store of this.stores.values()) {
      if (typeof store.dispose === 'function') store.dispose()
      else store.deactivate()
    }
    this.stores.clear()
    this.sessions.clear()
    this.onResize?.(0)
  }
}
