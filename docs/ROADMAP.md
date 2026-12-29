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
