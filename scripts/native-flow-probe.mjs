/**
 * 隔离原生根流程探针：在临时 DSH_HOME 中启动真实宿主，挂载 Coding 预设，
 * 通过 tools.execute 顺序调用默认原生根工具（不经过 PTC / run_code，不请求模型）：
 *   coding_mode(codex) → read → coding_handoff → coding_stage(plan)
 *   → todo_write → coding_stage(implement)
 * 断言每步成功、实现阶段状态正常，且 implement 可见工具恰为七件套。
 *
 * 通常由 scripts/version-compat.mjs 设置 DSH_HOME、DSH_INSTALL_DIR、
 * PROBE_OVERLAY 与 ELECTRON_RUN_AS_NODE 后调用。成功打印一行
 * `NATIVE FLOW OK: ...`，失败以非零退出码结束。不写工作区源码。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
  ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh'

let handle
let shutdown
let failed = false

try {
  const { runProfile } = await import(
    pathToFileURL(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'profile-boot.js')).href
  )

  /** 与 mount-probe 相同的最小启动环境快照。 */
  const entry = name => (process.env[name] === undefined ? undefined : { name, value: process.env[name], source: 'process' })
  const environment = { get: entry, getFrom: entry }
  const booted = await runProfile({
    profile: process.env.PROBE_PROFILE ?? 'probe',
    patchFiles: [process.env.PROBE_OVERLAY ?? join(process.cwd(), 'scripts', 'probe-overlay.yml')],
    environment,
    args: [],
  })
  const { ctx } = booted
  shutdown = booted.shutdown

  handle = await ctx.get('agents').create({
    sessionId: `compat-flow-${Date.now()}`,
    meta: { cwd: process.cwd() },
    setup: async (agentCtx) => {
      await ctx.get('agentPresets').mount(agentCtx, 'dsh-coding')
    },
  })
  const agent = handle.agent
  assert.ok(agent !== undefined, 'agent handle is missing the agent instance')
  const tools = ctx.get('tools')

  let sequence = 0
  /** 发一个单调用 batch，要求传输成功并返回工具 canonical value。 */
  const call = async (name, args) => {
    sequence += 1
    const response = await tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: `compat-${sequence}-${name}`, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    })
    assert.ok(Array.isArray(response?.results), `${name}: tools.execute returned no results`)
    assert.equal(response.results.length, 1, `${name}: expected exactly one tool result`)
    const result = response.results[0]?.result
    assert.ok(result !== null && typeof result === 'object', `${name}: tool result is missing`)
    assert.notEqual(result.ok, false, `${name}: tool result reported ok=false`)
    assert.notEqual(result.isError, true, `${name}: tool result reported isError=true`)
    assert.notEqual(result.value, undefined, `${name}: tool result has no canonical value`)
    console.log(`${name}: ok`)
    return result.value
  }

  const mode = await call('coding_mode', { mode: 'codex' })
  assert.equal(mode?.ok, true, `coding_mode: canonical value is not ok: ${mode?.reason ?? ''}`)
  assert.equal(mode.mode, 'codex', 'coding_mode: mode did not switch to codex')

  await call('read', { file_path: 'package.json' })

  const handoff = await call('coding_handoff', {
    goal: 'Prove the default native root flow in an isolated compatibility profile',
    acceptance: [
      'codex advances from requirements through plan to implement',
      'implement exposes exactly the seven native tools with no tool-table failure',
    ],
  })
  assert.equal(handoff?.ok, true, `coding_handoff: canonical value is not ok: ${handoff?.reason ?? ''}`)

  const plan = await call('coding_stage', { stage: 'plan' })
  assert.equal(plan?.ok, true, `coding_stage plan refused: ${plan?.reason ?? ''}`)
  assert.equal(plan.stage, 'plan', 'coding_stage: stage did not advance to plan')

  await call('todo_write', {
    todos: [{ content: 'Confirm the implement-stage tool table', status: 'in_progress' }],
  })

  const implement = await call('coding_stage', { stage: 'implement' })
  assert.equal(implement?.ok, true, `coding_stage implement refused: ${implement?.reason ?? ''}`)
  assert.equal(implement.mode, 'codex', 'coding_stage implement: mode is not codex')
  assert.equal(implement.stage, 'implement', 'coding_stage implement: stage did not advance to implement')
  assert.equal(typeof implement.status, 'string', 'coding_stage implement: status is missing')
  assert.ok(
    !implement.status.includes('failure tool-table'),
    `coding_stage implement: status reports a tool-table failure: ${implement.status}`,
  )

  // implement 阶段必须只放行现有七件套；平台 shell 名称随运行平台确定。
  const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
  const expected = [
    'coding_handoff',
    'coding_mode',
    'coding_reasoning',
    'coding_stage',
    'delegate_implement',
    shell,
    'todo_write',
  ].sort()
  const visible = (tools.getAll(agent) ?? []).map(tool => tool.name).sort()
  assert.deepEqual(
    visible,
    expected,
    `implement tool table mismatch: expected ${expected.join(',')} but got ${visible.join(',')}`,
  )

  console.log(`implement status: ${implement.status}`)
  console.log(`NATIVE FLOW OK: mode=${implement.mode} stage=${implement.stage} tools=${visible.join(',')}`)
} catch (error) {
  failed = true
  console.error('NATIVE FLOW FAILED:', error?.message ?? error)
} finally {
  try {
    await handle?.dispose?.()
  } catch (error) {
    if (!failed) {
      failed = true
      console.error('NATIVE FLOW FAILED:', error?.message ?? error)
    }
  }
  if (shutdown !== undefined) {
    try { await shutdown.shutdown(failed ? 1 : 0) } catch { process.exit(failed ? 1 : 0) }
    if (failed) process.exitCode = 1
  } else {
    process.exitCode = failed ? 1 : 0
  }
}
