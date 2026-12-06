# 技能商店

版本 0.1.0。

侧栏页面可以浏览 skills.sh 上的技能，看简介和来源。你确认之后，插件把技能写到 `~/.agents/skills/<name>/`。已经由商店安装的技能会标出来，也可以卸载。EnsoCode 设置里的本机技能管理保持原样，这个插件不接管它。

## 数据来源

目录来自 `https://www.skills.sh/` 和 `https://www.skills.sh/trending`。插件从页面的 RSC 载荷里读出 `source`、`skillId`、`name` 和 `installs`。解析规则来自 [bb](https://github.com/get-bb/bb) 的 `apps/server/src/services/skills/registry-parse.ts`。bb 以 MIT 许可证发布。`source` 含有 `.` 的条目会丢掉，只留下形如 `owner/repo` 的 GitHub 仓库。同一个 id 只保留先出现的那条。

搜索使用 `https://www.skills.sh/api/search?q=<至少两个字符>&limit=100`。这个接口不需要令牌。bb 在没有令牌时只过滤已经取回的目录，所以上面的搜索接口是相对 bb 的补充。搜索失败时，插件改回在目录结果里过滤。

`/api/v1/skills` 需要 Vercel 令牌。插件不调用它。

文件清单来自 `https://api.github.com/repos/<owner>/<repo>/git/trees/HEAD?recursive=1`。文件内容来自 `https://raw.githubusercontent.com/<owner>/<repo>/HEAD/<path>`。定位 `SKILL.md` 时，先找父目录名等于 skillId 的文件。找不到时，再在树里最多取 40 个 `SKILL.md`，用 frontmatter 的 `name` 匹配。仓库目录名可以和 skillId 不同。`vercel-labs/agent-skills` 里的 `skills/react-best-practices/SKILL.md`，frontmatter 的 name 是 `vercel-react-best-practices`。树标记了 `truncated` 又找不到文件时，插件停止并说明原因。

GitHub 文件树缓存在插件数据目录，保留 30 分钟。目录列表保留 10 分钟。插件进程空闲约 5 分钟会退出，所以缓存写在磁盘上。

## 安装目录

EnsoCode 通过 pi 1.6.0 读取 `~/.agents/skills`。

- `node_modules/@earendil-works/pi-coding-agent/dist/core/package-manager.js:2198` 把这个目录记为 `userAgentsSkillsDir`。
- 同文件 `:2239` 把它作为用户技能加入。
- 同文件 `:252` 跳过以 `.` 开头的目录。临时目录是 `~/.agents/skills/.skillstore-tmp-*`。它不会被当成技能，并且和目标目录在同一块磁盘上，`rename` 可以一次完成。
- `src/agent/supervisor.ts:3297` 在 `loadLocalSkills === false` 时传入 `noSkills`。
- `src/renderer/stores/settings/index.ts:214` 里 `loadLocalSkills` 的缺省值是 `true`。设置里关掉「加载本机 skill」之后，会话不会加载这些技能。
- `src/main/services/assetScan/index.ts:124` 也扫描 `~/.agents/skills`。技能设置页能看到商店安装的技能。

项目里的 `<项目>/.agents/skills/<name>` 和 `<项目>/.pi/skills/<name>` 会优先于用户目录中的同名技能。详情页会列出已经存在的这两处路径。

## 安装、覆盖和卸载

点安装之后，页面写出目标路径、文件数、合计大小和来源。再点「确认安装」才会写盘。详情页展示的 `SKILL.md` 也要和文件树里的 blob sha 对上，对不上就不展示，免得看到的和装上的不是同一份。

安装会重新计算文件清单。确认时带上的 tree sha 和每个文件的 sha 如果和这次计算不一致，插件不写盘，并提示上游已更新。每个文件都要符合 git blob 的 sha1，也就是对 `blob <字节数>`、一个 NUL、再加文件字节做 sha1。全部通过之后才写入临时目录，然后 `rename` 成目标目录。覆盖时先把旧目录挪走。新目录就位之后删除旧目录。失败时把旧目录移回去。

`SKILL.md` 的 frontmatter 要同时满足两件事。

- `name` 等于 skillId，并且匹配 `^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`。
- `description` 去掉首尾空白后至少有 1 个字符，并且不超过 1024 个字符。

目标路径按下面的现状处理。

| 现状 | 结果 |
| --- | --- |
| 不存在 | 可以安装 |
| 有来源记录，而且 id 相同，文件和记录一致 | 已安装。重新安装必须在页面上再次确认覆盖 |
| 有来源记录，而且 id 相同，但有文件改过或是后加的 | 拒绝。详情页列出这些文件，商店不覆盖你的改动 |
| 有来源记录，但是 id 不同 | 拒绝。先卸载那个技能 |
| 目录在，但是没有来源记录 | 拒绝。这是你自己的技能，商店不覆盖它 |
| 路径是文件或符号链接 | 拒绝 |

来源记录放在技能目录里的 `.skillstore.json`。里面有 id、source、skillId、repoDir、treeSha、每个文件的 sha，以及 installedAt。

树里只接受普通 blob。mode `120000` 的符号链接和 mode `160000` 的子模块都会拒绝。mode `100755` 的文件装好后带执行位，其余文件不带。相对路径不能包含 `..`，也不能是绝对路径或带反斜杠、冒号，每一段不能以点或空格结尾。两条路径如果只差大小写或 Unicode 写法，在 macOS 和 Windows 上会写到同一个文件，也会拒绝。文件最多 200 个。单个文件不超过 2MB。合计不超过 5MB。超过任一项都会停住并说明原因。

卸载只删除名字通过同一条正则、本身不是符号链接、带有 `.skillstore.json`，并且目录里每个文件都和记录里的 sha 一致的目录。有文件改过或是后加的就拒绝，并说出是哪些文件。页面上的卸载也要再确认一次。

GitHub 返回 403 或 429，并且带有 `x-ratelimit-reset` 时，提示大约多少分钟后再试。

## 权限

| 权限 | 原因 |
| --- | --- |
| `ui.view` | 打开侧栏页面 |
| `net.fetch` | 只访问 `www.skills.sh`、`api.github.com`、`raw.githubusercontent.com` |

写入 `~/.agents/skills` 使用插件进程里的 `node:fs` 和 `os.homedir()`。插件不申请 `fs.read` 或 `fs.write`，那两项只覆盖项目目录。需要 EnsoCode `>=0.2.14`，因为文件下载使用 `responseType: "base64"`。

## 它不做什么

- 不管理 EnsoCode 设置页里原有的本机技能。
- 不运行 `npx skills add`，也不启动别的进程。
- 不调用需要令牌的 `/api/v1/skills`。
- 不把 `SKILL.md` 当成 HTML 渲染。详情里的正文是纯文本。
