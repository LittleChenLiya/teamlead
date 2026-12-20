/**
 * 终态 run 的交接包：下一步动作 + 报告位置。
 *
 * 只做渲染。归因、动作、报告有没有落地都来自已存字段（`lib/orchestrator.js`
 * 的 `handoffNextStep` 与 run 记录本身），这里不新写判定，也不列未完成子任务
 * ——合并报告紧跟着就会打印自己的「未交付」段，再说一遍只是重复。
 *
 * `completed` 不需要交接；还在跑的 run 也不是交接对象，两者都返回空数组。
 *
 * @module dsh-superagent/handoff
 */
import { handoffNextStep } from './orchestrator.js'
import { TERMINAL_STATUSES } from './store.js'

/**
 * The handoff lines for a run that ended without a clean completion.
 *
 * The report line names the file the engine actually wrote, and falls back to
 * the `report` command when the record has no report artifact: a path that may
 * not exist is worse than a command that always works.
 *
 * @param {object} run - stored run record.
 * @returns {string[]} zero, one or two Chinese lines, in print order.
 */
export function handoffLines(run) {
  if (!TERMINAL_STATUSES.has(run?.status) || run.status === 'completed') return []
  const lines = []
  const { action } = handoffNextStep(run)
  if (action) lines.push(`下一步：${action}`)
  const artifact = (Array.isArray(run.artifacts) ? run.artifacts : [])
    .find(entry => entry?.kind === 'report' && typeof entry.path === 'string' && entry.path.trim())
  lines.push(artifact ? `报告：${artifact.path}` : `报告：teamlead report ${run.id}`)
  return lines
}
