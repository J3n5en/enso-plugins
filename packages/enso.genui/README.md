# GenUI 表单

版本 0.1.0。需要 EnsoCode 0.3.14 及以上。

秘书调用 `ui_show`，在侧栏放一张 A2UI 表单。调用马上返回，不等你填完。你提交或忽略之后，结果以一条新消息回到这个会话。消息里写着 formId。

## 使用

1. 秘书调用 `ui_show`，传入标题和 A2UI v1.0 消息。`catalogId` 可以不写。组件树里要有 id 为 `root` 的组件。
2. 侧栏打开「表单」。打不开时会发一条系统通知。
3. 你填写后点按钮，或忽略这张表单。
4. 秘书会话并且宿主提供 `submitAsOwner` 时，点按钮会在侧栏外弹出确认条。你点「发送」后，宿主以 role `owner`、via `ui` 把消息交给秘书。你点「取消」，表单保持未提交。确认条拒绝时，页面只显示错误，不会改走 `submit`。
5. 其它情况调用 `submit`。这包括普通会话、`session` 为空、没有 `kind` 的旧宿主，以及没有 `submitAsOwner` 的秘书会话。插件用 `agent.inject` 写回消息，不传 `trusted`。宿主按外部数据处理。提交后开始下一轮。忽略只留一句说明，不开始下一轮，同样不传 `trusted`。

同一张表单最多打开一次确认条。你点「发送」之后，页面先把这次提交参数写进 `enso.storage` 的 `genui.sent.<formId>`，再调用 `markSubmitted`。标记失败时表单保持锁定，里面的控件不再接受操作，「忽略」不可用，只能点「重试标记」。侧栏重新打开时，如果这个键还在，页面自动再标记一次，不会再调用 `submitAsOwner`。`markSubmitted` 对已经以 `via` 为 `owner` 提交过的表单再调用一次，直接返回成功，不改已保存的提交。经 `submit` 提交、已忽略或已替换的表单仍然拒绝。

同一会话最多 20 张未完成表单。再要新表单时，传入 `replaceFormId` 替换一张，或等你先提交、忽略。每个会话文件最多保留 50 条记录。

允许的组件是 Card、Column、Row、Text、TextField、ChoicePicker、CheckBox、Button、Divider。按钮的 `action` 必须是服务端事件 `{ "event": { "name": "submit" } }`，不能是客户端 `functionCall`。不能使用 `openUrl`。

## 工具

| 工具 | 作用 |
| --- | --- |
| `ui_show` | 显示一张表单并立即返回 `{ formId, status: "shown" }`。回答稍后以新消息到达，消息里写着 formId。秘书会话里这是宿主确认消息。其它会话里消息以 `[GenUI]` 开头。 |

## 权限

| 权限 | 用途 |
| --- | --- |
| `ui.view` | 打开侧栏「表单」，并把表单内容推到页面 |
| `agent.tool` | 注册 `ui_show` |
| `agent.inject` | 在不走确认条的路径上，把提交或忽略写回会话。注入不带 `trusted`，宿主按外部数据处理。 |
| `ui.notify` | 侧栏打不开时通知你 |

`agent.injectTrusted` 已从清单去掉。在新宿主的秘书会话里，不带 sender 的可信注入角色是 external，不再是 owner。普通会话的表单数据不需要 owner 身份。这个权限是清单里最宽的一项。owner 只来自你在确认条上点「发送」。

## 渲染器

页面使用 npm 上的 `@a2ui/lit` 0.17.0 和 `@a2ui/web_core` 0.17.0，打成 IIFE 放在 `vendor/`。重新打包运行：

```
cd packages/enso.genui/build && node build.mjs
```

打包步骤和安全核对写在 `build/README.md`。
