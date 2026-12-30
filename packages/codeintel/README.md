# dsh-ide-codeintel

DeepSeek Harness 的**混合代码智能**插件：采用 **「双源 SQLite/CodeGraph 持久化冷索引 + 按需单槽聚焦 LSP 调度 + 三区迟滞内存治理」** 架构，提供补全、定义跳转、三源融合查找用法、悬浮文档与签名提示、实时诊断、快速修复、跨文件重命名，以及覆盖 **8 种语言** 的一键工具链安装器。

> **需要 IDE 工作台插件 [`dsh-ide-workbench`](../workbench)**：编辑器、状态栏与嵌入式设置页均由工作台提供。**单独安装本插件时**，插件仍可安全加载并给出缺失工作台引导，**不会**启动任何语言服务器，也**不会**抛出未捕获异常。

## 核心能力一览

| 能力 | 快捷键 / 入口 | 说明 |
|---|---|---|
| **双源持久化冷索引** | 自动后台增量同步 | 原生 `node:sqlite` 符号库 + 零写锁复用 `.codegraph/codegraph.db`，冷态 0 台 LSP 进程即可秒级跳转、补全与查引用 |
| **本地 + 语义补全** | 输入即出 / `Ctrl+Space` | 单字母语义类型徽章，严格前缀优先排序，LSP 未就绪时无缝由冷索引与本地标识符兜底 |
| **跳转定义** | `F12` / `Ctrl+Click` | 热 LSP 与冷 SQLite/CodeGraph 双通道自动路由，跨文件精准居中落行并带到达高亮脉冲 |
| **查找用法（语义）** | `Alt+F7` | **三源并行融合**（Hot LSP + SQLite/CodeGraph AST + 源码全词校验，剔除 `.md` 与纯注释噪音），带 5 行代码上下文预览 |
| **查找用法（文本）** | `Alt+F8` | 全项目标识符文本搜索，始终可用 |
| **实时诊断与问题面板** | `F2` / `Shift+F2` / `Alt+6` | 行内红黄波浪线、状态栏 `E:X / W:Y` 徽章与全局问题筛选面板 |
| **快速修复 / 重命名 / 格式化** | `Alt+Enter` / `Shift+F6` / `Ctrl+Alt+L` | LSP Code Action 快速修复、跨文件语义重命名重构与代码格式化 |
| **悬浮文档 & 签名提示** | 鼠标悬停 / 参数括号触发 | 跟随宿主亮暗主题的现代 Markdown 悬浮卡与当前激活参数高亮 |
| **8 语言矩阵 & 一键安装** | 状态栏胶囊 / 设置页 | 内置 **TypeScript、JavaScript、Python (`basedpyright`)、YAML**；支持一键下载安装或本地离线导入 **Java (`jdtls`)、Go (`gopls`)、Rust (`rust-analyzer`)、C/C++ (`clangd`)** |
| **按需聚焦 & 三区内存阀** | 状态栏「语义分析」格 | 450ms 浏览防抖、单槽聚焦激活、Green/Yellow/Red 三区迟滞休眠与 LSP 3.17 自动重握手唤醒 |

## 安装

```bash
# 在线安装（推荐与 dsh-ide-workbench 一起安装）
dsh plugin --profile web add dsh-ide-workbench dsh-ide-codeintel

# 指定版本
dsh plugin --profile web add dsh-ide-codeintel@0.2.0
```

离线 / 内网安装：Release 中的 `dsh-ide-codeintel-0.2.0-offline.zip` 自带生产依赖 `node_modules`（含内置语言服务器）与安装脚本，解压运行 `install-offline.ps1`（Windows）或 `install-offline.sh`（macOS / Linux）即可，无需联网。

## 设置与目录策略

- **无感嵌入设置**：与 `dsh-ide-workbench@0.9.0+` 同装时，代码智能配置直接内嵌在 **设置 → IDE 工作台**（及工作台内部设置弹窗的 `✨ 代码智能` 分类标签）中，不额外占用宿主设置栏位；仅单独安装本插件时才显示独立设置项。
- **独立持久化存储**：配置文件位于 `<profile>/dsh-codeintel/settings.json`，托管工具链位于 `<profile>/dsh-codeintel/toolchains/`，SQLite 符号缓存位于 `<profile>/dsh-codeintel/sqlite-index/`，插件升级不丢失。
- **无打扰子目录索引策略**：首次打开未索引项目可选择「启用」、「不启用」（底部状态栏随时可点 **`[启用索引]`** 一键恢复）或「本次跳过」（仅当前会话跳过，不写死拒绝规则），并可在设置页的「项目目录索引策略」中集中管理。

## 与工作台的边界

- 工作台**不知道**本插件的存在（无跨包 import、无探测、无语言服务器依赖，由 `npm run verify:split` 26 项静态门禁守护）。
- **CodeMirror 6 运行时由工作台独占**，本插件通过契约与惰性 ESM 代理共享唯一 `@codemirror/state` 实例。
- 本插件拥有独立故障隔离边界：任何语言服务器或插件异常均收敛于本插件内降级，绝不影响 DSH 宿主与 IDE 工作台核心功能。

## 许可

MIT
