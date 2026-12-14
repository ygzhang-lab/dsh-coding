# dsh-coding v0.2.1 发布说明

> GitHub Release `v0.2.1` 正文；完整变更见 [CHANGELOG](https://github.com/ygzhang-lab/dsh-coding/blob/main/docs/CHANGELOG.md)。

本版无破坏性变更，适用于 DSH 0.3.0-rc.1 及以上。

- 启用任务单提醒：清单连续 16 步未更新时提示模型核对进度。
- 修正模型可见文案：planner 不再写死“pro model”，交付记录参数描述改为英文。
- 明确 `targeted` 与 `package` 默认同一命令，避免重复验证。

验证：typecheck、build、test 全绿，344 个用例通过。直接升级到 0.2.1 并重启 DSH 即可，无需改配置。
