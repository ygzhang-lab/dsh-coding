# dsh-coding v0.2.0 发布说明

> 可直接用作 GitHub Release `v0.2.0` 的正文；完整变更见 [docs/CHANGELOG.md](https://github.com/ygzhang-lab/dsh-coding/blob/main/docs/CHANGELOG.md)。

本版把插件目标宿主对齐到 DSH 0.3.0-rc.1（已在 0.3.0-rc.2 上实测），修复 0.3.0 移除宿主接口导致的阶段工具表失效与模型目录不可用。

## 破坏性变更

- 宿主：DSH `>=0.3.0-rc.1 <0.4.0`；0.2.x 宿主不再支持。
- Node：`^24.22.3 || >=26.13.1`（与宿主 `engines` 一致）。
- 依赖：`@deepseek-ai/cordis` 4.2.0、`@deepseek-ai/schemastery` ^3.20.0；开发依赖 `react` ^19.3.1、`@types/react` ^19.3.3（React 运行时仍由宿主提供）。

## 修复

- 阶段工具表恢复：0.3.0 移除了 `ctx.tools.view()` / `ctx.tools.schemas()`，旧版每步抛 `schemas is not a function` 且 implement 阶段不再裁剪；现改用 `ctx.tools.getAll()` 与 `ctx.tools.getAll(agent)` 的并集。
- 模型下拉恢复：`ctx.remote.session.modelCatalog()` 已移除，配置页改读 `ctx.remote.models.catalog()`。

## 升级

1. 确认宿主 `0.3.0-rc.1` 及以上，`node -v` 满足 `^24.22.3 || >=26.13.1`。
2. 更新插件到 0.2.0（插件页「更新」，或 `dsh plugin --profile <profile> add dsh-coding`）。
3. 重启 DSH；新建会话选 Coding，`/coding` 能报状态、设置页模型下拉能列出模型。

升级失败或需要回滚，见 [docs/PRODUCTION-FIX.md](https://github.com/ygzhang-lab/dsh-coding/blob/main/docs/PRODUCTION-FIX.md)。

## 验证

- `pnpm typecheck`、`pnpm build`、`pnpm test` 全绿，343 个用例通过。
- 在独立安装的 DSH 0.3.0-rc.1 与 0.3.0-rc.2 宿主上运行 `scripts/mount-probe.mjs`，退出码 0：`MOUNT OK`、31 个工具、语言提示段、投影与设置命名空间均正常；详见 [docs/UPGRADE-0.3.0.md](https://github.com/ygzhang-lab/dsh-coding/blob/main/docs/UPGRADE-0.3.0.md)。

## 发布方式

0.2.0 起由 GitHub Actions 发布（`.github/workflows/publish.yml`）：Release 发布时校验版本与标签、跑检查、确认未发布过，再用 npm Trusted Publishing（OIDC）发布并生成 provenance；预发布版本走 `next`，正式版走 `latest`。本机不再执行 `pnpm publish`。

## 已知限制

- 浏览器可视渲染（卡片、胶囊、模型下拉）未做自动化验证。
- 真实模型轮次的 pre-step 工具表裁剪仅由单测假宿主覆盖；隔离探针只做挂载。
