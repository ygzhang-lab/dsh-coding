# DSH Coding 编程智能体 — 设计思路与分层结构

DSH 的编程智能体插件。它把工程任务按 requirements → plan → implement → verify → deliver 推进，每一步都在插件侧留下可查的证据。三个子代理默认 `auto`，跟随主代理当前模型；也可以在插件页给 planner / implement / verify 分别指定模型。
这份文档讲插件为什么这样设计、分成哪几层、每层职责边界在哪。安装、构建与发布见 [README.md](../README.md)，命令清单见 [COMMANDS.md](COMMANDS.md)，源码契约与实现约束见 [src/AGENTS.md](../src/AGENTS.md)，测试与验证见 [test/AGENTS.md](../test/AGENTS.md)。

## 1. 插件设计

普通 Coding 预设靠系统提示词要求模型「先需求分析、再规划、再修改、再验证」，模型可以遵守，也可以跳过。本插件把同一套节奏交给 DSH 的事件系统执行：

- 阶段由插件判定：`requirements → plan → implement → verify → deliver`。模型只能提出推进请求，放不放行由插件按事实决定——是否完成需求分析、是否有任务单、是否有编辑落盘、最近一次验证是否通过。
- 工具由插件裁剪：implement 阶段主代理的工具表只剩委派、shell（`bash` / `pwsh`）与控制类工具。编辑工具既不可见，也会被兜底守卫拒绝。
- 编辑在隔离子代理里完成：implement worker 有独立上下文和独立模型路由，只拿到显式放行的编辑工具。
- 阶段之间靠有界记录交接：目标、验收标准、决策与任务写进 `coding_handoff`，worker 只读自己那一份摘要，不靠对话历史传需求；交付内容同样写在 `coding_handoff` 的 `delivered` / `followUps` 里，下一轮与重开的会话读记录，不回读本轮对话。
- 验证结果决定能否交付：验证失败时推进到交付会被拒绝，下一步也被阻止；重试预算耗尽后只放行一次 BLOCKED 交付。
- 状态在对话里可见：每轮一张会话控制卡片，每次 Coding 工具调用一枚阶段胶囊，都从持久会话事件或投影回放。

## 2. 分层结构

```
┌──────────────────────────────────────────────────────────────┐
│ 投影层  模式选择器 · 会话控制卡片 · 阶段胶囊（只读）          │
├──────────────────────────────────────────────────────────────┤
│ 编排层  状态机 · 双层门禁（pre-execute + guard） · pre-step   │
├──────────────────────────────────────────────────────────────┤
│ 执行层  隔离子代理（planner / implement / verify）· 模型路由  │
├──────────────────────────────────────────────────────────────┤
│ 交接层  coding_handoff · 有界记录 · checkpoint 持久化         │
├──────────────────────────────────────────────────────────────┤
│ 验证层  run_verification · 结构化报告 · 失败回流              │
├──────────────────────────────────────────────────────────────┤
│ 推理层  自动分类 / 配置固定 / 会话覆盖                        │
└──────────────────────────────────────────────────────────────┘
```

### 2.1 编排层：状态机 + 双层门禁

| 机制                          | 位置                                  | 作用                                                                   |
| ----------------------------- | ------------------------------------- | ---------------------------------------------------------------------- |
| `coding_stage`                | `src/preset.ts` → `src/core/state.ts` | 请求查看或推进阶段，由 `checkAdvance` 判定                             |
| `tools/pre-execute` waterfall | `src/preset.ts`                       | 返回 `{ kind: 'deny', reason }`，reason 含当前阶段、允许阶段与补救动作 |
| `ctx.tools.guard()`           | `src/preset.ts`                       | 同一条规则注册为单调拒绝，pre-execute 放行后仍然生效                   |
| `agent/pre-step`              | `src/preset.ts`                       | 注入当前阶段契约与状态；跳过门禁时拒绝该 Step                          |

门禁只用 `deny`，不用 `ask`：`ask` 把调用转进审批通道，语义变成「问用户允许不允许」，而阶段门禁是确定性规则，模型需要看到 `Error: <reason>` 并据此调整行为。两层分工：waterfall 负责友好拒绝和可操作提示，guard 是最后的安全边界；真实派发顺序是 pre-execute →（ask）→ `checkGuards` → 派发，所以即使别的监听器先返回 `allow`，guard 仍然拒绝。两层共用同一个 `checkTool` 判定函数，判定结果不会漂移。

阶段门禁条件（`checkAdvance`）：

| 目标阶段    | 条件                                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`      | 至少一次成功的只读或检查观察（`requirementsObserved > 0`）；codex 模式还要求 handoff 里已有 goal；任务特别大（子任务超过十个或依赖链一次验证跑不完）时按依赖顺序拆成多轮，本轮只做第一批，其余写进 `coding_handoff` 的 `followUps` / `open` 并用 `/coding memory` 交接，下一轮新开会话用 `/coding memory open` 接手，每批任务不超过 handoff 的 8 条上限 |
| `implement` | 存在 `todo_write` 写入的结构化任务单。codex 下任务单严格大于三条时，还要求本会话试过 `delegate_plan`（失败也算）；planner 为 `auto`、主 Agent 自身模型等于 `plannerWorkerModel`、或 `requirePlanner: off` 时跳过 |
| `verify`    | codex 模式下有落盘编辑，且 handoff 里已有验收标准；review 模式不要求                                                                   |
| `deliver`   | codex 模式要求最近一次验证通过（预算耗尽时放行一次 BLOCKED 交付），且 handoff 里有 goal 与验收标准；review 模式要求至少跑过一次       |
| 选工作流    | auto 模式先 `coding_mode` 选择 consult / review / codex                                                                                |

回退（如 verify → implement）不受前向条件限制。模式切换后，若当前阶段不属于新模式，自动回到该模式的首阶段。

auto 模式先做需求分析，再用 `coding_mode` 选定后续工作流；判断不了用哪个工作流时回退到 consult，不让模型在没有依据时自己挑一个。

planner 门禁只挂在 `checkAdvance` 的 `implement` 分支，下列四个豁免都不成立时拒绝：非 codex 模式；任务单条数不超过 `PLANNER_TODO_THRESHOLD`（= 3）；本会话已有 `state.planner` 记录；主 Agent 自身模型等于 planner 路由或 `requirePlanner` 关闭。拒绝原因要求先在 plan 阶段调用 `delegate_plan`，且拒绝本身不写入任何尝试记录。consult / review 不开放 implement 阶段，行为不变（仍由 `stageInMode` 拒绝）。

主 Agent 是否即 planner 由 `src/preset.ts` 的 `leadIsPlanner` 判定：`plannerWorkerModel` 为 `auto` 时直接为真——主代理自己就是 planner，门禁跳过、不读模型选择、也不派发 planner。显式路由时比较 `agent.model.current()` 的 provider 与 model 是否与 `plannerWorkerModel` 全等，读不到或抛错按「不是」处理。`src/core/state.ts` 只接收调用方传入的 `{ leadIsPlanner, plannerGate }` 事实，保持纯函数。

被拒绝时代价明确：`agent/pre-step` 返回 `{ kind: 'reject' }`，Turn 以 `blocked` 结束；被拒绝的 Step 不把消息放回 Inbox，拒绝原因会在下一步契约里重新注入，模型因此知道为什么被拦下。

失败上报在 `src/core/failures.ts`。运行时在八个调度点捕获阻断性异常：`projection`、`restore`、`tool-table`、`reasoning`、`delegate`、`verification`、`handoff`、`command`。

`makeFailure(point, error, language)` 生成 `CodingFailure { point, reason, action, at }`。`reason` 是异常消息，裁剪到 600 字符，空消息记为 `unknown error`；`action` 是该点针对性的下一步，按会话语言 zh/en 渲染，点名的配置字段与操作可以直接照做。

`recordFailure(state, failure)` 同时写入 `failure`（当前未恢复的异常）与一次性 `failureNotice`。`agent/pre-step` 在应用推理等级之后用 `takeFailureNotice` 取走通知，作为一条 `dsh-coding-control` 消息注入本步，形如 `## dsh-coding 运行中断（<点>）` + 原因 + 处理。该环节下一次成功时 `clearFailure(state, point)` 按点清除，所以一个子系统恢复不会掩盖另一个仍存在的异常。重启时 `restoreFromView` 只恢复 `failure`、不恢复通知，用户不会重新收到同一条提示；`statusLine` 显示 `failure <point>`，`checkpointOf` 把 `failure` 随工具结果持久化，旧 checkpoint 没有该字段照旧兼容。这条通道不新增 Turn、不新增事件类型、只在异常时注入一条消息：稳态下没有额外消息，历史不被改写，因此不影响缓存命中率。

启动即失败（worker 路由或依赖缺失）没有下一步可注入，原因与处理写进插件挂载错误，在末尾附一段 `What to do`。

### 2.2 执行层：子代理隔离 + 模型路由

实现阶段，主代理的工具表被 `agent.ctx.tools.restrict({ allow })` 裁剪成 8 个：

```
delegate_implement · coding_handoff · todo_write · bash · pwsh · coding_stage · coding_mode · coding_reasoning
```

表里把 `bash` 与 `pwsh` 都写进 allow-list，因为每个平台只有一个存在，而 `tools.restrict` 会拒绝它不认识的工具名；真正的按平台收窄由 `syncTable` 的 known 过滤完成。

只有实现阶段下发 allow-list；其余阶段 `stageToolTable` 返回 `undefined`，`syncTable` 会 dispose 旧限制回到整表。原因在缓存：请求的 tools 数组排在 messages 之前，阶段间换集合会让整段对话前缀缓存失效（实测进入 implement / verify / deliver 的三步命中率掉到 0–1%）。

`delegate_*` 派发时显式传入：`provider: 'spawn'`（新起子会话，不继承父上下文）、`agentPreset`（子代理的工具白名单，verify 按任务规模在 `dsh-coding-verify` 与 `dsh-coding-verify-instructions` 之间选一个）、`agentOptions.provider` / `agentOptions.model`（配置里的 worker 路由）与 `agentOptions.reasoningEffort`（implement 固定 low，planner / verify 跟随主代理当前等级，路由不提供时省略）、`delivery: 'caller'`（结果只回给本次调用）、`outputSchema`（约束结构化报告）。`outputSchema` 必须落在宿主 `assertObjectJsonSchema` 的子集内：只接受 `type` / `oneOf` / `properties` / `required` / `additionalProperties` / `items` / `enum` / `const` 与注解 `description` / `title` / `default` / `examples`，`maxLength` 之类的关键字会在 `start` 时抛 `JsonSchemaError`、整次派发失败——所以 planner 报告的「300 字符」只写在 `description` 与提示词里，schema 侧无法强制，长度兜底仍是进 checkpoint 前的 600 字符截断。子代理拿到全新的扁平注册作用域，父级 `restrict` 不会带入，因此白名单只能写在组合里。

`delegate_*` 的失败汇报按 `stopReason` 分类，不猜原因：`aborted`（派发被取消）、`max-tokens`（撞到 token 上限）、`refusal`（worker 拒绝执行）、`error`（子会话 turn 出错），以及 `completed` 但没调用 `structured_output`。spawn 后端的 `SubagentResult` 只有 `{ output, structured, stopReason }`，同进程子代理没有 `diagnostic`；`session/event` 与 `agent/*` 又是 agent 作用域过滤（`dsh-session` / `dsh-agent` 的事件注释与 cordis 的 `thisArg` 过滤），lead 的插件收不到 worker 子会话的事件。所以插件读不到子代理的报错原文，只能如实给出「worker 未返回报告 + stopReason + 子会话 id + 下一步」，写入 `state.worker.summary`、工具结果与 `recordFailure` 的原因，并按 600 字符截断（该文本随 checkpoint 持久化）。报告缺失、`summary` 为空都走这条兜底；worker 只输出了正文而没有结构化报告时，正文接在下一步之后，工具结果的 `output` 字段不再重复它。worker 自己回了可用摘要时（包括 `ok: false`）保留它的 `summary`，但进 checkpoint 前同样按 600 字符截断，插件不替它改写结论。

`delegate_plan` 的尝试记账：派发前（模型可用性校验之前）就写入 `state.planner = { route, outcome: 'failed', at }`，所以路由不可用、启动失败或 worker 未完成都不会把 codex 流程锁死——失败也是一次尝试，门禁随即打开；派发结束再按实际结果把 `outcome` 改写为 `completed` / `failed`。门禁只看「有没有尝试」，`outcome` 只用于状态行展示（`planner completed|failed`），不新增 Session 事件，也不进投影字段。

worker 预设的插件列表（`cordis.patch.yml`）就是它们的权限清单。planner / implement / verify 三个角色，verify 另有一个带仓库指令的变体：

| worker         | 实际工具                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| planner        | `read` / `glob` / `grep` / `web_search` / `web_fetch`（只读）                                             |
| implement      | `read` / `write` / `edit` / `glob` / `grep` / `apply_patch` + `AGENTS.md` 仓库指令（`agent-instructions`） |
| verify         | `read` / `glob` / `grep` / `run_verification`（无编辑、无 shell）；默认不注入仓库指令                      |
| verify（条件） | 同一组工具 + `AGENTS.md` 仓库指令（`agent-instructions`）；仅在 codex 且任务复杂时派发到 `dsh-coding-verify-instructions` |

这张表是角色视角。`agent-instructions` 不是工具，只决定 worker 能否看到仓库规则：implement 固定带它（`maxBytes: 65536`）；verify 默认不带，派发前先按 `needsWorkspaceInstructions` 判定，为真才改用内部预设 `dsh-coding-verify-instructions`。判定条件是 `mode === 'codex' && (taskCount >= 2 || changedFiles >= 3)`，`taskCount` 取 handoff 任务与任务单的较大值，`changedFiles` 取会话内记录的改动文件数：多子任务代表跨任务依赖，核查要按仓库约定判断一致性；改动文件达到 3 个代表改动面大，需要仓库规则兜底。该预设和其他 worker 预设一样从对外花名册隐藏，只在 Host 注册表里供 `delegate_verify` 解析。

仓库指令的时效性：worker 每次派发都是新的子会话，`agent-instructions` 在会话启动时读磁盘上的 `AGENTS.md` / `CLAUDE.md`，所以派发时读到的是最新内容；worker 运行中若指令文件被更新，上游会在该 worker 后续 `read` / `write` / `edit` 触碰文件时重新读取，并注入一条 `Updated instructions from: …`，不会每一步都重读。本运行时不缓存指令文本，也不把它写进 handoff、状态（checkpoint）或 worker 提示词；提示词只说「仓库指令已注入，不要再读 AGENTS.md」，且只在带指令的预设上加这一句。`maxBytes` 取 65536，与主预设一致，避免 worker 看到被截断的规则；该上限分别约束用户全局链与项目链，超出时上游会截断并在消息里给出 budget 提示。

手工验证注入是否生效：在 codex 会话完成一个多子任务改动后派发 verify，子代理会话里应出现 `source.kind === 'agent-instructions'` 的 user 消息；把同一场景换成单任务单文件再派发，则不应出现。

模型路由与缺失处理（`src/config/models.ts`）：

- 路由只有一个出口：`resolveWorkerRoute(config, role, lead?)` 按角色读固定字段（`plannerWorkerModel` / `implementWorkerModel` / `verifyWorkerModel`）。字段是 `auto` 时取派发时传入的主代理路由，否则要求正好是 `provider/model`；返回值始终带具体的 `provider` / `model`（外加 `role`、字段名、渲染文本与 `auto` 标记），所以下游 `agentOptions`、checkpoint 与 `planner.route` 的形状不变。
- `auto` 有三条语义。①只在派发时解析一次，跟随主代理（对话框）当前模型，对话框换模型后下一次派发即生效。②解析结果仍要过 `assertWorkerModel`——provider 必须已注册、模型必须在目录里，任一不满足即派发失败，绝不替换成别的路由。③planner 为 `auto` 时视为主代理自己就是 planner，`requirePlanner` 门禁跳过（见 2.1）。
- 主代理模型读不到（`agent.model.current()` 缺失或抛错）时抛 `WorkerModelError`，错误码 `AUTO_UNAVAILABLE`，worker 不启动。
- 显式路由仍按原语义：`preflight` 在挂载时对每个非 `auto` 的角色各解析一次，因此缺失或格式错误直接挂载失败；`auto` 在 `preflight` 里被跳过，因为挂载期还没有 agent 上下文可读主代理模型，解析只发生在派发期。注册表可读时 provider 是否存在也在挂载时检查。
- 模型是否存在要查模型目录，而目录可能需要凭据，所以挂载阶段不判模型：目录不可用时校验延后到派发，不阻塞挂载。
- 派发前 `assertWorkerModel(ctx, route)` 现查现用：provider 不在 `ctx.llm.listProviders()` 里抛 `WorkerModelError`（`PROVIDER_MISSING`）；`ctx.llm.resolveModelInfo` 失败抛 `MODEL_UNAVAILABLE`，并附上 `ctx.llm.listModels` 给出的该 provider 可用模型（目录不可用时列表为空）。
- 错误文案给出配置字段名、当前路由、可用模型与修复位置，并明确「worker 永不回退主代理模型」，`auto` 的失败还会指出主代理模型读不到。失败的那次派发会记进 worker 记录，修好配置后重试原调用即可；同一路由重试只会得到同样的失败。

失败上报：模型校验（`assertWorkerModel`）、`startActivation` 启动、worker 结果异常，以及 worker 跑完但没有完成，都在 `delegate` 点走同一条 `recordFailure` 通道；派发成功时 `clearFailure(state, 'delegate')` 清除。异常仍以工具错误返回给主代理，额外的一次性通知保证用户也看到原因与处理方式。

### 2.3 验证层：语义化验证 + 结构化回流

`run_verification({ kind, scope })` 分五步：

1. 解析命令：先看配置 `verificationCommands["<kind>:<scope>"]` → `["<kind>"]`；否则从最近的 `package.json` 的 scripts 按 `test / build / lint / typecheck` 候选挑选，并按 lockfile 判断包管理器（pnpm / npm / yarn / bun）。
2. 确定目录：`targeted` 与 `package` 用最近的包目录，`full` 用仓库根目录。`targeted` 只有配置了
   `verificationCommands["<kind>:targeted"]` 时才比 `package` 更窄；未配置时两者是同一命令，
   不要连续跑两次。
3. 执行：经 `ctx.subprocess.spawn()` 运行，不硬编码本地执行路径；输出按上限收集。
4. 结构化结果：`passed`、`command`、`exitCode`、`durationMs`、`failedTests`、`errors`、`output`，写入状态机。
5. 回流：失败时 `tools/post-execute` 追加「验证失败 / 回到实现阶段修复」，`coding_stage(deliver)` 与 `agent/pre-step` 据此拦截。

`delegate_verify` 的结构化报告写入 `source: 'worker'` 的验证记录；报告必须给出实际运行过的命令，否则记为失败——交付门禁不接受没有命令证据的「看起来通过」。

命令级超时由 `verificationTimeoutMs` 控制，默认 `360000` ms，`0` 不限制。`executeVerification` 用 `Promise.race` 给 `ctx.subprocess` 句柄的 `done` 加一个截止时间，到点调用 `terminate()` 请求终止，并按 `exitCode: null`、`passed: false` 返回，`errors` 里写明「超过 `verificationTimeoutMs`（N ms）已被终止」。该结果同样经 `recordVerification` 计入失败预算，所以死循环的测试脚本会持续消耗 `maxVerifyAttempts`，最终进入 BLOCKED 交付。超时是命令级的：它约束单次验证子进程的运行时间，不是 `run_verification` 工具调用级的预算。

重试预算与阻塞交付：每次验证结果都只经 `recordVerification(state, outcome, budget)` 记账。失败一次就累计一次 `verificationAttempts`，同时按失败签名区分「在修」和「在重复」——签名 = 排序后的 `failedTests` + 前 3 条 `errors` + `exitCode`，与上一次相同时 `sameFailureCount` 加一。预算来自配置 `maxVerifyAttempts`（默认 5）与 `maxSameFailure`（默认 2），`0` 表示不限制，任一耗尽即写入 `verifyBlocked`。

此后 codex 模式下 `coding_stage(deliver)` 返回 `blocked: true`：推进被放行，但状态记为 `deliveryBlocked`，状态行显示 `BLOCKED after N attempts` 与 `delivery BLOCKED`。`coding_handoff({ reset: true })` 或 `/coding reset` 只清预算（交接记录与最近一次验证结果保留），只有验证通过才会自动清零。

失败上报：验证命令无法启动（命令为空或解析不出可执行命令）或超过 `verificationTimeoutMs` 时，除计入预算外，还会在 `verification` 点记一次失败并注入运行中断通知；普通断言失败仍只走预算与 BLOCKED 路径，不产生该通知。验证通过时 `clearFailure(state, 'verification')` 清除。

### 2.4 投影层：模式选择 + 逐轮卡片 + 阶段胶囊

- 首条消息模式选择：`conversation.hero.options` 注册 `dsh-coding/mode-picker`，仅在空白首页且为 Coding 会话时出现；点选走静默 `/coding set <模式>`，不会先起一轮空对话。
- 会话控制卡片：`conversation.chat.turnTail` 注册 `dsh-coding/turn-card`，每轮一张，显示模式、该模式开放的阶段路径、推理等级与来源、验证状态、任务单进度、改动文件数。最新一张可切换模式，旧卡片冻结在那一轮实际运行的模式与阶段；最新一轮若以 codex 交付并通过验证，卡片提供「结束任务并生成交接文档」按钮：点击先在卡片内二次确认，确认后回流 `/coding memory`，由 Host 写盘，前端不写文件。
- 阶段胶囊：`conversation.chat.node` 以 `coding-stage` 键注册 `ConversationNodeDefinition` 与渲染器，每次 Coding 工具调用处显示该次调用后的阶段与验证。
- 数据源：持久会话投影 `dshCodingStage`（`ctx.sessionProjections`），折叠 `agent-preset/selected`、`tool/call`、`tool/result.meta`（整值 checkpoint）、`command/run`、`turn/end`；`dshCodingReasoning` 另折叠推理等级，并在 `turn/end` 冻结每轮快照。
- 只读：卡片与胶囊没有自定义事件处理，控制动作一律回流为 `/coding` 命令，前端不直接改 Host 状态。视觉：样式集中在 `src/client/styles.ts`，只用 `--dsw-*` 主题 token，不自定义字体、字号与配色。

配置页（`plugins.bundle.config`）：

- `defaultMode` / `language` / `reasoning` 仍是下拉。三个 worker 模型字段也是下拉，首项固定是「自动（跟随主代理当前模型）」（值 `auto`）。
- 页面另有「允许第三方工具」复选框（`allowThirdPartyTools`，默认 `false`，只有值严格为 `true` 才视为开启）与「第三方写工具白名单」多行文本框（`thirdPartyWriteToolWhitelist`，默认 `[]`，页面草稿默认为空文本，每行一个精确工具名）。已保存的名单显示为多行文本时只取字符串项，逐项 trim、去空、去重并保留首次出现的顺序，大小写原样保留；保存时按 CRLF / LF 拆行后做同样的清洗，提交字符串数组，匹配区分大小写并要求精确相等。关闭总开关不会清空文本框，保存仍提交清洗后的名单，白名单保留但总开关关闭时不生效。
- 两个新控件只在 Host 返回的配置值声明对应字段时渲染并提交相应 `set` op；旧 Host 未声明 `allowThirdPartyTools` 或 `thirdPartyWriteToolWhitelist` 时不提交对应 op，避免整次保存因未知字段被拒绝。
- 其余选项来自 Host 的模型目录 `ctx.remote.models.catalog()`：`provider/model` 为值，`provider 显示名 · 模型名` 为标签，顺序沿用 Host 的 provider 分组顺序。这份目录就是对话框模型选择器用的那一份——Host 用 `ctx.llm.listModels` 对每个已注册 provider 现取模型，所以 `cordis.patch.yml` 里静态声明、没有 settings profile 的第三方 provider（如 `qianwen-token-plan`）也在其中；旧方案逐个 `discoverModels` 枚举 provider，对这类 provider 必然拿不到模型。
- `catalog.failures` 显示为页面顶部诊断；空目录或 Remote 缺失时显示错误与「重新加载模型」。
- `auto` 不参与模型目录校验，不需要在列表里找到这一项。手选的具体路由不在目录里时，保留一项并标注「不在当前模型列表」。保存校验只看 `auto` 或合法 `provider/model` 格式。
- 恢复默认把 `DEFAULT_DRAFT` 回填到草稿：`defaultMode`、`language`、`reasoning`、三个模型（`auto`）、`allowThirdPartyTools: false` 与空白的白名单文本，不自动保存。
- 页面顶部固定显示「请保持 Coding 预设全部开启状态，否则本插件无法工作。」；模型提示在无效时为警告色、有效时为普通提示色。

### 2.5 推理层：配置 / 自动分类 / 会话覆盖 × 阶段策略（针对 DeepSeek 优化）

`src/reasoning/reasoning.ts` 在每次模型调用前决定本步的推理等级，分两层。

第一层决定「基础等级」，四个来源按优先级：

1. 配置 `reasoning: low|high|max`：固定所有轮次，此时 `coding_reasoning` 只报告，不接受覆盖。
2. 聊天框选择的 effort（会话覆盖）。
3. `coding_reasoning` 工具（会话覆盖）。
4. 确定性分类器：问答、建议、单文件保持 Low；多文件、模块级审查或重构 High；项目级搭建、重构、审查，以及无法一次修复的缺陷 Max。**每轮重新分类：轮内不再累加，也不继承上一轮**。

第二层是阶段策略 `stageReasoning`，把基础等级映射到当前阶段：

| 阶段 | 等级 | 理由 |
| --- | --- | --- |
| requirements / plan | 基础等级 | 需求分析与拆单是真正需要推理的地方：`auto` 时由分类器动态决定，配置固定时按配置，聊天框选定时按用户选择。 |
| verify | 基础等级 | 与计划同级：读失败输出、判断证据是否成立同样值得推理。 |
| implement | low | 主代理只写 brief 并派发编辑，等级再高也不产生额外价值。 |
| deliver | low；BLOCKED 或上次验证失败时 high | 正常交付只是汇报；阻塞交付要精确说明失败检查、命令与错误。阶段策略最高只到 high，从不使用 max。 |

阶段策略不改变来源判定：`summary()` 把 implement / deliver 的结果报成来源 `auto`，并在 reason 里注明被覆盖的基础等级（如 `base max`）。聊天框选择的 effort 在这两个阶段会被阶段策略覆盖（不报错，等级仍按阶段走）；`coding_reasoning` 工具则直接拒绝在 implement / deliver 设置覆盖并说明原因。离开这两个阶段后会话覆盖仍然有效。

worker 派发带 `agentOptions.reasoningEffort`：implement worker 固定 low；planner 与 verify worker 跟随主代理当前等级。effort id 按 worker 自己的路由解析（`ReasoningController.effortForRoute`，复用 `resolveModelInfo` 的能力缓存）；目录不提供 effort 时省略该字段，避免 provider 直接拒绝让 worker 起不来。

第 2、3 条同属会话覆盖，同级。`agent/inbox/claimed` 在 Host 快照 step selection 之前同步选 effort，`agent/pre-step` 再兜底；选择经 `agent.model.select()` 写入，因此从下一步生效。

### 2.6 交接层：一份有界记录，取代「靠对话记住需求」

子代理有全新上下文，重启与翻页又只回放持久事件，所以阶段之间靠显式记录交接，而不是靠对话历史。`src/core/handoff.ts` 定义这份记录。

字段：`goal`、`delivered`（写成交付记录）、`constraints`、`acceptance`（交付验证标准）、`findings`、`decisions`、`open`、`followUps`（残余风险与后续项）、`tasks`（每项 `goal` / `files` / `acceptance` / `avoid`）、`changes`（`file` + `summary`），外加 `version` 与 `updatedAt`。

读写规则：工具 `coding_handoff` 属于 `stage` 类，每个阶段都能用（implement 阶段的裁剪表也保留它）。省略的字段不改动；列表追加并去重，只保留最新的 `HANDOFF_ITEMS_LIMIT` 条；`goal` 覆盖；`delivered` 同样覆盖，传空串即清除；`followUps` 追加、去重，并按 `HANDOFF_ITEMS_LIMIT` 截断；`tasks` 整体替换；`changes` 按 `file` 合并，后来的摘要更新；`{ reset: true }` 只重置验证预算。

自动写回：planner 返回的 `tasks` 与 summary、implement 报告的文件（记入 `changes`）与 notes、verify 的 findings 由运行时并入，模型不必重复抄写。交付记录没有自动写回：`delivered` / `followUps` 只由模型在 deliver 阶段显式调用 `coding_handoff({ delivered, followUps })` 写入，插件无法替它总结交付内容，也不为交付记录引入第二个真相源（没有新的 Session 事件，也没有新的投影字段）。

持久化与注入：`checkpointOf` 携带交接记录（与 `verifyAttempts` / `verifyBlocked` 同批），`restoreFromView` 在重启与翻页时读回；`agent/pre-step` 用 `handoffDigestForStep` 注入摘要（去掉任务单、保留已改文件），摘要里因此多出 `delivered: …` 与 `follow-ups: …` 两行；这两行排在 `constraints` / `done` / `decisions` / `findings` / `open` 之后，超出 `HANDOFF_DIGEST_LIMIT` 时先丢交付记录，保证每一步仍能看到当前任务的约束、验收标准与已改文件。

三个 worker 的提示词用 `handoffForWorker` 按角色裁剪：planner 拿 goal / delivered / constraints / 验收标准 / findings / 待答问题；implement 另加 decisions、任务清单与待答问题；verify 拿 goal / 验收标准 / changes / decisions / findings。为控制提示词体积，只有 `plan` 与 `implement` 分片渲染 `Delivered:` 段，`verify` 分片保持原样。

上限与校验：

| 常量                     | 值   |
| ------------------------ | ---- |
| `HANDOFF_TEXT_LIMIT`     | 600  |
| `HANDOFF_ITEMS_LIMIT`    | 10   |
| `HANDOFF_TASKS_LIMIT`    | 8    |
| `HANDOFF_CHANGES_LIMIT`  | 20   |
| `HANDOFF_DIGEST_LIMIT`   | 1200 |
| `HANDOFF_WORKER_LIMIT`   | 2000 |

持久 JSON 一律经 `asHandoff` 重校验，版本不符或形状损坏按「无记录」处理。新增字段复用现有上限（`delivered` 走 `HANDOFF_TEXT_LIMIT`，`followUps` 走 `HANDOFF_ITEMS_LIMIT`），没有新增常量，也没有 bump `HANDOFF_VERSION`；旧 checkpoint 缺这两个字段时，`asHandoff` 补 `followUps: []`、`delivered: undefined`，记录照旧可用。

门禁：codex 模式下 `plan` 前必须有 goal，`verify` 前必须有 acceptance，`deliver` 前两者都要有。状态行的 `handoff goal=set|missing, acceptance=N` 就是这一判定的可见形式。

### 2.7 上下文生命周期：谁在什么时候拿到什么

插件不把所有规则塞进一段全局系统提示词，也不靠对话历史传递需求：每一步真正进入模型请求的上下文，都来自下面四类载体之一。这一节记录它们的作用域、写入路径与有损位置。

| 载体         | 位置                                 | 作用域                     | 写入与读取                                                                                                                   |
| ------------ | ------------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 阶段契约     | `src/core/contract.ts` 的 `stageContext` / `stageReminder` | 单个 Step | `agent/pre-step` 以 `dsh-coding-stage` 消息注入。整段契约 = 模式契约 + 阶段路径 + 当前 stage + `statusLine` + handoff 摘要 + 上一次被拒原因；同一阶段的后续步只注入提醒 = 阶段路径 + 当前 stage + `statusLine` |
| 交接记录     | `src/core/handoff.ts`                | 跨阶段、跨轮、跨重启       | 模型经 `coding_handoff` 写、运行时按 worker 报告并入；随 checkpoint 持久化，有界                                         |
| 结构化任务单 | `todo_write` 产生的 `todo/write` 事件 | 单个会话的 plan / implement | 事件折叠进内存态 `state.plan`，进度又由 checkpoint 的 `planItems` / `openPlanItems` 进入投影                              |
| worker 报告  | `outputSchema` + `asWorkerReport`    | 一次派发                   | 校验后写回交接记录（或验证记录）与 `state.worker`，再进入下一步的契约                                                     |

结构化任务单还有一层运行时提醒：Coding 预设的 `tool-todo` 配置启用了 `reminder`（每 16 个
assistant step 一次、单条上限 4096 字符）。它只在 `todo_write` 对该 agent 可见时注入一条
`todo-reminder` 来源的清单核对提醒，不改变 `state.plan` 的折叠逻辑，也不参与门禁判定；作用
是让模型在连续多步没有更新清单时重新对齐进度，避免 implement 门禁读到过期的任务单。

阶段之间：契约分「整段」与「提醒」两种注入，由 `needsFullContract` 判定。整段契约在上述载体变化时注入：mode 或 stage 变了、交接记录被写过（`handoffRevision` 变化）、上一步的门禁拒绝要带到下一步，以及每隔 `CONTRACT_REFRESH_STEPS`（20）步兜底重发一次（防止压缩把历史里的规则吃掉）。其余步只注入 `stageReminder`：阶段路径 + 当前 stage + `statusLine`，`auto` 模式再多一行「还没选工作流」的待决提示。原因是 DSH 会把会话历史在后续每一步重发——整段契约一旦写进历史就一直在，逐步重复只会让它被反复计费；而真正会变的只有状态行。压缩（`compaction/summary`）会遮蔽更早的历史，可能把整段契约一起吃掉，所以收到该事件时把 `contractAge` 置满，下一步强制整段重发，而不是等 20 步的兜底。跨阶段带过去的仍只有交接记录——模型写进 `coding_handoff` 的内容经 `handoffDigestForStep` 进入整段注入的 `## Handoff` 段（任务单已由 `todo_write` / `delegate_plan` 的结果给过、摘要不再重复；已改文件保留在摘要里，交付阶段要据此写出文件清单，压缩后尤其需要）。

子代理之间：每个 worker 都是新作用域。spawn provider 不继承父上下文，每个 worker 拿到全新的扁平注册作用域；提示词在派发时现拼：自包含 brief + 本角色 handoff 分片（`handoffForWorker`）+ 状态行（planner 与 verify）+ handoff 里没有 tasks 时附上的任务单文本（implement 与 verify）。回报写回：planner 的 `tasks`（整体替换）与 summary 记入 `findings`；implement 的 `changes`（按 `file` 合并）与 notes 记入 `findings`，同时更新 `files` / `edits` 并清空旧的验证结果；verify 记 `source: 'worker'` 的验证记录与 `findings`。worker 之间共享的是记录，不是对话：同一时刻只有一个 worker 槽位，`state.worker` 仍在运行中时并发派发直接报错。派发失败（模型不可用、启动失败、worker 未完成）走 `recordFailure`，下一次 `agent/pre-step` 用 `takeFailureNotice` 注入一条一次性通知，成功后 `clearFailure` 清除。worker 未完成时原因写入 `state.worker.summary`（stopReason + 子会话 id + 下一步，没有可用报告摘要时再附 worker 正文，见 2.2 的失败汇报），不再出现空原因。

跨轮：内存缓存 + 每步重新渲染。活跃 Agent 的状态是内存缓存（`CodingStateStore`，`WeakMap<agent>` 加 `bySession` 索引），不写进对话；每步都重新渲染并注入状态行（整段契约按上面的签名规则重发），所以下一轮第一步看到的是当前的 stage、任务进度与验证状态，而不是上一轮的对话摘要；交接记录摘要随整段注入出现。`/coding stage <name>` 用 `agent.steer` 注入一条控制消息，从下一步生效；`/coding <mode>` 用 `agent.followup` 起新一轮；`/coding set <mode>` 只改状态、不起 Turn。

跨重启 / 重开：状态是缓存，Session 日志是真相。`agent/created` → `restore()` → 读投影 `dshCodingStage` 的 `stateOf` → `restoreFromView`；投影里既没有 checkpoint 也没有任务单（全新会话）时不做恢复。恢复 mode / stage / plan / checkpoint（`handoff`、`verification`、`verifyAttempts`、`verifyBlocked`、`worker`、`planner`、`files`、`edits`、`runId` / `turn` / `step`），并把 `requirementsObserved` 至少置 1；`contractSignature` / `contractAge` / `handoffRevision` 非持久化，恢复后从「未整段注入」开始，下一步必然拿到完整契约：checkpoint 证明上一段会话已经勘察过工作区。明确不恢复 `refusal` / `lastRefusal`（旧的门禁拒绝不能阻塞重启后的第一步）与 `failureNotice`（原因已经通知过一次）；`failure` 本身随 checkpoint 恢复，但不再重复通知。失败签名计数归零——重启无法知道上一次的失败签名，`sameFailureCount` 与 `lastFailureSignature` 从头开始，`deliveryBlocked` 也回到未阻塞。

`planner` 尝试随整值 checkpoint 持久化（`checkpointOf`），由 `restoreFromView` 读回：旧 checkpoint 没有该字段视为「本会话未尝试」；形状畸形（缺 `route`、`outcome` 不是 `completed` / `failed`、`at` 不是数字）时 `asCheckpoint` 整值拒绝，而不是静默丢弃。有尝试时状态行多一段 `planner completed|failed`。

有损点写在这里，避免被误判成投影丢失：

1. worker 的迭代过程与被读文件的完整内容；
2. lead 的中间推理（它只需要工具结果与交接记录）；
3. 验证命令输出全文：状态与 checkpoint 只留 `failedTests` 与 `errors`；
4. `transitions`：只在内存里保留，上限 40 条；
5. 交付记录内容：`delivered` / `followUps` 是模型自述，插件只校验形状、去重与长度；
6. turn 快照只有 mode / stage / verification / planItems / openPlanItems / edits，不含交付记录——交付记录只存在于 checkpoint 的 handoff 里；
7. 交接文档是本轮状态的快照，不含对话正文、worker 迭代过程与验证输出全文；下一轮续接仍以 `coding_handoff` 的实时记录为准。

上下文预算：会话历史在当前 DSH 实现里是累积的——注入的阶段契约、工具结果与调用参数会留在历史里，并被后续每一步重发，直到被压缩替换。所以契约只在变化时整段注入（其余步一行提醒，每 20 步兜底重发），并且 Coding 预设在自己的隔离组里打开自动压缩：`compaction-basic` 的 `auto: true`，阈值 `thresholdRatio: 0.65`（路由窗口约三分之二；阈值越高压缩次数越少、历史重写越少，代价是单次 prompt 更大），摘要输出上限 `maxTokens: 8192`；压缩触发时 `tool-result-pruner` 把超长工具结果裁到 `thresholdChars: 4096` / `headChars: 1200` / `tailChars: 1000`。压缩只替换对话历史，阶段、任务单、验证记录与交接记录都在整值 checkpoint / 投影里；门禁与状态推进不读历史，所以压缩不会改变当前阶段、放行或拒绝任何门禁，下一步仍会重新注入当前阶段契约与状态行。

一次完整往返：

```text
用户消息
  └─ agent/pre-step：变化时注入整段契约（+ statusLine + handoff 摘要），其余步只注入 statusLine 提醒
      └─ 模型工具调用
          ├─ 门禁判定（pre-execute waterfall → guard）
          ├─ delegate_* 派发：brief + 本角色 handoff 分片 + 状态行 → worker 结构化报告
          │    └─ 报告写回 handoff（tasks / changes / findings）与状态
          └─ coding_stage / coding_handoff / run_verification
              └─ 工具结果携带整值 checkpoint（handoff 在其中）
  └─ deliver 阶段：coding_handoff({ delivered, followUps }) 写回交付记录
      └─ turn/end 冻结本轮卡片
下一轮 → agent/pre-step 再次注入，handoff 摘要里就有上一轮的 delivered: … / follow-ups: …
```

### 2.8 交接文档：把本轮结果落成一篇 Markdown

`/coding memory` 把本轮状态机与交接记录写成一篇中文 Markdown，落到 `<会话 cwd>/.agents/memory/<UTC YYYYMMDD-HHmmss>-<清洗后的会话标题>.md`。

触发条件：会话控制卡片只为「最新一轮（live）+ codex 模式 + 该轮冻结阶段为 `deliver` + 该轮验证通过」的轮次渲染「结束任务并生成交接文档」按钮（英文 `End task & write handoff`）；历史轮、非 codex 轮、验证未通过或 BLOCKED 交付的轮次没有按钮。点击后进入卡片内二次确认（「确认生成」/「取消」），不是系统弹窗；确认后经 `remote.commands.execute(sessionId, '/coding memory', [])` 回流 Host。

写入路径：`/coding memory` → `src/commands/memory.ts` 的 `writeMemoryDocument` → 从 `agent.ctx` / 插件 `ctx` 取 `fs` 服务 → `fs.resolve('.agents/memory/<文件名>', { cwd, signal })` 得到 `{ targetKey, displayPath }` → `fs.writeText(target, content, { kind: 'createIfAbsent' }, signal, policy)`。DSH 的写入实现会 `mkdir(dirname, { recursive: true })`，所以 `.agents/memory` 不存在时自动创建。命令处理器是 async：结果以 `command/done` 的 `{kind, text}` 持久记录，成功收据是 `handoff document written: <displayPath> (session <sessionId>)`。

空记录守卫：拿到 `fs` 服务、确认会话 cwd 之后、组装文档之前，先判定本会话有没有可归档记录——`handoff` 的 `goal` / `delivered` 非空，或 `constraints` / `acceptance` / `findings` / `decisions` / `open` / `followUps` / `tasks` / `changes` 任一非空，或 `plan` 有条目，或 `files` 非空，或 `verification` 已定义。纯阶段轨迹（`transitions`）不算记录。命中「没有记录」时不组装、不写盘，直接返回 `{ ok: false, reason, action }`，一个文件都不写，收据提示改走 `/coding memory open` 接手上一轮文档（中文原因：本会话还没有可归档的任务记录；文案在 `src/commands/command-text.ts`）。

文件名：`memoryFileName(title, at)` 把 UTC 时间戳 `YYYYMMDD-HHmmss` 放在最前，再接清洗后的会话标题，扩展名 `.md`——时间在前，`listDir` 的名字字典序即时间序，取最新一篇不需要索引文件。标题取 `sessionTitle` 服务的 `get(session).title`（`SessionTitleSnapshot.title`），服务缺失、抛错或读到空串时回退 `handoff.goal`，再回退 `session`。

清洗规则：Windows 非法字符 `<>:"/\|?*` 与控制字符换成空格；空白与 `.` 折叠成 `-`；连续 `-` 合并并去掉首尾 `-`；再按码点截到 `MEMORY_TITLE_LIMIT`（40 字符，不切出半个代理对）；清洗后仍为空用 `session`。重复点击各写一篇新文件，`createIfAbsent` 不覆盖已有文件。

读取（跨会话接手）：`/coding memory open [关键词]` → `readLatestMemory`：`fs.resolve('.agents/memory', { cwd, signal })` 得到目录目标 → `fs.stat` 确认是目录 → `fs.listDir(dir)` 列出目录项 → 只保留文件名形如 `<YYYYMMDD-HHmmss>-…md` 的普通文件（给了关键词时再按文件名不区分大小写过滤）→ 按名字降序逐个 `fs.readText(target, signal)` 读出正文，跳过没有任何记录章节的空快照与读不出来的候选，取第一篇有记录章节的文档（没有任何记录可取、且过程中有候选读不出来时按读盘失败返回，不把坏文件当空存档）→ `compactArchive` 把正文裁成文档头加七节（目标、验收标准、交付记录、后续跟进、待答问题、改动文件、未并表的改动路径；后两节同组——`改动文件` 来自 `handoff.changes`，`未并表的改动路径` 是 worker 报过但没并进 `changes` 的文件；七节全缺或全文没有 `## ` 标题时用整篇原文）→ 注入前先判 `typeof agent.inject === 'function'`，宿主不提供时返回 error 收据（原因里带文档路径），不注入、也不改用 `agent.steer`（那会开一轮，与被动加载语义冲突）→ 注入前用 `agent.inbox.nextStep` 配 `isArchivedHandoffNotice` 认出本会话 pending 的同源快照，并对每条 `agent.inbox.remove(message.id)` 清掉，所以连续两次 `open` 只留最后一篇，inbox / `nextStep` / `remove` 缺失或抛错都不影响命令成功 → `agent.inject(controlMessage(text, 'archived handoff: <文件名>'))`：只把这段上下文挂到下一次 pre-step，不唤醒 driver，所以空闲会话执行后不会自动起一轮；若执行时某次请求的 pre-step 已领取这一步的上下文批次，注入顺延到下一次步边界（宿主契约），收据仍报成功。

记录章节：只有目标、约束、验收标准、交付记录、后续跟进、决策、发现、待答问题、任务清单、交接任务（planner）、改动文件、未并表的改动路径、验证这 13 章算「有记录」；`## 下一轮怎么接`、`## 阶段轨迹` 与其它标题都不算。所以只有表头与「下一轮怎么接」的空快照会被跳过、接着读更早的一篇；归档里全是空快照且都能读时按空存档返回（`no handoff document under .agents/memory`），有候选读不出来时按读盘失败返回。

注入文案说明这是存档快照、只读，已作为下一次模型请求的上下文提供，不会自行开始工作，等用户的下一条指令；实时状态以 `coding_handoff` 与当前状态机为准，要求从目标、验收标准、交付记录、后续跟进开始接手，不要自行开始任务、不要自行枚举或查找 `.agents/memory` 下的其它存档、不重做已记录为交付的工作。正文夹在 `--- begin archived handoff document: <文件名> ---` 与对应的结束标记之间，尾部带一行 `Full document: <displayPath>`，是唯一允许读的存档路径，只有需要被裁掉的章节时才读全文。成功收据是 `handoff document loaded: <displayPath>`。接手不改变 stage / mode、不改状态机、不新增 Session 事件，只在用户显式执行命令时发生。

内容：标题与头部（会话、生成时间（UTC）、工作目录、模式 / 阶段、轮次、状态为正常交付或阻塞交付（BLOCKED）），随后按「有内容才输出」追加章节：目标、约束、验收标准、交付记录、后续跟进、决策、发现、待答问题、任务清单、交接任务、改动文件、未并表的改动路径、验证、阶段轨迹，以及固定的「下一轮怎么接」。空章节整节省略（不写「无」）。文档只取状态机与 `coding_handoff` 记录加会话头部（cwd / sessionId），不回读对话正文，也不新增 Session 事件；超过 `MEMORY_LIMIT`（20000 字符）截断到最后一个完整行，并标注「文档已截断」。

失败处理：写入侧缺 `fs` 服务、会话没有 cwd、写入抛错（同名文件已存在、沙箱不允许等）；读取侧缺 `fs` 服务、无 cwd、目录尚不存在（首次使用）、目录为空。以上都收成 `{ ok: false, reason, action }`，命令渲染为 `{kind:'error', text: '<原因> — <处理>'}` 收据，不抛未捕获异常：目录不存在或为空报 `no handoff document under .agents/memory`（不当作文件系统故障），关键词无匹配报 `no handoff document matches "<关键词>"`；`listDir` 失败，或一条记录都没取到且过程中有候选 `readText` 失败，收成读盘失败收据（单个候选读不出来、但更早一篇可用时直接跳过）；卡片侧失败显示「未能生成交接文档，请重试或执行 /coding memory。」。

边界：按钮只生成文档，不结束会话、不改变 stage / mode、不停止任何运行时状态；需要收尾任务时按原有方式让本轮正常结束。

### 2.9 `/coding` 命令文案与语言

用户可见文案集中在 `src/commands/command-text.ts`，按会话语言输出中文或英文。

- 文案表：`commandText(language)` 覆盖 `/coding` 主命令（状态、重置、`memory` 写入 / 读取、未知阶段与模式、阶段与模式切换、门禁拒绝、异常收尾、命令描述与 `input.hint`）；`initText(language)` 覆盖 `/coding init`（空项目、`FS_STALE_VERSION`、无模型、无可用章节、headline 与 notes、后台立即回执、完成 / 失败通知与通知摘要）。
- 语言来源：`src/language/language.ts` 的 `resolveHostLanguage`——插件 `language` 配置 → DSH 界面 locale → 系统语言 → 宿主 locale，`src/preset.ts` 的 `currentLanguage()` 是唯一入口。英文文案是既有回执的逐字文本、中文为翻译，所以升级不会改变英文用户看到的字符串。
- 提示词语言：`languagePrompt()` 同时规定代码注释与提交信息用会话语言，标识符、命令与报错原文保持原样不翻译；改这句要同步 `test/language.test.mjs`。
- 取文时机：命令描述与 `input.hint` 在 `ctx.inject(['commands'])` 注册时取一次语言，运行中切换界面语言需重启 DSH 才生效；回执则每次命令调用都按当时的语言出文。
- `/coding init` 的 `language` 依赖：可选、缺省 `zh`；直接构造处理器（测试、二次开发）时保持既有中文回执，preset 接线显式传 `() => currentLanguage()`。
- 边界：模型面向的契约（`src/core/contract.ts`、阶段上下文、worker 提示词、`controlMessage` 注入正文）保持英文；fs 与模型抛错原文不翻译，只翻译插件自己的原因与处理办法。客户端卡片文案仍由 `src/client/locales.ts` 按 DSH 界面语言提供。

### 2.10 `/coding init`：用模型生成项目级 / 模块级文档

`/coding init [-update] [-modules]` 生成或增量更新 `AGENTS.md`。正文由本会话当前模型撰写，插件只负责结构、上限与写盘守卫。

1. 入口与参数：唯一的入口是 `/coding` 的 `init` 子命令（独立的旧命令已删除）；不带参数时缺文档就生成、已存在就跳过并提示 `-update`，`-update` 做章节级增量更新，`-modules` 逐个模块处理模块级文档。命令注册在 `src/preset.ts` 的 `/coding` 处理器里（那里才有 `ctx.llm`、`agent` 与沙箱策略），`src/index.ts` 不再注册它；命令层只做轻量预检与回执（`src/commands/coding-init-async.ts`），真正的生成与写盘在后台跑（`src/commands/coding-init.ts`），`/coding` 的 `description` 与 `input.hint` 同步列出该子命令。
2. 空项目闸门：`listSourceFiles`（`src/docgen/project-scan.ts`，复用既有源码扩展名与排除目录、带深度与文件数上限）找不到任何源码文件时，命令只回一行「未检测到代码文件，已跳过：/coding init 需要项目里至少有一个源码文件。」，既不扫描模块，也不读写文档、不调用模型；同一份枚举结果也是模型上下文里的代码摘录来源。
3. 模块边界最多两级：启发式模块探测（`scanProject` 的 `walkByHeuristic`）用 `moduleDirOf` 把三段及更深的候选目录收敛到它的二级祖先目录，所以 `src/http`、`src/http/lib`、`src/http/test`、`src/http/api` 只算一个模块 `src/http`——否则每层子目录都会被当成独立模块，模块文档数量与「模块索引」会随目录深度爆炸。显式 workspace 声明（`pnpm-workspace.yaml`、`package.json` 的 `workspaces`、`lerna.json` 等）走 `walkByPatterns`，其模块路径保持原样、不做收敛：显式声明本身就是使用者划定的模块边界。无 manifest 的二级目录仍生成 `kind: 'unknown'`、`name = basename`、`entries: []` 的模块事实，证据不足照旧省略而不猜测。
4. 模型输入（五项，全部有界）：现有文档正文（更新时）、项目事实与确定性草稿、源码与 README / docs 的有界摘录、变更文件列表（更新时）、模块路径与模块内文件（模块级）。组装在 `src/docgen/doc-context.ts` 的 `buildDocPrompt`：整份 user 文本上限 `DOC_CONTEXT_TOTAL_LIMIT`（60000 字符），单个文件摘录 `DOC_CONTEXT_EXCERPT_CHARS`（2500 字符），参与摘录的源码文件最多 `DOC_CONTEXT_MAX_FILES`（24 个），README / docs 与贡献指南另取固定篇数；超限一律带截断标记硬截断，不会把整仓塞进提示词。该模块是纯模块，不 import `node:fs`。
5. 模型路由：走本会话当前模型（`leadRouteOf(agent)` → `ctx.llm.prepareCall` → `prepared.stream` → `BlockAssembler`，实现在 `src/docgen/doc-model.ts`，输出上限 8000 token）。只读提示，不派子代理、不进对话 Turn、不新增配置字段或 worker 预设，也没有任何回退路由：模型读不到、调用失败、流被中断或截断、正文为空都收成 `ok:false`，命令层收成 error 回执（`模型生成失败：<原因> — <处理>`，异步路径下由后台通知送回会话），且一个文件都不写，绝不静默回退成模板渲染。
6. 按章节分批生成：整篇长文档一次性生成会撞上路由 8000 token 的输出上限，所以先用纯函数 `planSectionBatches`（`src/docgen/agents-doc.ts`）把本次允许撰写的章节按原顺序切成连续批次，每批至多 `BATCH_MAX_SECTIONS`（4）章。项目级新建 = `PROJECT_WRITABLE_SECTIONS`（`PROJECT_SECTIONS` 去掉插件自有的「模块索引」）12 章 3 批；模块级新建 / 更新 = `MODULE_SECTIONS` 10 章 3 批；项目级更新 = 本次允许改写的章节（通常 1 批）。每批提示词只列本批章节（`buildDocPrompt` 的可选 `sections`），并加一条「只输出列出的这几章、本批 60 行以内（约 2-3k token）」的硬规则，单批输出因此落在 2-3k token 量级；不传 `sections` 时提示词与不分批时逐字一致。分批器只做切片：不重排、不去重、不丢章节，空数组返回空数组；各批正文去空白后按批次顺序用空行拼接。拼接结果仍只走一次 `composeGeneratedDoc`（新建）或一次 `applyModelSections`（更新），零占位符、`MAX_DOC_LINES` 150 行上限、模型无可用章节即失败等既有语义不变。任一批失败立即整体失败，reason 前缀 `第 N/M 批：`。
7. 书写风格：`buildSystemPrompt(kind, sections?)`（`src/docgen/doc-context.ts`）在硬性规则之后、「参考章节」清单之前固定带一节书写风格规则，共六条——写给要接手这个仓库的人看；先写目标与可验收结果，再写做法；说人话，不写空话与自夸；每条规则给出理由或后果；不写「可能」「建议考虑」这类模糊表述；命令、路径、字段名与报错保持原文。六条在分批与非分批两条提示词路径里逐字相同，位置也不变；它只约束 `/coding init` 生成的 `AGENTS.md` 正文，不影响 `/coding` 命令回执，也不新增配置项。
8. 输出合并（不套固定模板）：最终文档 = 插件标题行 `# AGENTS.md — <name>`（模块文档再前置一行 `> 上级：…`）+ 模型返回的 `##` 章节（保留模型顺序）+ 插件按模块事实生成的「模块索引」表。模型没返回的模板章节不补写，也不按模板章节表重排；同名章节只保留第一次出现，模型自带的「模块索引」一律丢弃。模板渲染 `renderProjectDoc` / `renderModuleDoc` 只作为提示词里的「参考草稿」，从不充当写盘骨架。更新保留旧文档的章节顺序与模型未返回的章节；模型返回的已有标题仅在被允许替换时替换（项目级 = 受影响章节，由 `affectedProjectSections` 判定；模块级 = 模块章节表），新标题按模型顺序追加到末尾，没有可应用章节时整篇不动。写出前 `scrubPlaceholders` 按行清除 `<!-- TODO: 待补充 -->` 与 TODO 占位行，再经 `isEmptyDocBody` / `pruneEmptySections` 把清空后的章节整节删除，所以写出的文档零占位符；生成由 `composeGeneratedDoc`、更新由 `applyModelSections` 组装，结果统一截断到 `MAX_DOC_LINES`（150 行）。回执不再统计「待补充」数量。
9. 异步编排：命令只做同步可判的轻量预检——空项目（`listSourceFiles` 找不到源码文件）与读不到本会话模型（`checkDocRoute`）直接同步回执、不启动后台；其余情况立刻交回「已开始文档生成（后台执行；模型 <route>）。完成或失败后会在会话里反馈。」，界面不再卡在同步等待。后台任务优先借 `agent.runMaintenance(signal => …)` 的宿主维护名额；agent 忙到同步抛错时退回普通 detached Promise + 独立超时（`BACKGROUND_TIMEOUT_MS`，默认 10 分钟）。每个 agent 同时只允许一个在途任务，重复触发同步回一句提示。完成或失败经 `agent.followup(controlMessage(text, '文档生成回执'))` 送回会话，正文写明结果、写出的文件 / 模型路由或失败原因与下一步，并注明「这是运行时回执，无需调用工具，也不要改动任何文件」。后台任务不使用命令 payload 的 signal（命令 settle 后它会被 abort），只用运行器给的 maintenance signal 或独立超时；任务与通知的 rejection 一律吞掉，不产生 unhandled rejection。
10. 两阶段写盘与 fs 守卫：所有模型调用（模块文档 + 项目级文档）都成功后才按「模块文档 → 项目级文档」顺序落盘，任一失败就提前返回、不产生半成品（任一批失败时也还没往写盘队列写任何东西，拿到的是整份失败而不是半份文档，重跑一条命令即可重试）。读写都走 `ctx.fs` 的 `resolve` / `stat` / `readText` / `writeText`：新建用 `{ kind: 'createIfAbsent' }`，覆盖用 `{ kind: 'replaceIfVersion', version }`，沙箱策略（`sandboxPolicy.resolve({ session })`）原样透传。生成期间文档被人改过时报 `FS_STALE_VERSION`，换成「文件在本次生成期间被修改（FS_STALE_VERSION），未覆盖；请重试 /coding init -update。」回执，而不是覆盖。非 git 仓库不报错：`-update` 改用根文档 mtime 当基线比对本地文件，回执说明未使用 diff。
11. 回执格式：单行首句是本次主操作，多行时逐条追加模块结果与说明。生成写 `已生成 AGENTS.md（模型 provider/model）。`；更新写 `已更新 AGENTS.md（章节：快速开始、目录结构；模型 provider/model）。`；跳过写 `AGENTS.md 已存在，已跳过。如需更新请用 /coding init -update。`；模块级按路由聚合成 `已生成模块文档：packages/a（模型 provider/model）。`，插件自己回写索引时附 `已回写「模块索引」。`，有写盘再补一行 `共写入 N 篇文档。`，不再统计待补充数量。忙时重复触发回 `已有一个文档生成任务在运行；完成或失败后会在这里反馈，请稍后再试。`。

## 3. 阶段化交付契约

交付契约按阶段拆成五段（`src/core/contract.ts`），随 `agent/pre-step` 注入，而不是塞进一段全局系统提示词。

| 阶段         | 要点                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requirements | 确认目标、交付物、约束；读 AGENTS.md 与目标文件；只读；区分「读到的」与「推断的」——选定解读写进 `decisions`、未决写进 `open`、结论依赖的假设写进 `findings`（后续阶段从这里读，不重新推导）；需求有歧义先列多种解读与代价再问，有更简方案先指出，发现代码与需求矛盾先暂停澄清；用 `coding_handoff` 记录 goal / constraints / acceptance（codex 无 goal 不能进 plan） |
| plan         | 目标与可观察验收；若 handoff 已有 `Delivered` 段，按续接轮处理（从该记录与 follow-ups 出发，不重做上一轮）；`delegate_plan` 输出单一职责子任务，并自动并入交接记录；每个子任务写清目标、涉及文件、验收标准、不碰的范围；一次性需求不做抽象与可配置性，更简方案优先；把目标转成可执行检查写进任务 `acceptance`（缺陷=复现用例、新校验=异常输入、重构=既有测试）；`todo_write` 小改单文件 1–3 步、多文件 4–6 步，严格大于三条必须先 `delegate_plan`（派发失败也算尝试；planner 为 `auto`、主 Agent 是 planner 路由或 `requirePlanner: off` 时豁免） |
| implement    | 主代理不能编辑；给 worker 自包含任务并带上交接的 goal / constraints / 验收标准；brief 必须写明边界与编辑纪律（只改任务相关行、不顺手重构或重排、匹配现有风格、只删本次引入的失效导入、原有死代码只报告不删除）；worker 报告的文件自动并入 changes，编辑数决定验证门禁；改动触及对外行为时，把受影响的文档更新作为任务单一条派发（内部重构与只改测试不要求） |
| verify       | 先窄后宽；先有 acceptance 才能进入；按计划声明的 acceptance 逐条核（缺陷看同一命令红转绿、重构看既有套件全绿、新校验看异常输入失败），没触达改动的绿灯不算证据；失败按预算记账，耗尽后 deliver 只能 BLOCKED；不得声称未运行的检查 |
| deliver      | 需 goal + acceptance；结束前用 `coding_handoff({ delivered, followUps })` 写回交付记录（下一轮与重开的会话读记录，不读本轮正文）；先结论、再文件路径、再验证证据与残余风险；对着记录汇报：需求阶段的 goal、计划的边界、验证引用的 acceptance，并说明哪条验收有证据；BLOCKED 交付只报失败证据；交付成功后提示同一方向可继续、换方向再开新会话接手下一个任务，可一键生成交接文档（`/coding memory`，卡片上也有按钮） |

## 4. 配置参考

| 字段                    | 必填                             | 默认   | 说明                                                                                                    |
| ----------------------- | -------------------------------- | ------ | ------------------------------------------------------------------------------------------------------- |
| `defaultMode`           | 否                               | `auto` | 新会话初始模式                                                                                          |
| `plannerWorkerModel`    | 是（`auto` 或 `provider/model`） | `auto` | `auto` 派发时跟随主代理当前模型；也可填一条 pro 路由负责勘探与拆分任务                                  |
| `requirePlanner`        | 否                               | `complex` | `complex` / `off`；`complex` 时 codex 任务单严格大于三条必须先 `delegate_plan`，`off` 关闭该门禁。非 volatile，只能在插件包配置里改 |
| `implementWorkerModel`  | 是（`auto` 或 `provider/model`） | `auto` | `auto` 派发时跟随主代理当前模型；也可填 `provider/model`                                                |
| `verifyWorkerModel`     | 是（`auto` 或 `provider/model`） | `auto` | `auto` 派发时跟随主代理当前模型；也可填 `provider/model`                                                |
| `language`              | 否                               | `auto` | `auto` 跟随 DSH 界面 → 系统语言 → 宿主 locale                                                           |
| `reasoning`             | 否                               | `auto` | `auto` 每轮分类；`low`/`high`/`max` 固定基础等级；implement 固定 low、deliver 按是否阻塞取 low/high（阶段策略优先） |
| `allowThirdPartyTools`  | 是/volatile                      | `false` | 第三方工具总开关；关闭时所有第三方工具都按可能写入处理并拒绝，白名单不能越过；DSH 默认官方内置与 `dsh-coding` 工具不受限 |
| `thirdPartyWriteToolWhitelist` | 是/volatile                | `[]`   | 开启总开关后允许的第三方工具精确名称清单（大小写敏感，trim、去空、去重保序）；关闭总开关时不生效；DSH 默认官方内置与 `dsh-coding` 工具不受限 |
| `maxVerifyAttempts`     | 否                               | `5`    | 允许的失败验证次数；`0` 不限制；耗尽后放行 BLOCKED 交付                                                 |
| `maxSameFailure`        | 否                               | `2`    | 相同失败签名连续出现上限；`0` 不限制                                                                    |
| `verificationTimeoutMs` | 否                               | `360000` | 单次验证命令超时（ms），`0` 不限制；超时记为失败                                                      |
| `verificationCommands`  | 否                               | `{}`   | 按 `kind` 或 `kind:scope` 覆盖自动探测的命令                                                             |

worker 路由只有两种取值：`auto` 或显式 `provider/model`。`auto` 在 Host 设置行与 `preflight` 里都只做哨兵识别——挂载期没有 agent 上下文，不解析主代理模型——只在派发时由 `resolveWorkerRoute` 解析为主代理当前模型；解析结果仍过 `assertWorkerModel`（provider 注册 + 模型目录）：主代理模型读不到抛 `AUTO_UNAVAILABLE`，provider 缺失或模型不可用同样失败，任何一步失败都不会回退或替换成别的路由。显式 `provider/model` 走原语义：Host 设置行要求格式正确，`preflight` 挂载时解析并检查 provider，派发前再校验模型可用性。`requirePlanner` 与两个预算键是普通字段（非 volatile），只能在插件包配置里改。

## 5. 已知限制

1. 门禁是工具级边界，不按命令语义逐条判定。`bash` / `pwsh` 属于 `exec` 类，同类里既有只读检查也有能改文件的命令，插件只按类判定、无法区分——这是有意保留的能力缺口。因此 `exec` 在 requirements、plan、implement、verify 都准入，只有 `deliver` 不授予（交付只报告，不执行命令）。工具表只裁 implement 一档：deliver 的命令、verify 的写类工具仍然可见，由 `checkTool` 按准入类拒绝；双层一致在 implement 阶段成立（表里没有 `apply_patch` / `edit` / `write`，门禁也拒绝）。implement 阶段主代理可以自己跑安装、`git` 与一次性命令，但编辑文件仍然只能通过 `delegate_implement`。verify 的正式检查仍走 `run_verification` 以留下可交付的证据，临时命令只用于复现失败。工具表按名字裁剪时 `IMPLEMENT_TABLE` 同时列 `bash` 与 `pwsh`，由 `syncTable` 按平台收窄；verify worker 本身没有 shell。
2. DSH 没有隐藏预设的开关，本插件只能在 Host 侧过滤对外花名册：worker 预设（planner / implement / verify 与带仓库指令的 verify 变体，共四个）仍在注册表中供子代理派发，但不出现在客户端预设列表。
3. 不写自定义持久事件类型：DSH 拒绝重开含未知非 `ignorable` 事件的会话，所以投影折叠的是本插件工具已经产生的持久事件。
4. Coding lead 默认拒绝第三方工具：第三方指既不在 `TOOL_CLASSES` 已收录的名字中（含 `dsh-coding` 自有/已知工具）、又不属于 DSH 官方内置集合的扩展。官方内置的识别范围是 DSH `0.3.0-rc.1` / `0.3.0-rc.4` 官方工具目录 `tool-catalog.zh.md` 的全部 86 个同名工具名，加上 `@deepseek-ai/dsh-cua` 动态注册的 `cua`、`cua_run_code`，并保留旧别名 `subagent_fork`（属于 `TOOL_CLASSES` 自有/已知集合的工具同样不算第三方）；可用 `isThirdPartyTool` 辅助判断（`run_code` 不归第三方，由 P1 单独拦截）。只有显式开启 `allowThirdPartyTools`（默认 `false`）且工具名大小写敏感地精确列入 `thirdPartyWriteToolWhitelist`（默认 `[]`）才在 Coding lead 上放行：总开关关闭时无论白名单如何全部拒绝，开启后名单为空或未精确命中仍拒绝。由于宿主没有可靠的读写元数据，所有第三方工具都按可能写入处理，不能按工具名猜读写。官方内置工具与 `dsh-coding` 自有/已知工具不受该设置限制：`TOOL_CLASSES` 已分类的工具继续按原阶段规则判定，其余官方内置工具（含 CUA 动态工具）保持原放行；worker 仍由预设工具集决定，不受总开关影响。`run_code` 的 P1 无条件拒绝优先于白名单，PTC 根仍不支持。
5. verify worker 的报告是子代理的声明。插件要求报告携带命令否则判失败，但无法验证该命令确实执行过；主代理可在 verify 阶段用 `read` 与 `run_verification` 复核。
6. 交接记录（含交付记录）是模型主动写的摘要。`delivered` / `followUps` 与 goal / acceptance 一样由模型写入，插件只校验形状、去重、按 `HANDOFF_TEXT_LIMIT` / `HANDOFF_ITEMS_LIMIT` 截断，无法验证内容是否真实，交付记录也不会被自动生成或自动写回；写漏交付记录只会让下一轮缺少上下文，不会让门禁变宽松，也不会自动补上，写漏 goal / acceptance 则会让门禁拒绝。
7. 验证预算按失败签名判定：模型换一种失败方式（不同失败测试、不同错误行或退出码）会重新计数，`maxSameFailure` 因此可能永远不耗尽，最终只能靠 `maxVerifyAttempts` 停下。
8. `verifyBlocked` 只阻止「声称成功」：它放行 `deliver` 的推进并标记为 BLOCKED，但交付内容仍是模型自我报告，插件无法验证报告是否诚实。
9. 模型目录不可用时无法提前发现不存在的模型，只有派发时的 `WorkerModelError` 会暴露它；目录可读时同一错误会列出可用模型。
10. 超时只保证插件侧返回失败并请求终止：`terminate` 只是请求，若子进程 provider 不响应，宿主上残留的进程仍需外部清理。
11. 失败通知是尽力而为的提示：它随下一次 `agent/pre-step` 注入，若异常直接终止了 Turn（没有下一步），就没有可注入的位置，此时原因只能由 DSH 的 Turn 错误或插件挂载错误呈现。
12. 交接文档按钮不结束任务：按钮名为「结束任务并生成交接文档」，实际只写一篇文档，不改变会话状态（不结束会话、不改 stage / mode、不停止运行时）；文档内容是状态机快照 + 模型自述的 handoff，插件不校验其真实性；文件名用 UTC，重名只在同一会话同一秒重复点击时可能，`createIfAbsent` 会拒绝覆盖并返回错误收据。
