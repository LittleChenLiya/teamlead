import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { handoffLines } from '../lib/handoff.js'
import { failureKindLine, handoffNextStep } from '../lib/orchestrator.js'

/**
 * The handoff a terminal run is left with: one next step and one report
 * location.
 *
 * The judgement lives in `lib/orchestrator.js` (`handoffNextStep`); this file
 * starts with it and then checks that `lib/handoff.js` only renders what that
 * answer says. A handoff that invents a step or a path is worse than none, so
 * every "silent" case below is asserted as hard as the spoken ones.
 */

const BUDGET = '提高预算只能新开 run'
const RESUME_ENVIRONMENT = '换会话后 resume'
// Planning has two sub-cases and one action: neither can be answered from the
// CLI, so both must say what the command can actually do.
const RESUME_PLANNING = '计划无效就 resume 重新规划；有提问要先把答案写进新 run 的目标（CLI 没有回答命令）'
const RESUME_DELIVERY = '补齐缺失或未验证的产物后 resume'
const RESUME_TOOL = '按上面的原因修好子任务后 resume'
const NEW_RUN = '还需要这份结果就新开 run'

test('the next step follows the failure kind, not the status', () => {
  const cases = [
    ['planning', { status: 'failed', plan: { mode: 'invalid' } }, RESUME_PLANNING],
    // The other planning sub-case: the planner stopped for a human and no worker
    // ever started. Same action, because the CLI has no answer command either.
    ['planning', {
      status: 'failed',
      plan: { needsInput: ['用哪个分支？'] },
      subtasks: [{ key: 'w1', status: 'pending' }],
    }, RESUME_PLANNING],
    ['environment', {
      status: 'failed',
      subtasks: [{ key: 'w1', status: 'pending', blockKind: 'capability' }],
    }, RESUME_ENVIRONMENT],
    ['budget', { status: 'partial', budgetStop: { detail: 'model-call budget reached (2/2 calls)' } }, BUDGET],
    ['delivery', { status: 'partial', subtasks: [{ key: 'w1', status: 'unverified' }] }, RESUME_DELIVERY],
    ['tool', {
      status: 'failed',
      subtasks: [{ key: 'w1', status: 'pending', error: 'worker exited 1' }],
    }, RESUME_TOOL],
  ]
  for (const [kind, run, action] of cases) {
    assert.deepEqual(handoffNextStep(run), { kind, action }, `kind ${kind}`)
  }
})

test('the planning step names what the CLI can do, not what it cannot', () => {
  // The step must not tell the reader to answer a question the CLI never asks:
  // `status` has no answer command, and `plan.mode === 'invalid'` leaves nothing
  // to answer at all.
  const invalid = handoffNextStep({ status: 'failed', plan: { mode: 'invalid' } })
  assert.match(invalid.action, /resume 重新规划/u)
  assert.match(invalid.action, /CLI 没有回答命令/u)
  const needsInput = handoffNextStep({
    status: 'failed',
    plan: { needsInput: ['用哪个分支？'] },
    subtasks: [{ key: 'w1', status: 'pending' }],
  })
  assert.equal(needsInput.action, invalid.action)
})

test('a cancelled run gets a new run, because cancelling is not a failure kind', () => {
  assert.deepEqual(handoffNextStep({ status: 'cancelled', subtasks: [] }), { kind: null, action: NEW_RUN })
})

test('a run with nothing to blame gets no invented step', () => {
  // An interrupted run is the normal case: the host went away, no field blames
  // the work. `unknown` is silent for the same reason — the label already says
  // the evidence is thin.
  assert.deepEqual(
    handoffNextStep({ status: 'interrupted', error: 'host process stopped while the run was active', subtasks: [] }),
    { kind: null, action: null },
  )
  assert.deepEqual(handoffNextStep({ status: 'failed', subtasks: [] }), { kind: 'unknown', action: null })
  assert.deepEqual(handoffNextStep({ status: 'completed', subtasks: [] }), { kind: null, action: null })
  assert.deepEqual(handoffNextStep({ status: 'running', subtasks: [] }), { kind: null, action: null })
})

test('the actions reuse the wording the labels already use', () => {
  // One copy of "budget means a new run" is the point of putting the mapping in
  // `lib/orchestrator.js`; the step must stay a phrase the attribution line
  // already prints, so the two texts cannot drift apart.
  const budgetRun = { status: 'partial', budgetStop: { detail: 'model-call budget reached' } }
  assert.match(failureKindLine(budgetRun), new RegExp(BUDGET, 'u'))
  assert.match(handoffNextStep(budgetRun).action, new RegExp(BUDGET, 'u'))

  const environmentRun = {
    status: 'failed',
    subtasks: [{ key: 'w1', status: 'pending', blockKind: 'capability' }],
  }
  assert.match(failureKindLine(environmentRun), new RegExp(RESUME_ENVIRONMENT, 'u'))
  assert.match(handoffNextStep(environmentRun).action, new RegExp(RESUME_ENVIRONMENT, 'u'))
})

test('a clean completion and a live run are not handed off', () => {
  assert.deepEqual(handoffLines({ id: 'run-done', status: 'completed', subtasks: [] }), [])
  assert.deepEqual(handoffLines({ id: 'run-live', status: 'running', subtasks: [] }), [])
  assert.deepEqual(handoffLines({ id: 'run-planning', status: 'planning', subtasks: [] }), [])
})

test('a failed run hands off the step and the report file that was written', () => {
  const reportFile = path.join(path.sep, 'state', 'reports', 'run-1.md')
  const lines = handoffLines({
    id: 'run-1',
    status: 'failed',
    budgetStop: { detail: 'model-call budget reached' },
    artifacts: [{ kind: 'report', path: reportFile, bytes: 128 }],
  })
  assert.deepEqual(lines, [`下一步：${BUDGET}`, `报告：${reportFile}`])
})

test('without a report artifact the handoff names the command, never a path', () => {
  const lines = handoffLines({ id: 'run-2', status: 'partial', budgetStop: { detail: 'budget' } })
  assert.deepEqual(lines, [`下一步：${BUDGET}`, '报告：teamlead report run-2'])
  // A report entry without a usable path is not an address either.
  const empty = handoffLines({
    id: 'run-3',
    status: 'failed',
    budgetStop: { detail: 'budget' },
    artifacts: [{ kind: 'report', path: '   ' }],
  })
  assert.deepEqual(empty, [`下一步：${BUDGET}`, '报告：teamlead report run-3'])
})

test('an interrupted run keeps the report line and no step of its own', () => {
  const lines = handoffLines({
    id: 'run-interrupted',
    status: 'interrupted',
    error: 'host process stopped while the run was active',
    subtasks: [{ key: 'w1', title: '写说明', status: 'pending' }],
  })
  assert.deepEqual(lines, ['报告：teamlead report run-interrupted'])
})

test('the handoff does not repeat the unfinished subtasks or claim there was no failure', () => {
  // The merged report prints its own `## 未交付` section right after these lines,
  // and a run written before `settlement` exists must not be called clean.
  const run = {
    id: 'run-partial',
    status: 'partial',
    subtasks: [
      { key: 'w1', title: '写说明', status: 'completed', result: 'ok' },
      { key: 'w2', title: '补测试', status: 'pending', error: 'worker exited 1' },
    ],
  }
  const text = handoffLines(run).join('\n')
  assert.doesNotMatch(text, /未交付/u)
  assert.doesNotMatch(text, /补测试/u)
  assert.doesNotMatch(text, /没有失败|全部成功/u)
  assert.match(text, /^下一步：/mu)
  // Same run, same bytes: the lines are a pure function of the record.
  assert.deepEqual(handoffLines(run), handoffLines(run))
})
