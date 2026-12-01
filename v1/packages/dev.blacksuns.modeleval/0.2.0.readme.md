# enso-model-eval

EnsoCode 插件：测试 **EnsoCode 里配置的模型**是否降智。方法复刻自
[haowang02/cpa-plugin-codex-candy-eval](https://github.com/haowang02/cpa-plugin-codex-candy-eval)（MIT），
指纹算法与参考库来自 [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector)（MIT）。

## 功能

- **糖果题**：答案应为 21，按推理强度统计正确率，每模型保留最近 20 次。
- **指纹检测**：36 道数字挑战随机抽 3 道，与参考库比对给出归因排名与概率。
- **画鹈鹕**：原版（SVG 动画 HTML）与多合一版（孙悟空 / 秦始皇 / 北极熊 + 糖果题答案），缩略图与放大预览。
- 批量测试、单模型取消、整批清空与单条记录删除、脱敏、Provider 筛选、明暗主题。

## 工作方式

- 模型目录来自 EnsoCode 的 `settings.json`（provider 与模型 id，按 mtime 缓存）。
  密钥只在插件 Main 进程内用于向对应 provider 发请求，侧栏页面拿到的目录不含密钥与地址。
- 请求直发 provider 的 OpenAI 兼容接口（`openai-completions` → `/chat/completions`，
  `openai-responses` → `/responses`），与 EnsoCode 自身调用模型同路径；其他接口类型标记为不支持并跳过。
- 瞬时失败与无效回答最多重试 3 次（退避 2s/4s）；糖果题答错是结果，不重试。
- 历史保存在插件私有数据目录，原子写入；读坏时暂停保存以保护原文件。
- 插件常驻（测试最长 10 分钟），进度经侧栏事件推送，另有轮询兜底。

## 使用

1. `npm install && npm run build`。
2. 设置 › 插件 › Enso plugins › 安装目录，选择本目录，启用插件。
3. 侧栏打开「模型降智测试」，无需额外配置。

## 开发

```bash
npm install
npm run build  # esbuild 打包 main.mjs 与 view/
npm test       # node --test 单元测试（含指纹算法 parity 夹具）
```

开发模式：设置页插件详情打开「开发模式」，改源码后 `npm run build`，宿主自动重装。

## 结构

```
enso-plugin.json      清单
main.mjs              后端打包产物（src/main/）
view/                 侧栏页面打包产物（src/view/）
assets/               指纹参考库（来自参考仓库，MIT）
src/shared/           前后端共用常量（题目、标签、时限）
src/main/             模型目录、LLM 客户端、三种测试、运行管理、历史存储
src/main/fingerprint/ lm-detector 算法 JS 移植
test/                 单元测试
```
