# DSH 双版本兼容基线（0.3.0-rc.1 / 0.3.0-rc.4）

本文说明方案 A 落地的兼容基线：同一份插件实现同时服务 DSH `0.3.0-rc.1` 与 `0.3.0-rc.4`，并由本地命令与 CI 矩阵复验。原生基线覆盖两版的默认原生根；`0.3.0-rc.4` 另外运行真实 PTC 根负向探针，确认 `run_code` 被 fail-closed 拒绝。PTC 根仍不是支持路径。

## 目的与边界

- 方案 A 的目的：在不按宿主版本分叉插件行为的前提下，证明两版 DSH 的默认原生根下，临时副本可以安装、类型检查、构建并跑完整测试，真实隔离宿主可以挂载 Coding 预设并显示投影，且 `codex` 模式能从 requirements 推进到 implement，工具表恰为七件套。
- **PTC 根（`run_code`）仍不是支持路径。** P1 现已通过 `checkTool` 对保留入口 `run_code` 无条件返回 `deny` 实现 fail-closed 拒绝：原因用英文模型可见文本说明不支持 PTC 根、`run_code` 在 Coding 会话中禁用，并提示切回 native tool registry（`tool-registry-native`）；这是宿主边界，不是阶段 gate，不返回 `ask`，也不把 `run_code` 加入阶段工具表或契约。`0.3.0-rc.4` 兼容矩阵额外运行真实 PTC 负向探针，确认 `tools.getAll` 仅返回 `run_code`、调用被拒且程序标记不落盘；`0.3.0-rc.1` 只跑默认 native 基线，不调用该探针。
- P1 的改动范围为 `checkTool` 入口、回归测试、兼容探针与文档，没有改阶段准入、`checkAdvance`、阶段契约、工具分类/工具表、配置 schema/UI 或 Session 事件。P2 现已实现第三方工具的保守门禁与可视化配置：`allowThirdPartyTools`（volatile，默认 `false`）与 `thirdPartyWriteToolWhitelist`（volatile，默认 `[]`）；完整语义见 [README](../README.md)、[DETAIL](DETAIL.md) 与测试说明，兼容矩阵本身仍聚焦 `0.3.0-rc.1` / `0.3.0-rc.4` 的默认原生流程与 `0.3.0-rc.4` 的 P1 PTC 负向探针。
- 0.2.x 宿主不在支持范围；当前兼容基线为 `0.3.0-rc.1` 与 `0.3.0-rc.4`，以兼容矩阵实际通过为准。

## 版本映射

`scripts/version-compat.mjs` 只接受下表中的目标版本，缺失或非法参数会打印用法并以退出码 1 结束。

| 目标宿主 `@deepseek-ai/dsh` | 临时副本 `@deepseek-ai/cordis`（devDependencies） | 临时副本 `@deepseek-ai/schemastery`（dependencies） |
| --- | --- | --- |
| `0.3.0-rc.1` | `4.2.0` | `^3.20.0` |
| `0.3.0-rc.4` | `4.2.1` | `~3.20.1` |

临时副本里所有 `@deepseek-ai/dsh-*` devDependencies 都改成目标宿主版本。版本映射只写进临时副本的 `package.json`；仓库自身的依赖声明、`engines`、版本号与 `pnpm-lock.yaml` 均不修改，也不产生按宿主版本分叉的运行时逻辑。

## 本地复跑

在仓库根目录执行（需要 Node.js 与 pnpm；脚本本身只用 Node 内置模块，不要求先跑根目录 `pnpm install`）：

```bash
pnpm compat:check -- 0.3.0-rc.1
pnpm compat:check -- 0.3.0-rc.4
```

两条命令都成功时分别打印 `COMPAT OK: DSH <版本> ...`；`0.3.0-rc.4` 的摘要还包含 `PTC run_code refusal probe`。任一步失败会打印 `COMPAT FAILED ...` 并以非零退出码结束。

## 矩阵步骤

每个目标版本依次完成第 1–5 步；第 6 步只在 `0.3.0-rc.4` 运行：

1. **临时副本安装、类型检查、构建与完整测试**：在系统临时目录的 `plugin/` 中改写临时 `package.json`，执行 `pnpm install --ignore-workspace --no-frozen-lockfile --ignore-scripts`、`pnpm run typecheck`、`pnpm test`。`pnpm test` 先构建 `lib/*.js`，再跑完整测试套件；失败立即终止。
2. **安装真实宿主**：在临时 `host/` 写私有 `package.json`，执行 `pnpm add @deepseek-ai/dsh@<目标版本> --ignore-scripts --dir <temp/host>`，并检查 `node_modules/@deepseek-ai/dsh/lib/profile-boot.js` 存在。探针从这个真实安装目录加载 `runProfile`（宿主的 `lib/profile-boot.js` 来自宿主安装目录，不是仓库 `lib/`）。
3. **搭建隔离 profile**：在临时 `home/profiles/probe` 写入 `dsh-profile-probe` 的 `package.json`（`bundles` 为 `@deepseek-ai/dsh-base` 与 `dsh-coding`，依赖用 `link:` 指向临时 `plugin/` 的绝对路径），写 `cordis.yml` 与 `cordis.patch.yml` 为 `[]`，并在 profile 的 `node_modules` 建指向临时插件的目录链接（Windows 用 junction）。
4. **真实挂载与投影**：以 `DSH_HOME=temp/home`、`DSH_INSTALL_DIR=temp/host`、`PROBE_OVERLAY=temp/plugin/scripts/probe-overlay.yml`、`ELECTRON_RUN_AS_NODE=1` 运行 `scripts/mount-probe.mjs`。先检查退出码为零，再显式断言输出含 `MOUNT OK`、`prompt context coding:language:`、`projection dshCodingStage: {"active":false`、`after agent-preset/selected: {"active":true`、`settings namespace: dsh-coding`，且不含 `MISSING` 或 `FAILED`，避免只凭退出码零假绿。
5. **原生根核心流程**：用同一隔离环境运行 `scripts/native-flow-probe.mjs`，经真实 `ctx.get('tools').execute` 顺序调用 `coding_mode({mode:'codex'})`、`read({file_path:'package.json'})`、`coding_handoff({goal,acceptance})`、`coding_stage({stage:'plan'})`、`todo_write({todos:[...]})`、`coding_stage({stage:'implement'})`。断言每步成功、最终 `ok=true` 且 `stage='implement'`、`status` 不含 `failure tool-table`，并断言 implement 的 `tools.getAll(agent)` 名称排序后恰为 `coding_handoff,coding_mode,coding_reasoning,coding_stage,delegate_implement,<平台 shell>,todo_write`（Windows 为 `pwsh`，其它平台为 `bash`）。成功后打印 `NATIVE FLOW OK: ...`。流程不请求真实模型，不走 PTC / `run_code`，不写工作区源码。
6. **PTC 根负向探针（仅 `0.3.0-rc.4`）**：在同一隔离 profile 上改用 `PROBE_OVERLAY=temp/plugin/scripts/probe-ptc-overlay.yml` 运行 `scripts/ptc-guard-probe.mjs`。覆盖文件关闭原生根（`tool-registry-native` `disabled: true`）、启用 PTC 根（`tool-registry-ptc` `disabled: false`），并插入 `agent-preset-registry`（`@deepseek-ai/dsh-agent-preset-registry`，`default: dsh-coding`）保留预设注册表，使 Coding 预设能在真实 PTC 根下挂载。探针断言 `ctx.get('tools').getAll(agent)` 的名称恰为 `['run_code']`，证明真的处在 PTC 根而不是 native 假绿；并先确认工作目录下本进程专用的标记文件 `ptc-guard-marker-<pid>.txt` 尚不存在，再经 `ctx.get('tools').execute` 发一个直接调用 `run_code` 的 batch，其参数携带的程序尝试通过 `node:fs/promises` 写出该标记文件。探针断言 batch 恰有 1 个 result、`result.isError === true`，合并 `result.content` 中文本 block 的 `text` 后匹配 `/PTC/` 与 `/native/i`（拒绝信息可读且指向 native），并断言标记文件仍不存在（程序未执行）。成功后打印 `PTC GUARD OK: ...`。`0.3.0-rc.1` 不调用该探针。

## 隔离与清理

- 兼容脚本用 `fs.mkdtempSync(join(os.tmpdir(), 'dsh-coding-compat-'))` 创建临时根目录，把当前仓库复制到其中的 `plugin/`；复制排除顶层的 `node_modules`、`.git`、`lib`、`.agents` 及 `.tmp*`。构建与测试只发生在临时副本，真实仓库的源码、依赖声明与 lockfile 不会被改写。
- 真实宿主安装到临时 `host/`，探测 profile 在临时 `home/`，`DSH_HOME`、`DSH_INSTALL_DIR`、`PROBE_OVERLAY` 与 `PROBE_PROFILE` 都显式指向临时目录。**不会读取或写入用户的真实 DSH_HOME / `desktop` profile，也不要求关闭或重载正在运行的 DSH。**
- PTC 负向探针只在 `0.3.0-rc.4` 的临时副本上运行：它继承同一 `probeEnv` 的临时 `DSH_HOME` / `DSH_INSTALL_DIR` / `PROBE_PROFILE`，仅把 `PROBE_OVERLAY` 换成临时插件里的 `scripts/probe-ptc-overlay.yml`。标记文件落在探针进程的 `process.cwd()`（即临时 `plugin/`），不写真实仓库；无论成败，探针 `finally` 都会清理该 PID 专用标记路径、释放 agent handle 并 shutdown，失败或标记意外出现时以非零退出码结束，runner 再递归清理整个临时目录。
- 无论成功或失败，`finally` 都递归删除临时目录；Windows 上传 `maxRetries` / `retryDelay` 以减少短暂文件锁导致的清理失败。
- 探针只用 `assert` 校验关键事实并打印上述固定英文标记（`MOUNT OK`、`NATIVE FLOW OK:`、仅 rc.4 的 `PTC GUARD OK:`），失败时先输出原始日志，再以可读错误与非零退出码结束。

## CI 与发布门禁

- `.github/workflows/compat.yml` 在 `pull_request`、`push` 到 `main`、以及 `workflow_call` 时运行；权限只申请 `contents: read`。
- 单 job `compatibility`，`runs-on: ubuntu-latest`，矩阵 `dsh: ['0.3.0-rc.1', '0.3.0-rc.4']`，`fail-fast: false`，两版各自独立报告结果。步骤使用 `actions/checkout@v7`、`pnpm/action-setup@v6`（`12.16.1`）、`actions/setup-node@v7`（`.node-version` 与 pnpm 缓存），然后运行 `pnpm run compat:check -- ${{ matrix.dsh }}`；不预先在仓库根安装依赖。
- `.github/workflows/publish.yml` 的 `publish` job 通过 `needs: compatibility` 依赖调用 `./.github/workflows/compat.yml` 的矩阵。任一目标版本失败，兼容 job 失败，`publish` 不会运行；发布触发条件、权限、并发与发布步骤保持原样。

## 不在本轮范围

- PTC 根适配与 `run_code` 嵌套调用策略、PTC Node API 限制：PTC 根仍不是支持路径，本轮只实现并验证 `run_code` 的无条件 fail-closed 拒绝，不做 PTC 根支持或嵌套调用策略。
- 第三方/未知工具的默认放行已由 P2 收敛为保守门禁（现已实现，不再是后续规划）：新增两个可在插件页编辑的 volatile 字段 `allowThirdPartyTools`（默认 `false`）与 `thirdPartyWriteToolWhitelist`（默认 `[]`）。Coding lead 将所有第三方工具按可能写入处理，四种组合由测试覆盖：总开关关闭时无论名单如何全部拒绝（白名单命中也一样）、开启但名单为空拒绝、开启但名称未精确匹配拒绝、开启且精确命中才放行。第三方仅指不在 `dsh-coding` 自有/已知工具（`TOOL_CLASSES` 收录）与 DSH 官方内置集合中的扩展；官方内置按 `0.3.0-rc.1` / `0.3.0-rc.4` 官方工具目录 `tool-catalog.zh.md` 的全部 86 个同名工具识别，并包含 `@deepseek-ai/dsh-cua` 动态注册的 `cua`、`cua_run_code`，同时保留旧别名 `subagent_fork`（`ask_user_question`、`exit_plan_mode`、`schedule_*`、`plugin_manager`、`str_replace_editor` 等官方工具因此不受限制）。官方工具目录随 DSH 升级变更时需同步这份识别清单。官方内置工具与 `dsh-coding` 自有工具不受这两个字段限制，worker 仍由预设工具集决定；`run_code` 的 P1 无条件拒绝优先于白名单，即使列入白名单也不放行，PTC 根仍不支持。上述契约见 [README](../README.md)、[DETAIL](DETAIL.md) 与测试说明。兼容矩阵覆盖的只是 `0.3.0-rc.1` / `0.3.0-rc.4` 的默认原生流程与 `0.3.0-rc.4` 的 P1 PTC 负向探针，不代表支持 PTC 根。
