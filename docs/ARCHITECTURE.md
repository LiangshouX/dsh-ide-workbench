# DSH IDE Workbench — 架构与双包契约规范

> 本文档是 `dsh-ide-workbench` Monorepo 的现行架构与跨插件接口真源。  
> 早期迭代过程文档（PRD v1–v8 及各轮检视记录）已完整封存于 Git 标签 `archive/docs-v1-v8`。

---

## 1. Monorepo 结构与职责边界

```text
dsh-ide-workbench/
├── packages/
│   ├── workbench/    # core 插件 (dsh-ide-workbench)：四窗工具台 + CodeMirror 6 编辑器 + Git + PTY 终端
│   ├── codeintel/    # 代码智能插件 (dsh-ide-codeintel)：LSP 语言服务器 + 补全/跳转/用法/悬停 + 内存预算闸门
│   └── contract/     # 跨包契约源 (private)：常量、槽位合并规则、故障归属注册表与 TypeScript 声明
├── scripts/          # 构建、契约同步、拆分机械验收 (verify-split.mjs)、离线打包与压测套件
└── tests/            # 跨包契约集成测试
```

| 边界层次 | 源码落点 | 核心架构约束 |
|---|---|---|
| **宿主半边 (Host)** | `packages/*/src/index.js`、`src/host/**` | 仅负责文件系统围栏、Git CLI 编排、搜索扫描、PTY 进程生命周期与配置持久化；**严禁掺入 UI 渲染逻辑** |
| **客户端半边 (Client)** | `packages/*/src/client/**` | 承载全部界面交互与重负载解析（Diff 行模型、PDF Worker 渲染、语法高亮、虚拟滚动），避免阻塞宿主进程 |
| **跨包契约 (Contract)** | `packages/contract/src/**` | `workbench` 与 `codeintel` **严禁互相 import**；契约源码通过 `npm run sync:contract` 同步内联至两包的 `src/contract/`，靠 `Symbol.for` 全局注册表在运行时协作 |

---

## 2. 命名、路由与全局注册键（不可变契约）

| 项目 | `dsh-ide-workbench` (core) | `dsh-ide-codeintel` (codeintel) |
|---|---|---|
| **Cordis Patch ID** | `ide-workbench` | `ide-codeintel` |
| **HTTP API 前缀** | `/ide-workbench/api/`（二进制流：`/ide-workbench/raw`） | `/dsh-codeintel/api/` |
| **WebSocket 升级路径** | `/ide-workbench/ws/terminal` | `/dsh-codeintel/ws/lsp` |
| **Profile 设置路径** | `<profile>/ide-workbench/settings.json` | `<profile>/dsh-codeintel/settings.json` |
| **宿主 Cordis 服务名** | `dsh-ide-workbench.contract` (`HOST_SERVICE`) | 通过 `ctx.get(HOST_SERVICE)` **软获取**（严禁强 `inject`） |
| **代码镜像单实例键** | `Symbol.for('dsh.ide-workbench.codemirror')` | 通过 `src/client/vendor/cm-*.js` 惰性 ESM Proxy 取用 |
| **扩展设置内嵌注册键** | `Symbol.for('dsh.ide-workbench.extension-settings')` | `codeintel` 在双装时向工作台设置页内嵌配置卡片，免去重复占用宿主侧栏入口 |
| **故障隔离注册表键** | `Symbol.for('dsh.ide-workbench.fault-registry')` | 共享单次 `uncaughtException` / `unhandledRejection` 边界 |
| **原生 AI 审查工具名** | `ide_workbench_review` (`ctx.tools.register`) | 拉取式（Pull-Based）确定性代码变更快照检视工具（`overview` / `group` / `file` / `search`） |

---

## 3. 安全围栏与数据无损原则

1. **工作区注册表与真实路径围栏**：
   - 所有宿主接口接收的 `root` 必须核验隶属于宿主 `ctx.workspaceRegistry` 已注册的工作区目录（或其子项目）。
   - 所有文件读写与变更操作必须经过词法校验 + `fs.realpath` 真实路径核验（新建路径核验最长已存在祖先目录），阻断软链接与 Windows NTFS Junction 目录逃逸。
   - 跨平台路径恒等比对统一走大小写感知的 `samePath` 与内核级 `(dev, ino)` 文件身份核验。
2. **子进程零拼接与参数围栏**：
   - Git 一律以参数数组调用 `execFile`/`spawn`（`shell: false`），所有分支/引用参数必须经过 `assertSafeGitRef` 拦截 `-` 前缀选项注入并配合 `--end-of-options`。
   - `run.command` 仅允许执行工作台设置中预定义任务槽位（`test` / `optimizeImports` / `cleanup`）；`shell.openExternal` 对 `file:` 协议严格限制在工作区内安全文档白名单中。
3. **无损文本读写**：
   - 无 BOM 文本采用严格 `TextDecoder('utf-8', { fatal: true })` 探测，对 GB18030/非 UTF-8 编码安全回退或设为只读保护，杜绝将 `\uFFFD` 替换符写回磁盘；原子写继承原文件权限模式（`mode`）。

---

## 4. 双包协作与扩展机制

### 4.1 宿主侧服务 (`HOST_SERVICE`) 与版本协商
- `core.version === CONTRACT_VERSION`：完整启用；
- `core.version > CONTRACT_VERSION`：仅消费同 major 版本能力；
- `core.version < CONTRACT_VERSION` 或 `core === undefined`：`codeintel` 自动进入降级引导模式（不启动语言服务器、不抛未捕获异常）。

### 4.2 客户端四槽位与 `EditorSeam`
`core` 在 `sidebar.right.pane.tab` 下声明 4 个子槽位并传入 `{ contract: { version, editor, host } }`：
- `editorBridge` (`single`)：挂载于编辑器层，通过 `EditorSeam` 注入 CodeMirror 扩展、快捷键与右键命令；
- `statusItem` (`list`)：状态栏右侧扩展格；
- `settingsSection` (`list`)：设置面板扩展分区；
- `commandItem` (`list`)：编辑器右键扩展项。

**扩展槽位让位规则 (`mergeExtensionSlots`)**：同名 `key` 取 `priority` 最高者（相等时后注册者胜）。例如 `closeBrackets` 在只装 `core` 时以优先级 `0` 生效，双装时自动让位给 `codeintel`（优先级 `100`），行为与加载顺序无关。

### 4.3 CodeMirror 单实例与故障归属隔离
- **单实例保证**：浏览器内仅 `core` 打包真实 `@codemirror/*` 并在模块初始化期写入全局键；`codeintel` 构建期将 `@codemirror/*` 别名为具名 ESM 惰性 Proxy shim，确保跨包 `instanceof` 恒成立且 `codeintel` 单独安装时加载不报错。
- **栈顶优先故障隔离 (`fault-registry.js`)**：注册目录同时保存文件系统路径与 `file:///` URL 编码形式，异常发生时按调用栈**从栈顶第一帧向下扫描**归因至对应插件 `onFault` 降级回调，既保护 DSH 宿主不因插件异常退出，也不误吞宿主自身错误。
- **双源 SQLite/CodeGraph 冷索引与三区迟滞内存调度 (`codeintel`)**：
  - **持久化冷索引 (`sqlite-index.js`)**：利用 Node `node:sqlite` 在 `<profile>/dsh-codeintel/sqlite-index/` 维护增量符号/引用缓存，并支持零写锁短连接复用工作区 `.codegraph/codegraph.db`（400ms 空闲释放句柄防 WAL 锁滞留），使冷态零 LSP 进程下仍具备定义跳转、引用查询、前缀补全与悬停文档能力。
  - **单槽按需聚焦与三区迟滞泄压阀 (`lsp.js` / `lsp-worker.js`)**：同工作区多会话共享单一 `CodeIntelStore`，仅在确认代码停留/编辑意图时激活当前焦点 `(scopeRoot, languageId)` 语言服务器；内存泄压阀基于 `safeAvailableBytes`（已确认占用的**确认口径**，而非双重扣减预留额的裸可用内存）按 Green / Yellow / Red 三区迟滞与连续 3 次红区采样触发渐进休眠（`lsp.suspend`），并在唤醒时通过 Worker 层 LSP 3.17 重握手门控队列（`initialize → InitializeResult → initialized → didOpen`）无感恢复。
  - **托管工具链目录 (`toolchain.js`)**：按需一键下载或离线导入的 `gopls` / `rust-analyzer` / `clangd` / `jdtls` 等独立存放于 `<profile>/dsh-codeintel/toolchains/`，与插件包升级生命周期解耦。

---

## 5. 性能红线与机械验收门禁

每次修改后必须通过 `npm run verify`（串联 `build` + 全量测试 + `verify:split`）：
- **拆分门禁 (`scripts/verify-split.mjs`)**：静态验证无跨包引用、`core` 零补全/零 LSP 残留、发布白名单 `package.json#files` 完整覆盖所有可达 import、双包版本与 `dsh.plugin.json` 一致。
- **性能闸门 (`packages/workbench/tests/perf-*.test.mjs`)**：锁死冷工作区零冗余扫描、轮询 revision 指纹短路、各工具窗严格 `useStoreSlice` 订阅边界、文档变更 $O(1)$ 版本号广播以及语法包惰性求值。
