# OpenCapture

面向 PR / MR 视觉演示的原生录屏与截图工作室。全程本地运行、零第三方 npm 依赖，内置双通道隐私打码与发布前确认门禁，覆盖从规划、采集、精修到对比分享的完整链路。

## 侧栏工作流

打开侧栏 **OpenCapture** 即可直接使用，无需额外配置或命令行操作：

1. **环境检查与源选择**：自动检测本机工具链状态，一键刷新并选择目标显示器或应用窗口（macOS 首次使用可直接在面板发起录屏权限授权）。
2. **截屏与录屏**：支持一键截屏保存 PNG，或后台开始/停止录屏生成 WebM 与元数据边车。侧栏单次录屏最长 4 分 40 秒（插件不常驻，宿主在空闲 5 分钟后回收进程）。
3. **标注、对比与精修**：在草稿区直接预览本地产物，进行高亮框选、字幕说明与 `#111318` 隐私打码，将两张图或两段视频拼成 Before / After 对比，或一键套用 Screenplay 精修预设。
4. **交由 Agent 继续处理**：支持一键复制路径/Markdown 或将草稿发送到 EnsoCode 对话框，让 Agent 按技能规范完成剪辑与 PR 附件准备；所有上传与写入 PR 操作均在用户明确确认后执行。

## 内置能力

### 15 个 MCP 工具（`open-capture`）

| 工具 | 用途 |
| --- | --- |
| `capture_doctor` | 检查 Node、FFmpeg、编码器与系统采集依赖 |
| `capture_list_sources` | 枚举显示器与窗口（macOS 支持触发权限请求） |
| `capture_screenshot` | 截取屏幕或指定窗口为 PNG |
| `capture_annotate` | 为截图添加高亮框、底部说明与隐私打码 |
| `capture_record` | 录制原生显示器或窗口视频 |
| `capture_encode_cdp` | 将 Playwright CDP 帧序列编码为 WebM 与录制元数据 |
| `capture_inspect_video` | 读取视频尺寸、时长、帧率与音轨信息 |
| `capture_schema` | 输出 Screenplay v1 与 annotations 的 JSON Schema |
| `capture_validate_screenplay` | 校验 `screenplay.json` 并返回时间轴映射 |
| `capture_render_demo` | 按 Screenplay 渲染 `webm` / `mp4` / `gif` 成品 |
| `capture_render_frame` | 渲染指定时间点预览帧用于视觉复核 |
| `capture_stitch_comparison` | 拼接 Before / After 静态或视频对比图 |
| `capture_assess_pr` | 离线评估 PR 是否包含可视化改动并给出建议动作 |
| `capture_get_auto_capture` | 读取本地 PR 自动演示偏好 |
| `capture_set_auto_capture` | 设置本地 PR 自动演示偏好（`ask` / `always` / `never` / `null`） |

### 6 套内置技能

| 技能 | 场景 |
| --- | --- |
| `capture-plan` | 录前规划 3 步演示脚本、选定截图或视频并排查屏幕隐私 |
| `capture-screenshot` | 截取桌面/浏览器画面、标注打码与前后对比拼图 |
| `capture-video` | 录制浏览器 CDP 或原生桌面/窗口原始素材 |
| `capture-edit` | 编写 Screenplay v1（缩放、加速、字幕、双通道打码）并渲染复核 |
| `capture-share` | 经用户确认后将成品上传并插入 GitHub PR / GitLab MR |
| `capture-pr-offer` | PR 创建或更新后评估视觉改动并管理自动录制偏好 |

## 环境要求

- **Node.js `>= 22`**：MCP 服务和侧栏的截图、录屏、渲染都经 `bin/run` 在独立 Node 进程里运行，不占插件共享宿主进程
- **`ffmpeg` 与 `ffprobe`**（需包含 `libvpx-vp9` 与 `libopus`；导出 `.mp4` / `.gif` 另需 `libx264`，含音频的 `.mp4` 需 `aac`）
- **macOS**：系统设置开启「屏幕与系统音频录制」权限；窗口枚举需安装 Xcode Command Line Tools（`/usr/bin/swiftc`）
- **Linux**：X11 会话（`$DISPLAY`），搭配 `xrandr` / `xwininfo` 及 `import` 或 `scrot`
- **Windows**：PowerShell 与 FFmpeg `gdigrab`

## 开源致谢

本插件核心采集、渲染引擎与技能规范移植自 [`Shubhamsaboo/awesome-llm-apps/plugins/open-capture`](https://github.com/Shubhamsaboo/awesome-llm-apps/tree/main/plugins/open-capture)，遵循 MIT 许可证。
