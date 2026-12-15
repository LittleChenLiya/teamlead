# 创意台账

按轮次记录想做的事、红队判决、支撑证据、是否执行，以及产物落在哪里。
这不是规格，也不是路线图：PROGRESS、DONE、GAPS 同样是过程记录，判决以代码和测试为准。

字段含义：

- **创意**：一句话说清要做的事，以及它解决谁的什么问题。
- **判决**：红队给的通过 / 否 / 推迟，以及限制范围。
- **证据**：仓库里能复核的现状（文件、函数、测试），不写推测。
- **执行**：做了还是没做；做了就给出分支、提交与验证结果。
- **产物**：PR 链接，或补丁与草稿的位置。

## 第 3 轮

### B. CLI 的花费/时长硬闸（`--max-calls` / `--max-tokens` / `--deadline`）

- **创意**：引擎早就有每 run 的调用数、token 与墙钟上限，但只有 DSH 插件侧的配置能设；只用 CLI 的人在长任务上没有任何现成的刹车，只能等它烧完。给 `teamlead run` 补三个参数，把已有上限暴露出来。
- **判决**：通过（本轮唯一通过项）。红队限定：只改 `bin/teamlead.js` 与 `test/teamlead-bin.test.mjs`，不改引擎、不新增依赖；`0` 只对调用数与 token 表示「不限」，`--deadline 0` 必须报用法错误；不得把 `--max-tokens` 说成钱的上限，也不得承诺它在自定义命令上生效；resume 放宽预算不在本 PR 内。
- **证据**：
  - `lib/index.js` 的 `resolveConfig` 已有 `maxModelCallsPerRun`（默认 80）、`maxTokensPerRun`（默认 0，即不限）与 `deadlineMinutes`（默认 120，`bounded` 下限为 1）。
  - `lib/orchestrator.js` 的 `buildLimits` 把三者变成 `run.limits`，`budgetStop` 在每次 spawn 前检查调用数与 token，「model-call budget reached」就是这样产生的。
  - `bin/teamlead.js` 此前只解析 `--max-subtasks`、`--planner-*` 与 `--wait`，三个上限无法从命令行设置。
- **执行**：已执行。分支 `feat/cli-budget-flags`，基线 `d8ef8724`，提交 `b20ee76`。改动只有两个文件：参数解析、校验、USAGE 四条语义、把三个值接进 `resolveConfig`；测试复用 `startBin` / `tempDirs` / `fake-agent-cli.mjs`。`npm test` 1685 全通过，`npm run check` 通过。
- **产物**：本机与 MCP 都没有 GitHub 凭据，push 失败（`could not read Username`），PR 未创建。补丁 `feat-cli-budget-flags.patch` 与 PR 草稿 `PR-cli-budget-flags.md` 放在工作区，未提交。

### 同批判否的方向

这三条都出现在 B 的红队范围里，作为后续创意的判决依据记下来。

- **把 `--max-tokens` 当成钱的上限** —— 否。token 数与金额是两种量纲，只有配了 `pricing` 的模型才算得出钱，无价模型按约定记为 unpriced 而不是 0；用 token 冒充金额会让用户以为自己在控制花费。
- **承诺 token 闸在自定义命令上生效** —— 否。token 上限读的是子 agent 上报的 usage；`--agent-command` 指向的命令通常不上报，闸不会触发，调用次数与时长仍然有效。USAGE 里写明这一条，而不是替它兜底。
- **在同一 PR 里让 resume 放宽预算** —— 否，需另开任务。`orchestrator.resume` 用 `run.overrides` 与当前配置取小值，调用数与 token 上限只能收紧；被上限停下的 run 加预算只能新开 run。本 PR 只把这个事实写进 USAGE 并用测试锁住，不改该逻辑。

## 第 1、2 轮

前两轮的创意清单、判决与证据不在本轮任务的上下文里，本文件不凭印象补写：写错一行判决比缺一行更难查。补录时按上面的字段追加两节即可，证据一栏仍然只放仓库里能复核的文件、函数或测试，产物一栏写 PR 链接或补丁位置。
