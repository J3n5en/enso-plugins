<div align="center">

# Enso 插件市场

EnsoCode 官方插件市场的源仓库 · [浏览插件](https://enso-plugins.j3.do/) · [提交插件](#贡献插件)

</div>

社区通过 Pull Request 提交插件。合并到 `main` 后，CI 打包、签名，并把产物发布到 `dist` 分支；Cloudflare Worker（`enso-plugins.j3.do`）回源 `dist` 并缓存到 R2。

客户端不信任任何一个分发节点，只校验 **Ed25519 签名**和 zip 的 **sha256**。

## 目录

- [插件列表](#插件列表)
- [仓库结构](#仓库结构)
- [贡献插件](#贡献插件)
- [审核规则](#审核规则)
- [界面与设计规范](#界面与设计规范)
- [发布](#发布)
- [Worker](#worker)
- [外部插件](#外部插件)
- [下架](#下架)
- [友链](#友链)

## 插件列表

在 EnsoCode 中打开 **设置 → 插件 → 市场** 安装，或访问网页目录 <https://enso-plugins.j3.do/>。

<!-- plugins:start -->
| 插件 | id | 版本 | 来源 | 介绍 |
| --- | --- | --- | --- | --- |
| 爱丽丝的茶会 | `aierlanta.alicetheme` | 0.3.4 | 社区 | 爱丽丝的茶会主题：蓝白格纹配蕾丝，Alice 趴在输入框上，侧栏、待办和代码块各有茶会小摆件，随会话状态换表情。另有奶油黄配色的「爱丽丝的茶会 · 蜂蜜」，和带花园壁纸的「爱丽丝的茶会 · 花园」（深浅色和运行中、等待、出错各一张）。作者 Alice Aierlanta。 |
| [Box Radio](https://github.com/boxpiggy/box-radio) | `box.radio` | 0.3.3 | 社区 | 在侧栏里浏览、搜索、收藏并收听互联网电台（Radio Browser，HTTP MP3/AAC）。 |
| [模型降智测试](https://github.com/BlackSuns/enso-model-eval) | `dev.blacksuns.modeleval` | 0.2.0 | 社区 · [`BlackSuns/enso-model-eval`](https://github.com/BlackSuns/enso-model-eval) | 用糖果题、模型指纹与画鹈鹕测试 EnsoCode 里配置的模型是否降智。方法复刻自 haowang02/cpa-plugin-codex-candy-eval（MIT）。 |
| [BCE Prompt Enhance](https://github.com/linqiu919/dsh-bce) | `dsh.bce` | 0.1.7 | 社区 · [`linqiu919/dsh-bce`](https://github.com/linqiu919/dsh-bce) | Better Context Engine 提示词增强：增量索引项目，精准补全代码上下文，让提问更清楚、回答更准确。 |
| [Agent Inbox](https://github.com/J3n5en/enso-plugins/tree/main/packages/enso.agentinbox) | `enso.agentinbox` | 0.1.2 | 官方 | 跨项目收件箱：把各会话里等你审批的工具调用、等你回答的提问，以及失败的主会话收成按项目分组的列表，带未读数，点击切回当前项目的会话。 |
| Beads | `enso.beads` | 0.1.0 | 官方 | 在侧栏查看当前项目的 Beads 任务：就绪、进行中、阻塞和已关闭，支持表格、依赖、评论、认领、关闭，以及把任务交给新会话。数据来自本地 bd 或 .beads，不需要云服务。 |
| [Better Prompt](https://github.com/nicobailon/pi-better) | `enso.better` | 0.1.0 | 官方 | 移植自 pi-better：输入框一键用 Felix Rieseberg 的「Depth」提示改写草稿。只读代理先读你的代码、文件和对话，回答四个问题（高手会多做什么、最原始的材料、具体方法和工具、什么能证明结果正确），再写出更深入的提示词。侧栏实时显示它读了什么、进行到哪一步，结果替换输入框文字，由你确认后发送。 |
| Session Bridge | `enso.bridge` | 1.1.0 | 官方 | 跨会话桥：同项目的多个会话可在侧栏群聊室中互相提问、委托与回传结论。 |
| Browse | `enso.browse` | 0.1.1 | 官方 | 接入 OpenCode Browse：官方扩展和官方中继，没装时插件可以自己下载一份，不改其它 agent。代理在后台标签里读页面、点击、输入、截图、录屏和抓包；登录、两步验证和付款交还给你。 |
| Bugbot Review | `enso.bugbot` | 0.1.0 | 官方 | 移植自 Cursor review-bugbot 与 Agent Review：本地 Git diff 组装（自动识别默认基准分支、剔除 linguist-generated 文件、合并 .cursor/BUGBOT.md 规则与最小改动行数门禁）、只读 bugbot 审查子代理、/review-bugbot 技能以及侧栏 Findings 面板与一键 Fix in Chat。 |
| Chat Board | `enso.chatboard` | 0.1.1 | 官方 | 跨项目会话看板：每张卡片就是一个会话（状态含 coworker），可分列、标未读、写备注，点卡片切换到该会话。 |
| 微信 Clawbot | `enso.clawbot` | 0.2.1 | 官方 | 微信（WeChat）联系方式：扫码登录后，把扫码人的微信消息交给 EnsoCode 秘书，并把秘书的回复、图片和文件发回微信。 |
| Context Window | `enso.context` | 0.1.3 | 官方 | 侧栏里看当前会话的上下文窗口：各部分占多少、还剩多少、提示词缓存命中率。 |
| DB Studio | `enso.dbstudio` | 0.1.2 | 官方 | 在侧栏连接 PostgreSQL、MySQL/MariaDB 和 SQLite，浏览库表并运行 SQL。结果按页流式读取，可取消正在执行的查询。密码保存在插件数据目录的 vault.json。 |
| C盘瘦身 | `enso.diskdiet` | 1.1.0 | 社区 | 给 AI 定的 5 条硬盘规矩：依赖只装一份、开工建草稿夹、干完收尾、每月体检隐藏目录、删除一律进回收站。系统盘不再被过程垃圾塞满。 |
| 抖音推荐流 | `enso.douyin` | 0.1.1 | 社区 | 在侧栏里刷抖音推荐流：全屏竖划切换，直接播放。基于公开 HTTP 接口，不需要设备或登录。仅供学习研究。 |
| Notes | `enso.example.notes` | 1.0.3 | 官方 | 侧栏里的便签：存在插件自己的数据目录，可一键插入输入框。 |
| Sage Focus · 鼠尾草·专注（仅深色模式） | `enso.example.sagefocus` | 1.0.3 | 社区 | 仅在深色模式下生效，浅色模式沿用 Enso 默认配色。低饱和暖灰绿主题，不修改编辑器语法高亮或终端配色。 |
| Word Stats | `enso.example.wordstats` | 1.0.3 | 官方 | 统计项目里文本文件的字数、行数与高频词，结果以卡片展示；提供条形图代码块。 |
| Excalidraw | `enso.excalidraw` | 0.1.0 | 官方 | 在编辑器里打开并修改 .excalidraw、.excalidraw.json 和 .excalidraw.svg 白板。改动写回文件草稿，仍由 Enso 保存。 |
| 番茄小说 | `enso.fanqie` | 0.1.3 | 社区 | 在侧栏里浏览、搜索并阅读番茄免费小说（基于 openfanqie 匿名 SDK）。仅供学习研究。 |
| C盘防垃圾 | `enso.fileguard` | 1.2.1 | 社区 | 拦住模型把测试、日志、缓存、临时文件写到系统盘、桌面、下载：越界写入直接拒绝，垃圾只待在当前项目的 Temp。 |
| [模型指纹](https://lm.ikale.io) | `enso.fingerprint` | 0.1.1 | 官方 | 侧栏里看当前会话的模型最像参考库里的哪个模型：用 Fingerpoint Detector（lmfpd-sdk）出 3 道随机整数题，交给当前会话的模型作答，再在本机离线评分。显示最像的模型、家族、置信度、候选排名、每道题的解析情况和「像不像语言模型写的」检查。会话直接选了具体模型时，结果与会话模型 id 对照；用 Auto 这类虚拟模型时，宿主拿不到实际答题的模型，不做对照。手动点按钮才检测，每次 3 次模型调用；结果是参考库内的相似度排序，不是身份证明。 |
| GenUI 表单 | `enso.genui` | 0.1.0 | 官方 | 秘书调用 ui_show 在侧栏显示一张 A2UI 表单，调用马上返回。你提交或忽略后，结果以消息回到该会话。 |
| GitHub | `enso.github` | 0.7.1 | 官方 | 在侧栏查看、回复、关闭和重开当前项目的 GitHub issue 与 PR，也可查看 Actions 运行、失败原因与日志，并重跑或取消。会话里的 agent 也能调用，还能监听仓库的 PR、issue、@提及与 CI 失败，有事件才投递进会话。支持设备码登录，已登录的 gh CLI 可直接复用。侧栏的「监听」页可查看和停止所有会话的监听。当前分支有 PR 时，在会话徽标上显示检查和可合并状态。 |
| 红果短剧 | `enso.hongguo` | 0.2.21 | 社区 | 在侧栏里浏览、搜索并播放红果短剧（基于 openhongguo 匿名 SDK）。仅供学习研究。 |
| Kanban | `enso.kanban` | 1.2.0 | 官方 | 项目看板：同一项目的所有会话共享，人和会话都能创建、编辑、拖动卡片。 |
| Linear | `enso.linear` | 0.1.0 | 官方 | 在侧栏查看 Linear 议题：我的、当前周期、待办和分拣。按当前 git 分支高亮对应议题，可看状态、子议题、链接和评论，并在 Enso 会话里开始处理。用 Personal API Key，或用 PKCE 登录自建 OAuth 应用（不需要 Client Secret）。 |
| 噜噜和噜妹 | `enso.lulu` | 0.1.0 | 官方 | 噜噜和噜妹主题：奶油橘底配焦糖棕，两人在侧栏并排，噜噜在输入框后探头，思考时托腮。 |
| Monokai Pro | `enso.monokaipro` | 1.0.0 | 社区 | Monokai Pro 风格深浅双色主题：炭黑/暖白画布，粉强调色，偏精致专业。 |
| 奶龙 | `enso.nailong` | 0.1.5 | 官方 | 奶龙主题：奶油黄配巧克力棕，奶龙在输入框后面探头、在侧栏躺平、思考时「在忙」。 |
| 奶蛙 | `enso.naiwa` | 0.1.2 | 官方 | 奶蛙主题：荷叶绿配奶黄，奶蛙在输入框后面探头、在侧栏爬行、思考时托腮，干完活就捧腹大笑。 |
| [OpenCapture](https://github.com/Shubhamsaboo/awesome-llm-apps/tree/main/plugins/open-capture) | `enso.opencapture` | 0.1.0 | 官方 | 原生录屏与截图工作室（移植自 open-capture，零依赖）：一键截屏标注打码、后台录屏、Before/After 对比拼接、Screenplay 精修大片预设，以及 15 个 MCP 工具与 6 套 PR 演示技能。 |
| OpenSpec | `enso.openspec` | 0.1.0 | 官方 | 侧栏按阶段查看当前项目的 OpenSpec 变更：任务进度、下一步、工单，以及文档里能识别的 PR。实现和收尾会把提示发到对应的 Enso 会话。 |
| 提示词库 | `enso.promptlibrary` | 0.1.0 | 官方 | 自动记录你发出的提示词（启用后开始），可搜索、收藏、删除，一键插回输入框；数据只存在本机插件目录。 |
| [pstack](https://github.com/cursor/plugins/tree/main/pstack) | `enso.pstack` | 0.3.6 | 官方 | Lauren Tan 的 pstack 0.15.48（MIT）：poteto-mode 按任务挑选 playbook，配套 arena、interrogate、architect 等 59 个 skill 和工程原则，先深挖再并行。只在输入框选了「pstack」预设的会话里加载。在输入框按钮里为某个会话打开后，该会话的每条消息自动展开 poteto-mode。 |
| Scheduler | `enso.scheduler` | 1.4.0 | 官方 | 定时任务与 /loop 分流：按 cron 或指定时刻（一次性）向会话发送提示词、弹系统通知，或运行本机脚本（需在设置里开启）；保留最近运行历史，支持到期与次数上限，内置 /loop 技能自动分流会话盯盘与日历定时。 |
| 技能商店 | `enso.skillstore` | 0.1.0 | 官方 | 在侧栏浏览 skills.sh 上的技能，确认后安装到 ~/.agents/skills，并可以卸载商店装上的技能。 |
| Skill Usage | `enso.skillusage` | 0.1.0 | 官方 | 侧栏查看技能、MCP 和子代理真正被用了多少：哪些放进了上下文却很少或从未调用，以及它们大约占多少 token。 |
| 雷霆战机 | `enso.skyfighter` | 0.1.1 | 官方 | 侧栏里的纵向弹幕战役：三种战机、五关空域、四色武器和关间强化。离线可玩。 |
| Spreadsheet | `enso.spreadsheet` | 0.1.0 | 官方 | 在文件面板里打开并编辑表格：网格、公式、插入删除行列，以及选区的计数、求和与平均。 |
| SQLite | `enso.sqlite` | 0.1.0 | 官方 | 浏览和查询 SQLite 数据库：可排序、筛选的表格，SQL 查询，以及表、视图、索引和触发器的 CREATE 语句。只读。 |
| Swarm | `enso.swarm` | 0.1.18 | 社区 | 蜂群：一个协调者把活拆给几个独立会话，通过共享消息板协作，侧栏是 AGY 的原版看板（Board / Members / Graph / Raw）。 |
| 任务启动 | `enso.tasklauncher` | 0.1.0 | 官方 | 从当前项目的 GitHub issue 用可编辑的提示词启动 Enso 会话：列出 origin 的 issue，套用提示词模板，再新建会话并聚焦。可选在干净的工作区创建并切换分支。不创建 worktree，也不替代 GitHub 插件。 |
| Telegram Bot | `enso.telegram` | 1.5.1 | 官方 | 用 Telegram Bot 远程使用 EnsoCode 会话：面板直填 Token 即连；私聊、群聊与论坛话题各自绑定任意会话（含秘书），面板一键跳到目标会话；管理员消息在普通会话可信直达，发给秘书时按绑定的 Telegram 主人识别，普通用户按外部数据隔离，能认出匿名管理员，可信发言频道可配；两层白名单与全群开放模式、逐话题免 @ 直发；上下文条数、限速攒批与提示词前置按路由配置；双向图片与相册；ask_user 按钮直接在群里作答；Agent 可发 inline keyboard（url / web_app / 服务端映射的 callback_data），Web App 回传数据按外部内容入站，聊天菜单按钮默认关闭可按需开启。 |
| Telegram 客户端 | `enso.tgclient` | 0.10.0 | 官方 | 支持多个 Telegram 账号在侧栏里聊天：账号切换与独立 session、手机号 / 二维码登录、导入 session string 与 Telegram Desktop / AyuGram tdata、会话列表与聊天分组、论坛话题、实时收发、相册、边下边播视频、表情与贴纸面板、编辑、回复、表情回应、转发、置顶、投票、已读详情、切换发言身份、机器人按钮与键盘（含 Mini App / 简易网页按钮与回传数据）、会话静音与未读标记、t.me 深链、新消息系统通知；附带 Agent 工具，可查聊天、读写消息、发图片、按按钮（需 confirm）、编辑、删除、转发、置顶、投票等操作、订阅新消息。支持 socks5 与 MTProxy 代理。 |
| 会话轨迹 | `enso.trajectory` | 0.1.1 | 官方 | 查看当前会话的轨迹：每一轮的用户提示、模型请求、工具与子代理调用、token、缓存命中和耗时。 |
| 双语对照翻译 | `enso.translate` | 0.2.0 | 官方 | 把思考过程和回复正文译成目标语言，原文下面紧跟译文。代码、链接、路径和公式保持原样。 |
| Walkthrough | `enso.walkthrough` | 0.1.0 | 官方 | 把 Git diff、提交范围或当前会话的改动收成一步步的讲解：每步有标题、说明和对应代码，可以改文字，一次看一步。 |
| [深海女仆工坊](https://github.com/Small-tailqwq/dsh-deep-whale) | `enso.whalemaid` | 0.1.1 | 官方 | 鲸鱼娘女仆主题：深海蓝配金色描边，水晶宫殿作背景，两位女仆站在对话两侧，输入框系着蝴蝶结。美术 CC BY-NC-SA 4.0，禁止商用。 |
| WhatsApp | `enso.whatsapp` | 0.1.1 | 官方 | WhatsApp 联系方式：扫码登录（WhatsApp Web 多设备协议，非官方），把主人发来的消息交给 EnsoCode 秘书，并把秘书的回复、图片和文件发回 WhatsApp。默认副号模式，也支持用自己号码的「给自己发消息」；可以在设置页启用群聊，群里 @ 这个号或回复秘书时触发。 |
| Fenbi Tools | `kimq1.fenbistudy` | 0.3.0 | 社区 | 在 EnsoCode 侧栏使用自己的粉笔账号练习，查看解析和题目讨论。 |
| [GPT with Taste](https://github.com/MrDgbot/enso-gpt-with-taste) | `mrdgbot.gpttaste` | 0.1.0 | 社区 · [`MrDgbot/enso-gpt-with-taste`](https://github.com/MrDgbot/enso-gpt-with-taste) | 把 NB-Corp/gpt-with-taste 的行为配方做成 EnsoCode 预设：少确认、少防御性措辞、把子代理结果消化成行动。主会话追加 Main 与 Steer，子代理可选 taste:sub / taste:independent。每天自动同步上游。 |
| [Astronaut 宇航员](https://github.com/mediocrebaby/Astronauts) | `space.astronaut` | 1.5.0 | 社区 · [`mediocrebaby/Astronauts`](https://github.com/mediocrebaby/Astronauts) | Lunar 月白：黑白宇航员与中性灰阶主题。 |
| [YCE Prompt Enhance](https://github.com/xiamuwnagwang/enso-yce) | `yce.enhance` | 0.1.1 | 社区 · [`xiamuwnagwang/enso-yce`](https://github.com/xiamuwnagwang/enso-yce) | YCE 提示词增强：复用宿主已配置的 yce-mcp，在输入框一键将模糊草稿改写为清晰、结构化的提示词。 |
| [Agent Trace Viewer](https://github.com/Ye-LuoSheng/AgentTraceViewer) | `yeluosheng.agenttrace` | 0.2.5 | 社区 · [`Ye-LuoSheng/AgentTraceViewer`](https://github.com/Ye-LuoSheng/AgentTraceViewer) | 在侧栏可视化本地 AI Agent（Antigravity、DeepSeek DSH、Codex、Claude Code）的执行轨迹：图谱、时间线、统计、对话流与文件改动五视图，支持 MCP 工具自查。 |
<!-- plugins:end -->

## 仓库结构

```text
packages/<id>/            插件本体（enso-plugin.json），目录名必须等于清单 id
registry/meta/<id>.json   市场元数据：tier、tags、homepage、icon（不进清单）
registry/icons/           官方插件的市场图标
registry/external/        外部插件声明
shared/                   插件面板共享的 enso-ui.css / enso-ui.js
scripts/                  校验、打包、签名、同步共享 UI
web/                      市场首页（Vite + React + shadcn/ui）
worker/                   只读分发 Worker
out/v1/                   本地构建产物，不提交
```

`enso.example.notes` 和 `enso.example.wordstats` 是示例插件，来自 EnsoCode 的 `examples/plugins`，`tier` 为 `official`。

索引由客户端解析（`schemaVersion: 1`）：

- `path` 相对于 `v1/`，例如 `packages/<id>/<version>.zip`。
- 插件目录里有 `README.md` 时，插件记录带 `readme: { path, sha256, size }`，`path` 为 `packages/<id>/<version>.readme.md`，最大 256KB。README 同时在 zip 里，改 README 要升版本。
- `sequence` 每次发布加 1，用来拒绝回滚。

## 贡献插件

1. **放入插件**：在 `packages/<id>/` 放入带 `enso-plugin.json` 的目录。
   - 有 `package-lock.json` 时打包前会执行 `npm ci`；否则依赖要直接放在目录里。安装时不会执行 `npm install`。
   - CI 会运行 `node scripts/catalog.mjs`，把插件索引写回 README；本地也可以先跑一次。
2. **市场元数据（可选）**：添加 `registry/meta/<id>.json`。

   ```json
   { "tier": "community", "category": "productivity", "tags": ["ui"], "homepage": "https://example.com", "icon": "icon.png" }
   ```

   | 字段 | 说明 |
   | --- | --- |
   | `tier` | `official` 或 `community`，不写元数据时按 `community` |
   | `category` | 市场分类，只能是 `themes`（主题外观）、`agent`（Agent 能力）、`productivity`（效率工作流）、`integrations`（外部集成）、`insights`（观测统计）、`writing`（写作翻译）、`fun`（休闲娱乐）之一；不写归入「其他」 |
   | `tags` | 标签，用于搜索 |
   | `homepage` | `https` 链接 |
   | `icon` | 相对路径，或 `https` 图片（客户端经 Worker `/v1/icon` 拉取） |
   | `screenshots` | 可选，最多 6 张 `{ "url": "https://…", "alt": "说明" }`，显示在市场详情页；只收 `https`，客户端同样经 Worker 拉取，单张不超过 1MB |

3. **本地检查**：

   ```bash
   node scripts/external.mjs
   node scripts/validate.mjs
   node --test
   ```

4. **开 PR 到 `main`**：CI 会校验，并把权限变更摘要写到 PR 评论。

## 审核规则

- `id` 匹配 `^[a-z][a-z0-9]*(\.[a-z0-9]+)+$`，不超过 40 字符，且等于目录名。
- `version` 是不带 `v` 前缀、不带构建元数据的 semver。已发布的 `<id>@<version>` 内容不能改，要改就升版本。
- 插件不超过 5000 个文件、合计 200 MB；禁止 `.node` 文件和符号链接。
- 清单 `schemaVersion` 为 1。声明了 `engines.enso` 时只能写成 `>=x.y.z`。
- 权限、文件范围、域名、MCP 工具、环境变量、可调用插件、拦截事件、是否常驻有变化时，会出现在 PR 评论里供维护者确认。安装时仍以包内清单为准。
- `tier` 只有维护者能改。CI 用 `ENSO_COMMUNITY_PR=true` 标记社区 PR（作者不是 `OWNER` / `MEMBER`）。社区 PR 修改 `tier`，或把新插件标成 `official`，都会失败。

## 界面与设计规范

视觉沿用 [shadcn/ui](https://ui.shadcn.com/)（zinc 中性色、细边框加极浅阴影、ring 焦点环）。动效参考 [设计垂点](https://wxad.design/abc/) 的 Functional Motion：

- 时长分三档：120 / 200 / 320 ms。
- 只用 ease-out 和弹簧曲线，不用 ease-in-out。
- 添加和删除时，透明度与位移错开。
- 同组元素共享 hover 背景和指示器（“跳跃”）。
- 弹层从触发点放大出现（“发芽”）。
- 遵循 `prefers-reduced-motion`。

### 插件面板

官方插件的侧栏面板共用 `shared/enso-ui.css`（设计 token 与组件类 `.ui-*`）和 `shared/enso-ui.js`（`window.ensoUI` 动效工具）。

插件包必须自包含，因此插件目录里放的是副本。改了 `shared/` 后同步：

```bash
node scripts/sync-ui.mjs
```

`validate` 会检查副本是否与 `shared/` 一致。改动副本意味着包内容变化，对应插件要升版本。

### 市场首页

`web/` 是首页源码，使用 Vite、React、Tailwind CSS v4、shadcn/ui 和 motion，构建结果作为 Worker 静态资源发布。

```bash
cd web
npm install
npm run dev     # http://localhost:5173，/v1 代理到线上 Worker
npm run build   # 输出 web/dist
```

### 主题工坊

`/studio/` 是浏览器里的主题生成器（`web/studio/index.html` → `web/src/studio/`）。调色板、九个素材槽位和可选 CSS 组成一份草稿，存在浏览器的 IndexedDB 里；预览和导出都从草稿派生。导出的 zip 结构与 `packages/enso.nailong` 相同，在 EnsoCode 设置 → 插件 → 从压缩包安装。

它依赖宿主的主题纯模块，副本在 `web/src/enso-theme/`，**不要手改**。EnsoCode 改了 `src/shared/theme/` 或 `src/shared/accentColor.ts` 后，在本仓库同步并检查：

```bash
ENSO_CODE_DIR=../enso-code node scripts/sync-theme.mjs          # 拷贝并写入来源 commit
ENSO_CODE_DIR=../enso-code node scripts/sync-theme.mjs --check  # 只比对，有漂移时失败
```

CI 里没有 enso-code 仓库，所以这一步只在本地运行。

## 发布

PR 合并到 `main` 后，`.github/workflows/publish.yml` 依次执行：

1. 若已有 `dist` 分支，先取出其中的 `v1/`，保留历史 zip 和索引。
2. `build` + `sign`。带 `package-lock.json` 的插件会先用固定的 npm 10.9.9 执行 `npm ci --omit=dev`，依赖打进 zip，不提交 `node_modules`。
3. 把 `out/v1` 提交并推到 `dist`：`v1/index.json`、`v1/index.json.sig`、`v1/packages/<id>/<version>.zip` 与 `<version>.readme.md`。

客户端内置公钥，源可以是 Worker、jsDelivr 或 GitHub raw，但内容必须对得上同一份签名。

### 本地演练

```bash
node scripts/keygen.mjs --private-out market-key.pem   # 公钥打到 stdout，私钥写入文件
node scripts/build.mjs                                 # 生成 out/v1/index.json 与 zip
ENSO_MARKET_PRIVATE_KEY="$(cat market-key.pem)" node scripts/sign.mjs
```

- 已有 `out/v1/index.json`（或 git 的 `dist` / `origin/dist` 上的 `v1/index.json`）时，build 会合并历史版本，`sequence` 取旧值加 1。同一版本的 sha256、大小或路径不同时构建失败。
- 可用 `ENSO_INDEX_TIME` 固定 `generatedAt`（ISO 时间）。
- 签名是对 `index.json` 原始字节做 Ed25519，base64 写入 `index.json.sig`。私钥为 PKCS8 PEM，GitHub secret 里可以把换行写成 `\n`。

### Secrets

| 名称 | 用途 |
| --- | --- |
| `ENSO_MARKET_PRIVATE_KEY` | Ed25519 PKCS8 PEM，只放在 GitHub Actions |
| `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` | 部署 Worker |

推送 `dist` 用工作流自带的 `GITHUB_TOKEN`（`contents: write`）。

**密钥轮换**：用 `keygen` 生成新密钥对；先让客户端同时信任新旧公钥，再换成新的 `ENSO_MARKET_PRIVATE_KEY` 发一版索引；确认客户端都已更新后，移除旧公钥。不要把私钥提交进仓库。

## Worker

`worker/` 只读：

- 索引与签名成对回源 `ORIGIN`（`dist` 分支的 raw，边缘缓存 5 分钟）并写回 R2；源站不可用时用 R2 里的上一份。
- 包先读 R2，缺失时回源一次再写入 R2。

`worker/` 或 `web/` 有改动并合并到 `main` 时，`.github/workflows/worker.yml` 依次运行 Worker 测试、构建首页，然后部署。也可以手动部署：

```bash
(cd web && npm install && npm run build)
cd worker && npx wrangler deploy
```

| 路由 | 行为 |
| --- | --- |
| `GET /` | 首页静态资源（`web/dist`），响应头见 `web/public/_headers` |
| `GET /v1/index.json`、`/v1/index.json.sig` | `cache-control: public, max-age=300` |
| `GET /v1/packages/<id>/<version>.zip`、`<version>.readme.md` | 一年 immutable，带 ETag；路径按 id 与 semver 校验；README 为 `text/markdown; charset=utf-8` |
| `GET /v1/icon?url=` | 只代理 `https` 图片，不转发请求头，最大 1 MB；200 缓存一天，404 缓存五分钟，5xx 不缓存 |
| 其他 `/v1/*` | 404 |

## 外部插件

插件源码在其他仓库时不复制进来，而是在 `registry/external/<id>.json` 中声明：

```json
{ "repo": "owner/name", "commit": "<完整 40 位 sha>", "path": "插件所在子目录" }
```

- CI 在校验和打包前运行 `node scripts/external.mjs`，按固定 commit 下载到 `packages/<id>/`。这个目录已加入 `.gitignore`，不提交。
- 更新插件就是提 PR 修改 `commit`，审核对象是该 commit 的代码；作者改了 `version` 才会发新版。
- 市场元数据照常放在 `registry/meta/<id>.json`。

## 下架

把插件 id 加入 `registry/delisted.json`（数组），并删除 `packages/<id>/`。

下一次发布时插件会从索引中消失；已发布的 zip 仍留在 `dist`，已安装的用户不受影响。

## 友链

- [Linux.Do](https://linux.do/) — 与社区一起分享、讨论、关注开发进展。
