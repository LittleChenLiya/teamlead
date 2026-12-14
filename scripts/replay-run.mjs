#!/usr/bin/env node
/**
 * Replay one durable run record as a timeline.
 *
 * Reads `runs/<id>.json` and prints a Markdown timeline of everything the
 * record can place in time: planning, each worker's start and end, retries,
 * skips, attention cards, merges, cost and wall clock. It reads the record
 * only; nothing is written and no schema is changed.
 *
 * `--check` also asserts the assumptions a productised timeline would rest on:
 * timestamps parse and stay in order, durations add up to roughly the run's
 * wall clock, usage and cost are consistent, and the sample really contains a
 * retry, a skip and a merge.
 *
 * Usage:
 *   node scripts/replay-run.mjs <runs/<id>.json> [--check] [--json]
 */
import { readFile } from 'node:fs/promises'

const argv = process.argv.slice(2)
const file = argv.find(arg => !arg.startsWith('--'))
const wantJson = argv.includes('--json')
const wantCheck = argv.includes('--check')

if (!file) {
  console.error('用法: node scripts/replay-run.mjs <runs/<id>.json> [--check] [--json]')
  process.exit(2)
}

let run
try {
  run = JSON.parse(await readFile(file, 'utf8'))
} catch (error) {
  console.error(`读不了 run 文件 ${file}: ${error?.message ?? error}`)
  process.exit(2)
}
if (!run || typeof run !== 'object' || !run.id || !Array.isArray(run.subtasks)) {
  console.error(`${file} 不像一份 run 记录（缺少 id 或 subtasks）`)
  process.exit(2)
}

const parse = value => {
  const ms = Date.parse(value ?? '')
  return Number.isFinite(ms) ? ms : null
}

const iso = run.createdAt ?? run.startedAt
const t0 = parse(iso)
if (t0 === null) {
  console.error('这份 run 没有可解析的 createdAt/startedAt，无法排时间线')
  process.exit(2)
}

/**
 * @type {{ at: number, kind: 'core' | 'extended', role: string, event: string, detail: string, durationMs: number | null, tokens: number | null, costMicros: number | null, derived: boolean }[]}
 */
const events = []
/** Events the record cannot place in time, kept in record order. */
const undated = []
const notes = []

function at(atMs, role, event, detail, extra = {}) {
  events.push({
    at: atMs,
    kind: extra.kind ?? 'core',
    role,
    event,
    detail,
    durationMs: extra.durationMs ?? null,
    tokens: extra.tokens ?? null,
    costMicros: extra.costMicros ?? null,
    costLabel: extra.costLabel ?? null,
    derived: extra.derived === true,
  })
}

const money = cost => {
  if (!cost) return null
  if (Number.isFinite(cost.totalMicros) && cost.totalMicros > 0) return `${cost.currency ?? 'USD'} ${(cost.totalMicros / 1e6).toFixed(4)}`
  if (cost.complete === false) return '未定价'
  return `${cost.currency ?? 'USD'} ${((cost.totalMicros ?? Math.round((cost.total ?? 0) * 1e6)) / 1e6).toFixed(4)}`
}
const tokensOf = usage => (Number.isFinite(usage?.totalTokens) ? usage.totalTokens : null)
const microsOf = cost => {
  if (!cost) return null
  if (Number.isFinite(cost.totalMicros)) return cost.totalMicros
  if (Number.isFinite(cost.total)) return Math.round(cost.total * 1e6)
  return null
}
const short = (value, max = 90) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

// --- run lifecycle -------------------------------------------------------
at(t0, 'user', 'run.created', `目标：${short(run.goal, 70)}`)
if (run.queue?.enqueuedAt) {
  const enqueued = parse(run.queue.enqueuedAt)
  if (enqueued !== null) at(enqueued, 'scheduler', 'queue.enqueued', `排队第 ${run.queue.position ?? '?'} 位`)
}
if (run.queue?.startedAt) {
  const dequeued = parse(run.queue.startedAt)
  if (dequeued !== null) at(dequeued, 'scheduler', 'queue.started', '拿到执行位')
}
const startedAt = parse(run.startedAt)
if (startedAt !== null && startedAt !== t0) at(startedAt, 'orchestrator', 'run.started', `模式 ${run.mode ?? '?'}`)

const preflightAt = parse(run.preflight?.at)
if (preflightAt !== null) {
  at(preflightAt, 'orchestrator', 'capability.preflight', `状态 ${run.preflight.status ?? '?'}，被阻塞步骤 ${run.preflight.blocked ?? 0}`)
}

for (const milestone of Array.isArray(run.milestones) ? run.milestones : []) {
  const when = parse(milestone.at)
  if (when === null) undated.push({ role: 'orchestrator', event: `milestone.${milestone.name}`, detail: '时间戳不可解析' })
  else at(when, 'orchestrator', `milestone.${milestone.name}`, '')
}

// --- planning ------------------------------------------------------------
const planner = run.steps?.planner
for (const attempt of Array.isArray(planner?.attempts) ? planner.attempts : []) {
  const when = parse(attempt.startedAt)
  if (when === null) {
    undated.push({ role: 'planner', event: `planner.attempt.${attempt.attempt}`, detail: '缺少 startedAt' })
    continue
  }
  const ms = Number.isFinite(attempt.ms) ? attempt.ms : null
  at(when, 'planner', `planner.attempt.${attempt.attempt}`, [
    attempt.outcome ? `结果 ${attempt.outcome}` : '结果未记录',
    Number.isFinite(attempt.modelCalls) ? `${attempt.modelCalls} 次模型调用` : null,
    Number.isFinite(attempt.tokens) ? `${attempt.tokens} tokens` : null,
  ].filter(Boolean).join('，'), { durationMs: ms, tokens: attempt.tokens ?? null, derived: ms !== null })
  if (attempt.lastProgress?.at) notes.push(`planner 第 ${attempt.attempt} 次尝试最后一次进度上报：${attempt.lastProgress.at} — ${short(attempt.lastProgress.message, 60)}`)
}

// --- workers -------------------------------------------------------------
for (const subtask of run.subtasks) {
  const key = subtask.key ?? `w${subtask.index}`
  const role = `worker ${key}`
  const begin = parse(subtask.startedAt)
  const end = parse(subtask.finishedAt)
  const duration = begin !== null && end !== null ? end - begin : null
  const usage = subtask.usage ?? run.usageByChild?.[subtask.childId] ?? null
  const retryNote = Number(subtask.attempts) > 1 ? `共 ${subtask.attempts} 次尝试（逐次时间未单独记录）` : null

  if (subtask.status === 'skipped') {
    undated.push({
      role,
      event: `subtask.skipped ${key}`,
      detail: short(subtask.skippedReason ?? subtask.skipReason ?? '上游未完成', 90),
    })
    continue
  }
  if (begin === null) {
    undated.push({ role, event: `subtask.start ${key}`, detail: `状态 ${subtask.status}，无 startedAt` })
  } else {
    at(begin, role, `subtask.start ${key}`, short(subtask.title, 50), { derived: Boolean(subtask.attempts > 1) })
  }
  if (end !== null) {
    at(end, role, `subtask.end ${key}`, [
      `状态 ${subtask.status}`,
      retryNote,
      subtask.error ? `错误 ${short(subtask.error, 70)}` : null,
    ].filter(Boolean).join('，'), {
      durationMs: duration,
      tokens: tokensOf(usage),
      costMicros: microsOf(subtask.cost),
      costLabel: money(subtask.cost),
      derived: retriedSpan(subtask),
    })
  } else if (subtask.status !== 'completed') {
    undated.push({ role, event: `subtask.end ${key}`, detail: `状态 ${subtask.status}，无 finishedAt` })
  }

  const review = subtask.review
  if (review) {
    const rStart = parse(review.startedAt)
    const rEnd = parse(review.finishedAt)
    if (rStart !== null) {
      at(rStart, `review ${key}`, `review.start ${review.subtaskId ?? key}`, `状态 ${review.status}`, {
        durationMs: rStart !== null && rEnd !== null ? rEnd - rStart : null,
      })
    }
    if (rStart === null || rEnd === null) {
      undated.push({ role: `review ${key}`, event: `review ${review.subtaskId ?? key}`, detail: '复核缺少起止时间' })
    }
  }
  const checked = parse(subtask.deliverableCheck?.at)
  if (checked !== null) {
    const check = subtask.deliverableCheck
    at(checked, role, `deliverables.check ${key}`, `检查 ${check.checked ?? 0} 项，通过 ${check.verified ?? 0}，失败 ${check.failed ?? 0}，无法核实 ${check.unverified ?? 0}`)
  }
}

/**
 * A retried subtask keeps only its first startedAt and its final finishedAt,
 * so the span covers every attempt and the sleep between them.
 */
function retriedSpan(subtask) {
  return Number(subtask.attempts) > 1
}

// --- attention cards -----------------------------------------------------
const attentionAt = parse(run.attention?.at)
const items = Array.isArray(run.attention?.items) ? run.attention.items : []
if (items.length > 0) {
  if (attentionAt !== null) {
    at(attentionAt, 'system', 'attention.opened', `首个审批卡记录时间；共 ${items.length} 条（逐条时间未记录）`, { kind: 'extended' })
  }
  for (const [index, item] of items.entries()) {
    const answered = parse(item.answeredAt)
    if (answered !== null) {
      at(answered, 'user', `attention.answered ${item.id}`, `${short(item.question, 60)} → ${short(item.answer, 40)}`, { kind: 'extended' })
    } else {
      undated.push({ kind: 'extended', role: item.source ?? 'worker', event: `attention.request ${item.id}`, detail: short(item.question, 80) })
    }
  }
}
if (run.attention?.issue) undated.push({ kind: 'extended', role: 'system', event: 'attention.issue', detail: short(run.attention.issue, 80) })

// --- follow-ups and memory ----------------------------------------------
for (const entry of Array.isArray(run.followups) ? run.followups : []) {
  for (const [field, label] of [['createdAt', 'followup.created'], ['appliedAt', 'followup.applied'], ['missedAt', 'followup.missed']]) {
    const when = parse(entry[field])
    if (when !== null) at(when, 'user', label, short(entry.text, 60), { kind: 'extended' })
  }
  if (!entry.createdAt && !entry.appliedAt) undated.push({ kind: 'extended', role: 'user', event: 'followup', detail: short(entry.text, 60) })
}
if (run.memoryWrite?.at) {
  const when = parse(run.memoryWrite.at)
  if (when !== null) at(when, 'system', 'memory.write', `写入 ${run.memoryWrite.written ?? 0} 条${run.memoryWrite.reason ? `（${short(run.memoryWrite.reason, 40)}）` : ''}`, { kind: 'extended' })
}
for (const artifact of Array.isArray(run.artifacts) ? run.artifacts : []) {
  const when = parse(artifact.at)
  if (when !== null) {
    at(when, 'system', 'artifact.recorded', `${artifact.kind ?? 'file'} ${short(artifact.path, 50)}（${artifact.bytes ?? '?'} 字节）`, { kind: 'extended' })
  } else {
    undated.push({ kind: 'extended', role: 'system', event: 'artifact.recorded', detail: short(artifact.path, 60) })
  }
}

// --- merges --------------------------------------------------------------
for (const [index, merge] of (run.workspace?.merges ?? []).entries()) {
  undated.push({
    kind: 'extended',
    role: `merge ${merge.branch ?? merge.index ?? index + 1}`,
    event: `workspace.merge #${index + 1}`,
    detail: `步骤 ${merge.index ?? '?'} → ${merge.status}${merge.files?.length ? `，文件 ${merge.files.join(', ')}` : ''}`,
  })
}

if (run.subtasks.some(subtask => Number(subtask.attempts) > 1)) {
  notes.push('子任务重试只记 attempts 次数，没有逐次起止；planner 相反，steps.planner.attempts 有逐次 startedAt/ms。')
}
if ((run.milestones?.length ?? 0) >= 16) {
  notes.push('milestones 只保留最近 16 条且相邻同名会去重，长跑或多次续跑时早期阶段可能已不在文件里。')
}

// --- settle --------------------------------------------------------------
const finishedAt = parse(run.finishedAt)
if (finishedAt !== null) {
  at(finishedAt, 'orchestrator', 'run.settled', [
    `状态 ${run.status}`,
    run.error ? short(run.error, 70) : null,
    run.report ? '报告已生成' : '无报告',
  ].filter(Boolean).join('，'))
} else if (run.status && !['completed', 'failed', 'partial', 'cancelled', 'interrupted'].includes(run.status)) {
  undated.push({ role: 'orchestrator', event: 'run.settled', detail: `运行中（${run.status}），还没有 finishedAt` })
}

events.sort((left, right) => left.at - right.at)
for (const event of events) event.offsetMs = event.at - t0

// --- durations -----------------------------------------------------------
const wallMs = finishedAt !== null ? finishedAt - (startedAt ?? t0) : null
const activeMs = Number.isFinite(run.activeMs) ? run.activeMs : null
const spans = run.subtasks
  .map(subtask => [parse(subtask.startedAt), parse(subtask.finishedAt)])
  .filter(([start, end]) => start !== null && end !== null && end >= start)
const sumMs = spans.reduce((total, [start, end]) => total + (end - start), 0)
const coveredMs = (() => {
  const sorted = [...spans].sort((left, right) => left[0] - right[0])
  let covered = 0
  let cursor = null
  for (const [start, end] of sorted) {
    if (cursor === null || start > cursor) {
      covered += end - start
      cursor = end
    } else if (end > cursor) {
      covered += end - cursor
      cursor = end
    }
  }
  return covered
})()

// --- checks --------------------------------------------------------------
const totalEvents = events.length + undated.length
const datedShare = totalEvents === 0 ? 0 : (events.length / totalEvents) * 100
const coreEvents = [...events.filter(event => event.kind !== 'extended'), ...undated.filter(event => event.kind !== 'extended')]
const coreDated = events.filter(event => event.kind !== 'extended').length
const coreShare = coreEvents.length === 0 ? 100 : (coreDated / coreEvents.length) * 100
const derivedEvents = events.filter(event => event.derived)
const collisions = []
for (let index = 1; index < events.length; index++) {
  if (events[index].at === events[index - 1].at) {
    const group = collisions.at(-1)
    if (group && group.at === events[index].at) group.count += 1
    else collisions.push({ at: events[index].at, count: 2, events: [events[index - 1].event, events[index].event] })
  }
}
const outOfRange = events.filter(event => (finishedAt !== null && event.at > finishedAt + 1000) || event.at < t0 - 1000)
const afterFinish = events.filter(event => finishedAt !== null && event.at > finishedAt)
const milestoneTimes = (run.milestones ?? []).map(entry => parse(entry.at)).filter(value => value !== null)
const milestoneMono = milestoneTimes.every((value, index) => index === 0 || value >= milestoneTimes[index - 1])
const attemptTimes = (run.steps?.planner?.attempts ?? []).map(entry => parse(entry.startedAt)).filter(value => value !== null)
const attemptMono = attemptTimes.every((value, index) => index === 0 || value >= attemptTimes[index - 1])
const negativeSpans = run.subtasks.filter(subtask => {
  const begin = parse(subtask.startedAt)
  const end = parse(subtask.finishedAt)
  return begin !== null && end !== null && end < begin
})
const usageEntries = Object.values(run.usageByChild ?? {})
const tokenSum = usageEntries.reduce((total, entry) => total + (Number(entry?.totalTokens) || 0), 0)
const reportedTokens = Number(run.usage?.totalTokens) || 0
const subtaskCostSum = run.subtasks.reduce((total, subtask) => total + (microsOf(subtask.cost) ?? 0), 0)
const runCostMicros = microsOf(run.cost)
const subtaskTokenSum = run.subtasks.reduce((total, subtask) => total + (Number(subtask.usage?.totalTokens) || 0), 0)
const retried = run.subtasks.filter(subtask => Number(subtask.attempts) > 1)
const skipped = run.subtasks.filter(subtask => subtask.status === 'skipped')
const mergeOutcomes = run.workspace?.merges ?? []
const badMerges = mergeOutcomes.filter(merge => ['conflict', 'unmerged', 'skipped', 'kept-artifacts', 'kept-leftovers', 'blocked-credentials'].includes(merge.status))

const checks = [
  {
    name: '执行主链时间戳覆盖',
    ok: coreShare >= 90,
    detail: `${coreDated}/${coreEvents.length} 个主链事件有时间戳（${coreShare.toFixed(1)}%）：run 起止、milestone、planner 尝试、每个子任务起止`,
  },
  {
    name: '全部事件时间戳覆盖',
    ok: datedShare >= 90,
    detail: `${events.length}/${totalEvents} 个事件有时间戳（${datedShare.toFixed(1)}%）；缺口集中在审批卡、合并结果和跳过的子任务`,
  },
  {
    name: '时间顺序',
    ok: outOfRange.length === 0,
    detail: outOfRange.length === 0
      ? `所有事件落在 [createdAt, finishedAt] 内；${collisions.length} 组事件落在同一毫秒（顺序只能靠数组/规则判定）`
      : `${outOfRange.length} 个事件落在 run 时间范围之外：${outOfRange.map(event => event.event).join(', ')}`,
  },
  {
    name: '记录自身顺序',
    ok: milestoneMono && attemptMono && negativeSpans.length === 0,
    detail: [
      `milestone 数组${milestoneMono ? '单调递增' : '存在倒序'}`,
      `planner 尝试${attemptMono ? '单调递增' : '存在倒序'}`,
      negativeSpans.length === 0 ? '子任务时长非负' : `${negativeSpans.length} 个子任务结束早于开始`,
      afterFinish.length === 0 ? '没有事件晚于 finishedAt' : `${afterFinish.length} 个事件晚于 finishedAt（${afterFinish.map(event => event.event).join(', ')}），finishedAt 不是最后一条写入`,
    ].join('；'),
  },
  {
    name: '耗时加总',
    ok: wallMs === null ? false : sumMs >= coveredMs && coveredMs <= wallMs * 1.05,
    detail: wallMs === null
      ? '没有 finishedAt，无法比较'
      : `子任务跨度之和 ${(sumMs / 1000).toFixed(2)}s，去重后覆盖 ${(coveredMs / 1000).toFixed(2)}s，`
        + `run 墙钟 ${(wallMs / 1000).toFixed(2)}s${activeMs !== null ? `（activeMs ${(activeMs / 1000).toFixed(2)}s）` : ''}；`
        + `并行节省 ${((1 - coveredMs / Math.max(wallMs, 1)) * 100).toFixed(0)}%`,
  },
  {
    name: '成本加总',
    ok: runCostMicros !== null && subtaskCostSum <= runCostMicros + 1 && tokenSum === reportedTokens,
    detail: `子任务成本之和 ${((subtaskCostSum ?? 0) / 1e6).toFixed(4)} ≤ run 成本 ${((runCostMicros ?? 0) / 1e6).toFixed(4)} `
      + `（差额是规划/汇总调用）；usageByChild 明细之和 ${tokenSum} = run 记录 ${reportedTokens}；`
      + `定价完整性 ${run.cost?.complete === true ? '完整' : `不完整（未定价：${(run.cost?.unpriced ?? []).join(', ') || 'all models'}）`}`,
  },
  {
    name: '逐步骤用量归因',
    ok: subtaskTokenSum === reportedTokens,
    detail: `subtask.usage 之和 ${subtaskTokenSum} vs run 记录 ${reportedTokens}`
      + (subtaskTokenSum === reportedTokens
        ? '，一致'
        : `；重试过的步骤只保留最后一次尝试的用量（${retried.map(subtask => subtask.key).join(', ')}），`
          + `早先尝试的用量只能在 usageByChild 里按 childId 前缀找到，没有尝试序号`),
  },
  {
    name: '重试可分辨',
    ok: retried.length === 0,
    detail: retried.length === 0
      ? '这次 run 没有重试'
      : `重试步骤 ${retried.map(subtask => subtask.key).join(', ')} 只有 attempts 计数，没有逐次起止；`
        + 'planner 走的是 steps.planner.attempts，反而有逐次 startedAt/ms',
  },
  {
    name: '关键事件齐备',
    ok: retried.length > 0 && skipped.length > 0 && mergeOutcomes.length > 0,
    detail: `重试 ${retried.length} 个（${retried.map(subtask => `${subtask.key} ×${subtask.attempts}`).join(', ') || '无'}），`
      + `跳过 ${skipped.length} 个（${skipped.map(subtask => subtask.key).join(', ') || '无'}），`
      + `合并结果 ${mergeOutcomes.length} 条（${mergeOutcomes.map(merge => merge.status).join(', ') || '无'}）`,
  },
  {
    name: '合并结果时间',
    ok: mergeOutcomes.length === 0 || mergeOutcomes.every(merge => Number.isFinite(parse(merge.at))),
    detail: mergeOutcomes.length === 0
      ? '这次 run 没有合并步骤'
      : mergeOutcomes.every(merge => Number.isFinite(parse(merge.at)))
        ? '每条合并结果都有时间戳'
        : `${mergeOutcomes.length} 条合并结果只有数组顺序，没有时间戳；冲突/未合并 ${badMerges.length} 条`,
  },
]

// What the record would have to carry for the undated rows to sit in time.
const gapField = event => {
  if (event.startsWith('attention.request')) return 'attention.items[].at（现在只有 attention.at，记录的是第一张卡的时间）'
  if (event.startsWith('attention.')) return 'attention.issueAt'
  if (event.startsWith('workspace.merge')) return 'workspace.merges[].at（现在只有数组顺序）'
  if (event.startsWith('subtask.skipped')) return 'subtask.skippedAt（跳过时 startedAt 与 finishedAt 都是 null）'
  if (event.startsWith('subtask.start')) return 'subtask.startedAt'
  if (event.startsWith('subtask.end')) return 'subtask.finishedAt'
  if (event.startsWith('review')) return 'subtask.review.startedAt/finishedAt'
  if (event.startsWith('followup')) return 'followups[].createdAt'
  if (event.startsWith('artifact.recorded')) return 'artifacts[].at'
  return '（记录缺失）'
}
const gaps = new Map()
for (const event of undated) {
  const field = gapField(event.event)
  const entry = gaps.get(field) ?? { field, events: [] }
  entry.events.push(event.event)
  gaps.set(field, entry)
}

if (wantJson) {
  console.log(JSON.stringify({
    runId: run.id,
    status: run.status,
    wallMs,
    activeMs,
    events: events.map(event => ({
      at: new Date(event.at).toISOString(),
      offsetMs: event.offsetMs,
      role: event.role,
      event: event.event,
      detail: event.detail,
      durationMs: event.durationMs,
      tokens: event.tokens,
      costMicros: event.costMicros,
      costLabel: event.costLabel,
      derived: event.derived,
    })),
    undated,
    gaps: [...gaps.values()],
    checks,
  }, null, 2))
  process.exit(wantCheck && checks.some(check => !check.ok) ? 1 : 0)
}

const hhmmss = ms => new Date(ms).toISOString().slice(11, 23)
const duration = ms => (ms === null || ms === undefined ? '' : `${(ms / 1000).toFixed(2)}s`)
const cell = value => String(value ?? '').replace(/\|/g, '\\|')

const lines = []
lines.push(`# run ${run.id} 时间线`)
lines.push('')
lines.push(`- 目标：${short(run.goal, 120)}`)
lines.push(`- 状态：${run.status}${run.error ? `（${short(run.error, 100)}）` : ''}`)
lines.push(`- 墙钟：${wallMs === null ? '未结束' : duration(wallMs)}${activeMs !== null ? `；activeMs ${duration(activeMs)}` : ''}`)
lines.push(`- token：${run.usage?.totalTokens ?? 0}（${run.usage?.modelCalls ?? 0} 次模型调用）；成本：${money(run.cost) ?? '未记录'}`)
lines.push(`- 事件：${events.length} 个有时间戳，${undated.length} 个只有记录顺序`)
lines.push('')
lines.push('| 时间 | 偏移 | 事件 | 角色 | 耗时 | token | 成本 | 说明 |')
lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
for (const event of events) {
  lines.push([
    hhmmss(event.at),
    `+${(event.offsetMs / 1000).toFixed(2)}s`,
    cell(event.event),
    cell(event.role),
    duration(event.durationMs),
    event.tokens ?? '',
    event.costLabel ?? (event.costMicros === null ? '' : (event.costMicros / 1e6).toFixed(4)),
    cell(`${event.detail}${event.derived ? '（时间含推算）' : ''}`),
  ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'))
}
if (undated.length > 0) {
  lines.push('')
  lines.push('## 没有时间戳的事件（只能按记录顺序排列）')
  lines.push('')
  lines.push('| # | 事件 | 角色 | 说明 |')
  lines.push('| --- | --- | --- | --- |')
  for (const [index, event] of undated.entries()) {
    lines.push(`| ${index + 1} | ${cell(event.event)} | ${cell(event.role)} | ${cell(event.detail)} |`)
  }
}
if (notes.length > 0) {
  lines.push('')
  lines.push('## 备注')
  lines.push('')
  for (const note of notes) lines.push(`- ${note}`)
}

if (gaps.size > 0) {
  lines.push('')
  lines.push('## 字段缺口')
  lines.push('')
  lines.push('| 需要补的字段 | 受影响事件 | 建议 |')
  lines.push('| --- | --- | --- |')
  for (const gap of gaps.values()) {
    lines.push(`| ${cell(gap.field)} | ${cell(gap.events.join('、'))} | 写入时顺手加一个 ISO 时间戳，不改结构 |`)
  }
}
lines.push('')
lines.push('## 校验')
lines.push('')
for (const check of checks) lines.push(`- ${check.ok ? '通过' : '未通过'} · ${check.name}：${check.detail}`)
const passed = checks.filter(check => check.ok).length
lines.push('')
lines.push(`判定：${passed}/${checks.length} 项通过${passed === checks.length ? '，假设成立' : '，存在缺口'}`)

console.log(lines.join('\n'))
process.exit(wantCheck && checks.some(check => !check.ok) ? 1 : 0)
