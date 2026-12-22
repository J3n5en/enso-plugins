# 上游来源与接口依据

本插件以 Mrxiiaobai 的 `fenbi-tools-java` 为粉笔接口参考。固定提交 `98c3f7bd048d4af4da48b986761f8953f24904e4` 的 README 标明版本为 1.1.0。 [Java 仓库](https://github.com/Mrxiiaobai/fenbi-tools-java) · [仓库身份](https://api.github.com/repos/Mrxiiaobai/fenbi-tools-java) · [固定 README](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/README.md)

固定版本的 README 和界面链接指向同一作者的 `Mrxiiaobai/fenbi-tools`。Git 历史中提交 `da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6` 的 `package.json` 确认为 TypeScript 项目的 1.4.5，声明 `PolyForm-Noncommercial-1.0.0`。核对了该版本的 HTTPS 方法、表单和 JSON 形状、零起始选项规则。请求与凭据处理采用较新的 Java 版范围作为依据。 [固定 TypeScript 清单](https://github.com/Mrxiiaobai/fenbi-tools/blob/da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6/package.json) · [请求](https://github.com/Mrxiiaobai/fenbi-tools/blob/da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6/src/utils/service.ts) · [判分](https://github.com/Mrxiiaobai/fenbi-tools/blob/da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6/src/shared/answerChoice.ts) · [许可](https://github.com/Mrxiiaobai/fenbi-tools/blob/da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6/LICENSE.md)

本目录附固定 Java 提交的完整 PolyForm Noncommercial License 1.0.0。`LICENSE.md` 与源文件逐字节相同，SHA-256 为 `30e8b2a3a5ea32b3e0155550d7c5d1d876d068044a584bcfbaccefc90b4f5198`。许可和 Required Notice 随安装包分发。侧栏和插件业务代码为独立实现。0.1.5 随包分发的播放器见本文件对应版本记录。 [固定许可](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/LICENSE.md)

Required Notice: Copyright (c) 2025-2026 Mrxiiaobai and contributors

## 请求与判分

| 插件行为 | 固定源码及契约 |
| --- | --- |
| 科目与分类 | 从两个题库族的 `GET /activity/userquiz/getCourseSetFavoriteQuiz` 取 `data.courseVOList[].prefix` 和账号当前考区。只用返回的科目。分类按科目使用 `categories`、`pdpg/categories` 或 `etRuleQuestion/categories`。 [Quiz.java](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L66-L101) |
| 创建和加载 | `POST /api/{科目}/exercises` 为表单，专项用 `type=3, exerciseTimeMode=2, keypointId, limit`，快速省略知识点，真题用 `type=1, paperId`。取响应的 `key`，再用 `GET /combine/exercise/getExercise?format=html&key&routecs` 读取 `data.staticUrl.urls` 指向的 JSON。 [Quiz.java](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L103-L174) |
| 保存、交卷与解析 | `POST /combine/exercise/incrUpdate` 每次发送含一个元素的 JSON 数组。元素包含 `key`、秒数 `time`、`answer`（客观 `type=201,choice`，主观 `type=204,answer`）。`POST /combine/exercise/submit` 发送 `{}`。`GET /combine/exercise/getSolution` 及静态 JSON 返回解析和 `data.userAnswers`。确认交卷后顺序保存，重试从未确认的答案开始。 [Quiz.java](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L261-L355) |
| 判分 | 客观题的 `choice` 归一为数字索引，空值未答，多选比较排序后的全部选项。主观题按文字显示。当前界面以解析文档中的账号作答和参考答案计算结果。 [Jsons.java](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Jsons.java#L156-L169) |
| 目录、重练与收藏 | 试卷用 `papers/`、`papers/v2` 或申论推荐端点。错题和收藏使用 `keypoint-tree`，读取 `universal/auth/solutions` 的 `type=1` 或 `2`。收藏用组合题接口或个人收藏接口。 [Catalog.java](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Catalog.java) · [Controller.java](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Controller.java#L162-L221) |

合成测试按这些方法、字段和数据形状工作，包含零号选项、多位数字 ID、带包装的列表、错误状态和重定向。 [上游离线契约测试](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/test/java/dev/fenbi/idea/Contracts.java)

## 0.1.1 行为与证据

- **判断题。** 原归一化只有检测到选项数组才认作客观题。官网发布的题库脚本区分原始题型和界面枚举，原始 `5` 是判断题，界面枚举 `3` 不用于识别服务数据。判断题和单、多选共用 `type: 201`，正确选项编码为字符串 `"0"`，错误为 `"1"`。插件给原始 `5` 补上互斥选项，解析兼容布尔和数字表示，保留空答。两个固定开源版本都定义了 `correctAnswer.choice` 和客观答题结构，但没有专门的判断题选项补位。 [官网题型、选项和建卷](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/main.d0523c1b9e4f897f.js) · [官网解析中的 0 → √](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/239.8c1d910562ded69c.js)
- **保存与交卷。** 固定 Java 要求保存的 `key` 取 `globalId`，固定 TS 多选 `normalizeChoice` 用逗号分隔。原插件使用了通用显示 ID 和无分隔符多选。本版按试卷顺序把每道有变化的答案独立写给 `incrUpdate`，然后才写 `submit`。官网作答脚本优先使用开卷响应给的保存、交卷地址。本版仅接受 `tiku.fenbi.com` 已知写入路由和匹配的试卷编号、科目，保留服务端查询参数，未知目标停止写入。保存 400 停在被拒绝的题，原值不重复提交。临时失败从未确认的答题继续，交卷 400 单独提示。 [固定 Java 保存](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L261-L319) · [固定 TS 多选](https://github.com/Mrxiiaobai/fenbi-tools/blob/da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6/src/shared/answerChoice.ts) · [官网开卷响应与写入](https://nodestatic.fbstatic.cn/weblts_spa_online/ti/chunk-B2JZDWFP.js)
- **题量。** 新开专项发送表单 `type=3,exerciseTimeMode=2,keypointId,limit`，沿用可用的年份和正确率参数。快速练习的表单只有 `type=3,exerciseTimeMode=2`，题量由粉笔分配。续做用未完成练习的 `combineKey` 加载原卷，已有作答和题量来自原卷。侧栏可以分别打开和返回多个本地草稿，响应题量和设定不一致时显示两者，保留原题及顺序。 [固定 Java 建卷](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L127-L176)
- **四川·单招。** 插件以 `getCourseSetFavoriteQuiz` 的当前 `quizId` 匹配地区，通过 `courseVOList` 判断可用科目。已声明的 `syzc`、`zhyynl`、`sydw` 依次显示职测、综应、公基。职测和公基分别使用 `syzc/categories`、`sydw/categories`，综应用 `zhyynl/etRuleQuestion/categories`，三科分别用对应科目的 `exercises` 与 `routecs`，沿用账号的事考笔试地区。四川·单招综应的真题、历史和续做归属还未从实际账号响应证实，目前该科仅展示专属专项入口。其他地区保持现有入口。 [固定 Java 科目契约](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L65-L101) · [固定 TS 路由](https://github.com/Mrxiiaobai/fenbi-tools/blob/da8fd90ca270dfe2b20d9a4cf8e445a9856c6db6/src/shared/category.ts)

公开官网脚本仅作契约文本核对。`main.d0523c1b9e4f897f.js` 的 SHA-256 为 `88880f0593640d6bb7fca383dd1ad297af4921aa16fda10f8dafed05cd3c3d4a`，`chunk-B2JZDWFP.js` 为 `6fa5b824c4bff83b3cb04de175956d5c345270f88d4a1c5448a922ef0c4b3e2a`。回归测试使用合成响应。

## 0.1.2 登录持久化

- `login.fenbi.com/api/users/info` 是固定 Java 和 TypeScript 使用的匿名之外的只读账号入口。公开匿名请求为 HTTP 401。用返回的 `id` 或 `userId`（可为字符串或长整数）在 worker 内绑定本地草稿。单一题库 HTTP 401 通过该接口复核，普通 400、403、429 或网络错误保留记录。 [固定 Java 账号查询](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Controller.java#L319-L337)
- 已查的公开题库、登录与固定参考版本没有提供第三方续期契约。网页首次登录的持久选项由粉笔处理，不能作为现有手填 Cookie 续期的依据。插件不请求登录、验证码或续期写接口，不设置本地续期计时器。「检查登录」只核对服务端状态。
- EnsoCode SDK `dataDir` 提供插件专属数据目录，`configuration.secret` 的持久化是普通配置。Windows 保护密钥使用 DPAPI `CurrentUser`，其他平台采用口令推导。`vault.mjs` 独立承担密文格式、原子写入和旧记录冲突检查。宿主同一配置只运行一个该插件 worker，其 RPC 串行化存储。临时文件只包含密文。
- 草稿只持久化恢复所需的标识、用户选择和交卷阶段。重新打开时按原题目 ID 对齐。用户确认交卷之后，worker 先记录「结果未确认」再提交，重启只提供主动读取解析的入口。保留本地草稿与服务器登录状态是两个不同过程。

## 0.1.3 智能组卷与作答视图

- IDEA 仅在行测、职测、公基提供智能组卷，年份范围为 `0` 不限、`5` 近五年、`10` 近十年。明确开始后，以 `NOW` 参数提交 `POST /activity/userquiz/updateUserTemplateInfo`（`yearScope` 查询参数、`{}` 请求体），再以 `NOW` 参数表单提交 `POST /api/{科目}/exercises`，字段为 `type=2`、`exerciseTimeMode=2` 和 `yearScope`。已有 `combineKey` 时直接读原卷。 [固定入口](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/ui/src/views/pages/Index.tsx) · [固定建卷](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L127-L177)
- 切换逐题与整页共享按原卷题目 ID 对齐的作答状态。排除为独立的可撤回标记。计时暂停和恢复沿用已累计的时间；本地秒数用于原有逐题保存 `time`。加密草稿新增可选的作答视图、计时和排除字段，账号绑定、密文格式及题序校验沿用 0.1.2。 [固定答题界面](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/ui/src/views/pages/Detail.tsx) · [固定排除行为](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/ui/src/views/components/question-item.tsx)

## 0.1.4 目标题库与四川综应

- 实发 0.1.3 仅读取 `getCourseSetFavoriteQuiz` 的 `courseVOList`。原合成用例预置该列表同时包含 `syzc`、`zhyynl`、`sydw`，并预置完整考区显示名。官网当前考试的 `getCurrent` 返回 `examCategoryId`、`path`、`currentCourse`、`courses`，标签直接按 `courses` 顺序渲染并使用 `name`。当前配置缺少科目字段时从 `getUserSelectedList` 中同 ID 的记录补齐。官网没有当前考试时沿用其 `currentFavorite` 或 `favoriteList` 首项。老版来源继续作为旧题库入口。 [固定 IDEA 初始化](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L66-L101) · [官网科目与考区逻辑](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/196.b3a65ef20064c505.js)
- 官网用 `GET /tiku/activity/userexamcategory/listByParent?parentId=0` 载入考试类型，再用服务端子节点或父 ID 加载下级。对应题库 API 在官网请求中携带有效 `examcatid`。独立插件从 `https://tiku.fenbi.com/activity/userexamcategory/` 读取同一接口族，并只使用账号与目录返回的 ID、科目、名称及顺序。匿名 `listByParent` 返回 401。公众脚本证明协议和选择逻辑，账号实际目录、跨地区可用性和服务端筛选效果仍需用户在线确认。 [官网请求与考试服务](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/main.d0523c1b9e4f897f.js)
- 四川综应在当前考试或候选考试实际列出 `zhyynl` 时显示。读取专项使用固定 IDEA 的 `/api/zhyynl/etRuleQuestion/categories`，组卷和组合题用对应科目并带考试 ID。同一个新考区课表没有独立科目时保留其实际课表，D 类和 E 类前缀没有改写为通用综应。本机选择和当前账号全局设置分开，目录失败时保留已核对的目标。诊断只显示科目名称、标识、地区显示名与来源。

## 0.1.5 报告、题图和面试

- 报告采用 `getReport` 的 `subReports` 和 `getMeta` 的题目统计，以本地计时补充未返回的总用时。错题按全局题目 ID 清理，收藏重练使用独立路径。申论与面试的补充说明采用 `solutionAccessories`。 [固定版题库和报告实现](https://github.com/Mrxiiaobai/fenbi-tools-java/tree/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea)
- 面试题使用 `giants`、`solutions?type=9` 和 `notes`，媒体按需使用 `ke.fenbi.com` 的 `tiku_episodes_with_multi_type` 和 `mediafile/meta`。仅从固定版 `Media.java` 的三个媒体域读取资源，逐跳验证 HTTPS，并只向 `live.fenbi.com` 的媒体请求附带登录凭据。 [固定版面试契约](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Catalog.java#L314) · [媒体路径与权限](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Media.java)
- `assets/hls.min.js` 与固定版 IDEA 和 npm `hls.js@1.5.18` 的发布文件逐字节一致，适用 Apache 2.0，保留 `assets/hls.LICENSE.txt` 原始声明及 `assets/hls.APACHE-2.0.txt` 完整许可。侧栏的自定义加载器通过插件桥读取资源，使用沙盒内的媒体 Blob，播放地址与 Cookie 保存在插件进程。 [发布版本](https://github.com/video-dev/hls.js/releases/tag/v1.5.18)

## 0.1.8 解析恢复和综应题单

- 解析 JSON 沿用试题请求的精确同源凭据规则。确认收卷后，重取解析只走读取接口。交卷响应不明时，先用历史记录核对原卷状态。 [固定版解析与 JSON 读取](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Quiz.java#L319) · [固定版请求规则](https://github.com/Mrxiiaobai/fenbi-tools-java/blob/98c3f7bd048d4af4da48b986761f8953f24904e4/src/main/java/dev/fenbi/idea/Remote.java#L59)
- 有生效考区的 `zhyynl` 专项按官网单题流程读取 `categories/home?filter=single` 和 `etRuleQuestion/question-list`。使用分类的 `questionType` 和零起始页码 `toPage` 分页。用户选中题单后，表单以 `type=26` 和该题单的 `sheetId` 建卷。首次可使用原卷标识导入未交卷题单。请求保留有效考区。 [官网专项分类与题单](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/196.b3a65ef20064c505.js) · [官网请求方法与考区参数](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/main.d0523c1b9e4f897f.js)

## 0.2.0 公式排版和粉笔个人报告

- 题目中的上下标、表格和 MathML 只保留受支持的结构，纯文本用于回退。带明确标记的 TeX 在侧栏内通过 KaTeX 输出 MathML，使用 `trust: false` 和本机数学字体，无需下载脚本或字体。 [MathML Core](https://www.w3.org/TR/mathml-core/) · [KaTeX 选项](https://katex.org/docs/options)
- `assets/katex.min.js` 取自 npm `katex@0.16.47` 的 `dist/katex.min.js`，SHA-256 为 `a29d2961d3146de5949d78ac7c1a9d93ae54955bad22a6db4fbe836e88e8bf48`。版权归 Khan Academy 和其他贡献者所有，随包保留原始 [MIT 许可](assets/katex.LICENSE.txt)。 [发布版本](https://www.npmjs.com/package/katex/v/0.16.47) · [上游许可](https://github.com/KaTeX/KaTeX/blob/v0.16.47/LICENSE)
- 使用已有的 `getReport` 响应。按[粉笔官网报告脚本](https://nodestatic.fbstatic.cn/weblts_spa_online/ti/chunk-5B5X3H3M.js)读取 `subReports`。类型 0 且 `basicType=2` 时取 `score` 和 `fullmark`，得分超过 `limitScore.limitScore` 时按官网只显示阈值和 `+`。类型 3 的 `beatRate` 直接以百分数显示，`uiType=5` 时隐藏。类型 4 的 `rank` 和可选 `total` 仅指同职位模考排名。
- 奖学金赛仅使用原报告中已有的 `awardExamRankPage.myRankNo`。类型 3 且 `uiType=6` 并有该名次页时只显示赛名次，类型 15 还要满足 `awardExamRankPage.awardBasis` 为 1 或 2。官网可能另行请求名次，插件不追加该请求，也不接入第三方排行榜。公开脚本用于核对字段语义，回归测试使用合成响应，实际账号可见项目以粉笔为准。

## 0.2.1 交卷、逐题用时和侧栏

- [官网练习脚本](https://nodestatic.fbstatic.cn/weblts_spa_online/ti/chunk-B2JZDWFP.js) 的 `updateStudyTimeCache`（偏移 49613）和[官网题库脚本](https://nodestatic.fbstatic.cn/weblts_spa_online/tiku/main.d0523c1b9e4f897f.js)（偏移 267855）使用 `questionIds` 数组。原卷 `getExercise.data.ancientExerciseId` 提供有效的 `id` 与受支持的 `tikuPrefix` 时，以该卷号和科目向 `POST /activity/report/studyTime` 发送单元素数组，每次只含一道题的编号。
- [固定参考实现](https://github.com/Mrxiiaobai/fenbi-tools/blob/6465022/src/utils/service.ts#L438-L449) 和 [作答处理](https://github.com/Mrxiiaobai/fenbi-tools/blob/6465022/src/api/webviewHandle.ts#L1345-L1377) 使用 `questionId` 单题字段。缺少完整卷信息时使用这种形式，错题、收藏等没有卷号的练习采用 `exerciseId: 0` 和原科目。两种请求均使用数字题号、`subType: 1`、毫秒起始时间和本次新增整秒对应的毫秒数。题号优先取 `globalId`，其次取 `id`。无效编号跳过，不因失败切换格式重投。
- 答案 `time` 和学习活动分别记录已处理的整秒数，按原题序随草稿保存。旧草稿没有这些标记时，过去已累计的秒数不补报。交卷确认前先同步可见答案并等本机保存完成。离线合成样例覆盖输入法选字、响应丢失、另一端已交、时长重试及按题恢复。侧栏配色直接使用宿主注入的 `--enso-*` 主题变量。实际计时入账和线上交卷结果未通过真实账号验证。
- 学习时长在请求即将发出时逐题预留。明确未发出、结构化连接错误表明连接未建立、HTTP 400、401、403、429 或明确的业务拒绝，才允许在本卷下次结算补报。通用异常、HTTP 408、5xx、断流、发出后取消与无法识别的回执都保留未确认状态。即使 HTTP 200，业务码 500、-500 或未知负值也不会单凭正负号判定是否入账。此处按避免重复记账的原则处理，未使用服务端幂等或入账查询接口。

## 0.3.0 只读题目讨论

- [官网练习脚本](https://nodestatic.fbstatic.cn/weblts_spa_online/ti/chunk-B2JZDWFP.js) 和[官网讨论脚本](https://nodestatic.fbstatic.cn/weblts_spa_online/ti/chunk-6DEDSZXO.js)（偏移 70680、117946）用于核对解析与题目讨论的关联。插件只从已交原卷的 `getSolution.data.comment` 读取 `items[globalId].commentTargetId` 和 `commentTargetType`。映射限当前账号和该份报告，侧栏仅获知此题是否支持讨论。
- [固定参考请求](https://github.com/Mrxiiaobai/fenbi-tools/blob/6465022/src/utils/discussion.ts#L7-L43) 和[字段定义](https://github.com/Mrxiiaobai/fenbi-tools/blob/6465022/src/shared/discussion.ts) 用于核对 `GET https://hera-webapp.fenbi.com/api/comment/list`。首屏使用 `score=-1` 和 `commentNum=20`，读取 `code=1` 的 `datas`。列表满页时取末条有效 `score` 继续，重复页或游标回环停止。回复使用同题已返回的父评论编号和 `targetType=2`，从内嵌回复的游标或首屏继续。
- [参考界面](https://github.com/Mrxiiaobai/fenbi-tools/blob/6465022/src/views/components/question-discussion.tsx#L47-L105) 用于核对回复和分页。侧栏独立实现按题展开、正文与配图显示和失败重试。默认保留原序，「热门」仅按本题已经加载的 `likeNum` 在本机稳定排序。`pics` 等字段中的配图只从 `fbstatic.cn` 子域名的 HTTPS 地址匿名读取。离线合成响应覆盖权限、账号切换、超长编号和恶意内容，实际账号可见范围以粉笔为准。
