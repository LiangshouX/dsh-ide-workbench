/**
 * The status item of the code intelligence plugin.
 *
 * The status bar is the only place where the state of the semantic analysis
 * reaches the user, and it used to say the SAME sentence for four different
 * states: "basic mode". A server that was released to save memory, a server
 * that never ran, a server that could not be started and a server that broke
 * all looked like a fault - and the user could not tell them apart.
 *
 * The mapping lives here, in the plugin: the core renders the item in its
 * `statusItem` slot and hands it the contract, and the item reads the state
 * of the store of the plugin.
 *
 * The rules are the ones of PRD-v5 §2.4 (the elapsed time of a session that
 * is coming up), of §4.3 (the host owns the state machine) and of the
 * connection-state review (a dead client session wins over a host that claims
 * to be fine, but not over a host that knows the reason).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { LSP_HOST_HEALTHY_STATES } from './lsp-session.js'
import { languageLabel } from './language-label.js'
import { canonicalRegistryLanguage } from './store.js'

/**
 * How many failed semantic requests make the session "unstable".
 *
 * The host owns the state machine, but it cannot see a request that timed
 * out: only the client knows that the server stopped answering. Three
 * failures (or two timeouts, which is the most typical silent failure) turn
 * the status bar yellow instead of green.
 */
export const LSP_UNSTABLE_FAILURES = 3
export const LSP_UNSTABLE_TIMEOUTS = 2

/**
 * Fill in the `{placeholder}` slots of one text.
 * @param {string} text the text
 * @param {Record<string, string | number>} values the values
 * @returns {string} the text with its slots filled in
 */
export function interpolate(text, values) {
  let out = typeof text === 'string' ? text : ''
  for (const [name, value] of Object.entries(values ?? {})) {
    out = out.replaceAll(`{${name}}`, String(value))
  }
  return out
}

/**
 * One text of the dictionary, with a fallback.
 *
 * A key that the table does not carry (an older table) falls back to the
 * second text instead of showing the key itself.
 * @param {(key: string) => string} t the translator
 * @param {string} key the key
 * @param {string} fallback the fallback
 * @returns {string} the text
 */
function label(t, key, fallback) {
  const value = t(key)
  return typeof value === 'string' && value !== '' && value !== key ? value : fallback
}

/**
 * The two numbers of a waited time.
 *
 * The status text of a session that is coming up has to say how long the
 * user has been waiting: a bare "starting…" looked like a hang.
 * @param {number} elapsedMs the milliseconds since the session started
 * @returns {{minutes: number, seconds: number}} the two numbers
 */
export function waitedFor(elapsedMs) {
  const value = Number.isFinite(elapsedMs) ? elapsedMs : 0
  const total = Math.max(0, Math.floor(value / 1000))
  return { minutes: Math.floor(total / 60), seconds: total % 60 }
}

/**
 * A waited time as one readable string.
 *
 * The units belong to the language of the interface, so they are a parameter
 * and not a constant: "2 min 14 s" and "2 分 14 秒" say the same thing.
 * @param {number} minutes the whole minutes
 * @param {number} seconds the seconds left
 * @param {'en'|'zh'} [locale] the language of the units
 * @returns {string} "2 min 14 s" / "2 分 14 秒"
 */
export function formatWaited(minutes, seconds, locale = 'en') {
  return locale === 'zh'
    ? `${minutes} 分 ${seconds} 秒`
    : `${minutes} min ${seconds} s`
}

/**
 * Whether one translated text is Chinese.
 *
 * The store does not carry the locale of the interface, but the text does:
 * the Chinese table is Chinese. The status item only needs it to pick the
 * units of the waited time.
 * @param {string} text a translated text
 * @returns {boolean} true for a Chinese text
 */
function isChineseText(text) {
  return /[\u3400-\u9fff]/.test(typeof text === 'string' ? text : '')
}

/**
 * The client states that say the problem is on the CLIENT side.
 *
 * 'failed' = the session is dead, 'starting' = the session is still being
 * established, 'idle' = there is NO session at all.
 */
const CLIENT_SESSION_PROBLEMS = ['failed', 'starting', 'idle']

/**
 * Whether the status bar offers the rebuild button.
 *
 * The button is NOT offered when the problem is on the client side: the
 * reconnect button does everything the rebuild button does (the host stops
 * and starts its server) PLUS the client handshake, so showing both would
 * offer two buttons for one problem - and the weaker one first.
 * @param {string} viewKey the key of the status view
 * @param {object} [lsp] the `lsp` slice of the state
 * @returns {boolean} true when the button is shown
 */
export function showRebuildButton(viewKey, lsp = {}) {
  if (lsp.rebuilding === true || lsp.cancelling === true) return false
  if (viewKey === 'rebuilding' || viewKey === 'cancelling') return false
  if (CLIENT_SESSION_PROBLEMS.includes(lsp.clientState)) return false
  return ['degraded', 'failed', 'cancelled', 'idle', 'suspended'].includes(viewKey)
}

/**
 * Whether the status bar offers the reconnect button.
 *
 * The button follows the PROBLEM and not the display winner: the exit has to
 * be there whenever the session is dead - the greyed menu item points at it,
 * and a tooltip that promises a button that is not there is a lie.
 * @param {string} viewKey the key of the status view
 * @param {string} [clientState] the state of the client session
 * @returns {boolean} true when the button is shown
 */
export function showReconnectButton(viewKey, clientState = '') {
  if (viewKey === 'workspaceOff' || viewKey === 'cancelling' || viewKey === 'rebuilding') return false
  if (viewKey === 'sessionFailed' || viewKey === 'sessionConnecting' || viewKey === 'sessionIdle') return true
  return CLIENT_SESSION_PROBLEMS.includes(clientState)
}

/**
 * Whether the status bar offers the cancel button.
 *
 * The argument is the state of the HOST and not the key of the status view:
 * the client session may hide the state of the host behind "connecting…",
 * but the build it waits for can still be cancelled.
 * @param {string} hostState the state the host reports
 * @param {boolean} cancellable whether the host says the build may be cancelled
 * @param {boolean} [buildingProgram] whether the host is still building its initial program after initialize
 * @returns {boolean} true when the button is shown
 */
export function showCancelButton(hostState, cancellable, buildingProgram = false) {
  if (hostState === 'cancelling') return false
  return cancellable === true && (
    ['building', 'starting', 'restarting'].includes(hostState)
    || (hostState === 'ready' && buildingProgram === true)
  )
}

/**
 * The numbers of the memory row of the diagnostics panel.
 *
 * "Available" is the memory a new language server may really use - the free
 * memory of the machine minus what the running servers have reserved. It is
 * the number the host judges the start by, so it is the number the panel has
 * to show: the free memory of the machine alone would say "plenty of memory"
 * while the gate says "not enough".
 *
 * "Needs" is what the next server would take, and "Reserved" is what the
 * running servers may STILL GROW INTO - the ceiling they were granted minus
 * the memory they have taken already. The semantics changed with PRD-v5.1
 * MEM-05: the reservation used to be the whole ceiling, which charged every
 * running server twice (once for what it used, once for what it might still
 * take).
 *
 * The memory the running servers have taken already has NO row of its own:
 * it is already subtracted from the free memory of the machine, which is why
 * the panel shows the AVAILABLE memory and not "free minus used". "Reserved"
 * is neither their usage nor their ceiling - it is the room they may still
 * take. The reservation is only shown when there is one: a row that always
 * says "reserved 0 MB" is noise.
 *
 * The panel shows TWO bands (PRD-v5.1 MEM-07): the typical one above ("the
 * server needs 651 MB, the machine has 1206 MB") and the worst one below
 * ("if this server takes its ceiling of 2048 MB, the machine will be left
 * with -842 MB"). One band alone is a promise the machine may not keep: the
 * gate judges the estimate, but the server may grow into its ceiling.
 *
 * The PRESSURE MARGIN is the third number of the host (`safeAvailableBytes`):
 * the memory the machine has left when the running servers are charged with
 * their CONFIRMED footprint. The pressure valve works with that number, the
 * gate and the accounting with the other one. The row appears only when the
 * two numbers differ: a row that says the same thing twice is noise.
 * @param {{t: (key: string) => string}} store the store of the plugin
 * @param {object | null} resources the memory snapshot of the host
 * @returns {{availableMB: number|null, needMB: number|null, reservedMB: number, text: string, worstMB: number|null, worstText: string, safeAvailableMB: number|null}} the numbers
 */
export function memoryFacts(store, resources) {
  const t = store.t
  if (resources === null || resources === undefined) {
    return { availableMB: null, needMB: null, reservedMB: 0, text: '—', worstMB: null, worstText: '', safeAvailableMB: null }
  }
  const mib = 1024 * 1024
  const availableMB = Math.round((resources.availableBytes ?? resources.freeBytes ?? 0) / mib)
  const needMB = Math.round(resources.needMB ?? 0)
  const reservedMB = Math.round((resources.reservedBytes ?? 0) / mib)
  const text = `${t('lsp.diagnostics.memoryAvailable')} ${availableMB} MB · ${t('lsp.diagnostics.memoryNeed')} ${needMB} MB`
    + (reservedMB > 0 ? ` · ${t('lsp.diagnostics.memoryReserved')} ${reservedMB} MB` : '')
  const worstBytes = Number.isFinite(resources.worstCaseBytes) ? resources.worstCaseBytes : null
  const ceilingMB = Number.isFinite(resources.ceilingMB) ? resources.ceilingMB : null
  const worstMB = worstBytes === null ? null : Math.round(worstBytes / mib)
  const worstText = worstMB === null || ceilingMB === null
    ? ''
    : interpolate(t('lsp.diagnostics.memoryWorstText'), { ceiling: ceilingMB, left: worstMB })
  const safeBytes = Number.isFinite(resources.safeAvailableBytes) ? resources.safeAvailableBytes : null
  const safeMB = safeBytes === null ? null : Math.round(safeBytes / mib)
  const safeAvailableMB = safeMB !== null && safeMB < availableMB ? safeMB : null
  return { availableMB, needMB, reservedMB, text, worstMB, worstText, safeAvailableMB }
}

/**
 * The host states in which the client session shows "connecting…".
 *
 * Only "ready" and "building": the label of "starting" and "restarting"
 * carries the elapsed time, and the client session cannot be ready during
 * them anyway.
 */
const HOST_CONNECTING_STATES = ['ready', 'building']

/**
 * How long the session has been coming up.
 * @param {object} lsp the `lsp` slice of the state
 * @returns {{minutes: number, seconds: number}|null} the two numbers
 */
function waitedSince(lsp) {
  const startedAt = typeof lsp?.startedAt === 'number' && lsp.startedAt > 0 ? lsp.startedAt : 0
  if (startedAt === 0) return null
  return waitedFor(Date.now() - startedAt)
}

/**
 * How long the CLIENT has been waiting for its session.
 *
 * The client reports when it started waiting (`clientSince`), and that is
 * the time the user cares about: the age of the host's session says how long
 * the SERVER has been up, which is a different question.
 * @param {object} lsp the `lsp` slice of the state
 * @returns {{minutes: number, seconds: number}|null} the two numbers
 */
function waitedSinceClient(lsp) {
  const since = typeof lsp?.clientSince === 'number' && lsp.clientSince > 0 ? lsp.clientSince : 0
  if (since > 0) return waitedFor(Date.now() - since)
  return waitedSince(lsp)
}

/**
 * The semantic-analysis status of the plugin.
 *
 * The host owns the state machine; this only maps it to a label, a tone and
 * an optional action. Two sources are combined: the state the host reports
 * and the health the client measured - a server that says "ready" while
 * every semantic request fails is not ready.
 *
 * @param {{t: (key: string) => string}} store the store of the plugin
 * @param {object} state the snapshot of the plugin
 * @returns {{key: string, text: string, tone: 'idle'|'warn'|'ok'|'error', title: string, detail: string, action: string|null}} the view
 */
export function lspStatusView(store, state) {
  const t = store.t
  const lsp = state?.lsp ?? {}
  const settingsLsp = state?.settings?.lsp ?? {}
  const language = typeof lsp.languageId === 'string' ? lsp.languageId : ''
  const current = typeof lsp.state === 'string' && lsp.state !== '' ? lsp.state : 'idle'
  const detail = typeof lsp.detail === 'string' ? lsp.detail : ''
  const base = { title: t('lsp.statusTitle'), detail, action: null }
  // A poll that failed leaves the client with a value that may be minutes
  // old: showing that value is exactly what made the status bar lie.
  if (state?.lspStatusStale === true) {
    return { ...base, key: 'unknown', text: t('lsp.status.unknown'), tone: 'idle' }
  }
  if (settingsLsp.enabled === false || lsp.enabled === false || current === 'disabled') {
    return { ...base, key: 'disabled', text: t('lsp.status.disabled'), tone: 'idle' }
  }
  if (lsp.cancelling === true || current === 'cancelling') {
    return {
      ...base,
      key: 'cancelling',
      text: label(t, 'lsp.status.cancelling', t('lsp.status.cancelled')),
      tone: 'idle',
    }
  }
  const isWorkspaceOff = current === 'workspaceOff'
    || (current === 'idle' && (
      (typeof store.lspWorkspaceDefault === 'function' && store.lspWorkspaceDefault(state?.root) === 'conservative')
      || (typeof store.isProjectIndexPaused === 'function' && store.isProjectIndexPaused(state?.root))
    ))
  if (!isWorkspaceOff && lsp.rebuilding === true) {
    return {
      ...base,
      key: 'rebuilding',
      text: label(t, 'lsp.status.rebuilding', t('lsp.diagnostics.rebuilding')),
      tone: 'warn',
      action: 'diagnostics',
    }
  }
  const clientState = typeof lsp.clientState === 'string' ? lsp.clientState : ''
  const clientDetail = typeof lsp.clientDetail === 'string' ? lsp.clientDetail : ''
  // A language without a server is a different state than a failing server:
  // the user has to install something, so the item points at the settings.
  // A language that the user switched off is not missing.
  const canonicalLang = canonicalRegistryLanguage(language)
  const jobs = state?.toolchainJobs ?? {}
  const activeInstallJob = (canonicalLang !== '' && jobs[canonicalLang]?.status === 'running')
    ? jobs[canonicalLang]
    : Object.values(jobs).find(job => job?.status === 'running')
  if (activeInstallJob) {
    const pct = Number.isFinite(activeInstallJob.percent) ? activeInstallJob.percent : 0
    return {
      ...base,
      key: 'installing',
      text: interpolate(
        label(t, 'lsp.toolchain.installingStatus', 'Installing {language} LSP ({percent}%)…'),
        { language: activeInstallJob.languageId, percent: pct },
      ),
      tone: 'warn',
      detail: activeInstallJob.message || '',
      installingLanguage: activeInstallJob.languageId,
    }
  }
  const missing = (lsp.servers?.missing ?? []).filter(entry => typeof entry?.languageId === 'string' && entry.enabled !== false)
  const missingHere = missing.find(entry => entry.languageId === canonicalLang)
  const missingOnly = missingHere ?? (missing.length === 1 ? missing[0] : undefined)
  if (missingOnly !== undefined && current !== 'ready' && current !== 'building' && current !== 'starting') {
    return {
      ...base,
      key: 'missing',
      text: interpolate(t('lsp.status.missing'), { language: missingOnly.languageId }),
      tone: 'idle',
      action: 'settings',
      title: interpolate(t('lsp.serverMissing'), { language: missingOnly.languageId }),
      missingEntry: missingOnly,
    }
  }
  // The state of the client session wins over a host that claims to be fine:
  // a dead session means that the semantic features do not work, whatever the
  // host says about its process.
  if (clientState === 'failed' && LSP_HOST_HEALTHY_STATES.includes(current)) {
    return {
      ...base,
      key: 'sessionFailed',
      text: t('lsp.status.sessionFailed'),
      tone: 'error',
      action: 'diagnostics',
      detail: clientDetail === '' ? base.detail : clientDetail,
    }
  }
  if (clientState === 'starting' && HOST_CONNECTING_STATES.includes(current)) {
    const waited = waitedSinceClient(lsp)
    const waitedText = waited === null
      ? ''
      : formatWaited(waited.minutes, waited.seconds, isChineseText(t('lsp.status.sessionConnecting')) ? 'zh' : 'en')
    const hostText = current === 'building' ? t('lsp.status.building') : ''
    return {
      ...base,
      key: 'sessionConnecting',
      text: t('lsp.status.sessionConnecting'),
      tone: 'idle',
      detail: base.detail === '' ? (waitedText !== '' ? waitedText : hostText) : base.detail,
    }
  }
  if (clientState === 'idle' && LSP_HOST_HEALTHY_STATES.includes(current)) {
    // There is NO client session, and the host still says the server is
    // alive: the bar has to say so - "connecting…" and "ready" would both be
    // lies.
    return {
      ...base,
      key: 'sessionIdle',
      text: t('lsp.status.sessionIdle'),
      tone: 'warn',
      action: 'diagnostics',
    }
  }
  const failures = Number.isFinite(lsp.consecutiveFailures) ? lsp.consecutiveFailures : 0
  const timeouts = Number.isFinite(lsp.consecutiveTimeouts) ? lsp.consecutiveTimeouts : 0
  switch (current) {
    case 'starting':
    case 'restarting': {
      const waited = waitedSince(lsp)
      if (waited === null) {
        const plain = current === 'starting' ? t('lsp.status.starting') : t('lsp.status.restarting')
        return { ...base, key: current, text: plain, tone: 'idle' }
      }
      const template = current === 'starting' ? t('lsp.status.startingWait') : t('lsp.status.restartingWait')
      return {
        ...base,
        key: current,
        text: interpolate(template, { minutes: waited.minutes, seconds: waited.seconds }),
        tone: 'idle',
        detail: base.detail === ''
          ? formatWaited(waited.minutes, waited.seconds, isChineseText(template) ? 'zh' : 'en')
          : base.detail,
      }
    }
    case 'building':
      return { ...base, key: 'building', text: t('lsp.status.building'), tone: 'warn' }
    case 'cancelling':
      return {
        ...base,
        key: 'cancelling',
        text: label(t, 'lsp.status.cancelling', t('lsp.status.cancelled')),
        tone: 'idle',
      }
    case 'ready':
      if (failures >= LSP_UNSTABLE_FAILURES || timeouts >= LSP_UNSTABLE_TIMEOUTS) {
        const text = timeouts >= LSP_UNSTABLE_TIMEOUTS
          ? interpolate(t('lsp.status.unstableTimeout'), { count: timeouts })
          : interpolate(t('lsp.status.unstable'), { count: failures })
        return { ...base, key: 'unstable', text, tone: 'warn', action: 'diagnostics' }
      }
      if (lsp.buildingProgram === true) {
        return { ...base, key: 'buildingProgram', text: t('lsp.status.buildingProgram'), tone: 'warn' }
      }
      return { ...base, key: 'ready', text: t('lsp.status.ready'), tone: 'ok' }
    case 'crashed':
      return { ...base, key: 'crashed', text: t('lsp.status.crashed'), tone: 'error', action: 'crash' }
    case 'cancelled':
      return { ...base, key: 'cancelled', text: t('lsp.status.cancelled'), tone: 'warn', action: 'diagnostics' }
    case 'degraded':
      return { ...base, key: 'degraded', text: t('lsp.status.degraded'), tone: 'warn', action: 'diagnostics' }
    case 'failed':
      return { ...base, key: 'failed', text: t('lsp.status.failed'), tone: 'error', action: 'diagnostics' }
    case 'workspaceOff':
      return {
        ...base,
        key: 'workspaceOff',
        text: t('lsp.status.workspaceOff'),
        tone: 'idle',
        action: 'diagnostics',
        detail: t('lsp.workspaceOffHint'),
      }
    case 'idle':
      // When the USER chose the basic mode for this project, the status says
      // so as well (PRD-v5.1 WS-04): a grey dot with no reason reads like a
      // broken feature.
      if ((typeof store.lspWorkspaceDefault === 'function'
        && store.lspWorkspaceDefault(state?.root) === 'conservative')
        || (typeof store.isProjectIndexPaused === 'function'
          && store.isProjectIndexPaused(state?.root))) {
        return {
          ...base,
          key: 'workspaceOff',
          text: t('lsp.status.workspaceOff'),
          tone: 'idle',
          action: 'diagnostics',
          detail: t('lsp.workspaceOffHint'),
        }
      }
      return { ...base, key: 'idle', text: t('lsp.status.idle'), tone: 'idle', action: 'diagnostics' }
    case 'suspended':
      return { ...base, key: 'suspended', text: t('lsp.status.suspended'), tone: 'idle', action: 'diagnostics' }
    default:
      return { ...base, key: 'idle', text: t('lsp.status.idle'), tone: 'idle', action: 'diagnostics' }
  }
}

/**
 * The transient notice of the plugin.
 *
 * The plugin has no surface of its own: it is rendered inside the surfaces
 * of the core (the status bar) or inside its own settings page (the degraded
 * mode). The notice is therefore drawn by the component that owns the
 * surface, and it disappears on its own.
 *
 * @param {{store: object, state: object}} props the store and its snapshot
 * @returns {React.ReactElement | null} the notice
 */
export function Toast({ store, state }) {
  const toast = state?.toast ?? null
  if (toast === null) return null
  return React.createElement('div', { className: `iwb-toast iwb-toast-${toast.kind ?? 'info'}`, role: 'status' },
    React.createElement('span', { className: 'iwb-toast-text' }, toast.text),
    toast.detail === '' || toast.detail === undefined
      ? null
      : React.createElement('span', { className: 'iwb-toast-detail' }, toast.detail))
}

/**
 * The semantic-analysis item of the status bar.
 *
 * The item is always visible: a missing capability has to be visible, not
 * hidden. The dot carries the state by its colour, and the label folds away
 * in a narrow pane - the stylesheet owns that part.
 *
 * @param {{store: object, state: object, onOpenSettings?: Function, onOpenDiagnostics?: Function}} props the store and its snapshot
 * @returns {React.ReactElement} the item
 */
export function LspStatus({ store, state, onOpenSettings, onOpenDiagnostics }) {
  const t = store.t
  const lsp = state.lsp ?? {}
  const view = lspStatusView(store, state)
  const cancelAfter = state.settings?.lsp?.cancelAfterMs ?? 60000
  const startedAt = typeof lsp.startedAt === 'number' ? lsp.startedAt : 0
  const cancellable = lsp.cancellable === true
    || (startedAt > 0 && Date.now() - startedAt > cancelAfter)
  const showCancel = lsp.cancelling !== true && showCancelButton(lsp.state, cancellable, lsp.buildingProgram === true)
  const showRebuild = showRebuildButton(view.key, lsp)
  const showReconnect = showReconnectButton(view.key, lsp.clientState)
  const tone = view.tone === 'ok' ? ' iwb-lsp-status-ready'
    : (view.tone === 'warn' ? ' iwb-lsp-status-warn' : (view.tone === 'error' ? ' iwb-lsp-status-error' : ' iwb-lsp-status-muted'))
  const title = view.detail === '' ? view.title : `${view.title} — ${view.detail}`
  const onClick = view.action === 'settings'
    ? () => { onOpenSettings?.() }
    : (view.action === 'crash' ? () => { store.toast('error', t('lsp.crashedToast'), view.detail) }
      : (view.action === 'diagnostics' ? () => { onOpenDiagnostics?.() } : undefined))
  return React.createElement('span', {
    className: `iwb-status-item iwb-lsp-status${tone}`,
    title,
    'data-lsp-state': view.key,
    style: onClick === undefined ? undefined : { cursor: 'pointer' },
    onClick,
  },
    React.createElement('span', { className: 'iwb-lsp-status-dot' }),
    React.createElement('span', { className: 'iwb-lsp-status-label' }, view.text),
    showCancel
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-cancel',
          title: t('lsp.cancelIndex'),
          onClick: event => {
            event.stopPropagation()
            void store.cancelLspIndex()
          },
        }, t('lsp.cancelIndex'))
      : null,
    showRebuild
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-cancel',
          title: t('lsp.rebuildIndex'),
          onClick: event => {
            event.stopPropagation()
            void store.restartLsp()
          },
        }, t('lsp.rebuildIndex'))
      : null,
    showReconnect
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-cancel',
          title: t('lsp.reconnect'),
          onClick: event => {
            event.stopPropagation()
            void store.reconnectLsp()
          },
        }, t('lsp.reconnect'))
      : null,
    view.key === 'workspaceOff' && typeof store.enableWorkspaceIndex === 'function'
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-cancel iwb-lsp-install-pill',
          title: t('lsp.workspaceOffHint'),
          onClick: event => {
            event.stopPropagation()
            void store.enableWorkspaceIndex()
          },
        }, label(t, 'lsp.enableProjectIndex', '启用索引'))
      : null,
    view.key === 'missing' && view.missingEntry?.toolchain?.installable === true && typeof store.installToolchain === 'function'
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-cancel iwb-lsp-install-pill',
          title: view.missingEntry.toolchain?.prerequisiteHint || t('lsp.toolchain.installBtn'),
          onClick: event => {
            event.stopPropagation()
            void store.installToolchain(view.missingEntry.languageId)
          },
        }, label(t, 'lsp.toolchain.installBtn', 'One-Click Install'))
      : null,
    view.key === 'installing' && view.installingLanguage && typeof store.cancelToolchainInstall === 'function'
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-cancel',
          title: t('common.cancel'),
          onClick: event => {
            event.stopPropagation()
            void store.cancelToolchainInstall(view.installingLanguage)
          },
        }, label(t, 'common.cancel', 'Cancel'))
      : null,
  )
}

const TRIVIAL_DIAGNOSTIC_DETAILS = new Set([
  'ready', 'idle', 'ok', 'connected', 'starting', 'building', 'restarting',
])

/**
 * Format or localize standard non-error lifecycle `detail` strings from the
 * host while preserving arbitrary technical error messages verbatim.
 * @param {string} rawDetail
 * @param {Function} t
 * @returns {string}
 */
export function formatDiagnosticReason(rawDetail, t) {
  const trimmed = typeof rawDetail === 'string' ? rawDetail.trim() : ''
  if (trimmed === '' || TRIVIAL_DIAGNOSTIC_DETAILS.has(trimmed.toLowerCase())) return ''
  const isZh = typeof t === 'function' && t('lsp.diagnostics.title') === '语义分析诊断'
  if (!isZh) return trimmed

  const lower = trimmed.toLowerCase()
  if (lower === 'cancelled' || lower === 'cancelling') {
    return '已手动停止当前项目的语义索引构建（非故障，基础符号导航仍可用）。'
  }
  if (lower.startsWith('the language server was released to reclaim memory after a period of inactivity')) {
    return '语言服务器因空闲已自动休眠并释放内存（非故障，编辑或查询代码时将自动唤醒）。'
  }
  if (lower.includes('focus-switch') || lower.includes('focus switch')) {
    return '切换至其他语言后，后台语言服务器已自动休眠以节省内存（非故障）。'
  }
  const pressureMatch = trimmed.match(
    /^the machine had (-?\d+) MB of memory left for the running language servers - below the (\d+) MB floor/i,
  )
  if (pressureMatch !== null) {
    return `系统安全可用余量（${pressureMatch[1]} MB）低于保护阈值（${pressureMatch[2]} MB），已自动休眠低优先级语言服务器释放内存（非故障）。`
  }
  return trimmed
}

/**
 * Pick a calm info/warn/error visual tone for the diagnostics Reason callout
 * so intentional idle sleep or manual stop is never painted in alarming red.
 * @param {string} rawDetail
 * @param {string} current
 * @param {string} viewTone
 * @param {number} [failures]
 * @param {number} [timeouts]
 * @returns {'info' | 'warn' | 'error'}
 */
export function diagnosticReasonTone(rawDetail, current, viewTone, failures = 0, timeouts = 0) {
  const lower = typeof rawDetail === 'string' ? rawDetail.toLowerCase() : ''
  if (
    lower.includes('(this is not a failure)')
    || lower.startsWith('the language server was released to reclaim memory')
    || lower === 'cancelled'
    || lower === 'cancelling'
    || lower.includes('focus-switch')
  ) {
    return 'info'
  }
  if (viewTone === 'error' || current === 'failed' || current === 'crashed' || failures > 0) {
    return 'error'
  }
  if (viewTone === 'warn' || current === 'degraded' || timeouts > 0) {
    return 'warn'
  }
  return 'info'
}

/**
 * The diagnostics panel of the semantic analysis.
 *
 * The toast tells the user in one localized sentence; the panel carries the
 * exact technical reason the host reported - it is the only place where it
 * is readable.
 *
 * @param {{store: object, state: object, onOpenSettings?: Function, onClose?: Function}} props the store and its snapshot
 * @returns {React.ReactElement} the panel
 */
export function LspDiagnosticsModal({ store, state, onOpenSettings, onClose }) {
  const t = store.t
  const lsp = state?.lsp ?? {}
  const view = lspStatusView(store, state ?? {})
  const resources = lsp.resources ?? null
  const facts = memoryFacts(store, resources)
  const current = typeof lsp.state === 'string' && lsp.state !== '' ? lsp.state : 'idle'
  const failures = Number.isFinite(lsp.consecutiveFailures) ? lsp.consecutiveFailures : 0
  const timeouts = Number.isFinite(lsp.consecutiveTimeouts) ? lsp.consecutiveTimeouts : 0
  const currentRoot = typeof state?.root === 'string' ? state.root : ''
  const projectPaused = currentRoot !== ''
    && ((typeof store.isProjectIndexPaused === 'function' && store.isProjectIndexPaused(currentRoot))
      || (typeof store.lspWorkspaceDefault === 'function' && store.lspWorkspaceDefault(currentRoot) === 'conservative'))
  const explicitPolicy = currentRoot !== '' && typeof store.lspWorkspaceDefault === 'function'
    ? store.lspWorkspaceDefault(currentRoot)
    : null

  useEffect(() => {
    store.loadLspResources?.()
  }, [store])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  // Strip the leading "语义分析：" / "Semantic analysis: " prefix for the compact badge
  const shortStatusText = String(view.text ?? current).replace(/^[^:：]+[:：]\s*/, '') || current
  const toneClass = view.tone === 'ok'
    ? 'iwb-tone-ok'
    : (view.tone === 'warn' ? 'iwb-tone-warn' : (view.tone === 'error' ? 'iwb-tone-error' : 'iwb-tone-idle'))
  const langId = typeof lsp.languageId === 'string' && lsp.languageId !== '' ? lsp.languageId : ''

  // Suppress trivial state-echo strings ("ready", "idle", "ok") in the failure/reason row
  const rawDetail = typeof lsp.detail === 'string' ? lsp.detail.trim() : ''
  const meaningfulReason = formatDiagnosticReason(rawDetail, t)
  const reasonTone = diagnosticReasonTone(rawDetail, current, view.tone, failures, timeouts)

  const sqlite = state?.sqliteIndex
  const coldReady = sqlite?.available === true && (Number(sqlite.symbolCount) > 0 || Number(sqlite.fileCount) > 0)
  const coldBackendLabel = sqlite?.backend === 'codegraph' ? 'CodeGraph' : 'SQLite'

  const rows = [
    React.createElement('div', { key: 'state', className: 'iwb-lsp-diag-row' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, t('lsp.diagnostics.state')),
      React.createElement('div', { className: 'iwb-lsp-diag-value iwb-lsp-diag-inline' },
        React.createElement('span', { className: `iwb-lsp-diag-status-pill ${toneClass}` },
          React.createElement('span', { className: 'iwb-lsp-diag-dot' }),
          shortStatusText,
        ),
        langId !== ''
          ? React.createElement('code', { className: 'iwb-lsp-diag-code-chip' }, languageLabel(langId))
          : null,
        React.createElement('code', { className: 'iwb-lsp-diag-code-chip iwb-muted-chip' }, current),
      )),
    React.createElement('div', { key: 'health', className: 'iwb-lsp-diag-row' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, t('lsp.diagnostics.health')),
      React.createElement('div', { className: 'iwb-lsp-diag-value iwb-lsp-diag-inline' },
        React.createElement('span', { className: 'iwb-lsp-diag-num' }, `${failures} / ${timeouts}`),
        failures === 0 && timeouts === 0
          ? React.createElement('span', { className: 'iwb-lsp-diag-subbadge iwb-tone-ok' }, t('lsp.diagnostics.healthy'))
          : null,
      )),
  ]

  if (meaningfulReason !== '') {
    rows.push(React.createElement('div', { key: 'reason', className: 'iwb-lsp-diag-row iwb-lsp-diag-row-top' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, t('lsp.diagnostics.reason')),
      React.createElement('div', { className: 'iwb-lsp-diag-value' },
        React.createElement('div', {
          className: `iwb-lsp-diag-reason-box iwb-reason-${reasonTone}`,
        }, meaningfulReason),
      )))
  }

  if (facts.text !== '') {
    rows.push(React.createElement('div', { key: 'memory', className: 'iwb-lsp-diag-row iwb-lsp-diag-row-top' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, t('lsp.diagnostics.memory')),
      React.createElement('div', { className: 'iwb-lsp-diag-value iwb-lsp-diag-stack' },
        React.createElement('span', { className: 'iwb-lsp-diag-num' }, facts.text),
        facts.worstText !== ''
          ? React.createElement('span', { className: 'iwb-lsp-diag-subtext' }, facts.worstText)
          : null,
      )))
  }

  if (facts.safeAvailableMB !== null) {
    rows.push(React.createElement('div', { key: 'margin', className: 'iwb-lsp-diag-row' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, t('lsp.diagnostics.memorySafeAvailable')),
      React.createElement('span', { className: 'iwb-lsp-diag-value iwb-lsp-diag-num' }, `${facts.safeAvailableMB} MB`)))
  }

  if (coldReady) {
    rows.push(React.createElement('div', { key: 'cold-index', className: 'iwb-lsp-diag-row' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, label(t, 'lsp.diagnostics.coldIndex', '本地符号库')),
      React.createElement('span', { className: 'iwb-lsp-diag-value' },
        interpolate(
          label(t, 'lsp.diagnostics.coldIndexReady', '{backend} 已就绪（{symbols} 个符号 · {files} 个文件）'),
          { backend: coldBackendLabel, symbols: sqlite.symbolCount ?? 0, files: sqlite.fileCount ?? 0 },
        ))))
  }

  if (currentRoot !== '') {
    const policyText = projectPaused
      ? label(t, 'lsp.diagnostics.policyPaused', '本项目已停用')
      : (explicitPolicy === 'build'
          ? label(t, 'lsp.diagnostics.policyEnabled', '已启用')
          : label(t, 'lsp.diagnostics.policyOnDemand', '按需启用'))
    const policyTone = projectPaused ? 'iwb-tone-warn' : (explicitPolicy === 'build' ? 'iwb-tone-ok' : 'iwb-tone-brand')
    rows.push(React.createElement('div', { key: 'project-policy', className: 'iwb-lsp-diag-row iwb-lsp-diag-row-top' },
      React.createElement('span', { className: 'iwb-lsp-diag-label' }, label(t, 'lsp.diagnostics.projectPolicy', '当前项目策略')),
      React.createElement('div', { className: 'iwb-lsp-diag-value iwb-lsp-diag-stack' },
        React.createElement('div', { className: 'iwb-lsp-diag-inline' },
          React.createElement('span', { className: `iwb-lsp-diag-subbadge ${policyTone}` }, policyText),
        ),
        React.createElement('code', { className: 'iwb-lsp-diag-path', title: currentRoot }, currentRoot),
      )))
  }

  const stderrLines = Array.isArray(lsp.stderrLines) ? lsp.stderrLines.filter(Boolean) : []
  const isActivelyIndexing = ['starting', 'building', 'restarting'].includes(current)
    || (current === 'ready' && lsp.buildingProgram === true)
    || lsp.rebuilding === true
  const canCancelBuild = !projectPaused
    && isActivelyIndexing
    && lsp.cancelling !== true
    && typeof store.cancelLspIndex === 'function'
  const canRestart = !projectPaused
    && !isActivelyIndexing
    && lsp.cancelling !== true
    && typeof store.restartLsp === 'function'

  return React.createElement('div', {
    className: 'iwb-modal-backdrop iwb-lsp-diag-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) onClose?.() },
  },
    React.createElement('div', {
      className: 'iwb-modal iwb-lsp-diagnostics',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('lsp.diagnostics.title'),
    },
      React.createElement('div', { className: 'iwb-lsp-diag-head' },
        React.createElement('div', { className: 'iwb-lsp-diag-title-group' },
          React.createElement('h2', { className: 'iwb-lsp-diag-title' }, t('lsp.diagnostics.title')),
        ),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-lsp-diag-close',
          title: label(t, 'common.close', '关闭'),
          'aria-label': label(t, 'common.close', '关闭'),
          onClick: () => { onClose?.() },
        }, '✕'),
      ),
      React.createElement('div', { className: 'iwb-lsp-diagnostics-body' },
        React.createElement('div', { className: 'iwb-lsp-diag-card' }, rows),
        stderrLines.length > 0
          ? React.createElement('div', { className: 'iwb-lsp-diag-log-section' },
              React.createElement('div', { className: 'iwb-lsp-diag-log-title' }, t('lsp.diagnostics.stderr')),
              React.createElement('pre', { className: 'iwb-lsp-diagnostics-logs' }, stderrLines.slice(-40).join('\n')),
            )
          : null,
      ),
      React.createElement('div', { className: 'iwb-lsp-diag-actions' },
        React.createElement('div', { className: 'iwb-lsp-diag-actions-left' },
          currentRoot !== '' && typeof store.enableWorkspaceIndex === 'function'
            ? (projectPaused
                ? React.createElement('button', {
                    type: 'button',
                    className: 'iwb-textbtn iwb-primary',
                    onClick: () => {
                      onClose?.()
                      void store.enableWorkspaceIndex(currentRoot)
                    },
                  }, label(t, 'lsp.enableProjectIndex', '启用索引'))
                : React.createElement('button', {
                    type: 'button',
                    className: 'iwb-textbtn',
                    onClick: () => {
                      onClose?.()
                      void store.disableWorkspaceIndex?.(currentRoot)
                    },
                  }, label(t, 'lsp.disableProjectIndex', '停用本项目索引')))
            : null,
          canCancelBuild
            ? React.createElement('button', {
                type: 'button',
                className: 'iwb-textbtn iwb-danger',
                onClick: () => {
                  onClose?.()
                  void store.cancelLspIndex()
                },
              }, t('lsp.cancelIndex'))
            : null,
          canRestart
            ? React.createElement('button', {
                type: 'button',
                className: 'iwb-textbtn',
                onClick: () => {
                  onClose?.()
                  void store.restartLsp()
                },
              }, t('lsp.rebuildIndex'))
            : null,
        ),
        React.createElement('div', { className: 'iwb-lsp-diag-actions-right' },
          onOpenSettings
            ? React.createElement('button', {
                type: 'button',
                className: 'iwb-textbtn',
                onClick: () => { onClose?.(); onOpenSettings() },
              }, t('lsp.diagnostics.settings'))
            : null,
          React.createElement('button', {
            type: 'button',
            className: `iwb-textbtn ${projectPaused ? '' : 'iwb-primary'}`.trim(),
            onClick: () => { onClose?.() },
          }, label(t, 'common.close', '关闭')),
        ),
      )))
}

export function ProblemsStatusBadge({ store, state }) {
  const problems = state?.problems
  const errors = problems?.errorCount ?? 0
  const warnings = problems?.warningCount ?? 0
  if (errors === 0 && warnings === 0 && problems?.open !== true) return null
  return React.createElement('button', {
    type: 'button',
    className: `iwb-status-item iwb-problems-pill ${errors > 0 ? 'iwb-has-errors' : (warnings > 0 ? 'iwb-has-warnings' : '')}`,
    title: `${store.t('codeintel.problemsTitle')} (Alt+6)`,
    onClick: () => store.toggleProblemsPanel?.(),
  },
    React.createElement('span', { className: 'iwb-prob-err-count' }, `E:${errors}`),
    React.createElement('span', { className: 'iwb-prob-warn-count' }, `W:${warnings}`),
  )
}

export function ProblemsModal({ store, state }) {
  const t = store.t
  const problems = state?.problems
  const open = problems?.open === true
  const [filter, setFilter] = useState('')
  const inputRef = useRef(null)

  useEffect(() => {
    if (open) {
      setFilter('')
      setTimeout(() => inputRef.current?.focus(), 0)
    }
  }, [open])

  const filtered = useMemo(() => {
    if (!open) return []
    const items = problems?.items ?? []
    const q = filter.trim().toLowerCase()
    if (q === '') return items
    return items.filter(item => item.message.toLowerCase().includes(q)
      || item.name.toLowerCase().includes(q)
      || item.source.toLowerCase().includes(q))
  }, [open, problems?.items, filter])

  if (!open) return null

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeProblemsPanel() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-problems-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('codeintel.problemsTitle'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-title' },
          `${t('codeintel.problemsTitle')} (${problems.errorCount}E / ${problems.warningCount}W)`,
        ),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: filter,
          placeholder: t('codeintel.problemsFilter'),
          onChange: event => setFilter(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Escape') {
              event.preventDefault()
              store.closeProblemsPanel()
            }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small',
          onClick: () => store.closeProblemsPanel(),
        }, t('common.close')),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        filtered.length === 0
          ? React.createElement('div', { className: 'iwb-quick-empty' }, t('codeintel.problemsEmpty'))
          : filtered.map(item => React.createElement('button', {
              key: item.id,
              type: 'button',
              className: 'iwb-quick-row iwb-problem-row',
              onClick: () => {
                store.closeProblemsPanel()
                store.openFile(item.path, { line: item.line, column: item.column })
              },
            },
              React.createElement('span', { className: `iwb-prob-sev iwb-prob-sev-${item.severity}` },
                item.severity === 'error' ? 'ERR' : item.severity === 'warning' ? 'WARN' : 'INFO',
              ),
              React.createElement('span', { className: 'iwb-problem-msg', title: item.message }, item.message),
              item.source
                ? React.createElement('span', { className: 'iwb-sym-detail' },
                    item.code ? `${item.source}(${item.code})` : item.source,
                  )
                : null,
              React.createElement('span', { className: 'iwb-spacer' }),
              React.createElement('span', { className: 'iwb-sym-line' }, `${item.name}:${item.line}:${item.column}`),
            )),
      ),
    ),
  )
}

export function QuickFixModal({ store, state }) {
  const t = store.t
  const popup = state?.quickFixPopup
  const [selectedIndex, setSelectedIndex] = useState(0)
  const containerRef = useRef(null)

  useEffect(() => {
    if (popup) {
      setSelectedIndex(0)
      setTimeout(() => containerRef.current?.focus(), 0)
    }
  }, [popup])

  if (!popup) return null
  const actions = popup.actions ?? []
  const activeIdx = Math.min(selectedIndex, Math.max(0, actions.length - 1))

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeQuickFixPopup() },
  },
    React.createElement('div', {
      ref: containerRef,
      tabIndex: 0,
      className: 'iwb-quick iwb-quickfix-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('codeintel.quickFix'),
      onKeyDown: event => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          if (actions.length > 0) setSelectedIndex((activeIdx + 1) % actions.length)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (actions.length > 0) setSelectedIndex((activeIdx - 1 + actions.length) % actions.length)
        } else if (event.key === 'Enter') {
          event.preventDefault()
          if (actions[activeIdx]) void store.applyQuickFix(actions[activeIdx])
        } else if (event.key === 'Escape') {
          event.preventDefault()
          store.closeQuickFixPopup()
        }
      },
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-title' }, t('codeintel.quickFix')),
        React.createElement('span', { className: 'iwb-spacer' }),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small',
          onClick: () => store.closeQuickFixPopup(),
        }, t('common.close')),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        actions.map((action, idx) => React.createElement('button', {
          key: `${idx}:${action.title}`,
          type: 'button',
          className: `iwb-quick-row ${idx === activeIdx ? 'iwb-selected' : ''}`,
          onMouseEnter: () => setSelectedIndex(idx),
          onClick: () => { void store.applyQuickFix(action) },
        },
          React.createElement('span', { className: 'iwb-quick-name' }, action.title),
          action.kind ? React.createElement('span', { className: 'iwb-sym-detail' }, action.kind) : null,
        )),
      ),
    ),
  )
}

export function RenameSymbolModal({ store, state }) {
  const t = store.t
  const popup = state?.renamePopup
  const [name, setName] = useState('')
  const inputRef = useRef(null)

  useEffect(() => {
    if (popup) {
      setName(popup.initialName ?? '')
      setTimeout(() => {
        inputRef.current?.focus()
        inputRef.current?.select?.()
      }, 0)
    }
  }, [popup])

  if (!popup) return null

  return React.createElement('div', {
    className: 'iwb-modal-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeRenamePopup() },
  },
    React.createElement('div', { className: 'iwb-modal', role: 'dialog', 'aria-modal': 'true' },
      React.createElement('h2', null, `${t('codeintel.renameSymbol')} · ${popup.initialName}`),
      React.createElement('label', { className: 'iwb-field' },
        React.createElement('span', null, t('codeintel.renamePlaceholder')),
        React.createElement('input', {
          ref: inputRef,
          value: name,
          disabled: popup.busy === true,
          onChange: event => setName(event.target.value),
          onKeyDown: event => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              void store.submitRenameSymbol(name)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeRenamePopup()
            }
          },
        }),
      ),
      React.createElement('div', { className: 'iwb-modal-actions' },
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn',
          onClick: () => store.closeRenamePopup(),
        }, t('common.cancel')),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-primary',
          disabled: popup.busy === true || name.trim() === '' || name.trim() === popup.initialName,
          onClick: () => { void store.submitRenameSymbol(name) },
        }, t('codeintel.renameApply')),
      ),
    ),
  )
}

export function MissingToolchainPrompt({ store, state }) {
  const t = store.t
  const prompt = state?.missingToolchainPrompt ?? null
  if (!prompt) return null
  const job = state?.toolchainJobs?.[prompt.languageId]
  if (job?.status === 'running') return null

  const langBrand = languageLabel(prompt.languageId)
  return React.createElement('div', {
    className: 'iwb-toolchain-banner',
    role: 'region',
    'aria-label': interpolate(label(t, 'lsp.toolchain.promptTitle', 'Missing {language} language server ({command})'), {
      language: langBrand,
      command: prompt.command,
    }),
  },
    React.createElement('div', { className: 'iwb-toolchain-banner-head' },
      React.createElement('span', null,
        interpolate(label(t, 'lsp.toolchain.promptTitle', 'Missing {language} language server ({command})'), {
          language: langBrand,
          command: prompt.command,
        }),
      ),
      React.createElement('button', {
        type: 'button',
        className: 'iwb-textbtn iwb-small',
        onClick: () => store.dismissMissingToolchainPrompt?.(false),
      }, label(t, 'common.close', 'Close')),
    ),
    React.createElement('div', { className: 'iwb-toolchain-banner-meta' },
      label(t, 'lsp.toolchain.promptBody', 'Download and install into your DSH profile toolchain directory automatically.'),
      Number.isFinite(prompt.approxSizeMB)
        ? ` (${interpolate(label(t, 'lsp.toolchain.promptSize', 'Approx. {size} MB'), { size: prompt.approxSizeMB })})`
        : '',
    ),
    prompt.prerequisiteHint
      ? React.createElement('div', { className: 'iwb-toolchain-banner-prereq' }, prompt.prerequisiteHint)
      : null,
    React.createElement('div', { className: 'iwb-toolchain-banner-actions' },
      React.createElement('button', {
        type: 'button',
        className: 'iwb-textbtn iwb-small iwb-primary',
        disabled: prompt.languageId === 'go' && prompt.prerequisiteOk === false,
        onClick: () => { void store.installToolchain?.(prompt.languageId) },
      }, label(t, 'lsp.toolchain.installBtn', 'One-Click Install')),
      React.createElement('button', {
        type: 'button',
        className: 'iwb-textbtn iwb-small',
        onClick: () => store.openImportToolchainPopup?.(prompt.languageId, prompt.command),
      }, label(t, 'lsp.toolchain.importBtn', 'Import Local…')),
      React.createElement('button', {
        type: 'button',
        className: 'iwb-textbtn iwb-small',
        onClick: () => store.dismissMissingToolchainPrompt?.(true),
      }, label(t, 'lsp.toolchain.promptDontAsk', "Don't ask again")),
    ),
  )
}

export function ImportToolchainModal({ store, state }) {
  const t = store.t
  const popup = state?.importToolchainPopup ?? null
  const [sourcePath, setSourcePath] = useState('')
  const inputRef = useRef(null)

  useEffect(() => {
    if (popup) {
      setSourcePath('')
      setTimeout(() => inputRef.current?.focus(), 0)
    }
  }, [popup?.languageId])

  if (!popup) return null

  return React.createElement('div', {
    className: 'iwb-modal-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeImportToolchainPopup?.() },
  },
    React.createElement('div', { className: 'iwb-modal', role: 'dialog', 'aria-modal': 'true' },
      React.createElement('h2', null, `${label(t, 'lsp.toolchain.importTitle', 'Import Local Language Server')} · ${languageLabel(popup.languageId)} (${popup.command})`),
      React.createElement('label', { className: 'iwb-field' },
        React.createElement('span', null, label(t, 'lsp.toolchain.importHint', 'Local archive or binary path:')),
        React.createElement('input', {
          ref: inputRef,
          value: sourcePath,
          disabled: popup.busy === true,
          placeholder: label(t, 'lsp.toolchain.importPlaceholder', ''),
          onChange: event => setSourcePath(event.target.value),
          onKeyDown: event => {
            event.stopPropagation()
            if (event.key === 'Enter' && sourcePath.trim() !== '') {
              event.preventDefault()
              void store.submitImportToolchain?.(sourcePath)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeImportToolchainPopup?.()
            }
          },
        }),
      ),
      popup.error
        ? React.createElement('div', { className: 'iwb-toolchain-banner-prereq' }, popup.error)
        : null,
      React.createElement('div', { className: 'iwb-modal-actions' },
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn',
          onClick: () => store.closeImportToolchainPopup?.(),
        }, label(t, 'common.cancel', 'Cancel')),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-primary',
          disabled: popup.busy === true || sourcePath.trim() === '',
          onClick: () => { void store.submitImportToolchain?.(sourcePath) },
        }, label(t, 'lsp.toolchain.importSubmit', 'Import & Activate')),
      ),
    ),
  )
}
