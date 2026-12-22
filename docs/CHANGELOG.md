# 更新日志

本文件记录 DSH Coding 编程智能体的版本变更。版本号遵循语义化版本（`MAJOR.MINOR.PATCH`），`rc` 后缀表示预发布版本；小节按发布时间倒序排列，最新的版本在最前。

## 0.3.0（2026-12-22）

对应标签 `v0.3.0`；`package.json` 版本为 `0.3.0`。本版是兼容性、安全边界和第三方工具治理的次版本更新，发布由 GitHub Actions 完成。

### 新增

- 双版本兼容基线：新增 `scripts/version-compat.mjs` 矩阵 runner、`pnpm compat:check -- <版本>` 命令与 [docs/COMPATIBILITY.md](COMPATIBILITY.md)，面向 DSH `0.3.0-rc.1` 与 `0.3.0-rc.4`。每个版本在系统临时目录的副本里安装目标宿主、执行 typecheck、构建与完整测试，再安装真实宿主并搭建隔离 profile，验证真实挂载与 `codex → implement` 原生流程（`NATIVE FLOW OK`，implement 工具表为七件套）；`0.3.0-rc.4` 额外运行 `scripts/ptc-guard-probe.mjs` 真实 PTC 根负向探针。仓库自身的依赖、lockfile 与真实 `desktop` profile 均不被改动。
- CI：新增 `.github/workflows/compat.yml`（`pull_request`、`push` 到 `main`、`workflow_call`），矩阵覆盖 rc.1 / rc.4；`publish.yml` 的 `publish` job 通过 `needs: compatibility` 依赖该兼容检查，任一版本失败则不发布。

### 安全修复

- P1（PTC 根 fail-closed）：Coding 的 `checkTool` 对保留入口 `run_code` 在判定最前无条件返回 `deny`，明确不支持 PTC 根并提示切回 native tool registry；`pre-execute` 与 guard 共用该判定，不改阶段契约、工具分类或工具表。`0.3.0-rc.4` 的真实 PTC 负向探针（`PTC GUARD OK`）确认程序未执行、标记文件不落盘。
- P2（第三方工具保守门禁）：新增 volatile 配置字段 `allowThirdPartyTools`（默认 `false`）与 `thirdPartyWriteToolWhitelist`（默认 `[]`）及插件页可视化控件。第三方工具一律按可能写入处理：总开关关闭时全部拒绝且白名单不生效；开启后仅放行总开关为 `true` 且工具名大小写敏感地精确命中白名单的调用。`dsh-coding` 自有/已知工具、DSH 官方内置工具与 worker 不受影响（worker 仍由预设工具集决定）；`run_code` 的 P1 拒绝优先于白名单。

### 维护修复

- 官方内置工具分类扩展为完整官方集合（`src/core/stages.ts` 的 `OFFICIAL_TOOL_NAMES`）：`TOOL_CLASSES` 的全部键（`dsh-coding` 自有/已知工具）、DSH `0.3.0-rc.1` / `0.3.0-rc.4` 官方工具目录 `tool-catalog.zh.md` 的全部 86 个同名工具，以及 `@deepseek-ai/dsh-cua` 动态注册的 `cua`、`cua_run_code`，并保留旧别名 `subagent_fork`。修复官方内置 `cua_run_code` 等工具在 Coding 会话中被误归第三方而拒绝的问题；`run_code` 仍由 P1 无条件拒绝，不在白名单放行范围。官方工具目录升级时需同步该清单。
- `scripts/version-compat.mjs` 消除 Windows 上的 `DEP0190` / `DeprecationWarning`：经 pnpm 运行（`pnpm compat:check`）时优先使用注入的 `npm_execpath`，JS 入口用 `process.execPath` 运行、存在的原生可执行入口（如本机 `pnpm.exe`，排除 `.cmd` / `.bat`）直接 `spawn`；只有无可用入口或入口为批处理时才回落原 `pnpm.cmd` + `shell:true` 路径。

### 验证

- `pnpm typecheck` 通过；完整测试 **359/359** 通过（此前 358 项，加上新增的官方内置工具放行与第三方工具门禁测试）。
- `pnpm compat:check -- 0.3.0-rc.1` 与 `pnpm compat:check -- 0.3.0-rc.4` 均退出 0：两版各 359/359 测试通过，真实隔离挂载成功，原生流程七件套输出 `NATIVE FLOW OK`；rc.4 额外输出 `PTC GUARD OK`（真实 PTC 根下 `run_code` 被拒且标记未落盘）。两版日志中均无 `DEP0190` / `DeprecationWarning`。
- 发布边界：升级后应完整退出并重启 DSH，运行中的进程才会加载新版本；PTC 根仍不是支持路径，兼容矩阵覆盖的是 rc.1 / rc.4 默认原生流程与 rc.4 P1 PTC 负向。官方工具目录或 CUA 升级时，需同步 `OFFICIAL_TOOL_NAMES` 清单，避免官方内置工具被误归第三方。

## 0.2.1（2026-12-15）

对应标签 `v0.2.1`；`package.json` 版本为 `0.2.1`。本版是 0.3.0 适配后的行为微调：启用 `todo_write` 的清单提醒，修正模型可见的 planner 路由与交付记录文案，并说明 `targeted` 与 `package` 默认是同一命令，避免重复验证。不新增 `CodingConfig` 字段、Session 事件或 worker 预设；只调整预设内的 `tool-todo` 配置。

### 变更

- Coding 预设的 `tool-todo` 启用 `reminder`：`enabled: true`、`intervalSteps: 16`、`maxReminderChars: 4096`。任务单连续 16 个 assistant step 未更新时注入一条 `todo-reminder` 核对提醒；它只在 `todo_write` 对该 agent 可见时出现，不改变 `state.plan` 的折叠与阶段门禁。
- `delegate_plan` 的说明、planner 门禁的拒绝原因与 `plannerWorkerModel` 的配置说明不再写死“pro model”，改为“配置的 planner 路由；`auto` 在派发时跟随主代理当前模型”。
- `coding_handoff` 的 `delivered` / `followUps` 参数描述由中文改为英文，与模型面向文本保持英文的约定一致；中英命令回执不受影响。
- verify 契约与 `docs/DETAIL.md` 明确 `targeted` 与 `package` 默认解析到同一命令与目录，只有配置了 `verificationCommands["<kind>:targeted"]` 时 `targeted` 才更窄；契约要求二者只跑一个。

### 测试

- 测试总数 344，全部通过（`pnpm typecheck`、`pnpm build`、`pnpm test`，测试跑构建产物 `lib/*.js`）。
- 新增断言：补丁里的 `tool-todo.reminder` 配置；`coding_handoff` 所有参数描述不含中文、`delegate_plan` 说明含配置路由且不含“pro model”；verify 契约含 “same command as package” 与 “run one, not both”；planner 门禁拒绝原因不含“pro model”；`targeted` 与 `package` 在无覆盖时解析出相同命令。

## 0.2.0（2026-12-15）

对应标签 `v0.2.0`；`package.json` 版本为 `0.2.0`。本版把插件的目标宿主从 DSH 0.2.2-rc.5 升级到 0.3.0-rc.1：依赖与 Node 下限对齐宿主，修复两处在真实 0.3.0 宿主上会直接破坏生产的接口变更（阶段工具表推导、配置页模型目录），并把隔离宿主探针的工具列表改用 `getAll`、事件写入统一为批量签名。目标宿主跨过 0.2.x，按语义化版本升 minor。

### 破坏性变更

- 目标宿主改为 DSH `0.3.0-rc.1`：`engines.dsh` 为 `>=0.3.0-rc.1 <0.4.0`，`peerDependencies` 里的 `@deepseek-ai/dsh-*` 同步为 `>=0.3.0-rc.1 <0.4.0`，不再支持 0.2.x 宿主。
- Node 下限提到 `^24.22.3 || >=26.13.1`，与 `@deepseek-ai/dsh@0.3.0-rc.1` 的 `engines` 一致；旧范围 `24.9.0` 起的机器需先升级 Node。
- 基础依赖对齐宿主：`@deepseek-ai/cordis` 4.2.0（peer 仍为 `>=4.2.0 <5`）、`@deepseek-ai/schemastery` `^3.20.0`、`react` `^19.3.1` 与 `@types/react` `^19.3.3`（开发依赖）；`@types/node` `^24.19.5`、`esbuild` `^0.28.2` 同步升级。
- 插件自身 API 未新增；与 0.2.x 宿主不兼容的部分按上一条的宿主约束表达，不存在「同一份产物同时支持两个宿主」的兼容层。

### 变更

- 契约表与版本要求同步：`src/AGENTS.md` 的 DSH 契约表按 0.3.0-rc.1 的实际契约重写，`README.md` 与根 `AGENTS.md` 不再把 0.2.2-rc.5 作为目标版本。
- 新增 [docs/UPGRADE-0.3.0.md](UPGRADE-0.3.0.md)：逐项记录插件用到的每个宿主服务与 API 的契约审计（兼容 / 变更 / 修复）与证据来源。
- 新增 [docs/PRODUCTION-FIX.md](PRODUCTION-FIX.md)：记录生产环境的修复步骤、验证方式与回滚方案。
- 发布改为 GitHub Actions 自动发布（`.github/workflows/publish.yml`）：GitHub Release 发布时用 npm Trusted Publishing（OIDC）与 provenance 发布，仓库不保存 npm token；工作流校验版本与标签一致、跑类型检查 / 构建 / 测试、检查构建产物与打包清单、确认该版本未发布过，含预发布标识的版本以 `next` 标签发布、正式版走 `latest`；本机 `pnpm publish` 不再作为发布入口。

### 修复

- 阶段工具表推导不再抛 `TypeError`：0.3.0 移除了 `ctx.tools.view()` 与 `ctx.tools.schemas()`（真机 `typeof` 均为 `undefined`），旧实现在每一步都抛 `schemas is not a function`，implement 阶段也不再裁剪工具表。现在改为 `ctx.tools.getAll()`（未受限的全局定义）与 `ctx.tools.getAll(agent)`（当前限制放行的定义）取并集（`src/preset.ts` 的 `restrictableTools`），裁剪与 guard 的双层语义不变。
- 配置页模型下拉恢复可用：0.3.0 移除了 `ctx.remote.session.modelCatalog()`，模型目录改由 `ctx.remote.models.catalog()` 提供（返回同样的 `{ok, value, error}` 信封）。`src/client/index.ts`、`src/client/config-page.ts` 改为读 `remote.models.catalog`，inject 里的 `'remote.session'` 改为 `'remote.models'`。
- 隔离挂载探针适配 0.3.0（`scripts/mount-probe.mjs`）：工具列表改用 `ctx.tools.getAll(agent)`；`Session.append` 统一改用批量签名 `[['agent-preset/selected', {...}]]`（0.2.2-rc.5 与 0.3.0-rc.1 都同时支持批量与单事件两个重载，这里是整理，不是签名变更）。

### 测试

- 测试总数 343，全部通过（Node v24.22.3 下 `pnpm typecheck`、`pnpm build`、`pnpm test` 全绿，测试跑构建产物 `lib/*.js`）。
- 在 `/tmp` 独立安装 `@deepseek-ai/dsh@0.3.0-rc.1` 并用临时 `DSH_HOME` 运行 `scripts/mount-probe.mjs`，退出码 0，输出包含 `MOUNT OK`、`prompt context coding:language`、`projection dshCodingStage`、`settings namespace: dsh-coding` 与 31 个工具。
- 当轮审计时本机桌面 App 为 0.2.2-rc.5；随后 App 已升级到 0.3.0-rc.2，并完成本地 profile 的 `link:` 挂载与 0.3.0-rc.2 隔离探针复验（`MOUNT OK`、31 个工具、`projection dshCodingStage`、`settings namespace: dsh-coding`、退出码 0）；真实会话也留有插件运行记录（阶段切换、`delegate_implement`、`run_verification`，0 个 error 事件）。浏览器可视渲染（卡片、胶囊、模型下拉）仍未自动化验证；残留风险与处理办法见 [docs/PRODUCTION-FIX.md](PRODUCTION-FIX.md)。

## 0.1.2（2026-12-01）

对应标签 `v0.1.2`；`package.json` 版本为 `0.1.2`。本版修复 worker 派发失败的汇报与 `/coding memory` 系列问题（空记录拒写、空快照遮挡、被动加载文案、缺 `agent.inject` 静默成功、重复注入、裁剪丢章节），并降低 planner 报告因 JSON 非法失败的风险。

### 修复

- worker 派发失败不再输出空原因：worker 在 `stopReason` 为 `error` / `aborted` / `max-tokens` / `refusal`、`completed` 但没有返回结构化报告，或报告的 `summary` 为空时，插件按原因给出可执行下一步，并在 `state.worker.summary`、工具结果与失败通知里带上子会话 id；没有可用报告摘要时，worker 的原始正文附在原因之后，工具结果的 `output` 字段不再重复这段正文。进入 checkpoint 的 `summary` 无论来自报告还是兜底都按 600 字符截断。背景：同进程（spawn）子代理的 `SubagentResult` 没有 `diagnostic`，`session/event` 与 `agent/*` 又是 agent 作用域过滤，插件读不到子代理的报错原文，只能汇报能确认的事实。
- `/coding memory` 在没有任何可归档记录的会话里拒写：拿到 fs 服务、确认 cwd 之后、组装文档之前，按 `handoff` 的各记录字段、任务单、改动文件与验证判定（纯阶段轨迹不算记录），命中时返回 error 收据并零写盘，处理办法指向 `/coding memory open`；空会话不再写出只有表头的空快照。
- `/coding memory open` 跳过空快照与读不出来的候选：按文件名降序逐个 `readText`，只有记录章节（目标 / 约束 / 验收标准 / 交付记录 / 后续跟进 / 决策 / 发现 / 待答问题 / 任务清单 / 交接任务 / 改动文件 / 未并表的改动路径 / 验证）的文档才算命中，`## 下一轮怎么接` 与 `## 阶段轨迹` 不算；单个候选读盘失败（被锁、权限、编码错误）时跳过并继续找更早的一篇，但一条记录都没取到且过程中有候选读不出来时按读盘失败返回，不把坏文件当空存档；归档里全是空快照且都能读时按空存档返回。背景：空会话写出的快照会挡住真实交接文档。
- `/coding memory open` 注入正文自相矛盾：原来既禁止读 `.agents/memory` 下的存档、又要求在需要被裁掉的章节时读全文路径。现在只禁止自行枚举或查找其它存档，末尾给出的全文路径是唯一例外；`src/core/contract.ts` 的 requirements 契约同步改成同一说法。
- 宿主不提供 `agent.inject` 时 `/coding memory open` 不再静默成功：先判 `typeof agent.inject === 'function'`，缺失时返回 error 收据并在原因里带上文档路径，不注入、不报成功、不改用 `agent.steer`（那会开一轮，与被动加载语义冲突）。新增 `commandText` 键 `memoryOpenNoInjectReason` / `memoryOpenNoInjectAction`（中英成对）。
- 连续两次 `/coding memory open` 不再堆两份摘要：注入前扫 `agent.inbox.nextStep`，用新增的 `isArchivedHandoffNotice` + `ARCHIVED_HANDOFF_SUMMARY_PREFIX`（`src/core/messages.ts`）认出本插件注入的快照，并以 `agent.inbox.remove(message.id)` 清掉，只保留最后一篇；inbox / `nextStep` / `remove` 缺失或抛错都不影响命令成功。
- `compactArchive` 的保留集合补上「未并表的改动路径」（与「改动文件」同组）：六节变七节，承接方不再漏看 implement worker 报过但没并进 `changes` 的文件。

### 变更

- planner 报告瘦身以降低 `structured_output` 参数 JSON 非法导致的失败：`plannerPrompt` 与 `PLANNER_REPORT_SCHEMA` 的字段说明要求 `summary` 最多两句话（300 字符）、详细分析写进普通正文、JSON 字符串里的半角双引号必须转义或改用「」、禁止代码块与字符串内裸换行，路径写进 `files`。实测依据：vue3-boot 会话库 19 次 planner 派发有 4 次因此整体失败（21%），implement 61 次 0 失败。同时核实宿主 `outputSchema` 只接受 JSON Schema 子集（`type` / `oneOf` / `properties` / `required` / `additionalProperties` / `items` / `enum` / `const` 与注解 `description` / `title` / `default` / `examples`），`maxLength` 之类的关键字会在派发时抛 `JsonSchemaError`、让整次派发失败，所以 300 字符只作为 description 与提示词的约束，不做 schema 校验；进 checkpoint 前仍按 600 字符截断。
- 交付契约的 `Close the round` 同时写明本轮用 `/coding memory`（卡片上也有按钮）写交接文档、下一个任务开新会话用 `/coding memory open` 接手，并说明普通 `/coding memory` 在新会话里没有可归档内容。
- 新增 `docs/ROADMAP.md` 记录已确认、尚未实现的后续工作（当前是交付卡片上的 `[新会话]` 按钮计划），README 指向该文件；已实现行为仍以 DETAIL / COMMANDS 为准。
- `/coding memory open` 改为被动加载：`agent.inject` 替代 `agent.steer`，空闲会话不再自动起一轮，等用户下一条消息才生效；若执行命令时某次请求的 pre-step 已领取这一步的上下文批次，注入顺延到下一次步边界（宿主契约），命令仍报成功。注入正文经新增的纯函数 `compactArchive` 裁剪，只保留文档头与「目标 / 验收标准 / 交付记录 / 后续跟进 / 待答问题 / 改动文件 / 未并表的改动路径」七节、其余章节按需读全文（正文给出全文路径），七节全缺时回退整篇原文；requirements 契约改为说明存档快照可能已在上下文里、只禁止自行枚举或查找其它存档（正文末尾的全文路径是唯一例外，只在需要被裁掉的章节时才读）。
- 「一次会话只跑一个任务」的表述改为「一次会话只跑同一个方向的任务」：同一方向（同一目标下继续修、继续补、继续验证）可以在同一会话里接着做，方向变了才新开会话。底层约束不变——`coding_handoff` 的 acceptance / constraints 等字段只追加，续做时上一个任务的验收标准仍会满足新任务的 verify / deliver 门禁，所以文档保留这条机械原因并说明「换方向请新开会话、用 `/coding memory open` 接手」。交付契约的 `Close the round` 与 `docs/DETAIL.md` 的 deliver 说明同步。

### 测试

- 测试总数 343，全部通过（`pnpm test`，先执行 `pnpm build`）。
- 新增断言：无报告失败的文案含角色、`stopReason`、`childId` 且 ≤ 600 字符并进入失败通知；五种未完成原因各自的下一步；worker 自带的失败报告不被覆盖；planner 报告 schema 的字段说明与提示词硬规则随派发下发。
- 新增断言：`completed` 但只输出正文的会话把正文接在原因之后；报告 `summary` 为空串时回退到同一兜底且文本非空；报告摘要超长时进 checkpoint 恰为 600 字符。
- 新增断言：`delegate_plan` 下发的 `outputSchema` 每个节点只使用宿主子集内的关键字（加 `maxLength` 之类会让用例变红）。
- 新增断言：空会话执行 `/coding memory` 返回 error 收据且 `harness.writes.length === 0`；只有 `verification` 定义的会话仍可写盘；`readLatestMemory` 跳过空快照取更早一篇、全是空快照报空存档、跳过读不出来的候选取更早一篇、一条记录都没取到且过程中有候选读不出来时报读盘失败（而不是空存档）；全新会话端到端执行 `/coding memory` 得到 error 收据且零写盘。
- 新增断言：`/coding memory open` 走 `agent.inject`、`agent.steer` 未被调用；注入正文只含七节（不含任务清单 / 验证 / 阶段轨迹 / 下一轮怎么接）且带全文路径；`test/memory.test.mjs` 新增 `compactArchive` 三例（保留七节并丢弃其余八节、文档头与节序保留、无七节或全文没有 `## ` 标题时原样返回全文）。
- 新增断言：`compactArchive` 保留七节（含「未并表的改动路径」正文）；`commandText` 两种语言缺 inject 的文案带文档路径并指向命令；`/coding memory open` 缺 `agent.inject` 时回 error 收据且不报 `handoff document loaded:`；连续两次 `open` 只留一条 pending（按消息 id remove）；`remove` 抛错仍成功。

## 0.1.1（2026-12-01）

对应标签 `v0.1.1`（已推送到 GitHub）；`package.json` 版本为 `0.1.1`，npm 包由维护者手动发布。本版在 rc4 的基础上新增「Token 消耗优化」三项（上下文预算、契约注入节奏、按阶段分配推理等级）、工具表两档收敛与阶段契约的工程准则，并包含下方原有的 `/coding init` 与交接文档改动。

### 新增

- 上下文预算：Coding 预设的隔离压缩组开启自动压缩（`compaction-basic` 的 `auto: true`、`thresholdRatio: 0.65`、摘要输出上限 `maxTokens: 8192`）；压缩触发时 `tool-result-pruner` 把超长工具结果裁到 `thresholdChars: 4096` / `headChars: 1200` / `tailChars: 1000`。阈值取 0.65 是为了更少的压缩次数、更少的历史重写，代价是单次 prompt 更大。目标是给按步累积的会话历史设上限（参考会话 343 步涨到 49 万 tokens），同时不改变阶段与验证记录的持久化位置。
- 阶段契约按签名注入：新增 `stageSignature` / `needsFullContract` / `stageReminder`。整段契约只在 mode 或 stage 变化、交接记录被写过（`handoffRevision`）、上一步门禁拒绝、距上次整段注入满 `CONTRACT_REFRESH_STEPS`（20）步、以及收到 `compaction/summary` 之后注入；其余步只注入「阶段路径 + 当前 stage + 状态行」三行提醒，`auto` 模式额外一行「还没选工作流」的待决提示。单步注入从约 2,000 字符（整段）降到约 320 字符（提醒）。
- 交接摘要新增 `handoffDigestForStep`：去掉任务单（`todo_write` / `delegate_plan` 已返回、状态行有进度），保留 goal / delivered / constraints / done / decisions / findings / open / follow-ups 与已改文件（交付阶段要据此写文件清单，压缩后尤其需要）。
- 推理阶段策略 `stageReasoning`（针对 DeepSeek 路由优化）：requirements / plan / verify 跟随基础等级（配置、auto 分类、聊天框、`coding_reasoning`），implement 固定 low，deliver 正常 low、BLOCKED 或上次验证失败 high；阶段策略最高只到 high，永不使用 max。
- worker 派发带 `agentOptions.reasoningEffort`：implement worker 固定 low，planner / verify worker 跟随主代理当前等级；effort id 按 worker 自己的路由经 `effortForRoute`（复用 `resolveModelInfo` 缓存）解析，目录不提供时省略该字段。
- 交接记录的所有写入统一走 `state.ts` 的 `applyHandoff`，并自增 `handoffRevision`；同一毫秒内的两次写入也不会被契约签名当成「没变化」。
- 交付契约新增一条：交付后提示为下一个任务开新会话，并提到 `/coding memory`（卡片上也有按钮）可一键生成交接文档，新会话按它接手。
- 阶段契约补入四组工程准则：requirements 记录结论依赖的假设、需求有多种解读时先列出解读与代价再问、更简单的方案先指出、发现代码与需求矛盾先暂停，并把结论写进 `decisions` / `open` / `findings`；plan 不做一次性抽象与未来预留，把目标转成任务 `acceptance`（缺陷=复现用例、新校验=异常输入、重构=既有测试）；implement 把目标、边界与编辑纪律写进 brief（只改任务相关行、不顺手重构或重排、匹配现有风格、只删本次引入的失效导入、原有死代码只报告不删除）；verify 按计划声明的 acceptance 逐条核（同一命令红转绿、既有套件全绿、异常输入按预期失败），没触达改动的绿灯不算证据；deliver 对着记录汇报并要求逐条交代哪条验收有证据。`MODE_CONTRACT.codex` 同时写明「每个阶段向下一个阶段交一份写下来的产物，不在 handoff 或任务单里的结论对后续阶段不存在」。
- worker 提示词随契约同步：`implementPrompt` 增加「匹配现有风格、只删本次改动留下的失效导入、原有死代码只报告不删除」与「实现能满足验收的最小改动」；`plannerPrompt` 增加「优先最小拆分，且每个任务的 `acceptance` 必须能被真正执行或阅读」。
- `/coding init [-update] [-modules]`：用本会话当前模型生成或增量更新项目级与模块级 `AGENTS.md`；`-modules` 逐个模块处理模块级文档，`-update` 只改受影响章节。模型输入包含现有文档正文（更新时）、项目事实与确定性草稿、源码与 README/docs 的有界摘录、变更文件列表（更新时）以及模块路径与模块内文件（模块级），总字符与单文件摘录都有上限。
- 空项目（没有任何源码文件）只回一行提示：不扫描模块、不读写文档、不调用模型。
- 模型输出只取 `##` 章节（项目级不写「模块索引」，该表由插件回写），章节与顺序由模型按项目内容决定；更新时未受影响章节逐字保留，结果截断到 150 行；模型读不到或调用失败时返回 error 回执且不写文件。
- 两阶段写盘：所有模型调用成功后才按「模块文档 → 项目级文档」落盘，写入走 `ctx.fs` 的 `createIfAbsent` / `replaceIfVersion` 守卫并透传沙箱策略。
- 新增 `src/lib/project-scan.ts` 的 `listSourceFiles`（有界源码枚举，同时供空项目闸门与模型上下文使用）、`src/lib/doc-context.ts`（提示词组装与摘录上限）、`src/lib/doc-model.ts`（一次性模型调用）。
- `/coding init` 按章节分批调用模型：`src/lib/agents-doc.ts` 新增 `BATCH_MAX_SECTIONS`（4）、`PROJECT_WRITABLE_SECTIONS`（项目级 12 章，去掉插件自有的「模块索引」）与纯函数分批器 `planSectionBatches`（按顺序切片、不重排不去重、空数组返回空数组），`doc-context` 的 `DocPromptInput` 新增可选 `sections`：每批提示词只列本批章节并要求「本批 60 行以内（约 2-3k token）」。项目级新建 = 12 章 3 批，模块级新建 / 更新 = 10 章 3 批，项目级更新 = 本次允许改写的章节（通常 1 批）。
- 目录模块探测最多两级：启发式扫描把三段及更深的候选目录收敛到二级祖先，`src/http`、`src/http/lib`、`src/http/test`、`src/http/api` 只算一个模块 `src/http`（`src/lib/project-scan.ts` 的 `moduleDirOf`）。

### 变更

- 删除同一轮内「只升不降」的推理等级累加：每轮从配置 / 聊天框 / `coding_reasoning` / 分类器重新算出基础等级，再按阶段映射，轮内不再继承更高等级；会话覆盖（聊天框、`coding_reasoning`）仍跨轮有效。
- `coding_reasoning` 在 implement / deliver 阶段拒绝设置覆盖，并说明阶段策略（这两个阶段由插件定级）；离开这两个阶段后覆盖照旧有效。
- `contractSignature` / `contractAge` / `handoffRevision` 是内存字段，不写进 checkpoint；重启或恢复后的第一步必然整段注入一次。
- 工具表收敛为两档：只有 implement 裁剪（`IMPLEMENT_TABLE`），requirements / plan / verify / deliver 不安装限制，阶段切换不再整段废掉前缀缓存；deliver 的边界改由门禁保证（命令可见、调用被拒）。`STAGE_CLASSES` 未变，变化只是「看得见、用不了」。
- 压缩阈值 `thresholdRatio` 由 0.5 提到 0.65（路由窗口约三分之二）。
- 文档生成入口由独立命令收敛为 `/coding init [-update] [-modules]` 子命令，`/coding` 的 `description` 与 `input.hint` 同步；命令注册从 Host bundle 移到 preset（`ctx.llm`、`agent` 与沙箱策略都在那里），`src/index.ts` 不再注册该命令。
- 项目级与模块级文档的正文改由本会话当前模型生成（`leadRouteOf` → `ctx.llm.prepareCall` → `prepared.stream` → `BlockAssembler`），不再回退为模板渲染；模型路由不新增配置字段或 worker 预设，也不做回退。
- `/coding init` 异步化：命令只做轻量预检（空项目、读不到本会话模型同步回执），其余立即返回「已开始文档生成（后台执行；模型 <route>）」，不再同步等待模型；后台优先 `agent.runMaintenance`、agent 忙时退回 detached + 独立超时、每 agent 单飞，完成或失败经 `agent.followup(controlMessage(text, '文档生成回执'))` 通知（正文注明这是运行时回执、无需调用工具），后台不使用命令 signal。实现在新增的 `src/commands/coding-init-async.ts` 与 `src/lib/background-task.ts`。
- 生成不再套固定模板：最终文档 = 插件标题行（模块文档另加一行上级链接）+ 模型返回的 `##` 章节（保留模型顺序）+ 插件回写的「模块索引」，模型未返回的模板章节不补写；更新保留旧文档的章节顺序与未受影响章节，模型返回的已有标题只按允许集合替换，新标题按模型顺序追加到末尾；`renderProjectDoc` / `renderModuleDoc` 仅作为提示词里的参考草稿（组装见 `composeGeneratedDoc` / `applyModelSections`）。
- `/coding init` 的模型调用改为按章节分批执行：各批正文去空白后按批次顺序用空行拼接，拼接结果仍只走一次 `composeGeneratedDoc`（新建）或一次 `applyModelSections`（更新），零占位符与 150 行上限不变；任一批失败即整体失败，原因前缀 `第 N/M 批：`，此时尚未进入写盘阶段，仍然零写盘（不会写出半份文档）。
- 显式 workspace 声明（`pnpm-workspace.yaml` / `package.json` 的 `workspaces` 等）的模块路径保持原样，不受两级收敛影响；无 manifest 的二级目录仍生成 `kind: 'unknown'`、`name = basename`、`entries: []` 的模块事实。
- 交接文档改名为 `<UTC YYYYMMDD-HHmmss>-<清洗后的会话标题>.md`：时间戳在前，`listDir` 的名字字典序即时间序；标题取 `sessionTitle` 服务的 `get(session).title`，缺失 / 抛错 / 空串时回退 `handoff.goal`，再回退 `session`，清洗 Windows 非法字符与控制字符、空白与 `.` 折叠成 `-`、按码点截到 40 字符。
- 新增 `/coding memory open [关键词]` 跨会话接手：只读 `.agents/memory` 下的存档，按文件名不区分大小写过滤后取名字最大的一篇，经 `agent.steer(controlMessage(…))` 注入当前会话，并声明它是存档快照、实时状态以 `coding_handoff` 为准；不改变 stage / mode / 状态机，不新增 Session 事件。（未发布版本已改为 `agent.inject` 被动加载）
- `/coding` 命令面改为中英双语：新增 `src/command-text.ts`（`commandText` / `initText`），命令描述、`input.hint`、全部回执、`/coding memory` 的固定原因与处理办法、`/coding init` 的回执与后台通知都按会话语言输出；英文文案保持既有逐字文本，中文为新增翻译；模型面向的契约与注入正文仍为英文，命令描述在注册时定型（切换界面语言需重启 DSH）。

### 修复

- 写出的 `AGENTS.md` 不再残留 `<!-- TODO: 待补充 -->` 等占位符：写出前按行清洗（`scrubPlaceholders`），清空后的章节整节移除（`isEmptyDocBody` / `pruneEmptySections`）；回执也不再统计「待补充」数量，只在有写盘时补一行 `共写入 N 篇文档。`。
- 压缩可能把历史里的阶段契约一起吃掉：收到 `compaction/summary` 事件时把 `contractAge` 置满，强制下一步整段重发，而不是等 20 步兜底。
- 交付阶段拿不到已改文件清单：`handoffDigestForStep` 只去掉任务单、保留 `changes`，压缩后交付仍能按文件汇报。
- 交接摘要被交付记录挤占：`goal` 与 `delivered` 各可长到 `HANDOFF_TEXT_LIMIT`（600 字符），而步骤摘要上限 `HANDOFF_DIGEST_LIMIT` 是 1200——两者曾排在最前，写满后 `constraints` / `done` / `decisions` / `findings` / `changes` 会被整段截掉。现在 `delivered` 与 `follow-ups` 排在 `constraints` / `done` / `decisions` / `findings` / `open` 之后，预算不足时先丢历史记录，保证每一步仍能看到当前任务的约束与验收标准。

### 配置

- 不新增配置字段。自动压缩与裁剪值写在 bundle 的 `cordis.patch.yml`（`auto: true` / `thresholdRatio: 0.65` / `maxTokens: 8192` / `thresholdChars: 4096` / `headChars: 1200` / `tailChars: 1000`）；阈值越高压缩次数越少、历史重写越少，代价是单次 prompt 更大。阶段策略固化在 `stageReasoning`，worker effort 走 `agentOptions.reasoningEffort`。

### 测试

- 测试总数 321，全部通过（`pnpm test`，先执行 `pnpm build`）。
- 新增断言：契约注入节奏（首次整段 / 同阶段提醒 / 阶段与模式变化 / 交接 revision / 拒绝 / 每 `CONTRACT_REFRESH_STEPS` 步 / `compaction/summary` 后强制整段）、`stageReminder` 不含阶段规则且 `auto` 带待决提示、`handoffDigestForStep` 去掉 tasks 保留 changes、阶段策略（requirements/plan/verify 跟随基础等级、implement low、deliver 正常 low / 阻断 high、chat-box 选择在 implement 被丢弃、同轮不继承更高等级、summary 标注 base）、worker 派发 `reasoningEffort`（implement low / planner 跟随主代理 / 目录无 effort 时省略）、implement 与 deliver 拒绝 `coding_reasoning` 覆盖。
- 新增断言（本版补齐）：`stageToolTable` 只有 implement 一档裁剪、其余阶段返回 `undefined`；`verify` / `deliver` 进入后工具仍可见但对 `apply_patch` / `run_verification` 的 `preExecute` 返回 `deny`；交付契约含 `new session` 与 `/coding memory`；`goal` 与 `delivered` 都写满 600 字符时步骤摘要仍带 `constraints`。

## 0.1.1-rc3（已发布）

对应标签 `v0.1.1-rc3`，2026-11-24 推送到 GitHub；`package.json` 当前版本为 `0.1.1-rc3`。

### 新增

- 三个 worker 模型字段（`plannerWorkerModel` / `implementWorkerModel` / `verifyWorkerModel`）默认值改为 `auto`：安装后不改配置即可工作，`auto` 在派发时解析为主代理（对话框）当前模型，跟随主代理换模型。
- `auto` 的解析结果仍过 `assertWorkerModel`（provider 注册 + 模型目录），失败即派发失败、绝不替换成别的路由；主代理模型读不到时抛 `WorkerModelError`，错误码 `AUTO_UNAVAILABLE`，worker 不启动。`preflight` 在挂载期跳过 `auto`（没有 agent 上下文），解析只发生在派发期。
- planner 为 `auto` 时视为主代理自己就是 planner：`leadIsPlanner` 直接为真、`requirePlanner` 门禁跳过、不读模型选择也不派发 planner。
- 配置页三个模型下拉首项是「自动（跟随主代理当前模型）」；保存只校验格式（`auto` 或 `provider/model`），`auto` 不需要出现在模型目录里；目录里没有的已保存路由仍显示为“不在当前模型列表”。
- README 新增「推荐组合」小节：全自动（默认）、编排自动 + planner 显式 pro、全显式三种组合，并写明 `auto` 的三条语义；`docs/DETAIL.md` 的模型路由小节与配置参考表同步改为 `auto` 语义。

### 变更

- 模型路由文档与市场文案改述：不再写“Pro 负责分析需求、Flash 干活”这类固定默认路由的说法，改为「默认三个子代理跟随主代理当前模型（`auto`），可分别指定 planner / implement / verify 的模型」；`package.json` 的 `description` 与 `locale/zh.json`、`locale/en.json` 的 `meta.description` 同步（`meta.detail` 仍为 `README.md`）。
- 显式 `provider/model` 的语义不变：缺失、格式错误或 provider 不存在时挂载失败，派发前仍校验模型可用性，失败时给出配置字段名、当前路由与可用模型；`auto` 只在派发期解析，绝不回退主代理其它路由。

### 修复

- 插件配置页的模型下拉改为读取 Host 会话模型目录 `ctx.remote.session.modelCatalog()`（与对话框模型选择器同源），修复通过 `cordis.patch.yml` 静态声明的第三方 provider（如 `qianwen-token-plan`）的模型在页面里看不到的问题；不再用 `llm.discoverModels` 逐个枚举 provider，目录顺序沿用 Host 的 provider 分组顺序，Host 列不出模型的 provider 显示为页面顶部诊断。

### 测试

- 测试总数从 174 增至 181，全部通过（`pnpm test`，先执行 `pnpm build`）。
- worker 模型 `auto` 用例：`auto` 派发（`agentOptions` 等于主代理当前 provider/model）、主代理模型不可读时的 `AUTO_UNAVAILABLE` 拒绝（不启动 worker）、planner 为 `auto` 时门禁跳过（4 条 todo 直接进入 implement 且 planner 记录仍为空）、三个字段全 `auto` 可正常挂载。

## 0.1.1-rc2（已发布）

对应标签 `v0.1.1-rc2`，2026-11-23 已发布到 npm（`package.json` 版本为 `0.1.1-rc2`）。

### 新增

- 任务交接文档：`/coding memory` 在会话工作目录的 `.agents/memory/<sessionId>-<UTC YYYYMMDD-HHmmss>.md` 写一篇本轮交接 Markdown，内容只取状态机与 `coding_handoff` 记录，不回读对话正文；同名文件不覆盖。实现在 `src/memory.ts`，Host 侧经 fs 服务写盘。
- planner 门禁：新增配置 `requirePlanner`（`complex` 默认 / `off`）。`complex` 下 codex 会话的任务单超过 3 条、尚未派发过 `delegate_plan`、且主 Agent 自身不是 planner 路由时，`coding_stage(implement)` 被拒并提示先派发 planner；该字段不可在插件页修改，写在 bundle 的 patch config 里。
- 轮次卡片新增「结束任务并生成交接文档」按钮，仅在最新一轮、codex 模式、该轮冻结阶段为 deliver 且验证通过时出现。
- `coding_handoff` 新增 `delivered` / `followUps` 字段：deliver 阶段记录本轮交付了什么与残余风险，下一轮与重开会话的 plan / implement worker 会读到（verify 分片不渲染，控制提示词体积）。
- 新增 verify worker 预设 `dsh-coding-verify-instructions`：仅 codex 模式且子任务数 ≥ 2 或改动文件数 ≥ 3 时加载仓库指令；implement 预设固定加载 `@deepseek-ai/dsh-agent-instructions`（`maxBytes: 65536`）。
- 主代理在 implement / verify 阶段获得 shell：`IMPLEMENT_TABLE` 同时列出 `bash` 与 `pwsh`，按平台由 `syncTable` 的已知工具过滤收窄。

### 变更

- 阶段工具边界调整：`exec` 类工具在 requirements / plan / implement / verify 准入，只有 deliver 不授予；实现阶段编辑文件仍然只能走 `delegate_implement`。
- 文档新增「会话边界」约定：一个 Coding 会话只服务一个任务，换任务请新开会话。原因是 `coding_handoff` 的列表字段只追加（只有 `goal` / `delivered` 覆盖），复用会话会让上一个任务的 `acceptance` 满足新任务的 verify / deliver 门禁；`coding_handoff({ reset: true })` 只重置验证重试预算。
- README「使用」新增第 4 条会话边界提示（一次会话只跑一个任务，换任务请新开会话），与上面的约定同义，面向使用者。
- `/coding` 命令增加 `memory` 子命令，`/coding` 的帮助与输入提示同步更新。
- 插件详情文档指向 `README.md`（`locale/zh.json`、`locale/en.json` 的 `meta.detail`）。
- 文档重构：`AGENTS.md` 拆分为根（通用工作方式、环境、目录总览、构建产物、发布、跨平台、硬规则速览）+ `src/AGENTS.md`（DSH 契约表、实现约束 1-23、src 模块表、调试表）+ `test/AGENTS.md`（测试矩阵、手工验证）+ `scripts/AGENTS.md`（隔离挂载探针），目录级文件由 `agent-instructions` 在触碰对应目录时自动注入；`docs/DETAIL.md` 的文档引用改为分别指向这三处；`docs/DEVELOPMENT.md` 并入 `docs/DETAIL.md` 后删除；README 重写为面向使用者。
- `package.json` 补充 `author` / `repository` / `homepage` / `bugs` 元数据，`files` 增加 `AGENTS.md`。

### 修复

- `scripts/build.mjs` 的目录原子换入在 Windows 上偶发 `EPERM`：新增 `renameWithRetry`，仅对 `EPERM` / `EBUSY` / `EACCES` 按 100ms × attempt 退避、最多 10 次；原子替换与失败回滚语义不变。
- 发布前检查修复：Coding 预设 `description` 结尾的双句点与行尾多余空格；根 `AGENTS.md` 与 `docs/DETAIL.md` 指向 `src/`、`test/`、`scripts/` 三个目录级文件的链接改为 GitHub 绝对地址（这三个文件不随 npm 包发布，相对链接在 npm 页面上会 404）。

### 测试

- 测试总数 174，全部通过（`pnpm test`，先执行 `pnpm build`）。新增 `test/memory.test.mjs`（交接文档组装与写盘），并补充交接文档按钮、`delivered` / `followUps` 合并、`needsWorkspaceInstructions` 判定边界、verify 预设的条件选择、`requirePlanner` 门禁、shell 阶段准入、`agent-instructions` 预设行等断言。

## 0.1.1-rc1（已发布）

首个发布版本，对应标签 `v0.1.1-rc1`。

- 五段式契约：requirements → plan → implement → verify → deliver；`auto` / `consult` / `review` / `codex` 四种工作模式与各自的阶段集合。
- 双层门禁：`tools.restrict` 工具表裁剪 + `tools/pre-execute` / guard 拒绝，两层共用同一个 `checkTool` 判定。
- 三个 worker 预设（planner / implement / verify），工具白名单写在预设组合里，不继承父级限制。
- `coding_handoff` 跨阶段交接记录、`todo_write` 任务单、验证重试预算与 BLOCKED 交付出口。
- `run_verification` 结构化验证（命令解析、超时、失败输出解析）与 Codex 语法 `apply_patch` 编辑器。
- 浏览器半：阶段胶囊、轮次卡片、工作模式选择器、`/coding` 命令回执、插件配置页。
- 推理等级（`auto` / `low` / `high` / `max`）与会话语言（`auto` / `zh` / `en`）。
