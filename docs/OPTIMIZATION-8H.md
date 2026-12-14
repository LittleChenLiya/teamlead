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
