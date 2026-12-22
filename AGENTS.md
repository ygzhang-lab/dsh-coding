# AGENTS.md — DSH Coding 编程智能体维护指南

面向智能体与维护者的通用指令与仓库入口。使用者看 [README](README.md)；为什么这样设计见 [docs/DETAIL.md](docs/DETAIL.md)。

## 这个仓库的目标与成功标准

这是 DSH 的编程智能体插件。它存在的目的是让一个工程任务按 requirements → plan → implement → verify → deliver 走完，并且每一步都在插件侧留下可查的证据（阶段、工具表、验证记录、交接记录），而不是靠模型自觉。

一次好的改动：门禁仍然只用 `deny`，工具裁剪与 guard 拒绝两层仍然一致，测试跑构建产物 `lib/*.js` 后全绿，文档与 `src` 结构对得上（模块表、路径、约束编号）。后面所有规则都是从这几条成功标准推出来的；规则失效的后果写在每条规则后面。

## 项目背景

这是 DSH 的编程智能体插件。默认三个 worker（planner / implement / verify）跟随主代理当前模型（`auto`）；也可以在插件页分别给它们指定模型，例如 planner 用 pro、implement 与 verify 用 flash，做 Pro/Flash 分工。

**按目录阅读**（上游 `agent-instructions` 会在触碰对应目录文件时自动注入子文件；也可以主动读）：

- 改 `src/` 下任何代码前：先读 [src/AGENTS.md](src/AGENTS.md)（DSH 契约表、约束 1-27、src 模块表、调试表）。
- 改 `test/` 前：读 [test/AGENTS.md](test/AGENTS.md)（测试矩阵、验证步骤）。
- 改 `scripts/` 前：读 [scripts/AGENTS.md](scripts/AGENTS.md)（构建流程与挂载调试）。

## 会话边界：一次会话只跑同一个方向的任务

一个 Coding 会话只服务一个方向的任务：同一方向（同一个目标下继续修、继续补、继续验证）可以在同一会话里接着做；方向变了——换需求、换模块、换交付物——就新开会话，不要把两件事串在一个会话里。

原因：`coding_handoff` 的 constraints / decisions / findings / acceptance / tasks 等列表字段只追加，只有 `goal` 与 `delivered` 会覆盖。同一会话续做时，上一个任务的 `acceptance` 仍会满足新任务的 verify / deliver 门禁，等于用旧证据放行新任务，交付结论就不可信了。所以「同一个方向」是可以续做的边界，不是「上一个任务的验收标准也适用」的许可：换方向请新开会话，并在新会话里用 `/coding memory open` 接手。`coding_handoff({ reset: true })` 只重置验证重试预算，不清空交接记录。

## 0. 不可违背的硬规则（速览，完整条款见 src/AGENTS.md）

下面六条是上面成功标准的直接落点：破一条，任务流程就不再是「五步 + 证据」，而是模型想怎么走就怎么走。

1. 门禁只用 `deny`，不要改成 `ask`（审批语义）。详见 src/AGENTS.md 约束 1。改成 `ask` 会把拦截变成人工审批，没人确认时会话就停在原地，门禁等于不存在。
2. `tools.restrict` 裁剪与 `tools/pre-execute`/guard 拒绝必须双层并存。详见 src/AGENTS.md 约束 2。裁剪决定模型看得见哪些工具，guard 决定调用能不能过；少一层，另一条路径就能绕过阶段限制。
3. 子代理白名单只写在预设组合里，不继承父级限制，也不经 `agentOptions` 传递。详见 src/AGENTS.md 约束 4。继承会让 worker 按父级的临时状态干活，同一预设的行为随主会话漂移，问题复现不了。
4. 不新增自定义 Session 事件类型；新状态放进整值 checkpoint 或 `ctx.sessionProjections`。详见 src/AGENTS.md 约束 5。旧版本遇到未知事件会拒绝重开会话，等于让用户的会话记录打不开。
5. 所有监听与注册（含客户端 `locale`/Definition）都包在 `ctx.effect` 里。详见 src/AGENTS.md 约束 6。插件卸载或重载时只有 `ctx.effect` 里的东西会被回收，漏在外面的会重复注册、泄漏监听。
6. worker 路由只能是 `auto` 或显式 `provider/model`：`auto` 在派发时解析为主代理当前模型且仍过 `assertWorkerModel`；解析失败即派发失败，不得静默回退或替换成别的路由。详见 src/AGENTS.md 约束 7。静默回退会让回执里写的模型和实际干活的不一致，出问题时无从查起。

## 1. 环境与命令

- Node.js `^24.22.3 || >=26.13.1`（`.node-version` 锁定 24.22.3，与 DSH 0.3.0-rc.1 的 engines 一致）
- pnpm 12+
- DSH 0.3.0-rc.1 与 0.3.0-rc.4（宿主基线以兼容矩阵为准，PTC 边界见 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)；0.2.x 宿主不再支持）

```bash
pnpm install
pnpm typecheck   # tsc --noEmit
pnpm build       # 生成 lib/*.js、lib/types/**、lib/client.js
pnpm test        # 先 build，再 node --test test/*.test.mjs
pnpm compat:check -- 0.3.0-rc.1   # 临时副本 + 隔离宿主：类型检查、完整测试、真实挂载与原生根流程
pnpm compat:check -- 0.3.0-rc.4
```

**测试跑的是构建产物 `lib/*.js`，不是源码。** 改完 `src/` 必须先 `pnpm build` 再跑测试，否则测的是旧代码；测试矩阵与验证步骤细节见 [test/AGENTS.md](test/AGENTS.md)。

## 2. 目录总览

- `src/` —— 插件源码（含浏览器半 `src/client/`）；src 模块表见 [src/AGENTS.md](src/AGENTS.md)。
- `test/` —— node:test 用例（跑构建产物）。
- `scripts/` —— 构建流程与挂载调试脚本。
- `docs/` —— 设计文档。
- `locale/` —— 界面文案。
- 根文件 —— `cordis.patch.yml`、`package.json`、`README.md`。

## 3. 构建产物

| 入口                  | 产物              | 说明                                                          |
| --------------------- | ----------------- | ------------------------------------------------------------- |
| `dsh-coding`          | `lib/index.js`    | Host 设置服务；同时导出 `Config` 与 `configSchema`            |
| `dsh-coding/preset`   | `lib/preset.js`   | 预设运行时                                                    |
| `dsh-coding/editor`   | `lib/editor.js`   | `apply_patch`                                                 |
| `dsh-coding/verifier` | `lib/verifier.js` | `run_verification`                                            |
| `dsh-coding/client`   | `lib/client.js`   | 浏览器模块表：`window.__ModuleLoader__.load({ id, factory })` |

宿主代码只编译、不打包，所有 `@deepseek-ai/*` 保持外部引用，运行时由 DSH 安装目录解析；客户端用 esbuild 打包为 CJS，再由脚本包一层模块表工厂，React 由宿主模块表提供。`scripts/build.mjs` 先写临时目录、全部成功后才替换 `lib/`，构建失败不会留下半成品。

## 4. 发布

发布由 GitHub Actions 完成：`.github/workflows/publish.yml` 在 GitHub Release 发布（`release: published`）时自动把包发到 npm，使用 npm Trusted Publishing（OIDC）并生成 provenance，仓库不保存 npm token；本机不再执行 `pnpm publish`。只推 tag 不会触发发布。

发版步骤：

1. 提升 `package.json` 的 `version`，在 `docs/CHANGELOG.md` 写对应小节。
2. 本地自检：`pnpm typecheck && pnpm build && pnpm test`，再 `pnpm pack --dry-run` 确认 `files` 清单（lib/locale/docs/icon/patch）。
3. 提交并推送 `main`。
4. 打标签并推送：`git tag v<version> && git push origin v<version>`。
5. 在 GitHub 用该标签创建 Release 并发布（不要存草稿）：工作流会校验 `package.json` 版本与标签一致、跑检查（含构建产物存在性）、确认该版本未发布过，然后 `npm publish --provenance` 发布；含预发布标识的版本（如 `0.3.0-rc.1`）会以 `next` 标签发布，正式版走默认 `latest`。也可在 Actions 页对 `publish.yml` 手动 `workflow_dispatch`（跳过标签校验，仍会检查版本未发布）；手动触发默认勾选 `dry_run`，此时只跑到打包检查为止（跳过版本存在性检查与发布步骤），用于验证工作流本身。

npm 侧一次性配置（维护者）：npmjs.com → 包 `dsh-coding` → Settings → Trusted Publisher → GitHub Actions，owner `ygzhang-lab`、repo `dsh-coding`、workflow `publish.yml`、environment 留空（工作流不声明 environment）。仓库不需要配置 `NPM_TOKEN`/`NODE_AUTH_TOKEN` secret；本机 `prepublishOnly` 仍保留，仅在有人手动发布时兜底跑检查。

本地安装调试：把工作区挂进正在用的 profile（默认 `desktop`）**照 [scripts/AGENTS.md](scripts/AGENTS.md) 的「本地 profile 挂载」三步做**——`link:` 依赖 + `dsh.profile.bundles` + `node_modules` 软链；profile 配置由 HMR 监听，改完自动重组合；改 `lib/` 里的代码后要重启。`desktop` profile 被 App 独占，CLI 的 `dsh plugin --profile desktop ...` 会拒绝执行，不要在这上面绕路；也不要去逆向 `app.asar` 的安装实现。同一路径的 `link:` 不需要「先移除再安装」，重组合/重载即可换到新产物。

## 5. 跨平台注意事项

项目在 macOS 上开发，Windows 上继续维护时注意以下已实测的差异：

1. **shell 调用按平台分叉**：`src/tools/verification.ts` 的 `shellArgv()` 在 Windows 上返回 `['cmd.exe','/d','/s','/c',command]`，其它平台返回 `['/bin/sh','-c',command]`。任何断言 `argv` 前缀的测试都必须按 `process.platform` 推导期望值，不要硬编码 `/bin/sh`，否则 Windows 上测试直接红。
2. **DSH 沙箱会拦截子进程管道**：在 DSH 的 `workspace-write` 文件沙箱下，`pnpm build`（esbuild）与 `pnpm test`（`node --test` 为每个测试文件起子进程）会以 `spawn EPERM` 失败，因为子进程需要管道 stdio。这不是代码缺陷：在普通终端运行，或在 DSH 中对该命令提权后运行。
3. **`src/language/system-language.ts` 只有 macOS 分支**：读取 `AppleLanguages` 的探测仅 macOS 生效，其它平台返回空数组并回退到宿主的 locale 解析；改语言逻辑时不要假设该模块在 Windows 有输出，否则 Windows 上的语言提示段会一直是空的。
4. **路径处理一律用 `node:path`**：不要拼接 `/` 或假设大小写不敏感，Windows 上的分隔符与大小写规则不同；测试里的固定路径字符串（如 `/tmp/fixture`）只作为传入假 provider 的不透明值。
5. 文档与代码注释使用中文，标识符、命令、报错原文保持原样：翻译过的命令和报错搜不到、跑不通。

## 模块索引

| 模块 | 路径 | 文档 |
| --- | --- | --- |
| src | `src` | [AGENTS.md](src/AGENTS.md) |
| test | `test` | [AGENTS.md](test/AGENTS.md) |
| scripts | `scripts` | [AGENTS.md](scripts/AGENTS.md) |
