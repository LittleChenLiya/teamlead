/**
 * Fake agent CLI for the run-timeline exploration only (not part of the repo).
 *
 * Prints the same JSON envelope `claude -p --output-format json` prints, so the
 * real orchestrator/agent-cli path is exercised without a model. Per-prompt
 * markers give the sample run one retry, one permanent failure, one dependent
 * skip, one attention card, and two workers that write the same file (a merge
 * conflict).
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const prompt = Buffer.concat(chunks).toString('utf8')

const delay = Number(process.env.FAKE_DELAY_MS ?? 0)
const stateDir = process.env.FAKE_STATE ?? ''
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const usage = { input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 45 }
function envelope(result, isError = false) {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: isError, result, usage }))
}

if (prompt.includes('连通性与指令格式检查')) {
  envelope('{"ok":true}')
  process.exit(0)
}

if (prompt.includes('规划模型')) {
  await sleep(delay)
  envelope(JSON.stringify({
    ambiguities: [],
    needsInput: [],
    subtasks: [
      { id: 'w1', title: '写共享文件 A', prompt: '写共享文件 A：把 shared.txt 写成 A 的内容。', dependsOn: [], assumptions: [] },
      { id: 'w2', title: '写共享文件 B', prompt: '写共享文件 B：把 shared.txt 写成 B 的内容。', dependsOn: [], assumptions: [] },
      { id: 'w3', title: '必定失败的步骤', prompt: '必定失败：这一步用来验证失败与下游跳过。', dependsOn: [], assumptions: [] },
      { id: 'w4', title: '下游跳过', prompt: '下游跳过：只有 w3 成功才开始。', dependsOn: ['w3'], assumptions: [] },
      { id: 'w5', title: '重试后成功', prompt: '重试后成功：第一次失败，第二次成功。', dependsOn: [], assumptions: [] },
    ],
  }))
  process.exit(0)
}

await sleep(delay)

if (prompt.includes('写共享文件 A')) {
  await fsp.writeFile(path.join(process.cwd(), 'shared.txt'), 'from worker A\n')
  envelope([
    '共享文件 A 已写入 shared.txt。',
    '',
    '```attention',
    JSON.stringify({
      key: 'shared-file-owner',
      question: 'shared.txt 的最终内容应该以哪一版为准？',
      options: ['以 A 版为准', '以 B 版为准', '两份都保留'],
      reason: '两个并行步骤声明写同一个文件，合并时冲突无法自动决定。',
    }),
    '```',
  ].join('\n'))
  process.exit(0)
}

if (prompt.includes('写共享文件 B')) {
  await fsp.writeFile(path.join(process.cwd(), 'shared.txt'), 'from worker B\n')
  envelope('共享文件 B 已写入 shared.txt。')
  process.exit(0)
}

if (prompt.includes('必定失败')) {
  envelope('deliberate failure: this step never succeeds in the sample run', true)
  process.exit(0)
}

if (prompt.includes('重试后成功')) {
  const counter = path.join(stateDir, 'w5.count')
  let seen = 0
  try {
    seen = Number(await fsp.readFile(counter, 'utf8')) || 0
  } catch {
    seen = 0
  }
  await fsp.writeFile(counter, String(seen + 1), 'utf8')
  if (seen === 0) {
    envelope('first attempt failed on purpose: the sample needs one retry', true)
    process.exit(0)
  }
  envelope('重试后成功：第二次尝试给出结果。')
  process.exit(0)
}

if (prompt.includes('下游跳过')) {
  envelope('下游跳过：不应该被执行。')
  process.exit(0)
}

// Aggregator (and anything else) answers with a short report.
envelope([
  '合并结果：A 与 B 都写了 shared.txt，合并冲突需要人工决定；重试步骤第二次成功；必定失败的步骤及其下游没有交付。',
].join('\n'))
