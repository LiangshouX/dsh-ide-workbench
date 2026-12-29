/**
 * Small shared UI primitives: context menu, modal confirm, toast, shortcut
 * chip. All of them render inside the workbench root (no document.body
 * append), so theme tokens and stacking stay in one tree.
 */
import React, { useEffect, useRef, useState } from 'react'
import { IconCheck } from './icons.jsx'

/**
 * One floating context menu anchored at a viewport point.
 *
 * Items: `null` for a separator, `{ label }` for a section label, or
 * `{ key, text, shortcut, icon, action, disabled, danger, checked, submenu }`.
 * Shortcut strings are rendered right-aligned in grey — the single most
 * visible JetBrains/VS Code difference in a menu.
 *
 * The `extra` node is drawn after the items: it is the way a plugin puts its
 * own entry into the menu of the workbench (the `commandItem` slot of the
 * client contract, PRD-v6 §3.2).
 *
 * The submenu of an item is drawn as a SIBLING of the menu box, inside the
 * box-less layer below. It has to be: the box is the scroll container of a
 * long menu, and the glass of this round gives it a `backdrop-filter` - which
 * makes the box the containing block of every fixed descendant. A fixed
 * submenu nested inside it was therefore positioned against the menu instead
 * of the viewport and clipped by the menu's `overflow` - the whole second
 * level of every context menu disappeared in 0.8.0.
 *
 * `initialOpenIndex` is the submenu to draw open on mount. The browser opens
 * one on hover or click; the SSR smoke test uses the prop to prove where the
 * submenu is drawn.
 */
export function ContextMenu({ x, y, items, onClose, depth = 0, extra = null, initialOpenIndex = -1 }) {
  // `ref` measures the menu box itself; `layer` holds the box AND the
  // submenus it opens, so the outside-click check still sees both.
  const ref = useRef(null)
  const layer = useRef(null)
  const [openIndex, setOpenIndex] = useState(initialOpenIndex)
  const [subAnchor, setSubAnchor] = useState(initialOpenIndex >= 0 ? { x, y } : null)
  useEffect(() => {
    if (depth !== 0) return undefined
    const onDown = (event) => {
      if (layer.current !== null && !layer.current.contains(event.target)) onClose()
    }
    const onKey = (event) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose, depth])
  const width = 264
  const estimated = items.reduce((total, item) => {
    if (item === null) return total + 9
    if (item.label !== undefined && item.action === undefined) return total + 22
    return total + 26
  }, 10)
  const hasWindow = typeof window !== 'undefined'
  const viewportWidth = hasWindow ? window.innerWidth : 1200
  const viewportHeight = hasWindow ? window.innerHeight : 800
  const anchoredLeft = depth === 0 ? Math.max(6, Math.min(x, viewportWidth - width - 8)) : x
  const anchoredTop = depth === 0 ? Math.max(6, Math.min(y, viewportHeight - estimated - 8)) : y
  const [position, setPosition] = useState({ left: anchoredLeft, top: anchoredTop })
  // The estimate above cannot know the real rendered height (fonts, icons,
  // separators). Re-measure after mount and pull the menu fully on screen.
  useEffect(() => {
    setPosition({ left: anchoredLeft, top: anchoredTop })
  }, [anchoredLeft, anchoredTop])
  useEffect(() => {
    if (!hasWindow || ref.current === null) return
    const rect = ref.current.getBoundingClientRect()
    const nextLeft = Math.max(6, Math.min(position.left, viewportWidth - rect.width - 6))
    const nextTop = Math.max(6, Math.min(position.top, viewportHeight - rect.height - 6))
    if (Math.round(nextLeft) !== Math.round(position.left) || Math.round(nextTop) !== Math.round(position.top)) {
      setPosition({ left: nextLeft, top: nextTop })
    }
  }, [position.left, position.top, viewportWidth, viewportHeight, hasWindow])
  const submenus = []
  const rows = items.map((item, index) => {
    if (item === null) return React.createElement('div', { key: `sep-${index}`, className: 'iwb-menu-sep' })
    if (item.label !== undefined && item.action === undefined) {
      return React.createElement('div', { key: `label-${index}`, className: 'iwb-menu-label' }, item.label)
    }
    const hasSubmenu = Array.isArray(item.submenu) && item.submenu.length > 0
    const open = hasSubmenu && openIndex === index
    const row = React.createElement('button', {
      key: item.key ?? `item-${index}`,
      type: 'button',
      className: `iwb-menu-item ${item.danger === true ? 'iwb-menu-danger' : ''}`,
      disabled: item.disabled === true,
      // A menu item may carry a tooltip: a greyed-out entry has to say *why*
      // it is greyed out, and the label itself is often too narrow for it.
      title: item.title,
      'aria-haspopup': hasSubmenu ? 'menu' : undefined,
      'aria-expanded': hasSubmenu ? open : undefined,
      onClick: () => {
        if (hasSubmenu) { setOpenIndex(open ? -1 : index); return }
        onClose()
        item.action?.()
      },
      onMouseEnter: (event) => {
        if (hasSubmenu) {
          const rect = event.currentTarget.getBoundingClientRect()
          const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200
          const left = rect.right + 2 + width > viewportWidth
            ? Math.max(6, rect.left - width - 2)
            : rect.right + 2
          setSubAnchor({ x: left, y: rect.top - 5 })
          setOpenIndex(index)
        } else {
          setOpenIndex(-1)
        }
      },
    },
      React.createElement('span', { className: 'iwb-menu-check' },
        item.checked === true ? React.createElement(IconCheck, { width: 12, height: 12 }) : ''),
      React.createElement('span', { className: 'iwb-menu-icon' }, item.icon ?? null),
      React.createElement('span', { className: 'iwb-menu-text' }, item.text),
      React.createElement('span', { className: 'iwb-menu-shortcut' }, item.shortcut ?? ''),
      React.createElement('span', { className: 'iwb-menu-arrow' },
        hasSubmenu ? React.createElement(ChevronRight, { size: 10 }) : ''),
    )
    if (!hasSubmenu || !open || subAnchor === null) return row
    submenus.push(React.createElement(ContextMenu, {
      key: `submenu-${index}`,
      x: subAnchor.x, y: subAnchor.y, items: item.submenu, onClose, depth: depth + 1,
    }))
    return row
  })
  const onMenuKeyDown = (event) => {
    const box = ref.current
    if (box === null) return
    const buttons = Array.from(box.querySelectorAll('button.iwb-menu-item:not(:disabled)'))
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      const next = current < 0 ? 0 : (current + 1) % buttons.length
      buttons[next]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const next = current <= 0 ? buttons.length - 1 : current - 1
      buttons[next]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      event.stopPropagation()
      buttons[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      buttons[buttons.length - 1]?.focus()
    } else if (event.key === 'ArrowRight' && current >= 0) {
      const btn = buttons[current]
      if (btn?.getAttribute('aria-haspopup') === 'menu') {
        event.preventDefault()
        event.stopPropagation()
        btn.click()
      }
    } else if (event.key === 'ArrowLeft' && depth > 0) {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
  }
  return React.createElement('div', { ref: layer, className: 'iwb-menu-layer' },
    React.createElement('div', {
      ref,
      role: 'menu',
      tabIndex: -1,
      className: `iwb-menu ${depth === 0 ? 'iwb-menu-root' : 'iwb-menu-sub'}`,
      style: { left: `${position.left}px`, top: `${position.top}px`, minWidth: `${width}px` },
      onKeyDown: onMenuKeyDown,
      onContextMenu: event => event.preventDefault(),
    }, rows, extra),
    submenus,
  )
}

/**
 * Confirmation modal (danger actions always go through this).
 *
 * `scope` picks the centering base: the default centers on the workbench
 * root (top bar and status bar included), `editor` centers on the document
 * pane the dialog is rendered in.
 * @param {{dialog: object|null, onClose: Function, scope?: string|null}} props
 */
export function ConfirmModal({ dialog, onClose, scope = null }) {
  const cancelRef = useRef(null)
  const modalRef = useRef(null)
  useEffect(() => {
    if (dialog === null) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key === 'Tab' && modalRef.current !== null) {
        const focusable = Array.from(modalRef.current.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey) {
          if (document.activeElement === first || !modalRef.current.contains(document.activeElement)) {
            event.preventDefault()
            last.focus()
          }
        } else if (document.activeElement === last || !modalRef.current.contains(document.activeElement)) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [dialog, onClose])
  useEffect(() => {
    // Focus Cancel, never the destructive action: a stray Enter must not
    // delete a file or discard a buffer.
    if (dialog !== null) cancelRef.current?.focus()
  }, [dialog])
  if (dialog === null) return null
  const actions = Array.isArray(dialog.actions) && dialog.actions.length > 0
    ? dialog.actions
    : [
        { key: 'cancel', label: dialog.cancelLabel ?? 'Cancel', action: () => {} },
        {
          key: 'confirm',
          label: dialog.confirmLabel ?? 'Confirm',
          danger: dialog.danger !== false,
          primary: dialog.danger === false,
          action: () => dialog.onConfirm?.(),
        },
      ]
  // A blocking confirmation is raised while another dialog may still be
  // open (the "unsaved changes" warning above the project picker), so it
  // gets its own layer - otherwise the later backdrop covers it. The
  // editor-scoped variant is the save conflict box of the document pane and
  // keeps its own class.
  const backdropClass = scope === 'editor'
    ? 'iwb-modal-backdrop iwb-editor-scoped-backdrop'
    : 'iwb-modal-backdrop iwb-confirm-backdrop'
  return React.createElement('div', { className: backdropClass, onMouseDown: event => { if (event.target === event.currentTarget) onClose() } },
    React.createElement('div', { ref: modalRef, className: 'iwb-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': dialog.title },
      React.createElement('h2', null, dialog.title),
      // The body can be clamped by the stylesheet (the editor-scoped variant
      // keeps it to three lines), so the full text stays reachable on hover.
      React.createElement('p', { title: dialog.body }, dialog.body),
      React.createElement('div', { className: 'iwb-modal-actions' },
        actions.map((action, index) => React.createElement('button', {
          key: action.key ?? index,
          ref: index === 0 ? cancelRef : undefined,
          type: 'button',
          className: `iwb-textbtn ${action.primary === true ? 'iwb-primary' : ''} ${action.danger === true ? 'iwb-danger-solid' : ''}`,
          autoFocus: index === 0,
          onClick: () => { onClose(); action.action?.() },
        }, action.label)),
      ),
    ),
  )
}

/** Transient toast pinned above the status bar. */
export function Toast({ toast }) {
  if (toast === null || toast === undefined) return null
  const action = toast.action ?? null
  return React.createElement('div', { className: `iwb-toast iwb-${toast.kind}` },
    React.createElement('div', { className: 'iwb-toast-text' },
      React.createElement('div', null, toast.text),
      toast.detail !== '' && toast.detail !== undefined
        ? React.createElement('div', { className: 'iwb-toast-detail' }, toast.detail)
        : null,
      // An action of the toast: a button that copies a command the user has
      // to type into a terminal.
      action !== null && typeof action.copy === 'string' && action.copy !== ''
        ? React.createElement('button', {
            type: 'button',
            className: 'iwb-textbtn iwb-small iwb-toast-action',
            onClick: () => {
              const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null
              const written = clipboard === null
                ? Promise.reject(new Error('no clipboard'))
                : clipboard.writeText(action.copy)
              written.then(
                () => { action.onDone?.(true) },
                () => { action.onDone?.(false) },
              )
            },
          }, action.label ?? 'Copy')
        : null,
    ),
  )
}

/** Inline editable keyboard-shortcut chip (captures one combo). */
export function ShortcutCapture({
  value, onCapture, active, onActivate,
  pressText = 'Press keys…', hint = 'Click, then press the new shortcut',
}) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return undefined
    const onKey = (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') { setArmed(false); onActivate?.(false); return }
      const hasPrimaryMod = event.ctrlKey || event.altKey || event.metaKey
      if (!hasPrimaryMod && !event.shiftKey && (event.key === 'Backspace' || event.key === 'Delete')) {
        // Unmodified Backspace / Delete unbinds the shortcut instead of
        // hijacking the delete key globally across the host app.
        onCapture('')
        setArmed(false)
        onActivate?.(false)
        return
      }
      let key = event.key
      if (key === ' ' || key === 'Spacebar') key = 'Space'
      if (key === '+') key = 'Plus'
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return
      const isFunctionKey = /^F([1-9]|1[0-2])$/i.test(key)
      // Refuse bare printable / editing keys without Ctrl/Alt/Meta so a user
      // cannot accidentally bind a plain letter or Space and lock out chat input.
      if (!hasPrimaryMod && !isFunctionKey) return
      const parts = []
      if (event.ctrlKey) parts.push('Ctrl')
      if (event.altKey) parts.push('Alt')
      if (event.shiftKey) parts.push('Shift')
      if (event.metaKey) parts.push('Meta')
      if (key.length === 1) key = key.toUpperCase()
      else if (isFunctionKey) key = key.toUpperCase()
      parts.push(key)
      onCapture(parts.join('+'))
      setArmed(false)
      onActivate?.(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [armed, onCapture, onActivate])
  useEffect(() => {
    if (active === false) setArmed(false)
  }, [active])
  // The name of the chip must carry the text the chip SHOWS (WCAG 2.5.3).
  // The chip shows the shortcut it holds, so a name that was only the hint
  // never told a screen reader WHICH shortcut is bound - the one thing the
  // chip is about.
  const shown = armed ? pressText : (value || '—')
  const name = armed
    ? pressText
    : (typeof value === 'string' && value !== '' ? `${value} · ${hint}` : hint)
  return React.createElement('button', {
    type: 'button',
    className: `iwb-settings-shortcut ${armed ? 'iwb-capturing' : ''}`,
    onClick: () => { setArmed(true); onActivate?.(true) },
    title: hint,
    'aria-label': name,
  }, shown)
}

export function Kbd({ children }) {
  return React.createElement('span', { className: 'iwb-kbd' }, children)
}

/**
 * React error boundary that contains a render crash inside one panel, viewer,
 * or external contract slot instead of unmounting the entire right sidebar.
 */
export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error) {
    this.props.onError?.(error)
  }

  componentDidUpdate(prevProps) {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error !== null) {
      if ('fallback' in this.props) {
        return typeof this.props.fallback === 'function'
          ? this.props.fallback(this.state.error, () => this.setState({ error: null }))
          : this.props.fallback
      }
      const message = this.state.error instanceof Error
        ? this.state.error.message
        : String(this.state.error)
      return React.createElement('div', { className: 'iwb-editor-empty', style: { flexDirection: 'column', gap: 10 } },
        React.createElement('div', { className: 'iwb-error-box' }, message || 'Component render error'),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small',
          onClick: () => this.setState({ error: null }),
        }, this.props.retryLabel ?? 'Retry'),
      )
    }
    return this.props.children
  }
}

/**
 * Render an external contract slot inside a silent ErrorBoundary so a broken
 * third-party or companion plugin slot cannot take down the workbench UI.
 */
export function safeRenderSlot(renderSlot, key, props) {
  if (typeof renderSlot !== 'function') return null
  let child = null
  try {
    child = renderSlot(key, props)
  } catch {
    return null
  }
  return React.createElement(ErrorBoundary, { fallback: null, resetKey: key }, child)
}

/* ── icons used across panels (inline, 14px) ─────────────────────────── */
export function ChevronRight({ size = 12 }) {
  return React.createElement('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
    React.createElement('path', { d: 'M6 4l4 4-4 4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
}

export function ChevronDown({ size = 12 }) {
  return React.createElement('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
    React.createElement('path', { d: 'M4 6l4 4 4-4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
}
