# 对照基准（benchmark-parity）

状态：**stub**。`npm run benchmark:parity` 现在只证明 harness 和判分逻辑可用，**不是**对照；
它输出的分数两侧来自同一套确定性桩，不得引用为实测结果，也不得写进发布说明。

真实对照要两侧各接一个真实 runner（普通单会话 vs teamlead），需要已登录的 agent CLI 与模型额度，
所以不进 CI。CI 里跑的是 `test/benchmark-parity.test.mjs`：用假 runner 验证判分与门禁逻辑，
以及 stub harness 能跑完 8 个 case。

## 怎么跑

```bash
npm run benchmark:parity        # stub harness：8 个确定性 case，两侧同一套桩，成功退出 0
node scripts/benchmark-parity.mjs --config bench.json --out result.json
```

`npm run benchmark:parity` 固定带 `--stub`；不要给它追加 `--config`，那种组合会被拒绝（退出码 2），
真实对照请直接用上面的 `node scripts/benchmark-parity.mjs` 命令。

`--config` 指向一份 JSON，至少要给出两个 runner：

```json
{
  "runners": {
    "baseline": { "command": "<可执行文件>", "args": [] },
    "superagent": { "command": "<可执行文件>", "args": [] }
  }
}
```

runner 协议：stdin 收一行 JSON `{"prompt":"…","caseId":"…","workdir":"…"}`；多工作区 case 额外带
`workspaceId`，重试 case 额外带 `attempt` 与 `maxAttempts`。stdout 的最后一行必须是 JSON 对象，
至少含 `status`，可选 `output`、`durationMs`、`usage`、`limitations`。

runner 退出码非 0 会**中止整轮**：已经跑完的 case 不会输出，stdout 没有 JSON，命令以退出码 1 结束。
要逐 case 容错，请在 runner 内部捕获错误并返回带 `status` 的结果，不要靠退出码表达「这个 case 失败」。

runner 必须是**可直接 spawn 的可执行文件**：harness 用 `spawn(command, args)` 启动，不经过 shell。
Windows 上 npm 生成的 `.cmd` 垫片即使写绝对路径也不能直接 spawn（`EINVAL`），要么写成
`cmd /c <垫片路径>`，要么改用一个 `.js` runner 交给 `node` 启动。（仓库里 `lib/doctor.js` 对 npm
`.cmd` 也是这么绕的。）

两种模式都不在 CI 里跑真实对比。用法与配置问题一律退出码 2 并打印原因，不会抛出堆栈：
直接执行脚本时不带 `--stub` 也没有配好 `runners`、`--config` 指向的文件读不到或缺值、
`--config` 里没有 `runners`、`--out` 指向的路径写不进去、以及 `--stub` 与配置里的 runners
同时出现（哪怕只配了一个 runner，也会拒绝执行，而不是静默丢掉真实 runner）。

## 判定规则

- 任一 case：superagent 得分低于 baseline，或 baseline 成功而 superagent 没成功 → 违例。
- 汇总：superagent 成功数少于 baseline，或总分低于 baseline → 违例。
- 有违例时退出码 1；runner 中途失败也是退出码 1，但没有 JSON 结果。

耗时与成本只记录，不判失败（有测试固定这个行为）。理由：这台机器上的耗时含模型排队，
把它当门禁会产生假红灯。

## 覆盖什么

8 个确定性 case，每个 case 都有可机读的检查项：

| case | 检查什么 |
| --- | --- |
| `simple-qa` | 一句话问答的回复里含关键结论 |
| `file-edit` | 在工作区写出非空文件 |
| `multi-task` | 多任务汇总的回复内容 |
| `browser-capability-degradation` | 浏览器不可用时状态是 `degraded` 且带 `limitations`，不是 `skipped` |
| `approval-denial-retry` | 第一次审批被拒后重试，最终状态必须 `completed`，且两轮状态都被记录 |
| `workspace-isolation` | 两个工作区各自产出自己的文件，且互相看不到对方的文件 |
| `artifact-content` | 产物内容逐字节匹配，不只是「文件存在」 |
| `child-provider-fallback` | 子提供器失败后必须选中并报告本地回退 |

## 结果表模板（数字待实测）

真实对照跑完后按下表填写；未跑过的格子保留「待实测」，不要用 stub 的数字填空。

### 汇总

| 指标 | 基线（普通单会话） | teamlead | 差值 | 是否达门禁 |
| --- | --- | --- | --- | --- |
| 成功 case 数（共 8） | 待实测 | 待实测 | 待实测 | 待实测 |
| 总分（每 case 1 分） | 待实测 | 待实测 | 待实测 | 待实测 |
| 总耗时（ms） | 待实测 | 待实测 | 待实测 | 只记录 |
| 总 token | 待实测 | 待实测 | 待实测 | 只记录 |
| 总成本 | 待实测 | 待实测 | 待实测 | 只记录 |

### 逐 case

| case | 基线状态 | 基线得分 | teamlead 状态 | teamlead 得分 | teamlead 耗时（ms） | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| `simple-qa` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `file-edit` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `multi-task` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `browser-capability-degradation` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `approval-denial-retry` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `workspace-isolation` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `artifact-content` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |
| `child-provider-fallback` | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 | 待实测 |

填写规范：数字来自 `--out` 写出的 JSON（`summary.baseline` / `summary.superagent` 与逐 case 行），
不手抄屏幕输出；同一份表要写清跑的是哪个版本、哪个后端与模型，否则下一个人无法复现。

## 怎么解读输出

- `stub: true` 表示这是 stub harness，分数没有比较意义；只有 `--config` 给了真实 runner 时才是 `false`。
- `ok` 是门禁结论，`violations` 列出每条违例的人话原因；`ok: false` 对应退出码 1。
- `summary.baseline` / `summary.superagent` 各有 `successes`、`score`（各 case 得分之和，满分 8）、
  `durationMs`、`usage`。
- 退出码：`0` 通过；`1` 有违例或 runner 中途失败（此时没有 JSON）；`2` 用法/配置问题
  （没配 runner、配置读不到或缺值、`--out` 写不进、`--stub` 与真实 runner 同时出现），不是回归。

## 没覆盖什么

- 真实模型质量：两侧的桩都是固定输出，判分只能证明检查项会生效。
- 真实后端的登录、限流、配额与计费：`acceptance:host-mcp` 只有 `list` / `run` 模式需要登录
  （`--mode setup` 不需要），`acceptance:real-prompt` 需要真实后端；三条 acceptance 都不进 CI。
- DSH 宿主里的插件 run 与前端界面：`npm run test:host-integration` 的 7 个文件都在 `test/*.test.mjs`
  通配内，已经在 `npm test` 和 CI 里跑、不需要登录；它覆盖的是配置与协议层，真实宿主里的 run 仍需
  `acceptance:host-mcp`。
- 统计显著性：8 个 case、单次运行，只能看方向，不能当性能结论。
