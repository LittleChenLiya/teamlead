# run 20261214T231853-687a 时间线

- 目标：验证 run 文件能否重放出完整时间线
- 状态：partial
- 墙钟：4.24s；activeMs 4.24s
- token：1560（8 次模型调用）；成本：未定价
- 事件：18 个有时间戳，6 个只有记录顺序

| 时间 | 偏移 | 事件 | 角色 | 耗时 | token | 成本 | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 23:18:53.373 | +0.00s | run.created | user |  |  |  | 目标：验证 run 文件能否重放出完整时间线 |
| 23:18:53.377 | +0.00s | planner.attempt.1 | planner | 0.52s | 195 |  | 结果 planned，1 次模型调用，195 tokens（时间含推算） |
| 23:18:53.901 | +0.53s | milestone.plan_ready | orchestrator |  |  |  |  |
| 23:18:53.943 | +0.57s | capability.preflight | orchestrator |  |  |  | 状态 no-requirements，被阻塞步骤 0 |
| 23:18:53.943 | +0.57s | milestone.running | orchestrator |  |  |  |  |
| 23:18:53.945 | +0.57s | subtask.start w1 | worker w1 |  |  |  | 写共享文件 A |
| 23:18:53.945 | +0.57s | subtask.start w2 | worker w2 |  |  |  | 写共享文件 B |
| 23:18:53.945 | +0.57s | subtask.start w3 | worker w3 |  |  |  | 必定失败的步骤（时间含推算） |
| 23:18:53.945 | +0.57s | subtask.start w5 | worker w5 |  |  |  | 重试后成功（时间含推算） |
| 23:18:54.533 | +1.16s | attention.opened | system |  |  |  | 首个审批卡记录时间；共 2 条（逐条时间未记录） |
| 23:18:54.534 | +1.16s | subtask.end w1 | worker w1 | 0.59s | 195 | 未定价 | 状态 completed |
| 23:18:54.603 | +1.23s | subtask.end w2 | worker w2 | 0.66s | 195 | 未定价 | 状态 completed |
| 23:18:56.220 | +2.85s | subtask.end w3 | worker w3 | 2.27s | 195 | 未定价 | 状态 failed，共 2 次尝试（逐次时间未单独记录），错误 deliberate failure: this step never succeeds in the sample run（时间含推算） |
| 23:18:56.287 | +2.91s | subtask.end w5 | worker w5 | 2.34s | 195 | 未定价 | 状态 completed，共 2 次尝试（逐次时间未单独记录）（时间含推算） |
| 23:18:56.364 | +2.99s | milestone.aggregating | orchestrator |  |  |  |  |
| 23:18:57.608 | +4.24s | run.settled | orchestrator |  |  |  | 状态 partial，报告已生成 |
| 23:18:57.610 | +4.24s | artifact.recorded | system |  |  |  | report /tmp/tl-timeline-5gGyCe/state/reports/20261214T231…（39 字节） |
| 23:18:57.613 | +4.24s | milestone.settled | orchestrator |  |  |  |  |

## 没有时间戳的事件（只能按记录顺序排列）

| # | 事件 | 角色 | 说明 |
| --- | --- | --- | --- |
| 1 | subtask.skipped w4 | worker w4 | not started because w3 failed |
| 2 | attention.request q1 | subtask-1 | shared.txt 的最终内容应该以哪一版为准？ |
| 3 | attention.request q2 | aggregator | shared.txt 的最终内容应该以哪一版为准？ |
| 4 | workspace.merge #1 | merge superagent/20261214T231853-687a-w1 | 步骤 1 → merged |
| 5 | workspace.merge #2 | merge superagent/20261214T231853-687a-w2 | 步骤 2 → conflict，文件 shared.txt |
| 6 | workspace.merge #3 | merge superagent/20261214T231853-687a-w3 | 步骤 3 → unmerged |

## 备注

- 子任务重试只记 attempts 次数，没有逐次起止；planner 相反，steps.planner.attempts 有逐次 startedAt/ms。

## 字段缺口

| 需要补的字段 | 受影响事件 | 建议 |
| --- | --- | --- |
| subtask.skippedAt（跳过时 startedAt 与 finishedAt 都是 null） | subtask.skipped w4 | 写入时顺手加一个 ISO 时间戳，不改结构 |
| attention.items[].at（现在只有 attention.at，记录的是第一张卡的时间） | attention.request q1、attention.request q2 | 写入时顺手加一个 ISO 时间戳，不改结构 |
| workspace.merges[].at（现在只有数组顺序） | workspace.merge #1、workspace.merge #2、workspace.merge #3 | 写入时顺手加一个 ISO 时间戳，不改结构 |

## 校验

- 通过 · 执行主链时间戳覆盖：16/17 个主链事件有时间戳（94.1%）：run 起止、milestone、planner 尝试、每个子任务起止
- 未通过 · 全部事件时间戳覆盖：18/24 个事件有时间戳（75.0%）；缺口集中在审批卡、合并结果和跳过的子任务
- 通过 · 时间顺序：所有事件落在 [createdAt, finishedAt] 内；2 组事件落在同一毫秒（顺序只能靠数组/规则判定）
- 通过 · 记录自身顺序：milestone 数组单调递增；planner 尝试单调递增；子任务时长非负；2 个事件晚于 finishedAt（artifact.recorded, milestone.settled），finishedAt 不是最后一条写入
- 通过 · 耗时加总：子任务跨度之和 5.86s，去重后覆盖 2.34s，run 墙钟 4.24s（activeMs 4.24s）；并行节省 45%
- 通过 · 成本加总：子任务成本之和 0.0000 ≤ run 成本 0.0000 （差额是规划/汇总调用）；usageByChild 明细之和 1560 = run 记录 1560；定价完整性 不完整（未定价：all models）
- 未通过 · 逐步骤用量归因：subtask.usage 之和 780 vs run 记录 1560；重试过的步骤只保留最后一次尝试的用量（w3, w5），早先尝试的用量只能在 usageByChild 里按 childId 前缀找到，没有尝试序号
- 未通过 · 重试可分辨：重试步骤 w3, w5 只有 attempts 计数，没有逐次起止；planner 走的是 steps.planner.attempts，反而有逐次 startedAt/ms
- 通过 · 关键事件齐备：重试 2 个（w3 ×2, w5 ×2），跳过 1 个（w4），合并结果 3 条（merged, conflict, unmerged）
- 未通过 · 合并结果时间：3 条合并结果只有数组顺序，没有时间戳；冲突/未合并 2 条

判定：6/10 项通过，存在缺口
