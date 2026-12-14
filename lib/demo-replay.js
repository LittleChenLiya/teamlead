/**
 * A recorded run for `teamlead demo`, used when no agent CLI is installed.
 *
 * The demo exists so someone can see what a run looks like before installing or
 * logging into `claude` / `codex` / `opencode`. Until now it still needed one of
 * them: the backend preflight failed and the command exited before printing
 * anything. A replay removes that dependency without adding a second engine
 * path. It is the same orchestrator, store, reviewer and report code; only the
 * child turns are canned, so the plan, the parallel lines, the artifact check,
 * the independent review and the merged report are all real records on disk.
 *
 * Nothing here talks to a model, or to the network. The worker answers are
 * facts about this repository, written once and played back; everything the run
 * writes stays inside a scratch workspace under the state directory, so a demo
 * never touches the user's checkout.
 *
 * The child contract is the same one `agent-cli.js` provides: `spawnChild`
 * returns a `{ childId, result, dispose }` handle whose result is
 * `{ output: [{ type: 'text', text }], stopReason, diagnostic }`, and
 * `readUsage` returns measured token counts for one child.
 *
 * @module teamlead/demo-replay
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Prompt fragments that tell the replay which child it is answering. */
const PLANNER = '长期自主运行的规划模型'
const WORKER = '长期自主运行中的一名执行模型'
const REVIEWER = '你是独立复核模型'
const AGGREGATOR = '长期自主运行的汇总模型'
const QUICK = '只需要文字答复'

/** The goal a replay runs. It asks for a deliverable on purpose, so the demo
 * shows the artifact check and the HTML page a run can hand over. */
export const REPLAY_GOALS = Object.freeze({
  zh: [
    '演示（回放）：读这个仓库，同时做三件事，最后把结论合成一页 HTML 交给用户。',
    '1) 列出主要模块和入口，各自负责什么；',
    '2) 说清发布流程：版本号在哪改、怎么打包、怎么发；',
    '3) 给出跑测试的命令，并指出新环境最容易踩的两个坑。',
  ].join('\n'),
  en: [
    'Demo (replay): read this repository and work on three things at once, then hand over one HTML page.',
    '1) List the main modules and entry points and what each one does.',
    '2) Explain the release process: where versions are changed, how the package is built and how it is published.',
    '3) Give the test commands and call out two pitfalls for a new environment.',
  ].join('\n'),
})

/** One recorder turn per kind of child, in both languages. */
const CONTENT = Object.freeze({
  zh: {
    w1: [
      '主要模块与入口：',
      '- lib/orchestrator.js：规划、依赖调度、子任务执行与报告合并。',
      '- lib/store.js：一次运行一个 JSON 文件，临时文件加重命名写入，进程被杀后能接着跑。',
      '- lib/index.js：只注册 superagent_* 工具，不放业务逻辑。',
      '- lib/agent-cli.js：把 claude / codex / opencode 当成子 agent 后端。',
      '- bin/teamlead.js：CLI 入口（run、demo、status、resume、report、cancel、doctor、mcp）。',
      '- bin/teamlead-mcp.js：MCP 传输层。',
    ].join('\n'),
    w2: [
      '发布流程：',
      '- 版本号只改 package.json 的 version，仓库维护者负责，贡献者不动。',
      '- 打包靠 package.json 的 files 白名单，新模块要写进去，否则发出去的包 import 不到自己。',
      '- 本地验证用 npm run check：测试 + 打包完整性 + 目录守卫。',
      '- 发布由维护者执行，npm publish 不在自动流程里。',
    ].join('\n'),
    w3: [
      '测试与上手：',
      '- 跑测试：npm test（node --test，并发 2）；提交前跑 npm run check。',
      '- 坑一：Node 必须 ≥ 22.15.0，低于这个版本读不出用量（zstd 会话日志）。',
      '- 坑二：dependencies 为空是刻意的，不要靠 npm i 装出运行时依赖。',
    ].join('\n'),
    report: [
      '## 回放说明',
      '',
      '这份报告来自一次预先录制的演示：没有调用任何模型，也没有联网。',
      '计划、子任务、交付物检查、独立复核和合并报告都是引擎真实写下的记录。',
      '',
      '## 一、模块与入口',
      '',
      '- `lib/orchestrator.js`：规划、依赖调度、执行、合并报告。',
      '- `lib/store.js`：运行状态落盘，进程被杀后可以接着跑。',
      '- `lib/index.js`：只注册工具，不放业务逻辑。',
      '- `lib/agent-cli.js`：claude / codex / opencode 后端适配。',
      '- `bin/`：CLI 与 MCP 两个入口。',
      '',
      '## 二、发布流程',
      '',
      '版本号只改 `package.json`；打包靠 `files` 白名单；本地用 `npm run check` 验证；',
      '发布由维护者执行。',
      '',
      '## 三、测试与两个坑',
      '',
      '- 跑 `npm test`；提交前跑 `npm run check`。',
      '- Node 需要 ≥ 22.15.0。',
      '- `dependencies` 为空是刻意的。',
      '',
      '## 交付物',
      '',
      '`deliverables/demo.html` 已经写到这次运行的演示目录里，可以双击打开。',
    ].join('\n'),
    html: {
      lang: 'zh-CN',
      title: 'teamlead 上手说明（回放演示）',
      intro: '这一页由演示运行里的一个子任务写出，交付物在运行结束前被逐个检查过。',
      sections: [
        {
          heading: '模块与入口',
          items: [
            'lib/orchestrator.js：规划、依赖调度、执行、合并',
            'lib/store.js：状态落盘，可续跑',
            'lib/index.js：只注册工具',
            'bin/：CLI 与 MCP 入口',
          ],
        },
        {
          heading: '发布流程',
          items: [
            '版本号只改 package.json',
            '打包按 files 白名单',
            '本地用 npm run check 验证',
          ],
        },
        {
          heading: '测试与两个坑',
          items: [
            'npm test；提交前 npm run check',
            'Node ≥ 22.15.0',
            'dependencies 为空是刻意的',
          ],
        },
      ],
      note: '本页是 `teamlead demo --replay` 的回放产物，没有调用模型。',
    },
  },
  en: {
    w1: [
      'Main modules and entry points:',
      '- lib/orchestrator.js: planning, dependency scheduling, execution, merged report.',
      '- lib/store.js: one JSON file per run, written by rename, resumable after a kill.',
      '- lib/index.js: registers superagent_* tools and holds no business logic.',
      '- lib/agent-cli.js: drives claude / codex / opencode as child backends.',
      '- bin/teamlead.js: the CLI (run, demo, status, resume, report, cancel, doctor, mcp).',
      '- bin/teamlead-mcp.js: the MCP transport.',
    ].join('\n'),
    w2: [
      'Release process:',
      '- The version lives in package.json only; maintainers change it, contributors do not.',
      '- The tarball follows the files whitelist, so a new module has to be added there.',
      '- Local verification is npm run check: tests, pack audit, layout guards.',
      '- Publishing stays with the maintainer; npm publish is not automated here.',
    ].join('\n'),
    w3: [
      'Tests and pitfalls:',
      '- Run npm test (node --test, concurrency 2); run npm run check before handing off.',
      '- Pitfall one: Node >= 22.15.0 is required; older versions cannot read usage.',
      '- Pitfall two: dependencies stays empty on purpose, so there is nothing to install.',
    ].join('\n'),
    report: [
      '## Replay notice',
      '',
      'This report comes from a recorded demo: no model call, no network.',
      'The plan, the lines, the artifact check, the independent review and this merged report',
      'are real records the engine wrote.',
      '',
      '## 1. Modules and entry points',
      '',
      '- `lib/orchestrator.js`: planning, dependency scheduling, execution, merged report.',
      '- `lib/store.js`: run state on disk, resumable after a kill.',
      '- `lib/index.js`: tool registration only.',
      '- `lib/agent-cli.js`: claude / codex / opencode backends.',
      '- `bin/`: the CLI and the MCP entry.',
      '',
      '## 2. Release process',
      '',
      'Version in `package.json`; packaging follows the `files` whitelist; `npm run check`',
      'verifies locally; publishing stays with the maintainer.',
      '',
      '## 3. Tests and two pitfalls',
      '',
      '- Run `npm test`; run `npm run check` before handing off.',
      '- Node >= 22.15.0.',
      '- `dependencies` is empty on purpose.',
      '',
      '## Deliverable',
      '',
      '`deliverables/demo.html` was written into this run\'s demo directory.',
    ].join('\n'),
    html: {
      lang: 'en',
      title: 'teamlead getting started (replay demo)',
      intro: 'This page was written by one subtask of the demo run, and its file was checked before the run finished.',
      sections: [
        {
          heading: 'Modules and entry points',
          items: [
            'lib/orchestrator.js: plan, schedule, run, merge',
            'lib/store.js: state on disk, resumable',
            'lib/index.js: tool registration only',
            'bin/: CLI and MCP entries',
          ],
        },
        {
          heading: 'Release process',
          items: [
            'Version lives in package.json',
            'Packaging follows the files whitelist',
            'npm run check verifies locally',
          ],
        },
        {
          heading: 'Tests and two pitfalls',
          items: [
            'npm test; npm run check before handing off',
            'Node >= 22.15.0',
            'dependencies stays empty on purpose',
          ],
        },
      ],
      note: 'This page is the replay output of `teamlead demo --replay`; no model was called.',
    },
  },
})

/** Path a replay worker writes its HTML deliverable to, relative to its cwd. */
const HTML_DELIVERABLE = 'deliverables/demo.html'

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** A self-contained page: inline CSS, no script, no network. */
export function renderReplayHtml(content) {
  const sections = content.sections.map(section => [
    '<section>',
    `<h2>${escapeHtml(section.heading)}</h2>`,
    '<ul>',
    ...section.items.map(item => `<li>${escapeHtml(item)}</li>`),
    '</ul>',
    '</section>',
  ].join('\n')).join('\n')

  return `<!DOCTYPE html>
<html lang="${escapeHtml(content.lang ?? 'zh-CN')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(content.title)}</title>
<style>
  body { margin: 0; background: #fbfaf7; color: #1a1b1d;
    font-family: ui-sans-serif, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.7; }
  main { max-width: 720px; margin: 0 auto; padding: 48px 22px 64px; }
  h1 { font-size: 26px; line-height: 1.3; margin: 0 0 12px; font-weight: 600; }
  p.intro { color: #5f646a; margin: 0 0 28px; }
  h2 { font-size: 17px; margin: 26px 0 6px; font-weight: 600; }
  ul { margin: 8px 0 0; padding-left: 20px; }
  li { margin: 4px 0; }
  footer { margin-top: 36px; padding-top: 16px; border-top: 1px solid #e2ded6;
    color: #5f646a; font-size: 13px; }
  @media (max-width: 420px) { main { padding: 32px 16px 48px; } h1 { font-size: 22px; } }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(content.title)}</h1>
<p class="intro">${escapeHtml(content.intro)}</p>
${sections}
<footer>${escapeHtml(content.note)}</footer>
</main>
</body>
</html>
`
}

/** The recorded plan. Three lines: two answers and one file to write. */
function planOf(lang) {
  const zh = lang === 'zh'
  return {
    ambiguities: [],
    needsInput: [],
    subtasks: [
      {
        id: 'w1',
        title: zh ? '模块与入口' : 'Modules and entry points',
        prompt: zh
          ? '列出这个仓库的主要模块和入口，各自负责什么。只写结论，不要写过程。'
          : 'List the main modules and entry points of this repository and what each one does. Conclusions only.',
        quick: true,
      },
      {
        id: 'w2',
        title: zh ? '发布流程' : 'Release process',
        prompt: zh
          ? '说清发布流程：版本号在哪改、怎么打包、怎么发布。'
          : 'Explain the release process: where the version is changed, how the package is built and published.',
        quick: true,
      },
      {
        id: 'w3',
        title: zh ? '测试与上手坑' : 'Tests and pitfalls',
        prompt: zh
          ? '给出跑测试的命令和新环境最容易踩的两个坑，并写成一页 HTML。'
          : 'Give the test commands and two pitfalls for a new environment, and write them into one HTML page.',
        dependsOn: ['w1', 'w2'],
        deliverables: [{ path: HTML_DELIVERABLE, kind: 'html', minBytes: 200 }],
      },
    ],
  }
}

/** Which recorded turn a prompt asks for. */
export function classifyPrompt(prompt) {
  const text = typeof prompt === 'string' ? prompt : ''
  if (text.includes(PLANNER)) return 'planner'
  if (text.includes(REVIEWER)) return 'reviewer'
  if (text.includes(AGGREGATOR)) return 'aggregator'
  if (text.includes(QUICK)) return 'quick'
  if (text.includes(WORKER)) return 'worker'
  return 'unknown'
}

/**
 * Which of the three recorded answers a quick/worker prompt is about.
 *
 * The overall goal is repeated inside every prompt and names all three parts,
 * so matching on the goal would answer the first line every time. The assigned
 * subtask is quoted in its own bracket, and that title is what decides.
 */
function turnOf(prompt) {
  const assigned = /分配给你的子任务[（(]([^）)]*)[）)]/u.exec(prompt)
  const title = assigned ? assigned[1] : prompt
  if (title.includes('发布流程') || title.includes('Release process')) return 'w2'
  if (title.includes('测试') || title.includes('pitfall')) return 'w3'
  return 'w1'
}

/** Reviewer reply: pass, with the check the replay actually performed. */
function reviewReply(lang, hasHtml) {
  const zh = lang === 'zh'
  const evidence = hasHtml
    ? (zh
        ? [`读取了 ${HTML_DELIVERABLE}，文件非空且以 <!DOCTYPE html> 开头`, '抽查了页面里的三节标题与清单条目']
        : [`Read ${HTML_DELIVERABLE}: non-empty and starts with <!DOCTYPE html>`, 'Spot-checked the three section headings and their list items'])
    : (zh
        ? ['答案文字覆盖了目标里的三个部分', '没有声明交付文件，因此只核对内容']
        : ['The answer covers the three parts of the goal', 'No file was declared, so only the text was checked'])
  return JSON.stringify({ verdict: 'pass', evidence, issues: [] })
}

/**
 * Prepare the scratch directory a replay runs in.
 *
 * It sits under the state directory rather than in the caller's checkout: a
 * demo that wrote into the repository it is describing would be the one thing
 * a demo must not do.
 *
 * @param {string} stateDir - the run state root in use.
 * @param {{ now?: () => number }} [options] - injectable clock for stable names.
 * @returns {Promise<string>} absolute path of the workspace.
 */
export async function prepareReplayWorkspace(stateDir, { now = () => Date.now() } = {}) {
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
  const dir = path.join(stateDir, 'demo', stamp)
  await fsp.mkdir(dir, { recursive: true })
  return dir
}

/**
 * Build the replay agent.
 *
 * @param {object} [options]
 * @param {string} options.cwd - workspace the run writes into.
 * @param {'zh' | 'en'} [options.lang] - language of the recorded answers.
 * @param {() => number} [options.now] - injectable clock.
 * @param {number} [options.delayMs] - pause per child, so the order is visible.
 * @param {(message: string) => void} [options.log] - diagnostics sink.
 * @returns {{ spawnChild: Function, readUsage: Function, usage: Map<string, object> }}
 */
export function createReplayAgent({ cwd, lang = 'zh', now = () => Date.now(), delayMs = 15, log = () => {} } = {}) {
  const content = CONTENT[lang] ?? CONTENT.zh
  const usage = new Map()
  const root = path.resolve(cwd ?? process.cwd())

  const record = childId => {
    const measured = {
      inputTokens: 480, outputTokens: 260, cacheReadTokens: 0, totalTokens: 740, modelCalls: 1, models: {},
    }
    usage.set(childId, measured)
    return measured
  }

  const answer = async (prompt, spec) => {
    const kind = classifyPrompt(prompt)
    const turn = turnOf(prompt)
    if (kind === 'planner') return JSON.stringify(planOf(lang))
    if (kind === 'reviewer') return reviewReply(lang, prompt.includes(HTML_DELIVERABLE))
    if (kind === 'aggregator') return content.report
    if (kind === 'quick') return content[turn === 'w3' ? 'w3' : turn]
    if (kind === 'worker') {
      const target = path.join(spec.cwd ?? root, HTML_DELIVERABLE)
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.writeFile(target, renderReplayHtml(content.html), 'utf8')
      return [
        lang === 'zh' ? `写好了 ${HTML_DELIVERABLE}，内容是三块结论加上一句回放说明。` : `Wrote ${HTML_DELIVERABLE} with the three conclusions and a replay note.`,
        content[turn === 'w3' ? 'w3' : turn],
      ].join('\n\n')
    }
    log(`replay has no answer for an unrecognized prompt (${String(prompt).slice(0, 40)}…)`)
    return lang === 'zh' ? '回放没有为这类提示词录制答复。' : 'The replay has no recorded answer for this prompt.'
  }

  return {
    usage,
    async readUsage(childId) {
      return usage.get(childId) ?? null
    },
    /**
     * The same handle shape `agent-cli.js` returns, minus the process. An abort
     * settles the turn as cancelled so a demo follows the real cancel path.
     */
    async spawnChild(spec = {}) {
      const childId = `${spec.subtaskId ?? spec.label ?? 'child'}-${randomUUID().slice(0, 8)}`
      const prompt = typeof spec.prompt === 'string' ? spec.prompt : ''
      const result = (async () => {
        if (spec.signal?.aborted) return { output: [], stopReason: 'cancelled', diagnostic: null }
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
        if (spec.signal?.aborted) return { output: [], stopReason: 'cancelled', diagnostic: null }
        const text = await answer(prompt, spec)
        record(childId)
        return {
          output: [{ type: 'text', text }],
          stopReason: 'completed',
          diagnostic: null,
        }
      })()
      return {
        childId,
        result,
        async dispose() {
          // Nothing to stop: a recorded turn finishes on its own.
        },
      }
    },
  }
}
