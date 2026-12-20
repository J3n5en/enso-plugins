# C盘瘦身

把「给 AI 定的 5 条硬盘规矩」变成插件：依赖只装一份、开工先建草稿夹、干完活收尾、每月体检隐藏目录、删除一律进回收站。系统盘不再被过程垃圾塞满。

和 [C盘防垃圾](../enso.fileguard) 是前后手：那个在**写之前**拦住越界写入，这个管**写之后**的生命周期与删除安全。两个一起开效果最好，只装一个也能用。

## 5 条规矩 → 插件能力

| 规矩 | 落地方式 |
| --- | --- |
| 1. 工具包只装一份 | `deps` 工具列出共享缓存（npm / pnpm / pip / uv / HF / cargo / go / gradle）的位置与体积，找出项目内重复的 `node_modules` 与虚拟环境，给出共用方案 |
| 2. 干完活必须验收收尾 | `sweep` 工具列出过程文件（本会话临时目录 / 草稿夹、白名单缓存、散落日志）；用户看过清单后，`apply=true` 加 `paths` 点名要清的项，才移入回收站 |
| 3. 开工前先建草稿文件夹 | `draft_dir` 工具取/建 `<project>/Temp/sessions/<会话>/draft`（无会话时仍是 `<project>/Temp/draft`），规则里写死过程文件只往这里丢 |
| 4. 每月给隐藏文件夹体检 | `health` 工具出按体积排序的清单（只读，交人工确认）；每天一次的定时任务在超期时发系统通知 |
| 5. 删除一律先进回收站 | `tool_call` 拦截 `rm` / `del` / `Remove-Item` / `git clean` / `find -delete` / `shred`，改用 `trash` 工具 |

工具在模型侧的名字带宿主前缀：`plugin_enso-diskdiet__trash` 等。

## 会话级 Temp 隔离

宿主会给每个会话传入 `sessionId`（子会话形如 `parent::child`）。插件用和宿主相同的目录段算法（`[A-Za-z0-9_-]{1,64}` 直接用，否则取 sha256 前 16 位；`::` 后续部分作为下一级目录），把会话临时目录放在 `<project>/Temp/sessions/<会话>`：

- 默认草稿夹：`<project>/Temp/sessions/<会话>/draft`，配置的草稿夹在 `Temp` 内时也映射到本会话临时目录下（保持子路径）。
- `sweep` 把整个本会话临时目录列成一个可清空的项；会话模式下不再扫描 `<project>/Temp` 里的其它内容，所以看不到也清不掉别的会话或旧版共享 Temp 的文件。
- 直接删除放行范围（`deleteAllowTemp`）只包含本会话临时目录，以及显式配置在 `Temp` 之外的草稿夹；旧版共享 `<project>/Temp` 和其它会话的目录一律不在放行范围。
- `trash` 工具仍可用于用户确认过的任意路径（它是显式、可还原的删除通道）；隔离只约束直接删除放行范围与 `sweep` 的列清单/清理范围。
- 没有 `sessionId` 的旧版调用保持原样：临时目录仍是 `<project>/Temp`，草稿夹 `<project>/Temp/draft`，`sweep` 行为不变。

## 回收站怎么落

| 平台 | 实现 |
| --- | --- |
| Windows | `Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile/DeleteDirectory(..., SendToRecycleBin)`，走系统回收站 |
| macOS | 移入 `~/.Trash` |
| Linux | 先 `gio trash`，失败则写 `$XDG_DATA_HOME/Trash/{files,info}`（带 `.trashinfo`，桌面环境能还原） |
| 都失败 | 移入插件兜底目录（缺省 `<userData>/trash/<时间戳>/`），绝不永久删除 |

`trash` 一次最多 200 项，支持 `dryRun`。删除的安全边界见下一节。

## 删除的安全边界

- **确认**：`trash` 和 `sweep` 没有声明只读，每次调用都走宿主的工具审批卡，卡片上是调用参数，agent 和别的插件点不了。会话切到「完全放行」时宿主不再逐次确认，和 `bash` 一样。
- **sweep 只清点名的项**：`apply=true` 必须带 `paths`。插件当场重扫一遍，只动「点名了、并且仍在这次清单里」的路径，所以审批卡上就是要清的路径；列清单之后新冒出来的、不在清单里的、写错大小写的，一律不动并在结果里列出。日志 / 临时文件这类需要确认的项还要 `includeUnsafe=true`。
- **sweep 的范围**：只在项目内找草稿夹（有会话时是本会话临时目录 `<project>/Temp/sessions/<会话>`）、白名单缓存目录名（`.pytest_cache`、`coverage`、`target/debug`、`__pycache__` 等）和日志 / 临时文件后缀，不进 `.git`、`node_modules`，不跟随符号链接。有会话时整个 `<project>/Temp` 都跳过，不会列出其它会话或旧版共享 Temp 里的文件。候选的真实位置（解析父目录里的符号链接）不在项目里的不列。
- **trash 拒绝的路径**：文件系统根和盘符根、根下的一级目录（`/usr`、`/Applications`、`C:\Windows`…）、家目录、项目根、EnsoCode 数据目录、回收站目录，以及这些目录的每一级上级。按 dev + inode 判断，大小写、Unicode 写法、`..`、尾部斜杠都绕不过去。
- **符号链接**：移走的是链接本身，不碰它指向的东西。
- **跨磁盘**：目标和回收站不在同一块盘时直接报失败，什么都不动，不做「复制再删除」。请在访达 / 资源管理器里手动删。
- **不覆盖回收站**：回收站里看不清有没有同名项时（如 macOS 不允许读废纸篓），换下一个落点，不会 rename 覆盖已经在回收站里的东西。
- **草稿夹**：`draftDir` 只能是项目内的子目录，配成 `.` 等于项目根时拒绝。

## 拦截范围

- 只看 `bash` / `powershell` 命令里的删除动作，静态解析，不执行命令。
- 切分命令前先认引号：`grep -nE "unlink|rm -rf" a.py`、`echo "a|rm -rf b"`、`git commit -m "add|rm helper"` 里的删除字样是搜索词或提交信息，不是命令，不会被拦。引号外照旧按 `&&`、`||`、`;`、`|`、换行切段。
- 引号认不准时宁可多拦：命令里有转义引号（`\"`、`\'`）、反引号、`$( … )`、heredoc / here-string、`#` 注释、弯引号或没闭合的引号时，bash 和 PowerShell 对引号的理解可能不同，这时不认引号，照旧按分隔符全切。
- 认得：`rm`、`unlink`、`rmdir`、`rd`、`del`、`erase`、`Remove-Item` / `ri`、`shred`、`srm`、`git clean -f`、`find … -delete`。
- 放过：`gio trash`、`trash-put`、`git clean -n`（干跑）等本来就安全的命令。
- 草稿夹 / 临时目录里的删除放行，按真实位置判断：无会话时是旧版 `<project>/Temp`；有会话时只放行本会话临时目录 `<project>/Temp/sessions/<会话>`（以及显式配置在 `Temp` 之外的草稿夹），其它会话的临时目录和旧版共享 Temp 目录照样拦。`Temp` 或其中的链接指到项目外时也照样拦。目标是变量或通配符（无法静态确认）时拦下。
- 被拒后不要原样重试：改用 `trash` 工具，或让用户把路径加进「允许直接删除的目录」。

## 配置

| 键 | 类型 | 缺省 | 用途 |
| --- | --- | --- | --- |
| `guardDelete` | boolean | `true` | 拦直接删除，改走回收站 |
| `deleteAllowTemp` | boolean | `true` | 草稿夹内允许直接删 |
| `deleteAllowRoots` | string | 空 | 允许直接删除的绝对路径，每行一个 |
| `draftDir` | string | `Temp/draft` | 草稿夹（项目内相对路径；在 `Temp` 内时会映射到会话临时目录下，默认变成 `<project>/Temp/sessions/<会话>/draft`） |
| `healthEveryDays` | number | `30` | 体检间隔，超期发通知，7 天内不重复 |
| `healthMinMB` | number | `100` | 体检只报大于该体积的目录 |
| `trashDir` | path | 空 | 兜底回收站目录 |

## 权限与数据流

| 权限 | 用途 |
| --- | --- |
| `agent.tool` | 注册 5 个工具 |
| `agent.intercept` | `before_agent_start` 注入规矩；`tool_call` 拦直接删除 |
| `ui.notify` | 体检超期的系统通知 |
| `process.background` | 每天一次的定时体检检查 |

插件读：项目目录（体积统计）、`~` 下已知缓存目录、EnsoCode userData。写：草稿夹（`draft_dir` 建目录）、回收站、`dataDir/checkup.json`（体检时间）。不联网，不申请 `fs.*` 与 `net.*` 权限。

## 边界

- 不替用户判断哪些文件「没用」：体检只出清单，清理前要用户确认。
- 不是磁盘清理器、不是备份，回收站也可能被手动清空。
- 静态解析命令，绕得过去的写法（脚本文件里删、`bash -c "…"`、`xargs rm`、程序内部删）拦不住。
- 统计体积有上限（单次 4 万个条目、按截止时间截断），超大目录可能只报一部分。扫描全程异步，不占住插件进程。

## 开发验证

```bash
node --test test/diskdiet.test.mjs
node scripts/validate.mjs --base origin/main
```

宿主对事件订阅是白名单制：`enso.events.on(...)` 的每个事件都必须在 `contributes.events` 里声明，多订阅一个会让整包加载失败。
