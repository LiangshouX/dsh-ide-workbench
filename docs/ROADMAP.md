# DSH IDE Workbench — 产品化演进路线图 (Roadmap)

> 本文档跟踪 `dsh-ide-workbench` 迈向顶尖 AI-Native IDE 工作台的分阶段演进计划。  
> 已发布版本的详细变更说明统一归口于 [`packages/workbench/CHANGELOG.md`](../packages/workbench/CHANGELOG.md)，不再在 `docs/` 下堆砌单次日期流水记录。

---

## Phase 0 & Phase 1：安全止血、核心状态保活与工程治理（v0.8.4 · 已完成）

- [x] **文档与工程门禁重构**：封存历史迭代过程文档至 `archive/docs-v1-v8` 标签，主干收敛为 `ARCHITECTURE.md` / `HOST-INTEGRATION.md` / `ROADMAP.md`；落地 `.gitattributes` 统一换行符与 GitHub Actions `ubuntu-latest` × `windows-latest` 双平台 CI。
- [x] **宿主安全与沙箱加固**：
  - 封堵 `git.js` 引用/分支参数的 `-` 前缀选项注入（`assertSafeGitRef` + `--end-of-options`）；
  - 补齐 `ctx.workspaceRegistry` 根归属校验与 `fs.realpath` 软链/NTFS Junction 穿透防护；
  - 收敛 `run.command` 为枚举预提交任务槽位，限制 `shell.openExternal` 的 `file:` 安全白名单；
  - 修复 Windows 大小写路径判等缺陷（统一 `samePath` + `dev/ino` 身份核验）与 Monorepo 子项目 `repoEnv` 相对路径反转 Bug；
  - 引入严格 UTF-8 `fatal` 探测与 `gb18030`/只读保护防止非 UTF-8 文件保存毁盘，原子写保留 POSIX 可执行权限位；
  - 为 `StatusCache` 的 `FSWatcher` 补挂 `'error'` 降级监听，修复 `fault-registry` 在含空格/中文路径下的 `file:///` URL 匹配与栈顶逐帧归因。
- [x] **客户端核心体验止血**：
  - 建立 LRU `EditorSessionPool`，切换 Tab 无损保留 CodeMirror Undo/Redo 撤销栈、光标选区、代码折叠与滚动高度（以及 PDF 阅读页码）；
  - 将 `EditorSeam.broadcastDocument` 从每次状态变更双倍全文 `JSON.stringify` 升级为 $O(1)$ 引用/字段比对，合并按键状态提交；
  - 修复 AI/外部改盘在未修改文件上误弹冲突框的问题，增加后台已打开干净 Tab 自动热刷新；修复切仓时 `refreshStatus` 布尔判断吞掉初始化请求与 `StoreCache` LRU 淘汰内存泄漏；
  - 将终端 PTY 会话保活上移至工作区级生命周期，避免同工作区切换 DSH 会话误杀运行中的后台进程与清空 Scrollback；
  - 修复 Project 树文件夹无法重命名、接通失效设置项（`alwaysSelectOpened` / `git.colors` / `showHidden` / `editor.highlight` 及 `resetPatch`）、加固快捷键录制防单键全局劫持、修复 `useStoreSlice` 陈旧闭包并补充 React `ErrorBoundary` 隔离。

---

## Phase 2：微内核瘦身与事件驱动架构升级（已完成）

- [x] **客户端构建压缩与按需静态资源路由**：开启生产 `esbuild` 压缩与构建期 CSS 紧凑化，将 1.24 MiB `pdf.worker.min.mjs` 从首屏客户端包剥离至宿主鉴权静态路由 `GET /ide-workbench/assets/pdf.worker.mjs` 按需拉取，核心包 `dist/client.js` 由 **5,142.6 KiB 降至 2,411.9 KiB（缩减 53.1%）**，`codeintel` `dist/client.js` 降至 **206.5 KiB**。
- [x] **单例样式表、浅色主题 WCAG AA 对比度与状态拆解**：
  - `apply(ctx)` 改为向 `document.head` 注入引用计数的全局唯一 `<style id="dsh-ide-workbench-styles">`，消除多插槽 × 多会话下重复 `<style>` DOM 解析开销并保留 SSR 回退；
  - 清理历史遗留死选择器并修复 Commit 变更行悬停丢失 `+add/-del` 统计问题；所有 VCS / Diff / Commit Graph 语义色采用 CSS Color 5 `light-dark()` 双分支调校，在浅色（`#ffffff` / `#f3f4f6`）与深色（`#15171c` / `#22262e`）表面均达到 **WCAG AA ≥ 4.5:1** 对比度；
  - 从 `store.js` 拆出 `store-cache.js`、`editor-session-pool.js`、`doc-stats.js` 独立高内聚子模块；统一 5 处多遍 `replaceAll` 为单遍防注入 `formatTemplate`，清理 60 个失效词条并对齐 `locale/{en,zh}.json`；修复 `packages/contract` TypeScript `.d.ts` 与 `cmRuntime` / `onDocument(doc | null)` 的契约漂移并纳入自动化校验。
- [x] **宿主即时状态失效、搜索引擎提速、终端背压与配置分层**：
  - `StatusCache` 精确放行 `.git/HEAD`、`packed-refs`、`*_HEAD` 与 `.git/refs/**` 变更（继续屏蔽 `.git/index` 与 `*.lock` 防自触发死循环），并在所有变更类 `fs.*` / `git.*` 路由后主动失效缓存，消除终端 Git 操作后的 15 秒延迟；
  - `search.js` 优先调度 `ripgrep` 并将 `include` / `exclude` 路径过滤前置到 `maxResults` 计数与 `--glob` 下推阶段，消除被排除文件提前耗尽上限导致的 `0` 结果假象，补充超长单行正则回溯保护；
  - 终端 WebSocket 输出泵引入 4ms 微帧合并（32 KiB 立即刷出）与 `ws.bufferedAmount` 512 KiB / 128 KiB 高低水位 PTY 流背压；
  - 将高频 UI 布局快照拆离至独立 `workspace-state.json`（兼容旧版自动迁移），并支持工作区 `<workspaceRoot>/.dsh/ide-workbench.json` 非可执行安全配置层覆盖（严格拦截 `git.path`、`*Command` 等可执行字段防 RCE）。

---

## Phase 3：AI-Native 同屏共编与全工作流闭环（已完成）

- [x] **AI-Native 深度协同**：状态栏 **Follow Agent** 实时改盘视角跟随（自动避让本地 Dirty 缓冲区防误覆盖）、编辑器 `Mod+L` 选区代码带行号送聊、终端选中输出/最近报错栈一键送 AI 诊断、Pre-commit 任务失败输出一键送 AI 修复、Commit 面板一键 AI 生成 Conventional Commit 提交说明与代码变更审查。
- [x] **编辑器、导航与跨文件替换进阶**：左右双栏并排分屏编辑器（`Split Editor Right`）、Markdown 与 `.svg` `[预览 | 分栏 | 源码]` 三态实时同步预览、`Ctrl+Shift+H` 全项目跨文件搜索替换（`fs.replace`，支持 `dryRun`、`include/exclude` 文件掩码、正则捕获组与字面量 `$` 安全转义、编码/CRLF 保持及软链防逃逸）、`Mod+D` 多光标逐词扩展、`Alt+Left/Right` 跨文件跳转导航历史栈，以及 `Dockerfile` / C# / Kotlin / Swift / Groovy / Protobuf / GraphQL / Astro / TOML / INI 等扩展语法高亮映射。
- [x] **四大工具窗全闭环与无障碍升级**：Project 树外部系统文件拖拽 Base64 上传与双文件并排 Compare、QuickOpen CamelHumps 驼峰首字母速查与 `file:line:col` 直达；Git Fetch / Pull / Publish Branch / 分支新建与删除 / Stash（Push / Pop / Apply / Drop）/ Cherry-pick，以及可视化三方合并冲突解决器（`Ours / Result / Theirs` 逐块裁决与保存自动暂存）；Terminal `Ctrl+Shift+F` 缓冲区搜索、`file:line:col` 及 `file(line,col)` 报错栈点击直达代码行、双终端分屏与 WSL / fish / `PATH` Shell 自动发现；`ConfirmModal` Tab 焦点环锁定与 `ContextMenu` 方向键子菜单无障碍导航。

---

## Phase 4：现代视觉设计系统与交互手感全面焕新（已完成）

- [x] **双栏卡片式现代设置页与全局密度联动**：
  - 将工作台设置弹窗升级为 **左固定导航栏（带矢量分类图标与胶囊计数）+ 右圆角分组卡片流** 双栏布局（宽屏 `840px` 单滚动容器，窄屏容器查询自动折叠为顶栏），彻底根治双滚动条、毛玻璃黑底色块补丁、冗余双 Footer 与 `12px < 13px` 组标题层级倒挂；
  - 升级设置控件体系：2~3 项枚举直出 `<SegmentedControl>` 胶囊滑块，多选升级自研毛玻璃 `<SelectPopover>`，数值升级带单位 `<NumberStepper>`，快捷键升级拆分式立体键帽 `<ShortcutCapture>`，修改态采用行首 `2px` 品牌色竖线 + 行内零跳动胶囊与一键重置；
  - 打通 `.iwb-root[data-density="comfortable" | "compact"]` 全局界面密度联动，支持 `Ctrl+,` 全局秒开设置。
- [x] **全局视觉降噪与去塑料感设计语言**：
  - 收敛 `--iwb-sheen` / `--iwb-highlight` 过度高光与悬停位移抖动，重构为现代 IDE 哑光微质感；弱化编辑器顶部三层硬横线并瘦身面包屑工具栏，全面替换原生 `<select>` 与残留文本符号图标（如 `'▤'` → `IconFolderTree`）。
- [x] **高频交互手感跃迁**：
  - **全局命令面板（`Ctrl+Shift+P` / `F1` / `>`）**：在 `QuickOpen` 内合入 20+ 项实时命令检索与快捷键键帽提示，文件检索同步补齐真实文件类型图标；
  - **现代编辑器标签栏**：支持鼠标拖拽重排顺序、中键点击关闭、打开标签溢出切换菜单（`Open Tabs`）及关闭右侧 / 关闭已保存 / 关闭全部右键批处理；
  - **Commit 一体化输入框 + Split 提交按钮 & Diff 连续浏览流**：Commit 输入框内嵌修订开关、历史下拉与 AI 工具条，主操作收敛为 `Commit | ▾` 分体按钮；Diff 工具栏新增 `F7 / Shift+F7` 上下差异块跳转、多变更文件连续翻页及行暂存点击反选。

---

## Phase 5：JetBrains Tier-1 原生肌肉记忆、导航中枢与实时 VCS 槽（已完成）

- [x] **Search Everywhere 与零延迟导航中枢**：
  - 支持双击 `Shift`（`Shift, Shift`）呼出统一 **随处搜索（`全部 | 文件 | 符号 | 操作` 四页签，`Tab` 键循环切页）**，新增宿主轻量符号扫描 `fs.symbols` 与 `Ctrl+Alt+Shift+N` 符号搜索；
  - 新增 **`Ctrl+E` 最近的文件** 双栏速切弹窗（左列工具窗口直达 + 右列 MRU 最近文件，再按 `Ctrl+E` 一键切换 `仅看已修改`）；
  - 新增 **`Ctrl+F12` 文件结构树**（基于 CodeMirror Lezer AST + 多语言词法双引擎，毫秒级提取类、接口、方法、函数、属性与标题，零 LSP 内存开销）；
  - 升级顶部 **交互式目录面包屑**（点击任意父目录或当前文件名弹出同级目录/兄弟文件快速跳转菜单）与 **`Ctrl+G` 行[:列] 跳转浮条**。
- [x] **JetBrains 默认键位预设与编辑器核心手感**：
  - 设置页新增 **`键位预设方案：JetBrains（默认） | VS Code`** 与 **`自动保存策略：手动 | 切换焦点时 | 空闲自动保存`**；
  - 原生实现 **`Ctrl+W / Ctrl+Shift+W` AST 语法树逐级扩选/缩选**（兼顾引号/括号内外层渐进选区）、**`Ctrl+D` 复制行/选区**、**`Ctrl+Y` 删除整行**、**`Alt+J` 选下一匹配词**、**`Alt+Shift+Up/Down` 移动代码行**、**`Shift+Enter` 任意位置开启缩进新行**、**`Ctrl+/` 多语言行/块注释切换**、**`Ctrl+R` 单文件替换直达** 及 **`Ctrl+F4` 关闭标签页**（全部通过 `fidelityGuard` 事务签名校验）。
- [x] **实时 VCS 变更槽、右侧滚动条刻度条与剪贴板对比**：
  - 编辑器行号旁实时对比 `HEAD` 渲染 `3px` 绿（新增）/ 蓝（修改）/ 三角（删除）变更色条，点击弹出 **Mini-Diff 悬浮窗**（支持上下变更块跳转、复制原代码与 **一键局部回滚该块**，`Ctrl+Z` 可撤销）；
  - 编辑器右侧边缘新增 **Overview Stripe 鸟瞰刻度条**（实时标记 Git 变更位置与单文件搜索命中行，点击直达）；
  - 编辑器选区/全文与文件树右键新增 **`与剪贴板比较（Compare with Clipboard）`** 并排差异审阅。

---

## Phase 6：AI 防丢 Local History、多 Project 终端运行栏与 Shelf / Scratch（已完成）

- [x] **Local History 本地历史快照时间轴**：独立于 Git 的宿主 Profile 内容寻址增量快照（`<profileBase>/ide-workbench/local-history/`），在 `fs.write`（保存前后）、`git.discard`（回滚前保护）、`shelf.create`（搁置前保护）、`fs.delete`（删除前保护）及外部/AI 改盘探测时自动留痕，支持手动打书签标签（`Put Label`）、实时差异审阅与一键回退恢复（`Revert to Revision`）。
- [x] **多 Project 自适应 Run Bar 与 Run Anything（`Ctrl, Ctrl` / `Shift+F10`）**：采用有界双层构建清单探测（从当前活动文件向上回溯父工程 + 工作区深度 ≤ 2 的 `packages/*`、`apps/*`、`services/*`、`crates/*` 扫描，自动识别 `pnpm` / `yarn` / `bun` / `npm`、`Cargo.toml`、`go.mod`、`pyproject.toml`、`Makefile` 及用户自定义固定命令），一键桥接至底部 `TerminalPanel` 指定 `cwd` 的持久化命名 PTY 会话。
- [x] **Git Shelf 补丁搁置箱 & Scratch Files 临时草稿纸**：Commit 工具窗新增 `Commit | 搁置箱 (Shelf)` 双页签，支持文件级（含未跟踪新文件）命名补丁搁置、差异预览与跨分支恢复；支持 `Ctrl+Alt+Shift+Insert` 创建脱离 Git 工作树的 12 种语言临时草稿缓冲区（`<profileBase>/ide-workbench/scratches/`），复用完整语法高亮与本地历史而不污染 `git status`。

## Phase 7：CodeIntel 多项目多语言池化架构与实时诊断重构（已完成）

- [x] **多项目/多语言 `(scopeRoot, poolLanguage)` 有界 LSP 实例池与增量同步优化**：
  - 修复 `isWorkspaceRoot` 漏判 npm/yarn `workspaces` 数组与 `pnpm-workspace.yaml` 的缺陷，新增 `resolveFileScopeOf` / `lsp.resolveFileScope` 按活动文件自动回溯子工程作用域；
  - 宿主与客户端双端支持最多 3 个活跃 `(scopeRoot, poolLanguage)` 语言服务器热驻留与 LRU 自动休眠回收，消除多工程/多语言工作区切文件失聪或 30 秒冷启抖动；
  - 修复 `PRD-v6` 拆分后 `lspPluginExtension(activePath)` 未挂载至编辑器及右键语义菜单空实现（`run: () => {}`）的核心断路；将 `computeChanges` 升级为 $O(N)$ 首尾行裁剪增量同步，消除每次按键全量 $O(N \times M)$ LCS 表分配。
- [x] **实时波浪线诊断、Problems 面板与语义重构**：
  - 接入 `textDocument/publishDiagnostics` 推送至 `@codemirror/lint`（行内红黄波浪线 + 边栏标记）与状态栏 **`E:X / W:Y`** 徽章，支持 **`F2 / Shift+F2`** 上下错误瞬跳与 **`Alt+6` 问题诊断（Problems）** 全局筛选面板；
  - 新增 **`Alt+Enter` 上下文操作 / 快速修复（Quick Fix）**、**`Shift+F6` 跨文件语义重命名（兼容 `changes` 与 `documentChanges` 并通过 `fidelityGuard` 事务签名校验）** 及 **`Ctrl+Alt+L` 语义代码格式化**。

---

## Phase 8：托管 LSP 工具链安装器与确定性拉取式 AI 代码审查（已完成）

- [x] **8 语言托管 LSP 工具链自动下载与离线导入 (`codeintel`)**：覆盖 `gopls`、`rust-analyzer`、`clangd`、`jdtls` 等外部语言服务的一键下载安装（独立托管于 `<profile>/dsh-codeintel/toolchains/`，内置多镜像加速回退与完整性校验）及内网离线压缩包本地导入。
- [x] **确定性拉取式 AI 代码审查架构 (`workbench`)**：通过 5 道前置过滤闸门、统一差异行号压缩与 4 级语义亲和分组生成宿主审查快照，并向 DSH 注册原生只读工具 `ide_workbench_review`（`overview` / `group` / `file` / `search`），使任意规模代码变更的聊天审查提示词恒定精简为 2 行。

---

## Phase 9：双源 SQLite/CodeGraph 冷索引、三区迟滞调度与全界面体验收官（`workbench@0.9.0` · `codeintel@0.2.0` · 已发布）

- [x] **双源 SQLite / CodeGraph 持久化冷索引与单槽聚焦 LSP 治理**：落地 `node:sqlite` 原生增量符号库与 `.codegraph/codegraph.db` 只读零锁桥接；结合 450ms 浏览防抖、单槽聚焦激活、Green/Yellow/Red 三区迟滞内存泄压阀与 Worker 层 LSP 3.17 重握手门控队列，彻底解决多工作区/紧内存环境下的静默断连与内存抖动。
- [x] **三源融合语义查找用法与跨文件精准落行高亮**：并行融合 Hot LSP、SQLite/CodeGraph AST 与工作区源码全词校验（自动过滤文档与纯注释噪音），搭配跨文件落行垂直居中与 `.cm-jump-arrival-line` 琥珀导引脉冲高亮。
- [x] **高对比浅色语法配色、交互细节闭环与设置无感内嵌**：升级 Oklab 高纯度语法调色板（最差对比度 `5.17:1`）与全量 Lezer 标签映射；修复筛选态/未加载展开目录下的 Project「文件定位」并按 JetBrains New UI 重绘顶部快捷图标；补齐子目录索引一键恢复与「本次跳过」无打扰策略、双栏键值化语义诊断卡片，以及双装时「代码智能」设置向「IDE 工作台」设置的零耦合无感内嵌。
