# A2UI 渲染包

`view.html` 使用的官方 Lit 渲染器。宿主会把 `<script src>` 内联成不带属性的普通脚本，所以产物是一个 IIFE，不是 ES module。

## 版本

- `@a2ui/lit` 0.17.0
- `@a2ui/web_core` 0.17.0
- `lit` 3.3.3
- `@lit/context` 1.1.6
- `@lit-labs/signals` 0.3.0
- `@preact/signals-core` 1.14.5
- `signal-utils` 0.21.1
- `zod` 3.25.76
- `zod-to-json-schema` 3.25.2
- `validate-color` 2.2.4
- `esbuild` 0.25.10

不安装 `@a2ui/markdown-it`，也不调用 `setMarkdownRenderer`。Text 因此走转义文本，不走 `unsafeHTML`。

全局名 `EnsoA2UI`。产物 `../vendor/a2ui.iife.js`，515506 字节。第三方许可证在 `../vendor/THIRD_PARTY_LICENSES.txt`。

## 重新构建

在仓库根目录执行：

```
node packages/enso.genui/build/build.mjs
```

脚本把本目录的 `package.json` 和 `package-lock.json` 复制到临时目录，运行 `npm ci --ignore-scripts`，再用 esbuild 打包（`format: iife`，`globalName: EnsoA2UI`，minify，`target: es2020`，legal comments 抽到许可证文件）。临时目录用完即删，仓库里不留下 `node_modules`。

Catalog id 保持 `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`。组件只留 Card、Column、Row、Text、TextField、ChoicePicker、CheckBox、Button、Divider。函数是 basic catalog 的全部函数，去掉 `openUrl`。构建还会把包里残留的 `window.open(...)` 调用换成 `void 0`。

## 安全验证结论

证明命令：`node --test test/genui.view.test.mjs`。它启动系统 Chrome（headless），用 CDP 打开带宿主 CSP 和 `sandbox="allow-scripts"` 的 srcdoc iframe，把 `view.html` 的脚本和样式内联成裸标签。下面每一项都是这次运行的断言结果，不是读源码得出的。

- (a) 通过。Text 正文、markdown 样子的 `[x](javascript:...)` 和 `**<img src=x onerror=...>**`、`<script>`、TextField 的 label 和 value、ChoicePicker 选项、Button 文案，以及 `@path` 绑定的数据，都作为字面文本出现。`window.__xss` 保持未设置。任何 shadow root 里都没有注入的 `img`、`script` 或 `href` 以 `javascript:` 开头的链接。
- (b) 通过。表单挂载并等待之后，没有 `submit` 调用。
- (c) 通过。`securitypolicyviolation` 为零，渲染包在没有 `unsafe-eval` 的 CSP 下能跑完。包内 `eval(` 和 `new Function` 都是 0 处。核对命令：`node --input-type=module -e 'import {readFileSync} from "node:fs"; const s = readFileSync("packages/enso.genui/vendor/a2ui.iife.js","utf8"); console.log({ eval: s.includes("eval("), newFunction: s.includes("new Function"), openCall: s.includes("window.open(") })'`。`openCall` 为 false。`window.open` 还剩类型判断 `typeof window.open != "function"`，那不是调用。调用点已替换成 `void 0`，catalog 也不含 `openUrl`。
- (d) 通过。向 TextField 输入、勾选 CheckBox、选中 ChoicePicker、点击 Button 之后，恰好一次 `submit`。`action` 是 `submit_leave`，`context` 是 `{ from: 'leave' }`，`dataModel` 是填写后的 `{ note, ok: true, drink: ['tea'] }`。
- (e) 通过。带 Slider 的表单不注册、不渲染 `a2ui-slider`。点击 `openUrl` 按钮不会调用 `window.open`，也不会 `submit`。

同一条命令还断言了提交失败后的错误文案和重试，以及多表单的去重、替换和忽略。
