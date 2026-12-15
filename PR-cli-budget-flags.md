# PR 草稿：feat(cli): 给 CLI 增加花费/时长硬闸

- 分支：`feat/cli-budget-flags`
- 基线：`origin/main` @ `d8ef8724`
- 提交：`b20ee76`（功能与测试）、`1ff701d`（docs/IDEAS.md，归档用独立提交）
- 状态：本地已提交，未推送、未开 PR（本机无 GitHub 凭据，`git push` 报 `could not read Username`；MCP GitHub 工具也连不上）。补丁见 `feat-cli-budget-flags.patch`。

## 根因

引擎早就有每 run 的三道上限：`maxModelCallsPerRun`（默认 80）、`maxTokensPerRun`（默认 0，即不限）、`deadlineMinutes`（默认 120，下限 1）。它们由 `resolveConfig` 收口、由 `buildLimits` 变成 `run.limits`、由 `budgetStop` 在每次 spawn 前检查。但 `bin/teamlead.js` 从来没有把这三个值暴露到命令行，`--max-subtasks` 与 `--planner-*` 之外没有刹车；只用 CLI 的人在长任务上只能等它跑完或手动 `cancel`。

## 改了什么

只有两个文件，不新增依赖，不动引擎与发布包。

- `bin/teamlead.js`
  - 新增 `--max-calls <次数>`、`--max-tokens <个数>`：非负整数，`0` 表示不限，非法值退出码 2。
  - 新增 `--deadline <分钟>`：只接受 1–720 的整数；`0` 明确报用法错误，而不是交给 `bounded` 悄悄改成 1 分钟。
  - 三个值经 `resolveConfig` 接到已有的 `maxModelCallsPerRun` / `maxTokensPerRun` / `deadlineMinutes`，没有新增引擎逻辑。
  - USAGE 补三行选项与四条语义说明。
- `test/teamlead-bin.test.mjs`：复用 `startBin` / `tempDirs` / `fake-agent-cli.mjs`，新增五组用例（解析校验、USAGE 语义、`--max-calls 2` 预算停止、上限接线、resume 不能放宽）。

## 四条语义（USAGE 里逐条写明）

1. 调用数统计整个 run 的子进程调用，包含规划尝试和修复重试；`--max-calls 2` 很可能是「规划 + 1 个子任务」，不是两个子任务。
2. token 上限依赖子 agent 上报 usage；自定义命令通常不上报，token 闸不会生效，调用次数与时长仍然有效。
3. deadline 是单次执行窗口，不是整个 run 的总时长；排队结束和每次 resume 会重新计时。
4. 调用次数与 token 上限在 resume 时只能收紧不能放宽；被上限停下的 run 不能靠 resume 加预算，只能新开 run。

## 验收点与结果

| 验收点 | 结果 |
| --- | --- |
| 三类非法值退出码 2，`--deadline 0` 报用法错误 | 通过：`-1` / `1.5` / `abc` / 空串 / `721` / 缺值逐一断言退出码 2 与错误文本；`parseArgs` 层断言 `--deadline 0` 抛用法错误，`--max-calls 0` / `--max-tokens 0` / `--deadline 720` 正常 |
| USAGE 四条语义齐全 | 通过：`--help` 输出断言四条语义文本 |
| `FAKE_PLAN_MODE=multi` + `--max-calls 2` 集成 | 通过：`run.budgetStop.detail` = `model-call budget reached (2/2 calls)`；`run.counters.spawns === 2`；状态 `partial`（非 `completed`）；CLI 输出含 `原因：model-call budget reached (2/2 calls)`，合并报告把第二个子任务列进「未交付」 |
| 高上限接线 | 通过：`--max-calls 50 --max-tokens 1000000 --deadline 5` 跑完，`run.limits` 三个值分别为 50 / 1000000 / 5，没有等待 deadline |
| 恢复边界 | 通过：先 `--max-calls 2` 造出预算停止的 run，再 `resume --max-calls 100`，`limits.maxModelCalls` 仍为 2、`overrides.maxModelCalls` 仍为 2、状态仍非 `completed` |
| `npm test` / `npm run check` | 全绿：`npm test` 1685/1685；`npm run check` 通过（含 `check-pack: ok — 127 file(s)`） |

## 没验证的部分

- 没有真实宿主与真实 `claude` / `codex` / `opencode` 的端到端验证；测试里的子 agent 是 `test/fixtures/fake-agent-cli.mjs`，它会上报 usage，所以 token 闸的真实「读不到用量」路径只由 USAGE 文字说明，没有用例覆盖（自定义命令不上报 usage 属于外部 CLI 行为，仓库内无法稳定复现）。
- deadline 只用 5 分钟的高上限验证接线，没有真的跑到到期；到期中止路径由引擎既有测试覆盖，本 PR 未改动它。
- 预算停止时合并报告本身不带预算说明（`run.report` 由 `lib/report.js` / `deterministicJoin` 生成，不在本 PR 允许改的范围内）；预算原因出现在 CLI 的状态行与 `原因：` 一行，以及运行记录的 `budgetStop` 字段。若要在报告正文里加一段预算说明，需要另开任务改 `lib/report.js`。
- PR CI（ubuntu/windows × Node 22/24）未跑：分支没有推上去。
- 一次 `npm run check` 出现过 1 个用例失败（输出被截断，未记录到用例名），随后 3 次全量 `npm test` / `npm run check` 均全绿，未复现；倾向时序类不稳定，但没有证据，按未验证处理。

## 风险

- 新增参数只走 CLI 解析，MCP 与 DSH 插件不受影响；`resolveConfig` 的既有夹取范围不变（调用数上限 10000、token 上限 1e12、分钟 1–720），超过上限的入参仍按这些范围夹取。
- `--deadline 0` 从「静默变成 1 分钟」改为「用法错误」，是行为变化，但此前没有任何用户能通过 CLI 传这个值，不存在兼容负担。
