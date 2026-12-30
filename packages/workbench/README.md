![IDE Workbench](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/icon.svg)

# IDE Workbench

**把 JetBrains 式 IDE 工作区搬进 DeepSeek Harness 的右侧栏。**

Project / Commit / Git / Terminal 四个工具窗围绕插件自带的编辑器，与聊天同屏协作——文件、代码行、提交和终端都留在对话旁边，不用来回切换窗口。

本包是 **core**（插件 ID 仍是 `dsh-ide-workbench`）。补全、跳转定义、查找用法、悬停与签名提示、语言服务器在独立插件
[**dsh-ide-codeintel**](https://github.com/LiangshouX/dsh-ide-workbench/blob/main/packages/codeintel/README.md) 里，按需另装。

[![npm 包 · MIT 许可证 · DSH ≥ 0.1.7 · Windows / macOS / Linux](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/badges.svg)](https://github.com/LiangshouX/dsh-ide-workbench)

简体中文 · [English](https://github.com/LiangshouX/dsh-ide-workbench/blob/main/packages/workbench/README_EN.md)

![IDE Workbench 概览：Commit 面板、编辑器中的 Diff 与 Git 日志同屏](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/hero.png)

## 为什么是 IDE Workbench？

DSH 的对话很适合“边聊边改”，但真正改代码时还是要在聊天、终端、文件管理器和 IDE 之间来回跳。IDE Workbench 把一整套 JetBrains 风格的工作区放进 DSH 的右侧栏，并且**始终和当前会话在一起**：

- **与聊天同屏**：聊天里的文件链接直接在工作台打开并定位到行；反过来，在项目树或编辑器里右键 **发送到聊天框**，就会在聊天输入框里插入 `@路径` 引用——选中代码时连同行号和代码一起带上。
- **IDEA 手感**：`Alt+1` / `Alt+0` / `Alt+9` / `Alt+F12` 切换工具窗；单击预览、双击固定标签；`Alt+Insert` 新建、`F2` 重命名、`Ctrl+K` 聚焦提交、`Ctrl+Shift+K` 推送。
- **真实仓库与终端**：Git 全部走系统 CLI（凭证管理器、hooks、git config 原样生效）；终端是真实 PTY；文件读写经过路径围栏，保存保留原编码与换行符。
- **跟随 DSH**：只用宿主的主题令牌，明暗/皮肤自动跟随；右侧栏原生 tab、会话连续性、设置页；DSH Desktop 与 Web profile 都能安装。

## 功能一览

| 界面 | 功能 |
|:--|:--|
| ![Project 工具窗](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/project.png) | **Project 工具窗。** 惰性加载的文件树，JetBrains 状态色（红 = 未跟踪、绿 = 新增、蓝 = 已修改，目录递归染色）。单击选中、双击打开或展开；目录箭头单击即可展开/折叠。Ctrl/Shift 多选、拖拽移动（Ctrl = 复制）。新建文件/目录、F2 重命名、Delete 删除（优先进回收站）、F5 复制、F6 移动、Ctrl+X/C/V。【文件定位】一键跳到当前打开的文件、树内过滤与全项目文件名快速定位；右键菜单直接 **发送到聊天框**。**包链折叠**：`com.liangshou.adapter.controller` 这类只有子包的目录链合并成一行（点号连接，展开即见叶子文件）。**顶部冻结目录**：树滚动变深时顶部固定一条**面包屑条**，显示从项目根到当前目录的**完整链路**（每一步都能点击跳转，折叠标记直接折叠当前目录）；面板太窄时先省略中间目录，再省略项目根。**新建弹窗可选完整路径**：默认置灰，点击后可编辑，路径以项目根为基准，中间目录自动创建，越界路径一律拒绝。**被 `.gitignore` 忽略的目录连同整棵子树灰显**，设置关闭时一起隐藏。 |
| ![CodeMirror 编辑器](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/editor.png) | **内置编辑器。** CodeMirror 6，语法高亮（语法包按需加载），自动闭合括号；**代码折叠**：JSON 的对象/数组、代码的类体/方法体/函数体都可折叠，折叠标记随宿主主题着色，`Ctrl+Shift+-` / `Ctrl+Shift+=`（macOS 为 `Cmd+Shift+-` / `Cmd+Shift+=`）一键全部折叠 / 全部展开。自动 / 始终可编辑 / 始终只读三档打开模式，自动档下 1 MiB 以内的文本可直接编辑（Markdown 默认进渲染预览）。`Ctrl+S` 原子保存并保留 UTF-8 / BOM / UTF-16 与 CRLF，脏点与“未保存”提示清晰。外部程序改动触发**居中于文档区的冲突弹窗**，可“从磁盘重新加载”或“覆盖磁盘”；同一文件被自己保存后不再误报。编辑器内查找/替换、行号右键 Git Blame 注解、光标行列、编码与**字数**状态栏（仅 Markdown / TXT，按已保存内容统计）。**图片预览可缩放、可拖动**：**滚轮向上放大、向下缩小**（以视图中心为锚点），放大到超出窗口后**按住左键可自由拖动**查看任意位置，双击复位；缩放用 CSS transform，不触发重排。 |
| ![Markdown 预览与大纲](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/markdown.png) | **Markdown 预览。** 用宿主 `MarkdownText` 渲染，表格、任务列表、代码卡与 DSH 聊天排版一致。默认直接进入渲染预览，“预览 / 源码 / 编辑”一键切换；文档大纲可跳转并跟随滚动高亮。打开文档不再先落到源码编辑器里。 |
| ![全项目查找](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/search.png) | **全项目查找与快速打开。** `Ctrl+Shift+R` 呼出**查找弹窗**（浏览器形态请用备用键 `Ctrl+Alt+F`）：上半是命中文件列表，下半是选中文件的命中与上下文，双击打开并关闭，不占用编辑器标签。有选中的文本时直接带入搜索框。Aa / 全词 / 正则三个开关齐全，结果显示文件数与命中数。`Ctrl+P` / `Ctrl+Shift+N` 按文件名快速打开全项目文件。 |
| ![Commit 工具窗](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/commit.png) | **Commit 工具窗。** `Changes` / `Unversioned` 两组，勾选即纳入本次提交且列表不跳动；变更列表（Changelist）、按目录分组。Change View（工作区 / 上次修订 / 最新提交）+ 跳转到源码 + 回滚；Diff 工具栏支持行/块级暂存。提交、提交并推送、Amend、最近提交消息、可选 pre-commit 命令（测试 / 优化导入 / 清理）。 |
| ![统一 Diff](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/diff-unified.png) | **Diff。** 并排 / 统一两种布局，单词级高亮默认开启，未变更块可折叠。并排是**两栏各占一半、各自横向滚动并联动**：超长行只在自己的栏内平移。与工作区、上次修订、任意提交或两个提交（Ctrl+点击）比较；可直接暂存/丢弃单个 hunk。HTML/二进制文件走 DSH 侧栏或系统默认程序预览。 |
| ![Git 历史与详情抽屉](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/git.png) | **Git 历史。** 分页提交表 + 泳道式 commit graph；按分支 / 作者 / 消息 / 路径过滤。单击选中、双击（或 Enter）打开右侧详情抽屉：元信息、完整消息、变更文件，点文件看逐文件 Diff。复制 SHA（右键「复制 SHA」可复制**完整 SHA** 或 **7 位短 SHA**）、检出、回退、两提交 Compare；从项目树可对指定路径定向查看历史。**变更文件树按目录链合并**：中间没有变更文件的目录链合并为一行并**默认展开**，看到叶子文件 0 次点击（双击可展开回原始多级目录）。 |
| ![终端](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/terminal.png) | **Terminal。** 真实 PTY（WebSocket + xterm.js），支持多会话、重命名、关闭；shell profiles（PowerShell / Git Bash / cmd / …）。停靠 ↔ 全屏、面板缩放后自动按新宽度重排，并向 PTY 发送 resize。选中即复制、`Ctrl+Shift+V` 粘贴；工作目录跟随项目根或当前文件。**跟随宿主明暗主题**：背景、前景、光标、选区与 ANSI 16 色实时切换（亮色下也清晰可读），切换主题不重连、不丢 scrollback、不打断正在运行的命令；输入法组字框同样主题化。 |
| ![编辑器右键发送到聊天框](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/send-chat.png) | **与聊天协作。** 聊天里的文件链接默认在工作台打开并定位 `#L24`，**同一个链接连点多少次都落在工作台**、右侧栏不留残标签；工作区外自动降级到 DSH 自带侧栏。**每轮对话末尾的变更预览链接也在工作台内打开**，可看变更文件列表与统一 / 并排 diff。项目树 / 编辑器右键 **发送到聊天框**：文件或文件夹插入 `@路径` 引用；选中代码时追加行号与代码块。HTML 可在 DSH 侧栏或**系统默认浏览器**预览（未保存的文件会先提示保存，打不开会给出提示而不是静默失败）；不抢走聊天输入的焦点。 |
| ![IDE 工作台设置](https://raw.githubusercontent.com/LiangshouX/dsh-ide-workbench/main/docs/readme/settings.png) | **设置与快捷键。** 工具窗/命令快捷键、工具窗入口在左还是右、默认 shell、终端字号、打开模式、Markdown 预览、隐藏/忽略文件、聊天链接行为、外部 IDE 路径、git 路径与提交命令。修改后约 300 ms 自动落盘并显示“已保存”；关闭面板前不会丢失最后一次改动。 |
| **JetBrains 导航与运行** | **随处搜索与工程增强。** 双击 `Shift` 呼出 **Search Everywhere**（`全部 / 文件 / 符号 / 操作`）；`Ctrl+E` 最近文件双栏速切；`Ctrl+F12` AST 文件结构树；`Ctrl+G` 行列跳转；顶部自适应 **多项目运行栏**（自动发现 `npm/pnpm/yarn/bun`、`pyproject.toml`、`Cargo.toml`、`go.mod`、`Makefile` 脚本，点选后再点运行防误触）；**Local History** 本地历史快照回溯与 `Ctrl+Alt+Shift+Insert` 临时草稿纸（Scratches）。 |
| **AI 审查与深度协同** | **拉取式 AI 代码审查与 Follow Agent。** Commit 面板「AI 审查」通过宿主生成安全过滤与语义聚类的审查快照，配合原生 `ide_workbench_review` 工具按需分页拉取（提示词恒定 2 行，绝不把数万字符裸 Diff 灌入对话框）；底部 **Follow Agent** 开关可实时跟随 AI 改盘视角；编辑器 `Ctrl+L` 选区带行号送聊，终端报错栈一键送 AI 诊断或点击直达源码行。 |
| **代码智能（可选）** | 补全、跳转定义、三源融合语义查找用法、实时诊断、快速修复、跨文件重命名与 8 语言工具链一键安装由独立插件 [**dsh-ide-codeintel**](https://github.com/LiangshouX/dsh-ide-workbench/blob/main/packages/codeintel/README.md) 提供。只装本包时**没有补全**，只保留自动闭合括号；双装时两包能力无缝融合，代码智能设置自动内嵌至工作台设置页。 |

## 安装

**前置**：DSH ≥ 0.1.7（DSH Desktop 0.2.x 或 Web profile 均可）。插件已发布到 npm：[dsh-ide-workbench](https://www.npmjs.com/package/dsh-ide-workbench)。

### 方式一：DSH Desktop（推荐）

1. 打开 **设置 → 插件**。
2. 点 **添加插件**，在「包名或地址」输入框填入 `dsh-ide-workbench`（可带版本号，如 `dsh-ide-workbench@0.9.0`）；也可以直接粘贴 Release 附件的 `.tgz` 地址（见方式四）。
3. 安装完成后，在会话头部点 IDE 工作台按钮（或侧栏底部的常驻入口）打开。

> Desktop 的 profile 由 Electron 应用独占管理，`dsh plugin --profile desktop ...` 会被拒绝——桌面端请走插件页安装。插件页在宿主进程里执行，装的就是 Desktop 自己那个 profile。

### 方式二：CLI / npm

```sh
# 安装到指定 profile（例如 web）
dsh plugin --profile web add dsh-ide-workbench

# 只装指定版本
dsh plugin --profile web add dsh-ide-workbench@0.9.0
```

安装后重启该 profile；如果 bundle 尚未启用，在 **设置 → 插件** 里打开 **IDE Workbench**。

### 方式三：Git 仓库或本地目录

```sh
# 直接从 GitHub 安装（仓库自带构建好的 dist/client.js）
dsh plugin --profile web add git+https://github.com/LiangshouX/dsh-ide-workbench.git

# 或克隆后从本地目录安装
git clone https://github.com/LiangshouX/dsh-ide-workbench.git
dsh plugin --profile web add ./dsh-ide-workbench/packages/workbench
```

### 方式四：离线包（不联网也能装）

每个 [Release](https://github.com/LiangshouX/dsh-ide-workbench/releases) 提供两种离线包：

| 包 | 适用 | 装法 |
|:--|:--|:--|
| `dsh-ide-workbench-<版本>.tgz` | 装机的 profile 能访问 npm registry（或内网镜像） | `dsh plugin --profile web add ./dsh-ide-workbench-0.9.0.tgz` |
| `dsh-ide-workbench-<版本>-offline.zip` | **完全断网**的内网机器 | 解压后运行其中的 `install-offline.ps1`（Windows）或 `install-offline.sh`（macOS / Linux），见包内 `README-OFFLINE.md` |

离线 zip 里已经带上运行时的 `node_modules` 和安装脚本：脚本把插件放到
`<profile>/offline-plugins/`，登记到 profile 的 `package.json`（依赖 + bundle 列表），
不需要任何网络访问，也不需要 pnpm。装完重启 DSH 即可。

## 安装后

- 入口有三处：会话头部按钮、新建会话行、左侧栏底部动作。
- 工作台是右侧栏的原生 tab，可以和聊天并排；在 `F11` 全屏与停靠之间切换。
- 第一次打开会自动选择当前 DSH 工作区；项目面板头部可切换 IDE 项目根（工作区根或一级子目录）。

## 快速上手

1. **打开工作台**：点会话头部的 IDE 图标，或按 `Alt+1` 直接聚焦 Project。
2. **选项目**：项目面板头部的下拉选择工作区根或某个一级子目录（含 `.git` 的子目录带 Git 徽标）。
3. **开始工作**：双击文件打开；`Ctrl+Shift+R` 搜代码、`Alt+0` 提交、`Alt+F12` 开终端、`Ctrl+K` 写提交信息。

### 常用快捷键

| 动作 | 快捷键 |
|:--|:--|
| 切换工具窗 | `Alt+1` Project · `Alt+0` Commit · `Alt+9` Git · `Alt+F12` Terminal |
| 聚焦提交消息 / 推送 | `Ctrl+K` / `Ctrl+Shift+K` |
| 随处搜索 / 命令面板 | `Shift, Shift` / `Ctrl+Shift+P` |
| 最近文件 / 文件结构树 | `Ctrl+E` / `Ctrl+F12` |
| 全项目查找 / 跨文件替换 | `Ctrl+Shift+R`（备用 `Ctrl+Alt+F`）/ `Ctrl+Shift+H` |
| 快速打开文件 / 跳到行列 | `Ctrl+P`（或 `Ctrl+Shift+N`）/ `Ctrl+G` |
| 全屏 / 停靠 | `F11` |
| 隐藏全部工具窗 | `Ctrl+Shift+F12` |
| 编辑器内查找 | `Ctrl+F`、`F3` |
| 全部折叠 / 全部展开 | `Ctrl+Shift+-` / `Ctrl+Shift+=`（macOS：`Cmd+Shift+-` / `Cmd+Shift+=`） |
| 保存 / 关闭标签 | `Ctrl+S` / `Ctrl+W` |
| 文件操作 | `Alt+Insert` 新建 · `F2` 重命名 · `F5` 复制 · `F6` 移动 · `Delete` 删除 · `Ctrl+Alt+Shift+C` 复制路径 |
| 提交详情 | `Ctrl+Alt+D` |

> 工具窗、提交、推送、查找与快速打开快捷键可在 **设置 → IDE 工作台** 中重绑；`F2` / `F5` / `F6` / `Delete`、`Ctrl+Alt+D` 与 `Ctrl+Shift+F12` 使用默认值（也可在设置文档中手动修改）。
> 补全、跳转定义与查找用法的快捷键属于 [codeintel](https://github.com/LiangshouX/dsh-ide-workbench/blob/main/packages/codeintel/README.md)。

## 工作区 vs IDE 项目根

DSH 工作区常常是容器：根本身不是 Git 仓库，一级子目录才是。项目面板头部的项目名下拉可以选择 **工作区根** 或任一一级子目录；选择会按工作区持久化（`projectRoots`），切换后 Project 树、Git/Commit 数据、新终端会话的 cwd 与保存的标签状态一并切换。当前目录不是仓库时，四个窗口都会给出“选择 Git 子项目”引导。

## 代码智能（独立插件）

本包装的是**工作台**：四窗、编辑器、文件操作、Git 与终端。补全、跳转定义、查找用法、悬停与签名提示、
语言服务器与内存预算在 [**dsh-ide-codeintel**](https://github.com/LiangshouX/dsh-ide-workbench/blob/main/packages/codeintel/README.md) 里：

```sh
dsh plugin --profile web add dsh-ide-codeintel
```

两包通过一份带版本的契约协作：同一个 CodeMirror 运行时、同一份编辑器接缝、四个客户端槽位。
加载顺序无关；双装时同一能力由优先级最高的一方生效（例如自动闭合括号由 codeintel 接管）。
只装 core 时没有任何补全，进程树里也没有语言服务器。

## 与 DSH 的集成

- **入口**：会话头部按钮、新建会话行、侧栏底部常驻动作三处均可打开，使用原生 `sidebar.right.pane.tab` 与聊天并排；皮肤隐藏头部工具时底部入口仍可用。
- **会话连续性**：同一 DSH 工作区的会话共享一份工作台状态——切换会话（含新建）保持文件树、打开的标签与 Git 上下文；工作台在被离开的会话中可见时，进入新会话会自动重新打开。切换对话不销毁终端；切换 Session 时终端进程与编辑器撤销栈会重建。
- **聊天文件链接**：用户 `@` 引用与助手 Markdown 链接默认在工作台打开，展开文件树并定位到 `#L24` 这样的行号；工作区外的文件自动降级到 DSH 自带侧栏；在工作区内但不在当前 IDE 项目内时，先询问是否把 IDE 项目拓宽到工作区根。设置 → IDE 工作台 → 聊天文件链接可切回始终使用 DSH 侧栏。
- **发送到聊天框**：在项目树或编辑器里右键，把一个或多个文件/文件夹、或选中的代码行送进聊天输入框。文件/文件夹以 `@路径` 形式成为引用；代码行会附带 `(L起-L止)` 与代码块。
- **就地预览**：文本、Markdown、图片与 PDF 直接在编辑器标签中打开；PDF 支持连续翻页、页码跳转、缩放与“适合宽度”，超过 32 MB 的 PDF 仍可右键在侧栏或默认应用中打开。Office、压缩包等格式右键 → 在侧栏标签中打开；HTML 文件右上角提供“在 DSH 侧栏预览”和“用默认浏览器打开”两个浮动动作。
- **主题**：仅使用 `--dsw-alias-*` 令牌，明暗与皮肤完全跟随宿主。

## 安全与数据

- Git 全部走系统 CLI（argv 数组，绝无 shell 字符串），凭证管理器、hooks 与 git config 原样生效；路径从 `status --porcelain=v2 -z`、`diff --numstat -z` 与 `log` 记录流解析。
- 文件读写经过路径围栏（越界 403），保存原子化并保留原编码与换行符。
- 每个 HTTP / WebSocket 路由都经过与 `/api` 相同的 Connection 准入围栏。
- 设置持久化在 profile 目录的 `ide-workbench/settings.json`（DSH Desktop 为 `~/.dsh/profiles/<profile>/ide-workbench/settings.json`），含快捷键、工具窗左右、Shell、git 路径、打开模式、UI 几何、每工作区展开目录与打开标签。

## 已知限制

- 项目选择器只扫描工作区**一级**子目录，不递归发现仓库。
- DSH 重启不恢复终端会话（PTY 随进程结束）。
- 宿主侧条图标不支持数字徽标（徽标绘制在插件自绘的 stripe 上）。
- Markdown 预览暂不把相对图片 / 链接重写为本地路径（http(s) 外链可用）。
- PDF 预览以画布渲染，暂不支持文本选择、PDF 内查找与表单填写；超过 32 MB 的文件改用侧栏/默认应用打开。
- Git 暂不提供交互式可视化变基（Interactive Rebase UI），复杂变基请直接在内置 PTY 终端中运行 `git rebase -i`。
- `Ctrl+Shift+R` 在**纯浏览器形态**（DSH Web、Chromium 内核浏览器）里是 Chromium 的**硬刷新**快捷键，网页侧无法拦截 → 会整页刷新、丢失编辑器缓冲区。**浏览器形态请用备用键 `Ctrl+Alt+F`**；桌面形态（DSH Desktop）不受影响。
- `Ctrl+Shift+-` / `Ctrl+Shift+=`（全部折叠 / 全部展开）在部分宿主里可能被浏览器或 Electron 的**缩放**快捷键先吃掉 —— 折叠快捷键只作用于编辑器聚焦时，且**不可配置**。
- **发送到聊天框**依赖宿主向会话槽位发布的聊天输入动作；宿主未提供时会提示“暂时无法写入聊天输入框”，不会静默丢弃。代码行引用以 `@文件 (Lx-Ly)` + 代码块表达（`@` 语法本身没有行号后缀）。
- 编辑器右键菜单只在**有选中内容**时接管系统菜单（提供“发送到聊天框 / 复制”），空选区保留原生菜单。

## 开发

在仓库根目录（monorepo）：

```sh
npm install
npm run build:core   # 将本包的 src/client 打包为 dist/client.js（React 外置，xterm 内联）
npm test             # 宿主 git/diff/graph + 组件 SSR + 客户端回归测试
```

源码结构：

```
src/index.js                宿主半边：围栏 HTTP API + 终端 WebSocket
src/host/git.js             git CLI 适配器，status/log/numstat/blame 解析
src/host/workspace.js       路径围栏、目录树、文件预览、shell
src/host/fileops.js         新建/重命名/复制/移动/删除（回收站）
src/host/settings-store.js  JSON 设置持久化
src/client/index.jsx        客户端入口：侧栏 tab、快捷键、聊天输入桥
src/client/store.js         工作台状态机（项目、标签、搜索、Git、设置）
src/client/SearchPopup.jsx  全项目查找弹窗
src/client/blame-gutter.js  行号左侧的 Git Blame 注解列
src/client/*.jsx            工具窗与编辑器 UI
src/client/chat-bridge.js   发送到聊天框：@ 引用与代码块
```

提交前请重新构建 `dist/client.js` 并跑完 `npm test`。

README 的截图与徽标条存放在 `docs/readme/`，通过 `main` 分支的 raw URL 引用——DSH 与 npm 的 Markdown 渲染都不解析相对图片路径，raw URL 同时兼容 GitHub、IDEA 与 Typora。

## 反馈与许可

- 问题 / 建议：[GitHub Issues](https://github.com/LiangshouX/dsh-ide-workbench/issues)
- 发布记录：[GitHub Releases](https://github.com/LiangshouX/dsh-ide-workbench/releases) · [npm versions](https://www.npmjs.com/package/dsh-ide-workbench?activeTab=versions)
- 许可证：MIT。xterm.js 与 ws 遵循各自的 MIT 许可。

> 截图来自 DSH Desktop 0.2.1（Windows 11，亮色主题）；界面语言跟随 DSH 设置。示例项目为测试用 Git 沙箱。
