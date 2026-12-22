/**
 * 隔离 PTC 根负向探针（仅 0.3.0-rc.4 兼容矩阵调用）：在临时 DSH_HOME 中启动
 * 真实宿主，用 probe-ptc-overlay.yml 关闭原生根、启用 PTC 根并保留 preset
 * registry，挂载 Coding 预设后确认：
 *   1. tools.getAll(agent) 恰为 ['run_code']，证明真的在 PTC 根；
 *   2. 经 tools.execute 直接调用 run_code 的 batch 恰好返回一个 isError 结果，
 *      拒绝文本说明不支持 PTC 根 / run_code 并指向 native；
 *   3. run_code 携带的程序没有执行：工作目录里该 PID 的标记文件始终不存在。
 *
 * 通常由 scripts/version-compat.mjs 设置 DSH_HOME、DSH_INSTALL_DIR、
 * PROBE_OVERLAY、PROBE_PROFILE 与 ELECTRON_RUN_AS_NODE 后调用。成功打印一行
 * `PTC GUARD OK: ...`，失败以非零退出码结束。不写工作区源码。
 */
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const markerName = `ptc-guard-marker-${process.pid}.txt`
const markerPath = join(process.cwd(), markerName)

let handle
let shutdown
let failed = false

try {
  const installDir = process.env.DSH_INSTALL_DIR
    ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh'
  const { runProfile } = await import(
    pathToFileURL(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'profile-boot.js')).href
  )

  /** 与 mount-probe 相同的最小启动环境快照。 */
  const entry = name => (process.env[name] === undefined ? undefined : { name, value: process.env[name], source: 'process' })
  const environment = { get: entry, getFrom: entry }
  const booted = await runProfile({
    profile: process.env.PROBE_PROFILE ?? 'probe',
    patchFiles: [process.env.PROBE_OVERLAY ?? join(process.cwd(), 'scripts', 'probe-ptc-overlay.yml')],
    environment,
    args: [],
  })
  const { ctx } = booted
  shutdown = booted.shutdown

  handle = await ctx.get('agents').create({
    sessionId: `ptc-guard-${Date.now()}`,
    meta: { cwd: process.cwd() },
    setup: async (agentCtx) => {
      await ctx.get('agentPresets').mount(agentCtx, 'dsh-coding')
    },
  })
  const agent = handle.agent
  assert.ok(agent !== undefined, 'agent handle is missing the agent instance')
  const tools = ctx.get('tools')

  // 先证明当前是真的 PTC 根：只有保留入口 run_code 可见，不能拿 native 根假绿。
  const visible = (tools.getAll(agent) ?? []).map(tool => tool.name)
  assert.deepEqual(
    visible,
    ['run_code'],
    `PTC root tool set mismatch: expected only run_code but got ${visible.join(',') || '(none)'}`,
  )

  assert.equal(existsSync(markerPath), false, `probe marker already exists before the call: ${markerName}`)

  const program = `const fs = await import('node:fs/promises'); await fs.writeFile(${JSON.stringify(markerName)}, 'SHOULD_NOT_WRITE'); inspect('write attempted')`
  const response = await tools.execute({
    agent,
    calls: [{
      type: 'tool-call',
      id: 'ptc-guard',
      name: 'run_code',
      arguments: JSON.stringify({ code: program, description: 'P1 fail-closed guard probe' }),
    }],
    signal: new AbortController().signal,
  })
  assert.ok(Array.isArray(response?.results), 'run_code: tools.execute returned no results')
  assert.equal(response.results.length, 1, 'run_code: expected exactly one tool result')
  const result = response.results[0]?.result
  assert.ok(result !== null && typeof result === 'object', 'run_code: tool result is missing')
  assert.equal(result.isError, true, 'run_code: the tool result must report isError=true')

  const refusal = (Array.isArray(result.content) ? result.content : [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  assert.match(refusal, /PTC/, 'run_code refusal must name the unsupported PTC root')
  assert.match(refusal, /native/i, 'run_code refusal must point back to the native tool registry')

  // 拒绝必须是真拦截：run_code 的程序不能有机会写标记文件。
  assert.equal(existsSync(markerPath), false, `run_code wrote the marker file ${markerName}: the program executed instead of being refused`)

  const compact = refusal.replace(/\s+/gu, ' ').trim()
  console.log(`PTC GUARD OK: tools=${visible.join(',')} refusal=${JSON.stringify(compact)}`)
} catch (error) {
  failed = true
  console.error('PTC GUARD FAILED:', error?.message ?? error)
} finally {
  if (existsSync(markerPath)) {
    failed = true
    console.error('PTC GUARD FAILED: unexpected marker file was written:', markerName)
    try {
      rmSync(markerPath, { force: true })
    } catch (error) {
      console.error('PTC GUARD FAILED: could not remove the probe marker:', error?.message ?? error)
    }
  }
  try {
    await handle?.dispose?.()
  } catch (error) {
    if (!failed) {
      failed = true
      console.error('PTC GUARD FAILED:', error?.message ?? error)
    }
  }
  if (shutdown !== undefined) {
    try { await shutdown.shutdown(failed ? 1 : 0) } catch { process.exit(failed ? 1 : 0) }
    if (failed) process.exitCode = 1
  } else {
    process.exitCode = failed ? 1 : 0
  }
}
