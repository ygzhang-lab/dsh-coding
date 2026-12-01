# 后续版本计划

本文件只记录「已经确认、但还没实现」的后续工作。已实现的行为以 [设计思路](DETAIL.md)、[命令使用指南](COMMANDS.md) 为准；版本变化记在 [CHANGELOG](CHANGELOG.md)。

## 1. `[新会话]`：一键开新会话并自动接手交接文档

状态：未实现。本轮只写计划，不改代码。

### 目标

交付卡片写出交接文档之后，用户不用再「等收据 → 新建会话 → 敲 `/coding memory open`」三步，一次点击完成：在当前项目下打开一个新的 Coding 会话，并把最新一篇交接文档被动加载进去。

### 用户流程

1. 本轮 codex 交付通过，最新一轮卡片出现「结束任务并生成交接文档」；确认生成后卡片进入「已生成交接文档」。
2. 卡片上出现 `[新会话]`（英文 `New session`）。
3. 点击后：创建一个与当前会话同 cwd、同 `dsh-coding` 预设的会话 → 界面切到该会话 → 在该会话执行 `/coding memory open`。
4. 新会话显示回执「已载入交接文档：<path>」。因为是被动加载（`agent.inject` 挂下一次 pre-step、不唤醒 driver），模型不会被唤醒；用户在新会话发出第一条消息时，这份存档才随该请求生效。
5. 原会话不结束，stage / mode 不变。

### 实现要点（接口已在本仓库核实）

- 建会话：客户端 `ctx.sessions.create({ cwd, agentPreset: 'dsh-coding' })` → `SessionId`（`@deepseek-ai/dsh-api-session-controller` 的 `sessions.create`，`lib/types/client/contract/sessions.d.ts:88`；`cwd` 与 `workspaceId` 互斥）。
- 切会话：`ctx.uiWorkspace.openSession(sessionId)`；若要复用 DSH 自己的「新会话」流程（复用空白会话、落到当前工作区），用 `ctx.uiWorkspace.startSession(workspaceId?, { agentPreset })`（`@deepseek-ai/dsh-client-ui-workspace` 的 `src/client/navigation.ts:45` 与 `:91`）。
- 在新会话里跑命令：`remote.commands.execute(newSessionId, '/coding memory open', [])`，与卡片现有「结束任务并生成交接文档」按钮同一条通道（`src/client/index.ts` 的 `runCommand`）。
- 预设 id：`dsh-coding`（`cordis.patch.yml` 的 `preset-dsh-coding`）。
- 卡片：在 `src/client/card.ts` 的 `memoryRow()` 里给 `memory === 'done'` 分支加按钮；`src/client/locales.ts` 加中英两个键；`src/client/index.ts` 的 `inject` 列表补 `sessions` / `uiWorkspace`（或沿用现有防御式 `ctx` 读取），并给卡片传一个新回调。
- Host 侧不需要新命令：`/coding memory open` 已存在且已是被动加载。

### 风险与开放问题

1. 时序：`create` 返回后新会话的 agent 是否已可寻址，立即 `commands.execute` 可能拿到「not a Coding session」。需要有限次重试，或等 `sessions.list` 快照出现该 id；重试必须有上限。
2. cwd：必须取当前会话的 cwd（`ctx.sessions.list` 的 summary），不能用默认工作区目录，否则 `.agents/memory` 解析到别处、加载不到刚写的文档。
3. 约束冲突：`src/AGENTS.md` 约束 8 现在写「浏览器半只管渲染与控制回流」。建会话与切会话是官方客户端服务的 UI 导航动作，不是改 Host 状态；实现时要同步改写约束 8，写清「导航 / 建会话走官方 `sessions` / `uiWorkspace`，写文件仍只在 Host」。
4. 按钮可见性：沿用卡片现有判定（最新一轮 + codex + 该轮 deliver + 验证通过），历史轮没有。
5. 失败可见：创建被拒、命令失败都要在卡片上显示原因（复用 `card.memoryFailed` 的模式），不能静默成功。
6. 新会话是否继承上一轮模型选择 / 推理等级：本期不做，用 Host 默认；需要时另立计划。
7. 连点：按钮必须在进行中禁用，否则会开出两个会话。

### 验收标准

1. 生成文档成功后卡片出现 `[新会话]`；历史轮、非 codex、验证未通过的轮次没有。
2. 点击后新会话被打开，收据是「已载入交接文档：<path>」。
3. 新会话不会因这次加载自动起一轮：没有 assistant 消息；runtime 层可用假 Host 断言 `agent.inject` 调用一次、`agent.steer` 零次。
4. 原会话不被结束，stage / mode 不变。
5. 失败路径（创建被拒 / 命令失败 / 会话未就绪）在卡片上给出可读原因，且不留下不可用的空会话。

### 测试计划

- `test/client.test.mjs`：`[新会话]` 只在 `memory === 'done'` 后出现、点击回流参数正确、进行中禁用。
- `test/runtime.test.mjs`：新会话执行 `/coding memory open` 的被动加载行为（复用现有 inject 断言）。
- `test/AGENTS.md` 手工验证补一条：真实会话里点 `[新会话]`，确认切换、收据与「无自动回复」。

### 不做（本期边界）

- 不自动发送「继续上一轮」的提示词，不自动开 Turn。
- 不改 `/coding memory` 的写入逻辑与文档格式。
- 不改 `[新会话]` 之外的控制语义。