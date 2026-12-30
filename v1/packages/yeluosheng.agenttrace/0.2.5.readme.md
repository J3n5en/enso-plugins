# Agent Trace Viewer (EnsoCode Plugin)

在 EnsoCode 侧栏可视化本地 AI Agent（**Antigravity**、**DeepSeek DSH**、**Codex**、**Claude Code**）的执行轨迹。

- **五视图**：图谱（实时动效 + 缩放分级 + 小地图）、时间线、统计、对话流、文件改动（Diff 汇总）。
- **只读 MCP 自查工具**：`mcp.mjs` 使用 `--read-only` 启动，严格仅暴露 `list_agent_sessions`、`get_failed_steps`、`get_slowest_steps`、`get_modified_files` 四个只读工具与对应 Skill，不暴露任何 UI 资源或写/删工具。
- **沙箱与回环安全**：`view.html` 运行在 EnsoCode `sandbox="allow-scripts"` 侧栏中，通过 `window.enso.call` 由插件主进程代理访问本地 `127.0.0.1` 随机端口的 Go 服务；不向渲染层暴露回环地址。后端每次启动生成 32 字节随机 Bearer Token（通过环境变量 `AGENT_TRACE_VIEWER_AUTH_TOKEN` 传入，不经命令行参数），并强制校验回环 `Host`、`Origin`、`Sec-Fetch-Site` 与写请求的 `application/json` `Content-Type`。

## 首次启动说明

插件不在安装包内嵌二进制文件，也不在激活时静默联网下载。首次打开侧栏面板点击 **「下载并启动」** 后，才会从固定 GitHub Release（`v0.2.5`）拉取当前平台二进制，限制最大下载体积为 64 MiB，并使用源码内硬编码的各平台 SHA-256 摘要校验，通过后缓存到插件私有目录（卸载插件时一并删除）。

支持平台：Windows `x64`、macOS `arm64`/`x64`、Linux `x64`/`arm64`。

### 环境变量

- `AGENT_TRACE_VIEWER_BIN`（已在 `enso-plugin.json` 中声明）：指定本地预编译的 `agent-trace-viewer` 路径（跳过下载）。

## 权限说明

- `ui.view`：注册全局侧栏面板「Agent Trace」。
- `mcp.server`：按会话拉起只读模式的 `mcp.mjs`（仅在已下载二进制或配置了 `AGENT_TRACE_VIEWER_BIN` 时可用）。

## 隐私

只读读取本地 Agent 日志，所有索引数据存储在插件私有数据目录下（入库前默认脱敏会话标题与常见 API Key / Token / 密码，自动清理超期会话）。后端仅绑定 `127.0.0.1` 回环地址，不上传任何数据。

## License

MIT