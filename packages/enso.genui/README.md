# GenUI 表单

版本 0.1.0。需要 EnsoCode 0.3.14 及以上。

秘书调用 `ui_show`，在侧栏放一张 A2UI 表单。调用马上返回，不等你填完。你提交或忽略之后，插件把结果写成一条以 `[GenUI]` 开头的消息，送回这个秘书会话。

## 使用

1. 秘书调用 `ui_show`，传入标题和 A2UI v1.0 消息。`catalogId` 可以不写。组件树里要有 id 为 `root` 的组件。
2. 侧栏打开「表单」。打不开时会发一条系统通知。
3. 你填写后点按钮，或忽略这张表单。
4. 提交的内容回到秘书会话，并开始下一轮。忽略只留一句说明，不开始下一轮。

同一会话最多 20 张未完成表单。再要新表单时，传入 `replaceFormId` 替换一张，或等你先提交、忽略。每个会话文件最多保留 50 条记录。

允许的组件是 Card、Column、Row、Text、TextField、ChoicePicker、CheckBox、Button、Divider。按钮的 `action` 必须是服务端事件 `{ "event": { "name": "submit" } }`，不能是客户端 `functionCall`。不能使用 `openUrl`。

## 工具

| 工具 | 作用 |
| --- | --- |
| `ui_show` | 显示一张表单并立即返回 `{ formId, status: "shown" }`。你的回答稍后以新消息到达，消息以 `[GenUI]` 开头。 |

## 权限

| 权限 | 用途 |
| --- | --- |
| `ui.view` | 打开侧栏「表单」，并把表单内容推到页面 |
| `agent.tool` | 注册 `ui_show` |
| `agent.inject` | 把提交或忽略的结果写回秘书会话 |
| `agent.injectTrusted` | 原型里的权宜。加上 `trusted: true` 时，秘书把这条结果当成你本人的消息。正式版会改成宿主确认条 `enso.submitAsOwner`，不再靠这个权限把结果直接标成 owner。 |
| `ui.notify` | 侧栏打不开时通知你 |

## 渲染器

页面使用 npm 上的 `@a2ui/lit` 0.17.0 和 `@a2ui/web_core` 0.17.0，打成 IIFE 放在 `vendor/`。重新打包运行：

```
cd packages/enso.genui/build && node build.mjs
```

打包步骤和安全核对写在 `build/README.md`。
