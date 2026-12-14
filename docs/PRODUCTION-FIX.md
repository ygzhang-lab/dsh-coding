# DSH 0.3.0-rc.1 生产环境升级与修复方案

本文面向使用者与运维，说明把本插件从 0.1.2 升到 0.2.0、并把宿主升到 DSH 0.3.0-rc.1 的完整操作步骤、验证方法与回滚路径。契约事实与证据见 `docs/UPGRADE-0.3.0.md`，本文只讲怎么做。

本次涉及的版本基线：

| 项 | 目标 |
| --- | --- |
| 插件 | `dsh-coding@0.2.0` |
| 宿主（`engines.dsh`） | `>=0.3.0-rc.1 <0.4.0` |
| Node（`engines.node`） | `^24.22.3 \|\| >=26.13.1`（与 `@deepseek-ai/dsh@0.3.0-rc.1` 的 `engines` 一致） |
| `@deepseek-ai/cordis` | `~4.2.0` |
| `@deepseek-ai/schemastery` | `~3.20.0` |

## 一、症状与影响

### 1. 实现阶段工具表裁剪失效

- 现象：每次 pre-step 记一条 `TypeError`，日志关键字为 `ctx.tools.schemas is not a function` 或 `dsh-coding: tool-table failed`。
- 原因：0.3.0 移除了 `ctx.tools.view()` / `ctx.tools.schemas()`，0.1.2 仍在调用。
- 影响面：所有会话的每一次 pre-step；implement 阶段不再按阶段裁剪工具表，模型在实现阶段仍能看到全部工具（guard 仍会拒绝越界调用，因此是「看得见、调不动」，不是越权）。

### 2. 配置页模型下拉失败

- 现象：插件设置页的模型下拉报 `The Host does not expose the session model catalog Remote.`（旧文案中含 `session` 字样）。
- 原因：0.3.0 移除了 `ctx.remote.session.modelCatalog()`，0.1.2 仍从该 Remote 取模型目录。
- 影响面：插件设置页无法列出 provider/模型，给 planner / implement / verify 指定模型这项配置不可用；主流程 `auto` 不受影响。

### 3. cordis / schemastery 版本不匹配

- 现象：安装或更新依赖时出现 peer 依赖告警（`@deepseek-ai/cordis` 期望 `~4.2.0`，实际解析到 4.1.0）。
- 原因：0.3.0 宿主包 peer 要求 `@deepseek-ai/cordis ~4.2.0`，插件 0.1.2 锁 4.1.0；官方客户端包依赖 `@deepseek-ai/schemastery ~3.20.0`。
- 影响面：客户端可能同时加载两份 cordis，出现上下文/服务实例不一致，客户端插件行为不可预测。

### 4. Node 版本不足导致宿主拒绝启动

- 现象：0.3.0 宿主启动即报引擎不满足并退出。
- 原因：宿主 `engines.node` 要求 `^24.22.3 || >=26.13.1`，低版本 Node 不满足。
- 影响面：整机范围内 DSH 起不来，与插件无关，但会表现为「升级后哪儿都不对」。

## 二、诊断

按下面顺序逐条确认，任何一条不符合就先修它，再看后面。

### 1. 确认宿主版本

在宿主安装目录（隔离安装时把工作目录换成该安装目录）执行：

```bash
node -p "require('@deepseek-ai/dsh/package.json').version"
```

判据：输出 `0.3.0-rc.1`。低于该版本说明宿主尚未升级，属于第三节第 5 步的情形。

### 2. 确认 Node 版本

```bash
node -v
```

判据：`v24.22.3` 及以上（或 `v26.13.1` 及以上）。低于该范围时宿主会拒绝启动。

### 3. 确认插件依赖解析

在插件仓库（或 profile 目录）执行：

```bash
pnpm ls @deepseek-ai/cordis @deepseek-ai/schemastery
```

判据：`@deepseek-ai/cordis` 为 `4.2.x`，`@deepseek-ai/schemastery` 为 `3.20.x`。出现 `4.1.0` 或 3.20 以下，说明仍在用旧解析结果。

### 4. 搜索宿主日志 / 控制台关键字

```bash
grep -nE "ctx\.tools\.schemas is not a function|dsh-coding: tool-table failed|The Host does not expose the session model catalog Remote\.|modelCatalog" \
  <宿主日志文件>
```

判据：命中任一即说明当前加载的插件仍是 0.1.x，按第三节处理。

## 三、修复步骤（生产）

按顺序执行，命令可逐字复制。

### 1. 安装 Node

```bash
fnm install 24.22.3
fnm exec --using=24.22.3 -- node -v
```

使用 nvm 时安装同一版本即可。判据：最后一条输出 `v24.22.3`。

### 2. 更新插件到 0.2.0

- npm 包场景：在 profile 目录执行

  ```bash
  pnpm add dsh-coding@0.2.0
  ```

- 桌面 GUI 场景：在「插件」页把 DSH Coding 更新到 `0.2.0`。
- 源码挂载场景：在插件仓库执行

  ```bash
  pnpm install && pnpm typecheck && pnpm build && pnpm test
  ```

### 3. 核对依赖

```bash
pnpm ls @deepseek-ai/cordis @deepseek-ai/schemastery
```

判据：`4.2.x` / `3.20.x`。若 profile 仍解析到 `4.1.0`，删除该 profile 的 `node_modules` 后重新安装依赖。

### 4. 重启 DSH 并确认版本

重启 DSH，确认插件页显示 `0.2.0`。只替换 `lib/` 下的产物不会热更新，必须重启。

### 5. 宿主与插件的安装顺序

若 0.3.0 宿主尚未安装：先在目标环境安装/更新 DSH 到 `0.3.0-rc.1`，再安装本插件。顺序颠倒会得到「0.1.2 插件 + 0.3.0 宿主」的组合，也就是第一节的全部症状。

## 四、验证

### 1. 单元与构建

```bash
pnpm typecheck && pnpm build && pnpm test
```

判据：343 个用例全部通过（`pass 343` / `fail 0`）。注意测试跑构建产物 `lib/*.js`，改过 `src/` 必须先 `pnpm build`。

### 2. 隔离挂载探针（不改用户 profile）

在插件仓库执行以下命令（把 `/绝对路径/dsh-coding` 换成仓库绝对路径；`/tmp/dsh030` 换成目标宿主安装目录）：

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

判据：输出含 `MOUNT OK`、`prompt context coding:language`、`projection dshCodingStage`、`settings namespace: dsh-coding`，进程退出码 0。

### 3. 会话冒烟清单

逐条执行，观察「期望」列：

| 做什么 | 期望 |
| --- | --- |
| 新建会话并选择 Coding 预设 | 首条消息出现阶段契约（requirements / plan / implement / verify / deliver） |
| 执行 `/coding` | 返回当前阶段、模式等状态 |
| 进入 implement 阶段 | 工具表只保留 delegation 集合（`delegate_implement` 等），其它写工具不可见 |
| 打开插件设置页的模型下拉 | 能列出 provider / 模型，选择后能保存 |
| 执行 `/coding memory` | 能写出交接文档 |

### 4. 回归判据

- 宿主日志不再出现第二节第 4 步的任一关键字。
- implement 阶段 `delegate_implement` 可见，`apply_patch`、`write`、`edit` 等其它写工具不可见。

## 五、回滚

### 1. 插件回滚

```bash
pnpm add dsh-coding@0.1.2
```

GUI 场景也可以在「插件」页安装旧版。判据：插件页版本显示 `0.1.2`，依赖解析回到 `@deepseek-ai/cordis 4.1.0`，目标宿主回到 0.2.x。

### 2. 宿主回滚

0.3.0 宿主不能跑 0.1.2 插件；要回滚插件，先把宿主回滚到 `0.2.2-rc.5`。

判据：宿主版本输出 `0.2.2-rc.5`，且插件 0.1.2 正常加载、第二节第 4 步的关键字不再出现。

### 3. profile 备份

更新前先备份 profile 下的 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`；回滚时还原这三个文件并重新安装依赖。

```bash
pnpm install
```

判据：依赖树回到备份时的解析结果（`pnpm ls @deepseek-ai/cordis` 输出 4.1.0 等），重启后插件页版本与备份时一致。

### 4. 每一步的判定现象

| 步骤 | 判定现象 |
| --- | --- |
| 插件回滚 | 插件页版本从 0.2.0 变为 0.1.2；`pnpm ls` 的 cordis 变为 4.1.0 |
| 宿主回滚 | 宿主版本号变为 `0.2.2-rc.5`；0.1.2 插件能正常加载 |
| profile 还原 | 三个文件内容与备份一致；重新安装后依赖解析与备份时相同 |
| 全量回滚完成 | 第二节第 4 步的关键字从日志消失，会话可按原方式工作 |

## 六、残留风险与未验证项

- 本机桌面 App（`/Applications/DeepSeek Harness.app`）仍是 `0.2.2-rc.5`，本次没有覆盖安装；0.3.0 的运行验证来自 `/tmp` 独立安装的 CLI 宿主。因此 0.3.0 的 GUI 行为未实测。
- 真实模型轮次的 pre-step 工具表裁剪只在单测的假宿主上验证过；隔离探针只做挂载，不发起模型请求。
- 若决定覆盖安装桌面 App：使用官方更新通道或官方安装包，安装后按第四节第 3 步的清单复测。本仓库不含 App 安装脚本，该步骤未验证。
