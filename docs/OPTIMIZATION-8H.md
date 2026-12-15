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
- 结束：2026-12-15 04:40:00 CST（首轮 `npm run check` 三次，含合并 #24 后一次 147s；红队第一轮 172s；第二轮 189s；第三轮 166s；四审通过后只改记录）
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

- `harvestWorkspace` 不再用 `declaredPresent` 做门禁——真实 harvest 的 `no-changes` 恒为 `files: []`、`declaredPresent: 0`，那个条件没有生产者。改为在释放前向 checkout 本身提问：`workspace.uncommittedArtifacts({ dir, artifacts })` 找出「在磁盘上但没进提交」的声明产物；`release()` 自己也会拒绝删除仍有未提交或被忽略文件的 checkout，并把命中的文件写进 `detail`。只有确认干净时才 release。
- `leftoverWorkspaces` 把 `kept-artifacts` 作为独立状态输出（带 files 与 detail），`describeWorkspace` 新增「保留了 worktree 中的文件但未合并」的可读行，收尾指令是「复制到主 checkout」或「在 worktree 里 `git add -f` 后提交再合并」，因为分支可能已经合过，`git merge` 是空操作。
- `mergeAll` 的三态判断：分支已是 `HEAD` 祖先 → 释放并记 `no-changes`（detail 写明 already merged）；分支确实没有文件差异 → 若声明产物只在 checkout 里（HEAD 未跟踪）则 `kept-artifacts`，否则释放并记 `no-changes`；git 读不到 → `skipped` 并保留 worktree，不再把错误吞成空数组后释放。
- `kept-artifacts` 进入 `unmergedOutcomes`，run 从 `completed` 降级为 `partial`，收件箱写入 `workspace-merge` attention。

### 3. 隔离盲区

- aggregator 与 verifier 的 spawn 现在带 run 专属 scratch cwd：`<stateDir>/runs/<id>/scratch/<role>`，目录内自带 `.gitignore`（与 `reports/` 同一套理由：stateDir 落在仓库里时不污染用户的下一次提交）。建目录失败只记录并回退到原有行为，不影响 spawn。
- `lib/agent-cli.js` 尊重 `spec.preset`：新增导出 `presetBackend(name, env, presets)`，名字命中内置 CLI（`claude` / `codex` / `opencode`）时切换后端；命中不了（`planner`、`read-only-review` 这类宿主 preset）时安全降级——不抛错、不失败子进程，只按 backend 记一行日志（同名只记一次），说明只有 cwd 约束写入。`createAgentCli` 增加 `presets` 注入点，供测试验证「命中即切换」。
- planner 本轮不动：它需要读仓库上下文，换 cwd 风险大于收益。未隔离的事实写进 `describeWorkspace` 的固定行「隔离范围仅限 worker；planner、aggregator、verifier、reviewer 不在 worktree 内运行」与 README，口径不扩大。

### 4. 文档

- `README.zh.md`「按 worker 隔离工作区」补齐：声明产物与释放门禁、force-add 副作用、隔离范围只有 worker、CLI 形态 preset 降级、planner 未隔离。
- `README.md`（英文）补一条 FAQ，写明 worktree 隔离、同名文件（含被忽略文件）的合并守卫、产物保留与 `partial`、以及「隔离范围只有 worker」。
- 本文件第 3 轮记录随后按红队复核后的真实行为修正（见下一节）。

### 5. 红队阻断修复（同一分支，未合并）

红队判阻断、不能合并，两条都在同一分支上修完：

1. **被忽略的同名文件被静默覆盖。** `mergeAll` 的冲突守卫只读 `git status --porcelain -uall`，被 `.gitignore` 忽略的文件不出现在里面，`git merge` 直接覆盖且退出码 0。现在合并前把 `changed` 里每条路径与 `git status --porcelain -z --ignored=matching -uall` 求交集，再用 `lstat` 确认文件仍在：主 checkout 里存在且被忽略、内容与分支相同 → 走既有备份后删除；内容不同 → 进 `unsafe` → `skipped` 并保留分支。
2. **`kept-artifacts` 状态失真、没有收尾出口。** 真实链路是 first `mergeAll` skipped → 用户手工合并 → second `mergeAll` 报 `kept-artifacts`，detail 说「branch has no commit of its own」但分支明明有提交，提示的 `git merge --no-ff` 是空操作，resume 每次重算，run 永远 `partial`。`changedPaths` 改为三种结果（祖先 / 确实无差异 / 读不到），祖先 → 释放 + `no-changes`；文案不再做未验证推断，收尾动作改成复制文件或在 worktree 里 `git add -f` 后提交再合并。
3. **worker 自提交时声明产物仍丢。** worker 自己 `git add -f` + `git commit` 后 checkout 干净，harvest 返回 `no-changes`、orchestrator 释放 worktree，分支成孤儿、主树没有文件。harvest 在「staged 为空」和「status 为空」两处都改问分支（`git rev-list --count HEAD --not <主 HEAD>`），领先即按 `committed` 走正常合并。选这条而不是 `declaredPresent = declared.length`：结果更强，run 直接 `completed` 且主树真的拿到文件，而不是保留 worktree 换一个 `partial`。
4. **一并修的数据完整性项**：`declaredFilesIn` 改 `lstat`，只接受解析后仍在 checkout 内的符号链接，外部链接跳过并记录；声明目录递归纳入（上限 500 个文件）；`release()` 释放前读 `git status --ignored`，有未声明命中就保留并说明；`mergeWorkspaces` 不再用 `outcome.detail` 覆盖 harvest 的 force-add 提示，改为拼接；run 结束时删除 `<stateDir>/runs/<id>/scratch/**`；`detail` 只对真正被 `--force` 暂存的声明文件写「were added with --force」，本来就 tracked 只是被修改的按实际动作写。
5. **preset 命中未安装的 CLI**：`presetBackend` 先确认目标命令能启动（PATH 或打包路径），不存在则回退原后端并记一行可见降级日志，不再让子进程直接 failed。

### 6. 红队第二轮复核（F1–F5）

- **F1 非 ASCII 路径仍被覆盖（阻断）**：`git diff --name-only` 输出的是 C 引号八进制转义，守卫另一侧是 `git status --ignored` 的路径，`unquotePath` 对八进制 `JSON.parse` 失败后退化成去引号字符串，`relativeKey` 又把 `\` 换成 `/`，两边键永远不相等。修法：守卫与 harvest 用到的 `git status --porcelain`、`git diff --name-only`、`git diff --cached`、`ls-tree` 全部改成 `-z`，按 `\0` 切分（新增 `parseStatusZ` / `splitZ`），不再依赖任何引号还原。补中文名用例：主 checkout 预置内容不同的被忽略 `dist/报告.txt` → `skipped`、字节不变、分支保留。
- **F2 构建残留假 partial**：新增 `kept-leftovers` 状态。`release()` 拒绝释放但问题只是未声明的构建残留（`node_modules`、缓存）时，不再记成 `kept-artifacts`；该状态不进 `unmergedOutcomes`，run 不降级，`describeWorkspace` 只点名目录、不给「复制产物」指令。
- **F3 force-add 提交机密**：`declaredFilesIn` 直接拒绝 `.` / 仓库根声明（不再整树遍历），并对 `.env*`、`*.pem`、`id_rsa*`、`.npmrc` 这些 basename 跳过 force-add 并写进 `detail`；README 写清这条边界。
- **F4 文档与实现对齐**：README 里「逐个路径 `git check-ignore` 复核」改为实际的 `status --porcelain -z --ignored=matching` + `lstat`；「合并成功但 checkout 因残留保留时 run partial」改为实际行为（合并记 `merged`、run 仍 `completed`，只有 `kept-artifacts` 才降级）；补上声明目录 8 层深度与 500 文件上限。
- **F5 kept-artifacts 无收尾**：`mergeWorkspaces` 把 `kept-artifacts` 的行也交给 `mergeAll` 重新评估（resume 同样走这里）；`mergeAll` 在声明产物于 worktree 与主 checkout 字节相同时判定已收尾，释放 worktree 并记 `no-changes`。收件箱不再对可能已合入的分支建议 `git stash push -u`：只有真正未合并的行才给 stash/merge 配方，`kept-artifacts` 行只给复制或 `git add -f` + 提交的指令。

### 7. 红队第三轮复核（P1–P4）

- **P1 `--ignored -uall` 撞 8 MiB maxBuffer（阻断）**：42000 个长名 ignored 文件时该命令输出 9,065,400 字节，触发 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`，stderr 为空，detail 变成「cannot read the ignored files...: 」，所有 worker 合并 skipped、run 每次 partial。改用 `--ignored=matching`（git ≥ 2.16；四审指出这里原写 2.29 是错的）：被忽略目录只报 `dist/` 一条，实测同场景 8.7 MB → 23 字节，守卫按路径前缀匹配 + `lstat`。同时修 `git()` 的错误文本：stderr 为空串时回退 `error.message`，缓冲溢出不再渲染成空报错。新增用例：被忽略目录里 300 个 185 字符名的文件 + `maxBuffer` 缩到 12 KiB，`mergeAll` 仍 `merged`（换回 `--ignored -uall` 会溢出并失败，已手工验证）；注入空 stderr 的 exec，断言 detail 含 `stdout maxBuffer exceeded`。`maxBuffer` 因此变成 manager 的可注入选项：最初那版用 43,000 个真实文件，Linux 上单测 12s，Windows 上把 CI job 顶到 10 分钟上限被取消，改为缩小缓冲后同样能证明溢出被处理，且不再拖慢必跑检查。
- **P2 skipped 的收尾指引会重现覆盖**：`git stash push -u` 不含被忽略文件，照做后 merge 仍会覆盖。`mergeAll` 的 skipped detail 与收件箱都改为 `git stash push -u --all`，并明确写出「`-u` 跳过被忽略文件」或「先移走再合并」。
- **P3 凭据只挡 force-add，不挡 `git add -A`**：无 ignore 规则时 `.env`/`id_rsa` 仍会被 `add -A` 提交。harvest 在提交前对新出现的指定凭据 basename 执行 `git reset -q --`，把路径剔出本次提交并写进 detail；已 tracked 的文件不动（其内容本来就在仓库里，撤掉暂存反而会静默丢掉 worker 的修改）。用例：`.env` + `report.txt` 同时存在时只提交 `report.txt`。
- **P4 英文 README 与实现矛盾**：改为「声明产物没进主 checkout → 保留并 `partial`；只有未声明的构建残留（`kept-leftovers`）→ 保留但不降级、不给复制指令」。

## 测试

本轮共新增 30 个用例（首轮 10 + 红队第一轮 11 + 第二轮 6 + 第三轮 3），`npm test` 共 1610（基线 1580 = #24 合入后的 main）：

- `test/workspace.test.mjs`（40 条，本轮新增 23）：忽略目录产物 worktree → committed → merge 后主树有 87 字节文件且被 tracked；二进制声明产物（`kind: binary`）合并前后 git blob hash 一致、字节相等；两个 worktree 写同一被忽略路径 → `merged` + `conflict`，冲突分支与 worktree 保留、主树等于先合并方；分支无提交但 worktree 有声明产物 → `kept-artifacts` 且不释放；分支无提交且无声明产物 → `no-changes` 并释放；声明文件已被 tracked 且未改 → `no-changes` 而不是提交失败。
- 红队修复新增（workspace）：主 checkout 预置内容不同的被忽略 `dist/out.txt` → `skipped` 且主 checkout 字节不变、分支保留；同内容被忽略文件 → `merged`；worker 自提交被忽略产物 → `committed` + `merged` + 主树拿到文件；worker 自提交 tracked 文件 → 从分支 harvest；三步复现（skipped → 手工合并 → 第二次 `mergeAll` 返回 `no-changes` 并释放 worktree）；分支无提交但声明文件已 tracked → `no-changes` 并释放；未声明被忽略文件 → `kept-leftovers` 并保留 worktree；声明目录递归纳入并合并；声明指向 checkout 外的符号链接 → 跳过并点名；**中文名 `dist/报告.txt` 被忽略且内容不同 → `skipped`、字节不变、分支保留**；只有 `node_modules` 残留 → `kept-leftovers`；用户手工复制后第二次 `mergeAll` → `no-changes` 并释放；声明 `.` → 拒绝并记录；声明凭据文件 → 不 force-add；无 ignore 规则的凭据文件被 `git add -A` 暂存后剔除提交；长名 ignored 目录配缩小缓冲不撑爆守卫；空 stderr 的 git 失败仍报真实错误。
- `test/orchestrator.test.mjs`（首轮 2 + 第一轮红队 1 + 第二轮红队 1）：stub 用例改为真实 harvest 形状（`files: []`、`declaredPresent: 0`），由 `uncommittedArtifacts` 从磁盘发现声明产物 → `released.length === 0`、`subtask.workspace.status === 'kept-artifacts'`、run `partial`，收件箱只给复制/`add -f` 指令；aggregator 与 verifier 的 cwd 是 `<stateDir>/runs/<id>/scratch/<role>`，spawn 时目录带 `.gitignore`，run 结束后 scratch 被删除，planner 的 cwd 仍为 null；真实 git 仓库端到端——worker 自提交被忽略产物后 run `completed`、分支合并、主树拿到文件；只有构建残留时 run 仍 `completed`、行为 `kept-leftovers`、无 `workspace-merge` attention。
- `test/agent-cli.test.mjs`（首轮 2 + 红队 1）：不可表达的宿主 preset 不失败子进程且只记一次降级日志；命中另一个 CLI 后端时真的换后端执行；`presetBackend` 对未知名字返回 null；命中内置 CLI 名但命令不存在 → 回退原后端并记一行「command is not installed」降级日志，子进程仍 `completed`。

## 测试结果

`npm run check`（本机 Node v22.23.4，Linux，红队第三轮修复后复跑）：

```
$ npm run check
> node --test --test-concurrency=2 "test/*.test.mjs"
# tests 1610
# pass 1610
# fail 0
# duration_ms 166102.563963

> node scripts/check-pack.mjs
check-pack: ok — 127 file(s) in the tarball; all 93 file(s) reachable from the entry points are shipped
退出码 0
```

PR CI（`test.yml`，`pull_request` 事件）4 个 job：`test (ubuntu-latest, 22)`、`test (ubuntu-latest, 24)`、`test (windows-latest, 22)`、`test (windows-latest, 24)`。红队第一轮、第二轮、第三轮修复后均 4/4 全绿；四审通过后的新 HEAD 也跑同一矩阵。真实宿主 / 真实 CLI 的端到端路径不在 CI 覆盖范围内。

## 兼容影响

1. **被忽略的声明产物变成 tracked 文件**：此前 `dist/out.txt` 写完也不会进仓库，现在会被 force-add 提交并合并到主树。副作用是仓库多出这些文件；想继续忽略，需要在合并后自行 `git rm --cached` 并接受下次运行会再次加入。
2. **冲突/跳过面变大**：主 checkout 里若已有同路径文件，未跟踪且字节相同才会被备份后删除重建；未跟踪且不同、或被 `.gitignore` 忽略且不同，都会 `skipped` 并保留分支，不再出现「merge 退出码 0 但文件被覆盖」。用户会看到更多 `partial` 与保留下来的 worktree。
3. **worker 自提交的分支会真的合进来**：harvest 现在识别「分支领先主 HEAD」，不再把干净 checkout 当 `no-changes` 释放。之前这类分支会成孤儿，现在会按正常合并进主树（冲突时同样中止并保留）。
4. **保留下来的 worktree 变多**：只有确认没有未提交、未声明文件时才释放，因此 `kept-artifacts`、harvest 失败、合并冲突、被忽略但未声明的文件都会留下目录；`superagent_status` 与收件箱都会点名，但需要用户自行清理。构建残留记 `kept-leftovers`，不降级 run。
5. **aggregator / verifier 的 cwd 变了**：从会话目录变成 `<stateDir>/runs/<id>/scratch/<role>`，run 结束时会删除该目录。只依赖绝对路径的 prompt 不受影响；任何假定相对路径能读到工作区的自定义 aggregator 提示词会读不到文件。
6. **CLI 形态的 preset 语义变化**：命中内置 CLI 名字且命令存在才切换后端（此前被忽略）；命令不存在或名字无法表达时只记一行降级日志并保留原后端，不再让子进程 failed。

## 回滚点

- 代码回滚：revert 本 PR 的提交即可，无数据迁移、无版本号变化、无新增运行时依赖。
- 行为回滚：把 `harvest` 的 `artifacts` 参数去掉即回到「只看 git status」的旧行为；把 `mergeAll` 的 `kept-artifacts` / 祖先 / 读失败三个分支删掉即回到「无差异分支直接释放」；`release()` 的守卫去掉即回到「无条件删 worktree」。

## 红队审查

四轮复核，最终结论：**无阻断，可合并**。每一轮都在同一分支修完再推，PR 始终未 merge：

1. 第一轮：**阻断**。两条阻断（被忽略同名文件静默覆盖、kept-artifacts 失真且无收尾出口）加测试工程师独立复现的「worker 自提交仍丢产物」，全部修复：新用例在主 checkout 预置内容不同的 `dist/out.txt`，断言 `skipped` 且主 checkout 字节不变、分支保留；三步用例（skipped → 手工合并 → 第二次 `mergeAll` 返回 `no-changes` 并释放 worktree）；自提交用例覆盖 workspace 与 orchestrator 端到端（run `completed`、主树拿到文件）。README 里「无论是否被忽略都会拒绝合并」的旧说法已删除。
2. 第二轮：**B1 仍未解除**。根因是 git 对非 ASCII 路径输出 C 引号八进制转义，`changed` 侧与 `status --ignored` 侧键永不相等，中文名被忽略文件仍被覆盖。改用 NUL 分隔的 `-z` 输出后新增中文名 `dist/报告.txt` 用例。同轮 F2–F5（构建残留假 partial、force-add 带进凭据、文档与实现不符、kept-artifacts 无收尾）一并修复。
3. 第三轮：**F1 已解除，新阻断 P1**。守卫的 `git status --ignored -uall` 在 42,000 个长名 ignored 文件时输出 9,065,400 字节，撑爆共享的 8 MiB `maxBuffer`，stderr 为空，detail 渲染成「cannot read the ignored files...: 」，所有合并 skipped、run 每次 partial。改用 `--ignored=matching`（同场景 23 字节）并按路径前缀匹配，`git()` 的错误文本在 stderr 为空时回退 `error.message`；同轮修掉 skipped 指引里的 `stash push -u`（不含被忽略文件）、凭据被 `git add -A` 暂存后仍提交、英文 README 与 `kept-leftovers` 矛盾。
4. 第四轮：**P1 解除，无阻断，可合并**。四审新记的五条（未忽略 untracked 路径的缓冲上限、自提交分支的凭据扫描、凭据白名单误杀示例文件、git 版本门槛、`release()` 仍用 `--ignored -uall`）按优先级记为未决问题，本 PR 不再扩大改动。

未验证：真实 DSH 宿主与真实 CLI 下的端到端行为（本轮只用 stub、真实 git 临时仓库与真实子进程 fixture 验证）。

## 未决问题

1. **planner 仍未隔离**：它与会话共享 cwd，本轮只把事实写进 status 与 README。要真正隔离，需要先确认 planner 是否必须读工作区；若必须，应给它一个只读的 run 专属目录（读取语义会随之改变）。
2. **verifier 的只读仍依赖 preset**：scratch cwd 只限制相对写入，绝对路径写入仍可能落到别处，除非宿主提供真正的只读 preset。CLI 形态下这一点无法强制。
3. **reviewer 可写且跑在 verify 之前**：cwd 是 worker 的 checkout，写坏的是待合并分支而不是主树，但本轮没有改它的顺序或权限。
4. **force-add 的长期代价**：生成物进仓库会让 `git status` 长期看到这些文件；是否改成「合并时复制产物但不提交」需要单独评估（会失去 git 的三方合并能力）。
5. **`kept-artifacts` 不会自动清理，但不再是死结**：接下来的一次合并（包括 resume）会重新评估这些行——分支已合入、或用户已把文件按字节原样复制进主 checkout，就返回 `no-changes` 并释放 worktree；都没做则继续保留。不会自动删除仍需用户处理的目录。
6. **scratch cwd 与模块沙箱模型冲突**（红队提出，本轮不改）：aggregator / verifier 现在写进 `<stateDir>/runs/<id>/scratch/<role>`，而宿主的 `workspace-write` 边界是会话 cwd；stateDir 在会话目录外时，这批写入可能被宿主拒绝。需要先确认真实宿主的边界再决定是挪目录还是放弃 scratch 方案。
7. **preset 降级日志在 standalone 不可见**（红队提出，本轮不改）：CLI 形态的降级只写进 `log`，standalone 运行时没有可读的日志出口，用户看不到「preset 没生效」。需要给 CLI 一个显式的 stderr 或 run 记录位。
8. **preset 命中 CLI 名会切换后端**（红队提出，本轮不改）：`spec.preset` 的名字同时承担「宿主权限 preset」和「CLI 后端选择」两种语义，命中 `claude`/`codex`/`opencode` 会真的换后端。是否需要拆成两个字段，留待评估。
9. **产物大小上限**（红队提出，本轮不改）：声明目录递归与 force-add 没有体积上限，只有 500 个文件的计数上限；大产物会进 git 对象库并长期留在仓库里，需要单独设计上限或外置存储。

以下五条由红队第四轮提出，按优先级排列，本 PR 不处理：

10. **N1（P2）未忽略的 untracked 路径仍撞 8 MiB 上限**：`--ignored=matching` 只解决了被忽略目录。42,000 个长名 untracked 文件时 `readStatus` 的 `git status --porcelain -z -uall` 输出 8,526,014 字节，同样溢出，`mergeAll` 全 skipped、run 永久 partial。修法：`readStatus` 改 `-unormal` + 前缀匹配，或给这类失败单独降级策略（例如只报告、按 changed 路径 `lstat` 判定）。
11. **N2（P2）凭据剔除只覆盖插件自己创建的 commit**：worker 自行 `git add -A && git commit` 时 `.env` 已经进了分支，harvest 走「分支领先」的 committed 路径，detail 里的「kept out」与实际相反。修法：对 already-committed 的分支扫描 `SECRET_BASENAMES`，在 detail 与 attention 里明说「该分支含 .env，合并会带进主目录」。
12. **N3（P2）凭据白名单误杀示例文件**：`.env.example`、`id_rsa.pub` 被当成机密拒掉。需要加例外：`/^\.env\.(example|sample|template|dist)$/`、`/^id_rsa\.pub$/`。
13. **N4（P3）git 版本门槛写错**：`--ignored=matching` 实际从 2.16 起可用，不是文档里写的 2.29；README 边界段要改准，并给不支持时的可读提示（现在只会是一条 git 用法错误）。
14. **N5（P3）`release()` 仍用 `--ignored -uall`**：大 ignored 树时它也会溢出，结果是 `kept-leftovers`、worktree 永久保留（fail-safe，不丢数据，只占磁盘）。可改用 `--ignored=matching`，代价是 detail 里只能点名目录而不是具体文件。


## 第 4 轮：市场客户端引擎范围的预发布语义

- 分支：`sprint/round4-semver`，开工基线 `main` b5aca3d，收尾 rebase 到 `main` c42cd0a（PR #26 合入后）
- 开始：2026-12-15T03:58:38+08:00
- 结束：2026-12-15T04:04:24+08:00
- 文档补正：2026-12-15T04:23:18+08:00（红队结论、对拍口径与取证说明，只改文档）
- rebase 与合并：2026-12-15T04:33:13+08:00（移到 c42cd0a 之上，冲突只在本文件尾部的第 3 / 第 4 轮记录，两侧都保留）

### 起点问题

宿主用 `semver.satisfies(version, range, { includePrerelease: true })` 判定引擎范围（依据是本仓库 `test/host-compat.test.mjs` 的注释与用例，本轮未独立取证），而 `lib/market-client.js` 的 `satisfiesSemver` 实现的是 npm 默认语义：先按比较器判一遍，再要求预发布版本必须与某个比较器共享同一 core。结果是市场条目把 `0.2.3-alpha.4`、`0.3.0-rc.2`、`24.14.1-rc.1` 这类宿主版本判成不兼容，宿主上装不了。

另外三个硬缺陷，属于「范围内永远匹配不上」：

1. `^`/`~`/`~>` 的操作数带预发布或 build 元数据时（`^0.2.2-rc.1`、`~1.2.3-beta.1`、`^1.2.3+build`），`PARTIAL` 匹配失败后落到通用分支，返回一个 `^`/`~` 比较器，而 `comparatorMatches` 只认 `> >= = < <=`，默认分支返回 false。
2. `^0.M.P`（M>0）上界算成 `0.0.P+1`，应为 `0.M+1.0`，`^0.2.3` 对 `0.2.5` 返回 false。
3. 派生边界不带 `-0`。删除预发布门槛后，`^1.2.3`、`<25`、`=1.2` 这类边界必须靠 `-0` 才能继续把 `2.0.0-beta`、`25.0.0-rc.1` 挡在外面；改前这两个版本是被门槛挡住的，所以单个缺陷看不出差异，删门槛时不同步补 `-0` 就会变成「上界破洞」。

### 本轮并行只读分析项

1. 宿主语义取证：本轮只在 `test/host-compat.test.mjs` 的注释与用例里读到 `includePrerelease: true`，**没有独立取证**——没有拿 dsh-app-boot 源码或预发布宿主实测。合入说明里应补其中一项，否则「与宿主一致」只有仓库内注释这一条依据。
2. 恒 false 分支定位：`PARTIAL` 正则不接受预发布与 build 后缀，回落到「不支持的 operator」。
3. 上界算式复核：逐条比对 `^`/`~`/`~>`/部分版本/hyphen 的派生边界，定位 `^0.M.P` 与缺 `-0` 两类偏差。
4. 现有断言影响面：只有 `1.3.0-beta.1` 对 `*` 一条会翻转，其余 1580 条断言与本次语义变更无冲突。
5. `normalizeItem` 异常冒泡：确认一条坏条目会 reject 整次搜索；本轮不改（会改变既有错误契约与相关用例），留作未决问题。

### 改动

只动 `lib/market-client.js`，零依赖，`index.js` 与错误码均未动。

- 删除 `satisfiesSemver` 里的预发布门槛，预发布按数值比较，等价于 npm 的 `includePrerelease: true`。
- 新增 `boundary(core)`：派生边界统一带 `-0`。`upperForPartial`（`>1.2`、`<=1.2`、`=1.2`、`~1.2` 的上界）与 caret 上界都改用它。
- 新增 `partialLower(lower, specified)`：部分版本（`1.2`、`1.x`）派生下界带 `-0`；三个分量都写死时保持原值，因此 `^0.2.3` 的下界仍是 `>=0.2.3`（与 npm 一致，`0.2.3-beta` 不匹配），`^0.2` 的下界是 `>=0.2.0-0`。
- `<` 的部分版本分支改用 `partialLower`，`<25` 变成 `<25.0.0-0`，`25.0.0-rc.1` 不再进入 `>=24.9.0 <25`。
- 新增 `caretUpper(core, specified)` 并修掉 `^0.M.P` 分支：`^0.2.3` 上界为 `0.3.0-0`，`^0.0` 为 `0.1.0-0`，`^0.0.3` 为 `0.0.4-0`。
- `^`/`~`/`~>` 在操作数写全时也在通用分支脱糖：下界保留原预发布，上界按 core 加 `-0`，build 元数据不参与比较。
- hyphen 左边界走新增的 `hyphenLower`，`1.2.3 - 2.0.0` 变成 `>=1.2.3-0 <=2.0.0`，`1.2.3-beta.1` 因此满足；左边界本身带预发布时不再补 `-0`。
- `INVALID_ENGINE_RANGE`、`INVALID_SEMVER`、`MISSING_HOST_VERSION`、`ENGINE_INCOMPATIBLE` 的触发条件与文案没变。

### 对拍（过程记录，脚本未入库）

把 npm 的 `semver@7.8.6` 装进 `/tmp`（不进仓库、不进 `dependencies`），对 `satisfies(version, range, { includePrerelease: true })` 做差分：129 个版本（含 `-0`/`-alpha`/`-rc.1`/`+build` 组合与真实宿主版本）× 1367 个范围（`=`/`>=`/`>`/`<`/`<=`/`^`/`~`/`~>`、部分版本、hyphen、`||`），笛卡尔积 176,343 对。

剔除规则：每一对先跑 `semver.validRange(range)`，npm 不接受的范围不计入比较（本轮矩阵里 14,448 对），实际比较 161,895 对。176,343 − 14,448 = 161,895。

差分脚本只放在本地 `/tmp`，没有入库，所以这一节是过程记录，不是可复现的交付物；要复现需按上面的维度与剔除规则重写脚本。红队复核用了更大的矩阵（333,370 对），结论相同。

结果：两类已知例外之外 **0 处不一致**——① 部分版本带 build 元数据（如 `1.2+build`），npm 接受、本实现报 `INVALID_SEMVER`，改前即如此；② 全通配操作数（`>x`、`<*`），npm 视为永不满足、本实现当作无约束。这两类都不是本轮引入的差异，且在矩阵里单独归类，不算进「零不一致」。

改前（`git show b5aca3d:lib/market-client.js`）与改后在本轮矩阵上对比：28152 对由 false 变 true，**0 对由 true 变 false**，即纯放宽，没有把原本能装的市场条目挡掉；红队在约 220 万对上复核同一方向，同样是 0 对 true 变 false。

### 测试

`test/market-client.test.mjs` 新增 3 个用例、翻转 1 条断言：

- 预发布按数值比较：`0.2.3-alpha.4` / `0.3.0-rc.2` 满足 `>=0.2.2-rc.1 <0.4.0-0`，`0.4.0-rc.1` / `0.2.2-alpha.3` 不满足；`0.3.0-rc.2` 不满足 `<0.3.0-0`；`24.14.1-rc.1` 满足 `>=24.9.0 <25` 而 `25.0.0-rc.1` 不满足；`1.2.4-beta.1` 满足 `^1.2.3`，`2.0.0-beta` 不满足；`1.3.0-beta.1` 满足 `*`；`1.2.3-beta.1` 满足 `1.2.3 - 2.0.0`。
- caret/tilde 脱糖：`0.2.5` 满足 `^0.2.3`、`0.3.0` 不满足；`0.2.2` 满足 `^0.2.2-rc.1`；`0.2.2-rc.5` 满足 `~0.2.2-rc.1`；`1.2.4` 满足 `^1.2.3+build`；`1.2.3` 满足 `~1.2.3-beta.1`；`1.9.0` 满足 `^1.2.3-beta.1`、`2.0.0` 不满足。
- 端到端：`engines.dsh: '^0.2.2'` 的签名条目在 dsh 0.2.5 下 `search` 返回 1 条，不再抛 `ENGINE_INCOMPATIBLE`。
- 翻转的断言：`1.3.0-beta.1` 对 `*` 由 false 改为 true，属本轮语义变更本身。

```
$ npm run check
# tests 1613 / pass 1613 / fail 0
check-pack: ok — 127 file(s) in the tarball; all 93 file(s) reachable from the entry points are shipped
退出码 0
```

rebase 到 `main` c42cd0a（#26 合入）后基线 1610，本轮新增 3，1613 全过，0 失败；rebase 前基线 1580、1583 全过。冲突只在本文件尾部：第 3 轮记录（#26）与第 4 轮记录（本 PR）两段都保留，顺序为 1 → 2 → 3 → 4。

### 合并

squash 合并进 `main`（PR #27），合并 commit 与合并后 main 上的 CI 结果见 PR #27 的合并记录；本文档不再为记录这两项在合并后再向 `main` 追加提交。

### 红队审查

结论：**可合并，无阻断。**

- 对拍复核：红队用更大矩阵（333,370 对）与 npm 的 `includePrerelease` 语义差分，零不一致。
- 放宽方向：约 220 万对判定里，改前 true、改后 false 的为 0，确认是纯放宽。
- 变异测试：注入 5 个变异（派生边界去掉 `-0`、恢复预发布门槛、`^0.M.P` 上界回退、caret/tilde 不脱糖、hyphen 左界不补 `-0`），5 个全部被现有用例抓到。
- 断言翻转：唯一翻转的 `1.3.0-beta.1` 对 `*` 属本轮语义变更本身，判定合理。

不阻断的遗留项：见下节未决问题第 2、3 条；`includePrerelease` 的依据只有 `test/host-compat.test.mjs` 注释，合入说明需补 dsh-app-boot 源码或预发布宿主实测。

### 未决问题

1. `normalizeItem` 的异常仍会冒泡成整次 `search` 失败，一条坏条目能挡住整个市场列表；是否改为逐条跳过并在结果里带 `rejected` 计数，需要单独决定（会改动既有错误契约与用例）。
2. 部分版本带 build 元数据（`1.2+build`）npm 接受、本实现报 `INVALID_SEMVER`。本轮按「不改错误行为」保留，等确认真实注册表是否会出现这种写法再处理。
3. 全部为通配符的操作数（`>x`、`<*`）本实现一律当作无约束，npm 把 `>x`/`<x` 判成 `<0.0.0-0`（永不满足）。这类写法在市场里没有实际意义，本轮未改。
4. 本轮只放宽判定，宿主真实安装路径（`createInstallHandoff` → 宿主 review）没有变化；预发布宿主上装到的包是否真的跑得起来，仍要宿主侧验证。
5. `includePrerelease: true` 的依据只有仓库内注释，没有 dsh-app-boot 源码或预发布宿主实测支撑；合入说明里需要补上其中一项，否则「与宿主一致」仍是无外部证据的假设。
6. 对拍脚本只在 `/tmp`，未入库，本轮的对拍数字属过程记录；若要长期防回归，需要把差分脚本（连同挑选版本与范围的规则）作为可选的开发脚本入库，并说明它需要临时安装 `semver`。
# 第 5 轮改动记录：`lib/phase-admission.js` 未覆盖路径补齐

- 开始：2026-12-15 04:29:00 CST
- 结束：2026-12-15 04:52:00 CST；红队返工、rebase 与 CI 处理完：2026-12-15 05:27:00 CST
- 分支：`sprint/round5-phase-admission`，开工基线 `c42cd0a`；#27 合入后 rebase 到 `7ec5438`（冲突只在本文件尾部的第 4 / 第 5 轮记录，两侧都保留、按编号排序）
- PR：[#28](https://github.com/LittleChenLiya/teamlead/pull/28)

## 抬头结论

只读扫描给出的 8 条未执行路径逐条写了用例；过程中发现并修掉一个真实实现缺陷（`withState` 里把 `update()` 返回的对象当布尔用，导致任何一次调用——包括 `snapshot()`、无效 `heartbeat()`、重复 `enqueue()`——都会重写状态文件并把 `revision` 加一）。本轮除测试外只有这一处实现改动，其余不动。红队复核确认该修复正确可保留，要求补一条绑定 `before !== JSON.stringify(state)` 兜底的用例（S1），已补；另按红队意见收紧了覆盖率口径与 `revision` 措辞。

## 本轮并行只读分析项

1. 覆盖缺口核对：用 `NODE_V8_COVERAGE` 导出函数块与分支区间，与扫描结论对照。函数口径有两个分母——Node 内置 reporter 排除模块顶层包装，基线 23/36 = 63.89%；V8 直接统计含顶层块，基线 24/37 = 64.86%。两者差的是分母而不是执行率，本轮统一按 Node 内置口径报百分比，函数另给绝对数。
2. `withState` 的写盘条件与 `revision` 语义：谁在读 `revision`、写盘频率对 `long-goal` 与 `index.js` 的影响。
3. `replace()` 的 rename 重试与临时文件清理能否在单进程里稳定注入（`t.mock.method(fsp, ...)` 的可行性、`lib/lock.js` 是否共用同一路径）。
4. 现有 fixture 是否够用、新用例改动宿主调用面的风险。

四项均为只读分析；结论见下面两节。

## 改动清单

### 1. `test/phase-admission.test.mjs`：新增 7 个用例（沿用现有 `fixture`）

1. 同进程重入（覆盖 acquire 的 L119-128）：同一 gate 连续 acquire 两次，`leaseId` 不变、注入 `now` 后 `heartbeatAt` 前进；随后把心跳推过 `staleAfterMs` 且队列里有第二个排队者，确认走 stale 回队（L80）而不是重入；再把 lease 的 `pid` 改成另一个活着的进程、以及非法 `pid=0`，分别断言「不交出 lease / 按已死回队」。
2. 未入队直接 acquire（L131-136）：返回 `{admitted:false, position:1}`；第二个未入队 token 因与既有排队者一起排序得到 `position:2`（覆盖 L133-135）；非法 token 直接 `TypeError`。
3. heartbeat 错误 leaseId（L148-156）：返回 `false`，状态文件逐字节（含 `revision`）不变；正确 leaseId 才 `true` 且 `revision + 1`。
4. `release(..., {retry:true})` 连做 3 次（L163-169）：前两次回队且 `attempt` 为 2、3，第三次到 `maxAttempts` 上限不回队；释放未知 leaseId 返回 `false`。
5. 损坏队列（L70/L21-34）：`{"version":1,"queue":[{"token":""}],"leases":[]}`、版本不符、`null`、`queue`/`leases` 非数组、以及非 JSON，全部抛 `CORRUPT_QUEUE` 且文件字节不变；另加 rename 的 EBUSY 重试（L42-44）与「rename 持续失败 + 临时文件清理也失败」时原始错误不被吞掉（L47）。
6. `remove`（L174-181）：已知 token `true`、未知 token `false`，且 remove 不会释放已持有的 lease；顺带断言 `capacity` 读取与 `setCapacity` 的合法/越界两种结果。
7. 崩溃接管的落盘（红队 S1）：注入死 pid 与过期心跳后只调 `snapshot()`，断言磁盘上 `leases` 已清空、队列 `attempt` 为 2、`revision` 加一。`snapshot` 的 updater 不改状态，回队只发生在 `withState` 的前置接管里，因此这条用例唯一绑定 `before !== JSON.stringify(state)` 兜底；去掉兜底后磁盘仍留着死 lease。

### 2. `lib/phase-admission.js`：修 `withState` 的写盘判定（唯一实现改动）

- 现状：`const changed = await update(state, stamp); if (changed || ...)`，而每个 handler 都返回 `{ result, changed }` 对象，条件恒真。后果是 `snapshot()`、leaseId 不对的 `heartbeat()`、重复 `enqueue()` 都会 `replace()`（写临时文件 + rename + `revision += 1`），实测 `enqueue → snapshot → 无效 heartbeat` 让 `revision` 从 1 变成 3。
- 修法：改名为 `outcome`，条件用 `outcome?.changed || before !== JSON.stringify(state)`，返回值保持 `outcome?.result ?? outcome`。`before !== ...` 仍然兜住 stale 回队这类「updater 没报 changed 但状态被改」的情况。
- 影响：只读调用（`snapshot`、错误 leaseId 的 `heartbeat`、重复 `enqueue`）不再写盘、不再自增 `revision`；`changed:true` 的调用照旧写盘，即使写出的 JSON 与之前相同（例如同一毫秒内重入 acquire 把 `heartbeatAt` 写成同一个值，`changed:true` 但 `before === JSON.stringify(state)`，仍会 `revision += 1` 并替换文件）。准确说法是「只有 handler 报告 `changed:true` 或前置接管改了状态时才写盘」，而不是「JSON 不变就不写」。仓库内没有任何代码读 `phase-admission` 的 `revision`（只出现在本文件），`long-goal` 只用 `admitted`/`position`/`leaseId` 与 `heartbeat` 的布尔结果。副作用是锁竞争与磁盘写入变少。风险：如果外部有人把「每次调用 revision 必增」当心跳信号（没有消费方，也从未写进文档），需要改回来。

## 覆盖率

命令：`node --experimental-test-coverage --test test/phase-admission.test.mjs`（本机 Node v22.23.4，Linux）。

| 指标 | 改动前 | 改动后（含 S1） |
| --- | --- | --- |
| 行 | 74.75% | 100.00% |
| 分支 | 58.57% | 87.86% |
| 函数（Node 内置口径） | 63.89% = 23/36 | 100.00% = 36/36 |

口径说明：Node 内置 reporter 不输出 lcov 的 `LF/LH`、`BRF/BRH` 绝对值，仓库零依赖、本轮没有引入 c8/lcov，所以行与分支只记百分比。函数绝对值按 Node reporter 的分母（36，不含模块顶层包装）给出：基线 23/36 = 63.89%；V8 直接统计（`NODE_V8_COVERAGE`）在基线能看到 37 个函数块、命中 24（64.86%，多出的 1 个是模块顶层包装），修复后同口径 37/37 全部命中——修复后还能多编译出 4 个此前从未执行的嵌套回调，运行时共 41 块、同样全部命中。因此「37/37」指按扫描的静态口径全部命中，和 63.89% 的分母差异只是顶层包装算不算。

分支口径说明：剩余未命中的 V8 分支区间是 `? :`/`??`/`||` 的短路另一侧（如 `metadata.priority` 的默认值、排序比较器返回 0 的第二操作数）与 `QUEUE_BUSY`、`processAlive` 的 EPERM 分支，都需要额外注入才能覆盖，本轮不追求 100%。

## 抽验（把实现行去掉，对应用例必须失败）

1. 注释掉 acquire 重入分支的 `lease.heartbeatAt = isoAt(now())`：只有用例 4 失败（`not ok 4`），其余 9 条通过。
2. 把 `if (retry && lease.attempt < maxAttempts)` 改成 `if (retry)`（去掉上限判断）：只有用例 7 失败。
3. 给 `if (error?.code !== 'ENOENT') throw ...` 加 `false &&`（等于损坏队列静默重置）：只有用例 8 失败。
4. 把 `if (outcome?.changed || before !== JSON.stringify(state))` 去掉后半段兜底：只有用例 9 失败（磁盘上死 lease 没被清掉、`revision` 没变）。

四次都是单点失败，说明用例真的绑定在实现分支上，不是空转。

## 测试结果

- `node --test test/phase-admission.test.mjs`：10/10 通过。
- 连跑 20 次：20 次全绿，0 失败（`pass=20 fail=0`，S1 补完后复跑）。
- `npm run check`（rebase 到 `7ec5438` 后按最终树跑）：`# tests 1620 / # pass 1620 / # fail 0`，`check-pack: ok — 127 file(s)`，退出码 0。基线按 rebase 后的事实算：main `7ec5438` 为 1613（`c42cd0a` 的 1610 + #27 的 3 条），本轮 +7 = 1620；红队预期 1617 是按 rebase 前的 1610+6 推的，实际以本条为准。
- 环境抖动：`npm run check` 共跑 6 次，4 次全绿；其余两次各挂 1 条——一次在 `test/sync.test.mjs`「sync refuses token files already tracked under different casing」上因 `EAGAIN ... rmdir '/tmp/superagent-sync-*/state/.git/objects/*'`（临时目录清理）失败，该文件单独连跑 3 次全绿；另一次失败未留日志，复跑即过。两次都与本轮改动无交集，记录备查。
- PR CI（`test.yml`，`pull_request` 事件）：rebase 后的 head 上 4 个 job 全绿（`test (ubuntu-latest, 22)`、`test (ubuntu-latest, 24)`、`test (windows-latest, 22)`、`test (windows-latest, 24)`）。

## 红队审查

结论：`withState` 修复正确、可保留；两项阻断（与 main 冲突、CI 从未运行）已在同一分支处理，S1/S2/S3 建议同批做完，S5 即本节。

1. **阻断一（已解除）**：PR 原本 `mergeable: false, dirty`，冲突只因 #27 在同一位置追加第 4 轮记录。已 rebase 到 `7ec5438`，本文件尾部第 4、第 5 轮两侧内容都保留、按编号排序。
2. **阻断二（已解除）**：原 head 上 Actions runs 为 0，原因是 merge ref 不存在。rebase 后 push 触发 `synchronize`，merge ref 重建，4 个 job 全部跑完且全绿（`test (ubuntu-latest, 22/24)`、`test (windows-latest, 22/24)`），没有用到关闭重开，也没有用 `workflow_dispatch`（`test.yml` 没有该触发器）。rebase 后 PR 的 `mergeable` 已变为 `true`，`mergeable_state` 是 `blocked`（仓库的分支保护/review 门槛，按团队现状走管理员通道）。
3. **S1（已补）**：新增「崩溃接管的落盘」用例，唯一绑定 `before !== JSON.stringify(state)` 兜底；去掉兜底后该用例失败、其余 9 条仍绿。
4. **S2（已改）**：函数覆盖率改为「Node 内置口径百分比 + 绝对数 23/36 → 36/36」，并注明 V8 静态块口径 37/37（含模块顶层包装）与「reporter 不输出 lcov 绝对值、本轮未引入 c8」。
5. **S3（已改）**：措辞改为「handler 报 `changed:true` 或前置接管改了状态才写盘」，并写明同毫秒重入 acquire 会 `changed:true` 但 JSON 相同、仍会自增 `revision`。

## 未决问题

1. `QUEUE_BUSY`（`if (!release)`）没有用例：需要让 `acquireFileLock` 返回 null，单进程里只能靠 mock 造，价值低于维护成本，暂不做。
2. `processAlive` 的 EPERM 分支（无权向目标进程发信号）未覆盖，需要另一用户持有的 PID，测试环境不可稳定构造。
3. `lib/lock.js` 自身的分支覆盖仍低（本轮顺带跑到 29% 左右），不在本任务范围。
4. 真实多进程竞争（两个 teamlead 进程抢同一个 gate）仍未验证，本轮全部是单进程 + 文件状态注入。
5. `revision` 语义：现在只在「handler 报 `changed:true` 或前置接管改了状态」时自增；`changed:true` 但写出的 JSON 与之前相同（同毫秒重入 acquire）仍会自增。若后续要做跨进程订阅，需要重新定义（现状无消费方）。
6. 用例 2 的 `position:2` 依赖 V8 稳定排序与相同毫秒 `createdAt` 的插入顺序，已在 20 次连跑中确认稳定，但属于隐式依赖，后续若改排序实现需要同步改断言。

## 回滚点

- 代码回滚：revert 本 PR 的单个提交即可，无数据迁移、无版本号变化、无新增依赖。
- 行为回滚：把 `withState` 的条件改回 `if (outcome || ...)`（即旧的恒真判定）就回到「每次调用都写盘、`revision` 必增」的旧行为；测试用例 3 的 `revision` 断言需同步删除。



## 第 6 轮：worktree 守卫的缓冲、凭据与白名单残留

- 分支：`sprint/round6-worktree-residuals`，开工基线 `main` 7ec5438（PR #27 合入后）；#28 合入后 rebase 到 `d4c817a`，冲突只在本文件尾部的第 5 / 第 6 轮记录，两侧都保留、按编号排序
- PR：#29（未合并，等复审）
- 开始：2026-12-15T04:57:07+08:00
- 结束：2026-12-15T05:12:00+08:00（代码与文档）；rebase 到 `d4c817a` 与复跑：2026-12-15T05:41:33+08:00
- 红队复审：2026-12-15T06:04:30+08:00（无阻断、可合并，三处修改见「红队审查」）

### 起点问题

第 3 轮记录末尾「未决问题」第 10、11、12 条（红队四审的 N1/N2/N3），本轮全部关闭。

1. **N1（P2）未忽略的 untracked 路径仍撞 8 MiB**：`readStatus` 用 `git status --porcelain -z -uall`，42k 长名未跟踪文件时输出 8,526,014 字节，超过 8 MiB 后 `mergeAll` 里每个 worker 都变成 `skipped`，run 永久 `partial`。触发条件比被忽略目录更常见：仓库根本没有 `.gitignore`，`node_modules/` 处于未跟踪状态。
2. **N2（P2）凭据剔除只覆盖插件自己创建的 commit**：`harvest` 的 `git reset` 只作用于本次暂存。worker 自己 `git add -A && git commit` 时 `.env` 已在分支上，走「分支领先」的 `committed` 路径，detail 里仍留着「kept out of the harvest commit」，`mergeAll` 照常合并，主 checkout 出现 `.env`。
3. **N3（P2）凭据白名单误杀示例文件**：`/^\.env(?:\.|$)/i` 与 `/^id_rsa/i` 把 `.env.example`、`.env.sample`、`.env.template`、`.env.dist`、`id_rsa.pub` 一起挡掉，声明这些文件的计划拿不到产物，看起来像守卫坏了。

### 本轮并行只读分析项

1. 缓冲路径盘点：把 `mergeAll` 读主 checkout 的两条命令都算进来，不只 `readStatus`。`readIgnored` 的 `--ignored=matching -uall` 只折叠被忽略目录，未跟踪目录仍逐文件展开，同场景一样溢出——新增用例先在旧实现上抓到了这一条，修法因此同步覆盖两处。
2. 凭据路径盘点：`SECRET_BASENAMES` 的三个使用点（声明过滤、`git add -A` 后撤暂存、白名单本身）与「分支已领先」路径的关系，确认 N2 的缺口在 `mergeAll` 的合并决策，而不在 `harvest` 的 `git reset`。
3. 白名单误杀面：逐个比对 `.env.*` 的常见写法，确定例外只放行模板/示例/公开公钥，`.env.production`、`.env.example.local`、`id_rsa` 仍然拦截。
4. 误判面：`-unormal` 只报目录一条，必须按路径 `lstat` 展开后才判定重叠，否则「分支往未跟踪目录里新增文件」会被整体挡住。

### 改动

只动 `lib/workspace.js`、`lib/orchestrator.js`（文案）、`test/workspace.test.mjs`、`test/orchestrator.test.mjs` 与本文件；未动 `index.js`、依赖、版本号。三组改动各一个提交，可单独 revert：

**N1 缓冲（`2d1eaea`）**

- `mergeAll` 的 `readStatus` 改 `git status --porcelain -z -unormal`：整目录未跟踪时只报一条。
- 同函数的 `readIgnored` 同步改 `--ignored=matching -unormal`。`--ignored=matching` 只折叠被忽略目录，`-uall` 仍让未跟踪目录逐文件展开，是本轮用例在旧实现上暴露的第二个溢出点。
- 重叠判定改为「状态条目按路径段前缀匹配 + 目标路径 `lstat` 存在才成立」：`generated/keep.txt` 本地存在才挡，`generated/fresh.txt` 只是分支新增则放行；未跟踪路径与既有被忽略路径共用同一段前缀逻辑（`ignoredPath` 改名 `underEntry`）。
- **本修法只折叠子目录，根级平铺的超大目录仍受 8 MiB 限制**：红队复审实测把 52,000 个 160 字符名文件平铺在仓库根目录时，`git status -z -unormal` 仍输出 9,048,000 字节，`mergeAll` 全部 `skipped`。`-unormal` 折叠的是「整个未跟踪目录」，根目录本身不会被折叠，逐文件列出与文件数成正比。这类场景只能靠 `.gitignore` 或把文件收进子目录解决。
- 因此 `readStatus`（以及同样读未跟踪路径的 `readIgnored`）在撞上限时给出可操作提示：写明输出上限是多少、为什么会被撞（只折叠子目录）、两条出路（给生成目录加 `.gitignore` 规则，或把这些文件移进子目录后 resume），不再只报 `maxBuffer`。

**N2 分支里的凭据（`79da210`）**

- `mergeAll` 在算出分支 diff 后，对凭据 basename 追加一次 `git ls-tree HEAD -- <path>`：HEAD 里没有的才算「新带进主 checkout 的凭据」，命中即返回新状态 `blocked-credentials`，不合并、不释放分支与 worktree，`files` 点名命中路径。
- 只挡新增，不挡删除/修改：`.env` 已经 tracked 时其内容本来就在仓库里，挡住删除会连带挡住清理。
- `harvest` 的「分支已领先」路径扫描 `ahead.files`，detail 改说「worker 已把这些凭据提交到分支，本次 harvest 剔不掉，合并会被拒绝」；`declaredFilesIn` 跳过凭据时的措辞改为「not force-added by this harvest」，去掉与实际相反的「kept out」。
- `describeWorkspace` 为 `blocked-credentials` 单独成段：中文写明「合并会把密钥带进主 checkout」，给 `git rm --cached` 的收尾命令，不再给会直接带进密钥的 `Finish with: git merge`。
- `mergeAttention` 把这类行从普通合并指引里摘出去（不再生成 `merge --no-ff <branch>`），加一段中文说明与移除命令，`reason` 改说「分支提交了凭据文件，合并会把密钥带进目标目录」。

**N3 白名单例外（`1d18cdb`）**

- 新增 `PUBLIC_SECRET_NAMES`：`/^\.env(\..+)?\.(?:example|sample|template|dist)$/i`、`/^id_rsa\.pub$/i`，先于 `SECRET_BASENAMES` 判定。前一段允许逐环境模板（`.env.development.example`、`.env.local.template`），后缀仍必须是 `example`/`sample`/`template`/`dist`，所以 `.env.example.local` 这类「模板名再挂本地后缀」的写法继续拦截，`.env.production`、`id_rsa` 也不变。
- 抽出 `isSecretBasename()` / `secretPaths()` 两个纯函数，三处调用点统一。

### 测试

新增 6 个用例（`test/workspace.test.mjs` 5 个，`test/orchestrator.test.mjs` 1 个），rebase 到 `d4c817a` 后 1620 → 1626（前 5 条在 rebase 前是 1613 → 1618，第 6 条是红队复审后补的）：

- `a large untracked tree does not overflow the merge guard`：无 `.gitignore` 的仓库里 300 个 160 字符名未跟踪文件放进 `node_modules/`，`maxBuffer` 缩到 12 KiB（旧实现的 status 输出约 56 KB），`mergeAll` 仍 `merged`，主 checkout 拿到 worker 的改动。文件名长度压到 160 是为了不撞 Windows 路径上限；溢出是字节问题，缩小缓冲同样能证明。
- `an untracked directory only blocks the paths that really exist`：主 checkout 有未跟踪 `generated/keep.txt`，worker A 分支改同路径（内容不同）→ `skipped`、本地字节不变；worker B 分支只新增 `generated/fresh.txt` → `merged`。这一条是给前缀匹配兜「误判」的：改前改后都应通过，改坏成「整目录拦截」会失败。
- `a worker commit holding a credential file is refused instead of merged`：worker 自己提交 `.env` + `report.txt` → harvest 为 `committed` 且 detail 说「were committed by the worker」；`mergeAll` 返回 `blocked-credentials`、`files: ['.env']`、主 checkout 里 `.env` 与 `report.txt` 都没落地、分支与 worktree 仍在。
- `credential templates are committed while the real files stay out`：声明 `.env.example`、`.env.sample`、`.env.template`、`id_rsa.pub` 时四个都进提交，`.env.production` 与 `id_rsa` 仍被剔除。
- `a per-environment env template is allowed while a local override is not`（红队复审后补）：`.env.development.example` 进提交，`.env.example.local` 仍被剔除并在 detail 里点名。
- `a branch that commits credentials is refused, and the inbox says why`（orchestrator）：run 落 `partial`，收件箱 `workspace-merge` 项含「合并会把密钥带进主 checkout」与 `git -C "<worktree>" rm --cached .env`，且**不含**会直接带进密钥的 `merge --no-ff <branch>`；`reason` 说凭据。

对旧实现的失败验证：把 `lib/` 还原到 7ec5438 后跑这 6 条，5 条失败（N1 缓冲、N2 两条、N3 两条）。剩下 1 条（`only blocks the paths`）在旧实现上也通过，它防的是新逻辑「整目录拦截」的误判，不是旧缺陷的回归。

PR CI 在 rebase 前的 head 上第一次跑时，两个 windows job 都失败在同一条 N2 用例的收尾断言：`git worktree list` 在 Windows 上用正斜杠和自己的大小写打印路径，按路径子串判断不成立（ubuntu 通过）。改为断言 `branch refs/heads/<branch>` 与目录存在后，两个平台都与路径形式无关。

### 测试结果

`npm run check`（本机 Node v22.23.4，Linux，rebase 到 `d4c817a` 后）：

```
$ npm run check
> node --test --test-concurrency=2 "test/*.test.mjs"
# tests 1626
# pass 1626
# fail 0
# duration_ms 163208.10086

> node scripts/check-pack.mjs
check-pack: ok — 127 file(s) in the tarball; all 93 file(s) reachable from the entry points are shipped
退出码 0
```

数目与预期一致：`d4c817a` 基线 1620（#28 的 +7），本轮 +6 = 1626。新增用例耗时：workspace 文件 45 条合计约 12s，未引入 Windows 超时风险（fixture 300 个小文件 + 注入 `maxBuffer`，不做 42k 文件）。

环境抖动：本轮共跑 4 次全量（1 次 `npm run check` + 1 次 `node --test` + 1 次 `npm run check` + 1 次 workspace 单文件），其中 1 次出现 1 条失败且未留日志（该次只看了 tail），随后 `node --test` 与 `npm run check` 各 1626/1626 全绿，workspace 单文件 45/45。第 5 轮记录里也出现过同类的 sync 临时目录 `EAGAIN` 抖动，与本次改动无交集。

PR CI（`test.yml`，`pull_request` 事件）4 个 job：`test (ubuntu-latest, 22/24)`、`test (windows-latest, 22/24)`。合并前最终 head 的 4/4 结果见 PR #29 的 checks。真实宿主 / 真实 CLI 的端到端路径不在 CI 覆盖范围内。

### 兼容影响

1. **示例文件开始真的进仓库**：`.env.example`、`.env.development.example` 这类逐环境模板，以及 `.env.sample`、`.env.template`、`.env.dist`、`id_rsa.pub` 不再被 force-add 与 harvest 剔除，既有的「声明了也拿不到」行为消失；仓库会多出这些 tracked 文件。`.env.example.local` 这类模板名后挂本地后缀的写法仍按凭据处理。
2. **含凭据的分支从「照常合并」变成「拒绝合并 + partial」**：worker 自提交的 `.env` 不再进主 checkout，用户会看到更多 `partial`，收件箱只给移除/确认的收尾命令。已 tracked 的凭据不受影响。
3. **未跟踪目录的判定从逐文件变成「前缀 + lstat」**：结果等价，但每个 changed 路径多一次 `lstat`；大目录下 status 输出从 8.5 MB 降到十几字节。

### 回滚点

- 代码回滚：按提交单独 revert。`2d1eaea`（缓冲）→ 回到 `-uall` 与精确匹配；`79da210`（凭据）→ 去掉 `mergeAll` 的分支扫描与 `blocked-credentials` 文案，回到「照常合并」；`1d18cdb`（白名单）→ 回到「`.env*` 一律跳过」。红队复审后的三处修改在后续提交里，revert 时一并处理。
- 无数据迁移、无版本号变化、无新增运行时依赖；已产生的 `blocked-credentials` 只是 run 记录里的一个状态，revert 后旧代码把它当普通未合并行处理。

### 红队审查

结论：**无阻断，可合并**。红队实测与建议的三处已在同一分支修完：

1. **N1 边界（已写进文档与提示）**：`-unormal` 只折叠子目录，根目录平铺 52,000 个 160 字符名文件时 `git status -z -unormal` 仍输出 9,048,000 字节、`mergeAll` 全 `skipped`。本轮不改折叠策略（git 没有「把根目录折叠成一条」的开关），改为在 `readStatus` / `readIgnored` 撞上限时给出可操作提示（上限多少、为什么撞、加 `.gitignore` 或移进子目录），文档同时写明这条边界。
2. **过期信息（已改）**：文档回滚点与 PR 正文里的提交号改为 rebase 后的 `1d18cdb` / `79da210` / `2d1eaea`，测试数与基线改为 1626 / `d4c817a`。
3. **`.env.<env>.example` 误杀（已改）**：例外面放宽为 `/^\.env(\..+)?\.(?:example|sample|template|dist)$/i`，逐环境模板放行；后缀仍必须是模板词，`.env.example.local` 继续拦。新增用例覆盖两侧。

未验证：真实 DSH 宿主与真实 CLI 下的端到端行为（本轮只用真实 git 临时仓库、注入 `maxBuffer` 与 stub 收件箱）。

### 合并

squash 合并进 `main`（PR #29），合并 commit 与合并后 main 上的 CI 结果见 PR #29 的合并记录。

### 未决问题

1. **`status()` 仍用 `-uall`**：`workspaceManager().status()` 供 auto 策略判断主 checkout 是否 dirty，同一棵 42k 未跟踪树会让它返回 `ok:false`，策略把 dirty 当空、可能选 shared 执行。方向是 fail-safe（不丢数据），但会让几个 worker 写进同一个目录。要不要一起改 `-unormal`，得先确认 `dirtyHitsScope` 对「目录条目」的判定语义。
2. **`release()` 仍用 `--ignored -uall`**（沿用第 3 轮未决 N5）：大 ignored 树时溢出成 `kept-leftovers`，fail-safe 但占磁盘。
3. **README 未同步**：`README.zh.md` 第 353 行的 force-add 边界仍写「`.env*`、`*.pem`、`id_rsa*`、`.npmrc` 一律跳过」，既没有 `.env.example` / `id_rsa.pub` 的例外，也没写「分支里已提交的凭据会拒绝合并」。本轮按「只动 lib、测试与记录」的约束没有改 README，需单独一次文案 PR 同步 5 个语言版本。
4. **只查分支 tip 的 diff**：历史提交里出现又被删除的密钥不会触发拦截，也不会被清理；要清理得重写分支历史，超出本轮范围。
5. **`blocked-credentials` 没有自动清理动作**：与其它 skipped 行一样靠用户手工处理 + resume 重新评估，没有 `git filter-repo` 之类的自动化。
6. **根级平铺的超大未跟踪目录仍会撞 8 MiB**（红队复审提出，本轮只加提示与文档）：`-unormal` 只折叠子目录，52,000 个 160 字符名文件平铺在仓库根目录时 `git status -z -unormal` 仍是 9,048,000 字节，合并会一直 `skipped`（分支保留，fail-safe）。要彻底解决得改成「只读与 changed 路径相关的状态」——例如按路径分批 `git status --porcelain -- <paths>`——属于另一轮改动，需要重新评估性能与 N 次命令的取舍。
7. **`README` 的凭据例外未覆盖逐环境模板**：即使将来同步 README，也应写明 `.env.development.example` 这类模板放行、`.env.example.local` 拦截，避免用户按旧描述以为模板一律被跳过。

# 第 7 轮改动记录：mergeAll 改为按改动路径定向检查

- 分支：`sprint/round7-targeted-guard`，基线 `main` ddbef75（PR #29 合入后）
- PR：#30（`sprint/round7-targeted-guard` → `main`，未合并，等复审）
- 开始：2026-12-15T06:34:07+08:00
- 结束：2026-12-15T07:32:49+08:00（代码、测试与文档；红队建议的三处修复与两条用例同在本轮完成）

### 起点问题

红队实测（可采信），第 6 轮「未决问题」第 1、6 条的直接后果：

1. **根级平铺的未跟踪目录仍撑爆守卫**：`readStatus` 用 `git status --porcelain -z -unormal`。`-unormal` 折叠的是「整个未跟踪子目录」，仓库根目录不会被折叠：52,000 个 160 字符名文件平铺在根目录时输出 9,048,000 字节，超过 8 MiB，`mergeAll` 里每个 worker 都变成空报错的 `skipped`，run 永久 `partial`。
2. **`readIgnored` 折叠了子目录，但仍是全量读**：`--ignored=matching -unormal` 遇到同一棵树同样要列出每条未跟踪路径，只是溢出点比 `-uall` 靠后。
3. **`status()`（auto 策略）仍 `-uall`**：大未跟踪树让它在 8 MiB 处失败返回 `ok:false`，orchestrator 把「读不到」当成「没有本地改动」，于是选 shared（不隔离），几个 worker 写进同一个 checkout。

### 本轮并行只读分析项

1. 守卫读路径盘点：`mergeAll` 的 `readStatus`、`readIgnored`，`release()` 的 `uncommittedLeftovers`（`--ignored -uall`），`status()`（`-uall`）。只有前两条能影响合并结论；后两条是 fail-safe 或策略判断，语义不同，不能一起改。
2. tracked 语义盘点：旧守卫只把 **`git status` 里出现的** 改动路径纳入重叠，所以「tracked 且干净」本来就走 `git merge`，「tracked 且有本地改动」才是 `skipped`。定向检查必须保留后者，否则既丢测试，也丢 `git stash push -u --all` 这条可执行提示。
3. `git check-ignore` 语义：`0` = 被忽略、`1` = 没有规则命中、其它 = 真失败；被忽略目录下的文件也会被判定为 ignored，所以 `dist/out.txt` 不需要读目录本身。
4. 参数长度：`ls-files` / `diff` 一次传全部分支改动路径，在 Windows 32K 命令行上限下不可靠；按 100 条分批，单批输出也只与这批路径有关。

### 改动

只动 `lib/workspace.js`、`lib/orchestrator.js`、`test/workspace.test.mjs`、`test/orchestrator.test.mjs`、`README.zh.md` 与本文件；未动 `index.js`、依赖、版本号与发布白名单。

**1. `mergeAll` 不再读全量 status（`lib/workspace.js`）**

- 删掉 `mergeAll` 内的 `readStatus`、`readIgnored`、`underEntry`。守卫换成 `localOverlaps(keys, branch)`，只看 `changedPaths` 给出的路径：
  - `lstat` 磁盘上没有这个路径 → 没有可覆盖的内容，交给 `git merge` 创建（或由它报错）；
  - `lstat` 存在且 `git ls-files -z -- <paths>` 说它 tracked → 交给 `git merge` 的合并与冲突检测；
  - 存在但未跟踪（含被 `.gitignore` 忽略）→ `git check-ignore -q` 区分并记录 ignored，再按字节判定：与分支同内容 → 备份后删除、由 merge 重建；不同内容 → `skipped`，分支与 worktree 保留。
- 本地改动优先于合并：`git diff --name-only -z HEAD -- <paths>`（工作区，含删除）**加** `git diff --name-only -z --cached HEAD -- <paths>`（index）取并集，命中即 `skipped`。红队建议 1：只读工作区会漏掉「暂存了删除」「暂存后又改回原样」，把原本 `skipped` + 可执行提示退化成 `failed` + 原始 stderr（实测 `git rm` 后旧实现确实走成 `failed`）。
- 红队建议 2：`lstat` 结果是符号链接的路径一律 `unsafe`，即使字节相同也不进 `removable`——备份用 `readFile`、回写用 `writeFile`，跟随链接会把符号链接变成普通文件。
- 红队建议 3：删除「同内容副本」的循环加 try/catch，失败时把已删掉的文件按备份回写、这条分支按 `skipped` 处理，不留下被删一半的 checkout。
- `git check-ignore` 退出码不是 `0`/`1` 时整条分支 `skipped` 并说明原因，不猜。
- `overflowHint` 提到模块级 `outputCapHint(result, maxBuffer)`；manager 内新增 `readStatus(cwd, flags, label)`，`uncommittedLeftovers` 复用它（仍是 `--ignored -uall`，fail-safe 不变）。
- `status()` 改 `-unormal`：未跟踪目录折叠成一条，`dirtyHitsScope` 的路径段前缀比较仍能命中该目录下声明的交付物；读不到时返回带 `outputCapHint` 的 `reason`。

**2. auto 策略：读不到主 checkout 时隔离（`lib/orchestrator.js`）**

- `safe` 条件加上 `status.ok`：读不到不再等价于「没有本地改动」。此时按「无法确认干净」处理，给每个 worker 建 worktree，并把 `status.reason` 写进 `workspace.reasons`。

**3. 文档（`README.zh.md`）**

- 「合并前的同名文件守卫」按定向检查重写（lstat / ls-files / `git diff HEAD` / check-ignore 各自负责什么，为什么不再读全量 status），保留 `-z` 与 `--ignored` 相关的历史说明。
- 隔离一节新增「auto 策略：读不到主 checkout 时选择隔离，而不是共享」，写明 `-unormal` 的折叠效果与失败时的保守方向。

### 测试

新增 7 个用例（`test/workspace.test.mjs` 6 个、`test/orchestrator.test.mjs` 1 个），并改写 1 个旧用例，1626 → 1633：

- `a flat root of untracked files does not overflow the merge guard`：300 个 160 字符名文件平铺在仓库根目录，`maxBuffer` 缩到 12 KiB（旧实现的 status 输出约 55 KB），worker 改 `notes.txt` 后 `mergeAll` 仍 `merged`，主 checkout 拿到改动。
- `a flat untracked root still holds back a branch that overwrites one of its files`：同一棵平铺树（这个用例的文件名压到 80 字符，因为同名文件还要放进 worker 的 worktree，叠加临时目录、池路径与 run id 后会撞 Windows 的 `MAX_PATH`；80 × 300 仍有约 26 KB，是缩小后上限的两倍），分支改写的同名未跟踪文件内容不同 → `skipped`、`files` 点名该路径、本地字节不变。这条防的是「定向检查退化成什么都不检查」。
- `status collapses an untracked directory instead of failing on its size`：300 个长名文件放在 `node_modules/`，12 KiB 缓冲下 `status()` 仍 `ok:true`，条目只有 `node_modules/` 一条。
- `an unreadable checkout still says what the output cap means`：注入 status 溢出，`status()` 返回 `ok:false`，`reason` 里保留输出上限、只折叠子目录、`.gitignore` / 移进子目录两条出路。
- `a git failure with empty stderr still reports its own message`（改写）：溢出注入点从 `status --ignored=matching`（mergeAll 已不再调用）改到 `ls-files`，断言 `skipped`、错误原文可见、分支与 worktree 都保留。
- `auto isolates when the main checkout cannot be read instead of sharing it`（orchestrator）：`status()` 返回 `ok:false`、计划里两个交付物不相交 → `workspace.mode` 是 `git-worktree`、两个 worker 各拿一份 checkout、`reasons` 里带读取失败原因。旧实现走 shared。
- `a file staged for deletion holds the branch back instead of failing the merge`（红队建议 1）：主 checkout 里 `git rm notes.txt` 后既没有文件也没有工作区差异，`git diff HEAD` 单独看不到 → 断言 `skipped`、`files: ['notes.txt']`、提示里是 `git stash push -u --all` 而**不含** `fatal:|error:`，删除仍保持暂存、worker 分支原文未动。
- `an untracked symlink is never treated as run-owned output`（红队建议 2）：主 checkout 的 `link.txt` 是符号链接、字节与分支文件相同 → `skipped`，合并后它仍是符号链接（没被替换成普通文件）。Windows 上创建文件符号链接需要特权，用例按平台 skip。

失败验证：新用例先在旧实现（`ddbef75` 的 `lib/`）上跑，7 条按名字筛出的用例里 6 条失败（根级平铺两条、status 折叠、status 提示、改写后的 ls-files 一条、orchestrator 一条），唯一通过的是同名字筛到的无关用例。实现完成后再做一次抽验：把 `localOverlaps` 临时改回先读一次全量 `git status --porcelain -z -unormal` 并在失败时 skip，两条根级平铺用例立即失败，改回定向检查后重新通过。红队建议的两条新用例也在本轮修复前的 head（`80f167d`）上验证过：暂存删除那条是 `failed`（原始 stderr），符号链接那条是 `merged`（被当成同内容的 run 产物），修复后分别变成 `skipped`。

PR CI 第一次跑（`ca65f8a` 的父提交）时，两个 windows job 都失败在「Run tests again」这一步，同一条用例：`git add -A` 报 `open("rrrr…-00000.log"): Filename too long`。原因是用例把 160 字符名文件写进了 worker 的 worktree，而 worktree 路径本身已经带了临时目录、`.superagent/worktrees` 和 run id，叠加后超过 260 字符。把这个用例的文件名压到 80 字符（溢出仍是字节问题，300 × 86 字符约 26 KB）后，本机复跑与重新抽验都通过。ubuntu job 在同一提交上是通过的。

`npm run check`（本机 Node v22.23.4，Linux）：

```
$ npm run check
# tests 1633
# pass 1633
# fail 0
# duration_ms 177465.383449

> node scripts/check-pack.mjs
check-pack: ok — 127 file(s) in the tarball; all 93 file(s) reachable from the entry points are shipped
退出码 0
```

数目与预期一致：`ddbef75` 基线 1626（#29 的 +6），本轮 +7（含红队建议补的 2 条）= 1633；发布白名单不变，仍是 127 个文件。

PR CI（`test.yml`，`pull_request` 事件）4 个 job：`test (ubuntu-latest, 22/24)`、`test (windows-latest, 22/24)`。红队建议修复前的 head `5ebf9e7` 上 4/4 通过；修复后重跑的结果见 PR #30 的 checks。真实宿主 / 真实 CLI 的端到端路径不在 CI 覆盖范围内。

### 兼容影响

1. **根级平铺的超大未跟踪树不再让合并 `skipped`**：合并的读取量从「整棵 checkout」变成「分支改动路径数」，与未跟踪文件数无关。
2. **本地改动（工作区或 index）一律 `skipped`，提示不变**：`git diff HEAD` 加 `git diff --cached HEAD` 的并集覆盖编辑、暂存后改回、暂存删除；红队建议 1 之前，暂存删除会走成 `failed` + 原始 stderr。
3. **tracked 但本地已删除（未提交或已暂存）仍挡合并**：磁盘上没有文件、但两路 diff 里出现该路径 → `skipped`，与第 6 轮之前的状态一致；本轮中途曾放宽成「交给 merge 重建」，按红队建议收回。
4. **未跟踪的符号链接不再被当作 run 产物**：字节相同也 `skipped`，因为 `readFile` / `writeFile` 的备份回写会把符号链接变成普通文件。代价是这类同名链接要用户自己移走。
5. **`status()` 改 `-unormal`**：未跟踪目录折叠成一条并参与路径段前缀比较，一个未跟踪目录里只要包含计划声明的交付物路径就会被判为脏（更保守，会多建 worktree，不会少建）；读不到时改为隔离。
6. **每个合并多 3~5 次 git 调用**（`ls-files`、两路 `diff HEAD`，以及每条未跟踪同名路径的 `check-ignore`），`lstat` 是纯文件系统调用；输出都只与改动路径有关。

### 风险

- **`lstat` / `check-ignore` / 备份与 merge 之间的时窗**：比较字节之后、`git merge` 之前，用户仍可能改写该文件。窗口与旧的「status → lstat → hash-object」同量级，且没有加锁；缓解是备份原字节，merge 失败时回写，删除失败时也回写（红队建议 3）。ignored 文件是这个窗口里最危险的一类，因为 git 覆盖它不会报错。
- **时窗内的符号链接**：`lstat` 判定为普通文件之后、删除之前若被换成符号链接，备份的字节仍来自 `readFile`（会跟随链接）。窗口极窄，且只影响这一个路径；红队建议 2 已挡住「一开始就是符号链接」的常规情况，没有引入 `O_NOFOLLOW` 之类的额外机制。
- **Windows**：符号链接需要特权，`lstat` 对 symlink/junction 的判断沿用既有结论，符号链接用例在 Windows 上按平台 skip；`check-ignore` 只取退出码，不解析输出，避免大小写与引号差异；所有路径以 `--` 分隔并按 100 条分批，避开 32K 命令行上限。
- **两路 `git diff` 依赖 HEAD 存在**：`probe()` 已要求仓库至少有一次提交，无 HEAD 时不会走到守卫。
- **未验证**：真实 DSH 宿主与真实 claude/codex/opencode CLI 的端到端路径不在本轮覆盖范围内，仍只有真实 git 临时仓库 + 注入 `maxBuffer` / `exec`。

### 回滚点

- 按提交单独 revert：守卫定向检查、暂存态/符号链接/删除保护、auto 隔离判断、文档。回滚守卫后回到「`mergeAll` 读全量 `git status -z -unormal` + `--ignored=matching`」的行为，根级平铺场景会重新变成全量 `skipped`（fail-safe，不丢数据）。
- 无数据迁移、无版本号变化、无新增运行时依赖、无目录或发布白名单变化。已落盘的 run 记录里状态字段不变，旧代码把新记录当普通 `skipped` / `git-worktree` 处理。

### 红队审查

结论：**可合并，无阻断**。红队确认 `ddbef75` 上 `tracked` 的本地删除不会造成数据丢失（文件仍在分支/HEAD 里，最坏是 `failed` + 可读的 stderr），因此原「兼容影响第 3 条」不构成阻断。三条建议已在本轮同分支内处理完：

1. **暂存态漏检（中，已修）**：`git diff --name-only HEAD` 只看工作区对 HEAD，漏掉「index 有改动但工作区等于 HEAD」与已暂存删除，把原本 `skipped` + 可执行建议退化成 `failed` + 原始 stderr。修法是对同一批路径再加 `git diff --name-only --cached HEAD` 取并集（等价于有界的 `git status --porcelain -z -- <paths>`，但不引入目录折叠的解析差异）。用例 `a file staged for deletion holds the branch back instead of failing the merge`：修复前是 `failed`，修复后是 `skipped` 且提示里是 `git stash push -u --all`、不含 `fatal:|error:`。
2. **符号链接备份（低，已修）**：`sameBlob` 用 `hash-object` 会跟随链接，而备份用 `readFile`、回写用 `writeFile`，merge 失败时未跟踪的符号链接会变成普通文件。修法是 `removable` 只收普通文件：`lstat` 判定为符号链接的路径一律 `unsafe`，不进备份/删除流程。用例 `an untracked symlink is never treated as run-owned output`（Windows 按平台 skip）：修复前是 `merged`（链接被替换），修复后是 `skipped` 且链接原样保留。
3. **`fsp.rm` 无保护（低，已修）**：删除「同内容副本」的循环加了 try/catch，失败时把已删掉的文件按备份回写、这条分支按 `skipped` 处理，不再留下被删一半的 checkout。这条没有单测（要伪造文件系统删除失败需要注入 `fs`，超出本轮改动面），逻辑在 `mergeAll` 里由人工复核覆盖。

### 未决问题

1. **`release()` 仍用 `--ignored -uall`**（沿用第 3 轮未决 N5、第 6 轮未决 2）：大 ignored 树或大未跟踪树时溢出成 `kept-leftovers`，fail-safe 但占磁盘。方向是按 `declared` 路径定向判断，需先确认「释放时不能漏掉只在 worktree 里的文件」这条不变量。
2. **根级平铺仍然影响 `status()` 本身**：auto 策略那次读取仍是全量 `-unormal`，52,000 个根级文件依旧会溢出；本轮只把后果从「共享目录」改成「隔离」，读大小本身没变。
3. **删除保护失败没有单测**：红队建议 3 的 `fsp.rm` 失败分支只做了人工复核；要覆盖得给 `createWorkspaceManager` 注入 `fs`，属于测试基建改动。
4. **只查分支 tip 的 diff**（沿用第 6 轮未决 4）：历史提交里出现又删除的密钥不会触发拦截。
5. **其它语言 README 未同步**：本轮只改 `README.zh.md`，`README.md` / `README.en.md` / `README.es.md` / `README.ja.md` / `README.ko.md` 的守卫与 auto 段落仍是旧描述。

## 冲刺总结（第 1–8 轮）

### 有效工时

约 8 小时（按各轮实际动手与返工计，不含等待 CI / 审查）。

### 已完成项

| 轮次 | PR | 合并 commit | 内容 | 测试数 |
| --- | --- | --- | --- | --- |
| 1 | #23 | `5ce7c4d` | 发布工作流加版本校验与 dry-run 门禁 | 1565 → 1571 |
| 2 | #24 | `b5aca3d` | 入站飞书通道的身份边界（actors / chatTypes / allowWrite） | 1571 → 1580 |
| 3 | #26 | `c42cd0a` | worktree 保留被 git 忽略的声明产物 | 1580 → 1610 |
| 4 | #27 | `7ec5438` | 市场客户端按 includePrerelease 语义判定引擎范围 | 1610 → 1613 |
| 5 | #28 | `d4c817a` | phase-admission 补齐未覆盖路径，修 `withState` 空转写盘 | 1613 → 1620 |
| 6 | #29 | `ddbef75` | 关闭 worktree 守卫的缓冲、分支凭据、白名单残留 | 1620 → 1626 |
| 7 | #30 | `ccef2d1` | `mergeAll` 只检查分支改动路径，根级平铺树不再全量 `skipped` | 1626 → 1633 |
| 8 | #31（未合并，等复审） | 未合并 | `test/browser.test.mjs`：CDP 失败路径与未执行分支 | 1633 → 1669 |

第 8 轮指标：

- 分支 `sprint/round8-browser-failures`，基线 `main` `ccef2d1`；只新增 `test/browser.test.mjs` 与本段记录，未改实现、`index.js`、依赖、版本号与 `package.json` 的 `files`。
- `node --test test/browser.test.mjs`：36/36 通过，约 1.3s；`npm run check`：1669/1669，`check-pack: ok — 127 file(s)`。
- 覆盖率（Node 内置 reporter，`browser.test.mjs` + `runtime-control.test.mjs` 同跑）：`lib/browser.js` 行 100%、函数 58/58、分支 92.74%。单独跑 `browser.test.mjs` 时只剩 `classifyHumanGate` 未执行，它由 `runtime-control.test.mjs` 覆盖。
- 抽验两条：把 `readActivePort` 的 `child.exitCode` 判断改成永假后，exit-code 用例失败；把 `send` 的超时文案改成 `took too long` 后，超时用例失败；两处都已恢复并复跑通过。超时类用例另用 `within()` 竞速一个更长的守卫定时器，删掉超时判断时是 1s 内明确失败，而不是把测试挂住。
- 环境口径：`1669` 全绿依赖临时目录 `rmdir` 不撞 `EAGAIN`。文档里历次出现的 `EAGAIN`（第 5、6 轮）都是临时目录同步抖动导致的环境问题，不是断言失败，重跑即恢复。

### 未做项及原因

1. **PR #25（文档一致性）未合并**：任务基础设施失败，改动没进 `main`；`README` 的安装指向、宿主范围与站点窄屏内容仍待重做。
2. **发布 dry-run 未验证**：令牌缺 `Actions: write`，只能验证到工作流的版本校验与 `--dry-run` 命令本身，真实发布演练没跑。
3. **N1 根级平铺只提示未彻底消除**：git 没有把仓库根目录折叠成一条未跟踪条目的开关，彻底解决要改成按 changed 路径分批读取（第 6、7 轮都记录了）。
4. **`release()` 仍用 `--ignored -uall`**：大 ignored 树会溢出成 `kept-leftovers`，fail-safe 但占磁盘。
5. **README 其他语言未同步**：第 6、7 轮只改 `README.zh.md`，其余 5 个语言版本仍是旧描述。
6. **真实宿主 / CLI 端到端未验证**：`npm test` 只有替身与临时仓库，DSH 宿主、claude/codex/opencode 的真实路径靠 `acceptance:*` 手工跑，不在 CI 内。

### 剩余风险

- **Windows 覆盖缺口**：6 条真实子进程用例（exit code、启动超时、`openBrowser`、默认 profile、创建 tab 失败、close 失败）用 POSIX shell 脚本做假浏览器，Windows 上全部 skip；CI 的 windows job 只覆盖 fake `fetch` / `WebSocket` 路径。exit-code 用例在 Windows 无法断言「code 1」，因为脚本方案依赖 `/bin/sh`。
- **分支覆盖 92.74%**：stderr 截断、`DevToolsActivePort` 内容格式异常、socket 二次报错等防御分支没有单独用例。
- **守卫的时窗与历史 diff**：字节比较与 `git merge` 之间没有加锁，只查分支 tip 的 diff，删除保护失败无单测（第 6、7 轮未决）。
- **浏览器 / 桌面工具只在协议替身上验证**：没有驱动真实 Chromium 做截图与点击冒烟。

### 下一阶段建议

1. **N1 根级缓冲**：`mergeAll` 与 `status()` 改成按 changed 路径分批读取，不再全量 `git status`。
2. **时间线字段补全**：给 run 与子任务补开始、结束、重试时间，报告与看板直接消费。
3. **文档 PR 重跑**：把 #25 的内容重做一次，5 个语言版本一起同步。
4. **dry-run 补验**：补 `Actions: write` 权限后跑一次发布 dry-run，确认 tag 演练链路。
5. **浏览器 / 桌面工具覆盖**：补真实 Chromium 冒烟（不进 `npm test`），并覆盖 `PageSession` 的失败重试路径。

