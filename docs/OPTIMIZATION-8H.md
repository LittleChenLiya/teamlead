# 8 小时优化记录

按轮次记录，每轮独立可回滚。PROGRESS、DONE、GAPS 是过程记录，不是规格。

# 第 1 轮改动记录：发布链路加 tag 前校验

- 开始：2026-12-15 00:08:41 CST
- 结束：2026-12-15 00:33:57 CST
- 分支：`sprint/round1-release-gate`，基线 `507aa35`
- PR：[#23](https://github.com/LittleChenLiya/teamlead/pull/23)

## 起点问题

`publish-mcp.yml` 只有两个入口：`workflow_dispatch` 和 `push tags v*`。没有 dry-run，手动 dispatch 会直接 `login github-oidc` 再 `publish`。`test.yml` 只在 push main 和 PR 上跑，tag 不跑测试，publish 流程里也不跑 `npm test` 或 `check-pack`。

三处版本（`package.json`、`server.json`、`plugins/teamlead/.claude-plugin/plugin.json`）从来没有比对过。上一次 `plugin.json` 落后一个版本，tag 打上去之后 CI 四个 job 全红，而 tag 已经发出去、移不回来。

## 本轮并行只读分析项

1. CI 日志：tag 触发运行的失败模式
2. 开放 issue 归类
3. 测试覆盖缺口
4. 文档一致性

这四项由并行只读任务各自进行，本轮代码不依赖它们的结论。第 3 项落在发布链路上的缺口由本轮补上：这条链路此前没有任何测试。

## 改动清单

### 1. `scripts/check-release.mjs`（新增，零依赖）

- 以 `package.json` 的 `version` 为基准，比对 `server.json#version`、`server.json#packages[N].version`、`plugins/<name>/.claude-plugin/plugin.json#version`。`server.json` 的版本写了两遍，所以两遍都查。
- 不一致时逐字段打印 `expected / got`，退出码 1。
- `GITHUB_REF_NAME` 以 `v` 开头时要求等于 `v` + package version；没设置或不是 `v*`（例如本地 `main`）时跳过 tag 校验，不报错。
- `CHANGELOG.md` 最新的 `## x.y.z` 标题、`plugin-index.json` 最新的 `versions[0].version` 只告警，不影响退出码。
- 导出 `checkRelease({ root, refName })`，仓库路径和 tag 名都能注入，默认分别是脚本所在仓库与 `process.env.GITHUB_REF_NAME`；直接执行时才打印并设置退出码。

### 2. `test/release-consistency.test.mjs`（新增，6 个用例）

- 三处一致且 tag 匹配 → 通过。
- 单处不一致 → 失败并报出字段：`plugin.json` 落后一次、`server.json` 顶层落后一次。
- tag 与 package version 不一致 → 失败，只报 `GITHUB_REF_NAME` 一个字段。
- 无 tag（未设置、空串、`main`）→ 跳过 tag 校验，不失败。
- `CHANGELOG.md` 与 `plugin-index.json` 落后 → 只告警，仍通过。
- CLI：在本仓库跑退出码 0；伪造 `GITHUB_REF_NAME=v0.0.1` 时退出码 1 并打印字段级差异。
- 每个用例在 `mkdtemp` 出来的临时目录里造 `package.json` / `server.json` / `plugin.json` / `CHANGELOG.md` / `plugin-index.json`，不依赖真实 git tag，也不改工作树里的真实文件。

### 3. `.github/workflows/publish-mcp.yml`（改）

- `workflow_dispatch.inputs.dry_run`：boolean，默认 `true`，说明文字写明只做校验、不登录不发布。
- 拆成两个 job，目的是让 dry-run 拿不到 `id-token`：
  - `verify-release`（权限只有 `contents: read`）：checkout → `node scripts/check-release.mjs` → `setup-node` 22 → `npm test` → `npm run check-pack` → 装 cosign → 下载 mcp-publisher 并用 `cosign verify-blob` 校验 → 结束。测试与打包检查只在手动触发时跑，tag 推送只跑版本校验。
  - `publish-registry`（沿用 `id-token: write` / `contents: read`）：`needs: verify-release`，条件 `github.event_name == 'push' || inputs.dry_run == false`。步骤与改动前逐字相同——checkout、装 cosign、下载校验 publisher、等 npm 收录、`login github-oidc`、`publish`。
- dry-run 路径（手动触发且 `dry_run=true`）跑完 `verify-release` 就停，`publish-registry` 被条件挡住，不会 `login` 也不会 `publish`。
- tag push 路径照旧真实发布，但 `check-release` 排在下载 publisher 之前，版本不一致时 `verify-release` 失败，发布 job 根本不会启动。
- 既有 SHA 固定写法不变：checkout v7.0.1 `3d3c42e`、cosign-installer v4.1.4 `881c63b`。新增的 `setup-node` 复用 `test.yml` 里已固定并已跑过的 v7.2.0 `8fccf15`。没有新增任何权限。

### 4. `docs/OPTIMIZATION-8H.md`（本文件）

## dry-run 分支与 tag 分支的行为差异

| | dry-run（手动，`dry_run=true`，默认） | tag push `v*` |
| --- | --- | --- |
| checkout | 有 | 有 |
| `check-release` | 有，不一致直接失败 | 有，不一致直接失败 |
| `npm test` | 有 | 没有（按本轮要求只保留版本校验） |
| `npm run check-pack` | 有 | 没有 |
| 下载 + `cosign verify-blob` | 有 | 有 |
| `login github-oidc` | 没有 | 有 |
| `mcp-publisher publish` | 没有 | 有 |
| OIDC 权限 | 不持有 `id-token` | `id-token: write` |

手动 dispatch 把 `dry_run` 显式关掉时走 `publish-registry`，行为与改动前的 dispatch 一致，只是从「默认发布」变成「显式选了才发布」。

## 测试结果

`npm run check`（本机 Node v22.23.4，Linux）：

```
$ npm run check

> @xiangyixie/teamlead@0.28.9 check
> npm test && npm run check-pack

> @xiangyixie/teamlead@0.28.9 test
> node --test --test-concurrency=2 "test/*.test.mjs"

TAP version 13
（1571 个用例的 TAP 输出，中间节选省略）

# tests 1571
# suites 0
# pass 1571
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 143461.308262

> @xiangyixie/teamlead@0.28.9 check-pack
> node scripts/check-pack.mjs

check-pack: ok — 127 file(s) in the tarball; all 93 file(s) reachable from the entry points are shipped
退出码 0
```

基线是 1565 个用例，本轮新增 6 个，1571 全过，0 失败。

PR CI 第一次跑红了，四个 job 同一个用例：`no tag skips the tag check` 显式传了 `refName: undefined`，而 JavaScript 的默认参数会在 `undefined` 时回落到 `process.env.GITHUB_REF_NAME`——GitHub 在 `pull_request` 事件里把它设成 `23/merge`，于是「无 tag」用例拿到了一个分支名。本地没设这个变量，所以没暴露。改法是这个用例只传 `null`、`''`、`'main'`，不再传 `undefined`，并在本地用 `GITHUB_REF_NAME=23/merge node --test test/release-consistency.test.mjs` 复现后确认 6/6 通过。

改完的提交（`f2aaa6c`）在 PR CI 上 4 个 job 全绿（ubuntu / windows × Node 22 / 24），`Run tests` 首次即过，没有触发 Windows 补偿重跑。

单独跑发布链路的检查：

```
$ node --test test/release-consistency.test.mjs
# tests 6 / pass 6 / fail 0

$ node scripts/check-release.mjs
check-release: package.json version 0.28.9, 3 other version field(s) agree
  ok   server.json#version 0.28.9
  ok   server.json#packages[0].version 0.28.9
  ok   plugins/teamlead/.claude-plugin/plugin.json#version 0.28.9
  skip tag check: GITHUB_REF_NAME is not set
  warn CHANGELOG.md newest heading is 0.28.1, package.json is 0.28.9
  warn plugin-index.json newest entry is 0.27.15, package.json is 0.28.9
退出码 0

$ GITHUB_REF_NAME=v0.28.8 node scripts/check-release.mjs
check-release: 1 version mismatch(es)
  - GITHUB_REF_NAME: expected v0.28.9, got v0.28.8
退出码 1
```

## 未决问题

1. tag 推送路径不跑 `npm test` / `check-pack`，只有版本校验。理由是本轮要求如此，且 tag 由通过 PR CI 的 main 切出；如果希望 tag 上也跑一遍，在 `verify-release` 里把这两个 step 的 `if` 去掉即可，代价是每次发布多一两分钟。
2. `CHANGELOG.md` 最新标题是 `0.28.1`，`plugin-index.json` 最新条目是 `0.27.15`，而 `package.json` 是 `0.28.9`。这两处是既有漂移，本轮按约定只告警，没有修改内容。
3. 本轮 PR 的 CI 只覆盖 `test.yml`（`pull_request` 事件触发），不覆盖 `publish-mcp.yml`：`workflow_dispatch` 要合并到默认分支后才出现在页面上，`push tags v*` 只能等真实 tag。真实发布路径本轮没有演练过。
4. dry-run 里 `npm test` 依赖 GitHub 托管的 Node 22；本机验证用的是 22.23.4，与 CI 的 22.x 同一条线，但没有在 GitHub runner 上实跑过。

## 下一轮候选

1. 合并后在默认分支上手动触发一次 `dry_run=true`，把 `verify-release` 的真实日志补进本文档。
2. 让 tag 路径也跑 `npm test` + `check-pack`，把「tag 不跑测试」这个口子彻底关掉。
3. 发布收尾自动化：把 `CHANGELOG.md` 与 `plugin-index.json` 的条目从 package 版本生成或追加，减少两处手写漂移。
4. `check-release` 再扩两项：`plugin-index.json` 的 `engines.dsh` 范围与 `package.json#engines.dsh` 一致、`server.json#name` 与 `package.json#mcpName` 一致。


## 第 2 轮：入站飞书通道的身份边界（P0 安全修复）

- 分支：`sprint/round2-feishu-authz`，基于 `main` 5ce7c4d（rebase 后）
- 开始：2026-12-15T00:40:33+08:00
- 结束：2026-12-15T00:58:29+08:00

### 红队已确认的现状

- `authorizationFor(event, binding, data)` 不引用 event：只校验绑定存在/撤销、project 白名单、taskId/autoStart、task/phase、allowFollowup。
- `bind()` 只落 source/instanceId/objectId/project/taskId/phaseId/allowFollowup/intent/autoStart；`putBinding` 是 merge 语义。
- 复现：陌生 openId 命中 `autoStart: true` 绑定 → `router.submit({intent:'task'})` → `executeRoute` → `orchestrator.start`，permissionScope 为空。
- 同源问题：`chat_type` 提取但不判定；绑定粒度是 root 消息，同线程任何人都能触发；GitHub `issue_comment` 与 issue 共用 objectId，`sender.login` 不参与判定；token-only 模式无签名，`sender.open_id` 是请求体可写字段。

### 并行分析项

1. 授权顺序：把身份判定放到任何工作清单查询之前，避免用「任务不存在」泄露对象存在性。
2. 绑定数据模型：新增 `actors`、`chatTypes`、`allowWrite` 三个字段，默认空/关，写入时总是显式落盘，不依赖 merge 继承。
3. 写权限：IM 来源的 run 默认只读，`allowWrite: true` 才放开；权限要落进 run/goal 的执行契约，resume 后仍然生效。
4. token-only 模式：允许列表不可信，直接拒绝创建绑定并给明确原因。
5. 测试归类：区分「需要授权才能派工」的正向用例与「必须被拒绝」的负向用例。

### 改动

- `lib/sources/ingress.js`
  - 新增 `actors`（string[]，默认 `[]`）、`chatTypes`（string[]，默认 `[]`，仅飞书，取值 `p2p`/`group`）、`allowWrite`（boolean，默认 `false`）三个绑定字段，无 `*` 通配。
  - `authorizationFor` 判定顺序：绑定存在 → 已撤销 → project 白名单 → actors（缺失/空 → 拒绝）→ chatTypes（缺失/空 → 拒绝，仅飞书）→ taskId/autoStart → task/phase → allowFollowup。拒绝原因稳定可测：`绑定未配置允许的发起人`、`发起人不在允许列表`、`绑定未配置允许的会话类型`、`会话类型不在允许范围`。
  - 身份取值：飞书 `sender.open_id`，GitHub `sender.login`；缺失即拒绝。
  - `bind()`：`autoStart: true` 且 `actors` 为空直接报错；actors 做 trim、单条 ≤120 字符、≤50 项、去重，非法值整条拒绝；chatTypes 只接受 `p2p`/`group`；重新绑定省略字段写入空列表，不继承旧值。
  - token-only 飞书（无 `encryptKey`）拒绝创建绑定，原因写明请求体里的发起人标识无法验证。
  - 派工时给 router 的来源上下文补 `writePolicy`（`write`/`deny`）。
- `lib/router.js`：`cleanSource` 增加有界字符串 `writePolicy`（非 `write` 一律按 `deny`），`processCommand` 把来源命令的 `writePolicy` 透传给执行层。
- `lib/index.js`：`executeRoute` 在 `writePolicy === 'deny'` 时给 `orchestrator.start`（direct）和 `createGoal`（planned）传 `permissionScope: { deny: ['write', 'execute'] }`，由引擎写入 run/goal 的执行契约；本地子代理的契约另外 deny `superagent_*`。仅权限透传与收紧，未改业务逻辑。

### 红队复核第 1 轮后补的修复

- 阻断项：签字模式建的绑定在实例去掉 `encryptKey` 后仍存活，而无签名请求的 `sender.open_id` 由调用方书写，可用 verification token 冒用允许列表里的身份派工。现在 `authorizationFor` 对飞书增加前置判定：实例没有 `encryptKey` → `unauthorized`，理由固定为「来源未启用签名，无法验证发起人」；恢复签名后同一绑定重新可用。
- 本地执行契约补 deny `superagent_*`（`childContract`），与远端 worker 的 `toolScope` 对齐：受限子代理不能再起一个没有 scope 的 run 绕过只读。`guard` 的契约判定支持 `prefix*` 形式的工具族拒绝。
- `actors` 显式拒绝 `*`，避免被读成通配。
- `direct` 路径的 `permissionScope` 补用例（`test/feishu-outbound.test.mjs`：source 命令的 direct 决策 → run 契约仍为 `{ deny: ['write', 'execute'] }`）。

### 兼容影响

- 旧绑定（没有 actors/chatTypes）升级后不再自动触发，事件落为 `unauthorized`，需要重新绑定并填 actors。
- IM 来源默认只读：需要写工作区或执行命令时，绑定必须显式 `allowWrite: true`。
- token-only 飞书模式不能创建绑定，已有绑定在实例降级为 token-only 后也不再授权；出站回执类集成需配置 `encryptKey`。
- 控制台/看板的绑定表单还没有 actors 输入（见未决问题），此时通过 API 建绑定会得到空允许列表，事件被拒。
- 来源事件触发的自动化规则也会带上 `writePolicy`，因此升级后这些 run 默认只读；需要写权限时同样通过绑定 `allowWrite: true` 放开。

### 验证

- 新增测试见 `test/sources.test.mjs`（授权边界、旧数据、陌生人、bind 校验、writePolicy 透传、签名降级）、`test/orchestrator.test.mjs`（权限契约持久化与 resume）、`test/feishu-outbound.test.mjs`（IM 来源目标任务的 read-only 契约、direct 路径）、`test/guard.test.mjs`（`superagent_*` 工具族拒绝）。
- 并行分析项对应的测试：授权顺序（陌生人先于任务查询被拒）、默认拒绝（缺 actors/chatTypes 旧数据）、写权限收敛（source run 的 deny 与 resume 后仍在）、token-only（绑定创建被拒、签名降级后既有绑定失效）。
- `npm run check`：1580 个用例全部通过（rebase 后基线 1571 + 本轮新增 9），`check-pack` 通过（127 个文件在包内，93 个可达）。

### 红队审查

第 1 轮复核：不可合并（1 个阻断 + 若干建议），已按上节修复。第 2 轮复核：**阻断已解除，可以合并**。

复核方式：

- 重跑签名降级复现：签名实例建绑定 → 同 store 换 token-only → 无签名请求冒用允许 actor，确认不派工、事件为 `unauthorized`、理由为「来源未启用签名，无法验证发起人」。
- automation 绕过探测：来源触发的自动化走 `router.submit({ origin: 'source' })`，确认继承绑定的 `writePolicy`，不能借自动化绕过只读。
- `superagent_*` 覆盖：本地受限子代理无法再起一个没有 scope 的 run。
- 全量 1580 用例与 CI 四个 job（ubuntu/windows × Node 22/24）通过。

残余问题（后续处理，不阻塞合并）：

- P2-1：token-only 期间停在 `retrying` 的事件，在恢复签名后会被恢复扫描重投并派工；是否在降级时把待重试事件一并终态化，需要单独决定。
- P2-2：控制台/看板的绑定按钮仍会造出空允许列表的绑定，事件全部被拒，需要前端补 actors 输入。
- P3-1：`eventActor` 可能返回 `*`（平台侧异常身份），当前会落到拒绝，但拒绝理由与「不在允许列表」不区分。
- P3-2：`prefix*` 形式的 deny 只对规范化短名生效，带命名空间的全名可能不命中。

### 未决问题

1. P2-1：token-only 期间的 `retrying` 事件在恢复签名后会被重投；需要决定降级时是否把待重试事件一并终态化。
2. P2-2：控制台/看板 `sourceBind` 未提供 actors/chatTypes 输入，UI 建出的绑定为空允许列表，事件全部被拒；需要在前端补输入并走同一套校验。
3. P3-1：`eventActor` 对异常身份（如 `*`）只做拒绝，理由未单独区分。
4. P3-2：`prefix*` 工具族拒绝只匹配规范化短名，带命名空间的工具全名需要再确认。
5. GitHub 绑定未使用 chatTypes（无对应概念），只按 actor 判定；issue 与 issue_comment 共用 objectId 的粒度问题本轮不改，评论者身份已纳入 actors 判定。
6. 来源触发的自动化规则走 `router.submit({ origin: 'source' })`，会继承绑定的 `writePolicy`，升级后默认只读；规则自身无法单独放开，只能由 `allowWrite: true` 的绑定触发。
7. 绑定粒度为 root 消息/issue 对象，同线程任何人仍可让事件进入登记，只是不再越过身份允许列表。

# 第 3 轮改动记录：worktree 中被忽略的声明产物静默丢失

- 开始：2026-12-15 01:57:20 CST
- 结束：2026-12-15 02:19:51 CST（`npm run check` 三次，含合并 #24 后一次 147s）
- 分支：`sprint/round3-worktree-artifacts`，基线 `5ce7c4d`（main）；#24 合入后另把 main `b5aca3d` 并入本分支（只有本文件尾部的记录段冲突，两侧都保留）
- PR：[#26](https://github.com/LittleChenLiya/teamlead/pull/26)

## 起点问题（由测试工程师只读复现，结论直接采信）

默认配置下，`.gitignore` 含 `dist/`，两个子任务都声明 `dist/out.txt`，规划器因输出路径重叠自动选 worktree。worker 写入 87 字节后 `git status --porcelain` 为空，`verifyDeliverables` 报 verified，`harvestWorkspace` 判 no-changes 并立即 release，worktree 与分支被删除，主树没有文件，run 仍 `completed`。`workspace.merges` 是空数组，`subtasks[].workspace.status` 才是 `no-changes`；`describeWorkspace` 的 `no-changes` 分支此前没有任何生产者。

同一轮实测到的隔离盲区：planner 与 aggregator 的 spawn 未传 cwd，会向主树写入 planner-touch.txt / aggregator-touch.txt；verifier（验收 judge）同样未传 cwd，只靠 preset；CLI 形态的 `createAgentCli` 完全忽略 `spec.preset`，只读 preset 在 CLI 下无效；reviewer 跑在 verify 之前且可写。

## 本轮并行只读分析项

1. `lib/workspace.js`：harvest → release → mergeAll 的状态机与 `describeWorkspace` 的消费面
2. `lib/orchestrator.js`：harvest 调用点、`leftoverWorkspaces` / `unmergedOutcomes` 与 run 降级路径
3. spawn 面：planner / aggregator / verifier / reviewer 的 cwd 与 preset 传递
4. `lib/agent-cli.js`：`spec.preset` 的现状与 CLI 可表达的只读语义

四项均为只读分析，本轮代码不依赖其它轮次的结论。

## 改动清单

### 1. `lib/workspace.js`：harvest 感知声明产物（force-add）

- `harvest({ dir, branch, index, title, artifacts })`：`artifacts` 是 `subtask.deliverables.map(d => d.path)`。
- 新增 `declaredFilesIn(dir, artifacts)`：每个声明路径先 `path.resolve` 再 `within(dir, ...)`，越界直接忽略（计划不能借声明读盘上其它位置），随后 `stat`，只收普通文件，返回 checkout 相对 POSIX 路径。
- `changed = git status 路径 ∪ present`；只有 `changed` 为空才返回 `no-changes`。status 改用 `--porcelain -uall` 并复用 `parseStatus`，顺带修掉带空格路径的引号问题。
- 提交顺序：先 `git add -A`，再对 present 执行 `git add -f -- <paths>`。选 force-add 而不是改 `.gitignore` 或复制文件：冲突语义由 git 自己保证，合并、中止、恢复都走既有路径。
- 副作用写进 `detail`：被忽略目录下的声明产物会变成 **tracked 文件**。
- 补一个边界：声明文件本来就被 tracked 且字节未变时，`git diff --cached --name-only` 为空 → 仍是 `no-changes`，避免把「声明了已存在的文件」变成 `nothing to commit` 失败。

### 2. 释放门禁与可见性（`lib/orchestrator.js` + `lib/workspace.js`）

- `harvestWorkspace` 只有在 `status === 'no-changes'` 且 `files` 为空且 `declaredPresent === 0` 时才 release；否则保留 worktree，状态标 `kept-artifacts` 并带 `detail`。harvest 失败本来就不释放，merge 冲突/跳过也只在 `merged` 时释放。
- `leftoverWorkspaces` 把 `kept-artifacts` 作为独立状态输出（带 files 与 detail），`describeWorkspace` 新增「保留了声明产物但未合并」的可读行并给出 `git merge --no-ff` 收尾命令。
- `mergeAll` 遇到「分支没有自己的提交」时不再静默 release：先查 worktree 里的声明产物，有则返回 `kept-artifacts`，没有才记 `no-changes` 并释放。`no-changes` 从此有生产者。
- `kept-artifacts` 进入 `unmergedOutcomes`，run 从 `completed` 降级为 `partial`，收件箱写入 `workspace-merge` attention。

### 3. 隔离盲区

- aggregator 与 verifier 的 spawn 现在带 run 专属 scratch cwd：`<stateDir>/runs/<id>/scratch/<role>`，目录内自带 `.gitignore`（与 `reports/` 同一套理由：stateDir 落在仓库里时不污染用户的下一次提交）。建目录失败只记录并回退到原有行为，不影响 spawn。
- `lib/agent-cli.js` 尊重 `spec.preset`：新增导出 `presetBackend(name, env, presets)`，名字命中内置 CLI（`claude` / `codex` / `opencode`）时切换后端；命中不了（`planner`、`read-only-review` 这类宿主 preset）时安全降级——不抛错、不失败子进程，只按 backend 记一行日志（同名只记一次），说明只有 cwd 约束写入。`createAgentCli` 增加 `presets` 注入点，供测试验证「命中即切换」。
- planner 本轮不动：它需要读仓库上下文，换 cwd 风险大于收益。未隔离的事实写进 `describeWorkspace` 的固定行「隔离范围仅限 worker；planner、aggregator、verifier、reviewer 不在 worktree 内运行」与 README，口径不扩大。

### 4. 文档

- `README.zh.md`「按 worker 隔离工作区」补齐：声明产物与释放门禁、force-add 副作用、隔离范围只有 worker、CLI 形态 preset 降级、planner 未隔离。

## 测试

新增 10 个用例（`npm test` 共 1590，基线 1580 = #24 合入后的 main）：

- `test/workspace.test.mjs`（6）：忽略目录产物 worktree → committed → merge 后主树有 87 字节文件且被 tracked；二进制声明产物（`kind: binary`）合并前后 git blob hash 一致、字节相等；两个 worktree 写同一被忽略路径 → `merged` + `conflict`，冲突分支与 worktree 保留、主树等于先合并方；分支无提交但 worktree 有声明产物 → `kept-artifacts` 且不释放；分支无提交且无声明产物 → `no-changes` 并释放；声明文件已被 tracked 且未改 → `no-changes` 而不是提交失败。
- `test/orchestrator.test.mjs`（2）：stub 用例——`harvest` 返回 `no-changes` 但 `declaredPresent: 1` 时 `released.length === 0`、`subtask.workspace.status === 'kept-artifacts'`、`workspace.merges` 有行、run `partial`；aggregator 与 verifier 的 cwd 是 `<stateDir>/runs/<id>/scratch/<role>`，目录存在且带 `.gitignore`，同时断言 planner 的 cwd 仍为 null（记录未隔离事实）。
- `test/agent-cli.test.mjs`（2）：不可表达的宿主 preset 不失败子进程且只记一次降级日志；命中另一个 CLI 后端时真的换后端执行；`presetBackend` 对未知名字返回 null。

## 测试结果

`npm run check`（本机 Node v22.23.4，Linux）：

```
$ npm run check
> node --test --test-concurrency=2 "test/*.test.mjs"
# tests 1590
# pass 1590
# fail 0
# duration_ms 147493.274383

> node scripts/check-pack.mjs
check-pack: ok — 127 file(s) in the tarball; all 93 file(s) reachable from the entry points are shipped
退出码 0
```

PR CI（`test.yml`，`pull_request` 事件）4 个 job 全绿：`test (ubuntu-latest, 22)`、`test (ubuntu-latest, 24)`、`test (windows-latest, 22)`、`test (windows-latest, 24)`，均 `completed success`。真实宿主 / 真实 CLI 的端到端路径不在 CI 覆盖范围内。

## 兼容影响

1. **被忽略的声明产物变成 tracked 文件**：此前 `dist/out.txt` 写完也不会进仓库，现在会被 force-add 提交并合并到主树。副作用是仓库多出这些文件；想继续忽略，需要在合并后自行 `git rm --cached` 并接受下次运行会再次加入。
2. **冲突面变大**：主 checkout 里若已有同名文件（包括被忽略、`git status` 看不见的同名文件），合并会被 git 拒绝，这条分支按冲突/失败保留，不再静默覆盖。用户会看到更多 `partial` 与保留下来的 worktree。
3. **保留下来的 worktree 变多**：只有确认没有声明产物时才释放，因此 `kept-artifacts`、harvest 失败、合并冲突都会留下目录；`superagent_status` 与收件箱都会点名，但需要用户自行清理。
4. **aggregator / verifier 的 cwd 变了**：从会话目录变成 `<stateDir>/runs/<id>/scratch/<role>`。只依赖绝对路径的 prompt 不受影响；任何假定相对路径能读到工作区的自定义 aggregator 提示词会读不到文件。
5. **CLI 形态的 preset 语义变化**：命中内置 CLI 名字会切换后端（此前被忽略）；命中不了时只记日志，行为与之前一致（继承默认工具集）。

## 回滚点

- 代码回滚：revert 本 PR 的两个提交即可，无数据迁移、无版本号变化、无新增运行时依赖。
- 行为回滚：把 `harvest` 的 `artifacts` 参数去掉即回到「只看 git status」的旧行为；把 `mergeAll` 的 `kept-artifacts` 分支删掉即回到「无差异分支直接释放」。

## 红队审查（占位）

- 待审查：force-add 是否会与用户既有 `.gitignore` 策略冲突、`kept-artifacts` 长期堆积的清理路径、scratch cwd 在真实宿主 `workspace-write` 下的可用性、CLI preset 切换是否会被误用为后端切换开关。
- 未验证：真实 DSH 宿主与真实 CLI 下的端到端行为（本轮只用 stub 与真实 git 临时仓库验证）。

## 未决问题

1. **planner 仍未隔离**：它与会话共享 cwd，本轮只把事实写进 status 与 README。要真正隔离，需要先确认 planner 是否必须读工作区；若必须，应给它一个只读的 run 专属目录（读取语义会随之改变）。
2. **verifier 的只读仍依赖 preset**：scratch cwd 只限制相对写入，绝对路径写入仍可能落到别处，除非宿主提供真正的只读 preset。CLI 形态下这一点无法强制。
3. **reviewer 可写且跑在 verify 之前**：cwd 是 worker 的 checkout，写坏的是待合并分支而不是主树，但本轮没有改它的顺序或权限。
4. **force-add 的长期代价**：生成物进仓库会让 `git status` 长期看到这些文件；是否改成「合并时复制产物但不提交」需要单独评估（会失去 git 的三方合并能力）。
5. **`kept-artifacts` 没有自动清理**：run 结束后这些 worktree 需要人工合并或删除，后续可以考虑在 `resume` / `prune` 里给出清理路径。

