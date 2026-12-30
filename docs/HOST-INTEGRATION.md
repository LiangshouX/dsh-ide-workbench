# DSH 宿主集成参考 (Host Integration Reference)

> 本文档汇总 `dsh-ide-workbench` / `dsh-ide-codeintel` 与 DeepSeek Harness (DSH Desktop / Web Profile) 宿主交互的底层契约与实机验证事实（覆盖 DSH 0.2.x ~ 0.4.x 适配记录）。

---

## 1. 客户端模块加载与插槽体系

- **产物包装格式**：DSH 客户端加载器要求每个插件输出单一脚本 `./dist/client.js`，通过 `window.__ModuleLoader__.load({ id, factory(require) { ... } })` 注册。`react` 与 `@deepseek-ai/dsh-client-ui-primitives` 作为外部依赖由宿主提供，其余前端依赖自包含打包。
- **工作台挂载插槽**：
  - `sidebar.right.pane.tab`（`key: 'ide-workbench'`, `keepMounted: true`）：右侧栏原生标签页，承载工作台主界面、文件链接承载桥 (`FileLinkBridge`) 与回合变更审阅桥 (`ChangesReviewBridge`)；
  - `conversation.session.header.utilities`：活跃会话标题栏右侧工具入口；
  - `conversation.hero.options`：空白新建会话页快捷入口；
  - `settings.section`：融入 DSH 原生设置窗口的「IDE 工作台」配置页。
- **聊天资源地址认领**：
  - 文件链接：`dsh-resource://file/session/**` 与 `dsh-resource://file/absolute/**`（`priority: 'extension'`），工作区内链接在工作台定位打开并自动清理临时承载 Tab，工作区外自动降级回宿主默认侧栏；
  - 回合变更预览：`dsh-resource://changes-review/**`，直接在工作台内展示回合变更文件树与并排/统一 Diff。

---

## 2. 宿主路由与双代准入围栏 (DSH 0.2.x & 0.3.0+)

- **HTTP 与二进制路由**：通过 `ctx.webServer.register({ kind: 'prefix', path: '/ide-workbench/api', auth: 'required', handler })` 及 `/ide-workbench/raw` 注册。
- **WebSocket 升级路由**：通过 `ctx.webServer.registerUpgrade({ path: '/ide-workbench/ws/terminal', auth: 'required', handler })` 注册。
- **准入兼容准则**：
  - **DSH ≥ 0.2.2-rc.2 / 0.3.0+（存在 `connection.admit`）**：WebServer 在路由进入 handler 前已按 `auth: 'required'` 完成载体级认证；插件围栏**不得二次调用 `connection.admit(req)`**（不同登录 provider 的二次准入并非幂等），仅需执行浏览器混淆代理人（Confused-Deputy）校验（拒绝 `Sec-Fetch-Site: cross-site`、`Origin: null` 或 `Origin` 与请求 `Host` 不一致的跨站浏览器请求）。
  - **旧版 DSH（仅存在 `connection.requestRejection`）**：旧版插件路由默认公开，必须调用 `connection.requestRejection(req) === undefined` 完成同源与会话认证。
  - **Fail-closed 铁律**：若两个准入接口均不存在或抛出异常，一律拒绝请求并返回结构化 JSON 错误（403），绝不裸抛未捕获 Promise 触发宿主空 400 响应。

---

## 3. 宿主服务能力与边界事实

| 能力域 | 宿主接口 | 集成约束与已知边界 |
|---|---|---|
| **工作区列表与会话根授权** | `ctx.workspaceRegistry.list()` | 返回 `{ id, path, title, updatedAt }[]`；DSH 0.4+ 下同时接纳活跃会话工作目录与已持久化 `projectRoots` 子工程根通过 `fs.realpath` 真实路径核验 |
| **原生 Agent 工具注册** | `ctx.tools.register(spec)` | `workbench` 注册只读拉取工具 `ide_workbench_review`，供 Agent 按语义分组分页检视本地变更快照，避免超大 Diff 撑爆上下文窗口 |
| **内置 SQLite 运行时** | `node:sqlite` (`DatabaseSync`) | DSH Desktop 0.4+ (Electron Node 22/24) 原生内置 `node:sqlite`，供 `codeintel` 构建无外部原生编译依赖的持久化冷索引与只读 CodeGraph 桥接 |
| **真实 PTY 终端** | `ctx.subprocess.spawnTerminal(spec)` | 支持 `argv/cwd/env/rows/cols/terminalType/graceMs`，Windows 底层走 ConPTY；必须在异步创建前绑定连接早断清理与高低水位背压 |
| **主题与样式** | `--dsw-alias-*` / `--dsw-focus-ring-*` | 所有配色必须派生自宿主别名令牌（由 `styles-theme.test.mjs` 守护）；完全圆形元素需配对 `corner-shape: round` 抵消宿主 `superellipse(1.5)` |
| **配置与托管工具链目录** | `DSH_PROFILE_DIR` / `~/.dsh` | Desktop 与 CLI profile 相互独立；状态与托管语言服务器统一持久化至 profile 下的 `ide-workbench/` 与 `dsh-codeintel/` 目录 |
