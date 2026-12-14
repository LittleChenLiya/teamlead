/**
 * A stand-in for an installed agent CLI.
 *
 * Reads the prompt from stdin, answers the planner with a one-subtask plan and
 * everything else with a short report, then prints the same JSON envelope
 * `claude -p --output-format json` prints. Tests use it so the standalone
 * runtime can be exercised end to end without a model call.
 */
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const prompt = Buffer.concat(chunks).toString('utf8')

const hangMs = Number(process.env.FAKE_AGENT_HANG_MS
  ?? (process.env.FAKE_AGENT_HANG === '1' ? 60_000 : 0))
if (Number.isFinite(hangMs) && hangMs > 0) {
  await new Promise(resolve => setTimeout(resolve, hangMs))
}

if (prompt.includes('连通性与指令格式检查')) {
  process.stdout.write('{"type":"result","subtype":"success","is_error":false,"result":"{\\"ok\\":true}"}\n')
  process.exit(0)
}

const isPlanner = prompt.includes('规划模型')
const isQuickWorker = prompt.includes('只需要文字答复')
// A plan with a quick subtask exercises the early-answer path; the default plan
// stays a single ordinary subtask so the other tests keep their shape.
const quickPlan = process.env.FAKE_PLAN_QUICK === '1' || process.env.FAKE_PLAN_MODE === 'quick'
const planMode = process.env.FAKE_PLAN_MODE ?? ''
const longReport = `这是一份用于验证文字交付降级的完整答复。\n${'已完成资料整理、关键发现归纳和发布说明草稿。'.repeat(24)}`
const result = isPlanner
  ? JSON.stringify({
    ambiguities: [],
    subtasks: quickPlan
      ? [
        { id: 'w1', title: '直接回答', prompt: '只回复一行：快速答复。', quick: true, dependsOn: [], assumptions: [] },
        {
          id: 'w2',
          title: '写一句说明',
          prompt: '只回复一行：子任务已经执行。',
          dependsOn: ['w1'],
          assumptions: [],
        },
      ]
      : planMode === 'multi'
        ? [
          { id: 'w1', title: '整理资料', prompt: '只回复一行：资料已经整理。', dependsOn: [], assumptions: [] },
          { id: 'w2', title: '起草说明', prompt: '只回复一行：说明已经起草。', dependsOn: [], assumptions: [] },
        ]
        : [{
          id: 'w1',
          title: '写一份报告',
          prompt: '给出完整报告；如果无法写文件，就把报告正文放在最终消息里。',
          dependsOn: [],
          assumptions: [],
          ...(planMode === 'deliverable'
            ? { deliverables: [{ path: 'reports/summary.md', kind: 'text', minBytes: 1 }] }
            : {}),
        }],
    needsInput: [],
  })
  : isQuickWorker
    ? '快速答复：已经完成。'
    : planMode === 'deliverable'
      ? (process.env.FAKE_REPORT_SHORT === '1' ? '太短，不能代替文件。' : longReport)
      : '合并结果：子任务已经执行。'

// A worker or the aggregator can end its reply with one fenced block to ask for
// a decision. The aggregator's question stays answerable after the run settles,
// which is what the CLI `answer` command is tested against.
const withAttention = process.env.FAKE_ATTENTION === '1' && !isPlanner
  ? `\n\n\`\`\`attention\n${JSON.stringify({
    question: '用哪个方案继续？',
    options: ['方案 A', '方案 B'],
    reason: '两个方案都会改动同一批文件，只能选一个。',
  })}\n\`\`\``
  : ''
const reply = `${result}${withAttention}`

process.stdout.write(JSON.stringify({
  type: 'result',
  is_error: false,
  result: reply,
  usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
}))
