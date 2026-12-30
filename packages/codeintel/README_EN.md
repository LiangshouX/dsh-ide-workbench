# dsh-ide-codeintel

Hybrid **Code Intelligence** plugin for DeepSeek Harness: combines a **dual-source SQLite / CodeGraph persistent cold index**, a **Focus-Slot on-demand LSP governor**, a **3-zone hysteresis memory valve**, and a **1-click managed toolchain installer** across **8 languages**.

> **Requires [`dsh-ide-workbench`](../workbench)**: the editor, status bar, and embedded settings host are provided by IDE Workbench. Installed **alone**, this plugin still loads cleanly, displays clear setup guidance, starts **no** language server, and throws **no** uncaught exception.

## Capabilities

| Capability | Shortcut / Entry | Highlights |
|---|---|---|
| **Dual-source SQLite / CodeGraph cold index** | Automatic incremental sync | Native `node:sqlite` symbol cache + ephemeral zero-lock `.codegraph/codegraph.db` AST bridge — instant jumps, hover, references, and completions even with 0 running LSP processes |
| **Local & semantic completion** | Type-ahead / `Ctrl+Space` | 1-letter colored symbol badges with strict prefix-first ranking and seamless cold-index fallback |
| **Go to definition** | `F12` / `Ctrl+Click` | Hot LSP + cold SQLite/CodeGraph dual routing with exact centered target-line landing and arrival highlight pulse |
| **Find usages (semantic)** | `Alt+F7` | **3-source parallel merger** (Hot LSP + SQLite/CodeGraph AST + whole-word source verification, filtering out `.md` docs & pure comments) with 5-line context preview |
| **Find usages (text)** | `Alt+F8` | Project-wide identifier search popup, always available |
| **Live diagnostics & Problems panel** | `F2` / `Shift+F2` / `Alt+6` | Inline squiggles, status-bar `E:X / W:Y` pill, next/prev error jump, and filterable Problems modal |
| **Quick Fix / Rename / Reformat** | `Alt+Enter` / `Shift+F6` / `Ctrl+Alt+L` | LSP Code Actions, cross-file semantic rename refactoring, and document formatting |
| **Hover docs & signature help** | Hover / call parens | Theme-adaptive Markdown hover cards and active parameter highlighting |
| **8-language matrix & 1-click installer** | Status bar / Settings | Bundled **TypeScript, JavaScript, Python (`basedpyright`), YAML**; 1-click managed download or local archive import for **Java (`jdtls`), Go (`gopls`), Rust (`rust-analyzer`), C/C++ (`clangd`)** |
| **Focus-Slot governor & 3-zone valve** | Status bar cell | 450ms browse dwell debounce, single-slot focus activation, Green/Yellow/Red hysteresis hibernation, and transparent LSP 3.17 wake re-handshake |

## Install

```bash
# Recommended: install alongside IDE Workbench
dsh plugin --profile web add dsh-ide-workbench dsh-ide-codeintel

# Pin version
dsh plugin --profile web add dsh-ide-codeintel@0.2.0
```

Offline / air-gapped install: `dsh-ide-codeintel-0.2.0-offline.zip` in GitHub Releases bundles production `node_modules` (including built-in language servers) plus `install-offline.ps1` / `install-offline.sh`. No network access required.

## Settings & Per-Directory Policies

- **Seamless embedded settings**: When installed alongside `dsh-ide-workbench@0.9.0+`, Code Intelligence settings embed directly into **Settings → IDE Workbench** (and as a dedicated `✨ Code Intelligence` category tab in the workbench settings modal) without taking a duplicate DSH sidebar slot.
- **Persistent profile storage**: Settings live in `<profile>/dsh-codeintel/settings.json`, managed toolchains in `<profile>/dsh-codeintel/toolchains/`, and SQLite caches in `<profile>/dsh-codeintel/sqlite-index/` — preserved across plugin upgrades.
- **Non-intrusive directory rules**: Choose *Enable*, *Do not enable* (re-enable anytime in one click via **`[Enable Index]`** on the status bar), or *Skip for now* (session-only silence without saving a permanent refusal), and manage remembered directories under *Per-directory index policies*.

## Boundary with IDE Workbench

- IDE Workbench carries zero imports, probes, or dependencies on `dsh-ide-codeintel` (enforced mechanically by `npm run verify:split`).
- CodeMirror 6 runtime is owned exclusively by IDE Workbench and consumed via versioned contract + lazy ESM proxies so a single `@codemirror/state` instance serves both plugins.
- Dedicated fault isolation keeps any language-server or plugin error contained within `dsh-ide-codeintel` without affecting the DSH host or IDE Workbench.

## License

MIT
