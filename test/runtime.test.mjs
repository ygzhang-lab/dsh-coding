/**
 * Runtime tests for the Coding preset plugin.
 *
 * The harness implements the exact Cordis surface the plugin uses (`on`,
 * `effect`, `tools.register/guard/getAll`, `inject`, `get`) and drives the
 * registered listeners the way the Host does: a waterfall chain for
 * `tools/pre-execute` and `agent/pre-step`, a direct call for the guard, and a
 * tool call for the verbs. It asserts the two constraints the plugin exists for:
 * a stage-forbidden edit is refused with an actionable reason, and a failed
 * verification blocks delivery.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as preset from '../lib/preset.js'
import { IMPLEMENT_TABLE, TOOL } from '../lib/core/stages.js'
import { CONTRACT_REFRESH_STEPS } from '../lib/core/contract.js'
import { checkTool, createState } from '../lib/core/state.js'

const CONFIG = {
  defaultMode: 'codex',
  implementWorkerModel: 'deepseek-account/deepseek-flash',
  plannerWorkerModel: 'deepseek-account/deepseek-v4-pro',
  verifyWorkerModel: 'deepseek-account/deepseek-flash',
  reasoning: 'auto',
  allowThirdPartyTools: false,
  thirdPartyWriteToolWhitelist: [],
  // 测试不依赖宿主 locale：语言钉成英文，zh 场景在用例里用 config 覆盖
  language: 'en',
  maxVerifyAttempts: 5,
  maxSameFailure: 2,
  verificationTimeoutMs: 360000,
  verificationCommands: {},
}

/** Build one fake Host context around the real preset plugin. */
async function createHarness(options = {}) {
  const listeners = new Map()
  const registrations = new Map()
  const commands = []
  const guards = []
  const restrictions = []
  /**
   * 生效中的 agent-scope 限制及其 disposer。插件每次阶段变化都会重算工具表并
   * 释放上一份限制，所以撤销必须在这里生效：被释放的限制不再隐藏工具。
   */
  const restrictionEntries = []
  /** 应用一条限制，返回插件按 agent 保存的 disposer。 */
  const restrictScope = (filter) => {
    const entry = { filter, active: true }
    restrictionEntries.push(entry)
    restrictions.push(filter)
    return () => {
      if (!entry.active) return
      entry.active = false
      const index = restrictions.indexOf(filter)
      if (index >= 0) restrictions.splice(index, 1)
    }
  }
  /** 所有生效中的 agent-scope 限制是否放行这个工具名。 */
  const admits = (name) => restrictionEntries.every((entry) => {
    if (!entry.active) return true
    const filter = entry.filter
    if (filter.allow !== undefined && !filter.allow.includes(name)) return false
    if (filter.deny !== undefined && filter.deny.includes(name)) return false
    return true
  })
  const activations = []
  let exitCode = options.exitCode ?? 1

  // The memory writer and `/coding init` both consume the injected fs service,
  // so a fake records what the Host would have written; `fs: null` models a
  // Host that exposes no filesystem service at all.
  const writes = []
  const files = new Map()
  const fsService = {
    async resolve(path) {
      return { targetKey: path, displayPath: `D:/proj/${path}` }
    },
    async stat(target) {
      const content = files.get(target.targetKey)
      if (content !== undefined) return { version: 'v1', type: 'file' }
      // 目录也答得上：`readLatestMemory` 先 stat 目录再 listDir，目录里有文件就算存在。
      const key = String(target.targetKey).replace(/[\\/]+$/u, '')
      const sep = key.includes('\\') ? '\\' : '/'
      for (const child of files.keys()) {
        if (child === key || child.startsWith(key + sep)) return { type: 'directory' }
      }
      return undefined
    },
    async readText(target) {
      const content = files.get(target.targetKey)
      if (content === undefined) throw new Error(`ENOENT: ${String(target.targetKey)}`)
      return content
    },
    // 读取交接文档要枚举目录：只列 `.agents/memory` 的直接子项，深层路径留给读盘报错。
    async listDir(target) {
      const key = String(target.targetKey)
      const sep = key.includes('\\') ? '\\' : '/'
      const prefix = key.replace(/[\\/]+$/u, '') + sep
      const entries = []
      for (const child of files.keys()) {
        if (!child.startsWith(prefix)) continue
        const rest = child.slice(prefix.length)
        if (rest.includes('\\') || rest.includes('/')) continue
        entries.push({ name: rest, type: 'file', target: { targetKey: child, displayPath: `D:/proj/${child}` } })
      }
      return entries
    },
    async writeText(target, content, expected, _signal, policy) {
      writes.push({ target, content, expected, policy })
      files.set(target.targetKey, content)
      return { operation: 'create', version: 'v1' }
    },
  }

  // `/coding init` 现在立即回执、后台生成：假 Host 记下 followup 回执与在途后台任务。
  // runMaintenance 模拟宿主维护名额，忙时同步抛错，插件应退回独立后台任务。
  const followups = []
  const backgroundTasks = []
  let maintenanceMode = options.maintenance ?? 'ok' // 'ok' | 'busy'
  const runMaintenance = (task) => {
    if (maintenanceMode === 'busy') throw new Error('agent is busy')
    const promise = task(new AbortController().signal)
    backgroundTasks.push(promise)
    return promise
  }
  /** 等所有排队中的后台任务 settle；后台任务的 rejection 已被运行器吞掉。 */
  async function waitForBackground() {
    while (backgroundTasks.length > 0) {
      const batch = backgroundTasks.splice(0)
      await Promise.allSettled(batch)
    }
  }
  function setMaintenanceMode(mode) { maintenanceMode = mode }

  const tools = new Map()
  const add = (definition) => {
    tools.set(definition.name, definition)
    return () => tools.delete(definition.name)
  }

  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    fs: options.fs === null ? undefined : options.fs ?? fsService,
    dshCodingRuntime: { options: { ...CONFIG, ...(options.config ?? {}) } },
    subagents: {
      getProvider: () => ({ capabilities: { agentOptions: true, agentPreset: true, outputSchema: true } }),
      startActivation: async (spec) => {
        activations.push(spec)
        const report = spec.agentPreset === 'dsh-coding-planner'
          ? { ok: true, summary: 'planned the work', tasks: ['add the flag', 'cover it with a test'] }
          : spec.agentPreset === 'dsh-coding-implement'
            ? { ok: true, summary: 'changed two files', files: ['src/a.ts', 'src/b.ts'] }
            : { ok: false, summary: 'one test fails', failedTests: ['adds numbers'], kind: 'test', scope: 'package' }
        return {
          childId: 'child-1',
          name: 'lead/worker',
          messageId: 'm1',
          result: Promise.resolve({ stopReason: 'completed', structured: report, output: [] }),
          dispose: async () => {},
        }
      },
    },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }],
      async prepareCall(config) {
        return {
          config: { ...config },
          async *stream() {
            yield { type: 'text-delta', index: 0, text: '## 快速开始\n\n- 安装：`pnpm install`\n' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
    agentPresets: {},
    sessionProjections: {
      register(definition) {
        const events = options.projectionEvents ?? []
        return {
          stateOf(session) {
            let state = definition.init(session.header, 0)
            for (const event of events) state = definition.apply(state, event)
            return state
          },
          dispose: async () => {},
        }
      },
    },
    subprocess: {
      spawn: () => ({
        done: Promise.resolve({ exitCode, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: 'not ok 1 adds numbers', nextOffset: 22, lossy: false }) },
          stderr: { readFrom: () => ({ text: 'expected 3 but got 4', nextOffset: 21, lossy: false }) },
        },
      }),
    },
    get(name) {
      return this[name]
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    effect(effect) {
      const disposer = effect()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    tools: {
      register: add,
      guard(guard) {
        guards.push(guard)
        return () => {}
      },
      /**
       * 与真实 0.3.0 同构：`getAll()` 返回未受限的全局定义，`getAll(agent)` 只返回
       * 当前限制放行的定义；插件取两者并集推导 allow-list。
       */
      getAll(scope) {
        return [...tools.entries()]
          .filter(([name]) => scope === undefined || admits(name))
          .map(([, definition]) => definition)
      },
      restrict(filter) {
        return restrictScope(filter)
      },
    },
    inject(services, callback) {
      if (services.includes('commands')) callback({ commands: { register: (definition) => { commands.push(definition); return () => {} } } })
      if (services.includes('fs')) callback({ ...ctx, tools: ctx.tools })
      if (services.includes('sessionProjections')) callback({ ...ctx, sessionProjections: ctx.sessionProjections })
    },
  }

  // A stand-in for the tools the preset composition mounts beside the plugin.
  for (const name of ['read', 'grep', 'apply_patch', 'write', 'edit', 'bash', 'todo_write', 'run_verification']) {
    if (name === 'run_verification') continue
    add({ name, description: name, parameters: {}, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' })
  }

  await preset.apply(ctx)

  /** Visible tool names after every active agent-scope restriction. */
  const visible = () => [...tools.keys()].filter(admits)

  /** Drive one waterfall the way the Host does, ending in the supplied default. */
  async function waterfall(event, args, fallback) {
    const list = listeners.get(event) ?? []
    const step = async (index) => (index >= list.length ? fallback() : list[index](...args, () => step(index + 1)))
    return step(0)
  }

  /** Drive post-execute with a result the tool produced. */
  async function postExecute(exec, result) {
    return waterfall('tools/post-execute', [exec, result], async () => ({ kind: 'accept' }))
  }

  /** Drive pre-step with claimed messages. */
  async function preStep(agent, messages = []) {
    return waterfall(
      'agent/pre-step',
      [{ agent, messages, turn: 1, step: 1, signal: new AbortController().signal, modelSelection: {} }],
      async () => ({ kind: 'enter', messages }),
    )
  }

  /** Drive pre-execute for one tool name. */
  async function preExecute(agent, name, args = {}) {
    return waterfall(
      'tools/pre-execute',
      [{ agent, name, arguments: args, callId: 'call-1', signal: new AbortController().signal }],
      async () => ({ kind: 'allow' }),
    )
  }

  /** Call one registered tool the way the executor would. */
  async function callTool(name, args, agent) {
    const definition = tools.get(name)
    assert.ok(definition, `tool ${name} is registered`)
    return definition.execute(args, {
      agent,
      name,
      arguments: args,
      callId: 'call-1',
      signal: new AbortController().signal,
      deferContext() {},
      concludeTurn() {},
    })
  }

  return {
    ctx, tools, guards, restrictions, activations, commands, writes, files, followups,
    listeners, visible, preExecute, preStep, postExecute, callTool, waterfall, restrictScope,
    waitForBackground, setMaintenanceMode, runMaintenance,
    setExitCode(value) { exitCode = value },
  }
}

/** One lead agent whose scope records tool-table restrictions. */
function makeAgent(cwd, harness) {
  return {
    session: { header: { id: 'session-1', delegationDepth: 0, cwd, agentPreset: 'dsh-coding' } },
    ctx: {
      tools: {
        restrict(filter) {
          return harness.restrictScope(filter)
        },
      },
    },
    followup(message) {
      harness.followups.push(message)
    },
    runMaintenance(task) {
      return harness.runMaintenance(task)
    },
  }
}

/** Emit agent/created so the plugin initialises its per-agent state. */
async function created(harness, agent) {
  for (const listener of harness.listeners.get('agent/created') ?? []) {
    await listener({ agent, source: 'startup' })
  }
}

/** Emit agent/disposed so the plugin releases the agent's scope, state, and table restriction. */
function disposed(harness, agent) {
  for (const listener of harness.listeners.get('agent/disposed') ?? []) {
    listener({ agent })
  }
}

/** Record one successful requirements observation, the handoff, and advance to plan. */
async function reachPlan(harness, agent) {
  await harness.postExecute({ agent, name: 'read', arguments: {} }, { isError: false, value: '' })
  // codex refuses plan without a recorded goal and verify without acceptance.
  await harness.callTool(TOOL.handoff, { goal: 'fix the bug', acceptance: ['the failing test passes'] }, agent)
  return harness.callTool(TOOL.stage, { stage: 'plan' }, agent)
}

/** Record a structured task list through the durable session event. */
function writePlan(harness, agent) {
  writePlanOf(harness, agent, ['fix the bug'])
}

/** Record a structured task list of `contents` through the durable session event. */
function writePlanOf(harness, agent, contents) {
  for (const listener of harness.listeners.get('session/event') ?? []) {
    listener({ header: { id: agent.session.header.id } }, {
      type: 'todo/write',
      time: Date.now(),
      data: { todos: contents.map((content) => ({ content, status: 'in_progress' })) },
    })
  }
}

/** Stub the worker backend: an implement report naming `files`, and a passing verify report. */
function stubWorkerReports(harness, files) {
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-1',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({
        stopReason: 'completed',
        structured: spec.agentPreset === 'dsh-coding-implement'
          ? { ok: true, summary: 'changed the brief', files }
          : { ok: true, summary: 'the suite passes', command: 'npm run test', kind: 'test', scope: 'package' },
        output: [],
      }),
      dispose: async () => {},
    }
  }
}

/** One whole-value checkpoint as a Coding tool result carries it in `meta`. */
const RESUME_VERIFICATION = {
  passed: true,
  kind: 'test',
  scope: 'package',
  source: 'lead',
  command: 'npm run test',
  exitCode: 0,
  durationMs: 5,
  failedTests: [],
  errors: [],
  ranAt: 9,
}

/** The handoff a resumed codex checkpoint carries: the goal and its acceptance check. */
const RESUME_HANDOFF = {
  version: 1,
  goal: 'fix the bug',
  constraints: [],
  acceptance: ['the failing test passes'],
  findings: [],
  decisions: [],
  open: [],
  tasks: [],
  changes: [],
  updatedAt: 8,
}

/**
 * Durable events of a Coding run that reached the implement stage. `handoff`
 * defaults to the recorded one; pass `null` for a checkpoint written before the
 * handoff existed, which only the plan stage tolerates.
 */
function resumeEvents(stage = 'implement', verification, handoff = RESUME_HANDOFF) {
  return [
    { type: 'todo/write', time: 10, data: { todos: [{ content: 'fix the bug', status: 'in_progress' }] } },
    {
      type: 'tool/result',
      time: 11,
      data: {
        meta: {
          v: 1,
          runId: 'session-1:resume',
          turn: 1,
          step: 3,
          mode: 'codex',
          stage,
          allowedStages: ['requirements', 'plan', 'implement', 'verify', 'deliver'],
          planItems: 1,
          openPlanItems: 1,
          edits: 2,
          ...verification === undefined ? {} : { verification },
          ...handoff === null ? {} : { handoff },
          verifyAttempts: 0,
          updatedAt: 12,
        },
      },
    },
  ]
}

test('plan stage: apply_patch is denied by the waterfall with guidance', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  const advanced = await reachPlan(harness, agent)
  assert.equal(advanced.ok, true, 'requirements observation lets plan start')

  const decision = await harness.preExecute(agent, 'apply_patch', { input: 'x' })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /not available in the plan stage/)
  assert.match(decision.reason, /delegate_implement/)
  assert.notEqual(decision.kind, 'ask')
})

test('plan stage: the monotonic guard refuses the same call', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  assert.equal(harness.guards.length, 1, 'exactly one guard is registered through ctx.tools.guard')

  const denial = harness.guards[0]({ agent, name: 'apply_patch', arguments: {} })
  assert.equal(typeof denial, 'string')
  assert.match(denial, /plan stage/)
  // A call the stage allows passes the guard untouched.
  assert.equal(harness.guards[0]({ agent, name: 'read', arguments: {} }), undefined)
})

test('PTC root: run_code is denied by both layers without touching stage or mode', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  assert.equal(harness.guards.length, 1, 'exactly one guard is registered through ctx.tools.guard')
  assert.equal(harness.visible().includes('run_code'), false, 'run_code is not part of the native tool set')

  const before = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(before.ok, true)
  const state = createState('session-1', before.mode)
  state.stage = before.stage
  const expected = checkTool(state, 'run_code').deny
  assert.equal(typeof expected, 'string')
  assert.match(expected, /PTC/)
  assert.match(expected, /native/i)

  const decision = await harness.preExecute(agent, 'run_code', { code: 'x', description: 'x' })
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.reason, expected, 'the waterfall returns the shared checkTool reason')
  assert.equal('ask' in decision, false)

  const denial = harness.guards[0]({ agent, name: 'run_code', arguments: {} })
  assert.equal(typeof denial, 'string')
  assert.equal(denial, expected, 'the monotonic guard returns the shared checkTool reason')

  const after = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(after.ok, true)
  assert.equal(after.mode, before.mode)
  assert.equal(after.stage, before.stage)
  assert.equal(harness.visible().includes('run_code'), false, 'neither layer registers run_code in the native tool set')
})

test('P2 third-party policy: default-deny, exact whitelist, live switches, official tools unaffected', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  assert.equal(harness.guards.length, 1, 'exactly one guard is registered through ctx.tools.guard')
  const options = harness.ctx.dshCodingRuntime.options
  const guard = (name) => harness.guards[0]({ agent, name, arguments: {} })
  const pluginTool = 'audit_plugin_tool'
  const otherPluginTool = 'other_plugin_tool'
  const officialTools = [
    'create_goal', 'get_goal', 'update_goal', 'send_message', 'subagent', 'subagent_fork', 'wait_agent', 'workflow',
    'cua_run_code', 'cua',
  ]
  assert.equal(options.allowThirdPartyTools, false, 'the master switch defaults to off')
  assert.deepEqual(options.thirdPartyWriteToolWhitelist, [], 'the whitelist defaults to empty')
  const visibleBefore = harness.visible()
  const restrictionsBefore = harness.restrictions.length
  assert.equal(harness.tools.has(pluginTool), false, 'the third-party tool is never registered by this test')
  for (const name of officialTools) {
    assert.equal(harness.tools.has(name), false, `${name} is not registered by this test`)
  }

  // Default false/[]: both layers deny with the same master-switch reason.
  const defaulted = await harness.preExecute(agent, pluginTool)
  assert.equal(defaulted.kind, 'deny')
  assert.match(defaulted.reason, /allowThirdPartyTools/)
  assert.match(defaulted.reason, /third-party/i)
  assert.match(defaulted.reason, /dsh-coding tools are not affected/)
  assert.equal('ask' in defaulted, false, 'the default third-party denial is not an ask')
  const defaultedGuard = guard(pluginTool)
  assert.equal(typeof defaultedGuard, 'string')
  assert.equal(defaultedGuard, defaulted.reason, 'guard and pre-execute share the default denial reason')

  // The live master switch turns on, but the still-empty whitelist keeps denying.
  options.allowThirdPartyTools = true
  const blankWhitelist = await harness.preExecute(agent, pluginTool)
  assert.equal(blankWhitelist.kind, 'deny')
  assert.match(blankWhitelist.reason, /thirdPartyWriteToolWhitelist/)
  assert.match(blankWhitelist.reason, /write/i)
  assert.equal('ask' in blankWhitelist, false, 'the empty-whitelist denial is not an ask')
  assert.notEqual(blankWhitelist.reason, defaulted.reason, 'the reason names the missing whitelist entry')
  assert.equal(guard(pluginTool), blankWhitelist.reason, 'guard and pre-execute share the whitelist denial reason')

  // An exact whitelist entry admits only that name; no restart or remount is needed.
  options.thirdPartyWriteToolWhitelist = [pluginTool]
  const allowed = await harness.preExecute(agent, pluginTool)
  assert.equal(allowed.kind, 'allow', 'the on-switch plus an exact whitelist hit allows the tool')
  assert.equal('ask' in allowed, false)
  assert.equal(guard(pluginTool), undefined, 'the guard lets the whitelisted tool through')

  const otherDenied = await harness.preExecute(agent, otherPluginTool)
  assert.equal(otherDenied.kind, 'deny')
  assert.match(otherDenied.reason, /thirdPartyWriteToolWhitelist/)
  assert.equal('ask' in otherDenied, false)
  assert.equal(guard(otherPluginTool), otherDenied.reason, 'another third-party name stays denied by both layers')

  // P1 keeps priority: even an explicit whitelist entry cannot admit run_code.
  options.thirdPartyWriteToolWhitelist = [pluginTool, 'run_code']
  const ptc = await harness.preExecute(agent, 'run_code', { code: 'x', description: 'x' })
  assert.equal(ptc.kind, 'deny')
  assert.match(ptc.reason, /PTC/)
  assert.match(ptc.reason, /native/i)
  assert.equal('ask' in ptc, false)
  assert.equal(guard('run_code'), ptc.reason, 'the guard keeps the PTC reason while third-party tools are enabled')
  options.thirdPartyWriteToolWhitelist = [pluginTool]

  // Switching the master back off denies again although the whitelist still names the tool.
  options.allowThirdPartyTools = false
  const offAgain = await harness.preExecute(agent, pluginTool)
  assert.equal(offAgain.kind, 'deny', 'the master switch overrides a retained whitelist entry')
  assert.match(offAgain.reason, /allowThirdPartyTools/)
  assert.equal(offAgain.reason, defaulted.reason, 'the master-off reason is stable')
  assert.equal(guard(pluginTool), offAgain.reason, 'the guard denies again with the same reason')
  assert.deepEqual(options.thirdPartyWriteToolWhitelist, [pluginTool], 'the retained whitelist is not mutated by the gate')

  // Official host tools without a stage class pass through while both switches are off.
  options.thirdPartyWriteToolWhitelist = []
  for (const name of officialTools) {
    const decision = await harness.preExecute(agent, name)
    assert.equal(decision.kind, 'allow', `${name} is an official tool and is not affected by the third-party policy`)
    assert.equal('ask' in decision, false, `${name} passes without an approval question`)
    assert.equal(guard(name), undefined, `${name} passes the guard untouched`)
  }

  // Existing classified tools keep their stage policy.
  for (const name of [TOOL.stage, TOOL.mode, TOOL.reasoning, TOOL.handoff, 'read']) {
    assert.equal((await harness.preExecute(agent, name)).kind, 'allow', `${name} keeps its existing stage result`)
    assert.equal(guard(name), undefined, `${name} keeps its existing guard result`)
  }
  const writeDenied = await harness.preExecute(agent, 'apply_patch')
  assert.equal(writeDenied.kind, 'deny')
  assert.match(writeDenied.reason, /not available in the requirements stage/, 'known write tools keep the stage reason')
  assert.doesNotMatch(writeDenied.reason, /allowThirdPartyTools/, 'the third-party policy never rewrites a known denial')
  assert.equal(guard('apply_patch'), writeDenied.reason)

  // Neither layer registers tools or touches the visible table.
  assert.deepEqual(harness.visible(), visibleBefore, 'the visible tool table is unchanged')
  assert.equal(harness.restrictions.length, restrictionsBefore, 'no tool-table restriction is installed')
  for (const name of [pluginTool, otherPluginTool, ...officialTools]) {
    assert.equal(harness.tools.has(name), false, `${name} was never registered`)
  }
})

test('codex plan requires coding_handoff before advancing', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await harness.postExecute({ agent, name: 'read', arguments: {} }, { isError: false, value: '' })

  const refused = await harness.callTool(TOOL.stage, { stage: 'plan' }, agent)
  assert.equal(refused.ok, false, 'a requirements observation alone no longer opens plan')
  assert.match(refused.reason, /coding_handoff/)

  await harness.callTool(TOOL.handoff, { goal: 'fix the bug' }, agent)
  const advanced = await harness.callTool(TOOL.stage, { stage: 'plan' }, agent)
  assert.equal(advanced.ok, true, 'the recorded goal lets plan start')
})

test('implement: the tool table is trimmed to the delegation set', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)

  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true)

  const table = harness.visible()
  assert.equal(table.includes('apply_patch'), false, 'the lead must not see apply_patch during implement')
  assert.equal(table.includes('edit'), false)
  assert.equal(table.includes('write'), false)
  assert.equal(table.includes(TOOL.implement), true)
  assert.equal(table.includes('bash'), true, 'the lead keeps the shell during implement')
  assert.deepEqual(
    [...table].sort(),
    [...IMPLEMENT_TABLE].filter(name => harness.tools.has(name)).sort(),
  )

  // Denying at dispatch is separate from hiding: both hold.
  const decision = await harness.preExecute(agent, 'apply_patch')
  assert.equal(decision.kind, 'deny')
  const shell = await harness.preExecute(agent, 'bash')
  assert.equal(shell.kind, 'allow', 'the lead may run its own commands while implementing')
})

test('verify and deliver admit todo_write so the task list can be closed', async () => {
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)

  assert.equal((await harness.preExecute(agent, 'todo_write')).kind, 'allow', 'verify can close a finished step')
  assert.equal(harness.guards[0]({ agent, name: 'todo_write', arguments: {} }), undefined)

  await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal((await harness.preExecute(agent, 'todo_write')).kind, 'allow', 'deliver can close the last step')
  assert.equal(harness.guards[0]({ agent, name: 'todo_write', arguments: {} }), undefined)
})

test('verify requires a recorded acceptance check', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await harness.postExecute({ agent, name: 'read', arguments: {} }, { isError: false, value: '' })
  // A goal alone opens plan and implement; only a definition of done opens verify.
  await harness.callTool(TOOL.handoff, { goal: 'fix the bug' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'plan' }, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)

  const refused = await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /acceptance|definition of done/)

  await harness.callTool(TOOL.handoff, { acceptance: ['the failing test passes'] }, agent)
  const advanced = await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(advanced.ok, true, 'the recorded acceptance check lets verify start')
})

test('delegation requires the implement stage and reports the configured route', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  await assert.rejects(
    () => harness.callTool(TOOL.implement, { task: 'do it' }, agent),
    /runs only in the implement stage/,
  )

  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  const result = await harness.callTool(TOOL.implement, { task: 'fix the bug', files: ['src/a.ts'] }, agent)

  assert.equal(result.ok, true)
  assert.deepEqual(result.files, ['src/a.ts', 'src/b.ts'])
  const spec = harness.activations.at(-1)
  assert.equal(spec.agentPreset, 'dsh-coding-implement', 'the child preset is the tool whitelist')
  assert.deepEqual(spec.agentOptions, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(spec.delivery, 'caller')
  assert.ok(spec.outputSchema, 'the child must return a structured report')
  assert.match(spec.name, /^implement-[0-9a-z]+-\d+$/u, 'each dispatch takes a fresh name')
  assert.equal(spec.label, 'implement: fix the bug', 'the catalog label names the brief')

  // The reported edit satisfies the verify gate.
  const verify = await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(verify.ok, true)
})

test('the implement worker is dispatched at low reasoning effort', async () => {
  const harness = await createHarness()
  harness.ctx.llm.resolveModelInfo = async () => ({
    reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
  })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix the bug' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal(String(spec.agentOptions.reasoningEffort), 'low', 'delegating an edit never needs more than low')
  assert.equal(spec.agentOptions.provider, 'deepseek-account')
  assert.equal(spec.agentOptions.model, 'deepseek-flash')
})

test('the planner worker inherits the level the lead is running at', async () => {
  const harness = await createHarness()
  harness.ctx.llm.resolveModelInfo = async () => ({
    reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
  })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await harness.preStep(agent, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '修改 src/a.ts 和 src/b.ts，共享同一个 mapper' }],
  }])
  await reachPlan(harness, agent)
  await harness.callTool(TOOL.plan, { task: 'plan the work' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal(spec.agentPreset, 'dsh-coding-planner')
  assert.equal(String(spec.agentOptions.reasoningEffort), 'high', 'the planning level rides along to the planner')
})

test('an unknown effort catalog leaves the worker dispatch without an effort', async () => {
  const harness = await createHarness()
  harness.ctx.llm.resolveModelInfo = async () => ({})
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal('reasoningEffort' in spec.agentOptions, false, 'a route with no catalog entry is left alone')
})

test('an auto worker route follows the lead model at dispatch', async () => {
  const harness = await createHarness({ config: { implementWorkerModel: 'auto' } })
  const agent = makeAgent(process.cwd(), harness)
  agent.model = { current: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }
  harness.ctx.llm.listProviders = () => [{ id: 'deepseek-official' }]
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  const result = await harness.callTool(TOOL.implement, { task: 'fix the flag' }, agent)
  assert.equal(result.ok, true)
  const spec = harness.activations.at(-1)
  assert.deepEqual(spec.agentOptions, { provider: 'deepseek-official', model: 'deepseek-flash' },
    'auto resolves to the lead route, not to a fixed default')
  assert.equal(spec.agentPreset, 'dsh-coding-implement')
})

test('an auto worker route refuses the dispatch when the lead model is unreadable', async () => {
  const harness = await createHarness({ config: { implementWorkerModel: 'auto' } })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  await assert.rejects(
    () => harness.callTool(TOOL.implement, { task: 'fix it' }, agent),
    (error) => {
      assert.match(error.message, /is "auto"/u)
      assert.match(error.message, /lead's current model/u)
      assert.match(error.message, /no other route is substituted/u)
      return true
    },
  )
  assert.equal(harness.activations.length, 0, 'the dispatch is refused before any worker starts')

  agent.model = { current: () => { throw new Error('no selection yet') } }
  await assert.rejects(
    () => harness.callTool(TOOL.implement, { task: 'fix it' }, agent),
    /no selection yet/u,
    'the reason the lead route is unreadable reaches the model',
  )
  assert.equal(harness.activations.length, 0)
})

test('planner auto counts as the lead being the planner', async () => {
  const harness = await createHarness({ config: { plannerWorkerModel: 'auto' } })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlanOf(harness, agent, ['a', 'b', 'c', 'd'])

  // makeAgent carries no model at all: auto must short-circuit before any read.
  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true)
  assert.equal(advanced.checkpoint.planner, undefined, 'skipping the gate is not a planner attempt')
  assert.equal(harness.activations.length, 0)

  // A throwing selection must be just as harmless.
  const other = await createHarness({ config: { plannerWorkerModel: 'auto' } })
  const lead = makeAgent(process.cwd(), other)
  lead.model = { current: () => { throw new Error('no selection yet') } }
  await created(other, lead)
  await reachPlan(other, lead)
  writePlanOf(other, lead, ['a', 'b', 'c', 'd'])
  const again = await other.callTool(TOOL.stage, { stage: 'implement' }, lead)
  assert.equal(again.ok, true, 'auto never reads the model, so it cannot throw')
})

test('all-auto worker routes mount without an agent context', async () => {
  const harness = await createHarness({
    config: { implementWorkerModel: 'auto', verifyWorkerModel: 'auto', plannerWorkerModel: 'auto' },
  })
  assert.equal(harness.ctx.dshCodingRuntime.options.plannerWorkerModel, 'auto',
    'createHarness mounts the preset during construction; reaching this line means preflight accepted auto')
})

test('an unusable worker model fails the dispatch without starting a worker', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  // The catalog names the route but refuses to resolve it.
  harness.ctx.llm.resolveModelInfo = async () => { throw new Error('unknown model') }
  harness.ctx.llm.listModels = async () => [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }]

  await assert.rejects(
    () => harness.callTool(TOOL.implement, { task: 'fix it' }, agent),
    (error) => {
      assert.match(error.message, /not a usable model route/)
      assert.match(error.message, /implementWorkerModel/)
      assert.match(error.message, /deepseek-v4-pro/)
      assert.match(error.message, /never falls back/)
      return true
    },
  )
  assert.equal(harness.activations.length, 0, 'the dispatch is refused before any worker starts')
})

test('a delegate failure is reported once to the user and cleared by a later success', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  // The live catalog refuses the configured worker route: no worker starts.
  harness.ctx.llm.resolveModelInfo = async () => { throw new Error('model missing') }
  await assert.rejects(
    () => harness.callTool(TOOL.implement, { task: 'fix it' }, agent),
    /model missing|not a usable model route/,
  )

  // The interruption is durable state, not only an exception in the tool call.
  const view = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(view.checkpoint.failure.point, 'delegate')
  assert.match(view.checkpoint.failure.reason, /model missing/)
  assert.match(view.status, /failure delegate/)

  // The model is told what broke and what to do before its next step.
  const step = await harness.preStep(agent, [])
  const notice = step.messages.find((message) => message.source?.kind === 'dsh-coding-control')
  assert.ok(notice, 'the failure rides a control notice')
  const text = notice.content[0].text
  assert.match(text, /运行中断|runtime failure/)
  assert.match(text, /model missing/)
  assert.match(text, /处理|What to do/)

  // It is a one-shot notice: the next step repeats neither the card nor the text.
  const again = await harness.preStep(agent, [])
  assert.equal(
    again.messages.some((message) => message.source?.kind === 'dsh-coding-control'),
    false,
    'the notice is delivered exactly once',
  )

  // Once the route resolves, the same dispatch succeeds and clears the failure.
  harness.ctx.llm.resolveModelInfo = undefined
  const retried = await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  assert.equal(retried.ok, true)
  const cleared = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(cleared.checkpoint.failure, undefined, 'a successful dispatch clears the failure')
  assert.doesNotMatch(cleared.status, /failure delegate/)
})

test('deliver: a failed verification refuses the advance and blocks the next step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 1' } }))
  const harness = await createHarness({ exitCode: 1 })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)

  const run = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(run.passed, false)
  assert.equal(run.command, 'npm run test')
  assert.deepEqual(run.failedTests, ['adds numbers'])

  const refused = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /verification has not passed/)
  assert.ok(
    refused.reason.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'the refusal carries the copyable recovery call',
  )

  const step = await harness.preStep(agent, [])
  assert.equal(step.kind, 'reject', 'skipping the gate blocks the next step')

  // Once the check passes, delivery is allowed.
  harness.setExitCode(0)
  const again = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(again.passed, true)
  const delivered = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(delivered.ok, true)
})

test('a failed verification blocks delivery after the retry budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-budget-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 1' } }))
  const harness = await createHarness({ exitCode: 1 })
  harness.ctx.dshCodingRuntime.options = { ...CONFIG, maxVerifyAttempts: 2, maxSameFailure: 0 }
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)

  // Two failures spend the whole budget; the loop must stop instead of looping.
  await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)

  const blocked = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(blocked.ok, true, 'an exhausted budget grants the exit instead of dead-locking')
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.stage, 'deliver')
  assert.match(blocked.status, /BLOCKED/)
  assert.equal(blocked.checkpoint.verifyAttempts, 2)
  assert.equal(blocked.checkpoint.verifyBlocked.attempts, 2)

  // A passing check clears the budget and restores a normal delivery.
  harness.setExitCode(0)
  assert.equal((await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)).ok, true)
  assert.equal((await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)).ok, true)
  const passed = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(passed.passed, true)
  const delivered = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(delivered.ok, true)
  assert.equal('blocked' in delivered, false, 'a passing check restores an ordinary delivery')
  assert.equal(delivered.checkpoint.verifyBlocked, undefined)
})

test('/coding reset clears an exhausted retry budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-reset-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 1' } }))
  const harness = await createHarness({ exitCode: 1 })
  harness.ctx.dshCodingRuntime.options = { ...CONFIG, maxVerifyAttempts: 2, maxSameFailure: 0 }
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  const blocked = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(blocked.blocked, true)

  // The same blocked exit through the user command must publish the same
  // state: the session already sits in deliver, so applyStage returns early
  // and only the flag makes the status line disclose the failing check.
  const blockedView = await harness.commands[0].handler({ agent, rawInput: 'stage deliver' })
  assert.equal(blockedView.kind, 'success')
  assert.match(blockedView.text, /delivery BLOCKED/)

  const reset = await harness.commands[0].handler({ agent, rawInput: 'reset' })
  assert.equal(reset.kind, 'success')
  assert.match(reset.text, /retry budget reset/)

  // The budget is gone, but the failed verification still refuses delivery.
  const refused = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /verification has not passed/)
  assert.ok(
    refused.reason.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'the refusal still names the recovery call after a budget reset',
  )
})

test('pre-step injects the stage contract instead of a global prompt', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  const claimed = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }]

  const decision = await harness.preStep(agent, claimed)
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2, 'the claimed message plus one injected context')
  const injected = decision.messages[1]
  assert.equal(injected.source.kind, 'dsh-coding-stage')
  assert.equal(injected.source.form, 'notice')
  assert.match(injected.content[0].text, /dsh-coding runtime/)
  assert.match(injected.content[0].text, /### requirements/)

  // The verify stage names the recovery call and says a shell check is not evidence.
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const verifyStep = await harness.preStep(agent, [])
  assert.equal(verifyStep.kind, 'enter')
  const verifyInjected = verifyStep.messages.find((message) => message.source?.kind === 'dsh-coding-stage')
  assert.ok(verifyInjected, 'the verify stage injects its own contract')
  const verifyText = verifyInjected.content[0].text
  assert.match(verifyText, /### verify/)
  assert.ok(verifyText.includes('run_verification'), 'the verify contract points at run_verification')
  assert.ok(
    verifyText.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'the verify contract carries the copyable call',
  )
  assert.match(verifyText, /do not count/i, 'the verify contract refuses shell output as evidence')
})

test('a step that changed nothing gets the reminder instead of the whole contract', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  const injectedText = (decision) => decision.messages.at(-1).content[0].text

  const first = await harness.preStep(agent, [])
  assert.match(injectedText(first), /### requirements/, 'the first step states the rules in full')

  const second = await harness.preStep(agent, [])
  const secondText = injectedText(second)
  assert.doesNotMatch(secondText, /### requirements/, 'the rules already live in this session history')
  assert.doesNotMatch(secondText, /Mode `codex`/, 'the mode contract is not repeated either')
  assert.match(secondText, /Current stage: \*\*requirements\*\*/, 'the reminder still names the stage')
  assert.match(secondText, /Status: /, 'and carries the fresh status line')
  assert.equal(second.messages.at(-1).source.kind, 'dsh-coding-stage')

  // A new stage restates its own rules, and the recorded handoff rides along.
  await reachPlan(harness, agent)
  const plan = await harness.preStep(agent, [])
  const planText = injectedText(plan)
  assert.match(planText, /### plan/, 'a new stage restates its rules')
  assert.match(planText, /## Handoff \(recorded by earlier stages\)/)

  // A handoff write inside the same stage restates the digest without a stage change.
  assert.doesNotMatch(injectedText(await harness.preStep(agent, [])), /### plan/)
  await harness.callTool(TOOL.handoff, { decisions: ['reuse the existing flag'] }, agent)
  const afterHandoff = injectedText(await harness.preStep(agent, []))
  assert.match(afterHandoff, /### plan/, 'recorded evidence restates the contract')
  assert.match(afterHandoff, /decisions: reuse the existing flag/)
})

test('model-facing Coding tool text is English and the planner route is not pro-only', async () => {
  const harness = await createHarness()
  const handoff = harness.tools.get(TOOL.handoff)
  for (const [name, parameter] of Object.entries(handoff.parameters)) {
    assert.doesNotMatch(
      parameter.description ?? '',
      /[\u4e00-\u9fff]/u,
      `coding_handoff.${name} description must stay English`,
    )
  }
  const plan = harness.tools.get(TOOL.plan)
  assert.match(plan.description, /configured planner route/i)
  assert.match(plan.description, /follows the lead's current model/i)
  assert.doesNotMatch(plan.description, /pro model/i)
})

test('a compaction makes the next step restate the stage rules', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const first = await harness.preStep(agent, [])
  assert.match(first.messages.at(-1).content[0].text, /### requirements/)
  const reminder = await harness.preStep(agent, [])
  assert.doesNotMatch(reminder.messages.at(-1).content[0].text, /### requirements/)

  // The Host commits the condensation after the trigger fires; the earlier
  // fragment that stated the rules may be inside the shadowed range.
  for (const listener of harness.listeners.get('session/event') ?? []) {
    listener({ header: { id: agent.session.header.id } }, { type: 'compaction/summary', time: Date.now(), data: {} })
  }

  const afterCompaction = await harness.preStep(agent, [])
  assert.match(
    afterCompaction.messages.at(-1).content[0].text,
    /### requirements/,
    'the model must not keep running on the reminder alone after its rules were condensed away',
  )
})

test('the contract is restated every CONTRACT_REFRESH_STEPS even when nothing changed', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const first = await harness.preStep(agent, [])
  assert.match(first.messages.at(-1).content[0].text, /### requirements/)
  for (let step = 0; step < CONTRACT_REFRESH_STEPS; step += 1) {
    const reminder = await harness.preStep(agent, [])
    assert.doesNotMatch(
      reminder.messages.at(-1).content[0].text,
      /### requirements/,
      `step ${String(step + 1)} is still inside the refresh window`,
    )
  }
  const refreshed = await harness.preStep(agent, [])
  assert.match(
    refreshed.messages.at(-1).content[0].text,
    /### requirements/,
    'the periodic refresh is insurance against compaction eating the earlier fragment',
  )
})

test('a mode without the current stage resets to its entry stage', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  const switched = await harness.callTool(TOOL.mode, { mode: 'review' }, agent)
  assert.equal(switched.mode, 'review')
  assert.equal(switched.stage, 'requirements')
  const refused = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /not part of review mode/)
})

test('auto mode selects a workflow in requirements without blocking the next step', async () => {
  const harness = await createHarness()
  harness.ctx.dshCodingRuntime.options = { ...CONFIG, defaultMode: 'auto' }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const status = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(status.mode, 'auto')
  assert.equal(status.stage, 'requirements')

  const early = await harness.callTool(TOOL.stage, { stage: 'plan' }, agent)
  assert.equal(early.ok, false)
  assert.equal(early.soft, true)
  assert.match(early.reason, /coding_mode/)

  // The refusal is a decision, not a skipped gate: the next step must run.
  assert.equal((await harness.preStep(agent, [])).kind, 'enter')

  // One requirements observation, then choose the fallback workflow.
  await harness.postExecute({ agent, name: 'read', arguments: {} }, { isError: false, value: '' })
  const chosen = await harness.callTool(TOOL.mode, { mode: 'consult' }, agent)
  assert.equal(chosen.mode, 'consult')
  assert.equal(chosen.stage, 'requirements')
  const delivered = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(delivered.ok, true)
})

test('/coding control verbs reach the agent as steering or follow-up', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  const steered = []
  const followed = []
  agent.steer = (message) => steered.push(message)
  agent.followup = (message) => followed.push(message)
  await created(harness, agent)

  assert.equal(harness.commands.length, 1)
  const command = harness.commands[0]
  assert.equal(command.name, 'coding')

  const status = await command.handler({ agent, rawInput: '' })
  assert.equal(status.kind, 'success')

  // A gate that is not satisfied is refused, not silently accepted.
  const refused = await command.handler({ agent, rawInput: 'stage deliver' })
  assert.equal(refused.kind, 'error')
  assert.match(refused.text, /verification has not passed/)
  assert.ok(
    refused.text.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'the command receipt repeats the copyable recovery call',
  )

  // A mode switch queues a follow-up turn.
  const switched = await command.handler({ agent, rawInput: 'review' })
  assert.equal(switched.kind, 'success')
  assert.equal(followed.length, 1)
  assert.equal(followed[0].source.kind, 'dsh-coding-control')

  // A stage move steers the live turn.
  const moved = await command.handler({ agent, rawInput: 'stage verify' })
  assert.equal(moved.kind, 'success')
  assert.equal(steered.length, 1)
  assert.equal(steered[0].source.kind, 'dsh-coding-control')

  // `set` is the silent pre-Turn path: the mode changes, no Turn starts.
  const silent = await command.handler({ agent, rawInput: 'set review' })
  assert.equal(silent.kind, 'success')
  assert.match(silent.text, /mode set to review/)
  assert.equal(followed.length, 1, 'set never queues a follow-up Turn')
  assert.equal(steered.length, 1, 'set never steers the live Turn')
  assert.equal((await command.handler({ agent, rawInput: 'set shipping' })).kind, 'error')
})

/** 建一个 `/coding init` 用的临时项目：清单 + 一个源码文件 + README。 */
async function initProject(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 0' } }))
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/index.ts'), 'export const answer = 42\n')
  await writeFile(join(dir, 'README.md'), '# fixture\n\nA fixture repository.\n')
  return dir
}

test('/coding init generates AGENTS.md through the session model', async () => {
  const dir = await initProject('dsh-coding-init-')
  // 回执中文：显式钉住会话语言，不依赖跑测试这台机器的 locale。
  const harness = await createHarness({ config: { language: 'zh' } })
  const agent = makeAgent(dir, harness)
  agent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
  await created(harness, agent)

  const command = harness.commands[0]
  assert.match(command.description, /init/u)
  assert.match(command.input.hint, /init/u)

  const result = await command.handler({ agent, rawInput: 'init', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  // 命令先回执：既没写盘，也没有完成通知，模型还在后台跑。
  assert.match(result.text, /已开始文档生成/u, '回执说清任务已在后台开始')
  assert.match(result.text, /后台执行/u)
  assert.match(result.text, /deepseek-account\/deepseek-flash/u, '回执带本次使用的模型路由')
  assert.equal(harness.writes.length, 0, '回执先于写盘')
  assert.equal(harness.followups.length, 0, '回执先于完成通知')

  // 后台跑完：写出一份文档，并回一条 followup 通知。
  await harness.waitForBackground()
  assert.equal(harness.writes.length, 1, '后台任务写出一份项目级文档')
  const write = harness.writes[0]
  assert.equal(write.target.targetKey, join(dir, 'AGENTS.md'))
  assert.match(write.content, /^# AGENTS\.md — fixture/u, '标题行来自项目事实')
  assert.match(write.content, /## 快速开始/u, 'the written document carries the model section')
  assert.match(write.content, /pnpm install/u, 'the model body reaches the file')
  assert.doesNotMatch(write.content, /TODO|待补充/u, '文档里不再残留占位符')

  assert.equal(harness.followups.length, 1, '完成后只回一条通知')
  assert.equal(harness.followups[0].source.kind, 'dsh-coding-control')
  const notice = harness.followups[0].content[0].text
  assert.match(notice, /文档生成完成/u)
  assert.match(notice, /运行时回执，无需调用工具/u)
})

test('/coding init refuses an empty project without writing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-init-empty-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture' }))
  const harness = await createHarness({ config: { language: 'zh' } })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)

  const result = await harness.commands[0].handler({
    agent,
    rawInput: 'init -modules',
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /未检测到代码文件/u)
  assert.equal(harness.writes.length, 0, 'an empty project writes nothing')
  assert.equal(harness.followups.length, 0, '空项目不启动后台，也就没有通知')
})

test('/coding init passes the session sandbox policy to the write', async () => {
  const dir = await initProject('dsh-coding-init-policy-')
  const harness = await createHarness()
  const agent = makeAgent(dir, harness)
  agent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
  const policy = { mode: 'workspace-write' }
  const resolveInputs = []
  agent.ctx.sandboxPolicy = {
    async resolve(input) {
      resolveInputs.push(input)
      return policy
    },
  }
  await created(harness, agent)

  const result = await harness.commands[0].handler({
    agent,
    rawInput: 'init',
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'success')
  await harness.waitForBackground()
  assert.equal(harness.writes.length, 1)
  assert.equal(harness.writes[0].policy, policy, 'the resolved policy is passed through unchanged')
  assert.equal(resolveInputs[0].session, agent.session, 'the policy is resolved for this session')
})

test('/coding init falls back to a detached task when the agent is busy', async () => {
  const dir = await initProject('dsh-coding-init-busy-')
  const harness = await createHarness({ config: { language: 'zh' } })
  harness.setMaintenanceMode('busy')
  const agent = makeAgent(dir, harness)
  agent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
  await created(harness, agent)

  const result = await harness.commands[0].handler({
    agent,
    rawInput: 'init',
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /宿主正忙/u, '回执说明维护名额被占，已改用独立后台任务')
  assert.match(result.text, /独立后台任务/u)

  // 独立后台任务不进 backgroundTasks（维护名额已同步抛错），只能轮询等待完成。
  for (let i = 0; i < 100; i++) {
    if (harness.followups.length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(harness.writes.length, 1, '独立后台任务照样写盘')
  assert.equal(harness.followups.length, 1, '独立后台任务照样回通知')
})

test('/coding init refuses synchronously when the session has no model', async () => {
  const dir = await initProject('dsh-coding-init-nomodel-')
  const harness = await createHarness({ config: { language: 'zh' } })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)

  const result = await harness.commands[0].handler({
    agent,
    rawInput: 'init',
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'error', '读不到模型就同步拒绝')
  assert.match(result.text, /读不到本会话当前模型/u)
  assert.equal(harness.writes.length, 0, '没有模型不写任何文件')
  assert.equal(harness.followups.length, 0, '没有模型不启动后台任务')
})

/** 回执里的中文；英文模式下必须一个都没有。 */
const CJK = /[\u4e00-\u9fff]/u

test('/coding init receipts follow the configured conversation language', async () => {
  const dir = await initProject('dsh-coding-init-lang-')

  // 英文：立即回执与后台完成通知都说英文，且不含中文。
  const en = await createHarness({ config: { language: 'en' } })
  const enAgent = makeAgent(dir, en)
  enAgent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
  await created(en, enAgent)
  const enResult = await en.commands[0].handler({
    agent: enAgent,
    rawInput: 'init',
    signal: new AbortController().signal,
  })
  assert.equal(enResult.kind, 'success')
  assert.match(enResult.text, /Background document generation started/u, '英文立即回执')
  assert.doesNotMatch(enResult.text, CJK, '英文回执不含中文')
  await en.waitForBackground()
  assert.equal(en.followups.length, 1, '英文模式后台完成同样回一条通知')
  const enNotice = en.followups[0].content[0].text
  assert.match(enNotice, /Document generation completed/u, '英文完成通知')
  assert.doesNotMatch(enNotice, CJK, '英文通知不含中文')

  // 中文：显式覆盖默认的 en，回执保持既有中文文案。
  const zh = await createHarness({ config: { language: 'zh' } })
  const zhAgent = makeAgent(dir, zh)
  zhAgent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
  await created(zh, zhAgent)
  const zhResult = await zh.commands[0].handler({
    agent: zhAgent,
    rawInput: 'init',
    signal: new AbortController().signal,
  })
  assert.equal(zhResult.kind, 'success')
  assert.match(zhResult.text, /已开始文档生成/u, '中文立即回执')
  await zh.waitForBackground()
  assert.match(zh.followups[0].content[0].text, /文档生成完成/u, '中文完成通知')
})

test('a misconfigured worker route fails the mount instead of inheriting the lead model', async () => {
  const harness = await createHarness()
  harness.ctx.dshCodingRuntime.options = { ...CONFIG, implementWorkerModel: '' }
  await assert.rejects(() => preset.apply(harness.ctx), /implementWorkerModel is required/)
})

test('a refused advance re-injects its reason with the next contract', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  // The model asks for implement without a task list: refused, and the
  // following step is blocked (skipping a gate is the documented penalty).
  const refused = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(refused.ok, false)
  assert.equal((await harness.preStep(agent, [])).kind, 'reject')

  // The blocked turn carried no messages, so the reason must arrive with the
  // next step's contract.
  const decision = await harness.preStep(agent, [])
  assert.equal(decision.kind, 'enter')
  const injected = decision.messages.at(-1).content[0].text
  assert.match(injected, /last stage advance was refused/)
  assert.match(injected, /todo_write/)

  // Once delivered, it is not repeated.
  const again = await harness.preStep(agent, [])
  assert.doesNotMatch(again.messages.at(-1).content[0].text, /last stage advance was refused/)
})

test('a user /coding refusal reports the gate without blocking the next step', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  const command = harness.commands[0]

  const result = await command.handler({ agent, rawInput: 'stage implement' })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /todo_write/)

  const decision = await harness.preStep(agent, [])
  assert.equal(decision.kind, 'enter', 'a user-issued move never blocks the model')
})

test('a verify worker that names no command cannot satisfy the deliver gate', async () => {
  const harness = await createHarness()
  // The fake child reports ok without a command: not evidence.
  harness.ctx.subagents.startActivation = async (spec) => ({
    childId: spec.agentPreset === 'dsh-coding-implement' ? 'child-implement' : 'child-verify',
    name: 'lead/worker',
    messageId: 'm2',
    result: Promise.resolve({
      stopReason: 'completed',
      structured: spec.agentPreset === 'dsh-coding-implement'
        ? { ok: true, summary: 'changed one file', files: ['src/a.ts'] }
        : { ok: true, summary: 'looks fine' },
      output: [],
    }),
    dispose: async () => {},
  })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)

  const delegation = await harness.callTool(TOOL.verify, { task: 'check it' }, agent)
  assert.equal(delegation.ok, true, 'the worker itself completed')
  const refused = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /verification has not passed/)
  assert.ok(
    refused.reason.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'a worker report without a command still names the recovery call',
  )
})

test('a resumed session keeps its recorded stage, plan, and verification', async () => {
  const harness = await createHarness({ projectionEvents: resumeEvents('implement', RESUME_VERIFICATION) })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const inspected = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(inspected.ok, true)
  assert.equal(inspected.stage, 'implement', 'the projection reseeds the stage instead of restarting at requirements')
  assert.equal(harness.visible().includes('apply_patch'), false, 'the restored implement table is trimmed')

  const verify = await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(verify.ok, true, 'the restored edit count satisfies the verify gate')

  const deliver = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(deliver.ok, true, 'the restored verification satisfies the deliver gate')
})

test('a resumed plan stage advances on its recorded task list', async () => {
  // This checkpoint predates the handoff, so it carries neither a goal nor an
  // acceptance check: advancing plan → implement only needs the task list.
  const harness = await createHarness({ projectionEvents: resumeEvents('plan', undefined, null) })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true, 'the restored plan satisfies the plan gate')
})

test('state 重建后释放旧的 implement 裁剪，verify 回到整表', async () => {
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)

  const implemented = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(implemented.ok, true)
  const trimmed = harness.visible()
  assert.equal(trimmed.includes('apply_patch'), false, 'implement 期间主代理看不到 apply_patch')
  assert.equal(trimmed.includes(TOOL.implement), true, 'implement 期间委派动词仍可见')
  assert.equal(harness.restrictions.length, 1, '一个 agent 只持有一份限制')

  // state 重建：disposed 释放这个 agent 的旧限制，created 再按新状态重新建档。
  disposed(harness, agent)
  await created(harness, agent)
  assert.equal(harness.visible().includes('apply_patch'), true, '旧 implement 限制已随 agent/disposed 释放')

  const rebuilt = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(rebuilt.stage, 'requirements', '重建后的状态从入口阶段重新开始')

  // 重建后重走 requirements → plan → implement → delegate → verify。
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  const verified = await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(verified.ok, true)

  const table = harness.visible()
  assert.equal(table.includes(TOOL.verification), true, 'verify 工具表重新包含 run_verification')
  assert.equal(table.includes(TOOL.verify), true, 'verify 工具表包含 delegate_verify')
  assert.equal(table.includes(TOOL.implement), true, 'verify 不再裁剪工具表，delegate_implement 可见')
  assert.equal(table.includes('apply_patch'), true, 'verify 不再裁剪工具表，apply_patch 可见')
  assert.equal(table.includes('write'), true, 'verify 不再裁剪工具表，write 可见')
  assert.equal(table.includes('edit'), true, 'verify 不再裁剪工具表，edit 可见')
  assert.equal(harness.restrictions.length, 0, '切到 verify 后释放 implement 的裁剪，不再持有任何限制')
})

test('投影晚就绪时首个 pre-step 重试恢复，verify 回到整表', async () => {
  const events = []
  const harness = await createHarness({ projectionEvents: events, exitCode: 0 })
  const agent = makeAgent(process.cwd(), harness)
  // 会话先以别的预设开始：投影此刻 active=false，created 的恢复只能是 pending。
  agent.session.header.agentPreset = 'standard'
  await created(harness, agent)
  assert.equal(harness.visible().includes('apply_patch'), true, '待恢复会话的工具表尚未被裁剪')

  // 首次 pre-step 之前投影才就绪：选择 Coding 预设，并落一条 verify 阶段的整值 checkpoint。
  events.push({ type: 'agent-preset/selected', time: 9, data: { agentPreset: 'dsh-coding' } })
  events.push(...resumeEvents('verify', RESUME_VERIFICATION))

  const first = await harness.preStep(agent, [])
  assert.equal(first.kind, 'enter', 'pre-step 的重试恢复不阻塞这一步')

  const restored = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(restored.stage, 'verify', '重试把 checkpoint 里的阶段恢复回来')
  assert.equal(harness.visible().includes(TOOL.verification), true, '恢复后同步为 verify 工具表')
  assert.equal(harness.visible().includes('apply_patch'), true, 'verify 不安装限制，写类工具可见但被门禁拒绝')

  // 第二次 pre-step 不再重复恢复：不报错、不叠加限制、状态保持 verify。
  const second = await harness.preStep(agent, [])
  assert.equal(second.kind, 'enter')
  const kept = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(kept.stage, 'verify', '状态保持 verify')
  assert.equal(harness.restrictions.length, 0, '重试恢复不安装限制')
})

test('two delegations take distinct worker names', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  await harness.callTool(TOOL.implement, { task: 'first change' }, agent)
  // The name carries a millisecond timestamp, so two dispatches need the clock
  // to tick to be distinguishable; a real dispatch takes far longer than that.
  await new Promise((resolve) => setTimeout(resolve, 2))
  await harness.callTool(TOOL.implement, { task: 'second change' }, agent)
  const [first, second] = harness.activations
  assert.match(first.name, /^implement-[0-9a-z]+-\d+$/u)
  assert.match(second.name, /^implement-[0-9a-z]+-\d+$/u)
  assert.notEqual(first.name, second.name, 'the parent catalog never releases a committed name')
})

test('a repeated report of the same path does not double the edit count', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  // Both workers re-report the same two paths; a dispatch total would say four.
  const first = await harness.callTool(TOOL.implement, { task: 'first change' }, agent)
  const second = await harness.callTool(TOOL.implement, { task: 'second change' }, agent)
  assert.equal(first.checkpoint.edits, 2)
  assert.deepEqual(first.checkpoint.files, ['src/a.ts', 'src/b.ts'])
  assert.equal(second.checkpoint.edits, 2, 'the same paths are counted once')
  assert.deepEqual(second.checkpoint.files, ['src/a.ts', 'src/b.ts'])

  // A worker that overlaps one path and adds another moves the count to three.
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-3',
      name: 'lead/worker',
      messageId: 'm5',
      result: Promise.resolve({
        stopReason: 'completed',
        structured: { ok: true, summary: 'changed two files', files: ['src/b.ts', 'src/c.ts'] },
        output: [],
      }),
      dispose: async () => {},
    }
  }
  const third = await harness.callTool(TOOL.implement, { task: 'third change' }, agent)
  assert.equal(third.checkpoint.edits, 3, 'only the path not seen before is added')
  assert.deepEqual(third.checkpoint.files, ['src/a.ts', 'src/b.ts', 'src/c.ts'])
})

test('a remounted plugin still dispatches: a committed worker name is never reused', async () => {
  const harness = await createHarness({ projectionEvents: resumeEvents('implement') })
  // The fake parent catalog keeps every committed name and refuses a repeat,
  // exactly like the Host does across a restart.
  const committed = new Set()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    if (committed.has(spec.name)) {
      throw new Error(`agent name "${spec.name}" is already used by another subagent you created; choose another name`)
    }
    committed.add(spec.name)
    return {
      childId: `child-${committed.size}`,
      name: 'lead/worker',
      messageId: 'm4',
      result: Promise.resolve({
        stopReason: 'completed',
        structured: { ok: true, summary: 'changed one file', files: ['src/a.ts'] },
        output: [],
      }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const first = await harness.callTool(TOOL.implement, { task: 'first change' }, agent)
  assert.equal(first.ok, true, 'the first dispatch starts a worker')

  // A Host restart rebuilds the plugin instance, while the parent catalog and
  // the names already committed to it survive.
  await preset.apply(harness.ctx)
  await created(harness, agent)
  // The name carries a millisecond timestamp, so let the clock tick: a real
  // dispatch takes far longer than one millisecond.
  await new Promise((resolve) => setTimeout(resolve, 2))

  const second = await harness.callTool(TOOL.implement, { task: 'second change' }, agent)
  assert.equal(second.ok, true, 'the remounted plugin must not collide with the previous generation')
  assert.equal(committed.size, 2, 'both dispatches committed a name')
  assert.notEqual(harness.activations[0].name, harness.activations[1].name)
})

test('a verify worker that reports failing tests cannot satisfy the deliver gate', async () => {
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => ({
    childId: spec.agentPreset === 'dsh-coding-implement' ? 'child-implement' : 'child-verify',
    name: 'lead/worker',
    messageId: 'm3',
    result: Promise.resolve({
      stopReason: 'completed',
      structured: spec.agentPreset === 'dsh-coding-implement'
        ? { ok: true, summary: 'changed one file', files: ['src/a.ts'] }
        : {
          ok: true,
          summary: 'one failure',
          command: 'npm run test',
          kind: 'test',
          scope: 'package',
          failedTests: ['adds numbers'],
        },
      output: [],
    }),
    dispose: async () => {},
  })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)

  const delegation = await harness.callTool(TOOL.verify, { task: 'check it' }, agent)
  assert.deepEqual(delegation.failedTests, ['adds numbers'], 'the failing tests reach the lead')
  const refused = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(refused.ok, false, 'a self-contradictory report is not evidence')
  assert.match(refused.reason, /verification has not passed/)
  assert.ok(
    refused.reason.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'a self-contradictory report still names the recovery call',
  )
})

test('a complex codex verify dispatch loads the repository-instructions preset', async () => {
  const harness = await createHarness()
  // One changed file and two plan items: only the sub-task count can ask for the injection.
  stubWorkerReports(harness, ['src/a.ts'])
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlanOf(harness, agent, ['add the flag', 'cover it with a test'])
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'add the flag' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  await harness.callTool(TOOL.verify, { task: 'check the flag' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal(spec.agentPreset, 'dsh-coding-verify-instructions', 'dependent sub-tasks need the repository rules')
  assert.match(spec.prompt[0].text, /AGENTS\.md.*already injected/)
})

test('a single-task verify dispatch over one file stays on the lean preset', async () => {
  const harness = await createHarness()
  stubWorkerReports(harness, ['src/a.ts'])
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  await harness.callTool(TOOL.verify, { task: 'check it' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal(spec.agentPreset, 'dsh-coding-verify', 'one task over one file does not earn a whole AGENTS.md')
  assert.doesNotMatch(spec.prompt[0].text, /already injected/)
})

test('review mode keeps the lean verify preset however many tasks are listed', async () => {
  const harness = await createHarness()
  stubWorkerReports(harness, [])
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  const switched = await harness.callTool(TOOL.mode, { mode: 'review' }, agent)
  assert.equal(switched.mode, 'review')
  writePlanOf(harness, agent, ['audit the parser', 'audit the writer'])
  const advanced = await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(advanced.ok, true, 'review verifies without a prior edit')
  await harness.callTool(TOOL.verify, { task: 'check the parser' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal(spec.agentPreset, 'dsh-coding-verify', 'only codex verification follows a change')
})

test('the exported preset roster hides the four worker presets and restores on dispose', async () => {
  const { filterWorkerPresets, installWorkerPresetFilter } = await import('../lib/index.js')
  const ROSTER = [
    { id: 'standard', isDefault: true },
    { id: 'dsh-coding', isDefault: false, name: 'Coding' },
    { id: 'dsh-coding-planner', isDefault: false },
    { id: 'dsh-coding-implement', isDefault: false },
    { id: 'dsh-coding-verify', isDefault: false },
    { id: 'dsh-coding-verify-instructions', isDefault: false },
    { id: 'broken-preset', isDefault: false, broken: 'activation failed' },
  ]
  assert.deepEqual(
    filterWorkerPresets({ presets: ROSTER }).presets.map(row => row.id),
    ['standard', 'dsh-coding', 'broken-preset'],
  )
  const registry = { remoteExportList: async () => ({ presets: ROSTER }) }
  const original = registry.remoteExportList
  const disposers = []
  const ctx = {
    inject(names, callback) { assert.deepEqual(names, ['agentPresets']); callback({ agentPresets: registry, effect(fn) { disposers.push(fn()); return fn } }) },
  }
  installWorkerPresetFilter(ctx)
  assert.deepEqual(
    (await registry.remoteExportList()).presets.map(row => row.id),
    ['standard', 'dsh-coding', 'broken-preset'],
  )
  disposers[0]()
  assert.equal(registry.remoteExportList, original, 'dispose restores the registry method')
  assert.equal((await registry.remoteExportList()).presets.length, ROSTER.length)
})

test('the subagent catalog label carries the brief summary', () => {
  const { workerLabel } = preset
  assert.equal(workerLabel('implement', 'fix the bug'), 'implement: fix the bug')
  assert.equal(workerLabel('verify', '\n\n  run   the   suite  \nsecond line'), 'verify: run the suite')
  assert.equal(workerLabel('implement', ''), 'implement: change')
  assert.equal(workerLabel('verify', '\n \n'), 'verify: change')
  const long = workerLabel('implement', 'x'.repeat(120))
  assert.equal(long, `implement: ${'x'.repeat(60)}`)
  assert.ok(long.length <= 60 + 'implement: '.length)
})

test('coding_reasoning reports the automatic choice and accepts a session override', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const inspected = await harness.callTool(TOOL.reasoning, {}, agent)
  assert.equal(inspected.ok, true)
  assert.equal(inspected.reasoning, '')
  assert.equal(inspected.source, 'auto')

  const pinned = await harness.callTool(TOOL.reasoning, { effort: 'max' }, agent)
  assert.equal(pinned.ok, true)
  assert.equal(pinned.reasoning, 'max')
  assert.equal(pinned.source, 'manual')

  const cleared = await harness.callTool(TOOL.reasoning, { effort: 'auto' }, agent)
  assert.equal(cleared.ok, true)
  assert.equal(cleared.source, 'auto')
})

test('the reasoning verb stays callable in every stage and in the trimmed implement table', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  assert.equal((await harness.preExecute(agent, TOOL.reasoning)).kind, 'allow')
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(harness.visible().includes(TOOL.reasoning), true)
})

test('coding_reasoning refuses an override in the stages the policy decides', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  const inPlan = await harness.callTool(TOOL.reasoning, { effort: 'high' }, agent)
  assert.equal(inPlan.ok, true, 'planning follows the configured level, so an override applies')

  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  const inImplement = await harness.callTool(TOOL.reasoning, { effort: 'max' }, agent)
  assert.equal(inImplement.ok, false)
  assert.match(inImplement.reason, /stage policy/)
  assert.match(inImplement.reason, /implement runs at low/)
})

test('pre-step classifies the admitted request and writes the model effort', async () => {
  const harness = await createHarness()
  harness.ctx.llm.resolveModelInfo = async () => ({
    reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
  })
  const selection = { current: { provider: 'deepseek-account', model: 'deepseek-flash' } }
  const agent = makeAgent(process.cwd(), harness)
  agent.model = {
    current: () => ({ ...selection.current }),
    select: (next) => { selection.current = { ...next } },
  }
  agent.session.deriveMessages = () => [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '修改 src/a.ts 和 src/b.ts，共享同一个 mapper' }],
  }]
  await created(harness, agent)
  await harness.preStep(agent)
  assert.equal(selection.current.reasoningEffort, 'high')
})

test('delegate_plan dispatches the planner preset with the configured route and returns tasks', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  await assert.rejects(
    () => harness.callTool(TOOL.plan, { task: 'plan it' }, agent),
    /runs only in the plan stage/,
  )

  await reachPlan(harness, agent)
  const result = await harness.callTool(TOOL.plan, { task: 'add a flag' }, agent)
  assert.equal(result.ok, true)
  // A bare string task from an older prompt still normalizes into a handoff task.
  assert.deepEqual(result.tasks, [
    { goal: 'add the flag', files: [], acceptance: '' },
    { goal: 'cover it with a test', files: [], acceptance: '' },
  ])
  const spec = harness.activations.at(-1)
  assert.equal(spec.agentPreset, 'dsh-coding-planner', 'the planner preset is the child scope')
  assert.deepEqual(spec.agentOptions, { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
  assert.match(spec.name, /^plan-[0-9a-z]+-\d+$/u)
})

test('worker reports flow into the handoff', async () => {
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    const structured = spec.agentPreset === 'dsh-coding-planner'
      ? { ok: true, summary: 'planned the work', tasks: [{ goal: 'add flag', files: ['src/a.ts'], acceptance: 'test passes' }] }
      : { ok: true, summary: 'changed two files', files: ['src/a.ts', 'src/b.ts'] }
    return {
      childId: 'child-1',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({ stopReason: 'completed', structured, output: [] }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  await harness.callTool(TOOL.plan, { task: 'add a flag' }, agent)
  const planned = await harness.callTool(TOOL.handoff, {}, agent)
  assert.match(planned.digest, /add flag/, 'the planner task list reaches the handoff')
  assert.match(planned.digest, /test passes/, 'the task acceptance check reaches the handoff')
  const plannerPrompt = harness.activations.at(-1).prompt[0].text
  assert.match(plannerPrompt, /## Handoff/)
  assert.match(plannerPrompt, /fix the bug/)

  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'add the flag' }, agent)
  const implemented = await harness.callTool(TOOL.handoff, {}, agent)
  assert.match(implemented.digest, /src\/a\.ts/, 'the implement worker files become the handoff changes')

  const implementPrompt = harness.activations.at(-1).prompt[0].text
  assert.match(implementPrompt, /## Handoff/)
  assert.match(implementPrompt, /fix the bug/)
  assert.match(implementPrompt, /add flag/)
  assert.doesNotMatch(implementPrompt, /## Task list from the lead/, 'a handoff with tasks replaces the raw task list')
})

test('a second dispatch while a worker is running is refused', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)

  let release
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-slow',
      name: 'lead/worker',
      messageId: 'm9',
      result: new Promise((resolve) => { release = resolve }),
      dispose: async () => {},
    }
  }
  const first = harness.callTool(TOOL.implement, { task: 'first change' }, agent)
  await assert.rejects(
    () => harness.callTool(TOOL.implement, { task: 'second change' }, agent),
    /already running/,
  )
  release({ stopReason: 'completed', structured: { ok: true, summary: 'done', files: ['src/a.ts'] }, output: [] })
  const done = await first
  assert.equal(done.ok, true)
})

test('a new implementation invalidates an earlier verification', async () => {
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'first change' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const run = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(run.passed, true)

  // A follow-up implementation means the earlier pass no longer covers the tree.
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  const second = await harness.callTool(TOOL.implement, { task: 'second change' }, agent)
  assert.equal('verification' in second.checkpoint, false, 'the stale pass is cleared')

  const deliver = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(deliver.ok, false)
  assert.match(deliver.reason, /verification has not passed/)
  assert.ok(
    deliver.reason.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'a stale verification still names the recovery call',
  )
})

test('an unresolvable verification command is still recorded as evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-noverify-'))
  const harness = await createHarness()
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'change it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)

  await assert.rejects(
    () => harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent),
    /no package\.json/,
  )
  // The failed attempt is still recorded, so the card and a review delivery can
  // disclose it instead of dead-locking on an undefined verification.
  const view = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(view.checkpoint.verification.passed, false)
  assert.match(view.checkpoint.verification.errors.join(' '), /no package\.json/)

  // A check that could not even start is a runtime failure as well: it names
  // the subsystem and the configuration that decides the command and its bound.
  assert.equal(view.checkpoint.failure.point, 'verification')
  assert.match(view.checkpoint.failure.reason, /no package\.json/)
  const step = await harness.preStep(agent, [])
  const notice = step.messages.find((message) => message.source?.kind === 'dsh-coding-control')
  assert.ok(notice, 'the verification failure rides a control notice')
  const text = notice.content[0].text
  assert.match(text, /验证执行|Verification/)
  assert.match(text, /verificationCommands|verificationTimeoutMs/)
})

test('the delivery record is written back by coding_handoff and enters the next step context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-delivered-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 1' } }))
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const run = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(run.passed, true, 'the passing check opens deliver')
  const delivered = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(delivered.ok, true)

  // In deliver the model writes the record back: what shipped, and what is left.
  const recorded = await harness.callTool(TOOL.handoff, {
    delivered: 'turn 1: shipped the flag',
    followUps: ['harden the parser'],
  }, agent)
  assert.match(recorded.digest, /delivered: turn 1: shipped the flag/)
  assert.match(recorded.digest, /follow-ups: harden the parser/)
  assert.equal(recorded.checkpoint.handoff.delivered, 'turn 1: shipped the flag')
  assert.deepEqual(recorded.checkpoint.handoff.followUps, ['harden the parser'])

  // The next pre-step injects the stage contract, so the record is already read.
  const decision = await harness.preStep(agent, [])
  assert.equal(decision.kind, 'enter')
  const context = decision.messages
    .flatMap((message) => message.content)
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
  assert.match(context, /delivered: turn 1: shipped the flag/, 'the contract carries the recorded delivery')
})

test('/coding memory writes the handoff document through the fs service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-memory-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 0' } }))
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const run = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(run.passed, true, 'the passing check opens deliver')
  const delivered = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(delivered.ok, true)

  const receipt = await harness.commands[0].handler({
    agent,
    rawInput: 'memory',
    signal: new AbortController().signal,
  })
  assert.equal(receipt.kind, 'success')
  assert.match(receipt.text, /handoff document written:/u)
  assert.match(receipt.text, /\.agents/u, 'the receipt names the project-relative directory')
  assert.match(receipt.text, /\.md/u)

  assert.equal(harness.writes.length, 1, 'one command writes exactly one document')
  const write = harness.writes[0]
  assert.match(write.target.targetKey, /\.agents[\\/]memory[\\/]\d{8}-\d{6}-fix-the-bug\.md$/u)
  assert.deepEqual(write.expected, { kind: 'createIfAbsent' }, 'a second press never overwrites the first file')
  const name = write.target.targetKey.split(/[\\/]/u).at(-1)
  assert.ok(receipt.text.includes(name), 'the receipt names the file it wrote')
  assert.match(write.content, /# Coding 任务交接文档/u)
  assert.match(write.content, /fix the bug/u, 'the recorded goal reaches the document')
  assert.match(write.content, /npm run test/u, 'the verification command reaches the document')
  assert.match(write.content, /src\/a\.ts/u, 'the changed file reaches the document')
})

test('/coding memory reports a missing fs service instead of throwing', async () => {
  const harness = await createHarness({ fs: null })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const receipt = await harness.commands[0].handler({
    agent,
    rawInput: 'memory',
    signal: new AbortController().signal,
  })

  assert.equal(receipt.kind, 'error')
  assert.match(receipt.text, /fs service/u)
  assert.equal(harness.writes.length, 0, 'nothing is written when the Host serves no filesystem')
})

test('/coding memory refuses a session with nothing to archive', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)

  const receipt = await harness.commands[0].handler({
    agent,
    rawInput: 'memory',
    signal: new AbortController().signal,
  })

  assert.equal(receipt.kind, 'error')
  assert.match(receipt.text, /no archivable record/u)
  assert.match(receipt.text, /\/coding memory open/u, 'the receipt points at the command that takes over an earlier round')
  assert.equal(harness.writes.length, 0, 'nothing is written before the session records anything')
})

test('/coding memory open loads the newest archived handoff document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-memory-open-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 0' } }))
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const run = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(run.passed, true, 'the passing check opens deliver')
  await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  // 交付记录、后续跟进与待答问题都要进文档，裁剪后的保留章节才齐全。
  await harness.callTool(TOOL.handoff, {
    delivered: 'shipped the flag',
    followUps: ['harden the parser'],
    open: ['which default?'],
  }, agent)

  // 先写一篇交接文档，再用同一个 agent 读回它（同秒内无法写出第二篇）。
  const written = await harness.commands[0].handler({
    agent,
    rawInput: 'memory',
    signal: new AbortController().signal,
  })
  assert.equal(written.kind, 'success')
  assert.equal(harness.writes.length, 1)

  const injected = []
  const steered = []
  agent.inject = (message) => injected.push(message)
  agent.steer = (message) => steered.push(message)

  const receipt = await harness.commands[0].handler({
    agent,
    rawInput: 'memory open',
    signal: new AbortController().signal,
  })
  assert.equal(receipt.kind, 'success')
  assert.match(receipt.text, /handoff document loaded:/u)

  assert.equal(injected.length, 1, 'the archived document reaches the live session exactly once')
  assert.equal(steered.length, 0, 'opening an archive never starts a turn of its own')
  assert.equal(injected[0].source.kind, 'dsh-coding-control')
  const body = injected[0].content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
  assert.match(body, /archived handoff/u)
  assert.match(body, /read-only snapshot/u)
  assert.match(body, /coding_handoff/u, 'the notice keeps the live record authoritative')
  assert.match(body, /authoritative/u)
  assert.match(body, /wait for the user's next instruction/u, 'the model is told not to start work by itself')
  assert.match(body, /# Coding 任务交接文档/u, 'the document body is injected')
  assert.match(body, /fix the bug/u)
  for (const kept of ['## 目标', '## 验收标准', '## 交付记录', '## 后续跟进', '## 待答问题', '## 改动文件']) {
    assert.match(body, new RegExp(kept, 'u'), `${kept} reaches the next request`)
  }
  for (const dropped of ['## 任务清单', '## 验证', '## 阶段轨迹', '## 下一轮怎么接']) {
    assert.doesNotMatch(body, new RegExp(dropped, 'u'), `${dropped} is trimmed from the injected summary`)
  }
  assert.match(body, /\.agents[\\/]memory/u, 'the notice names the full document path')
  assert.match(body, /the full-document path at the end of this message is the only exception/u,
    'the ban on reading archives names the full document as its only exception')
  assert.match(body, /only when you need a section that was trimmed/u, 'the full document is only read on demand')

  const missing = await harness.commands[0].handler({
    agent,
    rawInput: 'memory open no-such-keyword',
    signal: new AbortController().signal,
  })
  assert.equal(missing.kind, 'error')
  assert.match(missing.text, /no handoff document matches/u)
  assert.equal(injected.length, 1, 'a failed read injects nothing')
})

/** 走完一轮并写出交接文档的会话，供 `/coding memory open` 的用例复用。 */
async function archivedSession() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-coding-memory-open-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'exit 0' } }))
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(dir, harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const run = await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  assert.equal(run.passed, true, 'the passing check opens deliver')
  await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  await harness.callTool(TOOL.handoff, {
    delivered: 'shipped the flag',
    followUps: ['harden the parser'],
    open: ['which default?'],
  }, agent)

  const written = await harness.commands[0].handler({
    agent,
    rawInput: 'memory',
    signal: new AbortController().signal,
  })
  assert.equal(written.kind, 'success', 'the run records one handoff document')
  return { harness, agent, dir }
}

test('/coding memory open reports a Host without agent.inject instead of claiming a load', async () => {
  const { harness, agent } = await archivedSession()
  const write = harness.writes.at(-1)
  assert.match(
    write.target.targetKey,
    /\.agents[\\/]memory[\\/]\d{8}-\d{6}-[^\\/]+\.md$/u,
    'the document lives under .agents/memory',
  )

  // makeAgent 不带注入面：这正是「宿主不提供 agent.inject」的场景。
  const receipt = await harness.commands[0].handler({
    agent,
    rawInput: 'memory open',
    signal: new AbortController().signal,
  })

  assert.equal(receipt.kind, 'error')
  assert.match(receipt.text, /agent\.inject/u, 'the receipt names what the Host is missing')
  assert.match(receipt.text, /archived handoff document:|handoff/u)
  assert.match(receipt.text, /\.agents[\\/]memory/u, 'the receipt still names the document to open')
  assert.doesNotMatch(receipt.text, /handoff document loaded:/u, 'a load that never happened must not read as success')
  assert.equal(harness.followups.length, 0)
})

test('opening the archive twice keeps one archived handoff pending', async () => {
  const { harness, agent } = await archivedSession()
  const injected = []
  const removed = []
  agent.inject = (message) => injected.push(message)
  agent.inbox = {
    nextStep: [],
    remove(id) {
      removed.push(id)
      agent.inbox.nextStep = agent.inbox.nextStep.filter((message) => message.id !== id)
      return true
    },
  }

  const first = await harness.commands[0].handler({ agent, rawInput: 'memory open', signal: new AbortController().signal })
  assert.equal(first.kind, 'success')
  agent.inbox.nextStep.push(injected[0])

  const second = await harness.commands[0].handler({ agent, rawInput: 'memory open', signal: new AbortController().signal })
  assert.equal(second.kind, 'success')
  assert.deepEqual(removed, [injected[0].id], 'the pending copy is removed by its message id')
  assert.equal(injected.length, 2, 'both opens injected their own summary')
  assert.equal(agent.inbox.nextStep.length, 0, 'the older summary left the queue')
  // 假 `inject` 只记录、不入队；这里补上宿主真正的追加，验证队列里只剩最新那一份。
  agent.inbox.nextStep.push(injected[1])
  assert.deepEqual(agent.inbox.nextStep.map((message) => message.id), [injected[1].id],
    'only the newest archived handoff stays pending')
})

test('a throwing inbox remove never fails the load', async () => {
  const { harness, agent } = await archivedSession()
  const injected = []
  agent.inject = (message) => injected.push(message)
  const pending = []
  agent.inbox = { nextStep: pending, remove() { return true } }

  const first = await harness.commands[0].handler({ agent, rawInput: 'memory open', signal: new AbortController().signal })
  assert.equal(first.kind, 'success')
  agent.inbox.nextStep.push(injected[0])
  agent.inbox.remove = () => { throw new Error('boom') }

  const second = await harness.commands[0].handler({ agent, rawInput: 'memory open', signal: new AbortController().signal })
  assert.equal(second.kind, 'success', 'a failed cleanup is not a failed load')
  assert.equal(injected.length, 2, 'the second open still injected its summary')
  assert.deepEqual(agent.inbox.nextStep.map((message) => message.id), [injected[0].id],
    'a cleanup that throws leaves the pending message where it was')
})

test('codex refuses implement for a complex task list until the planner ran', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  // Four items is over the threshold: the planner must be dispatched first.
  writePlanOf(harness, agent, ['a', 'b', 'c', 'd'])
  const refused = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /delegate_plan/u)
  assert.match(refused.reason, /4 items/u, 'the refusal names the size that made the task list complex')
  assert.equal(refused.checkpoint.planner, undefined, 'a refusal is not a planner attempt')

  // Three items are a small single-file change and skip the gate.
  writePlanOf(harness, agent, ['a', 'b', 'c'])
  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true)
})

test('a failed planner dispatch still opens the gate', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlanOf(harness, agent, ['a', 'b', 'c', 'd'])

  // The configured planner route cannot be resolved: the dispatch fails before
  // any worker starts, and the failure must not dead-lock the codex run.
  harness.ctx.llm.resolveModelInfo = async () => { throw new Error('no route') }
  await assert.rejects(
    () => harness.callTool(TOOL.plan, { task: 'plan it' }, agent),
    /not a usable model route/u,
  )
  assert.equal(harness.activations.length, 0, 'the failed dispatch never started a worker')

  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true, 'a dispatch that failed is still an attempt')
  // The attempt rides the stage tool's own checkpoint, so a resumed lead reads
  // it back as a recorded dispatch rather than an untried one.
  assert.equal(advanced.checkpoint.planner.outcome, 'failed')
  assert.equal(advanced.checkpoint.planner.route, CONFIG.plannerWorkerModel)
})

test('a lead already on the planner route skips the planner gate', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  // CONFIG.plannerWorkerModel is this exact route: the lead is the planner.
  agent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-v4-pro' }) }
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlanOf(harness, agent, ['a', 'b', 'c', 'd'])

  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true)
  assert.equal(harness.activations.length, 0, 'no planner worker is dispatched for a planner lead')
})

test('requirePlanner off skips the planner gate', async () => {
  const harness = await createHarness()
  harness.ctx.dshCodingRuntime.options = { ...CONFIG, requirePlanner: 'off' }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlanOf(harness, agent, ['a', 'b', 'c', 'd'])

  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true, 'the gate is configuration, not a hard rule')
})

test('a lead whose model selection is unreadable is not the planner', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlanOf(harness, agent, ['a', 'b', 'c', 'd'])

  // makeAgent carries no model at all: an absent selection must read as "not
  // the planner" and never throw out of the advance.
  const refused = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /delegate_plan/)

  agent.model = { current: () => { throw new Error('no selection yet') } }
  const throwing = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(throwing.ok, false)
  assert.match(throwing.reason, /delegate_plan/)

  // Another model on the same provider is not the planner route either.
  agent.model = { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
  const flash = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(flash.ok, false)
  assert.match(flash.reason, /delegate_plan/)
})

test('阶段内新注册的工具在下一步可见，且不叠加限制', async () => {
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(harness.visible().includes('late_tool'), false, '裁剪时这个工具还没注册')

  // 进入 implement 之后才注册的工具（插件热加载 / MCP 连接）：裁剪中的工具表仍看不到它。
  harness.ctx.tools.register({
    name: 'late_tool',
    description: 'late',
    parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => '',
  })
  assert.equal(harness.visible().includes('late_tool'), false, 'implement 的裁剪不含未列出的新工具')
  await harness.preStep(agent, [])
  assert.equal(harness.visible().includes('late_tool'), false, '重算仍按 implement 表裁剪')
  assert.equal(harness.restrictions.length, 1, '重算不叠加限制')

  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  assert.equal(harness.visible().includes('late_tool'), true, 'verify 不安装限制，新工具立即可见')
  assert.equal(harness.restrictions.length, 0, 'verify 阶段不持有任何限制')
})

test('implement 裁剪工具表，切到 verify 后恢复整表', async () => {
  const harness = await createHarness({ exitCode: 0 })
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  writePlan(harness, agent)
  await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  const implementing = harness.visible()
  assert.deepEqual(
    [...implementing].sort(),
    [...IMPLEMENT_TABLE].filter(name => harness.tools.has(name)).sort(),
    'implement 的可见集恰为 IMPLEMENT_TABLE 与已注册工具的交集',
  )
  for (const name of ['apply_patch', 'write', 'edit', TOOL.plan]) {
    assert.equal(implementing.includes(name), false, `implement 表不含 ${name}`)
  }
  assert.equal(implementing.includes(TOOL.implement), true)

  await harness.callTool(TOOL.implement, { task: 'fix it' }, agent)
  await harness.callTool(TOOL.stage, { stage: 'verify' }, agent)
  const verifying = harness.visible()
  for (const name of ['read', 'grep', TOOL.verification, TOOL.verify, 'bash', 'todo_write', 'apply_patch', 'write', 'edit', TOOL.implement]) {
    assert.equal(verifying.includes(name), true, `verify 表应含 ${name}`)
  }
  assert.equal(harness.restrictions.length, 0, 'verify 不安装限制')

  // 看得见、用不了：verify 的写类入口仍被门禁拒绝。
  assert.equal((await harness.preExecute(agent, 'apply_patch')).kind, 'deny', 'verify 阶段仍需门禁拒绝写文件')

  await harness.callTool(TOOL.verification, { kind: 'test', scope: 'package' }, agent)
  const delivered = await harness.callTool(TOOL.stage, { stage: 'deliver' }, agent)
  assert.equal(delivered.ok, true, '验证通过后可以进入 deliver')
  const delivering = harness.visible()
  for (const name of ['apply_patch', TOOL.verification, 'bash']) {
    assert.equal(delivering.includes(name), true, `deliver 表仍看得见 ${name}`)
  }
  assert.equal(harness.restrictions.length, 0, 'deliver 不安装限制')
  assert.equal((await harness.preExecute(agent, 'apply_patch')).kind, 'deny', 'deliver 阶段仍需门禁拒绝写文件')
  assert.equal((await harness.preExecute(agent, TOOL.verification)).kind, 'deny', 'deliver 阶段仍需门禁拒绝运行验证')
})

test('阶段推进被拒时用户能看到运行中断提示', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  // 没有任务单就推进 implement：被拒，并记成一次阶段推进失败。
  const refused = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(refused.ok, false)
  const view = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(view.checkpoint.failure.point, 'stage')
  assert.match(view.status, /failure stage/)

  // 下一步被阻断（模型跳过了门禁），提示留给再下一步。
  const blocked = await harness.preStep(agent, [])
  assert.equal(blocked.kind, 'reject')
  const next = await harness.preStep(agent, [])
  const notice = next.messages.find((message) => message.source?.kind === 'dsh-coding-control')
  assert.ok(notice, '拒绝要以控制消息形式告知用户')
  assert.match(notice.content[0].text, /运行中断|runtime failure/)
  assert.match(notice.content[0].text, /阶段推进|Stage advance/)
  assert.match(notice.content[0].text, /run_verification/)
  assert.ok(
    notice.content[0].text.includes("run_verification({ kind: 'test', scope: 'package' })"),
    '通知正文带上可复制的恢复调用示例',
  )

  // 条件补齐后推进成功，失败标记清除。
  writePlan(harness, agent)
  const advanced = await harness.callTool(TOOL.stage, { stage: 'implement' }, agent)
  assert.equal(advanced.ok, true)
  const cleared = await harness.callTool(TOOL.stage, {}, agent)
  assert.equal(cleared.checkpoint.failure, undefined)
})

test('a worker that ends without a report names the stop reason and the child session', async () => {
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-42',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({ stopReason: 'error', output: [] }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  const result = await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)
  assert.equal(result.ok, false)
  assert.match(result.summary, /the plan worker ended without a report \(stopReason: error\)/u)
  assert.match(result.summary, /child session child-42/u)
  assert.match(result.summary, /re-dispatch/u)
  assert.equal(result.checkpoint.worker.status, 'failed')
  assert.match(result.checkpoint.worker.summary, /stopReason: error/u)
  assert.ok(result.checkpoint.worker.summary.length <= 600, 'worker 记录受 checkpoint 预算约束')

  const rendered = harness.tools.get(TOOL.plan).output.render({}, result)[0].text
  assert.match(rendered, /plan worker did not complete \(error\): the plan worker ended without a report/u)

  // 用户看到的是同一条原因，不再是空的 worker 失败。
  const noticed = await harness.preStep(agent)
  const notice = noticed.messages.map((message) => message.content[0].text).join('\n')
  assert.match(notice, /ended without a report/u)
})

test('every stop reason without a report maps to its own next step', async () => {
  const cases = [
    ['aborted', /cancelled before it reported/u],
    ['max-tokens', /token ceiling/u],
    ['refusal', /declined the task/u],
    ['completed', /without calling structured_output/u],
  ]
  for (const [stopReason, nextStep] of cases) {
    const harness = await createHarness()
    harness.ctx.subagents.startActivation = async (spec) => {
      harness.activations.push(spec)
      return {
        childId: 'child-7',
        name: 'lead/worker',
        messageId: 'm1',
        result: Promise.resolve({ stopReason, output: [] }),
        dispose: async () => {},
      }
    }
    const agent = makeAgent(process.cwd(), harness)
    await created(harness, agent)
    await reachPlan(harness, agent)
    const result = await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)
    assert.equal(result.ok, false, stopReason)
    assert.match(result.summary, new RegExp(`stopReason: ${stopReason}`), stopReason)
    assert.match(result.summary, nextStep, stopReason)
  }
})

test('a worker report that says it failed keeps its own summary', async () => {
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-9',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [],
        structured: { ok: false, summary: 'cannot plan: the workspace has no package manifest', tasks: [] },
      }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  const result = await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)
  assert.equal(result.ok, false)
  assert.equal(result.summary, 'cannot plan: the workspace has no package manifest')
  assert.doesNotMatch(result.summary, /ended without a report/u)
  assert.equal(result.checkpoint.worker.summary, 'cannot plan: the workspace has no package manifest')
})

test('the planner report schema and prompt constrain the report strings', async () => {
  const harness = await createHarness()
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)
  await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)

  const spec = harness.activations.at(-1)
  assert.equal(spec.outputSchema.type, 'object')
  assert.match(spec.outputSchema.properties.summary.description, /two sentences/u)
  assert.match(spec.outputSchema.properties.tasks.items.properties.goal.description, /One sentence/u)
  // 只加了注解：受校验的形状没有变化。
  assert.deepEqual(spec.outputSchema.required, ['ok', 'summary', 'tasks'])
  assert.equal(spec.outputSchema.additionalProperties, false)

  // 宿主的 outputSchema 校验只接受 JSON Schema 子集（dsh-tools 的
  // assertObjectJsonSchema）：多一个 maxLength 之类的关键字就会让整次派发
  // 抛 JsonSchemaError，所以把下发的 schema 钉在这个子集内。
  const allowedSchemaKeywords = new Set([
    'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
    'description', 'title', 'default', 'examples',
  ])
  const walkSchema = (node, path) => {
    for (const key of Object.keys(node)) {
      assert.ok(allowedSchemaKeywords.has(key), `${path}.${key} 不在宿主的 JSON Schema 子集内`)
    }
    for (const [name, child] of Object.entries(node.properties ?? {})) walkSchema(child, `${path}.properties.${name}`)
    if (node.items !== undefined) walkSchema(node.items, `${path}.items`)
    for (const [index, child] of (node.oneOf ?? []).entries()) walkSchema(child, `${path}.oneOf[${index}]`)
  }
  walkSchema(spec.outputSchema, 'outputSchema')

  const prompt = spec.prompt[0].text
  assert.match(prompt, /plain-text message/u)
  assert.match(prompt, /escaped/u)
  assert.match(prompt, /300 characters/u)
})

test('a completed worker that only wrote prose still names the missing report', async () => {
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-51',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'I read the files and could not plan.' }],
      }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  const result = await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)
  assert.equal(result.ok, false)
  assert.match(result.summary, /ended without a report \(stopReason: completed\)/u)
  assert.match(result.summary, /without calling structured_output/u)
  assert.match(result.summary, /child session child-51/u)
  assert.match(result.summary, /I read the files and could not plan\./u)
  assert.match(result.checkpoint.worker.summary, /ended without a report/u)
  assert.ok(result.checkpoint.worker.summary.length <= 600)

  const rendered = harness.tools.get(TOOL.plan).output.render({}, result)[0].text
  assert.match(rendered, /did not complete \(completed\)/u)
  assert.match(rendered, /ended without a report/u)
  assert.match(rendered, /I read the files/u)
})

test('an empty report summary falls back to the stop reason', async () => {
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-52',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [],
        structured: { ok: false, summary: '', tasks: [] },
      }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  const result = await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)
  assert.equal(result.ok, false)
  assert.match(result.summary, /ended without a report \(stopReason: completed\)/u)
  assert.match(result.summary, /child session child-52/u)
  assert.notEqual(result.summary.trim(), '')
  assert.notEqual(result.checkpoint.worker.summary.trim(), '')
})

test('a reported summary is capped before it enters the checkpoint', async () => {
  const long = 'x'.repeat(900)
  const harness = await createHarness()
  harness.ctx.subagents.startActivation = async (spec) => {
    harness.activations.push(spec)
    return {
      childId: 'child-53',
      name: 'lead/worker',
      messageId: 'm1',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [],
        structured: { ok: true, summary: long, tasks: [] },
      }),
      dispose: async () => {},
    }
  }
  const agent = makeAgent(process.cwd(), harness)
  await created(harness, agent)
  await reachPlan(harness, agent)

  const result = await harness.callTool(TOOL.plan, { task: 'plan it' }, agent)
  assert.equal(result.ok, true)
  assert.equal(result.summary, long)
  assert.equal(result.checkpoint.worker.summary.length, 600)
})
