/**
 * Stage machine and policy unit tests. These import the built JavaScript the
 * Host actually runs, so a refactor that only compiles is not enough.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTRACT_REFRESH_STEPS,
  MODE_CONTRACT,
  STAGE_CONTRACT,
  needsFullContract,
  stageContext,
  stageReminder,
  stageSignature,
} from '../lib/core/contract.js'
import {
  CODING_MODES,
  CODING_STAGES,
  IMPLEMENT_TABLE,
  STAGES_BY_MODE,
  TOOL,
  VERIFY_INSTRUCTION_FILE_THRESHOLD,
  VERIFY_INSTRUCTION_TASK_THRESHOLD,
  asCheckpoint,
  asStage,
  entryStage,
  isThirdPartyTool,
  needsWorkspaceInstructions,
  stageAdmits,
  stageInMode,
  toolClass,
} from '../lib/core/stages.js'
import { makeFailure } from '../lib/core/failures.js'
import {
  HANDOFF_ITEMS_LIMIT,
  asHandoff,
  handoffDigest,
  handoffDigestForStep,
  handoffForWorker,
  mergeHandoff,
} from '../lib/core/handoff.js'
import {
  applyMode,
  applyStage,
  checkAdvance,
  checkTool,
  checkpointOf,
  clearRefusal,
  createState,
  recordRefusal,
  recordVerification,
  resetVerification,
  restoreFromView,
  stageToolTable,
  statusLine,
  tableTrim,
} from '../lib/core/state.js'

/** A fresh session state in one mode. */
function state(mode = 'codex') {
  return createState('session-1', mode)
}

/**
 * A recorded handoff, shaped as `coding_handoff` merges it into the state. The
 * delivery fields stay absent / empty until the deliver stage writes them.
 */
function handoffOf(goal = 'fix the bug', acceptance = ['the failing test passes']) {
  return {
    version: 1,
    goal,
    constraints: [],
    acceptance,
    findings: [],
    decisions: [],
    open: [],
    followUps: [],
    tasks: [],
    changes: [],
    updatedAt: Date.now(),
  }
}

/** One verification outcome; a failure unless the overrides say otherwise. */
function outcome(overrides = {}) {
  return {
    passed: false,
    kind: 'test',
    scope: 'package',
    source: 'lead',
    command: 'pnpm test',
    exitCode: 1,
    durationMs: 12,
    failedTests: ['adds numbers'],
    errors: ['expected 3 but got 4'],
    ranAt: Date.now(),
    ...overrides,
  }
}

/** A codex state that already planned, recorded a handoff, and landed an edit. */
function reachedVerify() {
  const current = state()
  current.requirementsObserved = 1
  current.plan = { items: [{ content: 'fix the bug', status: 'in_progress' }], at: Date.now() }
  current.handoff = handoffOf()
  current.edits = 2
  applyStage(current, 'plan', 'test')
  applyStage(current, 'implement', 'test')
  applyStage(current, 'verify', 'test')
  return current
}

test('mode stage sets are fixed', () => {
  assert.deepEqual(STAGES_BY_MODE.auto, ['requirements'])
  assert.deepEqual(STAGES_BY_MODE.consult, ['requirements', 'plan', 'deliver'])
  assert.deepEqual(STAGES_BY_MODE.review, ['requirements', 'verify', 'deliver'])
  assert.deepEqual(STAGES_BY_MODE.codex, ['requirements', 'plan', 'implement', 'verify', 'deliver'])
  assert.equal(entryStage('auto'), 'requirements')
  assert.equal(entryStage('codex'), 'requirements')
})

test('verify loads repository instructions only for a complex codex run', () => {
  const demand = (mode, taskCount, changedFiles) => needsWorkspaceInstructions({ mode, taskCount, changedFiles })
  assert.equal(demand('codex', 1, 1), false, 'one task over one file does not earn a whole AGENTS.md')
  assert.equal(
    demand('codex', VERIFY_INSTRUCTION_TASK_THRESHOLD, 0),
    true,
    'dependent sub-tasks need the repository rules',
  )
  assert.equal(
    demand('codex', 0, VERIFY_INSTRUCTION_FILE_THRESHOLD),
    true,
    'a broad change needs the repository rules',
  )
  assert.equal(demand('review', 5, 5), false, 'review verifies existing behavior, so it never injects')
  assert.equal(demand('consult', 2, 3), false)
  assert.equal(demand('auto', 2, 3), false)
})

test('auto mode chooses a workflow from requirements with a non-blocking refusal', () => {
  const current = state('auto')
  const refused = checkAdvance(current, 'plan')
  assert.equal(refused.ok, false)
  assert.equal(refused.soft, true)
  assert.match(refused.reason, /coding_mode/)

  // Choosing a concrete mode keeps requirements and opens that mode's stages.
  assert.equal(applyMode(current, 'consult'), 'requirements')
  assert.equal(checkAdvance(current, 'deliver').ok, true)
})

test('switching back to auto resets a concrete stage to requirements', () => {
  const current = state()
  current.plan = { items: [{ content: 'x', status: 'in_progress' }], at: Date.now() }
  applyStage(current, 'implement', 'test')
  assert.equal(applyMode(current, 'auto'), 'requirements')
})

test('plan stage denies apply_patch with an actionable reason', () => {
  const current = state()
  current.requirementsObserved = 2
  current.handoff = handoffOf()
  const check = checkAdvance(current, 'plan')
  assert.equal(check.ok, true)
  applyStage(current, 'plan', 'test')

  const verdict = checkTool(current, 'apply_patch')
  assert.ok(verdict.deny, 'apply_patch must be denied in plan')
  assert.match(verdict.deny, /not available in the plan stage/)
  assert.match(verdict.deny, /delegate_implement/)
  // The denial is a rule, not a question: no ask branch exists in this API.
  assert.equal('ask' in verdict, false)
})

test('isThirdPartyTool excludes official host tools, dsh-coding tools, and run_code', () => {
  const classified = [
    'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'job_output', 'job_list', 'skill',
    'list_agents', 'list_subagent_models', 'todo_write', 'write', 'edit', 'apply_patch', 'bash', 'pwsh',
    'job_kill', 'terminal_open', 'terminal_read', 'terminal_signal', 'run_verification', 'delegate_verify',
    'delegate_implement', 'delegate_plan', 'coding_stage', 'coding_mode', 'coding_reasoning', 'coding_handoff',
  ]
  for (const name of classified) {
    assert.notEqual(toolClass(name), undefined, `${name} is a classified tool`)
    assert.equal(isThirdPartyTool(name), false, `${name} is not third-party`)
  }
  // DSH 0.3.0-rc.1/rc.4 官方 tool-catalog 的全部 86 个名字 + @deepseek-ai/dsh-cua 动态工具。
  const officialCatalog = [
    'apply_patch', 'ask_user_question', 'bash', 'change_host', 'cordis_inspect', 'create_goal',
    'document_convert', 'document_recalculate', 'document_render', 'edit', 'enter_worktree', 'exit_plan_mode',
    'exit_worktree', 'get_goal', 'glob', 'grep', 'im_history', 'im_members', 'im_read', 'im_read_file',
    'im_read_image', 'im_reply', 'im_send', 'im_send_file', 'interrupt_agent', 'job_kill', 'job_list', 'job_output',
    'list_agents', 'list_host', 'list_mcp_resource_templates', 'list_mcp_resources', 'list_session',
    'list_subagent_models', 'list_workspace', 'load_workspace_dependencies', 'lsp', 'plugin_manager', 'plugin_market',
    'present', 'pwsh', 'ralph', 'read', 'read_image', 'read_mcp_resource', 'run_code', 'schedule_create',
    'schedule_edit', 'schedule_list', 'schedule_view', 'send_message', 'session_event_read', 'session_event_search',
    'session_event_trace', 'session_search', 'session_send_message', 'session_trace', 'skill', 'stagehand_act',
    'stagehand_extract', 'stagehand_navigate', 'stagehand_observe', 'stagehand_screenshot', 'stagehand_tabs',
    'str_replace_editor', 'subagent', 'subagent_oar', 'team_task_create', 'team_task_get', 'team_task_list',
    'team_task_update', 'terminal_close', 'terminal_list', 'terminal_open', 'terminal_read', 'terminal_send',
    'terminal_signal', 'todo_write', 'update_goal', 'user_terminal_list', 'user_terminal_read', 'wait_agent',
    'web_fetch', 'web_search', 'workflow', 'write',
  ]
  const cuaTools = ['cua', 'cua_run_code']
  assert.equal(officialCatalog.length, 86, 'the official catalog covers all 86 rc.1/rc.4 tool names')
  assert.equal(new Set([...officialCatalog, ...cuaTools]).size, 88, 'the 86 catalog tools plus 2 CUA tools are distinct')
  for (const name of [...officialCatalog, ...cuaTools]) {
    assert.equal(isThirdPartyTool(name), false, `${name} is an official tool`)
    if (!classified.includes(name)) {
      assert.equal(toolClass(name), undefined, `${name} has no stage class`)
    }
  }
  assert.equal(isThirdPartyTool('subagent_fork'), false, 'the legacy official alias stays official')
  assert.equal(toolClass('subagent_fork'), undefined, 'subagent_fork has no stage class')
  for (const name of Object.values(TOOL)) {
    assert.equal(isThirdPartyTool(name), false, `${name} is owned by dsh-coding`)
  }
  assert.equal(isThirdPartyTool('run_code'), false, 'run_code is reserved for the P1 PTC boundary')
  assert.equal(isThirdPartyTool('some_plugin_tool'), true)
  assert.equal(isThirdPartyTool('some_plugin_tool_2'), true)
})

test('P2 official tools pass checkTool in every mode and stage while third-party tools stay denied', () => {
  // Names the narrow legacy official list wrongly treated as third-party.
  const previouslyBlocked = [
    'cua_run_code', 'cua', 'ask_user_question', 'exit_plan_mode', 'schedule_create', 'plugin_manager',
    'str_replace_editor',
  ]
  for (const mode of CODING_MODES) {
    for (const stage of CODING_STAGES) {
      const where = `${mode}/${stage}`
      const current = state(mode)
      current.stage = stage
      for (const name of previouslyBlocked) {
        assert.equal(toolClass(name), undefined, `${name} stays unclassified in ${where}`)
        assert.deepEqual(checkTool(current, name), {}, `${name} is allowed with options omitted in ${where}`)
        for (const options of [
          {},
          { allowThirdPartyTools: false },
          { allowThirdPartyTools: false, thirdPartyWriteToolWhitelist: [name] },
          { allowThirdPartyTools: true },
          { allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: [] },
          { allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: ['some_other_tool'] },
        ]) {
          assert.deepEqual(
            checkTool(current, name, options),
            {},
            `${name} is allowed with ${JSON.stringify(options)} in ${where}`,
          )
        }
      }
      // P1 stays first: no options shape or whitelist admits run_code.
      const expected = checkTool(current, 'run_code').deny
      assert.equal(typeof expected, 'string', `run_code is denied by default in ${where}`)
      for (const options of [
        {},
        { allowThirdPartyTools: false },
        { allowThirdPartyTools: false, thirdPartyWriteToolWhitelist: ['run_code'] },
        { allowThirdPartyTools: true },
        { allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: ['run_code'] },
      ]) {
        assert.equal(
          checkTool(current, 'run_code', options).deny,
          expected,
          `run_code keeps its P1 denial with ${JSON.stringify(options)} in ${where}`,
        )
      }
      // A genuinely third-party name keeps the default denial next to the official tools.
      assert.equal(typeof checkTool(current, 'some_plugin_tool').deny, 'string', `third-party stays denied in ${where}`)
    }
  }
})

test('third-party tools need the master switch and an exact whitelist in every mode and stage', () => {
  const tool = 'some_plugin_tool'
  for (const mode of CODING_MODES) {
    for (const stage of CODING_STAGES) {
      const where = `${mode}/${stage}`
      const current = state(mode)
      current.stage = stage

      // No options, or an explicit false switch: fail closed regardless of whitelist.
      const fallback = checkTool(current, tool)
      assert.equal(typeof fallback.deny, 'string', `default deny in ${where}`)
      assert.match(fallback.deny, /allowThirdPartyTools/, `the master switch is named in ${where}`)
      assert.match(fallback.deny, /third-party/i, `the reason names third-party tools in ${where}`)
      assert.match(fallback.deny, /built-in|dsh-coding/i, `official tools are unaffected in ${where}`)
      assert.match(fallback.deny, /whitelist/i, `the whitelist is named as the second step in ${where}`)
      assert.equal('ask' in fallback, false, `the default denial is not an ask in ${where}`)
      assert.deepEqual(Object.keys(fallback), ['deny'], `the verdict is deny-only in ${where}`)
      assert.equal(toolClass(tool), undefined, `${tool} stays unclassified in ${where}`)
      assert.deepEqual(checkTool(current, tool, {}), fallback, `empty options fail closed in ${where}`)
      assert.deepEqual(
        checkTool(current, tool, { allowThirdPartyTools: false, thirdPartyWriteToolWhitelist: [tool] }),
        fallback,
        `the master switch overrides a whitelist hit in ${where}`,
      )

      // Master switch on, but the whitelist is empty or lacks the exact name.
      const missing = checkTool(current, tool, { allowThirdPartyTools: true })
      assert.equal(typeof missing.deny, 'string', `empty whitelist denies in ${where}`)
      assert.match(missing.deny, /thirdPartyWriteToolWhitelist/, `the whitelist is named in ${where}`)
      assert.match(missing.deny, /exact/i, `the match is exact in ${where}`)
      assert.match(missing.deny, /write/i, `third-party tools are treated as writes in ${where}`)
      assert.equal('ask' in missing, false, `the empty-whitelist denial is not an ask in ${where}`)
      assert.deepEqual(Object.keys(missing), ['deny'], `the verdict is deny-only in ${where}`)
      assert.deepEqual(
        checkTool(current, tool, { allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: [] }),
        missing,
        `an explicit empty whitelist denies in ${where}`,
      )
      for (const whitelist of [['other_plugin_tool'], [` ${tool} `], [`${tool} `], [tool.toUpperCase()], ['']]) {
        const verdict = checkTool(current, tool, { allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: whitelist })
        assert.deepEqual(verdict, missing, `${JSON.stringify(whitelist)} does not match exactly in ${where}`)
        assert.equal('ask' in verdict, false, `a near miss is denied, not asked in ${where}`)
      }

      // Only the explicit on-switch plus an exact whitelist entry admits the call.
      assert.deepEqual(
        checkTool(current, tool, { allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: [tool] }),
        {},
        `an exact whitelist hit is allowed in ${where}`,
      )
      assert.equal(
        checkTool(current, tool, {
          allowThirdPartyTools: true,
          thirdPartyWriteToolWhitelist: ['other_plugin_tool', tool],
        }).deny,
        undefined,
        `a later exact entry also admits the tool in ${where}`,
      )
    }
  }
})

test('run_code keeps its P1 PTC denial even when whitelisted as a third-party tool', () => {
  for (const mode of CODING_MODES) {
    for (const stage of CODING_STAGES) {
      const current = state(mode)
      current.stage = stage
      const expected = checkTool(current, 'run_code').deny
      const verdict = checkTool(current, 'run_code', {
        allowThirdPartyTools: true,
        thirdPartyWriteToolWhitelist: ['run_code'],
      })
      assert.equal(verdict.deny, expected, `P1 keeps priority over the P2 whitelist in ${mode}/${stage}`)
      assert.match(verdict.deny, /PTC/, `the PTC root is named in ${mode}/${stage}`)
      assert.match(verdict.deny, /run_code/, `run_code is named in ${mode}/${stage}`)
      assert.match(verdict.deny, /native/i, `native tools are named in ${mode}/${stage}`)
      assert.equal('ask' in verdict, false, `the PTC denial is not an ask in ${mode}/${stage}`)
      assert.deepEqual(Object.keys(verdict), ['deny'], `the PTC verdict is deny-only in ${mode}/${stage}`)
    }
  }
})

test('the reserved PTC root entry run_code is always denied without asking', () => {
  for (const mode of CODING_MODES) {
    for (const stage of CODING_STAGES) {
      const current = state(mode)
      current.stage = stage
      const verdict = checkTool(current, 'run_code')
      assert.equal(typeof verdict.deny, 'string', `run_code must be denied in ${mode}/${stage}`)
      assert.match(verdict.deny, /PTC/, `the denial names the PTC root in ${mode}/${stage}`)
      assert.match(verdict.deny, /run_code/, `the denial names run_code in ${mode}/${stage}`)
      assert.match(verdict.deny, /native/i, `the denial points back to native tools in ${mode}/${stage}`)
      assert.doesNotMatch(verdict.deny, /ask/i, `the denial is a rule, not an approval question in ${mode}/${stage}`)
      assert.equal('ask' in verdict, false, `the verdict carries no ask key in ${mode}/${stage}`)
      assert.deepEqual(Object.keys(verdict), ['deny'], `the verdict is deny-only in ${mode}/${stage}`)
    }
  }
})

test('implement gate requires a structured task list', () => {
  const current = state()
  current.handoff = handoffOf()
  const refused = checkAdvance(current, 'implement')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /todo_write/)

  current.plan = { items: [{ content: 'do the thing', status: 'in_progress' }], at: Date.now() }
  assert.equal(checkAdvance(current, 'implement').ok, true)
})

/** A four-item task list, the smallest list the planner gate calls complex. */
function complexPlan(contents = ['a', 'b', 'c', 'd']) {
  return { items: contents.map(content => ({ content, status: 'in_progress' })), at: Date.now() }
}

test('codex requires the planner for a complex task list', () => {
  const current = state()
  current.handoff = handoffOf()
  current.plan = complexPlan()

  // More than three items is the only machine-checkable complexity signal: the
  // planner must have been dispatched before implement.
  const refused = checkAdvance(current, 'implement')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /delegate_plan/)
  assert.doesNotMatch(refused.reason, /pro model/, 'the refusal names the configured route, not a fixed pro model')

  // A small single-file change (three items or fewer) skips the gate.
  current.plan = complexPlan(['a', 'b', 'c'])
  assert.equal(checkAdvance(current, 'implement').ok, true)

  // A recorded attempt opens the gate whatever the outcome was.
  current.plan = complexPlan()
  current.planner = { route: 'deepseek-account/deepseek-v4-pro', outcome: 'completed', at: Date.now() }
  assert.equal(checkAdvance(current, 'implement').ok, true)

  const failedAttempt = state()
  failedAttempt.handoff = handoffOf()
  failedAttempt.plan = complexPlan()
  failedAttempt.planner = { route: 'deepseek-account/deepseek-v4-pro', outcome: 'failed', at: Date.now() }
  assert.equal(checkAdvance(failedAttempt, 'implement').ok, true, 'a failed dispatch still counts as an attempt')

  // A lead that already runs the planner route needs no planner worker.
  const leadIsPlanner = state()
  leadIsPlanner.plan = complexPlan()
  assert.equal(checkAdvance(leadIsPlanner, 'implement', { leadIsPlanner: true }).ok, true)

  // `requirePlanner: off` switches the whole gate off.
  const disabled = state()
  disabled.plan = complexPlan()
  assert.equal(checkAdvance(disabled, 'implement', { plannerGate: false }).ok, true)
})

test('the planner gate never replaces the mode stage set', () => {
  const current = state('consult')
  current.plan = complexPlan()
  const refused = checkAdvance(current, 'implement')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /not part of consult mode/, 'the stage-set refusal wins')
  assert.doesNotMatch(refused.reason, /delegate_plan/)
})

test('verify gate requires a landed worker edit', () => {
  const current = state()
  current.plan = { items: [{ content: 'x', status: 'in_progress' }], at: Date.now() }
  current.handoff = handoffOf()
  applyStage(current, 'plan', 'test')
  applyStage(current, 'implement', 'test')
  const refused = checkAdvance(current, 'verify')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /delegate_implement/)

  current.edits = 2
  assert.equal(checkAdvance(current, 'verify').ok, true)
})

test('deliver is refused while the last verification failed', () => {
  const current = state()
  current.plan = { items: [{ content: 'x', status: 'in_progress' }], at: Date.now() }
  current.handoff = handoffOf()
  current.edits = 1
  applyStage(current, 'verify', 'test')
  current.verification = {
    passed: false,
    kind: 'test',
    scope: 'package',
    source: 'lead',
    command: 'pnpm test',
    exitCode: 1,
    durationMs: 12,
    failedTests: ['adds numbers'],
    errors: ['expected 3 but got 4'],
    ranAt: Date.now(),
  }
  const refused = checkAdvance(current, 'deliver')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /verification has not passed/)
  // The refusal carries a copyable recovery call, not only the condition.
  assert.match(refused.reason, /run_verification\(\{ kind: 'test', scope: 'package' \}\)/)

  current.verification = { ...current.verification, passed: true, exitCode: 0, failedTests: [], errors: [] }
  assert.equal(checkAdvance(current, 'deliver').ok, true)
})

test('consult mode has no implement or verify stage', () => {
  const current = state('consult')
  assert.equal(checkAdvance(current, 'implement').ok, false)
  assert.equal(checkAdvance(current, 'verify').ok, false)
  assert.equal(stageInMode('consult', 'deliver'), true)
})

test('review mode refuses delivery until a verification is recorded', () => {
  const current = state('review')
  assert.equal(current.mode, 'review')
  // A fresh review state has not run a check: deliver reports nothing yet.
  assert.equal(current.verification, undefined)
  const refused = checkAdvance(current, 'deliver')
  assert.equal(refused.ok, false)
  assert.ok(refused.reason.startsWith('review mode delivers findings'), refused.reason)
  assert.match(refused.reason, /run_verification\(\{ kind: 'test', scope: 'package' \}\)/)

  // Any recorded outcome is the evidence review delivers from.
  current.verification = outcome()
  assert.equal(checkAdvance(current, 'deliver').ok, true)
})

test('the verify contract points at run_verification and rules out shell evidence', () => {
  const verify = STAGE_CONTRACT.verify
  assert.ok(verify.includes('run_verification'), 'the verify contract names the tool')
  assert.ok(
    verify.includes("run_verification({ kind: 'test', scope: 'package' })"),
    'the verify contract spells out one copyable call',
  )
  assert.match(verify, /same command as `package`/u, 'the verify contract says targeted falls back to package')
  assert.match(verify, /run one, not both/u, 'the verify contract forbids running targeted and package twice')
  assert.match(verify, /shell/i, 'the verify contract says what the shell is for')
  assert.match(verify, /do not count|evidence/i, 'the verify contract rules the shell out of the evidence')
})

test('the implement contract asks for doc updates when public behavior changes', () => {
  const implement = STAGE_CONTRACT.implement
  assert.match(implement, /public behavior/i, '实现契约要说明何时需要更新文档')
  assert.match(implement, /docs/i, '实现契约要点明文档位置')
  assert.match(implement, /internal refactors?/i, '实现契约要说明内部重构与只改测试不需要')
})

test('the plan contract splits work larger than ten sub-tasks into rounds', () => {
  const plan = STAGE_CONTRACT.plan
  assert.match(plan, /ten sub-tasks/i, '规划契约要给出拆轮的规模阈值')
  assert.match(plan, /rounds/i, '规划契约要点明按轮执行')
  assert.match(plan, /coding_handoff/, '规划契约要把剩余轮次写进交接记录')
  assert.match(plan, /\/coding memory open/, '规划契约要说明下一轮如何接手')
  assert.match(plan, /\beight\b/i, '规划契约要提醒 handoff 任务清单上限')
})

test('the requirements contract tells the model to ask instead of guessing', () => {
  const requirements = STAGE_CONTRACT.requirements
  assert.match(requirements, /reads several ways/i, '需求契约要列出多种解读')
  assert.match(requirements, /contradict/i, '需求契约要发现矛盾先停')
  assert.match(requirements, /`decisions`/, '需求契约要求把选定解读写进 decisions')
  assert.match(requirements, /`findings`/, '需求契约要求把假设写进 findings')
})

test('the plan contract rules out one-off abstractions and names the check', () => {
  const plan = STAGE_CONTRACT.plan
  assert.match(plan, /one-off/i, '规划契约要点明一次性需求不做抽象')
  assert.match(plan, /no future-proofing/i, '规划契约要点明白不为未来预留')
  assert.match(plan, /reproduces/i, '规划契约要把缺陷转成复现检查')
  assert.match(plan, /`acceptance`/, '规划契约要求把检查写成 acceptance')
})

test('the implement contract carries the edit discipline into the brief', () => {
  const implement = STAGE_CONTRACT.implement
  assert.match(implement, /brief/, '实现契约要求把纪律带进 brief')
  assert.match(implement, /existing style/i, '实现契约要求匹配现有风格')
  assert.match(implement, /dead code/i, '实现契约要求死代码只报告不删除')
})

test('the verify contract checks the declared acceptance, not just a green run', () => {
  const verify = STAGE_CONTRACT.verify
  assert.match(verify, /red to green/i, '验证契约要给红转绿口径')
  assert.match(verify, /never exercised/i, '验证契约要点明没触达改动的绿灯不算证据')
})

test('the deliver contract reports against the record', () => {
  assert.match(STAGE_CONTRACT.deliver, /acceptance/, '交付契约要对验收逐条交代')
  assert.match(STAGE_CONTRACT.deliver, /new session/i, '交付契约要提示为下一个任务开新会话')
  assert.match(STAGE_CONTRACT.deliver, /\/coding memory/, '交付契约要提到一键生成交接文档')
})

test('the codex mode contract says artifacts move between stages', () => {
  assert.match(MODE_CONTRACT.codex, /written artifact/i, 'codex 模式契约要点明阶段之间传递产物')
})

test('a refused advance is recorded once and cleared once', () => {
  const current = state()
  recordRefusal(current, 'implement', 'no task list')
  assert.equal(current.refusal.target, 'implement')
  assert.equal(clearRefusal(current), 'no task list')
  assert.equal(clearRefusal(current), undefined)
})

test('switching to a narrower mode resets an unsupported stage', () => {
  const current = state()
  current.plan = { items: [{ content: 'x', status: 'in_progress' }], at: Date.now() }
  applyStage(current, 'implement', 'test')
  assert.equal(current.stage, 'implement')
  const stage = applyMode(current, 'consult')
  assert.equal(stage, 'requirements')
  assert.equal(current.transitions.at(-1).reason, 'mode switched to consult')
})

test('the implement table is exactly the delegation set', () => {
  assert.deepEqual([...tableTrim('implement')].sort(), [...IMPLEMENT_TABLE].sort())
  assert.equal(IMPLEMENT_TABLE.includes(TOOL.implement), true)
  assert.equal(IMPLEMENT_TABLE.includes(TOOL.handoff), true, 'the handoff verb survives the trim')
  assert.equal(IMPLEMENT_TABLE.includes('bash'), true, 'the lead keeps a shell while implementing')
  assert.equal(IMPLEMENT_TABLE.includes('pwsh'), true, 'the Windows shell stays in the table too')
  assert.equal(IMPLEMENT_TABLE.includes('apply_patch'), false)
  assert.equal(IMPLEMENT_TABLE.includes('edit'), false)
  assert.equal(IMPLEMENT_TABLE.includes('write'), false)
  assert.equal(tableTrim('requirements'), undefined)
})

test('stageToolTable 只有 implement 一档裁剪，其余阶段不安装限制', () => {
  // 本 agent scope 实际注册的工具名：编码工具 + 一个类未知的第三方工具。
  const known = [
    'read', 'grep', 'run_verification', 'delegate_verify', 'delegate_plan', 'delegate_implement',
    'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'todo_write', 'coding_stage', 'coding_mode',
    'coding_reasoning', 'coding_handoff', 'third_party_tool',
  ]

  // 请求的 tools 数组排在 messages 之前，任何一个阶段的集合变化都会让整段对话前缀缓存失效；
  // 所以只有 implement 裁剪，verify / deliver 的命令边界交给门禁，不体现在工具表里。
  for (const stage of ['requirements', 'plan', 'verify', 'deliver']) {
    assert.equal(stageToolTable(stage, known), undefined, `${stage} 阶段不安装限制`)
  }
  assert.deepEqual([...stageToolTable('implement', known)].sort(), [...IMPLEMENT_TABLE].sort())
  // deprecated 的 tableTrim 与新行为一致：只有 implement 返回表。
  assert.equal(tableTrim('verify'), undefined)
  assert.equal(tableTrim('deliver'), undefined)
})

test('stage admissions stay in sync with the tool classes', () => {
  assert.equal(stageAdmits('implement', 'delegate'), true)
  assert.equal(stageAdmits('implement', 'write'), false)
  assert.equal(toolClass(TOOL.handoff), 'stage')
  assert.equal(stageAdmits('requirements', 'stage'), true, 'the handoff verb is available in every stage')
  assert.equal(stageAdmits('verify', 'verify'), true)
  assert.equal(stageAdmits('verify', 'write'), false)
  assert.equal(stageAdmits('deliver', 'write'), false)
  assert.equal(stageAdmits('implement', 'exec'), true, 'the lead runs installs and git itself')
  assert.equal(stageAdmits('verify', 'exec'), true, 'verify may reproduce a failure directly')
  assert.equal(stageAdmits('deliver', 'exec'), false, 'delivery reports without running commands')
  assert.equal(stageAdmits('verify', 'plan'), true, 'verify can close a finished step')
  assert.equal(stageAdmits('deliver', 'plan'), true, 'deliver can close the last step')
  assert.equal(stageAdmits('requirements', 'plan'), false, 'the plan gate still starts in plan')
})

test('the lead holds a shell in implement and verify but not in deliver', () => {
  const implement = state()
  implement.stage = 'implement'
  assert.equal(checkTool(implement, 'bash').deny, undefined)
  assert.equal(checkTool(implement, 'pwsh').deny, undefined)

  const verify = state()
  verify.stage = 'verify'
  assert.equal(checkTool(verify, 'bash').deny, undefined)

  const deliver = state()
  deliver.stage = 'deliver'
  const denied = checkTool(deliver, 'bash').deny
  assert.equal(typeof denied, 'string')
  assert.ok(denied.includes('run_verification'), denied)
})

test('verify and deliver admit todo_write but requirements does not', () => {
  const verify = state()
  verify.stage = 'verify'
  assert.equal(checkTool(verify, 'todo_write').deny, undefined)

  const deliver = state()
  deliver.stage = 'deliver'
  assert.equal(checkTool(deliver, 'todo_write').deny, undefined)

  const requirements = state()
  assert.match(checkTool(requirements, 'todo_write').deny, /not available in the requirements stage/)
})

test('checkpoint carries the whole state and validates strictly', () => {
  const current = state()
  current.requirementsObserved = 1
  current.plan = {
    items: [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'in_progress' },
    ],
    at: Date.now(),
  }
  current.files = new Set(['src/b.ts', 'src/a.ts'])
  current.edits = 2
  const checkpoint = checkpointOf(current)
  assert.equal(checkpoint.v, 1)
  assert.equal(checkpoint.planItems, 2)
  assert.equal(checkpoint.openPlanItems, 1)
  assert.equal(checkpoint.verifyAttempts, 0, 'a fresh session has spent none of the retry budget')
  assert.deepEqual(checkpoint.files, ['src/a.ts', 'src/b.ts'], 'the reported paths are distinct and sorted')
  assert.deepEqual(checkpoint.allowedStages, [...STAGES_BY_MODE.codex])
  assert.deepEqual(asCheckpoint(JSON.parse(JSON.stringify(checkpoint))), checkpoint)
  assert.deepEqual(asCheckpoint({ ...checkpoint, files: ['src/a.ts'] }).files, ['src/a.ts'])
  assert.equal(asCheckpoint({ ...checkpoint, files: ['src/a.ts', 2] }), undefined, 'only string paths are files')
  assert.equal(asCheckpoint({ ...checkpoint, files: '' }), undefined)
  // A checkpoint written before `files` existed still parses: the field is optional.
  assert.equal('files' in asCheckpoint({ ...checkpoint, files: undefined }), false)
  assert.equal(asCheckpoint({ ...checkpoint, v: 2 }), undefined)
  assert.equal(asCheckpoint({ ...checkpoint, stage: 'shipping' }), undefined)
  assert.equal(asCheckpoint(null), undefined)
})

test('status line states the facts the model needs', () => {
  const current = state()
  current.edits = 3
  const line = statusLine(current)
  assert.match(line, /stage requirements/)
  assert.match(line, /verification not run/)
  assert.match(line, /files changed 3/)
  assert.match(line, /handoff goal=missing, acceptance=0/)

  current.handoff = handoffOf()
  assert.match(statusLine(current), /handoff goal=set, acceptance=1/)

  // A failed attempt is counted in the line the model reads every step.
  current.verification = outcome()
  current.verificationAttempts = 1
  assert.match(statusLine(current), /FAILED .*attempt 1/)

  // A spent budget is BLOCKED, and a blocked delivery says so on its own line.
  current.stage = 'deliver'
  current.verifyBlocked = { attempts: 2, reason: 'retry budget exhausted', at: 1 }
  current.deliveryBlocked = true
  const blocked = statusLine(current)
  assert.match(blocked, /verification BLOCKED after 2 attempts/)
  assert.match(blocked, /delivery BLOCKED/)
})

test('restoring from the durable projection keeps the recorded evidence', () => {
  const current = state('codex')
  restoreFromView(current, {
    mode: 'codex',
    stage: 'implement',
    updatedAt: 50,
    plan: [{ content: 'fix the bug', status: 'in_progress' }],
    checkpoint: {
      v: 1,
      runId: 's:9',
      turn: 2,
      step: 4,
      mode: 'codex',
      stage: 'implement',
      allowedStages: [...STAGES_BY_MODE.codex],
      planItems: 1,
      openPlanItems: 1,
      edits: 3,
      verification: {
        passed: true,
        kind: 'test',
        scope: 'package',
        source: 'lead',
        command: 'pnpm test',
        exitCode: 0,
        durationMs: 1,
        failedTests: [],
        errors: [],
        ranAt: 40,
      },
      // The handoff a resumed codex run needs to enter verify and deliver.
      handoff: handoffOf('fix the bug', ['the failing test passes']),
      updatedAt: 40,
    },
  })
  assert.equal(current.stage, 'implement')
  assert.equal(current.runId, 's:9')
  assert.equal(current.edits, 3)
  // This checkpoint predates `files`, so its total becomes the inherited floor.
  assert.equal(current.baseEdits, 3)
  assert.equal(current.files.size, 0)
  assert.equal(current.plan.items[0].content, 'fix the bug')
  assert.equal(current.handoff.goal, 'fix the bug')
  assert.equal(checkAdvance(current, 'verify').ok, true, 'the restored edit count satisfies the verify gate')
  assert.equal(checkAdvance(current, 'deliver').ok, true, 'the restored verification satisfies the deliver gate')

  const narrowed = state('consult')
  restoreFromView(narrowed, { mode: 'consult', stage: 'implement', plan: [], checkpoint: null, updatedAt: 1 })
  assert.equal(narrowed.stage, 'requirements', 'a stage the mode does not open resets to its entry stage')
})

test('restoring a checkpoint that carries files resumes the distinct set', () => {
  const current = state('codex')
  restoreFromView(current, {
    mode: 'codex',
    stage: 'implement',
    updatedAt: 60,
    plan: [{ content: 'fix the bug', status: 'in_progress' }],
    checkpoint: {
      v: 1,
      runId: 's:10',
      turn: 3,
      step: 5,
      mode: 'codex',
      stage: 'implement',
      allowedStages: [...STAGES_BY_MODE.codex],
      planItems: 1,
      openPlanItems: 1,
      edits: 2,
      files: ['src/a.ts', 'src/b.ts'],
      updatedAt: 55,
    },
  })
  assert.equal(current.edits, 2)
  assert.equal(current.baseEdits, 0, 'a checkpoint with a files list needs no inherited floor')
  assert.deepEqual([...current.files].sort(), ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(checkpointOf(current).files, ['src/a.ts', 'src/b.ts'], 'the resumed set rides the next checkpoint')
  assert.equal(statusLine(current).includes('files changed 2'), true)
})

test('delegate_plan is a plan-stage delegation verb', () => {
  assert.equal(toolClass('delegate_plan'), 'delegate')
  assert.equal(stageAdmits('plan', 'delegate'), true)
  assert.equal(stageAdmits('requirements', 'delegate'), false)
  assert.equal(stageAdmits('implement', 'delegate'), true)
})

test('legacy recon values parse as the requirements stage', () => {
  assert.equal(asStage('requirements'), 'requirements')
  assert.equal(asStage('recon'), 'requirements')
  assert.equal(asStage('shipping'), undefined)

  const current = state()
  const checkpoint = asCheckpoint({
    ...checkpointOf(current),
    stage: 'recon',
    allowedStages: ['recon', 'plan', 'implement', 'verify', 'deliver'],
  })
  assert.equal(checkpoint.stage, 'requirements')
  assert.deepEqual(checkpoint.allowedStages, ['requirements', 'plan', 'implement', 'verify', 'deliver'])
})

test('a checkpoint accepts a plan worker record', () => {
  const current = state()
  current.worker = { role: 'plan', status: 'completed', startedAt: 1, finishedAt: 2, summary: 'planned' }
  const checkpoint = asCheckpoint(JSON.parse(JSON.stringify(checkpointOf(current))))
  assert.equal(checkpoint.worker.role, 'plan')
})

test('a checkpoint carries the planner attempt and rejects a malformed one', () => {
  const current = state()
  current.planner = { route: 'deepseek-account/deepseek-v4-pro', outcome: 'completed', at: 42 }
  const checkpoint = checkpointOf(current)
  assert.deepEqual(checkpoint.planner, current.planner)

  // The checkpoint is durable JSON: the attempt must survive the round trip,
  // or a resumed session would ask for the planner a second time.
  const parsed = asCheckpoint(JSON.parse(JSON.stringify(checkpoint)))
  assert.ok(parsed)
  assert.deepEqual(parsed.planner, current.planner)

  // A present but illegal attempt is a corrupt checkpoint, unlike an absent one.
  assert.equal(asCheckpoint({ ...checkpoint, planner: { route: 1 } }), undefined)
  assert.equal(asCheckpoint({ ...checkpoint, planner: { route: 'x', outcome: 'done', at: 1 } }), undefined)
  assert.equal(asCheckpoint({ ...checkpoint, planner: { route: 'x', outcome: 'failed', at: 'x' } }), undefined)

  // A checkpoint written before `planner` existed reads as "never attempted".
  const legacy = { ...checkpoint }
  delete legacy.planner
  assert.equal('planner' in asCheckpoint(legacy), false)

  // A session that never dispatched the planner emits no such field at all, so
  // the gate stays closed only by the missing attempt, never by a null record.
  const plain = JSON.parse(JSON.stringify(checkpointOf(state())))
  const parsedPlain = asCheckpoint(plain)
  assert.ok(parsedPlain, 'a checkpoint without a planner attempt still parses')
  assert.equal('planner' in parsedPlain, false)
})

test('restoring a checkpoint resumes the recorded planner attempt', () => {
  const recorded = state('codex')
  recorded.planner = { route: 'deepseek-account/deepseek-v4-pro', outcome: 'failed', at: 77 }

  const current = state('codex')
  restoreFromView(current, {
    mode: 'codex',
    stage: 'plan',
    updatedAt: 80,
    plan: complexPlan().items,
    checkpoint: asCheckpoint(checkpointOf(recorded)),
  })
  assert.equal(current.stage, 'plan')
  assert.deepEqual(current.planner, recorded.planner)
  assert.match(statusLine(current), /planner failed/)
  assert.equal(checkAdvance(current, 'implement').ok, true, 'the resumed attempt keeps the gate open')
})

test('codex plan gate requires a recorded goal', () => {
  const current = state()
  current.requirementsObserved = 2

  // Inspecting the workspace is not enough: the planner only receives the handoff.
  const refused = checkAdvance(current, 'plan')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /coding_handoff/)

  current.handoff = handoffOf()
  assert.equal(checkAdvance(current, 'plan').ok, true, 'the recorded goal opens plan')
})

test('codex verify gate requires a definition of done', () => {
  const current = state()
  current.plan = { items: [{ content: 'fix the bug', status: 'in_progress' }], at: Date.now() }
  current.handoff = handoffOf('fix the bug', [])
  current.edits = 2

  const refused = checkAdvance(current, 'verify')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /acceptance|definition of done/)

  current.handoff = handoffOf()
  assert.equal(checkAdvance(current, 'verify').ok, true, 'an acceptance check opens verify')
})

test('deliver requires a complete handoff once the verification passed', () => {
  const current = reachedVerify()
  current.verification = outcome({ passed: true, exitCode: 0, failedTests: [], errors: [] })
  assert.equal(checkAdvance(current, 'deliver').ok, true)

  current.handoff = handoffOf('fix the bug', [])
  const refused = checkAdvance(current, 'deliver')
  assert.equal(refused.ok, false, 'a delivery without a stated definition of done is refused')
  assert.match(refused.reason, /coding_handoff/)
})

test('verification retry budget allows a blocked delivery', () => {
  const current = reachedVerify()
  const budget = { maxAttempts: 2, maxSameFailure: 0 }

  recordVerification(current, outcome({ errors: ['first failure'] }), budget)
  assert.equal(current.verificationAttempts, 1)
  assert.equal(current.verifyBlocked, undefined, 'one failure is still within the budget')

  recordVerification(current, outcome({ errors: ['second failure'] }), budget)
  assert.equal(current.verificationAttempts, 2)
  assert.ok(current.verifyBlocked, 'the second failure exhausts the budget')
  assert.match(current.verifyBlocked.reason, /retry budget/)

  // The exit from the loop is a granted advance that must deliver blocked.
  const check = checkAdvance(current, 'deliver')
  assert.equal(check.ok, true, 'the move is granted')
  assert.equal(check.blocked, true, 'the delivery must be reported blocked')

  // A passing verification ends the loop and restores a normal delivery.
  recordVerification(current, outcome({ passed: true, exitCode: 0, failedTests: [], errors: [] }), budget)
  assert.equal(current.verifyBlocked, undefined)
  assert.equal(current.verificationAttempts, 0)
  assert.equal(current.sameFailureCount, 0)
  const delivered = checkAdvance(current, 'deliver')
  assert.equal(delivered.ok, true)
  assert.equal(delivered.blocked, undefined)
})

test('repeated identical failure exhausts the budget early', () => {
  const budget = { maxAttempts: 0, maxSameFailure: 2 }

  const repeated = reachedVerify()
  recordVerification(repeated, outcome(), budget)
  assert.equal(repeated.sameFailureCount, 1)
  assert.equal(repeated.verifyBlocked, undefined)
  recordVerification(repeated, outcome(), budget)
  assert.equal(repeated.sameFailureCount, 2)
  assert.equal(repeated.verifyBlocked.attempts, 2, 'the repeat counter alone exhausts the budget')

  const varied = reachedVerify()
  recordVerification(varied, outcome(), budget)
  recordVerification(varied, outcome({ errors: ['a different error'] }), budget)
  assert.equal(varied.sameFailureCount, 1, 'a different signature restarts the repeat count')
  assert.equal(varied.verificationAttempts, 2, 'the spent attempts are never refunded')
  assert.equal(varied.verifyBlocked, undefined, 'two different failures are not a repeat')
})

test('resetVerification keeps the last outcome but clears the budget', () => {
  const current = reachedVerify()
  const budget = { maxAttempts: 2, maxSameFailure: 0 }
  recordVerification(current, outcome(), budget)
  recordVerification(current, outcome(), budget)
  assert.ok(current.verifyBlocked)

  resetVerification(current)
  assert.equal(current.verificationAttempts, 0)
  assert.equal(current.sameFailureCount, 0)
  assert.equal(current.verifyBlocked, undefined)
  assert.equal(current.verification?.passed, false, 'the last outcome stays as evidence')

  // The failed check still refuses delivery: only its budget was forgotten.
  const refused = checkAdvance(current, 'deliver')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /verification has not passed/)
  assert.match(refused.reason, /run_verification\(\{ kind: 'test', scope: 'package' \}\)/)
})

test('checkpoint carries the handoff and the retry budget', () => {
  const current = reachedVerify()
  const budget = { maxAttempts: 2, maxSameFailure: 0 }
  recordVerification(current, outcome(), budget)
  recordVerification(current, outcome(), budget)

  const checkpoint = checkpointOf(current)
  assert.equal(checkpoint.handoff.goal, 'fix the bug')
  assert.deepEqual(checkpoint.handoff.acceptance, ['the failing test passes'])
  assert.equal(checkpoint.verifyAttempts, 2)
  assert.equal(checkpoint.verifyBlocked.attempts, 2)
  assert.deepEqual(asCheckpoint(JSON.parse(JSON.stringify(checkpoint))), checkpoint)
  assert.equal(asCheckpoint({ ...checkpoint, verifyAttempts: -1 }), undefined)

  // A checkpoint written before the handoff and the retry budget existed still parses.
  const legacy = { ...checkpoint }
  delete legacy.handoff
  delete legacy.verifyAttempts
  delete legacy.verifyBlocked
  const parsed = asCheckpoint(legacy)
  assert.ok(parsed)
  assert.equal('handoff' in parsed, false)
  assert.equal('verifyAttempts' in parsed, false)
  assert.equal('verifyBlocked' in parsed, false)
})

test('checkpoint carries the latest failure', () => {
  const current = state()
  current.failure = makeFailure('delegate', new Error('model missing'), 'zh', 123)
  const checkpoint = checkpointOf(current)
  assert.equal(checkpoint.failure.point, 'delegate')
  assert.equal(checkpoint.failure.at, 123)
  assert.match(statusLine(current), /failure delegate/, 'the status line states the interruption')

  // The report is durable JSON, so the round trip must keep the reason verbatim.
  const parsed = asCheckpoint(JSON.parse(JSON.stringify(checkpoint)))
  assert.equal(parsed.failure.point, 'delegate')
  assert.match(parsed.failure.reason, /model missing/)
  assert.equal(parsed.failure.at, 123)

  // An illegal report reads as "no failure": a junk field must not drop the
  // whole card, by the same tolerance a malformed handoff gets.
  const tolerant = asCheckpoint({
    ...checkpoint,
    failure: { point: 'nope', reason: 'x', action: 'y', at: 1 },
  })
  assert.ok(tolerant, 'the rest of the checkpoint still parses')
  assert.equal(tolerant.failure, undefined)

  // A checkpoint written before the failure existed carries no such field.
  const legacy = { ...checkpoint }
  delete legacy.failure
  assert.equal('failure' in asCheckpoint(legacy), false)
})

test('delivered overwrites the previous delivery record and an empty string clears it', () => {
  const base = mergeHandoff(undefined, { goal: 'g', delivered: 'turn 1: shipped the flag' })
  assert.equal(base.delivered, 'turn 1: shipped the flag')

  const refined = mergeHandoff(base, { delivered: 'turn 2: refined' })
  assert.equal(refined.delivered, 'turn 2: refined', 'a later record replaces the previous delivery')
  assert.equal(refined.goal, 'g', 'overwriting the delivery keeps the rest of the handoff')

  const cleared = mergeHandoff(refined, { delivered: '' })
  assert.equal(cleared.delivered, undefined, 'an empty string clears the delivery record')
  assert.equal(cleared.goal, 'g', 'clearing the delivery keeps the rest of the handoff')
})

test('followUps append, de-duplicate, and keep the newest HANDOFF_ITEMS_LIMIT entries', () => {
  const first = mergeHandoff(undefined, { goal: 'g', followUps: ['harden the parser', 'add a doc'] })
  const twice = mergeHandoff(first, { followUps: ['add a doc', 'rerun the suite'] })
  assert.deepEqual(twice.followUps, ['harden the parser', 'add a doc', 'rerun the suite'])

  let grown = mergeHandoff(undefined, { goal: 'g' })
  for (let index = 0; index < 15; index += 1) {
    grown = mergeHandoff(grown, { followUps: [`item ${index}`] })
  }
  assert.equal(grown.followUps.length, HANDOFF_ITEMS_LIMIT)
  assert.equal(grown.followUps.at(-1), 'item 14', 'the newest entries are the ones kept')
})

test('a record written before the delivery fields still parses', () => {
  const legacy = asHandoff({
    version: 1,
    goal: 'g',
    constraints: [],
    acceptance: [],
    findings: [],
    decisions: [],
    open: [],
    tasks: [],
    changes: [],
    updatedAt: 1,
  })
  assert.ok(legacy, 'a record without delivered/followUps is still usable')
  assert.equal(legacy.goal, 'g')
  assert.equal(legacy.delivered, undefined, 'a missing delivery record reads as none')
  assert.deepEqual(legacy.followUps, [], 'a missing follow-up list reads as empty')

  assert.equal(asHandoff({ version: 2 }), undefined, 'the version check still rejects unknown shapes')
})

test('the delivery record reaches the digest and the plan/implement slices only', () => {
  const record = mergeHandoff(undefined, {
    goal: 'fix the bug',
    delivered: 'turn 1: shipped the flag behind a config switch',
    followUps: ['harden the parser'],
  })

  const digest = handoffDigest(record)
  assert.match(digest, /delivered: /)
  assert.match(digest, /follow-ups: /)
  assert.match(digest, /harden the parser/)

  assert.match(handoffForWorker(record, 'plan'), /Delivered:/)
  assert.match(handoffForWorker(record, 'implement'), /Delivered:/)
  assert.doesNotMatch(handoffForWorker(record, 'verify'), /Delivered:/)
})

test('the full contract is restated only when the state or the handoff moved', () => {
  const signature = stageSignature('codex', 'implement', 3)
  const same = (input) => needsFullContract({
    signature,
    previous: signature,
    stepsSince: 1,
    rejection: undefined,
    ...input,
  })

  assert.equal(
    needsFullContract({ signature, previous: undefined, stepsSince: 0, rejection: undefined }),
    true,
    'the first step of a session states the rules in full',
  )
  assert.equal(same({}), false, 'an unchanged step only needs the status line')
  assert.equal(
    same({ previous: stageSignature('codex', 'implement', 2) }),
    true,
    'a handoff write restates the digest',
  )
  assert.equal(same({ previous: stageSignature('codex', 'verify', 3) }), true, 'a stage change restates the rules')
  assert.equal(same({ previous: stageSignature('consult', 'implement', 3) }), true, 'a mode change restates the rules')
  assert.equal(same({ rejection: 'the task list is missing' }), true, 'a refusal is restated with the step after it')
  assert.equal(
    same({ stepsSince: CONTRACT_REFRESH_STEPS }),
    true,
    'the periodic refresh survives a compaction that condensed the earlier fragment',
  )
})

test('the reminder carries the fresh status but never repeats the stage rules', () => {
  const status = 'plan 1/3 done | verification not run | files changed 0'
  const reminder = stageReminder({ mode: 'codex', stage: 'implement', status })
  assert.match(reminder, /Current stage: \*\*implement\*\*/)
  assert.match(reminder, /Stage path for this mode: requirements → plan → implement → verify → deliver\./)
  assert.ok(reminder.includes(status), 'the status line is the reason the reminder exists')
  assert.doesNotMatch(reminder, /### implement/, 'the stage rules stay in the earlier full injection')
  assert.ok(reminder.length < 300, 'a reminder is a handful of lines')

  const full = stageContext({ mode: 'codex', stage: 'implement', status, handoff: 'goal: g' })
  assert.match(full, /### implement/)
  assert.match(full, /## Handoff \(recorded by earlier stages\)/)
  assert.ok(full.length > reminder.length * 3, 'the full fragment is where the rules live')

  const auto = stageReminder({ mode: 'auto', stage: 'requirements', status })
  assert.match(auto, /Mode not chosen yet/, 'auto keeps the pending decision visible on every step')
  assert.doesNotMatch(reminder, /Mode not chosen yet/, 'a chosen mode carries no pending decision')
})

test('the step digest drops the task list but keeps the changed files', () => {
  const record = mergeHandoff(undefined, {
    goal: 'fix the parser',
    acceptance: ['the failing test passes'],
    decisions: ['reuse the existing flag'],
    findings: ['src/a.ts:12 dropped the branch'],
    tasks: [{ goal: 'edit the parser', files: ['src/a.ts'], acceptance: 'unit test', avoid: 'src/b.ts' }],
    changes: [{ file: 'src/a.ts', summary: 'added the branch' }],
  })

  const step = handoffDigestForStep(record)
  assert.match(step, /goal: fix the parser/)
  assert.match(step, /done: the failing test passes/)
  assert.match(step, /decisions: reuse the existing flag/)
  assert.match(step, /findings: src\/a\.ts:12 dropped the branch/)
  assert.doesNotMatch(step, /tasks:/, 'todo_write and delegate_plan already returned the task list')
  assert.match(step, /changes: src\/a\.ts: added the branch/,
    'the delivery report names the files, and compaction may have shadowed the tool result')

  const full = handoffDigest(record)
  assert.match(full, /tasks:/, 'the tool result and the worker briefs keep the full digest')
  assert.match(full, /changes: src\/a\.ts: added the branch/)
  assert.equal(handoffDigestForStep(undefined), '')
  assert.equal(
    handoffDigestForStep(mergeHandoff(undefined, { tasks: [{ goal: 'g', files: [], acceptance: 'a' }] })),
    '',
    'a record with nothing but the task list contributes no step context',
  )
})

test('a saturated delivery record does not crowd the constraints out of the step digest', () => {
  const record = mergeHandoff(undefined, {
    goal: 'g'.repeat(600),
    delivered: 'd'.repeat(600),
    constraints: ['only touch src/core/handoff.ts'],
  })
  const step = handoffDigestForStep(record)
  assert.match(step, /constraints: only touch src\/core\/handoff\.ts/, '长交付记录不得把 constraints 挤出摘要')
})
