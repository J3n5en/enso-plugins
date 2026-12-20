---
name: fileguard
description: 把测试文件、临时文件、草稿脚本、日志、转储、缓存和垃圾文件关在当前项目的 Temp 目录。创建文件、跑测试、生成产物、写辅助脚本、使用 TMP/TEMP/TMPDIR、下载缓存，或在 Windows / macOS / Linux 上工作时使用。不要把这些文件写到其他卷、项目外的系统盘、桌面、下载、文档或系统临时目录。只读检查、用户明确要求的插件 / skill 安装、以及用户本轮点名的外部目标不要套用本 skill。
---

# C盘防垃圾

拦住 Agent 往系统盘、桌面、下载乱写测试 / 日志 / 缓存。垃圾只许待在当前项目的 `Temp`。这是行为约束加写入拦截，不是操作系统锁。

插件工具（宿主前缀 `plugin_enso-fileguard__`）：

- `project_root` — 解析当前项目根 / `Temp` 布局。未打开项目且未传 `root` 时返回 `ok=false`。
- `check_path` — 判断写入路径是否允许（`allowed=true|false`）。看 `allowed`，不要看 `ok`。相对路径相对项目根解析，不是插件进程 cwd。
- `temp_env` — TMP / TEMP / 缓存相关环境变量赋值（powershell / cmd / bash / json）。
- `tmp_layout` — 推荐的本会话临时布局 `<project>/Temp/sessions/<会话>/{tests,scripts,cache,out}`（老的无会话调用仍是 `<project>/Temp/{tests,scripts,cache,out}`）。

路径在当前机器上解析。不要假设 `C:`、`D:`、`/Users/foo` 或某个用户名。`check_path` / `temp_env` 永远不要把插件安装目录当成项目根。

## 硬性规则

1. 先解析项目根，再把测试 / 临时 / 草稿 / 脚本 / 垃圾文件只写到该根目录下、本会话自己的临时目录。
2. 优先倾倒场：`<project>/Temp/sessions/<会话>/`（`tests`、`scripts`、`cache`、`out`）；子会话再嵌一层（`parent::child` → `<project>/Temp/sessions/parent/child`）。只写本会话自己的临时目录，不要读写其他会话的临时目录（`Temp/sessions/<其他会话>` 一律被拒，`explicit` / `extraAllowed` 也改不了）。没有会话 id 的老调用仍是 `<project>/Temp/`。
3. 不要写到其他卷。项目在 `D:` / `/data` / 其他盘时，不要在系统盘创建这些文件。
4. 即使项目本身在系统盘，也只待在该项目文件夹内。不要溢到桌面、下载、文档、图片、系统临时目录、`%LOCALAPPDATA%\Temp`。
5. 不要把操作系统临时目录、EnsoCode 的 logs / cache / Crashpad 目录、`~/.cache` 当作项目文件的倾倒场。宿主会话临时目录 `enso-session-temp/<本会话>` 默认同样禁止（仅当用户在插件设置里开启 `allowSessionTemp` 时才放行本会话自己的目录；其他会话的宿主会话临时目录始终禁止）。
6. 优先用相对项目根的路径。工具需要绝对路径时，从项目根生成。
7. 用户要求保留的正式源码放进项目树，不要放进 `Temp`。一次性文件放 `Temp`，用完可删。

会话模式下，`mv` / `cp` / `ln` / `install` / `rename-item` 等移动、复制、链接命令的**源和目标**都受限：不能读取、移动、复制、替换或建软链到其他会话的临时目录，也不能移动或替换 `<project>/Temp` 或 `<project>/Temp/sessions` 容器；`Rename-Item` 不能把本会话临时目录改名成其他会话段名。只在本会话的 `<project>/Temp/sessions/<会话>` 内操作。新目标写法（GNU 长选项缩写 `--target=` / `--t=`、组合短选项 `-rtDIR`、PowerShell `-Dest:`）同样受检。`node -e` / `python -c` 这类内联解释器调用不在拦截范围内。

插件开着时，`write` / `edit` / `apply_patch` 的目标路径越界会被宿主直接拒绝，`bash` / `powershell` 里明显往垃圾目录重定向也会被拒。被拒后不要原样重试，换到本会话的 `<project>/Temp/sessions/<会话>`。

## 项目根

用当前用户项目，不要用 EnsoCode 内部目录。不要写死盘符或用户名。

优先级：

1. 用户点名的 `root` 参数。
2. 已打开的项目（工具的 `projectRoot`）。若它落在该项目的 `Temp` 倾倒目录里，回退到拥有它的项目根。
3. 两者都没有时工具返回 `ok=false`。不要用插件进程 cwd、插件安装目录或猜出来的 git 根。
   本地会话在这种情况下写入只放行用户本轮点名的绝对路径：相对路径（没有可核实的基准，点名也不行）、`\j\…` 这类根相对路径（取的是插件进程的盘）都会被拒。先打开项目，或让用户点名一个具体的绝对路径。
   SSH 项目没有本机项目根，写入落在远端：相对路径放行，绝对路径只拦桌面、下载、系统临时目录这类垃圾目录。

不要把下面这些当成垃圾文件的项目根：

- 名为 `Temp` 的倾倒目录本身
- 用户主目录、桌面、下载、文档、图片、音乐、视频
- `~/.pi`、`~/.claude`、`~/.agents`、EnsoCode 的 userData 目录及其 logs / cache
- 系统临时目录（`os.tmpdir()`、`%TEMP%`、`%TMP%`、`/tmp`、`/var/tmp`）
- Windows、Program Files、ProgramData，或 POSIX 的 `/usr`、`/etc`、`/Applications`

不确定时先调 `project_root`。

## 文件该写到哪

| 类型 | 目标 |
| --- | --- |
| 用户要求保留的源码 | 工作区内的 `src/`、`tests/`、`scripts/` 等 |
| 一次性脚本、转储、日志、截图 | `<project>/Temp/sessions/<会话>/scripts`、`<project>/Temp/sessions/<会话>/out` |
| 项目本地缓存 / pytest basetemp | `<project>/Temp/sessions/<会话>/cache`、`<project>/Temp/sessions/<会话>/tests` |

只在需要时创建 `<project>/Temp`（应被 gitignore）。当前会话的布局（`<project>/Temp/sessions/<会话>`）：

- `tests/` 一次性测试
- `scripts/` 一次性脚本
- `cache/` 下载和工具缓存
- `out/` 生成的转储、日志、截图

没有会话 id 的老调用仍是 `<project>/Temp/{tests,scripts,cache,out}`。其他会话的临时目录不归你管，不要读也不要写。

跑会认临时 / 缓存环境变量的工具前，先调 `temp_env` 并在该 shell 里应用。默认方言：Windows 用 PowerShell，其他系统用 bash。写之前用 `check_path` 检查；`allowed=false` 就必须改路径。

拒绝清单细节：[references/denied-paths.md](references/denied-paths.md)

## 例外

仅在用户明确要求时允许：

- 在 EnsoCode 的 plugins 目录安装或更新插件
- 编辑用户级 Agent 配置，例如 `~/.pi/agent/AGENTS.md`
- 在 `~/.claude/skills`、`~/.agents/skills` 安装 skill
- 用户本轮点名的绝对路径或其他卷。`explicit=true` 只是模型自称，工具无法核实；桌面、下载、文档和系统临时目录仍然禁止。

仍然拒绝：把测试、草稿脚本或垃圾文件倒到桌面、下载、文档或系统临时目录，就算图方便也不行。

会话隔离：`Temp/sessions/<其他会话>`、`Temp/sessions` 本身、宿主会话临时目录里其他会话的目录一律拒绝，`explicit` / `extraAllowed` / `allowSessionTemp` 都不能覆盖。

只读访问仍须遵循宿主权限和用户授权。本 skill 只限制项目产物的写入，不授予新的文件访问权限。

## 不要和这些混淆

- 事后清理磁盘
- 跨项目访问隔离
- 操作系统沙箱、BitLocker、SIP 或文件夹权限
