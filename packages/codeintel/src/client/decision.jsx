/**
 * The dialogs of the semantic analysis (PRD-v5 §2.3).
 *
 * Two questions reach the user:
 *
 *   - **the index decision**: "shall I build the index of this project?";
 *   - **the memory warning**: "the machine is tight - start anyway?".
 *
 * Both belong to the plugin: the core owns the project tree, but the index
 * of a project is the plugin's business (and the keys `index.decision.*`
 * are the plugin's).
 *
 * The dialogs are drawn by the plugin's own surfaces: the status item of
 * the plugin renders them, so they appear wherever the plugin is on the
 * screen.
 */
import React from 'react'
import { languageLabel } from './language-label.js'

/**
 * The dialog of the index decision.
 *
 * @param {{store: object, state: object}} props the store and its snapshot
 * @returns {React.ReactElement | null} the dialog
 */
export function IndexDecision({ store, state }) {
  const t = store.t
  const tpl = typeof store.tpl === 'function' ? store.tpl.bind(store) : (k => t(k))
  const decision = state?.indexDecision ?? null
  if (decision === null) return null
  const langName = decision.language ? languageLabel(decision.language) : ''
  const estTime = t('index.decision.time.under1')
  const titleText = tpl('index.decision.title', { name: decision.name || decision.path || '' })
  const bodyText = langName !== ''
    ? tpl('index.decision.body', { language: langName, time: estTime })
    : tpl('index.decision.bodyUnknown', { time: estTime })
  const button = (key, label, hint, onClick, primary = false) => React.createElement('button', {
    key,
    type: 'button',
    className: `iwb-textbtn iwb-index-decision-button${primary ? ' iwb-primary' : ''}`,
    title: hint,
    onClick,
  }, label)
  return React.createElement('div', { className: 'iwb-modal-backdrop iwb-index-decision-backdrop' },
    React.createElement('div', { className: 'iwb-modal iwb-index-decision', role: 'dialog', 'aria-modal': 'true' },
      React.createElement('h2', { className: 'iwb-modal-title' }, titleText),
      React.createElement('div', { className: 'iwb-modal-body', style: { padding: '4px 0 14px' } },
        React.createElement('p', { style: { margin: '0 0 8px' } }, bodyText),
        decision.isRepo === false
          ? React.createElement('div', { className: 'iwb-settings-warning' }, t('index.decision.rootWarning'))
          : null),
      React.createElement('div', { className: 'iwb-modal-actions' },
        button('cancel', t('index.decision.cancel'), t('index.decision.cancelHint'), () => { store.resolveIndexDecision('cancel') }),
        button('conservative', t('index.decision.conservative'), t('index.decision.conservativeHint'), () => { store.resolveIndexDecision('conservative') }),
        button('build', t('index.decision.build'), t('index.decision.buildRoot'), () => { store.resolveIndexDecision('build') }, true))))
}

/**
 * The dialog of the memory warning.
 *
 * @param {{store: object, state: object}} props the store and its snapshot
 * @returns {React.ReactElement | null} the dialog
 */
export function MemoryDecision({ store, state }) {
  const t = store.t
  const tpl = typeof store.tpl === 'function' ? store.tpl.bind(store) : (k => t(k))
  const decision = state?.memoryDecision ?? null
  if (decision === null) return null
  const langName = decision.language ? languageLabel(decision.language) : ''
  const bodyText = langName !== ''
    ? tpl('lsp.memoryWarn.body', { free: decision.freeMB ?? 0, language: langName, need: decision.needMB ?? 0 })
    : tpl('lsp.memoryWarn.bodyUnknown', { free: decision.freeMB ?? 0, need: decision.needMB ?? 0 })
  const button = (key, label, hint, onClick, primary = false) => React.createElement('button', {
    key,
    type: 'button',
    className: `iwb-textbtn iwb-index-decision-button${primary ? ' iwb-primary' : ''}`,
    title: hint,
    onClick,
  }, label)
  return React.createElement('div', { className: 'iwb-modal-backdrop iwb-index-decision-backdrop' },
    React.createElement('div', { className: 'iwb-modal iwb-index-decision', role: 'dialog', 'aria-modal': 'true' },
      React.createElement('h2', { className: 'iwb-modal-title' }, t('lsp.memoryWarn.title')),
      React.createElement('div', { className: 'iwb-modal-body', style: { padding: '4px 0 14px' } },
        React.createElement('p', { style: { margin: 0 } }, bodyText)),
      React.createElement('div', { className: 'iwb-modal-actions' },
        button('conservative', t('lsp.memoryWarn.conservative'), t('lsp.memoryWarn.conservativeHint'), () => { store.resolveMemoryDecision('conservative') }),
        button('start', t('lsp.memoryWarn.start'), '', () => { store.resolveMemoryDecision('start') }, true))))
}
