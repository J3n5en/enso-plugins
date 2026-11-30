---
name: loop
description: Repeat a check or task on a cadence or schedule (/skill:loop [interval] <task>). Routes relative polling to remind_me, calendar schedules to cron_create, and single-command waits to background tasks.
---

# /loop — 定时循环与盯盘分流

把用户的循环或定时需求按场景路由到最合适的原语，不要混用：

## 1. 按场景分流

1. **等单个命令结束**（如「等 `pnpm test` 跑完告诉我」「等构建结束」）
   - 直接用后台命令等待结束通知，**不要**设循环或定时轮询。

2. **会话内固定间隔盯盘**（给了相对间隔，如 `5m`、`10m`、`1h`，例如 `/skill:loop 5m 盯住 #482 CI，全绿停掉`）
   - 先立刻执行第一轮检查（查看当前状态并给用户简要结果）。
   - 若条件尚未满足，调用内置 **`remind_me`**，使用重复模式：
     - `every`: 相对间隔（最短 `60s`，低于 60 秒时抬高到 `60s` 并告诉用户）
     - `expiresIn`: 默认 `"7d"`（若用户指定了时长则按用户指定，最长 `"30d"`）
     - `label`: 简短标签（用于输入框上方 `ReminderBar` / `GoalBar` 展示）
     - `prompt`: 写清检查方式、可验证的退出条件，以及「无变化调 `turn_discard`，完成后调 `reminder_cancel`」
   - 确认回复里说清：检查内容、间隔、退出条件、默认 7 天自动过期，以及用户可随时在界面点取消或按停止中止循环。

3. **会话内动态自定节奏**（没给固定间隔也没给日历时刻，例如 `/skill:loop 盯着这次发布，异常就回滚`）
   - 先执行当前检查，再按进展调用内置 **`remind_me({ in, label, prompt })`** 自行决定下一次检查延迟（如进展快用 `2m`–`5m`，等待长用 `15m`–`30m`）。
   - 每轮唤醒后根据现状决定：继续 `remind_me`、调用 `turn_discard` 静默跳过，或直接收尾不再续约。

4. **固定日历时间周期**（给了日历时刻，如「每天 09:00」「工作日 18:00」「每周一 10:00」）
   - 调用 **`plugin_enso-scheduler__cron_create`** 创建 5 段 cron 任务（本地时间）：
     - `name`: 简短任务名
     - `schedule`: 5 段 cron（如 `0 9 * * *`、`0 18 * * 1-5`）
     - `prompt`: 自包含的执行指令与退出条件
     - `expiresInDays`: 默认 `7`（若用户明确要长期任务可传 `0` 永不过期或指定天数）
     - `maxRuns`: 若用户指定了次数上限则传入
     - `fireImmediately`: 仅当用户要求立刻先跑一次时传 `true`

## 2. 每次循环唤醒的执行约定

- **用可观察证据判断状态**：通过命令退出码、CI/API 查询或文件状态判断条件是否达成，不靠猜测。
- **不要重复续期宿主托管的循环**：被 `remind_me(every)` 或 `cron_create` 唤醒时，宿主会自动安排下一次，**不要**再调一次 `remind_me` / `cron_create` 叠加重复任务。
- **无变化时静默收敛**：若本轮只做了只读检查且没有需要汇报的新变化，调用 `turn_discard` 把这一轮空转从上下文摘除，避免撑爆对话。
- **达成退出条件立即清理**：条件满足后立刻调用 `reminder_cancel`（或 `plugin_enso-scheduler__cron_delete`），再向用户汇报最终结果。
- **找不到前文指令就停**：如果上下文被压缩或重置后找不到原始任务目标，当作 no-op 取消或汇报，不要编造动作。
