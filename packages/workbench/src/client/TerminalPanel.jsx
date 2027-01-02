/**
 * Terminal tool window: real PTY sessions over a package WebSocket, rendered
 * with xterm.js. One socket == one session; closing the tab terminates it.
 *
 * The terminal follows the theme of the host (Issue #3 / R9). xterm paints on
 * its own canvas, so a CSS variable never reaches the screen: the palette is
 * built in JS and pushed into the live instance when the host switches
 * between its light and its dark theme. The switch only repaints the canvas -
 * the instance, the socket, the session and the scrollback stay untouched.
 */
import React, { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { call as hostCall, wsUrl } from './api.js'
import {
  IconClose, IconFolder, IconPlus, IconRefresh,
  IconSearch, IconSparkles, IconSplit, IconTerminal,
} from './icons.jsx'
import { ChevronDown, ChevronRight } from './ui.jsx'
import { dirName } from './util.js'
import { shallowEqual, useStoreSlice } from './hooks.js'

/**
 * The number of lines the terminal keeps in its scrollback.
 *
 * xterm keeps 1000 lines by default, and a session that prints a lot
 * (a build, a `cat`) pushes the rest out of the buffer - but the buffer
 * itself grows until the renderer is out of memory. The scrollback is
 * therefore bounded on purpose (PRD-v8 TERM-04).
 */
export const TERMINAL_SCROLLBACK = 5000

/**
 * The notice the terminal prints when the host stopped forwarding output.
 *
 * The host caps the output of a session and says so once (PRD-v8 TERM-03):
 * a terminal that simply went quiet would look like a shell that had died.
 *
 * @param {{ bytes?: number, limit?: number }} frame the frame of the host
 * @returns {string} the line to write into the terminal
 */
export function truncatedNotice(frame) {
  const limit = Number(frame?.limit)
  const size = Number.isFinite(limit) && limit > 0
    ? (limit >= 1024 * 1024 ? `${Math.round(limit / (1024 * 1024))} MiB` : `${Math.trunc(limit)} B`)
    : 'the cap'
  return `\r\n\x1b[93m[output truncated after ${size}]\x1b[0m\r\n`
}

/**
 * One guard against a repeated truncation notice.
 *
 * The host sends the frame once, but a socket that reconnects may deliver it
 * again, and a notice that appears twice is a lie about the output.
 *
 * @returns {(frame: { bytes?: number, limit?: number }) => string|null} the notice, or null when it was already printed
 */
export function createTruncationNotice() {
  let printed = false
  return (frame) => {
    if (printed) return null
    printed = true
    return truncatedNotice(frame)
  }
}

/* ── the liveness of the terminal socket ───────────────────────────────────
   The green dot of a tab used to mean only "this WebSocket is OPEN": a
   half-open socket still looks open, `send()` silently drops what it cannot
   deliver, and a connection the browser noticed was closed never came back.
   The connection below owns the socket of one session for its whole life:

   - it pings the host every 10 s on the application layer (the browser
     WebSocket API does not expose protocol pongs) and treats 25 s without
     any frame as a dead connection;
   - a close that was not the shell exiting reconnects with the same
     clientId (0.5 → 1 → 2 → 4 → 8 → 8 s, six attempts), so the host
     reattaches the same PTY and replays its output;
   - input typed while the socket is away goes into a small bounded buffer
     and is flushed on `ready` instead of being dropped;
   - `open` is `connecting`; only the host's `ready` makes it `running`;
     `input-stalled` makes it `degraded`. */

export const TERMINAL_HEARTBEAT_MS = 10_000
export const TERMINAL_DEAD_MS = 25_000
export const TERMINAL_CONNECT_TIMEOUT_MS = 10_000
export const TERMINAL_RECONNECT_DELAYS = Object.freeze([500, 1000, 2000, 4000, 8000, 8000])
export const TERMINAL_INPUT_BUFFER_BYTES = 4096
const SOCKET_OPEN = 1
const SOCKET_CONNECTING = 0

let utf8Encoder = null
function utf8ByteLength(text) {
  if (typeof TextEncoder !== 'undefined') {
    if (utf8Encoder === null) utf8Encoder = new TextEncoder()
    return utf8Encoder.encode(text).length
  }
  return text.length * 3
}

/**
 * Wrap one line of terminal advice in the dim grey of the process notices.
 * @param {string} text the message
 * @returns {string} the ANSI line for `terminal.write`
 */
export function formatTerminalNotice(text) {
  return `\r\n\x1b[90m${text}\x1b[0m\r\n`
}

/**
 * The clientId of one terminal session, scoped to the page instance.
 *
 * The `instanceId` belongs to the store: a refreshed page has a new store and
 * therefore a new id, so it can never attach to a PTY a previous page left
 * behind (cwd/shell ignored, possibly stuck). Within one store - including
 * across DSH Session switches, which keep the store - the id is stable and
 * the persistent PTY is reused.
 *
 * @param {string} root workspace root
 * @param {string} instanceId store instance id
 * @param {string} key session key
 * @returns {string} the clientId
 */
export function terminalClientId(root, instanceId, key) {
  return `${root}::${instanceId}::${key}`
}

/**
 * The class of the status dot of a terminal tab.
 * @param {string} status the session status
 * @returns {string} the className
 */
export function terminalDotClass(status) {
  if (status === 'running') return 'iwb-term-dot'
  if (status === 'reconnecting' || status === 'degraded' || status === 'connecting') return 'iwb-term-dot iwb-reconnecting'
  return 'iwb-term-dot iwb-exited'
}

const DEFAULT_STALLED_MESSAGE = 'Input is not being accepted right now. If a foreground program is still running, you can wait; if it does not recover, choose Restart Terminal in the terminal toolbar.'
const DEFAULT_DROPPED_MESSAGE = 'Reconnect buffer is full; some input was dropped.'
const DEFAULT_FAILED_MESSAGE = 'The terminal could not reconnect. Choose Reconnect to try again.'

/**
 * Create the connection controller of one terminal session.
 *
 * @param {object} options
 * @param {() => string} options.createUrl builds the base WebSocket URL (since/session are added per attempt)
 * @param {any} [options.WebSocketImpl] WebSocket constructor (tests pass a fake)
 * @param {(status: string) => void} [options.onStatus] status transitions
 * @param {(frame: object) => void} [options.onFrame] every frame except pong
 * @param {(line: string) => void} [options.onNotice] grey notice lines for the terminal
 * @param {() => void} [options.onOpen] socket opened
 * @param {() => void} [options.onReset] the host asked to clear the terminal before its replay
 * @param {() => Promise<unknown>} [options.terminateRemote] disposes the PTY on the host (Restart terminal)
 * @param {object} [options.messages] localized notice texts
 * @param {typeof setTimeout} [options.setTimeout] timer injection
 * @param {typeof clearTimeout} [options.clearTimeout] timer injection
 * @param {() => number} [options.now] clock injection
 * @param {number} [options.heartbeatMs]
 * @param {number} [options.deadMs]
 * @param {number} [options.connectTimeoutMs]
 * @param {number[]} [options.reconnectDelays]
 * @param {number} [options.inputBufferLimit]
 * @returns {object} the connection
 */
export function createTerminalConnection(options = {}) {
  const WebSocketImpl = options.WebSocketImpl ?? (typeof WebSocket !== 'undefined' ? WebSocket : null)
  const setTimer = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimeout ?? (handle => clearTimeout(handle))
  const now = options.now ?? (() => Date.now())
  const heartbeatMs = options.heartbeatMs ?? TERMINAL_HEARTBEAT_MS
  const deadMs = options.deadMs ?? TERMINAL_DEAD_MS
  const connectTimeoutMs = options.connectTimeoutMs ?? TERMINAL_CONNECT_TIMEOUT_MS
  const reconnectDelays = options.reconnectDelays ?? TERMINAL_RECONNECT_DELAYS
  const inputLimit = options.inputBufferLimit ?? TERMINAL_INPUT_BUFFER_BYTES
  const messages = {
    stalled: options.messages?.stalled ?? DEFAULT_STALLED_MESSAGE,
    dropped: options.messages?.dropped ?? DEFAULT_DROPPED_MESSAGE,
    failed: options.messages?.failed ?? DEFAULT_FAILED_MESSAGE,
  }
  const onStatus = options.onStatus ?? (() => {})
  const onFrame = options.onFrame ?? (() => {})
  const onNotice = options.onNotice ?? (() => {})
  const onOpen = options.onOpen ?? (() => {})
  const onReset = options.onReset ?? (() => {})
  const terminateRemote = typeof options.terminateRemote === 'function' ? options.terminateRemote : null

  let socket = null
  let status = 'starting'
  let disposed = false
  let exitSeen = false
  let restarting = false
  let restartSerial = 0
  let reconnectAttempts = 0
  let connectTimer = null
  let connectDeadlineTimer = null
  let pingTimer = null
  let deadlineTimer = null
  let pendingResize = null
  let stalledNotified = false
  let droppedNotified = false
  let inputQueue = []
  let inputBytes = 0
  /** Output bytes already written to the terminal of this view. */
  let receivedBytes = 0
  /** The PTY session the terminal screen belongs to. */
  let sessionId = ''
  let lastFrameAt = 0
  let oldestUnansweredPingAt = null

  const setStatus = (next) => {
    if (status === next) return
    status = next
    onStatus(next)
  }

  const clearSocketTimers = () => {
    if (pingTimer !== null) { clearTimer(pingTimer); pingTimer = null }
    if (deadlineTimer !== null) { clearTimer(deadlineTimer); deadlineTimer = null }
    if (connectDeadlineTimer !== null) { clearTimer(connectDeadlineTimer); connectDeadlineTimer = null }
  }

  const sendFrame = (frame) => {
    const active = socket
    if (active === null || active.readyState !== SOCKET_OPEN) return false
    try {
      active.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  const flushPendingResize = () => {
    if (pendingResize === null) return
    if (sendFrame({ type: 'resize', cols: pendingResize.cols, rows: pendingResize.rows })) pendingResize = null
  }

  const bufferInput = (data) => {
    const bytes = utf8ByteLength(data)
    if (inputBytes + bytes > inputLimit) {
      if (!droppedNotified) {
        droppedNotified = true
        onNotice(formatTerminalNotice(messages.dropped))
      }
      return
    }
    inputQueue.push(data)
    inputBytes += bytes
  }

  const flushInputQueue = () => {
    if (inputQueue.length === 0) return
    const queued = inputQueue
    inputQueue = []
    inputBytes = 0
    for (let index = 0; index < queued.length; index += 1) {
      if (!sendFrame({ type: 'input', data: queued[index] })) {
        // The connection dropped mid-flush: keep this and the rest queued.
        for (let rest = index; rest < queued.length; rest += 1) bufferInput(queued[rest])
        return
      }
    }
  }

  const sendInput = (data) => {
    if (disposed || typeof data !== 'string' || data === '') return false
    if (!restarting && sendFrame({ type: 'input', data })) return true
    bufferInput(data)
    return false
  }

  const sendResize = (cols, rows) => {
    if (disposed) return
    if (!restarting && sendFrame({ type: 'resize', cols, rows })) {
      pendingResize = null
      return
    }
    pendingResize = { cols, rows }
  }

  const send = (frame) => {
    if (disposed || frame === null || typeof frame !== 'object') return false
    if (frame.type === 'input') return sendInput(frame.data)
    if (frame.type === 'resize') {
      sendResize(frame.cols, frame.rows)
      return true
    }
    return sendFrame(frame)
  }

  const scheduleReconnect = () => {
    if (disposed || exitSeen) return
    if (reconnectAttempts >= reconnectDelays.length) {
      setStatus('failed')
      onNotice(formatTerminalNotice(messages.failed))
      return
    }
    setStatus('reconnecting')
    const delay = reconnectDelays[reconnectAttempts]
    reconnectAttempts += 1
    if (connectTimer !== null) { clearTimer(connectTimer); connectTimer = null }
    connectTimer = setTimer(() => {
      connectTimer = null
      connect()
    }, delay)
  }

  const dropAndReconnect = (active) => {
    if (active !== socket) return
    socket = null
    clearSocketTimers()
    try { active.close() } catch { /* the socket was already closing */ }
    if (disposed || exitSeen) return
    scheduleReconnect()
  }

  const armDeadline = (delayMs = deadMs) => {
    if (deadlineTimer !== null) { clearTimer(deadlineTimer); deadlineTimer = null }
    if (disposed) return
    deadlineTimer = setTimer(() => {
      deadlineTimer = null
      const active = socket
      if (disposed || active === null) return
      const current = now()
      if (current - lastFrameAt < deadMs) {
        armDeadline(Math.max(1, deadMs - (current - lastFrameAt)))
        return
      }
      // A background tab wakes its timers late (and in a burst): the ping
      // and the deadline can fire in the same wakeup. Only a ping that has
      // been outstanding for the entire window, with no frame since, proves
      // the connection is dead.
      if (oldestUnansweredPingAt === null || current - oldestUnansweredPingAt < deadMs) {
        const wait = oldestUnansweredPingAt === null ? deadMs : Math.max(1, deadMs - (current - oldestUnansweredPingAt))
        armDeadline(wait)
        return
      }
      if (lastFrameAt > oldestUnansweredPingAt) {
        armDeadline(deadMs)
        return
      }
      dropAndReconnect(active)
    }, delayMs)
  }

  const sendPing = () => {
    const active = socket
    if (disposed || active === null || active.readyState !== SOCKET_OPEN) return false
    if (!sendFrame({ type: 'ping', t: now() })) return false
    if (oldestUnansweredPingAt === null) oldestUnansweredPingAt = now()
    return true
  }

  const schedulePing = () => {
    if (disposed) return
    pingTimer = setTimer(() => {
      pingTimer = null
      const active = socket
      if (disposed || active === null || active.readyState !== SOCKET_OPEN) return
      if (!sendPing()) {
        dropAndReconnect(active)
        return
      }
      schedulePing()
    }, heartbeatMs)
  }

  const onSocketMessage = (event) => {
    const active = socket
    if (active === null) return
    let frame
    try {
      frame = JSON.parse(typeof event?.data === 'string' ? event.data : String(event?.data ?? ''))
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object') return
    // Any frame - data, pong, warning, anything - proves the link is alive.
    lastFrameAt = now()
    oldestUnansweredPingAt = null
    armDeadline()
    if (frame.type === 'pong') return
    if (frame.type === 'ready') {
      reconnectAttempts = 0
      droppedNotified = false
      const baseOffset = Number(frame.baseOffset)
      if (Number.isFinite(baseOffset) && baseOffset >= 0) receivedBytes = baseOffset
      if (typeof frame.info?.id === 'string' && frame.info.id !== '') sessionId = frame.info.id
      const degraded = frame.degraded === true
      if (!degraded) {
        stalledNotified = false
      } else if (!stalledNotified) {
        // A view remounted onto an already stalled PTY still needs the hint
        // that tells the user to restart the terminal.
        stalledNotified = true
        onNotice(formatTerminalNotice(messages.stalled))
      }
      if (frame.reset === true) onReset()
      setStatus(degraded ? 'degraded' : 'running')
      flushPendingResize()
      flushInputQueue()
      onFrame(frame)
      return
    }
    if (frame.type === 'data') {
      const text = typeof frame.data === 'string' ? frame.data : ''
      receivedBytes += utf8ByteLength(text)
    } else if (frame.type === 'input-stalled') {
      if (!stalledNotified) {
        stalledNotified = true
        onNotice(formatTerminalNotice(messages.stalled))
      }
      setStatus('degraded')
      onFrame(frame)
      return
    } else if (frame.type === 'input-resumed') {
      stalledNotified = false
      if (!exitSeen && !restarting) setStatus('running')
      onFrame(frame)
      return
    } else if (frame.type === 'exit') {
      exitSeen = true
      clearSocketTimers()
      setStatus('exited')
      onFrame(frame)
      return
    } else if (frame.type === 'error') {
      setStatus('failed')
      onFrame(frame)
      return
    }
    // `warning`, `truncated` and other non-fatal frames go to the view,
    // which prints them without touching the status.
    onFrame(frame)
  }

  const connect = () => {
    if (disposed || exitSeen || restarting) return
    if (typeof WebSocketImpl !== 'function') {
      setStatus('failed')
      return
    }
    let href
    try {
      const url = new URL(options.createUrl())
      // Tell the host how much output this screen already has and which PTY
      // it came from: it replays only the suffix (never the same bytes twice).
      url.searchParams.set('since', String(receivedBytes))
      if (sessionId !== '') url.searchParams.set('session', sessionId)
      href = url.href
    } catch {
      if (reconnectAttempts >= reconnectDelays.length) {
        setStatus('failed')
        return
      }
      scheduleReconnect()
      return
    }
    let ws
    try {
      ws = new WebSocketImpl(href)
    } catch {
      if (reconnectAttempts >= reconnectDelays.length) {
        setStatus('failed')
        return
      }
      scheduleReconnect()
      return
    }
    socket = ws
    // A socket stuck in CONNECTING (neither open nor close) must not leave
    // the tab in 'reconnecting' forever.
    if (connectDeadlineTimer !== null) clearTimer(connectDeadlineTimer)
    connectDeadlineTimer = setTimer(() => {
      connectDeadlineTimer = null
      if (socket !== ws || restarting) return
      if (ws.readyState !== SOCKET_CONNECTING) return
      dropAndReconnect(ws)
    }, connectTimeoutMs)
    ws.addEventListener('open', () => {
      if (socket !== ws) return
      if (connectDeadlineTimer !== null) { clearTimer(connectDeadlineTimer); connectDeadlineTimer = null }
      lastFrameAt = now()
      oldestUnansweredPingAt = null
      setStatus('connecting')
      armDeadline()
      // Ping right away: the liveness deadline then has a real outstanding
      // ping to measure against, even if timers are throttled later.
      sendPing()
      schedulePing()
      flushPendingResize()
      onOpen()
    })
    ws.addEventListener('message', (event) => {
      if (socket !== ws) return
      onSocketMessage(event)
    })
    ws.addEventListener('close', () => {
      if (socket !== ws) return
      socket = null
      clearSocketTimers()
      if (disposed) return
      // A restart is waiting for terminateRemote to finish; finishRestart
      // opens the fresh connection.
      if (restarting) return
      if (exitSeen) return
      scheduleReconnect()
    })
    ws.addEventListener('error', () => {
      // The browser follows an error with close; the close handler owns the
      // reconnect decision so a transient error does not flash the overlay.
    })
  }

  const start = () => {
    if (disposed) return
    connect()
  }

  /** Close the current socket (if any) and reconnect with the same clientId. */
  const reconnect = () => {
    if (disposed) return
    restartSerial += 1
    restarting = false
    exitSeen = false
    reconnectAttempts = 0
    if (connectTimer !== null) { clearTimer(connectTimer); connectTimer = null }
    const active = socket
    socket = null
    clearSocketTimers()
    if (active !== null) {
      try { active.close() } catch { /* already closed */ }
    }
    setStatus('reconnecting')
    connectTimer = setTimer(() => {
      connectTimer = null
      connect()
    }, 0)
  }

  /**
   * Restart the terminal: dispose the PTY on the host first, then reconnect
   * with the same clientId so the host spawns a fresh one. Used while the
   * session is degraded - reattaching the same stuck PTY would not help.
   */
  const restart = () => {
    if (disposed || restarting) return
    restartSerial += 1
    const serial = restartSerial
    restarting = true
    exitSeen = false
    reconnectAttempts = 0
    if (connectTimer !== null) { clearTimer(connectTimer); connectTimer = null }
    clearSocketTimers()
    setStatus('reconnecting')
    const finishRestart = () => {
      if (serial !== restartSerial || disposed) return
      restarting = false
      const active = socket
      socket = null
      clearSocketTimers()
      if (active !== null) {
        try { active.close() } catch { /* already closed */ }
      }
      setStatus('reconnecting')
      if (connectTimer !== null) clearTimer(connectTimer)
      connectTimer = setTimer(() => {
        connectTimer = null
        connect()
      }, 0)
    }
    if (terminateRemote === null) {
      // Without the API bridge, ask over the socket and drop it.
      if (socket !== null && socket.readyState === SOCKET_OPEN) sendFrame({ type: 'terminate' })
      finishRestart()
      return
    }
    let pending
    try {
      pending = Promise.resolve(terminateRemote())
    } catch {
      pending = Promise.resolve()
    }
    pending.then(finishRestart, finishRestart)
  }

  const stop = () => {
    disposed = true
    restartSerial += 1
    restarting = false
    if (connectTimer !== null) { clearTimer(connectTimer); connectTimer = null }
    clearSocketTimers()
    const active = socket
    socket = null
    if (active !== null) {
      try { active.close() } catch { /* already closed */ }
    }
  }

  return {
    start,
    stop,
    reconnect,
    restart,
    send,
    sendInput,
    sendResize,
    status: () => status,
    pendingInputBytes: () => inputBytes,
    receivedBytes: () => receivedBytes,
    sessionId: () => sessionId,
  }
}

/**
 * Fields of the workbench state the terminal panel renders.
 *
 * The panel only shows the session list; the PTY itself lives in the xterm
 * instance, so nothing else has to be in the slice. A session that starts,
 * exits or is renamed replaces `state.terminal`, which re-renders the tabs.
 *
 * @param {object} state workbench state
 * @returns {object} the panel's slice
 */
export function terminalSlice(state) {
  return { terminal: state.terminal }
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/**
 * Strip ANSI CSI/OSC control sequences from terminal text.
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '')
}

const STACK_LINK_RE = /(?<![A-Za-z0-9+.-]:\/\/)(?:((?<![A-Za-z0-9_])[A-Za-z]:[\\/](?![\\/])[^\s:()"'`]+|(?<![A-Za-z0-9+.-]:)\/(?!\/)[^\s:()"'`]+|\.{0,2}[\\/]?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,10})(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)))/g

/**
 * Extract clickable `file:line[:col]` and `file(line,col)` links from one
 * terminal output line.
 *
 * @param {string} lineText
 * @returns {Array<{ text: string, start: number, end: number, path: string, line: number, column: number }>}
 */
export function parseStackTraceLinks(lineText) {
  const source = String(lineText ?? '')
  if (source === '') return []
  const hits = []
  STACK_LINK_RE.lastIndex = 0
  let match
  while ((match = STACK_LINK_RE.exec(source)) !== null) {
    const rawPath = match[1]
    const start = match.index
    // Skip URL host:port spans like `http://localhost:3000` or `127.0.0.1:8080`.
    const prefix = source.slice(Math.max(0, start - 16), start)
    if (rawPath.includes('://') || /[A-Za-z][A-Za-z0-9+.-]*:\/{0,2}$/.test(prefix) || /^\d+\.\d+\.\d+\.\d+$/.test(rawPath)) continue
    const line = Number.parseInt(match[2] ?? match[4] ?? '1', 10)
    const column = Number.parseInt(match[3] ?? match[5] ?? '1', 10)
    if (!Number.isFinite(line) || line < 1) continue
    hits.push({
      text: match[0],
      start,
      end: start + match[0].length,
      path: rawPath,
      line,
      column: Number.isFinite(column) && column >= 1 ? column : 1,
    })
  }
  return hits
}

/**
 * Resolve a parsed stack-trace path against `cwd` / `workspaceRoot`.
 * Returns `null` when the resolved path escapes `workspaceRoot`.
 *
 * @param {string} rawPath
 * @param {string} cwd
 * @param {string} workspaceRoot
 * @returns {string | null}
 */
export function resolveTerminalFileLink(rawPath, cwd, workspaceRoot) {
  const root = String(workspaceRoot ?? '').trim()
  const raw = String(rawPath ?? '').trim()
  if (root === '' || raw === '') return null
  const sep = root.includes('\\') ? '\\' : '/'
  const norm = value => value.replace(/[\\/]+/g, '/')
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(raw)
  const isPosixAbs = raw.startsWith('/') && !/^[A-Za-z]:/.test(root)
  const base = norm(String(cwd || root))
  const combined = (isWinAbs || isPosixAbs)
    ? norm(raw)
    : `${base.replace(/\/+$/, '')}/${norm(raw)}`
  const parts = combined.split('/')
  const stack = []
  for (const part of parts) {
    if (part === '' || part === '.') {
      if (stack.length === 0 && combined.startsWith('/')) stack.push('')
      continue
    }
    if (part === '..') {
      if (stack.length > 1 || (stack.length === 1 && stack[0] !== '' && !/^[A-Za-z]:$/.test(stack[0]))) {
        stack.pop()
      }
      continue
    }
    stack.push(part)
  }
  const resolvedNorm = stack.join('/') || '/'
  const rootNorm = norm(root).replace(/\/+$/, '')
  const caseFold = /^[A-Za-z]:/.test(rootNorm)
  const cmpResolved = caseFold ? resolvedNorm.toLowerCase() : resolvedNorm
  const cmpRoot = caseFold ? rootNorm.toLowerCase() : rootNorm
  if (cmpResolved !== cmpRoot && !cmpResolved.startsWith(`${cmpRoot}/`)) return null
  return sep === '\\' ? resolvedNorm.replace(/\//g, '\\') : resolvedNorm
}

/**
 * Find case-insensitive substring occurrences across an array of buffer lines.
 * @param {string[]} lines
 * @param {string} query
 * @returns {Array<{ row: number, col: number, length: number }>}
 */
export function findBufferMatches(lines, query) {
  const needle = String(query ?? '').toLowerCase()
  if (needle === '' || !Array.isArray(lines)) return []
  const matches = []
  for (let row = 0; row < lines.length; row += 1) {
    const hay = String(lines[row] ?? '').toLowerCase()
    let from = 0
    while (from <= hay.length - needle.length) {
      const col = hay.indexOf(needle, from)
      if (col === -1) break
      matches.push({ row, col, length: needle.length })
      from = col + Math.max(1, needle.length)
    }
  }
  return matches
}

/* ── the theme of the terminal (Issue #3 / R9) ─────────────────────────────────
   The host declares its theme declaratively: it writes `color-scheme: light |
   dark` on the root element for every theme it ships, and the plugin CSS
   follows it through `light-dark()`. The terminal cannot use that: xterm
   draws on its own canvas, so only a concrete colour reaches the screen -
   the computed value of `light-dark()` or of a `color-mix()` is not
   something xterm can parse. So the palette is built here, in JS, as two
   explicit sets, and pushed into the live instance when the theme changes. */

/** The two themes the host ships. */
export const THEME_DARK = 'dark'
export const THEME_LIGHT = 'light'

/**
 * The terminal palette of the dark host theme (JetBrains Darcula).
 *
 * The hues are the ones the workbench uses everywhere else - the git and
 * the status colours are the same red, green, yellow and blue - so the
 * terminal sits in the panel instead of punching a hole into it.
 *
 * Every one of the sixteen ANSI colours clears 4.5:1 against the background
 * of its own palette (the regression test computes the ratios). Two slots
 * had to move away from the canonical values for that: ANSI black on a dark
 * surface has no contrast at all (#000000 on #15171c is 1.1:1), and ANSI
 * white on a light surface is white on white. They are a readable slate and
 * a readable grey instead - the same trade every terminal theme makes.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const TERMINAL_PALETTE_DARK = Object.freeze({
  background: '#15171c',
  foreground: '#d8dce3',
  cursor: '#4c9aff',
  cursorAccent: '#15171c',
  selectionBackground: '#4c9aff55',
  black: '#7d8593',
  red: '#e2686f',
  green: '#4fb477',
  yellow: '#d7a24a',
  blue: '#4c9aff',
  magenta: '#c678dd',
  cyan: '#56b6c2',
  white: '#d8dce3',
  brightBlack: '#8a93a1',
  brightRed: '#ff7b86',
  brightGreen: '#6fd08c',
  brightYellow: '#e8bd6a',
  brightBlue: '#6cb0ff',
  brightMagenta: '#d79ae8',
  brightCyan: '#7fd4df',
  brightWhite: '#ffffff',
})

/**
 * The terminal palette of the light host theme (JetBrains Light).
 *
 * The same hues as the dark palette, darkened for a light surface. A light
 * theme inverts the meaning of the slots: the "bright" variants are the
 * more saturated ones and the neutral slots have to be dark enough to be
 * read - the same layout the light terminal themes of the editors use.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const TERMINAL_PALETTE_LIGHT = Object.freeze({
  background: '#ffffff',
  foreground: '#1f1f1f',
  cursor: '#1558b0',
  cursorAccent: '#ffffff',
  selectionBackground: '#1558b033',
  black: '#33383f',
  red: '#b3261e',
  green: '#2e7d32',
  yellow: '#8a6100',
  blue: '#1558b0',
  magenta: '#7b3fa4',
  cyan: '#0f6f78',
  white: '#4f5661',
  brightBlack: '#6a7280',
  brightRed: '#c0271c',
  brightGreen: '#157f3d',
  brightYellow: '#7a5800',
  brightBlue: '#0d5bc0',
  brightMagenta: '#9c27b0',
  brightCyan: '#00796b',
  brightWhite: '#11141a',
})

/** The palettes of the terminal, by the theme of the host. */
export const TERMINAL_PALETTES = Object.freeze({
  [THEME_DARK]: TERMINAL_PALETTE_DARK,
  [THEME_LIGHT]: TERMINAL_PALETTE_LIGHT,
})

/**
 * The relative luminance of a CSS colour, or null when it cannot be read.
 *
 * @param {string} css a hex or an rgb() colour
 * @returns {number|null} the WCAG relative luminance
 */
export function relativeLuminance(css) {
  const value = String(css ?? '').trim()
  if (value === '') return null
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)
  let channels = null
  if (hex !== null) {
    const digits = hex[1]
    const full = digits.length === 3 ? digits.split('').map(digit => digit + digit).join('') : digits
    channels = [0, 2, 4].map(index => parseInt(full.slice(index, index + 2), 16) / 255)
  } else {
    const match = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(value)
    if (match === null) return null
    channels = [match[1], match[2], match[3]].map(part => Number(part) / 255)
  }
  if (channels === null || channels.some(channel => !Number.isFinite(channel))) return null
  const linear = channels.map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

/**
 * Decide which theme of the host is active.
 *
 * The order is deliberate: an explicit token wins, then the `color-scheme`
 * the host declares on the root element (the used value of a list is its
 * last supported keyword), and only then the luminance of the surface. The
 * system theme is never consulted - the host theme is not the system theme,
 * and the repository forbids a query on the system theme.
 *
 * @param {object} [env] what is known about the theme
 * @param {string} [env.token] an explicit theme name ('light' or 'dark')
 * @param {string} [env.colorScheme] the declared `color-scheme`
 * @param {string} [env.background] the resolved background colour
 * @returns {string} 'dark' or 'light'
 */
export function resolveHostTheme(env = {}) {
  const token = String(env.token ?? '').trim().toLowerCase()
  if (token === THEME_LIGHT || token === THEME_DARK) return token
  const scheme = String(env.colorScheme ?? '').trim().toLowerCase()
  const keywords = scheme.split(/[\s,]+/).filter(word => word === THEME_LIGHT || word === THEME_DARK)
  if (keywords.length > 0) return keywords[keywords.length - 1]
  const luminance = relativeLuminance(env.background)
  // 0.18 is where black and white text swap places: below it the surface
  // is a dark one, above it a light one.
  if (luminance !== null) return luminance >= 0.18 ? THEME_LIGHT : THEME_DARK
  return THEME_DARK
}

/**
 * Read what the document says about the theme of the host.
 *
 * Every read is optional and guarded: a host without a palette, a document
 * without a root element or a browser without a computed style must not
 * throw - the terminal falls back to its default palette instead.
 *
 * @param {Document} [doc] the document to read
 * @returns {{token: string, colorScheme: string, background: string}} what is known
 */
export function readThemeEnvironment(doc = typeof document !== 'undefined' ? document : null) {
  const env = { token: '', colorScheme: '', background: '' }
  if (doc === null || doc === undefined) return env
  const view = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const computed = (element) => {
    if (element === null || element === undefined || view === null) return null
    try { return view.getComputedStyle(element) } catch { return null }
  }
  const root = doc.documentElement ?? null
  const rootStyle = computed(root)
  if (rootStyle !== null) {
    try { env.colorScheme = String(rootStyle.colorScheme ?? '') } catch { env.colorScheme = '' }
    try { env.background = String(rootStyle.getPropertyValue?.('--iwb-bg') ?? '') } catch { env.background = '' }
  }
  // An explicit token wins over everything else: a host (or a workbench
  // stylesheet) that publishes `--iwb-theme: light | dark` says so.
  try {
    const workbench = doc.querySelector?.('.iwb-root') ?? null
    const style = computed(workbench)
    if (style !== null) {
      const token = String(style.getPropertyValue?.('--iwb-theme') ?? '').trim()
      if (token !== '') env.token = token
      if (env.background === '') env.background = String(style.getPropertyValue?.('--iwb-bg') ?? '')
    }
  } catch { /* the workbench is not mounted: the other sources decide */ }
  return env
}

/**
 * The theme of the host, read from the document.
 *
 * @param {Document} [doc] the document to read
 * @returns {string} 'dark' or 'light'
 */
export function readHostTheme(doc = typeof document !== 'undefined' ? document : null) {
  return resolveHostTheme(readThemeEnvironment(doc))
}

/**
 * The theme of a snapshot of the host.
 *
 * The host resolves its own themes before it publishes them, so the
 * snapshot carries the colour scheme that is in use - never the id of a
 * theme and never the preference of the system.
 *
 * @param {any} snapshot the snapshot of the theme service
 * @returns {string|null} 'dark', 'light' or null
 */
function themeOfSnapshot(snapshot) {
  if (snapshot === null || snapshot === undefined) return null
  const scheme = snapshot?.active?.colorScheme ?? snapshot?.colorScheme ?? snapshot?.mode ?? ''
  const value = String(scheme).trim().toLowerCase()
  if (value === THEME_LIGHT || value === THEME_DARK) return value
  return null
}

/**
 * The theme of the host, read from the theme service of the host.
 *
 * The service is optional: an older host has none, and a plugin that never
 * asked for it may not see it at all. Every step of it is guarded, and null
 * means "the service cannot answer" - the caller falls back to the
 * document.
 *
 * @param {any} ctx the client context of the plugin
 * @returns {string|null} 'dark', 'light' or null
 */
export function readHostThemeService(ctx) {
  try {
    const theme = ctx?.theme
    if (theme === undefined || theme === null || typeof theme.getTheme !== 'function') return null
    return themeOfSnapshot(theme.getTheme())
  } catch { return null }
}

/**
 * Subscribe to the theme of the host.
 *
 * The host publishes every change of its theme as the event `theme/change`.
 * A host that has no such event, or a context that cannot be asked, gives
 * null back - the caller watches the document then.
 *
 * @param {any} ctx the client context of the plugin
 * @param {(theme: string) => void} onChange called with the new theme
 * @returns {(() => void)|null} the disposer of the subscription, or null
 */
export function subscribeHostThemeService(ctx, onChange) {
  try {
    if (typeof ctx?.on !== 'function' || typeof onChange !== 'function') return null
    const off = ctx.on('theme/change', (snapshot) => {
      const theme = themeOfSnapshot(snapshot)
      if (theme === null) return
      try { onChange(theme) } catch { /* a broken listener must not stop the subscription */ }
    })
    return typeof off === 'function' ? off : null
  } catch { return null }
}

/**
 * Watch the theme of the host and report every change.
 *
 * The document is the safety net of the theme: the host writes the colour
 * scheme of its theme on the root element, so the theme is observed there -
 * the attributes of the root element and the head of the document (a theme
 * switch may swap the stylesheet). A debounce of 150 ms collapses the burst
 * of mutations of a theme switch into one re-read, and every step of it is
 * guarded: a browser without a MutationObserver, a document without a root
 * element or a broken listener must not take the terminal down.
 *
 * @param {(theme: string) => void} onChange called with the new theme
 * @param {object} [deps] the environment to watch
 * @param {Document} [deps.document] the document to watch
 * @param {number} [deps.debounceMs] the debounce of the watcher
 * @returns {() => void} the disposer of the watcher
 */
export function watchHostTheme(onChange, deps = {}) {
  const doc = deps.document ?? (typeof document !== 'undefined' ? document : null)
  const Observer = deps.MutationObserver ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : null)
  const setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimeout ?? (handle => clearTimeout(handle))
  const debounceMs = deps.debounceMs ?? 150
  if (doc === null || doc === undefined || typeof onChange !== 'function') return () => {}
  let timer = null
  // The theme the terminal is in right now: only a real change is reported.
  let current = readHostTheme(doc)
  const emit = () => {
    timer = null
    const theme = readHostTheme(doc)
    if (theme === current) return
    current = theme
    try { onChange(theme) } catch { /* a broken listener must not stop the watch */ }
  }
  const schedule = () => {
    if (timer !== null) clearTimer(timer)
    timer = setTimer(emit, debounceMs)
  }
  let observer = null
  if (Observer !== null) {
    try {
      observer = new Observer(schedule)
      const root = doc.documentElement ?? null
      if (root !== null) {
        observer.observe(root, {
          attributes: true,
          attributeFilter: ['style', 'class', 'data-theme', 'data-color-scheme'],
        })
      }
      const head = doc.head ?? null
      if (head !== null) {
        observer.observe(head, { childList: true, subtree: true, characterData: true })
      }
    } catch { /* no observer: the terminal keeps the palette it has */ }
  }
  return () => {
    if (timer !== null) { clearTimer(timer); timer = null }
    try { observer?.disconnect() } catch { /* already gone */ }
    observer = null
  }
}

/**
 * Push a palette into a live terminal.
 *
 * xterm compares the theme by reference, so the palette has to be a new
 * object - that is what makes the renderer repaint the canvas. Nothing else
 * is touched: the buffer, the scrollback, the socket and the session stay
 * exactly as they were, and a running command is not interrupted.
 *
 * @param {any} terminal the xterm instance
 * @param {string} theme 'dark' or 'light'
 * @param {any} [element] the element that carries the custom properties
 * @returns {object} the palette that was pushed
 */
export function applyTerminalTheme(terminal, theme, element = null) {
  const palette = TERMINAL_PALETTES[theme] ?? TERMINAL_PALETTES[THEME_DARK]
  const current = terminal?.options?.theme
  if (current === undefined || current === null || current.background !== palette.background || current.foreground !== palette.foreground) {
    try { terminal.options.theme = { ...palette } } catch { /* the terminal is gone */ }
  }
  const target = element ?? terminal?.element ?? null
  if (target !== null && target !== undefined && typeof target.style?.setProperty === 'function') {
    // The IME composition preview is a DOM element and not canvas, so it
    // takes its colours from custom properties that the palette pushes
    // down - xterm ships it with a hard-coded black background.
    target.style.setProperty('--iwb-term-bg', palette.background)
    target.style.setProperty('--iwb-term-fg', palette.foreground)
    // Propagate the resolved terminal surface up to `.iwb-term-pane` so its
    // padding seamlessly matches the xterm canvas even on warm-tinted host themes.
    const pane = target.closest?.('.iwb-term-pane') ?? target.parentElement?.parentElement ?? null
    if (pane !== null && pane !== undefined && typeof pane.style?.setProperty === 'function') {
      pane.style.setProperty('--iwb-term-bg', palette.background)
      pane.style.setProperty('--iwb-term-fg', palette.foreground)
    }
  }
  return palette
}

/**
 * The guard of the input method (Issue #3 / R10).
 *
 * The characters are lost inside xterm, not in this plugin: when a
 * composition ends, xterm reads the committed text back from its hidden
 * textarea in a `setTimeout(0)` (`CompositionHelper._finalizeComposition`),
 * because the `data` of the composition event is not reliable on Chromium.
 * When the input method switches its language while a composition runs, the
 * textarea is cleared in between - the read yields an empty string and the
 * characters are dropped silently. Windows Terminal does not lose them,
 * because it synthesises the input natively and never reads back.
 *
 * The guard watches the composition and speaks only when the terminal
 * stayed silent: it sends the text the input method reported itself, over
 * the same path the terminal uses for its own input. It acts on the one
 * signature of the bug - a Shift pressed *during* a composition - so the
 * normal way of committing a candidate (space or enter) is never touched,
 * and the text can never be sent twice: the guard only speaks when xterm
 * sent nothing for that composition.
 *
 * @param {any} terminal the xterm instance
 * @param {(text: string) => void} send sends the text to the shell
 * @param {object} [deps] the timers to use
 * @returns {{dispose: () => void}} the disposer of the guard
 */
export function createImeGuard(terminal, send, deps = {}) {
  const setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimeout ?? (handle => clearTimeout(handle))
  const textarea = terminal?.textarea
  if (textarea === undefined || textarea === null || typeof textarea.addEventListener !== 'function') {
    return { dispose() {} }
  }
  const state = {
    composing: false,
    text: '',
    shift: false,
    spoke: false,
    repaired: false,
    timer: null,
    disposed: false,
  }
  const onCompositionStart = () => {
    state.composing = true
    state.text = ''
    state.shift = false
    state.spoke = false
    state.repaired = false
  }
  const onCompositionUpdate = (event) => {
    const data = event?.data
    // An empty update does not erase what was captured: some input methods
    // report an empty string before they end the composition.
    if (typeof data === 'string' && data !== '') state.text = data
  }
  const onKeyDown = (event) => {
    if (!state.composing) return
    if (event?.key === 'Shift' || event?.keyCode === 16) state.shift = true
  }
  const onCompositionEnd = (event) => {
    state.composing = false
    if (!state.shift) return
    // xterm queues the send of the committed text in a `setTimeout(0)` that
    // it started before this handler ran (its listener is the older one), so
    // the check below is queued after it and sees whether the terminal spoke.
    if (state.timer !== null) clearTimer(state.timer)
    state.timer = setTimer(() => {
      state.timer = null
      if (state.disposed || state.spoke || state.repaired) return
      // The text the input method reported while it composed is what the
      // user typed - the raw string, the way the native terminal of Windows
      // puts it on the screen. Only when the input method reported nothing
      // at all does the text of the composition event stand in for it.
      const committed = typeof event?.data === 'string' ? event.data : ''
      const text = state.text !== '' ? state.text : committed
      if (text === '') return
      state.repaired = true
      try { send(text) } catch { /* the session is gone */ }
    }, 0)
  }
  textarea.addEventListener('compositionstart', onCompositionStart)
  textarea.addEventListener('compositionupdate', onCompositionUpdate)
  textarea.addEventListener('compositionend', onCompositionEnd)
  textarea.addEventListener('keydown', onKeyDown)
  // The terminal speaks through `onData`; the guard listens to the same
  // stream to know that the characters are already on their way.
  const dataDisposable = typeof terminal?.onData === 'function'
    ? terminal.onData(() => { state.spoke = true })
    : null
  return {
    dispose() {
      state.disposed = true
      if (state.timer !== null) { clearTimer(state.timer); state.timer = null }
      textarea.removeEventListener('compositionstart', onCompositionStart)
      textarea.removeEventListener('compositionupdate', onCompositionUpdate)
      textarea.removeEventListener('compositionend', onCompositionEnd)
      textarea.removeEventListener('keydown', onKeyDown)
      dataDisposable?.dispose()
    },
  }
}

/** The number of input-method trace records kept for inspection. */
export const IME_TRACE_LIMIT = 200

/**
 * Diagnostic trace of the textarea and xterm input events (Task C step 1).
 *
 * Enabled only when `localStorage['iwb.debug.ime'] === '1'`. With the flag
 * off this reads the flag once and registers nothing - no listeners, no
 * per-event work, no `onData` subscription. Enabled, it listens in the
 * capture phase on the hidden textarea of xterm for
 * `keydown / keyup / compositionstart / compositionupdate / compositionend /
 * beforeinput / input`, plus xterm's own `onData` stream, records every event
 * with `{ t, type, key, code, keyCode, isComposing, data, inputType, value,
 * selStart }`, logs it with `console.debug('[iwb-ime]', record)` and keeps the
 * latest 200 records in `window.__iwbImeTrace`.
 *
 * The real sequence produced by Microsoft Pinyin has to be captured before
 * the guard is redesigned; the trace is how QA hands it over.
 *
 * @param {any} terminal the xterm instance
 * @param {object} [deps] storage / window / console / clock / sessionKey injection
 * @returns {{ enabled: boolean, trace?: object[], dispose: () => void }} the trace handle
 */
export function createImeTrace(terminal, deps = {}) {
  const textarea = terminal?.textarea
  const storage = deps.localStorage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  let enabled = false
  try {
    enabled = storage?.getItem?.('iwb.debug.ime') === '1'
  } catch {
    enabled = false
  }
  if (!enabled || textarea === undefined || textarea === null || typeof textarea.addEventListener !== 'function') {
    return { enabled: false, dispose() {} }
  }
  const win = deps.window ?? (typeof window !== 'undefined' ? window : null)
  const log = deps.console ?? (typeof console !== 'undefined' ? console : null)
  const now = deps.now ?? (() => Date.now())
  const sessionKey = typeof deps.sessionKey === 'string' ? deps.sessionKey : ''
  // One shared ring for all terminal panes: with split terminals the last
  // pane mounted must not hide the events typed into another one. Every
  // record names its sessionKey so the reader can tell them apart.
  let trace = win?.__iwbImeTrace
  if (!Array.isArray(trace)) trace = []
  if (win !== null && win !== undefined) win.__iwbImeTrace = trace
  const push = (record) => {
    trace.push(record)
    if (trace.length > IME_TRACE_LIMIT) trace.splice(0, trace.length - IME_TRACE_LIMIT)
    try { log?.debug?.('[iwb-ime]', record) } catch { /* console may be unavailable */ }
  }
  const record = (type, event, data) => {
    const selection = textarea.selectionStart
    push({
      t: now(),
      type,
      sessionKey,
      key: typeof event?.key === 'string' ? event.key : '',
      code: typeof event?.code === 'string' ? event.code : '',
      keyCode: Number.isFinite(event?.keyCode) ? event.keyCode : 0,
      isComposing: event?.isComposing === true,
      data: typeof data === 'string' ? data : (typeof event?.data === 'string' ? event.data : ''),
      inputType: typeof event?.inputType === 'string' ? event.inputType : '',
      value: typeof textarea.value === 'string' ? textarea.value : '',
      selStart: typeof selection === 'number' ? selection : null,
    })
  }
  const types = ['keydown', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input']
  const listeners = types.map((type) => {
    const listener = event => record(type, event)
    textarea.addEventListener(type, listener, true)
    return [type, listener]
  })
  const dataDisposable = typeof terminal?.onData === 'function'
    ? terminal.onData(data => record('onData', null, data))
    : null
  return {
    enabled: true,
    trace,
    dispose() {
      for (const [type, listener] of listeners) textarea.removeEventListener(type, listener, true)
      dataDisposable?.dispose?.()
    },
  }
}

/**
 * A terminal narrower than this is treated as a transient state (a collapsing
 * sidebar, a hidden pane, a layout animation). Fitting to it would resize the
 * PTY to a handful of columns, which no shell can recover from gracefully.
 */
const MIN_FIT_WIDTH = 120

function readTerminalBufferLines(terminal) {
  const active = terminal?.buffer?.active
  if (active !== undefined && active !== null && typeof active.getLine === 'function' && Number.isFinite(active.length)) {
    const lines = []
    for (let row = 0; row < active.length; row += 1) {
      const line = active.getLine(row)
      lines.push(typeof line?.translateToString === 'function' ? line.translateToString(true) : '')
    }
    return lines
  }
  return null
}

function TerminalView({ store, session, active, visible, controllersRef }) {
  const t = store.t
  const hostRef = useRef(null)
  const termRef = useRef(null)
  const fitRef = useRef(null)
  const connectionRef = useRef(null)
  const scheduleRef = useRef(null)
  const findInputRef = useRef(null)
  const recentLinesRef = useRef([''])
  const sessionRef = useRef(session)
  const lastExecutedSeqRef = useRef(0)
  sessionRef.current = session
  const [error, setError] = useState(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findIndex, setFindIndex] = useState(0)
  const [findCount, setFindCount] = useState(0)

  const recordOutputChunk = (chunk) => {
    const clean = stripAnsi(chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    if (clean === '') return
    const parts = clean.split('\n')
    const ring = recentLinesRef.current
    ring[ring.length - 1] += parts[0]
    for (let i = 1; i < parts.length; i += 1) ring.push(parts[i])
    if (ring.length > 240) ring.splice(0, ring.length - 240)
  }

  const runBufferFind = (query, step = 0, baseIndex = findIndex) => {
    const terminal = termRef.current
    const lines = readTerminalBufferLines(terminal) ?? recentLinesRef.current
    const matches = findBufferMatches(lines, query)
    setFindCount(matches.length)
    if (matches.length === 0) {
      setFindIndex(0)
      terminal?.clearSelection?.()
      return
    }
    const nextIdx = ((baseIndex + step) % matches.length + matches.length) % matches.length
    setFindIndex(nextIdx)
    const hit = matches[nextIdx]
    try {
      terminal?.select?.(hit.col, hit.row, hit.length)
      terminal?.scrollToLine?.(Math.max(0, hit.row - Math.floor((terminal?.rows || 20) / 2)))
    } catch { /* fallback stub */ }
  }

  useEffect(() => {
    if (controllersRef === undefined || controllersRef === null) return undefined
    controllersRef.current.set(session.key, {
      toggleFind: () => {
        setFindOpen((prev) => {
          const next = !prev
          if (next) window.setTimeout(() => findInputRef.current?.focus(), 0)
          else termRef.current?.focus?.()
          return next
        })
      },
      diagnosticText: () => {
        const terminal = termRef.current
        const selected = typeof terminal?.getSelection === 'function' ? terminal.getSelection().trim() : ''
        if (selected !== '') return selected
        const lines = (readTerminalBufferLines(terminal) ?? recentLinesRef.current)
          .map(line => line.trimEnd())
          .filter(line => line !== '')
        return lines.slice(-40).join('\n')
      },
      reconnect: () => { connectionRef.current?.reconnect() },
      restart: () => { connectionRef.current?.restart() },
    })
    return () => { controllersRef.current.delete(session.key) }
  }, [controllersRef, session.key])

  useEffect(() => {
    if (hostRef.current === null) return undefined
    // The theme of the host is read once here and watched afterwards: the
    // palette is concrete (xterm paints on its own canvas), so it has to be
    // pushed into the instance whenever the host switches its theme. The
    // theme service of the host is the first source; a host that has none
    // (or a plugin that cannot see it) is read from the document.
    const theme = readHostThemeService(store.ctx) ?? readHostTheme()
    const terminal = new Terminal({
      cursorBlink: true,
      lineHeight: 1.22,
      fontSize: store.state.settings?.terminal?.fontSize ?? 13,
      fontFamily: '"JetBrains Mono", "Cascadia Code", "SF Mono", Consolas, monospace',
      allowProposedApi: true,
      // The scrollback is bounded: a session that prints a lot must not grow
      // the buffer of the renderer without an end (PRD-v8 TERM-04).
      scrollback: TERMINAL_SCROLLBACK,
      theme: { ...TERMINAL_PALETTES[theme] },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(hostRef.current)
    termRef.current = terminal
    fitRef.current = fit
    // The palette also goes into the DOM: the IME composition preview is a
    // DOM element and not canvas, so it needs the colours of the surface.
    applyTerminalTheme(terminal, theme, terminal.element)

    let connection = null
    const send = (frame) => {
      connection?.send(frame)
    }
    // The notice of a truncated output belongs to the session: it is printed
    // once, however often the frame arrives.
    let noticeOf = createTruncationNotice()

    // The theme of the host is observed in two places: the theme service of
    // the host, when the plugin can see it, and the document, where the host
    // writes the colour scheme of its theme. A switch only repaints the
    // canvas of the running terminal: the instance, the socket, the session,
    // the scrollback and a running command stay as they are.
    const stopThemeWatch = watchHostTheme(next => {
      applyTerminalTheme(terminal, next, terminal.element)
    })
    // The theme service of the host, when there is one. Both sources are
    // used: the service is exact, the document is the safety net, and
    // pushing the same palette twice changes nothing.
    const offThemeService = subscribeHostThemeService(store.ctx, next => {
      applyTerminalTheme(terminal, next, terminal.element)
    })
    // The characters of a composition that the input method dropped when it
    // switched its language (Issue #3 / R10).
    const imeGuard = createImeGuard(terminal, text => send({ type: 'input', data: text }))
    // Diagnostic trace of the input method, off unless localStorage asks for it.
    const imeTrace = createImeTrace(terminal, { sessionKey: session.key })

    // xterm and the PTY must agree on cols/rows. A fit that runs while the
    // pane is hidden or mid-transition would resize the shell to a few
    // columns, and the old code only told the PTY from the ResizeObserver, so
    // a missed callback left the shell there. Every fit now reconciles the
    // PTY explicitly, and a debounce collapses resize storms (docked →
    // fullscreen animates the width) into one fit at the settled size.
    let fitTimer = null
    let disposed = false
    let sentCols = 0
    let sentRows = 0
    const applyFit = () => {
      fitTimer = null
      if (disposed) return false
      const host = hostRef.current
      if (host === null || host.clientWidth < MIN_FIT_WIDTH || host.clientHeight === 0) return false
      try { fit.fit() } catch { return false }
      if (!(terminal.cols > 0) || !(terminal.rows > 0)) return false
      if (terminal.cols === sentCols && terminal.rows === sentRows) return true
      sentCols = terminal.cols
      sentRows = terminal.rows
      send({ type: 'resize', cols: terminal.cols, rows: terminal.rows })
      return true
    }
    const scheduleFit = (delay = 60) => {
      if (disposed) return
      if (fitTimer !== null) clearTimeout(fitTimer)
      fitTimer = setTimeout(applyFit, delay)
    }
    scheduleRef.current = scheduleFit
    // The first measurement can land before the webfont is ready (cell width
    // is then a fallback-font estimate) or before the pane has a size.
    const firstFit = () => { scheduleFit(0) }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(firstFit)
    else firstFit()
    if (typeof document !== 'undefined' && document.fonts?.ready !== undefined) {
      document.fonts.ready.then(() => scheduleFit(0)).catch(() => {})
    }

    const handleFrame = (frame) => {
      if (frame.type === 'ready') {
        const curSession = sessionRef.current
        store.patchTerminal(session.key, {
          id: frame.info.id,
          // A reattached PTY whose input is still stalled stays degraded;
          // `ready` alone must not turn the dot green again.
          status: frame.degraded === true ? 'degraded' : 'running',
          cwd: frame.info.cwd,
          shell: frame.info.shell.id,
          title: curSession.titleRenamed === true ? curSession.title : frame.info.shell.label,
        })
        setError(null)
        if (typeof curSession.pendingCommand === 'string'
          && curSession.pendingCommand.trim() !== ''
          && (curSession.commandSeq ?? 0) > lastExecutedSeqRef.current) {
          lastExecutedSeqRef.current = curSession.commandSeq ?? 1
          send({ type: 'input', data: `${curSession.pendingCommand}\r` })
          store.patchTerminal(session.key, { pendingCommand: null })
        }
      } else if (frame.type === 'data') {
        const chunk = typeof frame.data === 'string' ? frame.data : ''
        recordOutputChunk(chunk)
        terminal.write(chunk)
      } else if (frame.type === 'truncated') {
        // The host stopped forwarding the output of this session: the user
        // has to know why the terminal went quiet. The notice is printed
        // once, even if the frame arrives twice.
        const notice = noticeOf(frame)
        if (notice !== null) terminal.write(notice)
      } else if (frame.type === 'exit') {
        store.patchTerminal(session.key, { status: 'exited', exitCode: frame.exitCode })
        terminal.write(`\r\n\x1b[90m[process exited${frame.exitCode !== null ? `: ${frame.exitCode}` : ''}]\x1b[0m\r\n`)
      } else if (frame.type === 'warning') {
        // Non-fatal (a resize while the shell exits, one rejected write):
        // print a grey line, never replace the live terminal with an overlay.
        const message = typeof frame.message === 'string' && frame.message !== '' ? frame.message : t('terminal.failed')
        terminal.write(formatTerminalNotice(message))
      } else if (frame.type === 'error') {
        setError(frame.message)
        store.patchTerminal(session.key, { status: 'failed', error: frame.message })
      }
    }

    connection = createTerminalConnection({
      createUrl: () => {
        const url = wsUrl('ide-workbench/ws/terminal')
        const root = store.state.root
        const instanceId = store.instanceId ?? ''
        url.searchParams.set('root', root)
        url.searchParams.set('instanceId', instanceId)
        url.searchParams.set('clientId', terminalClientId(root, instanceId, session.key))
        if (session.cwd !== undefined && session.cwd !== '') url.searchParams.set('cwd', session.cwd)
        if (session.shell !== undefined && session.shell !== '') url.searchParams.set('shell', session.shell)
        url.searchParams.set('cols', String(terminal.cols || 80))
        url.searchParams.set('rows', String(terminal.rows || 24))
        return url.href
      },
      WebSocketImpl: typeof WebSocket !== 'undefined' ? WebSocket : undefined,
      onStatus: (status) => {
        store.patchTerminal(session.key, { status })
      },
      onFrame: handleFrame,
      onNotice: (line) => {
        if (typeof line === 'string' && line !== '') terminal.write(line)
      },
      onOpen: () => {
        // Reconcile unconditionally: the URL carried the size known at connect
        // time, which may already be stale by the time the socket opens.
        sentCols = 0
        sentRows = 0
        applyFit()
        terminal.focus()
      },
      onReset: () => {
        // The host is about to replay from byte 0 (a fresh PTY, or a gap
        // older than its replay ring): clear the old screen first.
        terminal.reset()
        recentLinesRef.current = ['']
        noticeOf = createTruncationNotice()
      },
      terminateRemote: () => hostCall('terminal.close', {
        id: terminalClientId(store.state.root, store.instanceId ?? '', session.key),
      }),
      messages: {
        stalled: t('terminal.inputStalled'),
        dropped: t('terminal.inputDropped'),
        failed: t('terminal.reconnectFailed'),
      },
    })
    connectionRef.current = connection
    connection.start()

    const linkDisposable = typeof terminal.registerLinkProvider === 'function'
      ? terminal.registerLinkProvider({
          provideLinks(bufferLineNumber, callback) {
            const line = terminal.buffer?.active?.getLine?.(bufferLineNumber - 1)
            const text = typeof line?.translateToString === 'function' ? line.translateToString(true) : ''
            const parsed = parseStackTraceLinks(text)
            if (parsed.length === 0) { callback(undefined); return }
            const liveSession = store.state.terminal.sessions.find(item => item.key === session.key)
            const cwd = liveSession?.cwd || session.cwd || store.state.root
            const links = []
            for (const item of parsed) {
              const target = resolveTerminalFileLink(item.path, cwd, store.state.root)
              if (target === null) continue
              links.push({
                text: item.text,
                range: {
                  start: { x: item.start + 1, y: bufferLineNumber },
                  end: { x: item.end, y: bufferLineNumber },
                },
                activate() {
                  void store.openFile(target, { preview: false, line: item.line, column: item.column })
                },
              })
            }
            callback(links.length > 0 ? links : undefined)
          },
        })
      : null

    const dataDisposable = terminal.onData(data => send({ type: 'input', data }))
    const selectionDisposable = terminal.onSelectionChange(() => {
      if (store.state.settings?.terminal?.copyOnSelect === true) {
        const selection = terminal.getSelection()
        if (selection !== '') void navigator.clipboard.writeText(selection).catch(() => {})
      }
    })
    const resizeObserver = new ResizeObserver(() => {
      if (hostRef.current === null || hostRef.current.clientWidth < MIN_FIT_WIDTH) return
      scheduleFit(60)
    })
    resizeObserver.observe(hostRef.current)
    // A dock resize (pointer drag) and a window resize can both settle outside
    // the observed pane; a single trailing fit keeps them consistent.
    const onWindowResize = () => scheduleFit(80)
    window.addEventListener('resize', onWindowResize)
    // Self-heal: xterm's rendered width and the pane can disagree when a
    // ResizeObserver notification is coalesced with a layout transition (the
    // 9-column terminal came from exactly that). Comparing the two is cheap
    // and recovers from any missed event, not only the known ones.
    const watchdog = setInterval(() => {
      if (disposed) return
      const host = hostRef.current
      const element = terminal.element
      if (host === null || element === null || host.clientWidth < MIN_FIT_WIDTH) return
      if (Math.abs(element.offsetWidth - host.clientWidth) > 32) scheduleFit(0)
    }, 1200)

    const onKeyDown = (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'v') {
        event.preventDefault()
        void navigator.clipboard.readText().then((text) => {
          if (text === '') return
          if (typeof terminal.paste === 'function') terminal.paste(text)
          else send({ type: 'input', data: text })
        }).catch(() => {})
        return
      }
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'c' && terminal.hasSelection()) {
        event.preventDefault()
        void navigator.clipboard.writeText(terminal.getSelection()).catch(() => {})
        terminal.clearSelection?.()
        return
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setFindOpen(true)
        window.setTimeout(() => findInputRef.current?.focus(), 0)
        return
      }
      if (event.ctrlKey && event.key.toLowerCase() === 'f') {
        // The browser's find UI is not available inside a canvas terminal;
        // Ctrl+F stays with the shell, while Ctrl+Shift+F opens terminal find.
      }
    }
    hostRef.current.addEventListener('keydown', onKeyDown, true)

    return () => {
      disposed = true
      hostRef.current?.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onWindowResize)
      clearInterval(watchdog)
      if (fitTimer !== null) { clearTimeout(fitTimer); fitTimer = null }
      resizeObserver.disconnect()
      linkDisposable?.dispose?.()
      dataDisposable.dispose()
      selectionDisposable.dispose()
      stopThemeWatch()
      offThemeService?.()
      imeGuard.dispose()
      imeTrace.dispose()
      connection?.stop()
      if (connectionRef.current === connection) connectionRef.current = null
      scheduleRef.current = null
      terminal.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.key])

  useEffect(() => {
    const seq = session.commandSeq ?? 0
    if (seq > lastExecutedSeqRef.current
      && typeof session.pendingCommand === 'string'
      && session.pendingCommand.trim() !== ''
      && connectionRef.current !== null) {
      lastExecutedSeqRef.current = seq
      connectionRef.current.send({ type: 'input', data: `${session.pendingCommand}\r` })
      store.patchTerminal(session.key, { pendingCommand: null })
    }
  }, [session.commandSeq, session.pendingCommand, session.key, store])

  useEffect(() => {
    if (active === true && visible !== false) {
      const terminal = termRef.current
      if (terminal !== null) {
        window.setTimeout(() => {
          scheduleRef.current?.()
          try { terminal.focus() } catch { /* disposed while hidden */ }
        }, 30)
      }
    }
  }, [active, visible])

  return React.createElement(TerminalPane, {
    t,
    active,
    hostRef,
    error,
    onReconnect: () => {
      setError(null)
      connectionRef.current?.restart()
    },
    findBar: findOpen
      ? React.createElement('div', { className: 'iwb-term-find' },
          React.createElement('input', {
            ref: findInputRef,
            className: 'iwb-input',
            placeholder: t('terminal.find'),
            value: findQuery,
            onChange: (event) => {
              const next = event.target.value
              setFindQuery(next)
              runBufferFind(next, 0, 0)
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                runBufferFind(findQuery, event.shiftKey ? -1 : 1, findIndex)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setFindOpen(false)
                termRef.current?.focus?.()
              }
            },
          }),
          React.createElement('span', { className: 'iwb-term-find-count' },
            findQuery === '' ? '' : `${findCount === 0 ? 0 : findIndex + 1}/${findCount}`,
          ),
          React.createElement('button', {
            type: 'button', className: 'iwb-iconbtn', title: t('common.prev'),
            disabled: findCount === 0,
            onClick: () => runBufferFind(findQuery, -1, findIndex),
          }, React.createElement('span', { style: { display: 'inline-flex', transform: 'rotate(-90deg)' } }, React.createElement(ChevronRight, { size: 12 }))),
          React.createElement('button', {
            type: 'button', className: 'iwb-iconbtn', title: t('common.next'),
            disabled: findCount === 0,
            onClick: () => runBufferFind(findQuery, 1, findIndex),
          }, React.createElement(ChevronDown, { size: 12 })),
          React.createElement('button', {
            type: 'button', className: 'iwb-iconbtn', title: t('common.close'),
            onClick: () => { setFindOpen(false); termRef.current?.focus?.() },
          }, React.createElement(IconClose, { width: 12, height: 12 })),
        )
      : null,
  })
}

/**
 * The DOM surface of one terminal pane.
 *
 * The `.iwb-term-host` element is always rendered: xterm owns that node for
 * the life of the session. The old error branch returned a different tree and
 * detached the host (and the live terminal instance) from the document, so
 * when the error cleared the terminal was a blank, unfocusable box. An error
 * is now an overlay above the host with a Reconnect action.
 */
export function TerminalPane({ t, active, hostRef, error, onReconnect, findBar }) {
  return React.createElement('div', { className: `iwb-term-pane ${active ? '' : 'iwb-hidden'}` },
    findBar ?? null,
    React.createElement('div', { className: 'iwb-term-host', ref: hostRef }),
    error !== null && error !== undefined
      ? React.createElement('div', { className: 'iwb-term-error-overlay', role: 'alert' },
          React.createElement('div', { className: 'iwb-term-error' }, `${t('terminal.failed')}\n${error}`),
          React.createElement('button', {
            type: 'button',
            className: 'iwb-textbtn iwb-primary iwb-term-reconnect',
            onClick: () => onReconnect?.(),
          }, t('terminal.restart')),
        )
      : null,
  )
}

export function TerminalPanel({ store, state, visible = true }) {
  const t = store.t
  // `state` is still accepted (the Workbench cleanup drops the prop in a
  // parallel step) but the panel reads its own slice from now on.
  const slice = useStoreSlice(store, terminalSlice, shallowEqual)
  const sessions = slice.terminal.sessions
  const activeKey = slice.terminal.activeKey ?? sessions[0]?.key ?? null
  const rawSplitKey = slice.terminal.splitKey ?? null
  const splitKey = rawSplitKey !== null && rawSplitKey !== activeKey && sessions.some(item => item.key === rawSplitKey)
    ? rawSplitKey
    : null
  const controllersRef = useRef(new Map())
  const [renaming, setRenaming] = useState(null)
  const [renameValue, setRenameValue] = useState('')
  const activeSession = activeKey !== null ? sessions.find(item => item.key === activeKey) : undefined
  // A degraded PTY still accepts a socket; reconnecting would only attach to
  // the same stuck PTY. That state needs a real restart, not a reconnect.
  const activeDegraded = activeSession?.status === 'degraded'

  const commitRename = () => {
    if (renaming !== null && renameValue.trim() !== '') {
      store.patchTerminal(renaming, { title: renameValue.trim(), titleRenamed: true })
    }
    setRenaming(null)
  }

  return React.createElement('div', { className: 'iwb-term' },
    React.createElement('div', { className: 'iwb-term-tabs' },
      sessions.map(session => React.createElement('div', {
        key: session.key,
        className: `iwb-term-tab ${session.key === activeKey ? 'iwb-on' : ''} ${session.key === splitKey ? 'iwb-split-on' : ''}`,
        onClick: () => store.activateTerminal(session.key),
        onDoubleClick: () => { setRenaming(session.key); setRenameValue(session.title) },
        title: `${session.title} — ${session.cwd}`,
      },
        renaming === session.key
          ? React.createElement('input', {
              autoFocus: true,
              className: 'iwb-input',
              style: { height: 20, width: 120, padding: '0 4px' },
              value: renameValue,
              onClick: event => event.stopPropagation(),
              onChange: event => setRenameValue(event.target.value),
              onBlur: commitRename,
              onKeyDown: event => {
                if (event.key === 'Enter') commitRename()
                if (event.key === 'Escape') setRenaming(null)
              },
            })
          : React.createElement('span', null, session.title),
        React.createElement('span', { className: terminalDotClass(session.status) }),
        React.createElement('button', {
          type: 'button', className: 'iwb-iconbtn', style: { width: 16, height: 16 }, title: t('terminal.close'),
          onClick: event => { event.stopPropagation(); void store.closeTerminal(session.key) },
        }, React.createElement(IconClose, { width: 11, height: 11 })),
      )),
      sessions.length > 0 ? React.createElement('span', { className: 'iwb-term-actions-sep', 'aria-hidden': true }) : null,
      React.createElement('button', {
        type: 'button', className: 'iwb-iconbtn', title: t('terminal.new'), onClick: () => store.addTerminal(),
      }, React.createElement(IconPlus, { width: 13, height: 13 })),
      React.createElement('button', {
        type: 'button', className: 'iwb-iconbtn', title: t('terminal.atFile'),
        onClick: () => {
          // Read the live state: the open tabs are not part of the panel's
          // slice, so they must not be captured from an older render.
          const active = store.state.tabs.find(tab => tab.id === store.state.activeId)
          if (active?.kind === 'file') store.addTerminal({ cwd: dirName(active.path) })
          else store.addTerminal()
        },
      }, React.createElement(IconFolder, { width: 13, height: 13 })),
      sessions.length > 0
        ? React.createElement(React.Fragment, null,
            React.createElement('button', {
              type: 'button',
              className: `iwb-iconbtn ${splitKey !== null ? 'iwb-on' : ''}`,
              title: t('terminal.split'),
              onClick: () => store.toggleTerminalSplit?.(),
            }, React.createElement(IconSplit, { width: 13, height: 13 })),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn',
              title: activeDegraded ? t('terminal.restart') : t('terminal.reconnect'),
              onClick: () => {
                if (activeKey === null) return
                const controller = controllersRef.current.get(activeKey)
                if (activeDegraded) controller?.restart()
                else controller?.reconnect()
              },
            }, React.createElement(IconRefresh, { width: 13, height: 13 })),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn',
              title: t('terminal.find'),
              onClick: () => {
                if (activeKey !== null) controllersRef.current.get(activeKey)?.toggleFind()
              },
            }, React.createElement(IconSearch, { width: 13, height: 13 })),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn',
              title: t('ai.askTerminal'),
              onClick: () => {
                if (activeKey === null) return
                const body = controllersRef.current.get(activeKey)?.diagnosticText() ?? ''
                if (body !== '') store.sendDiagnosticToChat?.({ title: t('ai.terminalPrompt'), body })
              },
            }, React.createElement(IconSparkles, { width: 13, height: 13 })),
          )
        : null,
      React.createElement('span', { style: { flex: 1 } }),
      (() => {
        const activeCwd = activeKey !== null ? (sessions.find(session => session.key === activeKey)?.cwd ?? '') : ''
        return activeCwd !== ''
          ? React.createElement('span', { className: 'iwb-term-cwd', title: activeCwd }, activeCwd)
          : null
      })(),
    ),
    React.createElement('div', { className: `iwb-term-panes ${splitKey !== null ? 'iwb-term-split' : ''}` },
      sessions.length === 0
        ? React.createElement('div', { className: 'iwb-empty' },
            React.createElement(IconTerminal, { width: 22, height: 22 }),
            React.createElement('div', { className: 'iwb-empty-title' }, t('terminal.hint')),
            React.createElement('button', { type: 'button', className: 'iwb-textbtn iwb-primary', onClick: () => store.addTerminal() }, t('terminal.new')),
          )
        : sessions.map(session => React.createElement(TerminalView, {
            key: session.key,
            store,
            session,
            active: session.key === activeKey || session.key === splitKey,
            visible,
            controllersRef,
          })),
    ),
  )
}
