# DSH 0.3.0-rc.1 契约审计与升级记录

本文记录把 dsh-coding 插件从 DSH `0.2.2-rc.5` 对齐到 `0.3.0-rc.1` 的审计事实与证据：哪些宿主契约保持兼容、哪些被破坏并已在插件侧闭环、依赖版本为什么这样对齐，以及哪些结论在本机还无法验证。本文只记录事实与证据，不写操作步骤；生产环境的修复步骤、验证与回滚见另一份 `docs/PRODUCTION-FIX.md`。

方法上以可执行的包源码为准，不看 release notes 的转述：逐项对比 npm 上 `0.2.2-rc.5` 的包与 `node_modules` 里的 `0.3.0-rc.1` 包的类型与实现，再在 `/tmp` 独立安装的真实 `0.3.0` 宿主上挂载插件做探针验证（临时 `DSH_HOME`，不动桌面 App）。结论：插件直接 import 的 API 全部兼容；生产级破坏只有两处——工具表 API（`ctx.tools.view` / `ctx.tools.schemas` 被移除）与模型目录 Remote（`ctx.remote.session.modelCatalog()` 被移除）；另有一组依赖版本不匹配（cordis / schemastery / node）。

## 一、插件使用的宿主契约

下表逐项列出插件实际依赖的宿主契约。0.2.2 列指向 npm 包 `@deepseek-ai/dsh-*@0.2.2-rc.5`，0.3.0 列指向仓库 `node_modules` 中的 `0.3.0-rc.1` 包；证据里的路径如无特别说明均相对 `node_modules/`。

| 契约 | 0.2.2-rc.5 | 0.3.0-rc.1 | 结论 | 证据 |
| --- | --- | --- | --- | --- |
| `ctx.tools.register(definition)` | 同名注册 | 相同；0.3.0 新增可选 `guidance` / `host` / `origin` / `resolveHost` 字段 | 兼容 | `node_modules/@deepseek-ai/dsh-tools/src/contracts.ts` 与 `src/index.ts` |
| `ctx.tools.guard(guard)` | 同步守卫，返回 disposer | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-tools/src/index.ts:583` |
| `ctx.tools.restrict(filter)` | 必须 scoped ctx；allow 校验未受限工具名 | 相同校验 | 兼容 | `node_modules/@deepseek-ai/dsh-tools/src/index.ts:273` |
| `ctx.tools.view(scope)` | 公开方法，返回 `{ visible, registrations, knownNames, restrictableNames }` | 已移除（view 变为私有实现） | 不兼容，已修复 | 0.2.2 包 `src/index.ts:199`；0.3.0 `src/index.ts` 只有 `private visible` / `names` |
| `ctx.tools.schemas(scope)` | 公开方法，返回当前限制放行的 `ToolSchema[]` | 已移除 | 不兼容，已修复 | 0.2.2 包 `src/index.ts:316`；0.3.0 包无该符号 |
| `ctx.tools.getAll(scope?)` | 不存在 | 新增：无 scope 返回未受限全局定义，带 scope 返回该 scope 当前限制放行的定义 | 采用（工具表改用它） | `node_modules/@deepseek-ai/dsh-tools/src/index.ts:393`；真实宿主探针 |
| `tools/pre-execute` 与 `tools/post-execute` | waterfall；`exec` / `result` + `next` | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-tools/src/events.ts:18,41` |
| `agent/pre-step` | payload `{ agent, messages, turn, step, signal, modelSelection }`，decision `enter` / `reject` | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:351` |
| `agent/created` 与 `agent/disposed` | agent 生命周期事件 | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:291,300` |
| `agent.inbox`（`nextStep` / `append` / `remove` 等） | `Inbox` 接口 | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:75` |
| `agent.inject` / `followup` / `steer` / `runMaintenance` / `model.current()` | Agent 控制面 | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:61,199,232,252,261` |
| `ctx.subagents.startActivation(spec)` | `provider` / `agentPreset` / `name` / `label` / `prompt` / `parent` / `signal` / `delivery` / `agentOptions` / `outputSchema` | 相同 | 兼容 | `node_modules/@deepseek-ai/dsh-subagent/src/types.ts:37` |
| `ctx.sessionProjections.register(definition)` | `key` / `stateVersion` / `init` / `apply` / `wire` | 对外定义相同；内部状态改由 `ctx.sessionData.register` 承载 | 兼容（真实宿主注册与投影成功） | `node_modules/@deepseek-ai/dsh-session-projection/src/index.ts:451` |
| `ctx.sessionProjections.snapshot(session, keys)` | `{ values, asOfSeq }` | `{ values, meta, asOfSeq, error? }` | 兼容（新增 `meta` / `error`） | `node_modules/@deepseek-ai/dsh-session-projection/src/index.ts:588` |
| `Session.append` | 批量数组与单事件两个重载 | 两个重载都在 | 兼容（探针统一改用批量签名，属整理不是强制） | `dsh-session/src/session.ts`（0.2.2 `:809` / `:858`；0.3.0 `:131` / `:175`） |
| `ctx.loader.entries()` | 遍历组合条目 | 相同；真实宿主 111 条，条目 `options` 为 `{ id, name, config }` | 兼容 | 真实宿主探针输出 |
| `ctx.systemPrompt.context({ name, order, text })` | 注册具名提示段 | 相同 | 兼容（真实宿主 `coding:language` 段可读） | 真实宿主探针输出 |
| `ctx.fs` 的 `stat` / `readText` / `writeText` / `listDir` 与 `fs/write-intent`、`fs/observed` | 同一组方法与事件 | 相同签名 | 兼容 | `node_modules/@deepseek-ai/dsh-fs/src/types.ts`、`src/index.ts:72,104` |
| `ctx.settings.configure(presentation, owner)` | `configure({ auto }, fiber)` | 相同 | 兼容 | `@deepseek-ai/dsh-settings/src/index.ts:266` |
| `ctx.agentPresets.remoteExportList()` | 存在 | 仍存在（async） | 兼容 | `@deepseek-ai/dsh-agent-preset-registry/src/index.ts:237` |
| `ctx.remote.commands.execute(...)` | 服务端 `@Remote` 四参；客户端代理三参 | 相同 | 兼容 | `@deepseek-ai/dsh-commands/src/index.ts:361` |
| `ctx.remote.session.modelCatalog()` | 存在，返回模型目录 | 已移除；模型目录改由 `ctx.remote.models.catalog()` 提供，信封仍是 `{ ok, value, error }` | 不兼容，已修复 | 0.2.2 `@deepseek-ai/dsh-api-session-controller/src/index.ts:343`；0.3.0 全树无 `modelCatalog`，`@deepseek-ai/dsh-client-ui-model-selection/src/client/catalog.ts:57` |
| `ctx.configForms.get(entryId)` 与 `ConfigForm` 的 `getSnapshot` / `subscribe` / `mutate` | 设置页表单 | 相同 | 兼容 | `@deepseek-ai/dsh-client-ui-settings/src/client/config-form.ts:258` |
| `ctx.slots.inject` / `ctx.slots.register` | 槽位注册 | 相同；`conversation.chat.turnTail`、`conversation.hero.options`、`conversation.chat.node`、`conversation.chat.commandview`、`plugins.bundle.config` 五个槽名都仍存在 | 兼容 | `dsh-client-ui-chat/src/client/contract/slots.ts:503,515`；`dsh-client-ui-conversation/src/client/contract/slots.ts:341`；`dsh-client-ui-plugin-manager` 的 slot-contract |
| `ctx.uiConversation.events.register(definition)` | 会话事件匹配注册 | 相同 | 兼容 | `dsh-client-ui-conversation/src/client/conversation/assembly.ts:313` |
| `ctx.locale.register` / `bind` | 字典与命名空间绑定 | 相同 | 兼容 | `dsh-client-locale/src/client/index.ts:403` |
| `window.__ModuleLoader__.load({ id, factory })` 的 CJS 包装 | 客户端产物格式 | 相同（0.3.0 官方客户端包的 `lib/client.js` 仍是该形式） | 兼容 | `node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js` |
| `defineTool` / `ReasoningEffortId` / `createUserMessage` / `boundContextSummary` / `BlockAssembler` | 直接 import 的包 API | 类型检查通过 | 兼容 | `pnpm typecheck`（对 0.3.0-rc.1 类型） |

两处「不兼容，已修复」的共同点：都不是语义变化，而是公开出口被收回或换了服务。工具表面板改走 `ctx.tools.getAll(scope)`，模型目录改走 `ctx.remote.models.catalog()`，信封形状不变，因此下游的消费代码不需要重写。

## 二、cordis.patch.yml 引用的宿主插件

`cordis.patch.yml` 引用的每一个宿主插件都必须在 0.3.0-rc.1 中存在，且插件侧写进配置的键仍被该包接受。

| 插件 | 0.3.0-rc.1 是否存在 | 用到的配置键 | 结论 | 证据 |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh-persona` | 存在 | `prefix`、`includeRuntimeContext` | 兼容 | `node_modules/@deepseek-ai/dsh-persona/lib/types/index.d.ts` |
| `@deepseek-ai/dsh-agent-instructions` | 存在 | `maxBytes` | 兼容 | `dsh-agent-instructions/lib/types/config.d.ts:16` |
| `@deepseek-ai/dsh-tool-bash` / `dsh-tool-pwsh` | 存在 | `disabled` 表达式（宿主 JsExpr） | 兼容 | 两包 `package.json` 与 0.3.0 安装目录 |
| `@deepseek-ai/dsh-tool-fs` | 存在 | `applyPatch` | 兼容 | `dsh-tool-fs/lib/types/index.d.ts:26` |
| `@deepseek-ai/dsh-tool-fs-search` | 存在 | `sampleOverCapGlobResults` | 兼容 | `dsh-tool-fs-search/lib/types/index.d.ts:47` |
| `@deepseek-ai/dsh-tool-jobs` | 存在 | 无 | 兼容 | 0.3.0 安装目录 |
| `@deepseek-ai/dsh-tool-todo` | 存在 | `allowParallelInProgress` | 兼容 | `dsh-tool-todo/lib/types/index.d.ts:38` |
| `@deepseek-ai/dsh-tool-web` | 存在 | `fetch`、`searchTimeoutMs` | 兼容 | `dsh-tool-web/lib/types/index.d.ts:35-52` |
| `@deepseek-ai/dsh-skill-filesystem` / `dsh-tool-skill` | 存在 | 无 | 兼容 | 0.3.0 安装目录 |
| `@deepseek-ai/dsh-compaction-basic` | 存在 | `auto`、`thresholdRatio`、`maxTokens` | 兼容 | `dsh-compaction-basic/lib/types/types.d.ts:15,27` |
| `@deepseek-ai/dsh-command-compact` | 存在 | 无 | 兼容 | 0.3.0 安装目录 |
| `@deepseek-ai/dsh-compaction-tool-result-pruner` | 存在 | `thresholdChars`、`headChars`、`tailChars` | 兼容 | `dsh-compaction-tool-result-pruner/lib/types/types.d.ts:6-10` |
| `@deepseek-ai/dsh-agent-preset` | 存在 | `id`、`name`、`description`、`order`、`plugins` | 兼容 | `dsh-agent-preset-registry/lib/types/definition.d.ts:4` |
| `cordis:group` 的 `isolate` 键 `compaction`、`toolResultPruner` | 两个服务名都仍在 | — | 兼容 | `dsh-compaction-basic/src/types.ts:9`；`dsh-compaction-tool-result-pruner/src/index.ts:59` |
| `dsh-coding/editor`、`dsh-coding/preset`、`dsh-coding/verifier` | 插件自身入口 | — | 不适用 | `package.json` 的 `exports` |

结论：patch 文件不需要因 0.3.0 改动任何插件名或配置键。

## 三、依赖与运行时版本

| 依赖 | 目标版本 | 结论 |
| --- | --- | --- |
| DSH 宿主（`engines.dsh`） | `>=0.3.0-rc.1 <0.4.0` | 已对齐：目标宿主从 0.2.x 换成 0.3.x，上限卡在 0.4.0 之前 |
| Node（`engines.node`） | `^24.22.3 \|\| >=26.13.1` | 已对齐：与 `@deepseek-ai/dsh@0.3.0-rc.1` 的 `engines` 一致 |
| `@deepseek-ai/cordis` | `4.2.0` | 已对齐：0.3.0 包 peer 要求 `~4.2.0`，此前为 4.1.0 |
| `@deepseek-ai/schemastery` | `^3.20.0` | 已对齐：官方客户端包依赖 `~3.20.0` |
| `react` | `^19.3.1` | 已对齐：开发依赖，运行时由宿主模块表提供 |
| `typescript` | `5.9.x` | 保持：最新 5.9.3，TS 7 作为后续单独迁移，不在本次引入 |

## 四、本机无法验证的项

以下是本次审计的边界，不要把这些结论当成已验证：

- 浏览器真实渲染（会话控制卡片、阶段胶囊、模型下拉）：只做了类型检查、单测与 0.3.0 包源码对照，未做 GUI 自动化。
- 真实模型轮次里的 pre-step 工具表裁剪：隔离探针只挂载预设、不发起模型请求；该路径由单测的假宿主覆盖。
- 桌面 App 版本：审计当轮是 0.2.2-rc.5；随后已升级到 0.3.0-rc.2，并在该宿主上复跑了隔离探针与本地 `link:` 挂载验证（见第五节的 0.3.0-rc.2 复验记录）。GUI 可视渲染仍未做自动化验证。
- cordis 4.2 的 HMR 与重载行为：只做了类型检查与挂载探针，未做长会话重载实验。

## 五、验证记录

本地静态与单测验证：

```bash
fnm exec --using=24.22.3 -- pnpm typecheck
fnm exec --using=24.22.3 -- pnpm build
fnm exec --using=24.22.3 -- pnpm test
```

结果为 343 个用例全部通过（pass 343 / fail 0）。测试跑的是构建产物 `lib/*.js`，因此这条记录同时证明 `pnpm build` 产出的产物与源码一致。

隔离宿主验证：在 `/tmp` 独立安装 0.3.0-rc.1，用临时 `DSH_HOME` 挂载本仓库的 `dsh-coding`，跑挂载探针：

```bash
H=/tmp/dsh-probe-home && rm -rf "$H" && mkdir -p "$H/profiles/probe/node_modules"
cat > "$H/profiles/probe/package.json" <<'JSON'
{ "name": "dsh-profile-probe", "private": true,
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "dsh-coding"] } },
  "dependencies": { "dsh-coding": "link:/绝对路径/dsh-coding" } }
JSON
printf '[]\n' > "$H/profiles/probe/cordis.yml"
printf '[]\n' > "$H/profiles/probe/cordis.patch.yml"
ln -sfn /绝对路径/dsh-coding "$H/profiles/probe/node_modules/dsh-coding"
DSH_HOME="$H" DSH_INSTALL_DIR=/tmp/dsh030 \
  fnm exec --using=24.22.3 -- node scripts/mount-probe.mjs
```

探针输出（原样）：

```text
roster:
 - dsh-coding (Coding)
 - dsh-coding-planner (Coding planner worker)
 - dsh-coding-implement (Coding implement worker)
 - dsh-coding-verify (Coding verify worker)
 - dsh-coding-verify-instructions (Coding verify worker (repo instructions))
resolve: dsh-coding
MOUNT OK
prompt context coding:language: "Language: 本会话使用中文。"
tools: apply_patch, bash, coding_handoff, coding_mode, coding_reasoning, coding_stage, create_goal, delegate_implement, delegate_plan, delegate_verify, edit, get_goal, glob, grep, job_kill, job_list, job_output, list_agents, read, read_image, run_verification, send_message, skill, subagent, subagent_fork, todo_write, update_goal, wait_agent, web_fetch, workflow, write
projection dshCodingStage: {"active":false,"mode":"auto","stage":"requirements","latest":0}
after agent-preset/selected: {"active":true,"mode":"auto","stage":"requirements"}
settings namespace: dsh-coding (auto=false) {"defaultMode":"auto","implementWorkerModel":"auto","verifyWorkerModel":"auto","plannerWorkerModel":"auto","language":"auto","reasoning":"auto"}
```

结论：插件在 0.3.0-rc.1 宿主上能完成预设挂载、语言提示段注册、投影注册与选中事件、设置命名空间发布；两处破坏已由 `src/preset.ts`、`src/client/index.ts`、`src/client/config-page.ts` 的改动闭环。

### 0.3.0-rc.2 复验记录

审计结束后本机桌面 App 升到了 0.3.0-rc.2，因此用同一份产物在 rc.2 宿主上复跑了一次探针。安装步骤与 rc.1 段相同，只把安装版本与 `DSH_INSTALL_DIR` 换掉：

```bash
rm -rf /tmp/dsh032 && mkdir -p /tmp/dsh032 && cd /tmp/dsh032
fnm exec --using=24.22.3 -- npm init -y
fnm exec --using=24.22.3 -- npm install --no-audit --no-fund @deepseek-ai/dsh@0.3.0-rc.2
```

临时 profile 复用 rc.1 段的创建命令（`H=/tmp/dsh-probe-home`），然后：

```bash
DSH_HOME=/tmp/dsh-probe-home DSH_INSTALL_DIR=/tmp/dsh032 \
  fnm exec --using=24.22.3 -- node scripts/mount-probe.mjs
```

探针输出（原样，退出码 0）：

```text
roster:
 - dsh-coding (Coding)
 - dsh-coding-planner (Coding planner worker)
 - dsh-coding-implement (Coding implement worker)
 - dsh-coding-verify (Coding verify worker)
 - dsh-coding-verify-instructions (Coding verify worker (repo instructions))
resolve: dsh-coding
MOUNT OK
prompt context coding:language: "Language: 本会话使用中文。"
tools: apply_patch, bash, coding_handoff, coding_mode, coding_reasoning, coding_stage, create_goal, delegate_implement, delegate_plan, delegate_verify, edit, get_goal, glob, grep, job_kill, job_list, job_output, list_agents, read, read_image, run_verification, send_message, skill, subagent, subagent_fork, todo_write, update_goal, wait_agent, web_fetch, workflow, write
projection dshCodingStage: {"active":false,"mode":"auto","stage":"requirements","latest":0}
after agent-preset/selected: {"active":true,"mode":"auto","stage":"requirements"}
settings namespace: dsh-coding (auto=false) {"defaultMode":"auto","implementWorkerModel":"auto","verifyWorkerModel":"auto","plannerWorkerModel":"auto","language":"auto","reasoning":"auto"}
```

同一次检查里还确认了桌面侧事实：App 的 `CFBundleShortVersionString` 为 `0.3.0-rc.2`，`app.asar` 内 `@deepseek-ai/dsh-tools` 为 `0.3.0-rc.2`、`@deepseek-ai/cordis` 为 `~4.2.0`；`~/.dsh/profiles/desktop` 的 `package.json` 包含 `link:` 依赖、`bundles` 含 `dsh-coding`、`node_modules/dsh-coding` 软链存在，`plugin-operations` 记录为 `dsh-coding 0.2.0 install … applied`。本会话记录里能看到 `agent-preset/selected: dsh-coding`、阶段切换、9 次 `delegate_implement` 与 3 次 `run_verification`，没有 error 事件或失败工具结果。

边界：浏览器可视渲染仍未自动化验证；真实模型轮次的 pre-step 工具表裁剪仍只由单测的假宿主覆盖。
