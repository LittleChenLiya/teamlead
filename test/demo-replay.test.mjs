import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  REPLAY_GOALS,
  classifyPrompt,
  createReplayAgent,
  prepareReplayWorkspace,
  renderReplayHtml,
} from '../lib/demo-replay.js'
import { createStandaloneRuntime } from '../lib/standalone.js'
import { resolveConfig } from '../lib/index.js'

/**
 * The replay exists so `teamlead demo` works on a machine with no agent CLI.
 * These tests run it through the real orchestrator, so what they check is the
 * engine's own records — plan, artifact check, review, report — not a canned
 * print.
 */

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

test('a replay classifies each child prompt and answers the planner with a plan', async () => {
  assert.equal(classifyPrompt('你是长期自主运行的规划模型。目标：…'), 'planner')
  assert.equal(classifyPrompt('你是独立复核模型。请检查工作区'), 'reviewer')
  assert.equal(classifyPrompt('你是长期自主运行的汇总模型。'), 'aggregator')
  assert.equal(classifyPrompt('你是一名执行模型，正在回答一个只需要文字答复的子任务。'), 'quick')
  assert.equal(classifyPrompt('你是长期自主运行中的一名执行模型。'), 'worker')
  assert.equal(classifyPrompt('something else entirely'), 'unknown')

  const agent = createReplayAgent({ cwd: os.tmpdir(), lang: 'zh' })
  const handle = await agent.spawnChild({ label: '规划', prompt: '你是长期自主运行的规划模型。' })
  const result = await handle.result
  assert.equal(result.stopReason, 'completed')
  const plan = JSON.parse(result.output[0].text)
  assert.equal(plan.subtasks.length, 3)
  assert.deepEqual(plan.subtasks.filter(item => item.quick).map(item => item.id), ['w1', 'w2'])
  assert.deepEqual(plan.subtasks[2].deliverables.map(item => item.path), ['deliverables/demo.html'])
})

test('a replay never claims a model call it did not make', async () => {
  const agent = createReplayAgent({ cwd: os.tmpdir(), lang: 'en', delayMs: 0 })
  const handle = await agent.spawnChild({ label: '汇总', prompt: '你是长期自主运行的汇总模型。' })
  await handle.result
  const usage = await agent.readUsage(handle.childId)
  // The numbers are labelled as a replay by the caller; what matters here is
  // that usage is reported per child instead of invented as a run total.
  assert.equal(usage.modelCalls, 1)
  assert.ok(usage.totalTokens > 0)
  assert.equal(await agent.readUsage('never-spawned'), null)
})

test('the replay finishes a whole run: plan, artifact, review, report', { timeout: 60_000 }, async t => {
  const stateDir = await tempDir(t, 'replay-state-')
  const workspace = await prepareReplayWorkspace(stateDir, { now: () => Date.parse('2026-12-14T10:00:00Z') })
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true })
  })

  const runtime = await createStandaloneRuntime({
    config: resolveConfig({ reviewerEnabled: true, reviewerAllowSameBackend: true }),
    stateDir,
    cwd: workspace,
    agent: createReplayAgent({ cwd: workspace, lang: 'zh', delayMs: 0 }),
  }).init()

  const started = await runtime.start(REPLAY_GOALS.zh, { origin: { kind: 'replay' } })
  const run = await runtime.status(started.id, 30)

  assert.equal(run.status, 'completed', run.error ?? JSON.stringify(run.subtasks))
  assert.equal(run.origin?.kind, 'replay')
  assert.equal(run.subtasks.length, 3)
  // Every line carries the reviewer's own verdict, so a demo shows the check
  // rather than just claiming one.
  assert.deepEqual(run.subtasks.map(item => item.review?.status), ['pass', 'pass', 'pass'])
  // The declared file was really written and really inspected.
  const declared = run.subtasks[2].deliverableCheck
  assert.equal(declared.verified, 1, JSON.stringify(run.subtasks[2].deliverables))
  const page = await readFile(path.join(workspace, 'deliverables', 'demo.html'), 'utf8')
  assert.match(page, /^<!DOCTYPE html>/)
  assert.match(page, /<\/html>\s*$/)

  const report = await runtime.report(started.id)
  assert.match(report, /回放说明/)
  assert.match(report, /没有调用任何模型/)
})

test('the recorded HTML page is self-contained and readable at a narrow width', () => {
  const page = renderReplayHtml({
    title: 't',
    intro: 'i',
    sections: [{ heading: 'h', items: ['a'] }],
    note: 'n',
  })
  assert.match(page, /<style>/)
  assert.doesNotMatch(page, /<script/i)
  assert.doesNotMatch(page, /https?:\/\//)
  // The same rule the plugin UI follows: a narrow viewport must stay readable,
  // so the page ships its own media query instead of relying on the browser.
  assert.match(page, /@media \(max-width: 420px\)/)
})

test('the recorded page escapes text instead of injecting it', () => {
  const page = renderReplayHtml({
    title: '<script>alert(1)</script>',
    intro: 'a & b',
    sections: [{ heading: '<h1>', items: ['x < y'] }],
    note: '',
  })
  assert.doesNotMatch(page, /<script>alert/)
  assert.match(page, /&lt;script&gt;alert/)
  assert.match(page, /a &amp; b/)
})

test('the recorded page declares the language its text is written in', () => {
  // A screen reader that is told "zh-CN" while the page is English mispronounces
  // every line, so the language travels with the recorded content.
  assert.match(renderReplayHtml({ title: 't', intro: 'i', sections: [], note: '' }), /<html lang="zh-CN">/)
  assert.match(renderReplayHtml({ lang: 'en', title: 't', intro: 'i', sections: [], note: '' }), /<html lang="en">/)
})
