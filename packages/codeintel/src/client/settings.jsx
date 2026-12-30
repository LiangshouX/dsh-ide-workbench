/**
 * The settings of the code intelligence plugin.
 *
 * The plugin owns the `lsp` section and the four semantic shortcuts; the core
 * of the workbench keeps the rest (CUT-10 / CUT-11 of PRD-v6 §4.3). The
 * group is rendered in the settings page of the core (through the
 * `settingsSection` slot of the contract) and in the native DSH settings /
 * plugin manager page.
 *
 * The settings live in `<profile>/dsh-codeintel/settings.json`.
 */
import React, { useEffect, useMemo, useState } from 'react'
import { DEFAULT_LSP_SETTINGS, IDLE_POLICIES } from '../host/settings-defaults.js'
import { DEFAULT_SHORTCUTS, memoryDecisionOf } from './store.js'
import { baseName, normalizeScopePath, sameScopePath } from './workspace-scope.js'
import { useStoreState } from './hooks.js'
import { storeOf } from './registry.js'
import { interpolate, ImportToolchainModal, Toast } from './status.jsx'

function SectionGlyph({ kind }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.4',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }
  if (kind === 'servers') {
    return React.createElement('svg', common,
      React.createElement('rect', { x: 2, y: 2.5, width: 12, height: 4.5, rx: 1.2 }),
      React.createElement('rect', { x: 2, y: 9, width: 12, height: 4.5, rx: 1.2 }),
      React.createElement('circle', { cx: 4.5, cy: 4.75, r: 0.7, fill: 'currentColor', stroke: 'none' }),
      React.createElement('circle', { cx: 4.5, cy: 11.25, r: 0.7, fill: 'currentColor', stroke: 'none' }),
    )
  }
  if (kind === 'shortcuts') {
    return React.createElement('svg', common,
      React.createElement('rect', { x: 1.75, y: 3.5, width: 12.5, height: 9, rx: 1.6 }),
      React.createElement('path', { d: 'M4.5 6.5h1M7.5 6.5h1M10.5 6.5h1M4.5 9.5h7' }),
    )
  }
  if (kind === 'advanced') {
    return React.createElement('svg', common,
      React.createElement('path', { d: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11' }),
      React.createElement('circle', { cx: 6, cy: 4.5, r: 1.4, fill: 'var(--iwb-card-fill, #fff)' }),
      React.createElement('circle', { cx: 10.5, cy: 8, r: 1.4, fill: 'var(--iwb-card-fill, #fff)' }),
      React.createElement('circle', { cx: 5, cy: 11.5, r: 1.4, fill: 'var(--iwb-card-fill, #fff)' }),
    )
  }
  return React.createElement('svg', common,
    React.createElement('path', { d: 'M8 2l1.4 3.4L12.8 6.8 9.4 8.2 8 11.6 6.6 8.2 3.2 6.8 6.6 5.4 8 2z' }),
  )
}

function ChevronGlyph() {
  return React.createElement('svg', {
    className: 'iwb-settings-adv-chevron',
    width: 13,
    height: 13,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.6',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }, React.createElement('path', { d: 'M6 4l4 4-4 4' }))
}

const LANGUAGE_BRAND_NAMES = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  python: 'Python',
  yaml: 'YAML',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
  cpp: 'C / C++',
  c: 'C',
}

function Row({ label, hint, showHint = true, compact = false, children }) {
  const hasPopupHint = showHint && typeof hint === 'string' && hint !== ''
  return React.createElement('div', {
    className: `iwb-settings-row${compact ? ' iwb-settings-row-compact' : ''}`,
    'data-has-hint': hasPopupHint ? 'true' : undefined,
  },
    React.createElement('div', { className: 'iwb-settings-label' },
      React.createElement('div', { className: 'iwb-settings-title-line' },
        React.createElement('span', { className: 'iwb-settings-title' }, label),
        hasPopupHint
          ? React.createElement('span', { className: 'iwb-settings-info-dot', 'aria-hidden': true }, 'i')
          : null,
      ),
      hint === undefined || hint === ''
        ? null
        : React.createElement('div', { className: 'iwb-settings-hint' }, hint),
    ),
    React.createElement('div', { className: 'iwb-settings-control' }, children))
}

function CapsuleSwitch({ checked, onChange, ariaLabel }) {
  return React.createElement('span', { className: 'iwb-switch' },
    React.createElement('input', {
      type: 'checkbox',
      checked,
      'aria-label': ariaLabel,
      onChange,
    }),
    React.createElement('span', { className: 'iwb-switch-thumb', 'aria-hidden': true }),
  )
}

function SectionCard({ icon = 'semantic', title, hint, badge = null, children }) {
  const items = Array.isArray(children) ? children : [children]
  return React.createElement('section', { className: 'iwb-settings-group' },
    React.createElement('div', { className: 'iwb-settings-group-head' },
      React.createElement('span', { className: 'iwb-settings-group-icon', 'aria-hidden': true },
        React.createElement(SectionGlyph, { kind: icon }),
      ),
      React.createElement('div', { className: 'iwb-settings-group-meta' },
        React.createElement('div', { className: 'iwb-settings-group-title-row' },
          React.createElement('h3', { className: 'iwb-settings-group-title' }, title),
          badge,
        ),
        hint ? React.createElement('div', { className: 'iwb-settings-group-desc' }, hint) : null,
      ),
    ),
    React.createElement('div', { className: 'iwb-settings-rows' }, ...items),
  )
}

export function DegradedNote({ store, state }) {
  const t = store.t
  if (state?.degraded !== true) return null
  return React.createElement('div', { className: 'iwb-settings-note iwb-settings-note-warn' },
    React.createElement('div', { className: 'iwb-settings-note-title' }, t('codeintel.degradedTitle')),
    React.createElement('div', { className: 'iwb-settings-note-body' }, t('codeintel.degradedBody')))
}

export function clampBudgetRatio(value) {
  const number = Number(value)
  if (value === '' || value === null || value === undefined || !Number.isFinite(number)) return 0.25
  if (number <= 0) return 0.05
  if (number > 1) return 1
  return number
}

function worstCaseText(store, resources) {
  const worstBytes = Number.isFinite(resources?.worstCaseBytes) ? resources.worstCaseBytes : null
  const ceilingMB = Number.isFinite(resources?.ceilingMB) ? resources.ceilingMB : null
  if (worstBytes === null || ceilingMB === null) return ''
  return interpolate(store.t('lsp.diagnostics.memoryWorstText'), {
    ceiling: ceilingMB,
    left: Math.round(worstBytes / (1024 * 1024)),
  })
}

function reservedMB(resources) {
  const bytes = Number.isFinite(resources?.reservedBytes) ? resources.reservedBytes : 0
  return Math.round(bytes / (1024 * 1024))
}

function memoryNowText(store, resources) {
  const t = store.t
  const mib = 1024 * 1024
  const availableBytes = Number.isFinite(resources?.availableBytes)
    ? resources.availableBytes
    : (Number.isFinite(resources?.freeBytes) ? resources.freeBytes : 0)
  const available = Math.round(availableBytes / mib)
  const need = Math.round(Number.isFinite(resources?.needMB) ? resources.needMB : 0)
  const threshold = Math.round((Number.isFinite(resources?.thresholdBytes) ? resources.thresholdBytes : 0) / mib)
  const floor = Number.isFinite(resources?.hardFloorMB) ? resources.hardFloorMB : 0
  const language = typeof resources?.languageId === 'string' && resources.languageId !== ''
    ? resources.languageId
    : t('settings.lspServersGroup')
  const state = memoryDecisionOf(resources) === 'tight'
    ? t('settings.lspMemoryState.tight')
    : (memoryDecisionOf(resources) === 'low'
      ? t('settings.lspMemoryState.low')
      : t('settings.lspMemoryState.ok'))
  return interpolate(t('settings.lspMemoryNow'), {
    available,
    language,
    need,
    state,
    threshold,
    floor,
  })
}

function labelOrFallback(t, key, fallback) {
  const value = t(key)
  return typeof value === 'string' && value !== '' && value !== key ? value : fallback
}

export function SettingsForm({ store, state }) {
  const t = store.t
  const settings = state.settings ?? {}
  const lsp = settings.lsp ?? {}
  const shortcuts = settings.shortcuts ?? {}
  const [ceilings, setCeilings] = useState({})
  const [switches, setSwitches] = useState({})

  useEffect(() => {
    void store.loadLspServers?.()
    void store.loadLspResources?.()
  }, [store])

  const resources = state.lsp?.resources ?? null
  const servers = state.lsp?.servers ?? { available: [], missing: [] }

  // Merge available, missing, and legacy disabled buckets without duplicates.
  const seenLangs = new Set()
  const languages = []
  for (const item of [
    ...(servers.available ?? []),
    ...(servers.missing ?? []),
    ...(servers.disabled ?? []),
  ]) {
    const id = typeof item?.languageId === 'string' ? item.languageId : ''
    if (id === '' || seenLangs.has(id)) continue
    seenLangs.add(id)
    languages.push(item)
  }

  const availableSet = new Set((servers.available ?? []).map(item => item?.languageId).filter(Boolean))
  const readyCount = languages.filter(item => availableSet.has(item.languageId)).length
  const missingLanguages = (servers.missing ?? []).filter(language => language?.enabled !== false)

  const writeLsp = (patch) => { void store.updateSettings({ lsp: { ...lsp, ...patch } }) }
  const writeShortcut = (name, value) => {
    void store.updateSettings({ shortcuts: { ...shortcuts, [name]: value } })
  }

  const idlePolicy = lsp.autoExit === false ? 'never' : (lsp.idlePolicy ?? 'after')
  const currentRoot = typeof state?.root === 'string' ? state.root.trim() : ''
  const workspaceRules = useMemo(() => {
    const entries = new Map()
    const defaults = (lsp.workspaceDefaults && typeof lsp.workspaceDefaults === 'object') ? lsp.workspaceDefaults : {}
    const warned = (lsp.memoryWarnedRoots && typeof lsp.memoryWarnedRoots === 'object') ? lsp.memoryWarnedRoots : {}
    for (const [pathKey, decision] of Object.entries(defaults)) {
      if (decision !== 'build' && decision !== 'conservative') continue
      const norm = normalizeScopePath(pathKey)
      if (!norm) continue
      entries.set(norm, { path: pathKey, enabled: decision === 'build', persisted: true })
    }
    for (const [pathKey, answer] of Object.entries(warned)) {
      if (answer !== 'conservative' && answer !== 'accepted') continue
      const norm = normalizeScopePath(pathKey)
      if (!norm || entries.has(norm)) continue
      entries.set(norm, { path: pathKey, enabled: false, persisted: true })
    }
    if (currentRoot !== '') {
      const norm = normalizeScopePath(currentRoot)
      if (norm && !entries.has(norm)) {
        const paused = typeof store.isProjectIndexPaused === 'function' && store.isProjectIndexPaused(currentRoot)
        const decided = typeof store.lspIndexDecision === 'function' ? store.lspIndexDecision(currentRoot) : 'unknown'
        if (paused || decided === 'build') {
          entries.set(norm, { path: currentRoot, enabled: !paused, persisted: false })
        }
      }
    }
    return [...entries.values()].sort((a, b) => {
      const aCur = currentRoot !== '' && sameScopePath(a.path, currentRoot) ? 1 : 0
      const bCur = currentRoot !== '' && sameScopePath(b.path, currentRoot) ? 1 : 0
      if (aCur !== bCur) return bCur - aCur
      return a.path.localeCompare(b.path)
    })
  }, [lsp.workspaceDefaults, lsp.memoryWarnedRoots, currentRoot, store, state])
  const memDecision = memoryDecisionOf(resources)
  const memToneClass = memDecision === 'low'
    ? ' iwb-settings-mem-low'
    : (memDecision === 'tight' ? ' iwb-settings-mem-tight' : ' iwb-settings-mem-ok')

  const timeoutSec = Math.max(30, Math.round((lsp.requestTimeoutMs ?? 30000) / 1000))
  const ratioPct = Math.round((lsp.budgetRatio ?? 0.25) * 100)
  const advSummary = interpolate(
    labelOrFallback(t, 'settings.lspAdvancedSummary', 'Cap {limit} MB · Budget {ratio}% · Timeout {timeout}s'),
    { limit: lsp.memoryLimitMB ?? 2048, ratio: ratioPct, timeout: timeoutSec },
  )

  const serversCountBadge = languages.length > 0
    ? React.createElement('span', { className: 'iwb-settings-count-pill' },
        interpolate(
          labelOrFallback(t, 'settings.lspServersReadyCount', '{ready} / {total} ready'),
          { ready: readyCount, total: languages.length },
        ))
    : null

  return React.createElement('div', { className: 'iwb-codeintel-settings-stack' },
    DegradedNote({ store, state }),

    SectionCard({
      icon: 'semantic',
      title: t('settings.lspGroup'),
      children: [
        resources === null
          ? null
          : React.createElement('div', {
              className: `iwb-settings-note iwb-settings-mem-banner${memToneClass}`,
              title: [
                reservedMB(resources) > 0 ? interpolate(t('settings.lspMemoryReserved'), { reserved: reservedMB(resources) }) : '',
                worstCaseText(store, resources),
              ].filter(Boolean).join('\n') || undefined,
            },
              React.createElement('div', { className: 'iwb-settings-mem-primary' },
                React.createElement('span', { className: 'iwb-settings-mem-dot', 'aria-hidden': true }),
                React.createElement('span', { className: 'iwb-settings-note-body' }, memoryNowText(store, resources)),
              )),

        Row({
          label: t('settings.lspEnabled'),
          hint: t('settings.lspEnabledHint'),
          children: CapsuleSwitch({
            checked: lsp.enabled !== false,
            ariaLabel: t('settings.lspEnabled'),
            onChange: event => { writeLsp({ enabled: event.target.checked }) },
          }),
        }),

        React.createElement(Row, { label: t('settings.lspIndexOnOpen'), hint: t('settings.lspIndexOnOpenHint') },
          React.createElement('select', {
            value: lsp.indexOnOpen ?? 'ask',
            onChange: event => { writeLsp({ indexOnOpen: event.target.value }) },
          },
            React.createElement('option', { value: 'ask' }, t('settings.lspIndexAsk')),
            React.createElement('option', { value: 'always' }, t('settings.lspIndexAlways')),
            React.createElement('option', { value: 'never' }, t('settings.lspIndexNever')))),

        React.createElement(Row, { label: t('settings.lspIdlePolicy'), hint: t('settings.lspIdlePolicyHint') },
          React.createElement('select', {
            value: idlePolicy,
            onChange: event => {
              writeLsp({ idlePolicy: event.target.value, autoExit: event.target.value !== 'never' })
            },
          }, IDLE_POLICIES.map(policy => React.createElement('option', { key: policy, value: policy },
            t(`settings.lspIdlePolicy${policy.charAt(0).toUpperCase()}${policy.slice(1)}`))))),

        idlePolicy === 'never'
          ? React.createElement('div', { className: 'iwb-settings-warning' }, t('settings.lspIdlePolicyNeverWarning'))
          : null,

        workspaceRules.length > 0
          ? React.createElement('div', { className: 'iwb-settings-ws-rules' },
              React.createElement('div', { className: 'iwb-settings-ws-rules-head' },
                React.createElement('div', {
                  className: 'iwb-settings-title',
                  title: labelOrFallback(t, 'settings.lspWorkspaceRulesHint', '已记住选择的目录在切换时不再重复弹窗询问，可随时在此切换或恢复为询问。'),
                }, labelOrFallback(t, 'settings.lspWorkspaceRules', '项目目录索引策略')),
              ),
              React.createElement('div', { className: 'iwb-settings-ws-rules-list' },
                ...workspaceRules.map((rule) => {
                  const isCurrent = currentRoot !== '' && sameScopePath(rule.path, currentRoot)
                  return React.createElement('div', {
                    key: normalizeScopePath(rule.path),
                    className: 'iwb-settings-ws-rule-row',
                  },
                    CapsuleSwitch({
                      checked: rule.enabled,
                      ariaLabel: rule.path,
                      onChange: (event) => {
                        if (event.target.checked) {
                          if (typeof store.enableWorkspaceIndex === 'function') {
                            void store.enableWorkspaceIndex(rule.path)
                          } else {
                            void store.rememberWorkspaceDecision?.(rule.path, 'build')
                          }
                        } else if (typeof store.disableWorkspaceIndex === 'function') {
                          void store.disableWorkspaceIndex(rule.path)
                        } else {
                          void store.rememberWorkspaceDecision?.(rule.path, 'conservative')
                        }
                      },
                    }),
                    React.createElement('div', { className: 'iwb-settings-ws-rule-meta', title: rule.path },
                      React.createElement('div', { className: 'iwb-settings-language-title-line' },
                        React.createElement('span', { className: 'iwb-settings-ws-rule-name' }, baseName(rule.path) || rule.path),
                        isCurrent
                          ? React.createElement('span', { className: 'iwb-settings-lang-badge iwb-settings-lang-badge-managed' },
                              labelOrFallback(t, 'settings.lspWorkspaceCurrentTag', '当前目录'))
                          : null,
                      ),
                      React.createElement('span', { className: 'iwb-settings-language-cmd' }, rule.path),
                    ),
                    rule.persisted && typeof store.forgetWorkspaceDecision === 'function'
                      ? React.createElement('button', {
                          type: 'button',
                          className: 'iwb-textbtn iwb-small',
                          onClick: () => { void store.forgetWorkspaceDecision(rule.path) },
                        }, labelOrFallback(t, 'settings.lspWorkspaceReset', '恢复询问'))
                      : null,
                  )
                }),
              ),
            )
          : null,
      ],
    }),

    languages.length === 0
      ? null
      : React.createElement(SectionCard, {
          icon: 'servers',
          title: t('settings.lspServersGroup'),
          badge: serversCountBadge,
        },
          ...languages.map(language => {
            const languageId = typeof language?.languageId === 'string' ? language.languageId : ''
            if (languageId === '') return null
            const isAvailable = availableSet.has(languageId)
            const toolchain = language?.toolchain ?? null
            const job = state?.toolchainJobs?.[languageId] ?? null
            const isInstalling = job?.status === 'running'
            const isManaged = language?.source === 'managed' || toolchain?.managed === true
            const badgeLabel = isAvailable
              ? (language.source === 'bundled'
                  ? t('lsp.toolchain.sourceBundled')
                  : isManaged
                    ? `${t('lsp.toolchain.sourceManaged')}${toolchain?.managedVersion ? ` ${toolchain.managedVersion}` : ''}`
                    : language.source === 'jdtls'
                      ? t('lsp.toolchain.sourceJava')
                      : t('lsp.toolchain.sourcePath'))
              : t('lsp.toolchain.sourceMissing')
            const badgeClass = isAvailable
              ? (isManaged ? 'iwb-settings-lang-badge iwb-settings-lang-badge-managed' : 'iwb-settings-lang-badge iwb-settings-lang-badge-ok')
              : 'iwb-settings-lang-badge'
            const entry = (lsp.servers ?? {})[languageId] ?? {}
            const ceiling = Number.isFinite(entry.memoryLimitMB) ? entry.memoryLimitMB : null
            const written = ceilings[languageId]
            const shown = written !== undefined
              ? written
              : (ceiling === null ? '' : String(ceiling))
            const isChecked = switches[languageId] !== undefined
              ? switches[languageId]
              : (entry.enabled !== false && language.enabled !== false)
            const writeLanguage = (patch) => {
              const nextServers = { ...(lsp.servers ?? {}) }
              nextServers[languageId] = { ...entry, ...patch }
              writeLsp({ servers: nextServers })
            }
            return React.createElement('div', {
              key: languageId,
              className: 'iwb-settings-language',
              'data-off': isChecked ? undefined : 'true',
            },
              React.createElement('div', {
                className: 'iwb-settings-language-toggle',
                title: typeof language.hint === 'string' ? language.hint : '',
              },
                CapsuleSwitch({
                  checked: isChecked,
                  ariaLabel: languageId,
                  onChange: event => {
                    setSwitches(current => ({ ...current, [languageId]: event.target.checked }))
                    writeLanguage({ enabled: event.target.checked })
                  },
                }),
                React.createElement('div', { className: 'iwb-settings-language-meta' },
                  React.createElement('div', { className: 'iwb-settings-language-title-line' },
                    React.createElement('span', {
                      className: 'iwb-settings-language-name',
                      'data-brand': LANGUAGE_BRAND_NAMES[languageId],
                    }, languageId),
                    React.createElement('span', { className: badgeClass, title: language.resolvedPath || language.hint || '' }, badgeLabel),
                  ),
                  typeof language.command === 'string' && language.command !== ''
                    ? React.createElement('span', { className: 'iwb-settings-language-cmd' }, language.command)
                    : null,
                )),
              React.createElement('div', { className: 'iwb-settings-language-right' },
                toolchain?.installable === true
                  ? React.createElement('div', { className: 'iwb-settings-lang-actions' },
                      isInstalling
                        ? React.createElement(React.Fragment, null,
                            React.createElement('span', { className: 'iwb-settings-lang-badge iwb-settings-lang-badge-managed' },
                              interpolate(t('lsp.toolchain.installing'), { percent: job.percent ?? 0 })),
                            React.createElement('button', {
                              type: 'button',
                              className: 'iwb-textbtn iwb-small',
                              onClick: () => { void store.cancelToolchainInstall?.(languageId) },
                            }, t('common.cancel')))
                        : (!isAvailable
                            ? React.createElement(React.Fragment, null,
                                languageId === 'go' && toolchain.prerequisiteOk === false
                                  ? React.createElement('span', {
                                      className: 'iwb-settings-lang-badge',
                                      title: toolchain.prerequisiteHint || '',
                                    }, labelOrFallback(t, 'lsp.toolchain.needGoSdk', '需 Go 环境'))
                                  : React.createElement('button', {
                                      type: 'button',
                                      className: 'iwb-textbtn iwb-small iwb-primary',
                                      title: toolchain.prerequisiteHint || '',
                                      onClick: () => { void store.installToolchain?.(languageId) },
                                    }, t('lsp.toolchain.installBtn')),
                                React.createElement('button', {
                                  type: 'button',
                                  className: 'iwb-textbtn iwb-small',
                                  onClick: () => store.openImportToolchainPopup?.(languageId, language.command),
                                }, t('lsp.toolchain.importBtn')))
                            : (isManaged
                                ? React.createElement('button', {
                                    type: 'button',
                                    className: 'iwb-textbtn iwb-small',
                                    onClick: () => { void store.uninstallToolchain?.(languageId) },
                                  }, t('lsp.toolchain.uninstallBtn'))
                                : null)))
                  : null,
                React.createElement('div', { className: 'iwb-settings-unit-box' },
                  React.createElement('input', {
                    type: 'number',
                    min: 0,
                    placeholder: String(lsp.memoryLimitMB ?? 2048),
                    'aria-label': `${languageId} ${t('settings.lspServerMemoryLimit')}`,
                    title: t('settings.lspServerMemoryLimitHint'),
                    value: shown,
                    onChange: event => {
                      const raw = event.target.value
                      const value = Number(raw)
                      if (raw !== '' && !Number.isFinite(value)) return
                      setCeilings(current => ({ ...current, [languageId]: raw }))
                      writeLanguage(raw === '' ? { memoryLimitMB: undefined } : { memoryLimitMB: value })
                    },
                  }),
                  React.createElement('span', { className: 'iwb-settings-language-unit' }, 'MB'),
                ),
              ))
          }),
          missingLanguages.length === 0
            ? null
            : React.createElement('div', { className: 'iwb-settings-missing-strip' },
                React.createElement('div', { className: 'iwb-settings-missing-head' }, t('settings.lspServersMissing')),
                ...missingLanguages.map(language => React.createElement('div', {
                  key: language.languageId,
                  className: 'iwb-settings-missing-item',
                },
                  React.createElement('div', {
                    className: 'iwb-settings-value',
                  }, `${language.languageId} — ${typeof language.hint === 'string' ? language.hint : ''}`)))),
        ),

    React.createElement(SectionCard, {
      icon: 'shortcuts',
      title: labelOrFallback(t, 'settings.shortcuts', 'Shortcuts'),
    },
      React.createElement('div', { className: 'iwb-settings-shortcuts-grid' },
        ...[
          ['goToDefinition', t('settings.goToDefinitionShortcut'), t('settings.goToDefinitionShortcutHint')],
          ['findUsages', t('settings.findUsagesShortcut'), t('settings.findUsagesShortcutHint')],
          ['findUsagesText', t('settings.findUsagesTextShortcut'), t('settings.findUsagesTextShortcutHint')],
          ['complete', t('settings.completeShortcut'), t('settings.completeShortcutHint')],
        ].map(([name, label, hint]) => React.createElement(Row, { key: name, label, hint, showHint: false, compact: true },
          React.createElement('input', {
            type: 'text',
            className: 'iwb-settings-shortcut-input',
            value: shortcuts[name] ?? '',
            onChange: event => { writeShortcut(name, event.target.value) },
          }))))),

    React.createElement('details', { className: 'iwb-settings-advanced' },
      React.createElement('summary', { className: 'iwb-settings-advanced-summary' },
        React.createElement('span', { className: 'iwb-settings-group-icon', 'aria-hidden': true },
          React.createElement(SectionGlyph, { kind: 'advanced' }),
        ),
        React.createElement('span', { className: 'iwb-settings-advanced-title' },
          labelOrFallback(t, 'settings.lspAdvancedTitle', 'Advanced memory budget, timeouts & mirror'),
        ),
        React.createElement('span', { className: 'iwb-settings-advanced-pill' }, advSummary),
        React.createElement(ChevronGlyph),
      ),
      React.createElement('div', { className: 'iwb-settings-advanced-body' },
        React.createElement('div', { className: 'iwb-settings-subhead' }, t('settings.lspMemoryGroup')),
        React.createElement('div', { className: 'iwb-settings-rows' },
          React.createElement(Row, { label: t('settings.lspMemoryLimit'), hint: t('settings.lspMemoryLimitHint') },
            React.createElement('input', {
              type: 'number',
              min: 128,
              value: lsp.memoryLimitMB ?? 2048,
              onChange: event => { writeLsp({ memoryLimitMB: Number(event.target.value) }) },
            })),
          React.createElement(Row, { label: t('settings.lspBudgetRatio'), hint: t('settings.lspBudgetRatioHint') },
            React.createElement('input', {
              type: 'number',
              min: '0.05',
              max: '1',
              step: '0.05',
              value: lsp.budgetRatio ?? 0.25,
              onChange: event => { writeLsp({ budgetRatio: clampBudgetRatio(event.target.value) }) },
            })),
          React.createElement(Row, { label: t('settings.lspFreeMemory'), hint: t('settings.lspFreeMemoryHint') },
            React.createElement('input', {
              type: 'number',
              min: 0,
              value: lsp.freeMemoryThresholdMB ?? 512,
              onChange: event => { writeLsp({ freeMemoryThresholdMB: Number(event.target.value) }) },
            })),
          React.createElement(Row, { label: t('settings.lspHeadroom'), hint: t('settings.lspHeadroomHint') },
            React.createElement('input', {
              type: 'number',
              step: '0.1',
              min: '1',
              value: lsp.memoryHeadroom ?? 1.5,
              onChange: event => { writeLsp({ memoryHeadroom: Number(event.target.value) }) },
            })),
          React.createElement(Row, { label: t('settings.lspHardFloor'), hint: t('settings.lspHardFloorHint') },
            React.createElement('input', {
              type: 'number',
              min: 0,
              value: lsp.memoryHardFloorMB ?? 256,
              onChange: event => { writeLsp({ memoryHardFloorMB: Number(event.target.value) }) },
            })),
        ),

        React.createElement('div', { className: 'iwb-settings-subhead' },
          labelOrFallback(t, 'settings.lspTimeoutAndMirrorGroup', 'Timeouts & download mirror'),
        ),
        React.createElement('div', { className: 'iwb-settings-rows' },
          React.createElement(Row, { label: t('settings.lspCancelAfter'), hint: t('settings.lspCancelAfterHint') },
            React.createElement('input', {
              type: 'number',
              min: 1,
              value: Math.round((lsp.cancelAfterMs ?? 60000) / 1000),
              onChange: event => { writeLsp({ cancelAfterMs: Math.max(1, Number(event.target.value)) * 1000 }) },
            })),
          React.createElement(Row, { label: t('settings.lspRequestTimeout'), hint: t('settings.lspRequestTimeoutHint') },
            React.createElement('input', {
              type: 'number',
              min: 30,
              value: timeoutSec,
              onChange: event => { writeLsp({ requestTimeoutMs: Math.max(30, Number(event.target.value)) * 1000 }) },
            })),
          React.createElement(Row, { label: t('settings.lspMirrorPrefix'), hint: t('settings.lspMirrorPrefixHint') },
            React.createElement('input', {
              type: 'text',
              placeholder: t('settings.lspMirrorPrefixPlaceholder'),
              value: lsp.downloadMirrorPrefix ?? '',
              onChange: event => { writeLsp({ downloadMirrorPrefix: event.target.value }) },
            })),
        ),
      ),
    ),
  )
}

export function CodeIntelSettings({ contract, t, store: provided, standalonePage = false }) {
  const fromRegistry = useMemo(() => storeOf(contract, t), [contract, t])
  const store = provided ?? fromRegistry
  const state = useStoreState(store)
  if (store === null || state === null) {
    return React.createElement('div', { className: 'iwb-settings iwb-codeintel-settings-page' },
      React.createElement('div', { className: 'iwb-settings-note iwb-settings-note-warn' },
        React.createElement('div', { className: 'iwb-settings-note-title' }, t('codeintel.degradedTitle')),
        React.createElement('div', { className: 'iwb-settings-note-body' }, t('codeintel.degradedBody'))))
  }
  const onResetDefaults = () => {
    const currentLsp = state.settings?.lsp ?? {}
    void store.updateSettings({
      lsp: {
        ...DEFAULT_LSP_SETTINGS,
        indexedRoots: currentLsp.indexedRoots ?? {},
        workspaceDefaults: currentLsp.workspaceDefaults ?? {},
      },
      shortcuts: { ...DEFAULT_SHORTCUTS },
    })
  }
  const inner = React.createElement(React.Fragment, null,
    standalonePage
      ? React.createElement('div', { className: 'iwb-codeintel-page-head' },
          React.createElement('h2', { className: 'iwb-settings-page-title' }, t('codeintel.settingsTitle')),
          React.createElement('button', {
            type: 'button',
            className: 'iwb-textbtn iwb-small',
            onClick: onResetDefaults,
          }, labelOrFallback(t, 'settings.resetDefaults', 'Restore defaults')),
        )
      : null,
    React.createElement(Toast, { store, state }),
    React.createElement(ImportToolchainModal, { store, state }),
    React.createElement(SettingsForm, { store, state }))
  return standalonePage
    ? React.createElement('div', { className: 'iwb-settings iwb-codeintel-settings-page' }, inner)
    : inner
}
