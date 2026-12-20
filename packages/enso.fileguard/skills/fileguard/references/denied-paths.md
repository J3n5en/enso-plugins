# 拒绝路径

判断一次写入是否属于项目本地时用这份清单。所有位置都在当前机器上解析，不要写死盘符或用户名。

## 项目垃圾文件一律禁止

除非当前项目根本身就在该路径里：

- 与项目根不同的卷，尤其是项目不在系统盘时的操作系统盘
- 系统临时目录：`os.tmpdir()`、`%TEMP%`、`%TMP%`、`%TMPDIR%`、`/tmp`、`/var/tmp`、`/private/tmp`
  - 可选开关：宿主的会话临时目录 `<系统 Temp>/enso-session-temp[-<uid>]/<会话段>` 默认同样拦截（避免在 Windows 下写入系统盘）；仅在插件设置中开启 `allowSessionTemp` 后放行**当前会话自己的目录**，其他会话的目录始终禁止
- 其他会话的项目临时目录：`<project>/Temp/sessions/<其他会话>/...`（含 `Temp/sessions` 本身，以及经 `..` / 软链绕进去的路径）一律拒绝，`explicit`、`extraAllowed`、`allowSessionTemp` 都无法覆盖。路径按物理落点判定：软链先展开再处理 `..`，会话目录本身不跟随软链，所以软链绕圈也进不去
- 用户媒体目录：桌面、下载、文档、图片、音乐、视频、电影（`~/…` 以及 XDG user-dirs）
- Windows：`%LOCALAPPDATA%\Temp`、`%SystemRoot%`、`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%ProgramData%`、`%SystemDrive%\Temp`
- macOS：`/System`、`/Library`、`/Applications`、`~/Library/Caches`、`~/Library/Logs`
- Linux：`/usr`、`/bin`、`/sbin`、`/etc`、`/opt`、`/var/cache`、`/var/log`、`~/.cache`
- EnsoCode userData 下的 `logs`、`cache`、`Crashpad`

## 不要用系统临时目录，改写到这里

一次性文件、项目本地缓存和一次性测试都写本会话自己的临时目录 `<project>/Temp/sessions/<会话>`（`tests`、`scripts`、`cache`、`out`）；子会话再嵌一层（`parent::child` → `<project>/Temp/sessions/parent/child`）。没有会话 id 的老调用仍是 `<project>/Temp/{tests,scripts,cache,out}`：

| 工具 | 环境变量 / 参数 |
| --- | --- |
| 通用 | `TMP`、`TEMP`、`TMPDIR` |
| Python | `PYTHONPYCACHEPREFIX`、`PIP_CACHE_DIR`、`UV_CACHE_DIR`、`PYTHONDONTWRITEBYTECODE` |
| pytest | `--basetemp Temp/tests/pytest` |
| Node / npm | `npm_config_cache`、`npm_config_tmp` |
| pnpm | 只有确实需要本地 store 时才设 `PNPM_STORE_DIR` |
| Go | `GOCACHE`、`GOTMPDIR` |
| Rust | 一次性构建用 `CARGO_TARGET_DIR` |
| Hugging Face | `HF_HOME` |

不要用 `npm install -g` 或 `pip install --user` 把文件停在系统盘。用项目 venv 或 `node_modules`。

## 允许的主目录写入

仅当用户要求改 Agent 自身时：

- EnsoCode 的 `plugins` 目录
- `~/.pi/agent/`（`AGENTS.md` 及相关）
- `~/.claude/skills/`
- `~/.agents/skills/`

一次性文件始终允许：`<project>/Temp/sessions/<本会话>/`（项目里的那个 `Temp`，不是系统临时目录；老的无会话调用是 `<project>/Temp/`）。只写本会话自己的临时目录，不要读写其他会话的临时目录。

不能当垃圾倾倒场：EnsoCode userData 的 `logs`、`cache`、`Crashpad`，`~/.cache`。

不能当项目根：名为 `Temp` 的倾倒目录、桌面 / 下载本身、用户主目录、AppData、系统临时目录、Windows / Program Files。
