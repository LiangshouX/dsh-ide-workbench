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

## Phase 2：微内核瘦身与事件驱动架构升级（v0.9.0 · 规划中）

- **客户端产物三级瘦身**：解耦 `perf-hot-path` 构建探针并开启生产压缩；将内联 `PDF.js` + Worker（1.94 MB）、`.woff2` 字体与低频语法包剥离至宿主鉴权静态路由按需加载；拆出 `< 20 KB` 冷启动微壳。
- **前端巨石拆解与样式现代化**：将 `store.js` 拆分为高内聚 Domain Slices；将 `styles.js` 改为 `document.head` 全局唯一 `<style>` 单例注入并采用 `light-dark()` 补齐浅色主题下 Git/Diff 状态色 WCAG AA（≥ 4.5:1）对比度；`i18n` 按当前语言懒加载；开启 `checkJs: true` 类型门禁。
- **宿主事件驱动与搜索/终端提速**：放行 `.git/index` 与 `.git/HEAD` 监听消除终端 Git 操作后的 15 秒状态延迟，新增服务端文件变更推送通道；`search.js` 将 `ripgrep` 置顶并修复 `--glob` 下推前提前截断 2,000 条导致 0 结果的问题；终端 WebSocket 引入 8ms 帧合并与 `ack` 水位背压替代 8 MiB 永久截断；拆离 `workspaceState` 并支持工作区 `.dsh/ide-workbench.json` 配置覆盖。

---

## Phase 3：AI-Native 同屏共编与全工作流闭环（v1.0.0 · 规划中）

- **AI-Native 深度协同**：**Follow Agent** 实时视角跟随、编辑器内联 **AI Diff Hunk Accept / Reject**、`Ctrl+L` 选区胶囊送聊、终端报错与 Pre-commit 失败一键送 AI 诊断、Commit 面板 AI 生成提交说明与 Diff 预审。
- **编辑器与查看器进阶**：左右双栏分屏（含 Markdown 实时同步预览）、跨文件搜索替换（Replace in Files）、`Ctrl+/` 注释与 `Ctrl+D` 多光标、`Alt+Left/Right` 跨文件导航历史栈、`.svg` 源码与图形双模切换、PDF `TextLayer` 划词复制与搜索、扩充 Shell/PS1/TOML/Dockerfile/C#/Kotlin/Vue/SCSS/JSONC 语法包。
- **四大工具窗全闭环**：Project 树外部文件拖入上传、双文件 Compare 与 CamelHumps 模糊速查；Git 三路合并冲突解决器、部分暂存行反选与 Stash / Pull / Fetch / Publish Branch / Cherry-pick；Terminal 内置 `Ctrl+F` 搜索、`file:line:col` 报错堆栈点击直达编辑器、WSL/PATH 自动探测与分屏终端；全套 `<ModalShell>` Focus Trap 与 `ContextMenu` 键盘无障碍支持。
