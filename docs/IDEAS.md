# 创意台账

按轮次记录想做的事、红队判决、支撑证据、是否执行，以及产物落在哪里。
这不是规格，也不是路线图：PROGRESS、DONE、GAPS 同样是过程记录，判决以代码和测试为准。

字段含义：

- **创意**：一句话说清要做的事，以及它解决谁的什么问题。
- **判决**：红队给的通过 / 否 / 推迟，以及限制范围。
- **证据**：仓库里能复核的现状（文件、函数、测试），不写推测。
- **执行**：做了还是没做；做了就给出分支、提交与验证结果。
- **产物**：PR 链接，或补丁与草稿的位置。

## 创意轮次第 12 轮

本轮只执行候选 1（终态 run 的交接包）。候选 2/3 的原文不在本轮任务的上下文里，判决与证据按第 7 轮「下一轮候选」清单与既有记录归档，不凭印象补写。

### A. 终态 run 的交接包（第 7 轮 C 推迟到期，本轮执行）

- **创意**：`status` 看一条 failed/partial/interrupted/cancelled 的 run 时只有状态行、原因、失败归因和工作区，没有「下一步跑什么」和「报告落在哪」；接手的人或下一次会话得自己翻 run 文件和报告目录。
- **判决**：建议，本轮执行，并按红队修订收窄：① 只对 `status` 生效，用 `options.command === 'status'` 门控，`run`/`resume` 输出保持不变并补断言；② 不重复列未完成子任务——合并报告的「未交付」段紧跟着就打印；③ 不抢既有提示（`--wait 0` 的「还在跑」、工作区冲突的 git 命令各归各位），只对终态 run 输出，kind 为空时不编下一步；④ kind→动作映射只写一份，放在 `lib/orchestrator.js` 的 `FAILURE_KIND_LABELS` 旁边并导出纯函数，`lib/handoff.js` 只负责中文渲染；⑤ 变异验证是撤掉 `printRun` 里新增的调用行，新用例必须变红，恢复后全绿。
- **对第 7 轮 C 前提的有意偏离**：第 7 轮 C 写的是「交接包只缺渲染，复用 `explainStatus` 的 blockers/nextSteps」，本轮没有照做，理由有两条：`explainStatus` 的下一步按 status 分叉，而交接要按 kind 分叉——同是 failed，budget 与 environment 的下一步不同，照 status 接过去就是第二套判定；那是英文句子，中文 CLI 不能直接搬，翻译一遍又是第二份文案。所以 kind→动作映射落在 `lib/orchestrator.js`，与 `FAILURE_KIND_LABELS` 同源，动作措辞直接沿用标签里的「换会话后 resume」「提高预算只能新开 run」；`lib/handoff.js` 仍只做渲染：选行、拼中文、取报告位置。
- **行为口径**：`completed` 不输出（正常结束不需要交接）；`failed`/`partial`/`interrupted`/`cancelled` 输出一到两行。`budget` → 提高预算只能新开 run；`cancelled` → 还需要这份结果就新开 run（取消不是失败，`classifyRunFailure` 对它返回空 kind，所以按 status 判）；`planning`（计划无效 resume 重新规划；有提问要把答案写进新 run 的目标，因为 CLI 没有回答命令，两种子情形共用一条）、`environment` 换会话后 resume、`delivery` 补齐或合并产物后 resume、`tool` 修好子任务的错后 resume；kind 为 `null`（interrupted 无证据）与 `unknown`（证据不足、不猜）都不给建议，只留报告位置。报告位置取 `run.artifacts` 里 `kind: 'report'` 的实际路径，没有就写 `teamlead report <id>`，不编路径；旧 run 没有 `settlement` 时也不会被说成「没有失败」。
- **证据**：
  - `bin/teamlead.js` 的 `printRun` 被 `run`/`status`/`resume` 三处共用（约 610/617/624 行），原输出在失败归因之后直接进工作区与报告；交接行放在「还在跑」提前返回之后，所以非终态 `--wait 0` 的提示与退出码都没变。
  - `lib/orchestrator.js` 的 `FAILURE_KIND_LABELS` 已有六种归因的中文说法；新增的 `FAILURE_KIND_ACTIONS` 与导出纯函数 `handoffNextStep` 就在它下面，`unknown` 故意没有动作——标签已经写了「证据不足，不猜」。
  - 覆盖测试：`test/handoff.test.mjs` 10 条（五种 kind 与 cancelled 的动作、planning 两种子情形共用一条且都点名「CLI 没有回答命令」、无证据时不编步骤、动作措辞与归因行同源、completed 与运行中无交接、有/无报告产物的两行、interrupted 只有报告行、不重复未完成子任务且不写「没有失败」、同一 run 两次输出一致）；`test/teamlead-bin.test.mjs` 新增「status hands off a terminal run…」（`run` 没有交接行；`status` 正好两行，报告路径等于 `<stateDir>/reports/<id>.md` 且文件存在；`resume` 也没有交接行），并在 interrupted 与 `status --wait 0` 两条既有用例里补断言。
  - 变异验证：删掉 `printRun` 里新增的调用行（不动 `lib/handoff.js`），新增用例与补断言的 interrupted 用例共 2 条变红（`AssertionError`）；恢复后全绿。
- **执行**：已执行。分支 `feat/status-handoff`，基线 `main` @ `e5f2620`，相对 main 共 7 个文件、+318 行（`git diff --numstat origin/main..HEAD`）：`lib/orchestrator.js` +44、`bin/teamlead.js` +6、新增 `lib/handoff.js`（34 行）、`package.json` 的 `files` 登记 `lib/handoff.js`、新增 `test/handoff.test.mjs`（159 行）、`test/teamlead-bin.test.mjs` +42、本文件 +32。验证：`npm run check` 1764 通过、0 失败，`check-pack: ok — 128 file(s) in the tarball; all 94 file(s) reachable`（原 127 / 93，正好多这一个模块）。
- **产物**：PR [#59](https://github.com/LittleChenLiya/teamlead/pull/59)，最终测试数 1764，合并提交号以 PR 页面为准。红队三轮：首轮阻断 0、should-fix 2（planning 文案、本文件两处轮次引用）；终审阻断 0、should-fix 4（改动清单与行数、CI 证据、偏离理由表述、本文件执行行数字）；再审阻断 0、should-fix 1（`lib/orchestrator.js` 注释里「写给 MCP」的错误说法改为 `written in English`，另把 PR 正文的复现命令换成可直接执行的 fixture 路径）。全部修完；4 条 nit 转入「下一轮候选」。CI 的四个 job（ubuntu/windows × Node 22/24）全 success，结果见 PR checks；CI 只跑 `npm test`，`check-pack` 的 128 文件 / 94 可达是本地证据。

### 同批未执行的两条（判决推迟，沿用既有记录）

- **候选 2：候选计划预览复算 `requires`/`deliverables`** —— 维持第 7 轮 B 的「阻断」：没有会在批准前使用复算结果的调用方；执行侧 router 不拷 `requires`，预览与执行看到的能力集合不是同一个（`lib/plan-preview.js` 的 `estimatePlan` 只累加子任务的调用与 token）。本轮不改。
- **候选 3：被预算停下的 run 的单条子任务重跑** —— 维持第 6 轮 C 与第 5 轮 A 的推迟：`orchestrator.resume` 用 `run.overrides` 与当前配置取小值，调用与 token 上限只收紧不放宽，单条重跑走同一条路也救不了被预算停下的 run；revive 下游之后每条子任务都要重新计预算，不是固定加数。本轮不改。

### 下一轮候选

1. 交接包接进 MCP：先确认 `superagent_status` 的文本是否要同一份下一步，别与 `explainStatus` 的 `nextSteps` 重复。
2. 报告位置的相对形式：状态目录换机器后绝对路径会失效，是否按 `--state-dir` 输出相对路径，需要另定口径。
3. `delivery` 里「unmerged」的措辞不准：`settlement.downgrade === 'unmerged'` 走的是 `delivery`，但动作只写「补齐缺失或未验证的产物」，分支没合并这层没说。
4. 无报告时 `teamlead report <id>` 是死路：那条 run 没有报告，命令只会回「这次运行还没有报告」；要么改成说清「没有报告」，要么只留事实、不给命令。
5. 报告绝对路径含空格时不可直接复制：当前原样打印，粘进 shell 会断成两段，是否加引号另行决定。
6. `handoff` 测试与实现逐字比对同一批常量，措辞整体改错也照样全绿：需要一条从用户可见文本反推 kind 的断言，而不是复制常量。

## 创意轮次第 11 轮

本轮只执行红队放行的候选 3（interrupted 的归因），范围已收窄；同批另外两条缺陷未修，列在文末候选里。

### A. interrupted run 在 CLI 里被说成「失败归因：unknown」

- **创意**：host 进程消失后，run 的 status 是 `interrupted`，DSH 侧写的是「Not a failure … waiting to be resumed」，CLI 却打印「失败归因：unknown（未分类：证据不足，不猜）」。同一条 run 两个入口自相矛盾，用户会把「等 resume」读成「不知道哪里坏了」。
- **判决**：通过，收窄执行。根因是 `lib/orchestrator.js` 的 `classifyRunFailure` 把 `interrupted` 放进归因白名单，`reclaim()` 只改 `status`/`error`/`reclaimed`、不写 `stopReason`/`settlement`，函数最终落到 `verdict('unknown')`，`failureKindLine` 对非空 kind 无条件打印。红队限定在数据层改：`status === 'interrupted'` 且没有任何证据时，最终兜底分支返回 `kind: null`，`failureKindLine` 原样跳过；不改展示层字符串、状态集合、退出码、`--json` 结构、报告与 MCP/DSH 文案，不新增「被中断，可继续」之类文案。
- **证据**：修复前 `teamlead status` 对一条 `interrupted`、`error` 为 `host process stopped while the run was active`、无失败子任务的记录输出三行，第三行是「失败归因：unknown（未分类：证据不足，不猜）」；`lib/index.js` 约 1228 行对同一状态只写 `note:`。归因优先级 planning > environment > budget > delivery > tool > unknown 的各分支本轮一行未改。
- **执行**：已执行，3 个文件、+84 行。`lib/orchestrator.js` 在最终 unknown 分支前加一处 `status === 'interrupted'` 判断并补 JSDoc 说明；`test/orchestrator.test.mjs` 新增表驱动用例 7 行（无证据 → `kind: null`；deadline 证据 → 仍 `unknown` 且保留 evidence；失败子任务 → 仍 `tool`；invalid plan / capability 阻断 / budgetStop / unverified → planning / environment / budget / delivery）；`test/teamlead-bin.test.mjs` 新增一条 bin 层用例（写入 run 记录后 `status` 退出码 1、`原因：` 行仍在、不含「失败归因」、run 文件字节不变、`--json` 仍是 `interrupted` 且无新增键）。反证：两条新用例先在未修基线跑红，报错分别是 `'unknown' !== null` 与输出里确实带「失败归因：unknown」那一行。验证：`node --test test/orchestrator.test.mjs` 174 通过，`node --test test/teamlead-bin.test.mjs` 43 通过（连跑两次），`npm run check` 1753 通过、0 失败，`check-pack: ok — 127 file(s)`。功能与测试提交 `ecfe730`，基线 `main` @ `d10b60d`，本文件归档为第二个提交。
- **产物**：PR [#58](https://github.com/LittleChenLiya/teamlead/pull/58)，未合并，等红队对抗审查与测试工程师验证。

### 下一轮候选（均未修）

1. **stale settlement：resume 继承上一轮的误归因**。`settle` 把归因输入写进 `run.settlement`，`resume` 不清它；续跑如果再次中断在写 settlement 之前，读到的仍是上一轮的 `abortCause`/`downgrade`，可能把这一轮说成上一轮的原因。要修先定「settlement 的归属轮次」怎么记（轮次号还是 `resumedAt` 之后重写），本次不动。
2. **cancelled 子任务归因：board 取消的子任务在 interrupted run 里被算成 `tool`**。`classifyRunFailure` 的 tool 分支收所有 `unfinished` 里带 `stopReason`/`error` 的子任务，哪条是被用户从看板取消的没有区分；只看 `stopReason === 'cancelled'` 会与真实 worker 失败混在一起。要修先定取消是否算「归因」，本次不动。

## 创意轮次第 10 轮（A/B/C，待办与执行）

这一节是创意评审，和下面「第 10 轮」的缺陷巡检（D1–D5，PR #53）不是同一件事：两者编号撞车，以「创意轮次」四字区分。本轮 3 个创意，红队三档判决，只执行了 C。

### A. 计划预览把 `deliverables` 当摆设（判决：阻断）

- **创意**：预览算出的成本和真实运行对不上时，用户会先按错误的数字做决定；把 `deliverables` 接进预览输入，让两边算同一份东西。
- **判决**：阻断，本轮不做。红队的关键证据是预览的输入里根本不含 `deliverables`，也就是说这不是「顺手补一行」，而是要先改预览的输入形状；它与第 7 轮 B（候选预览复算 `requires`/`deliverables`）同族，属于同一块尚未收口的工作。
- **执行**：未执行。
- **产物**：无。

### B. `status` 直出英文 effect 原文（判决：建议不做）

- **创意**：把 `followupEffect` 返回的英文原文直接贴进 CLI，省掉翻译。
- **判决**：建议不做。`AGENTS.md` 的文案规则要求用户可见文案用通俗中文，英文原文进中文 CLI 违反该规则；现有 `next-resume` 的英文 detail 是历史遗留，不能当成可以继续扩散的先例。
- **执行**：未执行。
- **产物**：无。

### C. `completed` 但有答复没用上，状态里说清楚（判决：通过，收窄执行）

- **创意**：run 已经是 `completed`，但 `followups` 里有一个 `kind: 'answer'`、`appliedAt` 为空的答复——`superagent_resume` 会因此重新跑汇总，用户从状态里却看不出「还有活没干完」，会把旧报告当最终结果。
- **判决**：通过。红队收窄到三处、不加命令与参数：① `followupEffect` 在 `completed` 且存在未应用答复时返回 `next-resume`，不再报 `none`，中文 detail 写明「有一个答复还没用上，下次 resume 会重新汇总（可能产生调用）」；② CLI `status` 与 ③ MCP `teamlead_status` 的文本各加同一句，`--json`、`structuredContent`、`summarizeRun`、`explainStatus` 与退出码都不动。`running` 时不进这个分支（`appliedAt: null` 是常态），`failed`/`interrupted` 也不进（待应用指令同样是常态）。
- **证据**：修复前 `followupEffect({ status: 'completed', followups: [{ kind: 'answer', appliedAt: null }] })` 落到最后的 `none`，`renderRunText` 与 `printRun` 对这条 run 不作声；`lib/orchestrator.js` 里 `hasUnappliedAnswer` 早已被 `resume` 用来强制重开 `completed` run（第 7027–7032 行），只有状态展示没跟上。
- **执行**：已执行，改动 7 个文件、+139/−2 行（含本节归档）。`lib/orchestrator.js` 导出 `hasUnappliedAnswer` 并在 `followupEffect` 增 `completed` + 未应用答复分支（+11/−1）；`bin/teamlead.js` 的 `printRun` 与 `lib/mcp-server.js` 的 `renderRunText` 各加一行中文提示（+7/−1、+6）；测试 `test/teamlead-bin.test.mjs`、`test/mcp-server.test.mjs`、`test/dialog.test.mjs`（+91）。`npm run check` 全绿：1751 条测试通过、0 失败，`check-pack: ok — 127 file(s)`。把三个源文件 stash 掉再跑新用例，4 条断言按预期失败，证明用例不是空跑。
- **产物**：PR [#55](https://github.com/LittleChenLiya/teamlead/pull/55)，按管理员通道 `gh pr merge --squash --admin` 合并到 `main`。补丁与草稿原件在 `qa/unapplied-answer-visibility.patch`、`qa/unapplied-answer-visibility-pr.md`（`qa/` 被忽略、不进仓库）；本机没有写凭据时改动曾只落在分支 `trae/agent-5e7e033869748660`（`edba70c`），补丁按 `fc23dac` 重新核对后应用。

## 第 10 轮

这一轮是缺陷巡检，不是创意评审：先复现，能复现的才立条。四条进 PR [#53](https://github.com/LittleChenLiya/teamlead/pull/53)，2026-12-19 合并到 `main`，合并提交 `0343dad`，父提交 `ee5b90d` + `322c956`，6 个提交保留。**状态：已合并，待下个版本发布**——`package.json` 仍是 1.0.1，改动记在 `CHANGELOG.md` 的 `Unreleased` 段，没有发版、没有打 tag。

### A. 三份凭据名单已经漂移（D1，高，安全）

- **创意**：worker 分支里的私钥不能被合进主 checkout。同一个仓库里却有三份凭据名单：`lib/guard.js` 把 `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` 都当私钥，`lib/workspace.js` 的 `SECRET_BASENAMES` 只认 `id_rsa`，`lib/repo-wiki.js` 是第三份。`ssh-keygen` 的默认名 `id_ed25519` 因此能从两道闸中间穿过去。
- **判决**：通过，本轮最高优先。红队收窄：名单只留一份，放在 `lib/guard.js`（`CREDENTIAL_FILES` + `isCredentialBasename`），guard 自己的命令 token 表由同一份条目派生；`workspace.js` 与 `repo-wiki.js` 删掉各自的名单。私钥按前缀判定（`id_rsa_backup`、`id_rsa-old`、`id_rsa.bak` 同拦），`.pub` 与 `.env` 模板进共享白名单 `PUBLIC_CREDENTIAL_NAMES`，harvest、merge、wiki 三处行为一致。不放宽任何现有拦截。
- **证据**：修复前用真实 git 仓库跑了对照——同一次 `harvest` + `mergeAll`，`id_rsa` 返回 `blocked-credentials`，`id_ed25519` 被 force-add 并 `merged`；`test/workspace.test.mjs` 当时只有 `id_rsa` 与 `.env` 的用例。现在 `lib/workspace.js` 的 `isSecretBasename` 直接调 `guard.js` 的判定。
- **执行**：已执行。PR #53 提交 `475f288`（`lib/guard.js`、`lib/workspace.js`、`lib/repo-wiki.js` 与三个测试文件）。回归覆盖：声明的 `id_ed25519` 不再被 force-add；worker 提交 `id_ed25519` 时 `mergeAll` 返回 `blocked-credentials`；公钥与模板仍可交付。
- **产物**：PR [#53](https://github.com/LittleChenLiya/teamlead/pull/53)，合并提交 `0343dad`。

### B. POSIX 取消只杀了 shell（D2，中高）

- **创意**：`teamlead cancel` 与 `--deadline` 说停就要停。`--agent-command` 固定 `shell: true`，进程树是 teamlead → `sh -c` → agent；`killTree` 在 POSIX 只对直接子进程发 SIGTERM，agent 被 init 收养后继续往 worktree 写文件、继续烧 token。
- **判决**：通过。红队加严：POSIX 子进程 `detached: true` 自成进程组，`killTree` 向整组发信号，SIGTERM 2 秒未退补 SIGKILL，先判 `exitCode`/`signalCode` 避开已退出 leader 的组 id 复用窗口；终端 Ctrl+C/SIGTERM/SIGHUP 先把组带走再按 130/143 退出，父进程正常退出时同步收组；Windows 维持 `taskkill /T`。
- **证据**：修复前用假 agent 每 100ms 写心跳，`cancel` 返回后心跳继续从 21 行涨到 41 行，进程 `ppid=1`。现在 `test/agent-cli.test.mjs` 有两条真实进程树用例（向 CLI 进程组发 SIGINT、真实 `teamlead cancel`），都断言心跳停止，Windows 上 skip。
- **执行**：已执行。PR #53 对应提交 + 红队复审 `b0c3db4`。
- **产物**：同上。

### C. `run --cwd` 不校验（D3，中）

- **创意**：`--cwd` 写错时应该当场说清楚。`resume` 早就有 `run-cwd-missing`，`run` 没有：目录不存在时先落一条 failed 记录、跑两次注定失败的规划，再把原因归到 `planning` 上。
- **判决**：通过。红队扩到 `statSync` 判「必须是目录」，`run` 与 `demo` 同源校验，都在写任何运行记录之前以退出码 2 退出。
- **证据**：修复前 `teamlead run "…" --cwd /nonexistent --no-preflight` 退出码 1，状态目录里多一条 `failed` 记录，提示是「planner did not return a usable plan」。现在 `test/teamlead-bin.test.mjs` 覆盖目录不存在与指向文件两种输入。
- **执行**：已执行，同 PR。
- **产物**：同上。

### D. MCP 文本把对象型错误渲染成 `[object Object]`（D4，低中）

- **创意**：第 8 轮台账 A 条留的尾巴。`renderRunText` 直接插值 `run.error` 与子任务 `error`，错误是对象时原因与下一步一起丢。
- **判决**：通过，按红队扩到 CLI：`errorText` 放进 `lib/errors.js`，对象依次取 `message`、`code`、JSON 文本，最后回落 `unknown error`；`bin/teamlead.js` 的 `statusLine` 与「原因」行复用同一函数；`structuredContent` 里的 error 仍是原对象。
- **证据**：修复前 `renderRunText({ error: { message: 'x' } })` 输出 `原因：[object Object]`。仓库里 `run.error`/`subtask.error` 的写入点都是字符串，对象形态来自宿主或 worker 记录透传，测试按该形状构造——所以这是「渲染层没有防线」，不是新跑出来的 run 会立刻踩到。
- **执行**：已执行，同 PR。
- **产物**：同上。

### E. CI 整轮重跑把 flaky 遮住（D5，待用户拍板）

- **创意**：`.github/workflows/test.yml` 在失败后再整轮 `npm test` 一次，绿了就算过。偶发失败永远不会让 CI 变红，也没有地方记录哪条用例在抖；一次真实失败只要第二遍碰巧通过也会被吞掉。
- **判决**：需用户拍板。可选做法：只重试已知 flaky 的用例（`--test-name-pattern`）、把二跑结果单独上报、或至少把 flaky 名单写进文档。本轮不动 CI。
- **证据**：`.github/workflows/test.yml` 的「Run tests again」步骤；`CHANGELOG.md` 已承认部分时序测试在 Windows 上偶发失败（收尾删临时目录时的 `ENOTEMPTY`）。本轮 20 次 CI 全绿，没有失败记录可归因。
- **执行**：未执行，等决定。
- **产物**：无。

### 下一轮候选

1. **`id_rsabak` / `id_rsakey` 前缀边界**：现在私钥正则按 `[._-]` 或结尾分界，`id_rsabak` 这类没有分隔符的备份名仍不会命中；要不要按裸前缀判，需要先确认不会误伤 `id_rsa_notes.md` 这类普通文件名。
2. **`errorText` 的 JSON 回退**：对象没有 `message` 也没有 `code` 时会 `JSON.stringify` 整个对象，长度与敏感字段（token、路径）都还没约束；先定截断长度与字段黑名单。
3. **DSH `summarizeError` 与 `store.js` 的同类插值**：`lib/index.js` 的 `explainStatus`、`lib/store.js` 的渲染仍有直接插值，与本轮 D4 同源，下一轮一起收敛到 `errorText`。
4. **`killTree` 的窄窗口**：`exitCode`/`signalCode` 判空之后再取组 id，理论上仍有一个「leader 已退出、pid 被复用」的极窄窗口；要闭合需要把组 id 记进 run 记录，代价更高，先记录。
5. **Windows 信号实机验证**：D2 的进程树用例在 Windows 上 skip，`taskkill /T` 路径只有单测，没有实机证据。
6. **CHANGELOG 补 SIGHUP**：`Unreleased` 已写 Ctrl+C/SIGTERM，父进程被 SIGHUP 终止时的行为没写进去。
7. **`teamlead resume --dry-run`**（第 9 轮候选 1）与 `teamlead failures` 聚合视图（第 9 轮候选 3）仍然排队，本轮没有动。

## 第 9 轮

### A. `resume --dry-run`：续跑前先看清要跑什么

- **创意**：被中断的 run 用 `teamlead resume <runId>` 只能直接续跑；想先知道「会从哪条子任务接着跑、后端还是不是当初那个、这次还剩多少调用与预算」的人，只能先 `status --json` 再自己拼。加一个 `--dry-run` 把同一份解释打印出来但不启动进程。
- **判决**：建议本轮不做。它要动 CLI 的参数解析与 `resume` 主流程（新增一条只读分支 + 「不启动」的保证），属于新增入口而不是修现状；红队把本轮唯一名额给了 B。
- **证据**：`bin/teamlead.js` 的命令集合是 `run/demo/status/resume/list/report/cancel`（约 487 行），`resume` 分支读到 run 记录后直接进 preflight 与执行（约 509–516 行），没有只读分支；`explainStatus` 已经能给出后端、未完成子任务、blockers 与 nextSteps，缺的是把这份解释接到 resume 前面的那一步，不是新判定。
- **执行**：未执行。
- **产物**：无。

### B. 批准页显示计划形状（层数与最宽一层）

- **创意**：批准页只有「预计 N 次模型调用 · tokens · 成本」，看不出计划是一条 3 层串行链还是 1 层扇出 3 条。要按「批准」的人缺一个形状判断：同样的调用数，串行和扇出的等待与风险不一样。
- **判决**：通过，本轮唯一执行项，按红队收窄：`lib/plan-preview.js` 只在 preview 顶层加派生字段 `schedule = { rounds, width }`（取自 `buildGraph` 现有的 `dag.levels`），`lib/client.js` 的 `PlanPreviewView` 只加一行中文；**不做** `cappedBy`、**不读** `limits.maxParallel`、**不进** `previewProjection`，`inputSnapshot` / `planDigest` / `riskLevel` / `canApprove` / `approvePlan` 一律不动。
- **证据**：
  - 消费者是批准页前的人：`lib/client.js` 的 `PlanPreviewView` 由「执行前候选计划」面板（约 4507 行）和 run 详情（约 6783 行）两处渲染，都是人做批准决定的界面；机器侧没有任何按 `schedule` 读的调用方，所以它只是展示字段。
  - 不进 projection 是硬约束：`assertPreviewIntegrity`（约 1229 行）比对的是 `previewProjection`，`approvePlan` 对已挂起的旧审批会用它复算；`schedule` 一旦进清单，1.0.1 下批准过的计划重新校验就会集体 `PLAN_TAMPERED`。
  - 串行工作区：`lib/orchestrator.js` 约 2194 行在 `run.workspace.serial` 时把并发压到 1，`lib/index.js` 约 792 行在 host workspace provider 下把 `maxParallel` 强制为 1。所以文案只能写「至少 N 轮」，写「每轮最多 N 条」会说谎。
  - 覆盖测试：`test/plan-preview.test.mjs` 新增三条——三层链式计划 `{ rounds: 3, width: 1 }`、3 条互不依赖 `{ rounds: 1, width: 3 }`（候选预览 2 层链同样断言）、环状计划与零子任务计划 `schedule` 为 `null` 且 `dependency_cycle` 行为不变；另有「改写或删掉 `schedule` 后 `approvePlan` 仍按原 digest 通过」证明它不在 projection 里。既有 `BASELINE_DIGEST` 字面量断言未改。
- **执行**：已执行。分支 `feat/plan-shape-preview`，基线 `main` @ `a4c4c23`，功能与测试提交 `3fa2de8`（`lib/plan-preview.js` +9、`lib/client.js` +3、`test/plan-preview.test.mjs` +49），本文件归档为第二个提交。验证：`node --test test/plan-preview.test.mjs` 28 通过（原 25 + 新 3）；`npm run check` 1733 通过，`check-pack` 127 个文件、93 个可达；把 `lib/plan-preview.js` 的改动 stash 掉后新 3 条用例全部失败，排除空测试。UI 用真实组件 + 仓库自带 CSS 渲染后按 1440 / 700 / 375 三档量过：`scrollWidth` 等于视口宽、无横向溢出，那一行文字完整显示。
- **产物**：分支 `feat/plan-shape-preview` 已推送，PR [#54](https://github.com/LittleChenLiya/teamlead/pull/54)，按管理员通道 `gh pr merge --squash --admin` 合并到 `main`；`qa/plan-shape-preview.patch` 与 `qa/plan-shape-preview-pr.md` 只是本地备份，`qa/` 被忽略、不进仓库。

### C. `teamlead failures`：把失败归因单列成命令

- **创意**：新增一个子命令，列出最近 run 的失败归因（planning / environment / budget / delivery / tool / unknown），让人不必逐个 `status` 就能按原因分组看最近的失败。
- **判决**：推迟。归因本身已经在，缺的是「跨 run 的列表视图」；这要新增 CLI 子命令、JSON 契约与筛选参数，属于 1.0 之后的新能力（产品决策：status 三分法、failure_kind 这类种子等 1.0 发布后再做）。
- **证据**：`lib/orchestrator.js` 已导出 `classifyRunFailure`（约 1133 行）与 `failureKindLine`（约 1201 行），`bin/teamlead.js` 的 `printRun` 已经在原因之后打印一行归因；CLI 命令集合里没有 `failures`（约 487 行），`teamlead_list` 也没有按归因筛选的参数。也就是说它是既有能力的聚合视图，不是缺口修复。
- **执行**：未执行。
- **产物**：无。

### 红队核出的 6 处事实更正

1. `dag.levels` 的每一项是「一个任务 + 它的层号」，不是「一层」。`rounds` 不能取 `levels.length`：那是任务数，三层链式计划只是恰好等于 3，换成「4 条任务、2 层」就会算成 4 轮。必须 `max(level) + 1`。见 `lib/plan-preview.js` 约 755–768 行。
2. 环状计划下 `levels` 是 `[]`（`acyclic` 为 false 时不会填），直接 `Math.max(...[])` 得到 `-Infinity`，`rounds` 会变成 `-Infinity + 1`。所以必须显式判空返回 `null`，不能靠默认值兜。
3. 「加个字段给批准页看」和「加进 `previewProjection`」是两件事。`assertPreviewIntegrity`（约 1229 行）用 projection 复算旧审批，`schedule` 进去会让 1.0.1 已批准的预览在重新校验时集体 `PLAN_TAMPERED`。字段只能挂在 projection 之外。
4. `limits.maxParallel` 不是「不存在」，而是「预览入口读不到」：它真实存在于 run 层（`lib/index.js` 约 156 行 `DEFAULTS.maxParallel = 4`），并在 host workspace provider 下被强制为 1（约 792 行）。但 `lib/client.js` 的 `planFromRun`、控制台的 `/plan-preview` 请求都没有把它带进预演用的 `limits`，`lib/plan-preview.js` 的 `normaliseLimits` 也不认识这个键。结论不变（`cappedBy` 会恒为 `null`），但理由是入口没传，不是字段不存在。
5. 串行工作区确实会把并发压到 1：`lib/orchestrator.js` 约 2194 行在 `run.workspace.serial` 为真时把 `maxParallel` 降为 1，约 2204 行把 `serial` 记为 `maxParallel <= 1`。所以任何「每轮最多 N 条」的文案在被串行化时会说错，只能写「至少 N 轮」。
6. preview 有两种形状：`createPlanPreview`（`kind: 'plan-preview'`）与 `createCandidatePlanPreview`（`kind: 'candidate-plan-preview'`，内部复用 legacy 的 `dag`）。批准按钮在候选计划上，run 详情的预览是 legacy；只在其中一处加字段，另一处会缺这行。

### 下一轮候选

1. `teamlead resume --dry-run`：复用 `explainStatus` 的解释，只打印不启动，先把「不启动」写进测试。
2. 让预览入口带上 `maxParallel`：这样 `schedule` 才有条件说出「这层会被压到几条」，但必须先决定三处入口各自的默认值与串行化标记怎么传。
3. `teamlead failures` 聚合视图：等 1.0 之后、`failure_kind` 解冻时一起做。

## 第 8 轮

### A. MCP 文本把对象型错误渲染成 `[object Object]`

- **创意**：`renderRunText` 把 `run.error` 与子任务的 `error` 直接插进模板；错误是对象时，人和模型看到的是 `[object Object]`，失败原因与下一步一起丢掉。同批里关于 `superagent_answer` 的那半说法经复核不成立，拆出去、不并入本条。
- **判决**：拆分。`[object Object]` 是真缺陷，可单独修（取值改成 `error.message ?? String(error)`，配一条渲染用例）；`superagent_answer` 那半不成立，不作为缺陷记录，也不作为本轮执行项。
- **证据**：
  - `lib/mcp-server.js` 的 `renderRunText`：子任务行 `（${item.error}）`、顶层 `原因：${summary.error}` 是直接插值。实跑 `renderRunText({ id: 'r1', status: 'failed', error: { message: 'x' }, subtasks: [{ index: 1, title: 't', status: 'failed', error: { code: 'E1' } }] })`，输出含 `原因：[object Object]` 与 `（[object Object]）`。
  - `superagent_answer` 并非不存在：`lib/index.js` 约 3864 行 `name: 'superagent_answer'`，README 各语言版本都有说明。MCP 侧确实没有 answer 工具（`MCP_TOOL_NAMES` 只有 run/status/resume/list/report/cancel），但那是能力缺口，与渲染缺陷是两件事，不能用一句话合并修。
- **执行**：未执行。
- **产物**：无。

### B. MCP 文本状态补工作区冲突段

- **创意**：MCP 的 `teamlead_status` / `teamlead_report` 文本里没有 workspace；被拒绝合并的凭据文件、冲突文件、保留的 worktree 与手工收尾命令只有 CLI 和 DSH 插件看得到，编辑器里的模型不知道这次 run 还留着手工步骤。
- **判决**：通过（本轮唯一执行项），按红队收窄：只改 `lib/mcp-server.js`（+2：import `describeWorkspace`；`renderRunText` 在 `原因：` 之后、未完成提示之前插一行 `lines.push(...describeWorkspace(run?.workspace))`）与 `test/mcp-server.test.mjs`（新增一个用例 + 现有用例里一行噪声守卫）。不改 `summarizeRun`、工具 schema、`teamlead_list`、`describeWorkspace` 文案、`lib/workspace.js`、CLI、`lib/orchestrator.js`；对所有 run 一律追加，不按 `merge.status` 过滤行——过滤等于把 `describeWorkspace` 的状态知识复制一份。
- **证据**：
  - `lib/workspace.js` 的 `describeWorkspace` 已产出 `workspace: [<index>] 拒绝合并 — 分支 … 里有凭据文件 …` 与 `git -C "<base>" merge --no-ff <branch>`（`blocked-credentials` 分支）；CLI 的 `printRun` 与 DSH 插件都调它，MCP 是唯一漏掉这个入口的。
  - `lib/mcp-server.js` 的 `renderRunText` 原先只拼 id/状态/目标/子任务/原因/合并报告；`describeWorkspace` 对非对象或没有 workspace 的 run 返回 `[]`，所以插入点不需要额外判空。
  - 覆盖测试：`test/mcp-server.test.mjs` 新增 `renderRunText carries the workspace section a refused merge needs`，夹具沿用 `test/teamlead-bin.test.mjs` 的 status 用例（merge 换成 `blocked-credentials` / `.env` / `superagent/run-w1`），断言 `workspace: [1] 拒绝合并`、`.env`、分支名与 `git -C "/repo" merge --no-ff superagent/run-w1`、段落在 `--- 合并报告 ---` 之前，以及 `summarizeRun(run)` 仍无 `workspace` 键；`renderRunText tells a caller how to keep waiting for an active run` 补一条 `assert.doesNotMatch(text, /workspace:/u)`。
- **执行**：已执行。分支 `fix/mcp-workspace-section`，基线 `main` @ `f6f8b36`，功能与测试提交 `ea25ddf`（`lib/mcp-server.js` +2、`test/mcp-server.test.mjs` +41），本文件归档为第二个提交。验证：`node --test test/mcp-server.test.mjs` 21 通过（原 20 + 新 1）；`npm run check` 1730 通过，`check-pack` 127 个文件、93 个可达；把 `lib/mcp-server.js` 改动 stash 掉后新用例 1 个失败，排除空测试。已知代价（不是缺陷）：每次 git 隔离 run 的状态文本多 2 行固定说明，加上每个 merge 一行。
- **产物**：PR [#52](https://github.com/LittleChenLiya/teamlead/pull/52)，已合并到 `main`，合并提交 `a4c4c23`。当轮环境没有写凭证，`qa/mcp-workspace-section.patch` 与 `qa/mcp-workspace-section-pr.md` 是那时的补丁与草稿备份，合并后已失效、不再需要。

### C. MCP 结构化输出也带 workspace

- **创意**：把工作区信息一并放进 MCP 的 `structuredContent`，调用方按 `merges[].status` 自己渲染或统计，而不是解析文本。
- **判决**：阻断。MCP 的结构化输出就是 `summarizeRun` 的字段集合，仓库里没有按 workspace 字段读它的调用方；先加字段等于替未来的消费者定 schema，而按 `merge.status` 分组展示又会把 `describeWorkspace` 的状态知识在客户端复制一份。下轮重提条件：出现真实按字段读取的调用方（例如客户端要按合并状态分组或统计拒绝合并次数），并先定好字段集、截断规则与旧字段的迁移方式。
- **证据**：`lib/mcp-server.js` 的 `textResult` / `runResult` 只把 `summarizeRun(run)` 放进 `structuredContent`；全仓 `structuredContent` 只在该文件出现；merge 的状态分支（`merged`、`no-changes`、`kept-artifacts`、`kept-leftovers`、`blocked-credentials`、`conflict` 与兜底）都在 `lib/workspace.js` 的 `describeWorkspace` 里。
- **执行**：未执行。
- **产物**：无。

### 下一轮候选

1. 修 MCP 文本里的 `[object Object]`：`renderRunText` 的两处错误插值，配一条渲染用例。
2. 渲染交接包：复用 `explainStatus` 的 blockers/nextSteps 与 `classifyRunFailure`，不新写判定。
3. MCP 结构化输出带 workspace：等出现按字段读取的调用方，并先定字段集。

## 第 7 轮

### A. 终态 run 的失败归因（failure_kind）

- **创意**：run 结束在 failed/partial 时，用户只看到 `run.error` 一段散文加退出码，分不清是计划没通过、环境没就绪、预算用完、交付没过，还是子任务自己挂了；下游（schedule、看板、人）也没有同一套词判断下一步该换后端、补预算还是重做。
- **判决**：建议 → 本轮唯一执行项，并按红队收窄。只改 `lib/orchestrator.js`（settle 写一次 `run.settlement`；顶层导出纯函数 `classifyRunFailure` 与一行文本 `failureKindLine`）和 `bin/teamlead.js` 的 `printRun`（原因之后多一行）；不改 `run.error`、不改状态集合、不改 `terminalExitCode`、不改 settle 的判定分支，不动 `lib/errors.js`、`lib/schedule.js`、`lib/index.js`、`lib/store.js` 与 router/client/console，不新增模块与依赖，不碰版本号、`icon.svg`、`locale/`，不发布不推送。分类固定优先级 planning > environment > budget > delivery > tool > unknown；`completed`/`cancelled` 不输出标签；无 `settlement` 的旧 run 标「未分类（旧运行）」且不回填；`failureEvidence` 只放 `{ source, key, field, value }`，同一 run 连算两次字节一致。
- **证据**：
  - 基线 `lib/orchestrator.js` 的 `settle` 只把结论写进 `run.status` 与 `run.error`；`terminalStatus` 已区分 cancelled、host-gone（interrupted）、completed、partial、failed，但没有记录「为什么不是 completed」的可复算字段。
  - `lib/worker-preflight.js` 的 `classifyWorkerFailure` 已把子 agent 失败分为 missing/gateway/auth/quota，归因把该子类作为证据复用，不另造枚举；`lib/errors.js` 的 `classifyError` 22 个 id 走消息匹配，`lib/schedule.js` 的 5 值 outcome 是调度判断，两者本轮都不改，映射关系写在函数注释里。
  - 覆盖测试：`test/orchestrator.test.mjs` 的表驱动用例覆盖 planning（`plan.mode === 'invalid'`、needsInput 且无 worker）、environment（`blockKind === 'capability'`、worker 子类）、budget（`budgetStop` 与 failed 子任务并存仍出 budget）、delivery（`deliverableCheck.failed`、`unverified`、失败的 goal check、`settlement.downgrade === 'unmerged'`）、tool、unknown（空 run）、completed/cancelled 无标签、interrupted 仅凭 status；另有幂等与旧 run 不回填两条。`test/teamlead-bin.test.mjs` 用 `--max-calls 2` 的 run 断言输出「失败归因：budget」且退出码仍为 1，`status --json` 的 `settlement` 三字段可复算；completed run 不含该行、退出码 0。
- **执行**：已执行。分支 `fix/terminal-failure-attribution`，基线 `main` @ `ffede92`，功能与测试一个提交（`lib/orchestrator.js` +124、`bin/teamlead.js` +4、`test/orchestrator.test.mjs` +92、`test/teamlead-bin.test.mjs` +25），本文件归档为第二个提交。验证：`node --test test/orchestrator.test.mjs` 173 通过（原 169 + 新 4），`node --test test/teamlead-bin.test.mjs` 31 通过（原 30 + 新 1）；`npm run check` 1718 通过，`check-pack` 127 个文件、93 个可达；把 `lib/` 与 `bin/` 改动 stash 掉后新用例在两个文件里都失败（均为 import 失败），排除空测试。
- **产物**：环境没有 GitHub 写凭证（`gh` 未登录），未推送、未开 PR。可 apply 的补丁与 PR 草稿在 `qa/failure-attribution.patch` 与 `qa/failure-attribution-pr.md`（`qa/` 被忽略，不进仓库）。

### B. 候选预览复算 requires/deliverables

- **创意**：候选计划预览只按子任务的 model/token 估成本，不核对每个子任务的 `requires` 与 `deliverables`；用户批准的计划要到执行侧才发现能力缺失或产物路径不可写。
- **判决**：阻断。红队：没有真实调用方——现在只有 DSH 宿主、控制台与 router 三处调预览，没有一处会在批准前使用复算结果；执行侧 router 不拷 `requires`，预览复算用的能力集合与执行时看到的不是同一个；预览的权限口径按会话工具清单，执行侧按 preset，两边不一致。等出现会在批准前核对结果的调用方再做。
- **证据**：`lib/plan-preview.js` 的 `estimatePlan` 只累加 subtasks 的调用与 token；`lib/orchestrator.js` 的 `capabilityGaps` 到 preflight 才第一次执行；`test/plan-preview.test.mjs` 没有 require/deliverable 维度的用例。
- **执行**：未执行。
- **产物**：无。

### C. 终态 run 的交接包

- **创意**：run 结束后，接手的人或下一次会话要自己从 run 文件里拼「现在到哪、卡在哪、下一步跑什么」；把这份信息固化成可复制的交接包（目标、状态、失败归因、阻塞项、下一步命令、产物路径）。
- **判决**：建议，但推迟到下一轮。红队：`explainStatus` 已经生成 `blockers` 与 `nextSteps`（各截断 12 条），交接包只缺渲染与稳定字段名，不需要新判定；这一轮先把归因做出来，交接包直接读它，不重复造。
- **证据**：`lib/orchestrator.js` 的 `explainStatus` 返回 `{ blockers, nextSteps }`；`bin/teamlead.js` 的 `statusLine` 只拼 id、状态、完成数与 error；`lib/report.js` 输出合并报告正文，不含阻塞项。
- **执行**：未执行。
- **产物**：无。

### 下一轮候选

1. 渲染交接包：复用 `explainStatus` 的 blockers/nextSteps，加上本轮新增的 `classifyRunFailure`，不新写判定。
2. 候选预览复算 requires/deliverables：等出现会在批准前核对结果的调用方，并先统一预览与执行侧的权限口径。
3. 被预算停下的 run 的单条子任务重跑（rerun）：仍不做，先定义被预算停下的 run 怎么算增量。

另：2026-12-17 20:00 那次定时 run 没有任何产出（没有 run 目录、没有报告、没有通知记录）。本轮只记录这个事实，不据此推断原因。

## 第 6 轮

### A. 候选计划预览接入调用方 `pricing`

- **创意**：assistant profile 只给模型名、没给单价时，候选计划预览读不到价格，报 `pricing_missing`（block）或成本未知，用户无法按真实单价批准计划。
- **判决**：通过（本轮唯一通过项）。红队白名单：只改 `lib/plan-preview.js`（≤ +12/−1）与 `test/plan-preview.test.mjs`（≤ +60）。`candidateSnapshot` 条件收录非空 `pricing`，空表或缺失时不得产生该键——无条件写 `pricing: null` 会让所有候选 digest 变化，已保存审批与路由绑定集体 `PLAN_DIGEST_MISMATCH`；`createCandidatePlanPreview` 用 `{ ...modelSettings.pricing, ...callerPricing }` 合并，调用方全局价优先，内联价只补全局缺的模型。不改 `pricing_missing`/`budget_unverified` 严重级别，不改 `status`、`canApprove`、`blocks`、`approvePlan`、`assertPreviewIntegrity`，不动执行侧文件。
- **证据**：
  - 基线 `lib/plan-preview.js` 的 `candidateSnapshot` 白名单只有 goal/project/subtasks/capabilities/budget/model/permissionScope/runtime，`pricing` 只出现在 `sourceSnapshot`；`createCandidatePlanPreview` 只读 `modelSettings.pricing`。
  - `lib/index.js` 的 auto 与 candidate 分支确实传 `pricing: payload.pricing ?? cfg.pricing`，而执行侧 `computeCost(usage, cfg.pricing)` 只认全局表，所以预览必须与账单同口径。
  - 成本整数算术在 `lib/cost.js`：`amountMicros` 按每百万 token 的微单位四舍五入一次，`computeCost` 逐模型求和；测试期望值按这套算法实跑核对。
  - 基线 `candidateFixture`（无调用方 `pricing`，fixture 用固定虚拟根 `/virtual/workspace`）的 `planDigest` 为 `sha256:f9840ed35e73440b0fc9e1d1b6c2d8f124084ef626835d4d14e745311e912987`，已作为字面量写进测试。fixture 的 ROOT 不能跟运行目录走：`runtime.cwd` 进入快照，CI 换目录后字面量必红。
- **执行**：已执行。分支 `fix/candidate-preview-pricing`，基线 `origin/main` @ `7715323`，功能与测试提交 `826bfe5`（`lib/plan-preview.js` +8/−1，`test/plan-preview.test.mjs` +39/−1）。验证：`node --test test/plan-preview.test.mjs` 25 通过（原 22 + 新 3）；`npm run check` 1692 通过，`check-pack` 127 个文件、93 个可达；把源码改动 stash 掉后新用例 2 个失败，`digest` 用例按设计在基线也通过（它是防回归锁，锁的是「旧 digest 不变」）。
- **产物**：环境没有 GitHub 写凭证（`gh` 未登录），未推送、未开 PR。补丁与 PR 草稿在 `qa/candidate-preview-pricing.patch` 与 `qa/candidate-preview-pricing-pr.md`（`qa/` 被忽略，不进仓库）。

### B. 计划预览要算上规划与汇总调用

- **创意**：预览只统计子任务的调用与 token，用户按预览的预算批准，真正跑起来会多花调用。
- **判决**：推迟。红队纠错：漏计不是常数 1，而是「每阶段 1 次规划 + 可能 1 次汇总」，规划本身还有重试；把它写成「+1 次调用」的 warning 是另一个错的估算。本次不实现。
- **证据**：`lib/plan-preview.js` 的 `estimatePlan` 只累加 `plan.subtasks`；`lib/orchestrator.js` 的 `aggregate` 在子任务跑完后另行调用，规划失败会重试。
- **执行**：未执行。
- **产物**：无。

### C. 单条子任务重跑并 revive 下游

- **创意**：一个 run 里只有一条子任务失败时，只重跑这一条，并把因它被跳过的下游一起 revive，而不是 resume 整个 run。
- **判决**：阻断。红队：改动跨 4 个文件、约 160–230 行；原先「每阶段 +2 次调用」的上界被 revive 下游逻辑推翻——revive 后集合里每条子任务都要重新计预算，不是固定加数。重新立项前必须按 revive 后的集合预算增量，并单独定义被预算停下的 run 怎么处理。
- **证据**：`lib/orchestrator.js` 的失败分支会把依赖它的下游标记跳过，重跑分支再 revive 下游；`lib/store.js` 的 `resume` 用 `run.overrides` 与当前配置取小值，调用与 token 上限只收紧不放宽；第 5 轮 A 已因同一原因推迟。
- **执行**：未执行。
- **产物**：无。

### 下一轮候选

1. 预览的规划/汇总调用 warning，按「每阶段 1 次规划 + 可能 1 次汇总」建模，而不是常数。
2. 单条子任务重跑，先按 revive 后集合算调用与 token 增量，再定被预算停下的 run 的语义。

## 第 5 轮

### A. CLI 单条子任务重跑

- **创意**：一个 run 里只要有一条子任务挂了，现在只能 resume 整个 run；用户想要的是「只重跑这一条」，把已经成功的子任务原样留在结果里。
- **判决**：推迟。红队纠错：重跑救不了被预算停下的 run —— `resume` 用 `run.overrides` 与当前配置取小值，调用数与 token 上限只能收紧不能放宽，单条重跑若走同一条路径也一样；另外 CLI 里「重跑一条」不是 +1 次调用，规划要重来，实际是「+2 起步」（见 USAGE 里 `--max-calls 2` 那条说明）。要做就得先想清被预算停下的 run 该怎么办，不能顺手加个命令。
- **证据**：`lib/orchestrator.js` 的 `resume` 取小值逻辑；`test/teamlead-bin.test.mjs` 的「resume cannot widen a call budget the run was stopped under」已锁住收紧语义；`bin/teamlead.js` 的 USAGE「调用次数统计整个 run 的子进程调用，包含规划尝试和修复重试」。
- **执行**：未执行。
- **产物**：无。

### B. `status --wait 0` 对终态 run 说真话

- **创意**：`status <id> --wait 0` 在已经结束的失败 run 上打印「还在跑」并 exit 0，同一 run 的 `status <id> --json` 却是 exit 1。用退出码判断成败的脚本被这个分支骗过：失败被当成「还没结束」。
- **判决**：通过（本轮唯一通过项）。红队限定：只改 `bin/teamlead.js` 的 `printRun` 里「非 0 且 `waitSeconds <= 0`」这一处分支，并在 USAGE 的 `status` 行后补一行退出码说明，合计 ≤10 行；只加测试文件里的用例；不动 `lib/store.js` 的状态集合、不改 `terminalExitCode` 映射、不改 `--json` 与 `wait > 0` 分支、不碰 `lib/report.js`/`lib/standalone.js`/`lib/orchestrator.js`。终态集合用文件里已有的 `TERMINAL_STATUSES`，不需要动 `lib/store.js`。
- **证据**：
  - `bin/teamlead.js` 的 `printRun` 原先是 `terminalExitCode(run.status) !== 0 && options.waitSeconds <= 0` 就打印「还在跑」并 `return 0`，不看状态是否终态；`terminalExitCode` 是 completed 0 / cancelled 130 / 其他 1。
  - 同一文件的 `waitForTerminal`、`waitForTerminalStreaming` 已经在用 `TERMINAL_STATUSES`（`lib/store.js` 里 `completed/partial/failed/cancelled/interrupted`），所以修复不需要新增状态或三分法。
  - 覆盖测试：`test/teamlead-bin.test.mjs` 的「status --wait 0 reports a terminal run instead of calling it running」，四条断言分别是 `--max-calls 2` 的 partial run（exit 1、含「未交付」、不含「还在跑」）、同一 run 的 `--json`（exit 1）、completed run（exit 0、打印报告正文、不含「还在跑」）、`FAKE_AGENT_HANG_MS` 下仍在跑的 run（exit 0、含「还在跑」）。把这处改动 stash 掉后该用例失败，说明它锁的是新行为。
- **执行**：已执行。分支 `fix/status-wait0-terminal-exit`，基线 `origin/main` @ `23c7680`，功能与测试提交 `9219b92`（`bin/teamlead.js` +7/−1、`test/teamlead-bin.test.mjs` +40），归档为单独一个提交。验证：`node --test test/teamlead-bin.test.mjs` 19 通过；`npm run check` 1689 通过，`check-pack` 127 个文件、93 个可达；手工复跑 partial run `status <id> --wait 0; echo $?` 得 exit 1、输出含「未交付」。
- **产物**：PR #40，squash 为 `7715323`（第 6 轮更正：当时的「未推送、未开 PR」已过期）。

### C. 计划预览要算上规划那次调用

- **创意**：预览只统计子任务的调用与 token，规划那次调用不在里面，用户按预览的预算批准，真正跑起来会多花一到两次调用。
- **判决**：推迟。红队纠错：预览的 `limits` 是给用户看的估算视图，不是运行时上限，别把它接到 `run.limits` 上；因此这条只能做成 warning，不能 block 批准。顺序上得先修 `candidateSnapshot` 丢 `pricing`，否则预览里的成本本身就是错的，再叠一个调用数 warning 只是把不可信的估算说得更细。
- **证据**：`lib/plan-preview.js` 的 `estimatePlan` 只累加 `plan.subtasks`；`candidateSnapshot` 的白名单里没有 `pricing`；`lib/index.js` 的 candidate 分支仍传 `payload.pricing ?? cfg.pricing`。
- **执行**：未执行。
- **产物**：无。

### 下一轮候选

1. 修正后的 CLI 单条子任务重跑（先定被预算停下的 run 怎么算预算）。
2. 先修 `candidateSnapshot` 丢 `pricing`，再做预览的规划调用 warning。

## 第 4 轮

### A. 计划预览对「未声明 token」说实话

- **创意**：子任务只给了 model 和价格、没给 token 估算时，预览把成本算成 0，看板显示「预算内、¥0」，用户会以为这次调用不要钱。改成：没有 token 估算就明确标成未知，而不是假装零成本。
- **判决**：通过（本轮唯一通过项）。红队限定：只改 `lib/plan-preview.js` 与 `test/plan-preview.test.mjs`，归档另改本文件；不改 `approvePlan` 放行条件、不加 block 级问题、不动 status 三态语义；`estimate.tokens` 保留数值 0（`maxTokens` 比较依赖数值）；warning 只能是 warning 级；不捎带修 `planFromRun`、`candidateSnapshot`、`cost.records[].amountMicros`。
- **证据**：
  - `lib/plan-preview.js` 的 `tokenEstimate` 原先只回 `{ input, output, cacheRead, total }`，分不清「没写」和「写了 0」；`estimatePlan` 的 `complete` 只看 `cost.complete` 与「有没有调用缺 model」，与 token 是否估算过无关。
  - `lib/cost.js` 的 `computeCost` 在价格齐全时给 `complete: true`，token 全 0 也照样算出 `totalMicros: 0`，所以旧实现里「没写 token」等价于「零成本且预算内」。
  - `lib/client.js` 的 `planFromRun` 对每个子任务写 `inputTokens: ... ?? 0`、`outputTokens: ... ?? 0`，是显式 0，只判断字段是否缺失覆盖不到这条路径。
  - 覆盖测试：`test/plan-preview.test.mjs` 的「a priced plan without token estimates reports unknown cost instead of zero」「explicitly zero token counts from a run-shaped plan are still unestimated」「a priced candidate plan without token estimates keeps cost unknown and still approvable」；完整估算 fixture 的 `totalMicros === 16_000` 与预算全 true 断言保持不动。
- **执行**：已执行。分支 `fix/plan-preview-token-honesty`，基线 `origin/main` @ `6b2b968`，提交 `4f8dfe1`。2 个文件、126 行新增、3 行删除：token 是否声明的标记不进 `estimatedTokens` / `byTask[].tokens`；未估算时汇总一条 `tokens_unestimated` warning（带 `tasks: [id...]`）并让 `estimate.complete` 为 false，同时把 `cost.totalMicros/total`、`budget[].actualMicros/withinBudget`、受影响的 `byTask[].cost` 置 null，`cost.complete` 置 false；`status` 仍为 `ready`，`approvePlan` 照常放行。验证：`node --test test/plan-preview.test.mjs` 22 通过，`npm run check` 1688 通过（含 `check-pack`）。
- **产物**：环境没有 GitHub 写凭证（`gh` 未登录、无 credential helper、无 token 变量），未推送、未开 PR。补丁与 PR 草稿在 `qa/plan-preview-token-honesty.patch` 与 `qa/plan-preview-token-honesty-pr.md`（`qa/` 被忽略，不进仓库）。

### B. 控制台「重新预览」拼接出来的计划

- **创意**：看板的「按当前 run 重新预览」把 run 的子任务拼成一个新 plan，token 一律写 0；用户看到的是对一个已经跑完的 run 重新估算，成本和真实用量对不上。
- **判决**：推迟，另开。本轮的修复只让这些 0 不再被当成零成本，拼接本身没动；不得把「控制台不再显示 0.00」算进 A 的成果。
- **证据**：`lib/client.js` 的 `planFromRun`（约 1683 行）逐字段 `?? 0`，不读 `task.usage` 里的真实用量，也不带 `pricing`。
- **执行**：未执行。
- **产物**：无。

### C. `candidateSnapshot` 丢掉 `pricing`

- **创意**：候选计划的输入快照只收 goal/project/subtasks/capabilities/budget/model/permissionScope/runtime，`pricing` 不在白名单里；`lib/index.js` 的 candidate 分支仍把 `payload.pricing ?? cfg.pricing` 传进来，于是走这条路的价格当场丢失，模型一律变成无价。
- **判决**：推迟，另开。修的时候必须按「仅在调用方提供时才收录」写：无条件补一个 `pricing: null` 会让所有已有候选计划的 digest 全变，`approvePlan` 的摘要绑定集体失效。
- **证据**：`lib/plan-preview.js` 的 `candidateSnapshot` 字段白名单；`lib/index.js` 的 `planPreview('candidate')` 传 `pricing: payload.pricing ?? cfg.pricing`；`test/plan-preview.test.mjs` 的候选路径都用 `model.pricing` 承载价格，现有测试覆盖不到这条。
- **执行**：未执行。
- **产物**：无。

### 同批确认的已知残留

- **MCP 侧没有计划预览入口**：`superagent_*` 工具里没有 plan-preview，只有 DSH 宿主、控制台与 router 三处调用，MCP 用户拿不到预览。
- **`cost.records[].amountMicros` 仍是 0**：A 只把 `cost.totalMicros/total` 置 null，单条记录里的金额没有动，所以会出现「总额是 null、records 里是 0」。

## 第 3 轮

### B. CLI 的花费/时长硬闸（`--max-calls` / `--max-tokens` / `--deadline`）

- **创意**：引擎早就有每 run 的调用数、token 与墙钟上限，但只有 DSH 插件侧的配置能设；只用 CLI 的人在长任务上没有任何现成的刹车，只能等它烧完。给 `teamlead run` 补三个参数，把已有上限暴露出来。
- **判决**：通过（本轮唯一通过项）。红队限定：只改 `bin/teamlead.js` 与 `test/teamlead-bin.test.mjs`，不改引擎、不新增依赖；`0` 只对调用数与 token 表示「不限」，`--deadline 0` 必须报用法错误；不得把 `--max-tokens` 说成钱的上限，也不得承诺它在自定义命令上生效；resume 放宽预算不在本 PR 内。
- **证据**：
  - `lib/index.js` 的 `resolveConfig` 已有 `maxModelCallsPerRun`（默认 80）、`maxTokensPerRun`（默认 0，即不限）与 `deadlineMinutes`（默认 120，`bounded` 下限为 1）。
  - `lib/orchestrator.js` 的 `buildLimits` 把三者变成 `run.limits`，`budgetStop` 在每次 spawn 前检查调用数与 token，「model-call budget reached」就是这样产生的。
  - `bin/teamlead.js` 此前只解析 `--max-subtasks`、`--planner-*` 与 `--wait`，三个上限无法从命令行设置。
- **执行**：已执行。分支 `feat/cli-budget-flags`，基线 `d8ef8724`，提交 `b20ee76`。改动只有两个文件：参数解析、校验、USAGE 四条语义、把三个值接进 `resolveConfig`；测试复用 `startBin` / `tempDirs` / `fake-agent-cli.mjs`。`npm test` 1685 全通过，`npm run check` 通过。
- **产物**：PR #37，squash 合并为 `811c475`，合并后 main 的 CI 4/4 绿，头分支已删。补丁与 PR 草稿没有进仓库。

### 同批判否的方向

这三条都出现在 B 的红队范围里，作为后续创意的判决依据记下来。

- **把 `--max-tokens` 当成钱的上限** —— 否。token 数与金额是两种量纲，只有配了 `pricing` 的模型才算得出钱，无价模型按约定记为 unpriced 而不是 0；用 token 冒充金额会让用户以为自己在控制花费。
- **承诺 token 闸在自定义命令上生效** —— 否。token 上限读的是子 agent 上报的 usage；`--agent-command` 指向的命令通常不上报，闸不会触发，调用次数与时长仍然有效。USAGE 里写明这一条，而不是替它兜底。
- **在同一 PR 里让 resume 放宽预算** —— 否，需另开任务。`orchestrator.resume` 用 `run.overrides` 与当前配置取小值，调用数与 token 上限只能收紧；被上限停下的 run 加预算只能新开 run。本 PR 只把这个事实写进 USAGE 并用测试锁住，不改该逻辑。

## 第 1、2 轮

前两轮的创意清单、判决与证据不在本轮任务的上下文里，本文件不凭印象补写：写错一行判决比缺一行更难查。补录时按上面的字段追加两节即可，证据一栏仍然只放仓库里能复核的文件、函数或测试，产物一栏写 PR 链接或补丁位置。
