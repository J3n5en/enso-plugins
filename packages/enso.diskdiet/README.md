# C盘瘦身

把「给 AI 定的 5 条硬盘规矩」变成插件：依赖只装一份、开工先建草稿夹、干完活收尾、每月体检隐藏目录、删除一律进回收站。系统盘不再被过程垃圾塞满。

和 [C盘防垃圾](../enso.fileguard) 是前后手：那个在**写之前**拦住越界写入，这个管**写之后**的生命周期与删除安全。两个一起开效果最好，只装一个也能用。

## 5 条规矩 → 插件能力

| 规矩 | 落地方式 |
| --- | --- |
| 1. 工具包只装一份 | `deps` 工具列出共享缓存（npm / pnpm / pip / uv / HF / cargo / go / gradle）的位置与体积，找出项目内重复的 `node_modules` 与虚拟环境，给出共用方案 |
| 2. 干完活必须验收收尾 | `sweep` 工具列出过程文件（草稿夹、白名单缓存、散落日志），`apply=true` 才移入回收站 |
| 3. 开工前先建草稿文件夹 | `draft_dir` 工具取/建 `<project>/Temp/draft`，规则里写死过程文件只往这里丢 |
| 4. 每月给隐藏文件夹体检 | `health` 工具出按体积排序的清单（只读，交人工确认）；每天一次的定时任务在超期时发系统通知 |
| 5. 删除一律先进回收站 | `tool_call` 拦截 `rm` / `del` / `Remove-Item` / `git clean` / `find -delete` / `shred`，改用 `trash` 工具 |

工具在模型侧的名字带宿主前缀：`plugin_enso-diskdiet__trash` 等。

## 回收站怎么落

| 平台 | 实现 |
| --- | --- |
| Windows | `Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile/DeleteDirectory(..., SendToRecycleBin)`，走系统回收站 |
| macOS | 移入 `~/.Trash` |
| Linux | 先 `gio trash`，失败则写 `$XDG_DATA_HOME/Trash/{files,info}`（带 `.trashinfo`，桌面环境能还原） |
| 都失败 | 移入插件兜底目录（缺省 `<userData>/trash/<时间戳>/`），绝不永久删除 |

`trash` 工具拒绝盘符根、文件系统根和用户主目录，一次最多 200 项，支持 `dryRun`。

## 拦截范围

- 只看 `bash` / `powershell` 命令里的删除动作，静态解析，不执行命令。
- 认得：`rm`、`unlink`、`rmdir`、`rd`、`del`、`erase`、`Remove-Item` / `ri`、`shred`、`srm`、`git clean -f`、`find … -delete`。
- 放过：`gio trash`、`trash-put`、`git clean -n`（干跑）等本来就安全的命令。
- 草稿夹（`<project>/Temp`）里的删除放行；目标是变量或通配符（无法静态确认）时拦下。
- 被拒后不要原样重试：改用 `trash` 工具，或让用户把路径加进「允许直接删除的目录」。

## 配置

| 键 | 类型 | 缺省 | 用途 |
| --- | --- | --- | --- |
| `guardDelete` | boolean | `true` | 拦直接删除，改走回收站 |
| `deleteAllowTemp` | boolean | `true` | 草稿夹内允许直接删 |
| `deleteAllowRoots` | string | 空 | 允许直接删除的绝对路径，每行一个 |
| `draftDir` | string | `Temp/draft` | 草稿夹（项目内相对路径） |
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
- 静态解析命令，绕得过去的写法（脚本文件里删、程序内部删）拦不住。
- 统计体积有上限（单次 4 万个条目、按截止时间截断），超大目录可能只报一部分。

## 开发验证

```bash
node --test test/diskdiet.test.mjs
node scripts/validate.mjs
```

宿主对事件订阅是白名单制：`enso.events.on(...)` 的每个事件都必须在 `contributes.events` 里声明，多订阅一个会让整包加载失败。
