# Telegram 客户端

在 EnsoCode 侧栏里登录自己的 Telegram 账号（MTProto，基于 [GramJS](https://github.com/gram-js/gramjs)），像官方客户端一样聊天。支持多个账号同时在后台在线与切换，每个账号有独立的连接、状态、缓存和订阅。

需要 EnsoCode 0.3.14 及以上。

## 使用

1. 打开侧栏「Telegram」，选择登录方式：填入带区号的手机号获取验证码；用手机 Telegram 扫描一次性二维码（过期自动刷新，也可手动刷新、取消或改用手机号登录）；粘贴 GramJS / Telethon 的 StringSession 导入；或填写本机 Telegram Desktop / AyuGram 的 tdata 目录（可填本地密码）导入。开了两步验证的在验证码或扫码后输入云密码。验证码页会显示发送方式（Telegram App、短信、语音电话、闪信、邮件等），支持「重新发送验证码」和「改用短信验证码」（`forceSMS`）；登录页的手机号表单也新增了「改用短信验证码」勾选（`forceSMS`）。
2. 侧栏顶部头像改为账号菜单：查看账号列表与异常状态、添加账号、管理账号、退出当前账号、从本机移除账号。添加账号时旧账号保持在线，登录成功后自动切换到新账号。
3. 国内网络在 设置 → 插件 → Telegram 客户端 填写代理：`socks5://127.0.0.1:7890` 或 MTProxy 链接。

登录信息只保存在插件数据目录（`accounts.json`，包含 `activeAccountId` 与每个账号的 session）；旧版本的 `account.json` 会在启动时自动迁移。卸载插件即删除。插件常驻运行，侧栏关着也能收到新消息通知（通知标题带账号名）。

「退出当前账号」会调用 Telegram `auth.LogOut` 并清掉该账号的 session、缓存与 watcher 认领；「从本机移除」只删除本地 session 和缓存，**Telegram 服务端会话仍然有效**，如需注销请到官方客户端退出该设备。删除当前活动账号后会自动切到下一个账号，没有剩余账号时回到登录页。后台账号登录失效只会把该账号标记为 `authRequired`，不影响其他账号。

## 功能

- 会话列表：置顶、未读数、@ 提醒、静音、在线状态、搜索
- 多账号：每个账号独立的 client/state/retry/caches，启动时活动账号立即连接、有 watcher 的非活动账号后台错峰连接、其余按需连接；切换账号不注销旧账号，清理侧栏当前聊天/话题并隔离本地缓存（`tg:cache:<accountId>:*`、草稿按账号隔离）
- 聊天分组：同步手机端建好的分组（文件夹），顶部标签切换，带未读数，另有「已归档」
- 会话列表滚动到底部自动加载更多
- 右键消息：快捷表情回应、回复、复制文字、编辑、删除、转发、置顶、复制链接、查看投票并投票；自己发的消息可看谁已读及已读时间（私聊、100 人以内的群、7 天内）
- 右键会话列表：静音 / 取消静音、置顶 / 取消置顶、标为未读
- 视频边下边播（50MB 以内；少数索引在文件末尾的视频要下完才能播）
- 相册：收到的多图合成一组显示，大图里左右切换；选多张图片或视频发送时自动合成相册
- 话题（论坛群）：先显示话题列表（置顶、未读、已关闭），点进话题收发消息；聊天顶部有话题标签栏随时切换，「全部」把所有话题的消息合在一起看；各话题草稿分开
- 群里切换发言身份：以个人或自己管理的频道身份发言
- 聊天：实时收发、回复、编辑（↑ 键编辑上一条）、删除自己的消息、表情回应、富文本、链接预览、已读回执、上滑加载历史
- 表情与贴纸面板：常用表情、已安装贴纸包、最近与收藏的贴纸
- 机器人：内联按钮（回调、链接、Mini App / 简易网页、切换内联、复制）、回复键盘、空聊天一键「开始」。回复键盘同时返回结构化按钮（普通文本、链接、Mini App、简易网页）；Mini App 与简易网页按钮会明确标识，点击时通过 `messages.RequestWebView` / `messages.RequestSimpleWebView` 取带签名 `#tgWebAppData=` 的完整 URL 后在系统浏览器打开，普通链接按钮直接交给系统浏览器，不做内嵌 WebView；Mini App 回传的 text/data 作为不可信外部内容展示
- 深链：`open` 解析 `t.me` / `tg://` 的 resolve、openmessage、join、startapp 与 `t.me/c/...`；`startapp` 调 `messages.RequestAppWebView` 取 URL 后用系统浏览器打开。入群深链（`t.me/+hash`、`t.me/joinchat/...`、`tg://join?invite=...`）第一次只返回群名/人数并弹确认，用户点「确认加入」后才带 `confirm: true` 真正入群；已经在群里时直接返回，不再提示
- 媒体：图片、贴纸、动图、语音、视频（≤50MB 侧栏内播放）、文件下载到「下载」文件夹
- 发送图片和文件（≤20MB），支持粘贴图片
- Agent 工具：所有 `tg_*` 都增加可选 `account` 参数（默认活动账号；可填账号 id、标签/姓名、手机号或 @username，解析失败会列出可用账号）；`tg_list_accounts` 列出账号 id、名称、手机号、@username、活动标记与登录失效状态；省略 `chat` 时只在活动账号生效，显式指定非活动账号必须提供 `chat`。`tg_current_chat` 获取侧栏当前打开的对话和最近消息、`tg_list_chats` 列出聊天、`tg_search_chats` 搜索聊天/联系人/公开群和频道、`tg_list_topics` 列出论坛群的话题、`tg_get_messages` 查看聊天记录（含消息按钮 kb/rk 信息）、`tg_search_messages` 搜索消息（单个聊天或全部）、`tg_send_message` 以本人身份发消息、`tg_send_media` 以本人身份发本地图片（单张或相册）、`tg_mark_read` 标为已读、`tg_press_button` 按消息按钮（回调按钮需 `confirm: true`；url 按钮直接打开系统浏览器；web_app / simple_web_view 按钮按入口类型调用 `RequestWebView` / `RequestSimpleWebView` 取签名 URL 后打开，返回是否已打开、类型、URL 与失败原因）、`tg_miniapp_entries` 提取聊天里的 Main Mini App、bot 菜单按钮（`users.GetFullUser` / `bots.GetBotMenuButton`）和最近消息的内联/回复键盘按钮入口、`tg_open_miniapp` 打开 bot 菜单按钮（`RequestWebView` 带 `fromBotMenu`）或 Main Mini App（`RequestMainWebView`）、`tg_edit_message` 编辑自己的消息、`tg_delete_message` 删除自己的消息（需 confirm）、`tg_react` 表情回应、`tg_forward_message` 转发消息（需 confirm）、`tg_pin_message` 置顶/取消置顶（需 confirm）、`tg_wait_messages` 等新消息（长轮询，带 cursor 不漏消息）、`tg_watch` / `tg_unwatch` 订阅新消息（`tg_watch` 绑定所选账号，投递文本带账号标签；攒几秒投递到会话并自动开始新一轮；`keywords` 只投递含关键词或 @我、回复我的消息，`tg_wait_messages` 同样支持；`topic` 只订阅论坛群里的一个话题，id 来自 `tg_list_topics`，General 为 1，必须同时指定这一个聊天；多群订阅时改用 `chats: ["群A", { chat: "群B", topic: 55 }]` 把话题约束绑到单个群上，没写 topic 的群收该群全部话题；不填则该聊天的每个话题都投递；需在插件设置里打开「允许向任意运行中的会话发送消息」；侧栏顶部的眼睛图标列出所有订阅，可查看投递情况并取消）；聊天可用 id、@用户名或名称指定，不填则用侧栏当前打开的对话（论坛群里还会沿用当前话题），需先在侧栏登录；回调按钮、删除、转发、置顶/取消置顶必须显式传 `confirm: true`（回调按钮缺 confirm 时只返回按钮文案和类型，便于人判断这会不会触发付款、入群、授权）；编辑和删除只允许自己发的消息
- 订阅只在 `tg_unwatch` 或取消订阅时结束：投递失败（会话没在跑、没开跨会话授权、限流）不会删除订阅，消息留在队列里按 5 秒 → 5 分钟指数退避重试，连续失败 5 次才弹一次系统通知，侧栏订阅列表里能看到最后的失败原因
- 投递细节：处理期间在该聊天显示「正在输入」（每 4 秒刷新，发出回复、会话回合结束或满 90 秒即停）；@我或回复我的消息跳过安静期立即投递，队列里攒着的普通消息并进同一批只投一次；自己发出去的消息同样会投递（手机上手打也算），只有本插件自己发出的消息会被跳过，避免回复把自己再唤醒一次；图片会随消息一起转达，最多 4 张，几张同时下载、共用 45 秒时限（盖过 GramJS 在文件所在 DC 连接卡住时 30 秒后的重连重发），超时的在正文标注「下载失败未转达」
- `tg_watch` 投递附带结构化 `sender`（`channel` 为 `telegram`，另有 `chatId`、`userId`、`displayName`），供宿主判断是不是 owner，以及外部投递的边界。防抖批里混有多个发送者时按发送者拆开投递。频道和匿名身份不填 `userId`
- 投递节奏可调：`debounceSec`（安静期，默认 3 秒，最长 1 小时，连发的几条合成一批）和 `minIntervalSec`（两次投递的最小间隔，默认 0 不限，最长 24 小时）——群消息很密集时把它设成 60 或 300，避免每几秒就唤醒一次 agent
- 处理状态表情：投递成功后给原消息点 ⚡，回合结束换成 ✅（失败 ❌；表情不被允许时退到 👍/👎）；宿主拒收（认领在别的会话）时不点表情、也不显示正在输入；同一聊天同时只挂一个 ⚡、两次请求至少隔 2 秒，失败静默忽略；`tg_watch` 传 `reactions: false` 关闭
- 0.7.0：宿主有认领接口时，多个会话监听同一群，一条消息只投给认领它的会话（键 `tg:<accountId>:<chatId>:<被回复的消息 id 或本条 id>`，回复归到原消息；超过 256 字符时不认领）；没有该接口的旧宿主仍投给每个监听。`tg_unwatch`、替换监听、退出/移除账号时只释放该账号的 `tg:<accountId>:` 认领
- `tg_track_demand` 把认定为需求的群消息登记成需求线程（发起人取自消息本身）。之后 PR 开出、CI 失败、合并、需要人这些里程碑由 EnsoCode 自动回复原消息。不要自己把 PR 评论或 CI 结果转发回群
- 0.8.0：`tg_send_media` 以本人身份发 1 到 10 张本地图片。参数 `chat`（规则同 `tg_send_message`）、`files`（绝对路径）、`caption`（挂在第一张或整个相册上）、`asAlbum`（默认 true，多张合成相册；false 逐张发）、`topic`、`replyTo`；返回每条消息的 `ids`，相册一张图一个 id。png、jpg 按图片发，gif、webp 按文件发；相册里有 gif 或 webp 时整组按文件发（Telegram 的规则）。逐张发送中途失败时，报错里列出已经发出的 id，重试时只发剩下的
- 0.9.0（P0）：多账号数据模型 `accounts.json`（兼容旧 `account.json` 迁移）与 `activeAccountId`；每个账号独立的 session/client/state/pending/connecting/retry 与 entities/messages/mutes/lists/topicNames/selfCache/blobs/uploads/sentKeys/sendingChats 缓存；账号切换菜单与 `accounts`/`switchAccount`/`removeAccount` 方法；退出与移除分开；手机登录补强（`ResendCode`、`CancelCode`、验证码类型展示、`forceSMS`、完整错误码）；watcher/claim 按账号隔离；通知带账号名。后续 P1 的 QR 登录、导入 session string、tdata 导入会在 `loginFlow` 与已登录账号分离的结构上扩展。
- 0.9.1：第一批 P0 能力（插件侧自闭环，不依赖宿主新增 API）。新增 `tg_press_button`、`tg_edit_message`、`tg_delete_message`、`tg_react`、`tg_forward_message`、`tg_pin_message`；`tg_get_messages` 等返回的每条消息带 `kb`/`rk` 按钮信息。`markupOf` 把 Mini App 与简易网页按钮分别标为 `web_app` / `simple_web_view`，不再和普通 `url` 混为一类；服务消息展示 `MessageActionWebViewDataSent` / `MessageActionWebViewDataSentMe` 的 text/data，明确标注为不可信外部内容。`open` 支持 `t.me` / `tg://` 深链（resolve、openmessage、join、startapp、`t.me/c/...`），`startapp` 通过 `messages.RequestAppWebView` 取 URL 后交给系统浏览器。新增投票查看与投票（`GetPollResults` / `SendVote`）、转发与置顶（`ForwardMessages` / `UpdatePinnedMessage`）、会话静音/置顶/标未读（`UpdateNotifySettings` / `ToggleDialogPin` / `MarkDialogUnread`）以及对应侧栏右键菜单。Mini App 走分步路线：系统浏览器打开 + 数据回传展示，不做内嵌 WebView。收紧两处有真实副作用的入口：`tg_press_button` 缺 `confirm: true` 时不再按按钮，只回按钮文案和类型（回调可能触发付款、入群、授权）；`open` 的入群深链改为先弹确认、确认后才 `ImportChatInvite`，覆盖 `t.me/+hash`、`t.me/joinchat/...`、`tg://join?invite=...`，已在群里时直接返回不重复提示。所有新增工具与投票/静音/置顶/深链都走 per-account runtime，支持 `account` 参数与非活动账号的 `chat` 约束。
- 0.9.2：修复冷启动、切换账号或打开侧栏缓存的聊天时，会话列表尚未回填 entity 就把裸数字 userId 直接交给 GramJS `getMessages`，触发 `Could not find the input entity for PeerUser` 的问题。`history`、话题历史、按消息 id 取消息和 `inputPeer` 等入口会先从已加载的会话列表或 `getEntity` 解析并缓存 entity，再请求消息；解析失败或 GramJS 仍报找不到 entity 时返回中文提示，不再把原始堆栈直接抛给侧栏。话题列表入口同样先解析；兜底的 getEntity 有 8 秒上限，超时会如实提示，不会挂住或伪装成「找不到聊天」。
- 0.9.3：Mini App 方案 A + E + F（不做内嵌 WebView、不读 DOM/JS/网络/截屏、不做 Mini App 内操作，D 的「基础点击输入」依赖宿主 WebView 能力，本次不做）。A：新增统一取签名 URL 的封装，按入口类型调用 `messages.RequestWebView`（内联/回复键盘 `web_app`、bot 菜单按钮带 `fromBotMenu`）、`messages.RequestSimpleWebView`（回复键盘 `simple_web_view`）、`messages.RequestMainWebView`（Main Mini App）、`messages.RequestAppWebView`（`startapp` 深链），使用正确的 `InputPeer` 与 bot `InputUser`，不自行拼装或签名 `initData`，返回 Telegram 给出的带 `#tgWebAppData=` 的完整 URL。E：`tg_press_button` 与侧栏按钮支持 `web_app` / `simple_web_view` / `url` 按钮；`url` 与签名后的 Mini App URL 在侧栏里都经 `ui.openExternal` 交给系统浏览器，结果返回是否已打开、类型、URL；找不到机器人实体、非 https、Telegram 未返回 URL、打开失败都有中文错误；回调按钮仍需 `confirm: true`，行为不变。F：回复键盘返回结构化 `rk.buttons`（保留 `rk.rows` 兼容）；新增 `miniAppEntries` 提取 Main Mini App（`User.botHasMainApp`）、bot 菜单按钮（`users.GetFullUser` 的 `botInfo.menuButton`，缺失时退回 `bots.GetBotMenuButton`）与消息内联/回复键盘入口；新增工具 `tg_miniapp_entries` / `tg_open_miniapp`；机器人聊天头部新增 Mini App 入口（有 Main Mini App 就开它，否则开菜单按钮），该入口和消息按钮一样由用户点击触发 `ui.openExternal`。手势与凭据：宿主只允许用户手势调用 `ui.openExternal`，agent 工具调用没有手势，所以 `tg_press_button` 的 `url` / Mini App 分支与 `tg_open_miniapp` 在工具里返回签名 URL 加 `opened:false` / `needsUserGesture:true` 与提示，由用户点侧栏按钮或直接打开；宿主错误若回显链接会先抹掉再上报，签名 URL 只出现在内存和返回值里，不写日志、不落盘。生命周期说明：`RequestWebView` / `RequestSimpleWebView` / `RequestMainWebView` 返回的 `WebViewResultUrl.query_id` 在官方客户端里靠 `messages.ProlongWebView` 定期续期；本插件打开系统浏览器后拿不到用户关闭时机，因此**不发送 ProlongWebView 保活**，`query_id` 过期后服务端可能返回 `QUERY_ID_INVALID`（影响 Mini App 的 `postEvent` / 数据回传等），但签名 `initData` 的 HMAC 校验本身不依赖 prolong，每次点按钮都会重新请求一个新的签名 URL，链接过期后重新点一次按钮即可。未验证项：真机签名与 bot.luckystar.chat 鉴权、lucky-star 入口类型、`ProlongWebView` / `QUERY_ID_INVALID` 生命周期。
- 0.10.0：P1 登录方式扩展。二维码登录走 GramJS `auth.ExportLoginToken` / `auth.ImportLoginToken`，支持二维码过期自动刷新与手动刷新、取消、改用手机号登录、两步验证密码、`LoginTokenMigrateTo` DC 迁移与多步返回新 token；登录成功后与手机号登录共用账号保存流程（写 `accounts.json`、建 runtime/缓存、切换活动账号）。导入 session string 校验 GramJS / Telethon StringSession 格式并连接 `getMe` 验证，失效给出明确错误，session 明文不出现在日志、报错或状态输出里。导入 tdata 在插件进程内解析 Telegram Desktop / AyuGram 的 `key_datas`（TDF$、PBKDF2-SHA512/SHA1、AES-256-IGE）、账号目录与 `MtpAuthorization` 块（AuthKey/UserId/DC），支持可选本地密码与多账号，格式不支持或密码错误时给出明确提示；调研结论：AyuGram 沿用 Telegram Desktop 的 tdata 加密与目录格式，额外只有 `ayudata.db`（已删除/编辑消息缓存，不含登录密钥），因此复用同一解析器即可，不需要额外依赖或原生模块。新增 `qr` / `refreshQr` / `importSession` / `importTdata` 渲染方法，未新增权限、域名或拦截事件。未验证项：真实 Telegram 账号的二维码扫码、2FA、DC 迁移、真实 session string 与真实 Telegram Desktop / AyuGram tdata 的端到端导入需要真机验证。

## `tg_send_media` 能读哪些文件

先 `realpath`，再要求落在下面这些目录里，符号链接指到外面一律拒绝。`/` 和家目录本身即使出现在这些来源里也不算数：

- 系统临时目录：`/tmp`、`/private/tmp`、`os.tmpdir()`、`/var/folders`
- 调用会话的项目目录（会话在 worktree 里就是那个 worktree），以及 EnsoCode 数据目录下的 `worktrees/`（EnsoCode 管理的全部会话 worktree）
- EnsoCode 的聊天图片目录：数据目录下的 `bot-chats/`，以及环境变量 `ENSO_USER_IMAGE_DIRS` 里的目录

只收图片：按文件头认 png、jpg、webp、gif，不看扩展名；单个文件最大 10MB，大小和内容从同一个文件句柄读取。不支持任意文件。路径、大小或类型不对时直接报错，什么都不上传。

这些目录不在「当前项目」之内的部分由插件进程自己读取，不走宿主的 `fs.read`，所以清单的权限没有变化。

## 开发

`vendor/gramjs.mjs`、`vendor/qrcode.mjs` 是打包产物，不要手改。更新依赖：

```bash
cd scripts/tgclient && npm ci && node build.mjs
```
