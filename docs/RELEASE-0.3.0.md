# dsh-coding v0.3.0 发布说明

> GitHub Release `v0.3.0` 正文；完整变更见 [CHANGELOG](https://github.com/ygzhang-lab/dsh-coding/blob/main/docs/CHANGELOG.md)。

本版是基于 0.2.1 的次版本更新，适用于 DSH `>=0.3.0-rc.1 <0.4.0`；已在 `0.3.0-rc.1` 与 `0.3.0-rc.4` 的默认原生根（native tool registry）流程上验证。Node 要求 `^24.22.3 || >=26.13.1`，与宿主一致。本版聚焦兼容性、安全边界和第三方工具治理。

## 重点内容

- **双版本兼容基线与发布前门禁**：新增 `scripts/version-compat.mjs` 矩阵 runner 与 `pnpm compat:check -- <版本>`，面向 DSH `0.3.0-rc.1` 与 `0.3.0-rc.4`。每个版本在系统临时目录的副本里安装目标宿主，执行类型检查、构建与完整测试，再搭建隔离 profile 验证真实挂载与 `codex → implement` 原生流程，不改动仓库自身依赖、lockfile 与真实 profile。CI 新增 `.github/workflows/compat.yml`，在 `pull_request`、推送到 `main` 以及被 `publish.yml` 调用时运行 rc.1 / rc.4 矩阵；`publish.yml` 的发布 job 通过 `needs: compatibility` 依赖该检查，任一版本失败则不发布。详见 [docs/COMPATIBILITY.md](COMPATIBILITY.md)。
- **P1：PTC 根 `run_code` fail-closed**：Coding 的门禁对保留入口 `run_code` 在判定最前无条件返回 `deny`，`pre-execute` 与 guard 共用该判定。Coding 会话不支持 PTC 根，`run_code` 不属于阶段工具，也不进入第三方白名单放行范围；`rc.4` 的真实 PTC 根负向探针确认被拒且标记文件不落盘。
- **P2：第三方工具默认拒绝、按写工具保守处理**：插件配置页新增两个可视化配置字段——`allowThirdPartyTools`（默认 `false`）与 `thirdPartyWriteToolWhitelist`（默认 `[]`，每行一个精确工具名，区分大小写）。宿主没有可靠的读写元数据，因此所有第三方工具一律按可能写入处理：总开关关闭时全部拒绝，白名单不生效；开启后也只放行精确命中白名单的名称。官方内置工具与 `dsh-coding` 自有工具不受该策略影响（worker 仍由各自预设工具集决定）。
- **官方内置工具误拦修复**：官方内置集合扩展为完整官方工具目录与 CUA 动态工具——DSH `0.3.0-rc.1` / `0.3.0-rc.4` 官方工具目录全部 86 个同名工具、`@deepseek-ai/dsh-cua` 动态注册的 `cua` / `cua_run_code`，并保留 `dsh-coding` 自有/已知工具与旧别名 `subagent_fork`。修复了官方内置 `cua_run_code` 等工具在 Coding 会话中被误判为第三方而拒绝的问题；`run_code` 仍由 P1 无条件拒绝。
- **Windows 兼容 runner 去除 `DEP0190`**：兼容 runner 经 pnpm 运行时优先使用注入的 `npm_execpath`，JS 入口用 `process.execPath` 运行、存在的原生可执行入口直接 `spawn`，仅在无可用入口或入口为批处理时回退 shell 路径；Windows 上 `compat:check` 日志不再出现 `DEP0190` / `DeprecationWarning`。

## 升级注意

- 这是 0.2.x 之后的次版本更新：第三方扩展工具默认从放行改为拒绝。如需继续使用某个第三方工具，请在插件配置页显式开启 `allowThirdPartyTools`，并把它的精确名称（区分大小写）逐行加入 `thirdPartyWriteToolWhitelist`；未开启总开关时白名单不生效。
- 升级后请完整退出并重启 DSH，新版本才会被运行中的进程加载。
- PTC 根仍不是支持路径：Coding 会话中的 `run_code` 会被拒绝，请使用 native tool registry。
- 官方工具目录或 CUA 插件升级后，官方内置清单需同步更新，以免新的官方内置工具被误归为第三方。

## 验证

- `pnpm typecheck` 通过；完整测试 **359/359** 通过（测试跑构建产物 `lib/*.js`）。
- `pnpm compat:check -- 0.3.0-rc.1` 与 `pnpm compat:check -- 0.3.0-rc.4` 均通过：两版各 359/359 测试通过，真实隔离挂载成功，原生流程七件套输出 `NATIVE FLOW OK`；`0.3.0-rc.4` 额外输出 `PTC GUARD OK`（真实 PTC 根下 `run_code` 被拒且标记未落盘）。
- Windows 上运行兼容检查的日志中无 `DEP0190` / `DeprecationWarning`。
- 本发布说明只记录本地已复现的验证结果；GitHub Actions 的兼容与发布结果以及 npm 上的版本状态以发布后实际运行与仓库元数据为准。