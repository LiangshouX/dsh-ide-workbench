/**
 * The stylesheet of the code intelligence plugin.
 *
 * The rules are the ones of the IDE workbench that belong to the plugin
 * (CUT-09 of PRD-v6 §4.3): the status cell of the semantic analysis, the
 * diagnostics panel, the search popup, the Ctrl+hover hint and the rows of
 * the settings page.
 *
 * The stylesheet is inserted once, when the module is loaded: it is a string
 * of ~30 KB, and parsing it on every render of every Session would cost
 * more than the plugin saves (the same rule as the core, PRD-v5 PERF-04).
 */
export const CSS = `
.iwb-codeintel,
.iwb-codeintel-settings-page,
.iwb-codeintel-settings-stack,
.iwb-lsp-diag-backdrop,
.iwb-toolchain-banner,
.iwb-search-popup-backdrop,
:where(.iwb-modal-backdrop, .iwb-quick-backdrop) {
  --iwb-bg: var(--dsw-alias-bg-base, #15171c);
  --iwb-panel: var(--dsw-alias-bg-layer-1, #191d24);
  --iwb-panel-2: var(--dsw-alias-bg-layer-2, #22262e);
  --iwb-overlay: var(--dsw-alias-bg-overlay, #262b34);
  --iwb-border: var(--dsw-alias-border-l1, #2c313a);
  --iwb-border-strong: var(--dsw-alias-border-l2, #3b424e);
  --iwb-divider: var(--dsw-alias-border-l2, #3b424e);
  --iwb-fg: var(--dsw-alias-label-primary, #ccd2da);
  --iwb-muted: var(--dsw-alias-label-secondary, #8a93a1);
  --iwb-accent: var(--dsw-alias-brand-primary, light-dark(#0b63ce, #4c9aff));
  --iwb-brand: light-dark(#2563eb, #5c9cff);
  --iwb-brand-soft: light-dark(rgba(37, 99, 235, .09), rgba(92, 156, 255, .16));
  --iwb-brand-border: light-dark(rgba(37, 99, 235, .28), rgba(92, 156, 255, .38));
  --iwb-primary-bg: light-dark(#2563eb, #2563eb);
  --iwb-primary-bg-hover: light-dark(#1d4ed8, #3b82f6);
  --iwb-primary-fg: #ffffff;
  --iwb-elevated: light-dark(#ffffff, #1d2129);
  --iwb-canvas-subtle: light-dark(#f6f8fa, #15181f);
  --iwb-card-fill: light-dark(#ffffff, #1b1f27);
  --iwb-control-track: light-dark(#eaedf2, #1f242d);
  --iwb-control-fill: light-dark(#ffffff, #262c36);
  --iwb-border-subtle: light-dark(#e5e8ef, #282d37);
  --iwb-border-crisp: light-dark(#d4d9e2, #363d4a);
  --iwb-ink-2: light-dark(#4b5563, #9ca3af);
  --iwb-ink-3: light-dark(#6b7280, #7d8694);
  --iwb-scrim: light-dark(rgba(15, 23, 42, .24), rgba(0, 0, 0, .54));
  --iwb-popover-shadow: light-dark(
    0 20px 46px -10px rgba(15, 23, 42, .17), 0 4px 14px -2px rgba(15, 23, 42, .08),
    0 24px 56px -10px rgba(0, 0, 0, .58), 0 4px 14px -2px rgba(0, 0, 0, .36)
  );
  --iwb-error: var(--dsw-alias-state-error-primary, #e2686f);
  --iwb-success: var(--dsw-alias-state-success-primary, #4fb477);
  --iwb-warn: var(--dsw-alias-state-warn-primary, #d7a24a);
  /* ── smart-code surfaces (THEME-01 / THEME-02 / THEME-03) ─────────────────
     The completion popup, the hover card, the signature help and the
     reference panel used to carry a fixed dark palette, so they kept a
     black code block and white text in a light host theme. Every colour of
     those widgets now comes from a token, and the token comes from the host
     design system - so the widgets follow the theme instead of fighting it.
     A code block is a *layer* of the host, not a dark hole: in a light theme
     it is a light surface with dark text, in a dark theme a dark surface
     with light text. */
  --iwb-code-bg: var(--dsw-alias-bg-layer-2, #232830);
  --iwb-code-fg: var(--dsw-alias-label-primary, #ccd2da);
  --iwb-code-border: var(--dsw-alias-border-l1, #333a45);
  --iwb-code-muted: var(--dsw-alias-label-secondary, #8a93a1);
  /* The text on a solid brand surface. The host knows how bright its brand
     colour is; the fallback is dark on purpose - a light brand colour with
     white text is unreadable. */
  --iwb-on-accent: var(--dsw-alias-label-on-brand, var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base, #ffffff)));
  --iwb-shadow: var(--dsw-alias-shadow-1, rgba(0, 0, 0, .32));
  /* ── the syntax palette (THEME-03) ──────────────────────────────────────
     The host has no syntax aliases, and no single colour can serve both of
     its themes: a colour that clears 4.5:1 on white needs a relative
     luminance of 0.183 or less, while the dark code layer #232830 needs
     0.269 or more. A fixed palette therefore cannot follow the host - it
     can only be right in one of the two themes, and it is the wrong one in
     the other (that is what the last round of this palette did).
     So the palette is theme-relative: every token is its own hue mixed with
     the theme's text colour, in oklab. The mix only scales the chroma of
     the hue, so a string still reads as green and a keyword as violet,
     while the lightness comes from the host - and that is what makes one
     token readable on a light theme and on a dark one. Nothing switches on
     prefers-color-scheme, and nothing waits for the host.
     The SHARE of the hue is what differs per theme, and it has to: in a light
     theme the text is near-black, so a LARGE share of the hue keeps the token
     a colour (with the dark theme's 52% the violet washed out to near-black
     and the code looked unhighlighted); in a dark theme the text is
     near-white, so a SMALL share lifts the hue just far enough to clear the
     dark code layer. The branch follows the host through light-dark(),
     which resolves on the color-scheme the host declares for its theme
     (the DSH host writes :root { color-scheme: light|dark } for every
     theme - app or system). Nothing switches on prefers-color-scheme, and
     nothing waits for the host. tests/styles-theme.test.mjs does the oklab
     maths and checks every token, in both branches, on all three surfaces
     (white, the editor background and the code layer). */
  --iwb-syn-comment-light: color-mix(in oklab, #6b7482 80%, var(--iwb-fg) 20%);
  --iwb-syn-comment-dark: color-mix(in oklab, #6b7482 52%, var(--iwb-fg) 48%);
  --iwb-syn-comment: light-dark(var(--iwb-syn-comment-light), var(--iwb-syn-comment-dark));
  --iwb-syn-string-light: color-mix(in oklab, #2a8359 80%, var(--iwb-fg) 20%);
  --iwb-syn-string-dark: color-mix(in oklab, #2a8359 52%, var(--iwb-fg) 48%);
  --iwb-syn-string: light-dark(var(--iwb-syn-string-light), var(--iwb-syn-string-dark));
  --iwb-syn-keyword-light: color-mix(in oklab, #9455b5 80%, var(--iwb-fg) 20%);
  --iwb-syn-keyword-dark: color-mix(in oklab, #9455b5 52%, var(--iwb-fg) 48%);
  --iwb-syn-keyword: light-dark(var(--iwb-syn-keyword-light), var(--iwb-syn-keyword-dark));
  --iwb-syn-type-light: color-mix(in oklab, #12838d 80%, var(--iwb-fg) 20%);
  --iwb-syn-type-dark: color-mix(in oklab, #12838d 52%, var(--iwb-fg) 48%);
  --iwb-syn-type: light-dark(var(--iwb-syn-type-light), var(--iwb-syn-type-dark));
  --iwb-syn-number-light: color-mix(in oklab, #a1651c 80%, var(--iwb-fg) 20%);
  --iwb-syn-number-dark: color-mix(in oklab, #a1651c 52%, var(--iwb-fg) 48%);
  --iwb-syn-number: light-dark(var(--iwb-syn-number-light), var(--iwb-syn-number-dark));
  --iwb-syn-function-light: color-mix(in oklab, #2a6cbd 80%, var(--iwb-fg) 20%);
  --iwb-syn-function-dark: color-mix(in oklab, #2a6cbd 52%, var(--iwb-fg) 48%);
  --iwb-syn-function: light-dark(var(--iwb-syn-function-light), var(--iwb-syn-function-dark));
  --iwb-syn-property-light: color-mix(in oklab, #4a63b8 80%, var(--iwb-fg) 20%);
  --iwb-syn-property-dark: color-mix(in oklab, #4a63b8 52%, var(--iwb-fg) 48%);
  --iwb-syn-property: light-dark(var(--iwb-syn-property-light), var(--iwb-syn-property-dark));
  --iwb-syn-tag-light: color-mix(in oklab, #bb404f 80%, var(--iwb-fg) 20%);
  --iwb-syn-tag-dark: color-mix(in oklab, #bb404f 52%, var(--iwb-fg) 48%);
  --iwb-syn-tag: light-dark(var(--iwb-syn-tag-light), var(--iwb-syn-tag-dark));
  --iwb-syn-heading-light: color-mix(in oklab, #1e70e2 80%, var(--iwb-fg) 20%);
  --iwb-syn-heading-dark: color-mix(in oklab, #1e70e2 52%, var(--iwb-fg) 48%);
  --iwb-syn-heading: light-dark(var(--iwb-syn-heading-light), var(--iwb-syn-heading-dark));
  --iwb-syn-invalid-light: color-mix(in oklab, #bb352c 80%, var(--iwb-fg) 20%);
  --iwb-syn-invalid-dark: color-mix(in oklab, #bb352c 52%, var(--iwb-fg) 48%);
  --iwb-syn-invalid: light-dark(var(--iwb-syn-invalid-light), var(--iwb-syn-invalid-dark));
  --iwb-sidebar: var(--dsw-specific-sidebar-fill, #181b21);
  --iwb-mod: #4c9aff;
  --iwb-add: #4fb477;
  --iwb-del: #e2686f;
  --iwb-conflict: #e2686f;
  /* JetBrains default VCS highlights (IntelliJ Light / Darcula semantics). */
  --iwb-git-untracked: #e2686f;
  --iwb-git-added: #4fb477;
  --iwb-git-modified: #4c9aff;
  --iwb-git-deleted: #e2686f;
  --iwb-git-conflict: #f14c4c;
  --iwb-git-ignored: #b08b4f;
  --iwb-excluded-bg: rgba(176, 139, 79, .16);
  --iwb-font: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif;
  --iwb-mono: "JetBrains Mono", "Cascadia Code", "SF Mono", Consolas, "Courier New", monospace;
}

:where(.iwb-textbtn) {
  height: 28px; padding: 0 11px; border-radius: 6px; display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid var(--iwb-border-crisp, var(--iwb-border)); color: var(--iwb-fg);
  background: var(--iwb-control-fill, var(--iwb-panel-2)); font-size: 12px; font-weight: 500; cursor: pointer;
}

:where(.iwb-textbtn:hover:not(:disabled)) { border-color: var(--iwb-ink-3, var(--iwb-border-strong)); background: var(--iwb-canvas-subtle, var(--iwb-panel)); }

:where(.iwb-textbtn.iwb-primary) {
  background: var(--iwb-primary-bg, #2563eb);
  border-color: transparent;
  color: var(--iwb-primary-fg, #ffffff);
  font-weight: 500;
}

:where(.iwb-textbtn.iwb-primary:hover:not(:disabled)) {
  background: var(--iwb-primary-bg-hover, #1d4ed8);
  border-color: transparent;
  color: var(--iwb-primary-fg, #ffffff);
}

:where(.iwb-textbtn:disabled) { opacity: .5; cursor: not-allowed; }

:where(.iwb-textbtn.iwb-primary:disabled) {
  background: var(--iwb-control-track, light-dark(#eaedf2, #222730));
  border: 1px solid var(--iwb-border-subtle, var(--iwb-border));
  color: var(--iwb-ink-3, var(--iwb-muted));
  opacity: .8;
  cursor: not-allowed;
}

:where(.iwb-textbtn.iwb-danger) { color: var(--iwb-error); }

/* The solid danger button sits on the error colour, not on the brand colour,
   so it keeps its own white text. */
:where(.iwb-textbtn.iwb-danger-solid) { background: var(--iwb-error); color: #ffffff; border-color: transparent; }
:where(.iwb-textbtn.iwb-danger-solid:hover:not(:disabled)) { background: var(--iwb-error); color: #ffffff; border-color: transparent; filter: brightness(1.07); }

:where(.iwb-textbtn.iwb-small) { height: 24px; padding: 0 9px; font-size: 11.5px; }

:where(.iwb-status-item) { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; flex: 0 0 auto; }

/* ── semantic analysis status (PRD-v5 §4.3) ───────────────────────────── */
.iwb-lsp-status,
.iwb-status-item.iwb-lsp-status {
  display: inline-flex; align-items: center; gap: 5px; color: var(--iwb-ink-2);
  min-width: 0; max-width: 360px; flex: 0 1 auto; overflow: hidden; white-space: nowrap;
}

.iwb-lsp-status-dot { width: 6px; height: 6px; flex: 0 0 6px; border-radius: 50%; corner-shape: round; background: currentColor; }

.iwb-lsp-status-ready,
.iwb-status-item.iwb-lsp-status.iwb-lsp-status-ready { color: var(--iwb-success); }

.iwb-lsp-status-warn,
.iwb-status-item.iwb-lsp-status.iwb-lsp-status-warn { color: var(--iwb-warn); }

.iwb-lsp-status-error,
.iwb-status-item.iwb-lsp-status.iwb-lsp-status-error { color: var(--iwb-error); }

.iwb-lsp-status-muted,
.iwb-status-item.iwb-lsp-status.iwb-lsp-status-muted { color: var(--iwb-ink-2); }

.iwb-lsp-status-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }

.iwb-lsp-cancel {
  border: 1px solid var(--iwb-border-crisp); border-radius: 999px; corner-shape: round; padding: 0 7px;
  background: transparent; color: var(--iwb-warn); font-size: 10px; line-height: 15px; cursor: pointer;
  white-space: nowrap; flex: 0 0 auto;
}

.iwb-codeintel-commands {
  display: flex; flex-direction: column; gap: 1px; width: 100%;
}

.iwb-lsp-cancel:hover { background: rgba(215, 162, 74, .14); }

/* The host's file glyph is an inline SVG in a flex row: keep it from being
   squeezed when a long name squeezes the row. */
:where(.iwb-file-icon) { flex: 0 0 auto; }

:where(.iwb-empty) { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 26px 20px; color: var(--iwb-muted); text-align: center; font-size: 12px; }

:where(.iwb-empty-title) { color: var(--iwb-fg); font-size: 13px; font-weight: 600; }

:where(.iwb-link-shell .iwb-textbtn) { font: inherit; cursor: pointer; }

:where(.iwb-link-actions .iwb-textbtn) { height: auto; min-height: 28px; padding: 5px 14px; white-space: normal; text-align: center; }

/*
 * Settings also render outside the .iwb-root pane (the native settings.section
 * page), so the block above carries the design tokens and this section
 * re-declares only what it needs. Hierarchy: group title -> row title -> row
 * hint -> control.
 */
:where(.iwb-settings-section) { width: 100%; }

.iwb-codeintel-settings-page {
  container-type: inline-size;
  container-name: iwb-settings;
  width: 100%;
  max-width: 820px;
  padding: 0;
  color: var(--iwb-fg);
  font-family: var(--iwb-font);
  font-size: 13px;
  line-height: 1.45;
}
.iwb-root .iwb-codeintel-settings-page {
  max-width: none;
}

.iwb-codeintel-page-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 0 16px;
}

.iwb-codeintel-settings-page .iwb-settings-page-title {
  margin: 0; color: var(--iwb-fg); font-size: 17px;
  line-height: 24px; font-weight: 600; letter-spacing: -.01em;
}

.iwb-codeintel-settings-stack {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.iwb-codeintel-settings-stack .iwb-settings-group + .iwb-settings-group {
  margin-top: 0;
  padding-top: 0;
  border-top: 0;
}

.iwb-codeintel-settings-stack .iwb-settings-group-head {
  display: flex; align-items: flex-start; gap: 10px; margin-bottom: 8px;
}

.iwb-codeintel-settings-stack .iwb-settings-group-icon {
  width: 26px; height: 26px; flex: 0 0 26px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 7px;
  background: var(--iwb-canvas-subtle);
  border: 1px solid var(--iwb-border-subtle);
  color: var(--iwb-ink-2);
}

.iwb-codeintel-settings-stack .iwb-settings-group-meta {
  min-width: 0; flex: 1 1 auto;
}

.iwb-codeintel-settings-stack .iwb-settings-group-title-row {
  display: flex; align-items: center; gap: 8px;
}

.iwb-codeintel-settings-stack .iwb-settings-group-title {
  margin: 0; color: var(--iwb-fg); font-size: 13.5px; font-weight: 600; line-height: 1.4;
}

.iwb-codeintel-settings-stack .iwb-settings-count-pill {
  display: inline-flex; align-items: center;
  padding: 1px 8px; border-radius: 999px; corner-shape: round;
  font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums;
  background: var(--iwb-brand-soft);
  border: 1px solid var(--iwb-brand-border);
  color: var(--iwb-brand);
}

.iwb-codeintel-settings-stack .iwb-settings-group-desc {
  margin: 2px 0 0; max-width: 66ch; color: var(--iwb-ink-2); font-size: 12px; line-height: 1.45;
}

.iwb-codeintel-settings-stack .iwb-settings-rows {
  display: flex; flex-direction: column; margin-top: 2px;
  background: var(--iwb-card-fill); border: 1px solid var(--iwb-border-subtle);
  border-radius: 10px; padding: 2px 16px;
}

.iwb-codeintel-settings-stack .iwb-settings-row {
  position: relative;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 6px 16px; min-height: 44px; padding: 9px 0;
  border-bottom: 1px solid var(--iwb-border-subtle);
}

.iwb-codeintel-settings-stack .iwb-settings-rows > .iwb-settings-row:last-child {
  border-bottom: 0;
}

.iwb-codeintel-settings-stack .iwb-settings-label { position: relative; flex: 1 1 172px; min-width: 150px; }
.iwb-codeintel-settings-stack .iwb-settings-title-line { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.iwb-codeintel-settings-stack .iwb-settings-title { color: var(--iwb-fg); font-size: 13px; font-weight: 500; line-height: 1.4; }
.iwb-codeintel-settings-stack .iwb-settings-info-dot {
  display: inline-flex; align-items: center; justify-content: center;
  width: 15px; height: 15px; flex: 0 0 15px;
  border-radius: 50%; corner-shape: round;
  border: 1px solid var(--iwb-border-crisp);
  background: var(--iwb-canvas-subtle);
  color: var(--iwb-ink-3);
  font-family: var(--iwb-mono); font-size: 10px; font-weight: 600; line-height: 1;
  cursor: help; user-select: none; opacity: .68;
  transition: opacity .12s ease, color .12s ease, border-color .12s ease, background .12s ease;
}
.iwb-codeintel-settings-stack .iwb-settings-row:hover .iwb-settings-info-dot,
.iwb-codeintel-settings-stack .iwb-settings-row:focus-within .iwb-settings-info-dot {
  opacity: 1; color: var(--iwb-brand); border-color: var(--iwb-brand-border); background: var(--iwb-brand-soft);
}
.iwb-codeintel-settings-stack .iwb-settings-hint {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.iwb-codeintel-settings-stack .iwb-settings-row[data-has-hint="true"] .iwb-settings-hint {
  position: absolute; left: 0; top: calc(100% + 5px); z-index: 28;
  width: max-content; max-width: min(340px, 76cqw); height: auto; margin: 0;
  padding: 7px 11px; clip: auto; overflow: visible; white-space: normal;
  border-radius: 8px;
  border: 1px solid var(--iwb-border-crisp);
  background: var(--iwb-elevated);
  box-shadow: var(--iwb-popover-shadow);
  color: var(--iwb-ink-2); font-size: 11.5px; line-height: 1.5;
  opacity: 0; visibility: hidden; pointer-events: none;
  transform: translateY(-2px);
  transition: opacity .12s ease, transform .12s ease, visibility .12s;
}
.iwb-codeintel-settings-stack .iwb-settings-rows > .iwb-settings-row[data-has-hint="true"]:last-child:not(:first-child) .iwb-settings-hint {
  top: auto; bottom: calc(100% + 5px); transform: translateY(2px);
}
.iwb-codeintel-settings-stack .iwb-settings-row[data-has-hint="true"]:focus-within .iwb-settings-hint,
.iwb-codeintel-settings-stack .iwb-settings-row[data-has-hint="true"] .iwb-settings-title-line:hover ~ .iwb-settings-hint {
  opacity: 1; visibility: visible; transform: translateY(0);
}

.iwb-codeintel-settings-stack .iwb-settings-control {
  flex: 0 1 auto; margin-left: auto; max-width: 100%;
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
}

.iwb-codeintel-settings-stack .iwb-settings-control input[type="text"],
.iwb-codeintel-settings-stack .iwb-settings-control input[type="number"],
.iwb-codeintel-settings-stack .iwb-settings-control select,
.iwb-codeintel-settings-stack .iwb-settings-language input[type="number"] {
  height: 28px; min-width: 0; padding: 0 9px; color: var(--iwb-fg);
  border: 1px solid var(--iwb-border-crisp); border-radius: 6px; background: var(--iwb-control-fill);
  font-size: 12px; outline: none; transition: border-color .12s ease, box-shadow .12s ease;
}

.iwb-codeintel-settings-stack .iwb-settings-control input[type="text"]:focus,
.iwb-codeintel-settings-stack .iwb-settings-control input[type="number"]:focus,
.iwb-codeintel-settings-stack .iwb-settings-control select:focus,
.iwb-codeintel-settings-stack .iwb-settings-language input[type="number"]:focus {
  border-color: var(--iwb-brand);
  box-shadow: 0 0 0 2px var(--iwb-brand-soft);
}

.iwb-codeintel-settings-stack .iwb-settings-control input[type="text"] { width: min(220px, 100%); }
.iwb-codeintel-settings-stack .iwb-settings-control select { width: 190px; padding-right: 24px; }
.iwb-codeintel-settings-stack .iwb-settings-control input[type="number"] {
  width: 76px; padding-right: 8px; text-align: center; font-variant-numeric: tabular-nums;
}

.iwb-codeintel-settings-stack .iwb-settings-shortcut-input {
  width: 128px !important;
  text-align: center;
  font-family: var(--iwb-mono);
  font-size: 11.5px !important;
  background: var(--iwb-canvas-subtle) !important;
}

.iwb-codeintel-settings-stack .iwb-settings-shortcuts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 24px;
}

.iwb-codeintel-settings-stack .iwb-settings-shortcuts-grid .iwb-settings-row:nth-last-child(-n+2) {
  border-bottom: 0;
}

.iwb-codeintel-settings-stack .iwb-switch {
  position: relative; display: inline-flex; flex: 0 0 auto; width: 34px; height: 19px;
}
.iwb-codeintel-settings-stack .iwb-switch input[type="checkbox"] {
  appearance: none; -webkit-appearance: none; box-sizing: border-box;
  position: absolute; inset: 0; width: 34px; height: 19px; margin: 0;
  border: 0; border-radius: 999px; corner-shape: round;
  background: var(--dsw-alias-border-l3, var(--iwb-border-strong));
  cursor: pointer; transition: background 120ms ease;
}
.iwb-codeintel-settings-stack .iwb-switch input[type="checkbox"]:checked {
  background: var(--iwb-brand);
}
.iwb-codeintel-settings-stack .iwb-switch-thumb {
  position: absolute; top: 2px; left: 2px; width: 15px; height: 15px;
  border-radius: 50%; corner-shape: round; pointer-events: none;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, .18);
  transition: transform 120ms ease;
}
.iwb-codeintel-settings-stack .iwb-switch input[type="checkbox"]:checked + .iwb-switch-thumb {
  transform: translateX(15px);
}

.iwb-codeintel-settings-stack .iwb-settings-note {
  margin: 10px 0 2px; padding: 9px 12px; border-radius: 8px;
  background: var(--iwb-canvas-subtle); border: 1px solid var(--iwb-border-subtle);
  color: var(--iwb-ink-2); font-size: 11.5px; line-height: 1.45;
  display: flex; flex-direction: column; gap: 3px;
}
.iwb-codeintel-settings-stack .iwb-settings-mem-primary {
  display: flex; align-items: center; gap: 7px; color: var(--iwb-fg); font-weight: 500;
}
.iwb-codeintel-settings-stack .iwb-settings-mem-dot {
  width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; corner-shape: round;
  background: var(--iwb-success);
}
.iwb-codeintel-settings-stack .iwb-settings-mem-tight .iwb-settings-mem-dot { background: var(--iwb-warn); }
.iwb-codeintel-settings-stack .iwb-settings-mem-low .iwb-settings-mem-dot { background: var(--iwb-error); }
.iwb-codeintel-settings-stack .iwb-settings-mem-sub { padding-left: 14px; color: var(--iwb-ink-3); font-size: 11px; }

.iwb-codeintel-settings-stack .iwb-settings-note-warn {
  border-color: color-mix(in srgb, var(--iwb-warn) 45%, var(--iwb-border));
  background: color-mix(in srgb, var(--iwb-warn) 9%, var(--iwb-panel));
  color: var(--iwb-fg);
}
.iwb-codeintel-settings-stack .iwb-settings-note-title { font-weight: 600; color: var(--iwb-warn); }

.iwb-codeintel-settings-stack .iwb-settings-warning {
  margin: 4px 0 10px; padding: 7px 11px; border-radius: 7px;
  background: color-mix(in srgb, var(--iwb-warn) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--iwb-warn) 28%, transparent);
  color: var(--iwb-warn); font-size: 11.5px;
}

.iwb-codeintel-settings-stack .iwb-settings-language {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px;
  padding: 9px 0; min-width: 0; font-size: 13px; color: var(--iwb-fg);
  border-bottom: 1px solid var(--iwb-border-subtle);
}
.iwb-codeintel-settings-stack .iwb-settings-rows > .iwb-settings-language:last-child {
  border-bottom: 0;
}
.iwb-codeintel-settings-stack .iwb-settings-language[data-off="true"] .iwb-settings-language-meta {
  opacity: .62;
}
.iwb-codeintel-settings-stack .iwb-settings-language-toggle {
  display: inline-flex; align-items: center; gap: 11px; min-width: 152px; flex: 1 1 172px;
}
.iwb-codeintel-settings-stack .iwb-settings-language-meta {
  display: flex; flex-direction: column; gap: 1px; min-width: 0;
}
.iwb-codeintel-settings-stack .iwb-settings-language-title-line {
  display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap;
}
.iwb-codeintel-settings-stack .iwb-settings-language-name {
  font-weight: 600; font-size: 12.5px; white-space: nowrap;
}
.iwb-codeintel-settings-stack .iwb-settings-language-name[data-brand] {
  font-size: 0;
}
.iwb-codeintel-settings-stack .iwb-settings-language-name[data-brand]::before {
  content: attr(data-brand);
  font-size: 12.5px;
}
.iwb-codeintel-settings-stack .iwb-settings-language-cmd {
  color: var(--iwb-ink-3); font-family: var(--iwb-mono); font-size: 11px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.iwb-codeintel-settings-stack .iwb-settings-language-right {
  display: inline-flex; align-items: center; gap: 8px; flex: 0 1 auto; margin-left: auto; flex-wrap: wrap;
}
.iwb-codeintel-settings-stack .iwb-settings-unit-box {
  display: inline-flex; align-items: center; gap: 4px;
}
.iwb-codeintel-settings-stack .iwb-settings-language input[type="number"] {
  width: 68px; padding-right: 6px; text-align: center; font-variant-numeric: tabular-nums;
}
.iwb-codeintel-settings-stack .iwb-settings-language-unit {
  color: var(--iwb-ink-3); font-size: 11px; font-family: var(--iwb-mono);
}

.iwb-codeintel-settings-stack .iwb-settings-missing-strip {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}

.iwb-codeintel-settings-stack .iwb-settings-advanced {
  border: 1px solid var(--iwb-border-subtle);
  border-radius: 10px;
  background: var(--iwb-card-fill);
  overflow: hidden;
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-summary {
  list-style: none;
  display: flex; align-items: center; gap: 10px;
  padding: 10px 14px;
  cursor: pointer; user-select: none;
  background: var(--iwb-canvas-subtle);
  transition: background .12s ease;
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-summary::-webkit-details-marker {
  display: none;
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-summary:hover {
  background: color-mix(in srgb, var(--iwb-brand) 5%, var(--iwb-canvas-subtle));
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-title {
  font-size: 13px; font-weight: 600; color: var(--iwb-fg); flex: 1 1 auto; min-width: 0;
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-pill {
  font-size: 11px; font-family: var(--iwb-mono); color: var(--iwb-ink-2);
  padding: 2px 8px; border-radius: 999px; corner-shape: round;
  background: var(--iwb-card-fill); border: 1px solid var(--iwb-border-subtle);
  white-space: nowrap;
}
.iwb-codeintel-settings-stack .iwb-settings-adv-chevron {
  color: var(--iwb-ink-3); transition: transform .15s ease; flex: 0 0 auto;
}
.iwb-codeintel-settings-stack .iwb-settings-advanced[open] .iwb-settings-adv-chevron {
  transform: rotate(90deg);
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-body {
  padding: 12px 14px 14px;
  border-top: 1px solid var(--iwb-border-subtle);
  display: flex; flex-direction: column; gap: 10px;
}
.iwb-codeintel-settings-stack .iwb-settings-subhead {
  font-size: 11.5px; font-weight: 600; color: var(--iwb-ink-2);
  letter-spacing: .01em; margin-top: 2px;
}
.iwb-codeintel-settings-stack .iwb-settings-advanced-body .iwb-settings-rows {
  background: var(--iwb-canvas-subtle);
}

@container iwb-settings (max-width: 560px) {
  .iwb-codeintel-settings-stack .iwb-settings-shortcuts-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .iwb-codeintel-settings-stack .iwb-settings-shortcuts-grid .iwb-settings-row:nth-last-child(2) {
    border-bottom: 1px solid var(--iwb-border-subtle);
  }
  .iwb-codeintel-settings-stack .iwb-settings-advanced-pill {
    display: none;
  }
}

@container iwb-settings (max-width: 400px) {
  .iwb-codeintel-settings-stack .iwb-settings-control { width: 100%; justify-content: flex-start; margin-left: 0; }
}

:where(.iwb-modal-backdrop) {
  position: absolute; inset: 0; background: var(--iwb-scrim); display: flex; align-items: center; justify-content: center; z-index: 50;
  white-space: normal; line-height: 1.45;
}

/* A blocking confirmation has to be above the dialog it answers: the
   "unsaved changes" warning is raised while the project picker is still
   open, and both backdrops share the same z-index and the same containing
   block - so the later one in the DOM would cover the warning. The deeper
   dim also keeps the two layers from stacking into a black screen. */
:where(.iwb-modal-backdrop.iwb-confirm-backdrop) { z-index: 55; background: rgba(0, 0, 0, .6); }

:where(.iwb-modal) {
  width: min(440px, calc(100% - 40px)); border-radius: 12px; border: 1px solid var(--iwb-border-crisp);
  background: var(--iwb-elevated); box-shadow: var(--iwb-popover-shadow); padding: 18px 20px;
}

:where(.iwb-modal h2) { font-size: 15px; font-weight: 600; margin: 0 0 8px; }

:where(.iwb-modal p) { margin: 0 0 16px; color: var(--iwb-ink-2); font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; user-select: text; }

:where(.iwb-modal-head) {
  display: flex; align-items: center; gap: 8px; flex: 0 0 auto;
  padding: 13px 16px 11px 20px; border-bottom: 1px solid var(--iwb-border-subtle, var(--iwb-border));
  background: var(--iwb-elevated, var(--iwb-overlay)); position: relative; z-index: 3;
}

:where(.iwb-modal-head h2) { margin: 0; flex: 1; }

:where(.iwb-modal-body) { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 18px; }

:where(.iwb-modal-foot) { flex: 0 0 auto; padding: 10px 18px 13px; border-top: 1px solid var(--iwb-border); background: var(--iwb-overlay); }

:where(.iwb-modal-actions) { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }

:where(.iwb-modal-actions .iwb-textbtn) {
  height: 30px; padding: 0 14px; font-size: 12.5px;
  border-color: var(--iwb-border-crisp, var(--iwb-border-strong)); background: var(--iwb-control-fill, var(--iwb-panel-2));
}

:where(.iwb-modal-actions .iwb-textbtn:hover:not(:disabled)) {
  border-color: var(--iwb-ink-3, var(--iwb-muted)); background: var(--iwb-canvas-subtle, var(--iwb-panel));
}

:where(.iwb-modal-actions .iwb-textbtn.iwb-primary) {
  background: var(--iwb-primary-bg, #2563eb); border-color: transparent; color: var(--iwb-primary-fg, #ffffff); font-weight: 500;
}

:where(.iwb-modal-actions .iwb-textbtn.iwb-primary:hover:not(:disabled)) {
  background: var(--iwb-primary-bg-hover, #1d4ed8); border-color: transparent; color: var(--iwb-primary-fg, #ffffff);
}

:where(.iwb-modal-actions .iwb-textbtn.iwb-primary:disabled) {
  background: var(--iwb-control-track, light-dark(#eaedf2, #222730)); border-color: var(--iwb-border-subtle); color: var(--iwb-ink-3); opacity: .78;
}

:where(.iwb-modal-actions .iwb-textbtn.iwb-danger-solid) {
  background: var(--iwb-error); border-color: transparent; color: #ffffff;
}
:where(.iwb-modal-actions .iwb-textbtn.iwb-danger-solid:hover:not(:disabled)) {
  background: var(--iwb-error); border-color: transparent; color: #ffffff; filter: brightness(1.07);
}

:where(.iwb-toast) {
  position: absolute; right: 14px; bottom: 34px; max-width: 420px; padding: 9px 12px; border-radius: 8px;
  border: 1px solid var(--iwb-border-crisp, var(--iwb-border-strong)); background: var(--iwb-elevated, var(--iwb-overlay));
  box-shadow: var(--iwb-popover-shadow); font-size: 12px; z-index: 60; display: flex; gap: 8px; align-items: flex-start;
  white-space: normal; line-height: 1.45;
}

:where(.iwb-toast.iwb-error) { border-color: rgba(226, 104, 111, .55); }

:where(.iwb-toast.iwb-success) { border-color: rgba(79, 180, 119, .55); }

:where(.iwb-toast-text) { min-width: 0; }

:where(.iwb-toast-detail) { color: var(--iwb-muted); font-size: 11px; margin-top: 3px; white-space: pre-wrap; word-break: break-word; user-select: text; }

:where(.iwb-toast-action) { margin-top: 8px; align-self: flex-start; }

:where(.iwb-modal-hint) { color: var(--iwb-muted); font-size: 12px; margin: -2px 0 12px; }

:where(.iwb-editor-scoped-backdrop .iwb-modal) { width: min(440px, 100%); }

/* The title stays on one line; the body explains the conflict and may wrap -
   it is clamped to three lines and carries the full text in its title. */
:where(.iwb-editor-scoped-backdrop .iwb-modal h2) { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

:where(.iwb-editor-scoped-backdrop .iwb-modal p) {
  white-space: normal; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}

:where(.iwb-editor-scoped-backdrop .iwb-modal-actions) { flex-wrap: wrap; }

:where(.iwb-search-warn) { color: var(--iwb-warn); }

:where(.iwb-search-hit) {
  display: flex; align-items: center; gap: 10px; width: 100%; height: 23px; padding: 0 12px 0 20px;
  text-align: left; font-family: var(--iwb-mono); font-size: 11.5px; color: var(--iwb-fg);
}

:where(.iwb-search-hit:hover) { background: rgba(76,154,255,.12); }

:where(.iwb-search-error) { padding: 12px; color: var(--iwb-error); font-size: 12px; white-space: pre-wrap; }

:where(.iwb-quick-backdrop) { position: absolute; inset: 0; z-index: 70; background: var(--iwb-scrim); display: flex; align-items: flex-start; justify-content: center; padding-top: 8vh; white-space: normal; line-height: 1.45; }

:where(.iwb-quick) {
  width: min(680px, calc(100% - 32px)); max-height: 74%; display: flex; flex-direction: column;
  border-radius: 12px; border: 1px solid var(--iwb-border-crisp); background: var(--iwb-elevated);
  box-shadow: var(--iwb-popover-shadow); overflow: hidden;
}

:where(.iwb-quick-head) { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--iwb-border-subtle); background: var(--iwb-elevated); }

:where(.iwb-quick-title) { color: var(--iwb-ink-2); font-size: 12px; font-weight: 600; white-space: nowrap; }

:where(.iwb-quick-input) { flex: 1; min-width: 80px; height: 30px; padding: 0 6px; border: 0; background: transparent; color: var(--iwb-fg); outline: none; font-size: 13.5px; user-select: text; }

:where(.iwb-quick-list) { overflow: auto; padding: 6px; min-height: 44px; background: var(--iwb-elevated); }

:where(.iwb-quick-row) { display: flex; align-items: center; gap: 10px; width: 100%; height: 32px; padding: 0 10px; border-radius: 7px; text-align: left; }

:where(.iwb-quick-row.iwb-selected) { background: var(--iwb-brand-soft); }

:where(.iwb-quick-name) { font-size: 13px; color: var(--iwb-fg); white-space: nowrap; }

:where(.iwb-quick-dir) { color: var(--iwb-ink-2); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

:where(.iwb-quick-empty) { padding: 24px 18px; text-align: center; color: var(--iwb-ink-2); font-size: 12.5px; }

:where(.iwb-quick-foot) { padding: 7px 14px; border-top: 1px solid var(--iwb-border-subtle); background: var(--iwb-canvas-subtle); color: var(--iwb-ink-2); font-size: 11px; }

/* ── Find in Files popup (FIND-01 / FIND-02) ───────────────────────────── */
/* The popup reuses the Quick Open skeleton: the same backdrop (z-index 70,
   above every modal), the same panel, the same head and foot. Only the body
   differs - the hits on top (40%), the context of the selected hit below
   (60%), so a click never takes the code away from the user. */
:where(.iwb-search-popup-backdrop) { padding-top: 4vh; }

:where(.iwb-search-popup) {
  width: min(900px, calc(100% - 32px)); height: min(640px, calc(100% - 40px)); max-height: none;
  display: flex; flex-direction: column;
}

:where(.iwb-search-popup-meta) {
  display: flex; align-items: center; gap: 8px; padding: 5px 10px;
  border-bottom: 1px solid var(--iwb-border); color: var(--iwb-muted); font-size: 10.5px;
}

:where(.iwb-search-popup-list) { flex: 0 0 40%; min-height: 0; overflow: auto; padding: 4px; }

/* The upper half is a plain list of the files that matched - one row per
   file, with its match count. The matches themselves are the preview below:
   repeating them under the file row made the list a wall of text and left
   the preview empty. */
:where(.iwb-search-popup-file) {
  display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 9px;
  border-radius: 5px; text-align: left; font-size: 12px; color: var(--iwb-fg);
}

:where(.iwb-search-popup-file:hover) { background: rgba(127, 127, 127, .1); }

:where(.iwb-search-popup-file.iwb-selected) { background: var(--iwb-brand-soft); box-shadow: inset 2px 0 0 var(--iwb-brand); }

:where(.iwb-search-popup-file-name) { flex: 0 0 auto; white-space: nowrap; }

:where(.iwb-search-popup-file-dir) { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--iwb-muted); font-size: 10.5px; }

:where(.iwb-search-popup-file-count) {
  flex: 0 0 auto; margin-left: auto; color: var(--iwb-muted); font-size: 10.5px;
  font-variant-numeric: tabular-nums; white-space: nowrap;
}

:where(.iwb-search-popup-preview) { flex: 1 1 60%; min-height: 0; overflow: auto; border-top: 1px solid var(--iwb-border); }

:where(.iwb-search-popup-blocks) { padding: 6px 0 12px; }

/* One hit of the selected file with the lines around it. */
:where(.iwb-search-popup-block) { padding-bottom: 8px; }

:where(.iwb-search-popup-block-head) {
  display: flex; align-items: baseline; gap: 10px; padding: 2px 10px;
  color: var(--iwb-muted); font-size: 10.5px;
}

:where(.iwb-search-popup-block-pos) { flex: 0 0 auto; font-family: var(--iwb-mono); }

:where(.iwb-search-popup-block-preview) {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

:where(.iwb-search-popup-code) { padding: 2px 0; font-family: var(--iwb-mono); font-size: 11.5px; line-height: 1.6; }

:where(.iwb-search-popup-line) { display: flex; gap: 10px; padding: 0 10px; color: var(--iwb-muted); opacity: .75; }

:where(.iwb-search-popup-line.iwb-hit) { background: var(--iwb-brand-soft); color: var(--iwb-fg); opacity: 1; }

:where(.iwb-search-popup-number) {
  flex: 0 0 44px; width: 44px; text-align: right; color: var(--iwb-muted);
  font-variant-numeric: tabular-nums; user-select: none;
}

:where(.iwb-search-popup-text) { flex: 1 1 auto; min-width: 0; white-space: pre; }

/* ── completion popup, hover documentation, signature help & references ─── */
.iwb-codemirror .cm-tooltip {
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129)) !important;
  color: var(--iwb-fg) !important;
  border: 1px solid var(--iwb-border-crisp, light-dark(#d4d9e2, #363d4a)) !important;
  border-radius: 10px !important;
  box-shadow: var(--iwb-popover-shadow) !important;
  font-family: var(--iwb-font);
  overflow: hidden;
}

.iwb-codemirror .cm-tooltip-section {
  background: transparent !important;
  border-top: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37)) !important;
  padding: 0 !important;
}
.iwb-codemirror .cm-tooltip-section:first-child {
  border-top: 0 !important;
}

.iwb-codemirror .cm-tooltip.cm-tooltip-autocomplete {
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129)) !important;
  border: 1px solid var(--iwb-border-crisp, light-dark(#d4d9e2, #363d4a)) !important;
  border-radius: 10px !important;
  padding: 4px !important;
  overflow: visible !important;
  box-shadow: var(--iwb-popover-shadow) !important;
}

.iwb-codemirror .cm-tooltip-autocomplete > ul {
  font-family: var(--iwb-mono) !important;
  font-size: 12.5px !important;
  max-height: 264px !important;
  min-width: 260px !important;
  max-width: min(520px, 78vw) !important;
  background: transparent !important;
  padding: 0 !important;
  margin: 0 !important;
  scrollbar-width: thin;
}

.iwb-codemirror .cm-tooltip-autocomplete > ul > li {
  display: flex !important;
  align-items: center !important;
  gap: 7px !important;
  padding: 4px 9px !important;
  min-height: 26px;
  line-height: 1.45 !important;
  color: var(--iwb-fg) !important;
  border-radius: 6px !important;
  margin: 1px 0 !important;
  cursor: pointer;
}

.iwb-codemirror .cm-tooltip-autocomplete > ul > li:hover:not([aria-selected]) {
  background: var(--iwb-canvas-subtle, light-dark(#f6f8fa, #15181f)) !important;
}

/* Selected completion row: soft brand tint + crisp foreground (never harsh pitch-black). */
.iwb-codemirror .cm-tooltip-autocomplete > ul > li[aria-selected] {
  background: var(--iwb-brand-soft, light-dark(rgba(37, 99, 235, .11), rgba(92, 156, 255, .18))) !important;
  color: var(--iwb-fg) !important;
}

.iwb-codemirror .cm-tooltip-autocomplete-disabled > ul > li[aria-selected] {
  background: var(--iwb-canvas-subtle) !important;
  color: var(--iwb-ink-2) !important;
}

.iwb-codemirror .cm-tooltip-autocomplete > ul > li .cm-completionLabel {
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--iwb-mono) !important;
}

.iwb-codemirror .cm-tooltip-autocomplete > ul > li .cm-completionMatchedText {
  color: var(--iwb-brand, light-dark(#2563eb, #5c9cff)) !important;
  font-weight: 700 !important;
  text-decoration: none !important;
}

.iwb-codemirror .cm-tooltip-autocomplete > ul > li .cm-completionDetail {
  margin-left: auto !important;
  padding-left: 12px;
  color: var(--iwb-ink-3, light-dark(#6b7280, #7d8694)) !important;
  font-family: var(--iwb-font) !important;
  font-size: 11px !important;
  font-style: normal !important;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 190px;
}

/* JetBrains-style compact 1-letter monospace symbol kind badges (replacing raw emoji). */
.iwb-codemirror .cm-completionIcon {
  flex: 0 0 17px !important;
  width: 17px !important;
  height: 17px !important;
  padding: 0 !important;
  margin: 0 !important;
  border-radius: 4px;
  display: inline-flex !important;
  align-items: center;
  justify-content: center;
  font-family: var(--iwb-mono) !important;
  font-size: 10px !important;
  font-weight: 700 !important;
  line-height: 1 !important;
  opacity: 1 !important;
  color: var(--iwb-ink-2, light-dark(#4b5563, #9ca3af));
  background: color-mix(in srgb, currentColor 13%, transparent);
}
.iwb-codemirror .cm-completionIcon::after { content: '·' !important; font-size: 11px !important; }
.iwb-codemirror .cm-completionIcon-function,
.iwb-codemirror .cm-completionIcon-method { color: light-dark(#2563eb, #60a5fa); }
.iwb-codemirror .cm-completionIcon-function::after { content: 'f' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-method::after { content: 'm' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-class { color: light-dark(#0d9488, #2dd4bf); }
.iwb-codemirror .cm-completionIcon-class::after { content: 'C' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-interface,
.iwb-codemirror .cm-completionIcon-type { color: light-dark(#0284c7, #38bdf8); }
.iwb-codemirror .cm-completionIcon-interface::after { content: 'I' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-type::after { content: 'T' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-keyword { color: light-dark(#7c3aed, #a78bfa); }
.iwb-codemirror .cm-completionIcon-keyword::after { content: 'k' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-variable,
.iwb-codemirror .cm-completionIcon-constant,
.iwb-codemirror .cm-completionIcon-enum { color: light-dark(#b45309, #fbbf24); }
.iwb-codemirror .cm-completionIcon-variable::after { content: 'v' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-constant::after { content: 'c' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-enum::after { content: 'E' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-property { color: light-dark(#4f46e5, #818cf8); }
.iwb-codemirror .cm-completionIcon-property::after { content: 'p' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-namespace { color: light-dark(#15803d, #4ade80); }
.iwb-codemirror .cm-completionIcon-namespace::after { content: 'M' !important; font-size: 10px !important; }
.iwb-codemirror .cm-completionIcon-text::after { content: 's' !important; font-size: 10px !important; }

.iwb-codemirror .cm-tooltip.cm-completionInfo {
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129)) !important;
  color: var(--iwb-ink-2) !important;
  border: 1px solid var(--iwb-border-crisp, light-dark(#d4d9e2, #363d4a)) !important;
  border-radius: 10px !important;
  padding: 10px 12px !important;
  margin: 0 6px;
  max-width: 380px !important;
  max-height: 264px;
  overflow: auto;
  box-shadow: var(--iwb-popover-shadow) !important;
  font-family: var(--iwb-font);
  font-size: 12px;
  line-height: 1.55;
}

/* ── hover card and signature help (NAV-04) ────────────────────────────── */
/* Note: CodeMirror renders div.cm-tooltip.cm-tooltip-hover as the outer shell
   and div.cm-lsp-hover-tooltip.cm-lsp-documentation inside .cm-tooltip-section,
   so both outer and inner selectors are styled. */
.iwb-codemirror .cm-tooltip.cm-tooltip-hover {
  max-width: min(520px, 78vw);
  max-height: 340px;
  overflow: auto;
  scrollbar-width: thin;
}

.iwb-codemirror .cm-lsp-hover-tooltip,
.iwb-codemirror .cm-lsp-signature-tooltip {
  background: transparent !important;
  color: var(--iwb-fg) !important;
  padding: 10px 13px !important;
  max-width: min(520px, 78vw);
  font-family: var(--iwb-font);
  font-size: 12.5px;
  line-height: 1.58;
}

.iwb-codemirror .cm-lsp-documentation {
  padding: 0 !important;
  color: var(--iwb-ink-2, light-dark(#4b5563, #9ca3af));
  font-family: var(--iwb-font);
  font-size: 12.5px;
  line-height: 1.58;
  word-break: break-word;
}

.iwb-codemirror .cm-lsp-documentation p {
  margin: 5px 0 !important;
}
.iwb-codemirror .cm-lsp-documentation p:first-child {
  margin-top: 0 !important;
}
.iwb-codemirror .cm-lsp-documentation p:last-child {
  margin-bottom: 0 !important;
}

.iwb-codemirror .cm-lsp-documentation strong,
.iwb-codemirror .cm-lsp-documentation h1,
.iwb-codemirror .cm-lsp-documentation h2,
.iwb-codemirror .cm-lsp-documentation h3,
.iwb-codemirror .cm-lsp-documentation h4 {
  color: var(--iwb-fg);
  font-weight: 600;
}

.iwb-codemirror .cm-lsp-documentation hr {
  border: 0 !important;
  border-top: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37)) !important;
  margin: 8px 0 !important;
}

.iwb-codemirror .cm-lsp-documentation ul,
.iwb-codemirror .cm-lsp-documentation ol {
  margin: 4px 0 6px;
  padding-left: 18px;
}

.iwb-codemirror .cm-lsp-documentation pre,
.iwb-codemirror .cm-lsp-signature {
  font-family: var(--iwb-mono) !important;
  font-size: 11.5px;
  line-height: 1.55;
  background: var(--iwb-canvas-subtle, light-dark(#f6f8fa, #15181f)) !important;
  color: var(--iwb-fg) !important;
  border: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
  border-radius: 7px;
  padding: 7px 10px;
  margin: 6px 0 !important;
  overflow-x: auto;
  scrollbar-width: thin;
}
.iwb-codemirror .cm-lsp-documentation pre:first-child {
  margin-top: 0 !important;
}
.iwb-codemirror .cm-lsp-documentation pre:last-child {
  margin-bottom: 0 !important;
}

.iwb-codemirror .cm-lsp-documentation code {
  font-family: var(--iwb-mono) !important;
  font-size: 11.5px;
  background: var(--iwb-canvas-subtle, light-dark(#f6f8fa, #15181f)) !important;
  color: var(--iwb-fg) !important;
  border: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
  border-radius: 4px;
  padding: 1px 5px;
}

.iwb-codemirror .cm-sqlite-hover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.iwb-codemirror .cm-sqlite-hover-loc {
  font-family: var(--iwb-mono);
  font-size: 11px;
  color: var(--iwb-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.iwb-codemirror .cm-sqlite-hover-badge {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  padding: 1px 6px;
  border-radius: 999px;
  background: light-dark(rgba(37, 99, 235, 0.09), rgba(96, 165, 250, 0.14));
  color: light-dark(#1d4ed8, #93c5fd);
  border: 1px solid light-dark(rgba(37, 99, 235, 0.2), rgba(96, 165, 250, 0.25));
}

.iwb-codemirror .cm-sqlite-hover-doc {
  margin: 6px 0 0 !important;
  white-space: pre-wrap;
  color: var(--iwb-ink-2);
}

.iwb-settings-ws-rules {
  padding: 12px 16px 14px;
  border-top: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.iwb-settings-ws-rules-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.iwb-settings-ws-rules-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.iwb-settings-ws-rule-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--iwb-canvas-subtle, light-dark(#f6f8fa, #15181f));
  border: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
}

.iwb-settings-ws-rule-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.iwb-settings-ws-rule-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--iwb-fg);
}

.iwb-codemirror .cm-lsp-documentation pre code {
  background: transparent !important;
  border: 0 !important;
  padding: 0 !important;
  border-radius: 0;
  font-size: inherit;
}

.iwb-codemirror .cm-lsp-signature-tooltip {
  max-height: 220px !important;
  overflow-y: auto !important;
}
.iwb-codemirror .cm-lsp-signature {
  margin: 0 !important;
}
.iwb-codemirror .cm-lsp-active-parameter {
  color: var(--iwb-brand, light-dark(#2563eb, #5c9cff)) !important;
  background: var(--iwb-brand-soft, light-dark(rgba(37, 99, 235, .1), rgba(92, 156, 255, .18)));
  font-weight: 600;
  text-decoration: none !important;
  border-radius: 4px;
  padding: 0 3px;
}
.iwb-codemirror .cm-lsp-signature-documentation {
  margin-top: 7px;
}
.iwb-codemirror .cm-lsp-signature-num {
  color: var(--iwb-ink-3) !important;
  font-family: var(--iwb-mono) !important;
}

/* ── inline Find References bottom panel ───────────────────────────────── */
.iwb-codemirror .cm-lsp-reference-panel {
  max-height: 220px;
  overflow-y: auto;
  padding: 6px;
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129));
  border-top: 1px solid var(--iwb-border-subtle);
  font-family: var(--iwb-mono);
  font-size: 12px;
}
.iwb-codemirror .cm-lsp-reference-file {
  font-family: var(--iwb-font);
  font-weight: 600;
  font-size: 11.5px;
  color: var(--iwb-ink-2);
  padding: 5px 8px 3px;
}
.iwb-codemirror .cm-lsp-reference {
  padding: 3px 8px;
  border-radius: 5px;
  cursor: pointer;
  color: var(--iwb-fg);
  white-space: pre;
  overflow: hidden;
  text-overflow: ellipsis;
}
.iwb-codemirror .cm-lsp-reference:hover {
  background: var(--iwb-canvas-subtle);
}
.iwb-codemirror .cm-lsp-reference[aria-selected] {
  background: var(--iwb-brand-soft) !important;
  color: var(--iwb-fg) !important;
}
.iwb-codemirror .cm-lsp-reference strong {
  color: var(--iwb-brand);
  font-weight: 700;
}
.iwb-codemirror .cm-lsp-reference-line {
  color: var(--iwb-ink-3);
  opacity: 1 !important;
}

/* ── the Ctrl+hover jump hint (NAV-01) ───────────────────────────────── */
/* JetBrains promises the target before the click: holding the modifier turns
   the identifier under the pointer blue and underlines it. The rule has to
   beat the syntax-highlight colours of the token inside the mark, so the
   colour is forced on the mark and on its children. */
.iwb-codemirror .iwb-ctrl-hover-symbol,
.iwb-codemirror .iwb-ctrl-hover-symbol * {
  color: var(--iwb-brand) !important;
  text-decoration: underline !important;
  text-decoration-color: var(--iwb-brand) !important;
  text-underline-offset: 2px;
  text-decoration-thickness: 1px;
  cursor: pointer;
}

/* ── text-match marker for the conservative Find Usages (NAV-03) ───────── */
.iwb-search-textmatch-note {
  display: inline-flex; align-items: center; gap: 5px; margin-bottom: 6px;
  padding: 2px 8px; border-radius: 999px; font-size: 10.5px;
  color: var(--iwb-warn); border: 1px solid currentColor; background: rgba(215, 162, 74, .08);
}

.iwb-search-textmatch {
  font-size: 9.5px; line-height: 15px; color: var(--iwb-warn);
  border: 1px solid currentColor; border-radius: 999px; padding: 0 5px; flex: 0 0 auto;
}

/* ── semantic diagnostics panel (MEM-03) ───────────────────────────────── */
/* Note: CodeIntel overlays mount inside the statusbar slot (.iwb-statusbar),
   which declares "white-space: nowrap; line-height: 1". Reset both explicitly
   so multi-line diagnostic cards, paths, and reason callouts wrap cleanly. */
.iwb-lsp-diag-backdrop {
  position: absolute;
  inset: 0;
  z-index: 98;
  background: var(--iwb-scrim, light-dark(rgba(15, 23, 42, .26), rgba(0, 0, 0, .56)));
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  white-space: normal;
  line-height: 1.45;
}

.iwb-modal.iwb-lsp-diagnostics,
.iwb-lsp-diagnostics {
  width: min(520px, calc(100% - 28px));
  max-height: min(84%, 640px);
  display: flex;
  flex-direction: column;
  padding: 0;
  border-radius: 12px;
  border: 1px solid var(--iwb-border-crisp, light-dark(#d4d9e2, #363d4a));
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129));
  color: var(--iwb-fg);
  box-shadow: var(--iwb-popover-shadow, 0 20px 46px -10px rgba(15, 23, 42, .2));
  font-family: var(--iwb-font);
  white-space: normal;
  line-height: 1.45;
  overflow: hidden;
}

.iwb-lsp-diag-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 16px 12px 18px;
  border-bottom: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129));
}

.iwb-lsp-diag-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.iwb-lsp-diag-title,
.iwb-modal.iwb-lsp-diagnostics h2.iwb-lsp-diag-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--iwb-fg);
}

.iwb-lsp-diag-close {
  width: 26px;
  height: 26px;
  flex: 0 0 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--iwb-ink-3, light-dark(#6b7280, #7d8694));
  font-size: 12px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}

.iwb-lsp-diag-close:hover {
  background: var(--iwb-canvas-subtle, light-dark(#f3f4f6, #262c36));
  color: var(--iwb-fg);
}

.iwb-lsp-diagnostics-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 15px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.iwb-lsp-diag-card {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  border-radius: 10px;
  border: 1px solid var(--iwb-border-crisp, light-dark(#d8dee8, #303744));
  background: var(--iwb-card-fill, light-dark(#ffffff, #1b1f27));
  box-shadow: light-dark(0 1px 2px rgba(15, 23, 42, .03), none);
  padding: 0;
  overflow: hidden;
}

.iwb-lsp-diag-row {
  display: grid;
  grid-template-columns: 116px minmax(0, 1fr);
  align-items: stretch;
  gap: 0;
  min-width: 0;
  border-bottom: 1px solid var(--iwb-border-subtle, light-dark(#eaeef4, #262c36));
}

.iwb-lsp-diag-row:last-child {
  border-bottom: 0;
}

.iwb-lsp-diag-label {
  display: flex;
  align-items: center;
  padding: 9px 13px;
  background: var(--iwb-canvas-subtle, light-dark(#f6f8fb, #15181f));
  border-right: 1px solid var(--iwb-border-subtle, light-dark(#eaeef4, #262c36));
  color: var(--iwb-ink-2, light-dark(#4b5563, #9ca3af));
  font-size: 12px;
  font-weight: 500;
  line-height: 1.45;
  white-space: nowrap;
}

.iwb-lsp-diag-row-top .iwb-lsp-diag-label {
  align-items: flex-start;
  padding-top: 10.5px;
}

.iwb-lsp-diag-value {
  display: flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  padding: 9px 14px;
  color: var(--iwb-fg);
  font-size: 12.5px;
  line-height: 1.5;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  user-select: text;
}

.iwb-lsp-diag-inline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.iwb-lsp-diag-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 3px;
}

.iwb-lsp-diag-num {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
}

.iwb-lsp-diag-subtext {
  font-size: 11.5px;
  color: var(--iwb-ink-3, light-dark(#6b7280, #8a93a1));
  line-height: 1.45;
  white-space: normal;
  overflow-wrap: anywhere;
}

.iwb-lsp-diag-status-pill,
.iwb-lsp-diag-subbadge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 21px;
  padding: 0 8.5px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  border: 1px solid var(--iwb-border-crisp, light-dark(#d4d9e2, #363d4a));
  background: var(--iwb-canvas-subtle, light-dark(#f3f5f8, #222730));
  color: var(--iwb-ink-2);
}

.iwb-lsp-diag-subbadge {
  height: 19px;
  padding: 0 7.5px;
  font-size: 11px;
  font-weight: 500;
}

.iwb-lsp-diag-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 6px;
  border-radius: 50%;
  corner-shape: round;
  background: currentColor;
}

.iwb-lsp-diag-status-pill.iwb-tone-ok,
.iwb-lsp-diag-subbadge.iwb-tone-ok {
  color: light-dark(#15803d, #4ade80);
  background: light-dark(rgba(22, 163, 74, .09), rgba(74, 222, 128, .13));
  border-color: light-dark(rgba(22, 163, 74, .25), rgba(74, 222, 128, .28));
}

.iwb-lsp-diag-status-pill.iwb-tone-warn,
.iwb-lsp-diag-subbadge.iwb-tone-warn {
  color: light-dark(#b45309, #fbbf24);
  background: light-dark(rgba(217, 119, 6, .1), rgba(251, 191, 36, .14));
  border-color: light-dark(rgba(217, 119, 6, .26), rgba(251, 191, 36, .3));
}

.iwb-lsp-diag-status-pill.iwb-tone-error,
.iwb-lsp-diag-subbadge.iwb-tone-error {
  color: light-dark(#b91c1c, #f87171);
  background: light-dark(rgba(220, 38, 38, .09), rgba(248, 113, 113, .14));
  border-color: light-dark(rgba(220, 38, 38, .25), rgba(248, 113, 113, .3));
}

.iwb-lsp-diag-subbadge.iwb-tone-brand {
  color: var(--iwb-brand, light-dark(#1d4ed8, #60a5fa));
  background: var(--iwb-brand-soft, light-dark(rgba(37, 99, 235, .09), rgba(96, 165, 250, .14)));
  border-color: var(--iwb-brand-border, light-dark(rgba(37, 99, 235, .24), rgba(96, 165, 250, .3)));
}

.iwb-lsp-diag-code-chip {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6.5px;
  border-radius: 5px;
  font-family: var(--iwb-mono);
  font-size: 11px;
  white-space: nowrap;
  background: var(--iwb-canvas-subtle, light-dark(#f4f6f9, #222730));
  border: 1px solid var(--iwb-border-subtle, light-dark(#e2e7ef, #2c3340));
  color: var(--iwb-fg);
}

.iwb-lsp-diag-code-chip.iwb-muted-chip {
  color: var(--iwb-ink-3, light-dark(#6b7280, #8a93a1));
}

.iwb-lsp-diag-path {
  display: block;
  max-width: 100%;
  font-family: var(--iwb-mono);
  font-size: 11px;
  line-height: 1.45;
  color: var(--iwb-ink-2, light-dark(#4b5563, #9ca3af));
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.iwb-lsp-diag-reason-box {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.iwb-lsp-diag-reason-box.iwb-reason-info {
  color: var(--iwb-ink-2, light-dark(#374151, #cbd5e1));
  background: var(--iwb-canvas-subtle, light-dark(#f6f8fb, #15181f));
  border: 1px solid var(--iwb-border-subtle, light-dark(#e2e7ef, #282f3c));
}

.iwb-lsp-diag-reason-box.iwb-reason-warn {
  color: light-dark(#92400e, #fcd34d);
  background: light-dark(rgba(245, 158, 11, .08), rgba(251, 191, 36, .11));
  border: 1px solid light-dark(rgba(245, 158, 11, .24), rgba(251, 191, 36, .26));
}

.iwb-lsp-diag-reason-box.iwb-reason-error {
  color: light-dark(#991b1b, #fca5a5);
  background: light-dark(rgba(220, 38, 38, .06), rgba(248, 113, 113, .11));
  border: 1px solid light-dark(rgba(220, 38, 38, .2), rgba(248, 113, 113, .24));
}

@container ide-workbench (max-width: 460px) {
  .iwb-lsp-diag-row {
    grid-template-columns: 96px minmax(0, 1fr);
  }
  .iwb-lsp-diag-label,
  .iwb-lsp-diag-value {
    padding: 8px 10px;
  }
}

.iwb-lsp-diag-log-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.iwb-lsp-diag-log-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--iwb-ink-2);
}

.iwb-lsp-diagnostics-logs {
  margin: 0;
  font-family: var(--iwb-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--iwb-ink-2);
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
  user-select: text;
  background: var(--iwb-canvas-subtle, light-dark(#f7f9fb, #14171d));
  border: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
  border-radius: 8px;
  padding: 8px 10px;
}

.iwb-lsp-diag-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 11px 18px 13px;
  border-top: 1px solid var(--iwb-border-subtle, light-dark(#e5e8ef, #282d37));
  background: var(--iwb-elevated, light-dark(#ffffff, #1d2129));
}

.iwb-lsp-diag-actions-left,
.iwb-lsp-diag-actions-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.iwb-lsp-diag-actions .iwb-textbtn {
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  font-weight: 500;
  border-radius: 7px;
  cursor: pointer;
}

/* ── Phase 8: Managed LSP Toolchain Installer UI ────────────────────────── */
.iwb-lsp-install-pill {
  color: var(--iwb-brand);
  border-color: var(--iwb-brand-border);
  background: var(--iwb-brand-soft);
}
.iwb-lsp-install-pill:hover {
  background: color-mix(in srgb, var(--iwb-brand) 16%, transparent);
}
.iwb-toolchain-banner {
  position: absolute;
  right: 16px;
  bottom: 36px;
  z-index: 95;
  width: min(380px, calc(100% - 32px));
  background: var(--iwb-elevated);
  color: var(--iwb-fg);
  border: 1px solid var(--iwb-border-crisp);
  border-radius: 10px;
  padding: 12px 14px;
  box-shadow: var(--iwb-popover-shadow);
  font-family: var(--iwb-font);
  font-size: 12px;
  line-height: 1.5;
  white-space: normal;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.iwb-toolchain-banner-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
  font-size: 12.5px;
}
.iwb-toolchain-banner-meta {
  color: var(--iwb-muted);
  font-size: 11.5px;
}
.iwb-toolchain-banner-prereq {
  color: var(--iwb-warn);
  font-size: 11px;
}
.iwb-toolchain-banner-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}
.iwb-settings-lang-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 15px;
  border: 1px solid var(--iwb-border-subtle);
  color: var(--iwb-ink-2);
  background: var(--iwb-canvas-subtle);
  white-space: nowrap;
}
.iwb-settings-lang-badge-ok {
  color: var(--iwb-success);
  background: color-mix(in srgb, var(--iwb-success) 10%, transparent);
  border-color: color-mix(in srgb, var(--iwb-success) 32%, var(--iwb-border-subtle));
}
.iwb-settings-lang-badge-managed {
  color: var(--iwb-brand);
  background: var(--iwb-brand-soft);
  border-color: var(--iwb-brand-border);
}
.iwb-settings-lang-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
`
