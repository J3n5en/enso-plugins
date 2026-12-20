# C盘防垃圾

拦住模型把测试、日志、缓存、临时文件写到系统盘、桌面、下载。垃圾只待在当前项目的 `Temp`。

启用一次即可。路径按当前机器解析，不写死盘符或用户名。这是行为约束加写入拦截，不是磁盘锁。

## 提供什么

| 能力 | 说明 |
| --- | --- |
| `before_agent_start` 拦截 | 每轮把垃圾文件纪律追加到 system prompt（带上当前项目根与 Temp 实际路径） |
| `tool_call` 拦截 | `write` / `edit` / `apply_patch` 目标越界直接拒绝；`bash` / `powershell` 里往垃圾目录重定向也拒绝 |
| 工具 `project_root` | 解析项目根、`Temp` 布局 |
| 工具 `check_path` | 判断写入路径是否允许（看 `allowed`，`ok` 只表示分类成功） |
| 工具 `temp_env` | TMP / TEMP / 缓存的赋值脚本（powershell / cmd / bash / json） |
| 工具 `tmp_layout` | 推荐的 `<project>/Temp/sessions/<会话>/{tests,scripts,cache,out}`（老的无会话调用仍是 `<project>/Temp/{tests,scripts,cache,out}`），不建文件 |
| Skill `fileguard` | 完整规则＋[拒绝清单](skills/fileguard/references/denied-paths.md) |

工具在模型侧的名字带宿主前缀：`plugin_enso-fileguard__check_path` 等。

## 文件该写到哪

| 类型 | 位置 |
| --- | --- |
| 用户要求保留的源码 | 项目树（`src/`、`tests/` 等） |
| 一次性草稿、转储、日志 | `<project>/Temp/sessions/<会话>/scripts`、`<project>/Temp/sessions/<会话>/out` |
| 项目本地缓存 / 一次性测试 | `<project>/Temp/sessions/<会话>/cache`、`<project>/Temp/sessions/<会话>/tests` |

每个会话只用自己名下的临时目录：`<project>/Temp/sessions/<会话>`，子会话再嵌一层（`parent::child` → `<project>/Temp/sessions/parent/child`）。会话 id 按宿主 EnsoCode 的同一算法切段（不安全字符取 sha256 前 16 位），所以目录名不会逃出 `Temp/sessions`。**其他会话的临时目录一律拒绝写入**（`explicit`、`extraAllowed`、`allowSessionTemp` 都不能覆盖）。没有会话 id 的老调用保持原布局 `<project>/Temp/{tests,scripts,cache,out}`。

禁止：桌面、下载、文档、系统临时目录；项目在其他盘时禁止写到系统盘；Windows、Program Files、`/usr`、`/etc`、`/Applications`；EnsoCode 的 `logs` / `cache` / `scratch`。

临时会话工作区 `<userData>/scratch/<会话 id>` 是该会话的项目根，写进去等同于写进"项目"；宿主会话临时目录 `<系统 Temp>/enso-session-temp[-<uid>]/<会话段>` 位于系统临时目录（Windows 下即 C 盘），**默认也一并拦截**，如需放行可在设置里开启 `allowSessionTemp`。开启后也只放行本会话自己的目录，其他会话的宿主会话临时目录仍然拒绝。

## 拦截范围与边界

- 只看写入目标：`write` 的 `path`、`edit` 的 `path` / `edits[].path`、`apply_patch` 里的 `*** Add|Update|Delete File:` 与 `*** Move to:`。
- shell 只认明显的写入点：`>` / `>>`、`tee`、`-o` / `--output`、`touch` / `mkdir` / `Out-File` / `Set-Content` / `Add-Content`、`cp` / `mv` / `install` 的目标参数。目标参数按命令真实语法解析：GNU 长选项缩写（`--target=` / `--t=` / `--target-dir`）、紧贴短选项与组合短选项（`-tDIR` / `-t=DIR` / `-rtDIR`）、PowerShell 冒号参数与缩写（`-Destination:` / `-Dest:`）。`ls /tmp`、`2>/dev/null`、`grep "copy" /tmp/a.log`、`pip install /path/pkg.whl` 这类不会被拦。
- 会话模式下，shell 的移动/复制/链接/改名命令（`mv` / `cp` / `copy` / `move` / `copy-item` / `move-item` / `ln` / `install` / `rename-item`）会额外检查**源和目标**：不能读取或替换其他会话的临时目录，也不能移动/替换 `<project>/Temp` 或 `<project>/Temp/sessions` 容器；`Rename-Item` 不能把本会话临时目录改名成其他会话段名（`-NewName` 落点同样在检查范围内）；普通项目内移动（含移动本会话自己的文件）照常放行。`node -e` / `python -c` 这类内联解释器调用不在拦截范围内。
- 盘符写法按入口的真实语义归一成 Windows 路径（不再被算到当前盘 C 盘）：`write` / `edit` 跟宿主一致，`/j/...`、`/mnt/j/...`、`/cygdrive/j/...` 都按 `J:\...` 判定；bash（Git Bash）只认 `/j/...`，`..` 先按 Git Bash 收拢（`/j/../c/x` 判成 `C:\x`），`/mnt/j`、`/cygdrive/j` 在 Git Bash 里不是盘符，不映射；powershell 不映射。`/usr`、`/tmp`、`/etc` 这类不是盘符方言的 posix 路径不受影响。
- 用户本轮明确点名的绝对路径放行；桌面、下载、文档、系统临时目录始终不放行。
- 项目 `Temp/sessions/<会话>` 命名空间里只放行本会话自己的那一支：`Temp/sessions/<其他会话>/...`、`Temp/sessions` 本身、以及经 `..` 或软链绕进其他会话目录的落点都直接拒绝，且不受 `explicit` / `extraAllowed` / `allowSessionTemp` 影响。落点按操作系统的物理顺序解析（先展开软链再处理 `..`，含「软链后接 `..`」、链式软链与悬空软链）；会话目录那一段本身不跟随软链，所以把 `Temp/sessions/S1` 做成指向 `Temp/sessions/S2` 的软链也拿不到 S2。
- 本地会话没有项目根时不猜项目根：没有「项目盘」可比，插件进程 cwd 也不是写入方的工作目录，所以除了用户本轮点名的绝对路径，任何落点都拒绝（相对路径即使点名也拒绝；根相对路径也一样）。先打开项目，或让用户点名一个具体的绝对路径。
- SSH 项目的写入落在远端机器上，宿主不给本机项目根（`projectRemote: true`）：相对路径放行，绝对路径只拦垃圾目录。没有 `projectRemote` 字段的旧版 EnsoCode 上，没有项目根只会是 SSH 会话，按 SSH 处理。

## 配置

| 键 | 类型 | 缺省 | 用途 |
| --- | --- | --- | --- |
| `enforce` | boolean | `true` | 关掉后只注入规则，不再拒绝写入 |
| `guardShell` | boolean | `true` | shell 写入目标检查 |
| `allowSessionTemp` | boolean | `false` | 放行 `<系统 Temp>/enso-session-temp/<本会话>` 宿主会话临时目录（默认关闭以防写进系统盘；只放行当前会话自己的目录） |
| `extraAllowed` | string | 空 | 额外放行的绝对路径根，每行一个或用分号 `;` 分隔 |

## 权限与数据流

| 权限 | 用途 |
| --- | --- |
| `agent.intercept` | `before_agent_start` 追加规则；`tool_call` 拒绝越界写入 |
| `agent.tool` | 注册四个只读路径工具 |

不申请 `fs.*`、网络、剪贴板、后台常驻权限；插件自己不写盘、不改 ACL、不联网。分类器只读本机 `~/.config/user-dirs.dirs`（若存在）以识别 XDG 用户目录，不上传、不返回原文。真正落盘的仍是 Agent 自己的 `write` / `apply_patch` / shell。

## 能力边界

- 不是事后清理磁盘。
- 不是跨项目访问隔离；会话隔离只覆盖 `Temp/sessions` 与宿主 `enso-session-temp` 内的临时目录。
- 不是操作系统沙箱、BitLocker、SIP 或文件夹 ACL。
- `root` 覆盖只在用户明确选择项目根时使用；工具无法验证该选择，不能把它当成安全边界。
- `explicit` 只是模型对用户意图的声明；桌面、下载、文档和系统临时目录即使标记也拒绝。

## 开发验证

```bash
node --test test/fileguard.test.mjs
node scripts/validate.mjs
```

宿主对事件订阅是白名单制：`enso.events.on(...)` 的每个事件都必须在 `contributes.events` 里声明，多订阅一个（例如 `session_end`）会让整包加载失败并报「清单未声明事件」。`test/fileguard.test.mjs` 里有一条用例专门守这条。
