/**
 * DSH 双版本兼容矩阵 runner：仅支持 0.3.0-rc.1 与 0.3.0-rc.4。
 *
 * 全程只在系统临时目录工作：复制当前仓库到 temp/plugin，改临时副本的
 * package.json 并安装对应版本开发依赖，执行 typecheck 与完整测试；再在
 * temp/host 安装真实 DSH 宿主、在 temp/home 建隔离 profile，运行挂载探针与
 * 原生根流程探针；0.3.0-rc.4 另跑真实 PTC 根负向探针。不修改真实仓库，不读取
 * 也不写入用户的真实 DSH profile。
 *
 * 用法：pnpm compat:check -- 0.3.0-rc.1
 *       pnpm compat:check -- 0.3.0-rc.4
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 各目标宿主对应的开发依赖版本映射（只写入临时副本）。 */
const TARGETS = {
  '0.3.0-rc.1': { cordis: '4.2.0', schemastery: '^3.20.0' },
  '0.3.0-rc.4': { cordis: '4.2.1', schemastery: '~3.20.1' },
}
const USAGE = '用法: pnpm compat:check -- <0.3.0-rc.1|0.3.0-rc.4>'
const args = process.argv.slice(2)
if (args[0] === '--') args.shift()
if (args.length !== 1 || !Object.hasOwn(TARGETS, args[0])) {
  console.error(USAGE)
  process.exit(1)
}
const target = args[0]

const versions = TARGETS[target]
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const windows = process.platform === 'win32'

/**
 * 运行 pnpm 子进程，设置 CI=1，继承 stdio 展示日志。
 * 经 pnpm 脚本启动时 npm_execpath 指向 pnpm 的入口文件，按三种路径直达、都不经 shell：
 * 1. JS 入口（.mjs/.cjs/.js，不区分大小写）：用当前 Node 执行该入口；
 * 2. 原生可执行入口：文件存在且不是 Windows 的 .cmd/.bat 批处理（如 pnpm 全局安装的 pnpm.exe），
 *    直接执行该文件；Linux/macOS 上的可执行入口同样直接执行；
 * 3. 以上都不成立（Windows 的 .cmd/.bat 批处理、入口不存在或没有 npm_execpath）时兜底：
 *    Windows 走 pnpm.cmd + shell:true 并自行引用参数，其它平台直接执行 PATH 上的 pnpm。
 */
function runPnpm(args, cwd) {
  const npmExecPath = process.env.npm_execpath
  const hasExecPath = typeof npmExecPath === 'string' && npmExecPath.length > 0
  const jsEntry = hasExecPath && /\.(?:mjs|cjs|js)$/iu.test(npmExecPath)
  // Windows 的 .cmd/.bat 必须经 shell 或 cmd.exe 才能执行，不能作为原生入口直达。
  const nativeEntry = hasExecPath && existsSync(npmExecPath)
    && (!windows || !/\.(?:cmd|bat)$/iu.test(npmExecPath))
  let command
  let forwarded
  let useShell
  if (jsEntry) {
    command = process.execPath
    forwarded = [npmExecPath, ...args]
    useShell = false
  } else if (nativeEntry) {
    command = npmExecPath
    forwarded = args
    useShell = false
  } else {
    command = windows ? 'pnpm.cmd' : 'pnpm'
    // shell:true 时 Node 直接拼接参数，带空白的临时路径需要自行加引号。
    forwarded = windows
      ? args.map(arg => (/[\s"]/u.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg))
      : args
    useShell = windows
  }
  const result = spawnSync(command, forwarded, {
    cwd,
    env: { ...process.env, CI: '1' },
    stdio: 'inherit',
    shell: useShell,
  })
  if (result.error !== undefined) {
    throw new Error(`pnpm ${args.join(' ')} could not start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`pnpm ${args.join(' ')} failed (exit ${result.status ?? 'none'}, signal ${result.signal ?? 'none'})`)
  }
}

/** 用当前 Node 跑探针并捕获输出；先打印 stdout/stderr，再由调用方检查退出码与标记。 */
function runProbe(script, cwd, env) {
  const result = spawnSync(process.execPath, [script], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (stdout !== '') {
    process.stdout.write(stdout)
    if (!stdout.endsWith('\n')) process.stdout.write('\n')
  }
  if (stderr !== '') {
    process.stderr.write(stderr)
    if (!stderr.endsWith('\n')) process.stderr.write('\n')
  }
  if (result.error !== undefined) {
    throw new Error(`${script} could not start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`${script} failed (exit ${result.status ?? 'none'}, signal ${result.signal ?? 'none'})`)
  }
  return stdout
}

let tempRoot
try {
  tempRoot = mkdtempSync(join(tmpdir(), 'dsh-coding-compat-'))
  const pluginDir = join(tempRoot, 'plugin')
  const hostDir = join(tempRoot, 'host')
  const homeDir = join(tempRoot, 'home')
  console.log(`[compat] DSH ${target}: staging an isolated copy in the system temp directory`)

  const EXCLUDED = new Set(['node_modules', '.git', 'lib', '.agents'])
  cpSync(repoRoot, pluginDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(repoRoot, src)
      if (rel === '') return true
      const top = rel.split(sep)[0]
      return !EXCLUDED.has(top) && !top.startsWith('.tmp')
    },
  })

  // 只改临时副本的 package.json：所有 @deepseek-ai/dsh-* 开发依赖对齐目标宿主，
  // cordis 与 schemastery 按目标版本映射写入；peerDependencies / engines 不动。
  const packagePath = join(pluginDir, 'package.json')
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  assert.ok(
    pkg.devDependencies !== null && typeof pkg.devDependencies === 'object',
    'temporary package.json has no devDependencies',
  )
  assert.ok(
    pkg.dependencies !== null && typeof pkg.dependencies === 'object',
    'temporary package.json has no dependencies',
  )
  const dshDevDeps = Object.keys(pkg.devDependencies).filter(name => name.startsWith('@deepseek-ai/dsh-'))
  assert.ok(dshDevDeps.length > 0, 'temporary package.json has no @deepseek-ai/dsh-* devDependencies')
  for (const name of dshDevDeps) pkg.devDependencies[name] = target
  pkg.devDependencies['@deepseek-ai/cordis'] = versions.cordis
  pkg.dependencies['@deepseek-ai/schemastery'] = versions.schemastery
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)

  runPnpm(['install', '--ignore-workspace', '--no-frozen-lockfile', '--ignore-scripts'], pluginDir)
  runPnpm(['run', 'typecheck'], pluginDir)
  runPnpm(['test'], pluginDir)

  // 安装真实宿主到 temp/host，供探针从该安装目录加载 profile-boot.js。
  mkdirSync(hostDir, { recursive: true })
  writeFileSync(
    join(hostDir, 'package.json'),
    `${JSON.stringify({ name: 'dsh-compat-host', private: true }, null, 2)}\n`,
  )
  console.log(`[compat] DSH ${target}: installing the real host package`)
  runPnpm(['add', `@deepseek-ai/dsh@${target}`, '--ignore-scripts', '--dir', hostDir], tempRoot)
  const profileBoot = join(hostDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'profile-boot.js')
  if (!existsSync(profileBoot)) {
    throw new Error(`installed DSH ${target} is missing node_modules/@deepseek-ai/dsh/lib/profile-boot.js`)
  }

  // 隔离 profile：只指向临时 plugin，不读取真实 DSH_HOME 或 desktop profile。
  const profileDir = join(homeDir, 'profiles', 'probe')
  const profileModules = join(profileDir, 'node_modules')
  mkdirSync(profileModules, { recursive: true })
  writeFileSync(
    join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: 'dsh-profile-probe',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-coding'] } },
      dependencies: { 'dsh-coding': `link:${pluginDir.replaceAll('\\', '/')}` },
    }, null, 2)}\n`,
  )
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
  symlinkSync(pluginDir, join(profileModules, 'dsh-coding'), windows ? 'junction' : 'dir')

  const probeEnv = {
    ...process.env,
    CI: '1',
    DSH_HOME: homeDir,
    DSH_INSTALL_DIR: hostDir,
    PROBE_OVERLAY: join(pluginDir, 'scripts', 'probe-overlay.yml'),
    PROBE_PROFILE: 'probe',
    ELECTRON_RUN_AS_NODE: '1',
  }

  const mountOutput = runProbe('scripts/mount-probe.mjs', pluginDir, probeEnv)
  for (const marker of [
    'MOUNT OK',
    'prompt context coding:language:',
    'projection dshCodingStage: {"active":false',
    'after agent-preset/selected: {"active":true',
    'settings namespace: dsh-coding',
  ]) {
    assert.ok(mountOutput.includes(marker), `mount probe output is missing: ${marker}`)
  }
  assert.ok(!mountOutput.includes('MISSING'), 'mount probe output contains MISSING')
  assert.ok(!mountOutput.includes('FAILED'), 'mount probe output contains FAILED')

  const nativeOutput = runProbe('scripts/native-flow-probe.mjs', pluginDir, probeEnv)
  assert.ok(nativeOutput.includes('NATIVE FLOW OK:'), 'native flow probe output is missing: NATIVE FLOW OK:')

  // 只有 rc.4 宿主默认提供 PTC 根；rc.1 只跑默认 native 基线。
  let ptcSummary = ''
  if (target === '0.3.0-rc.4') {
    const ptcEnv = {
      ...probeEnv,
      PROBE_OVERLAY: join(pluginDir, 'scripts', 'probe-ptc-overlay.yml'),
    }
    const ptcOutput = runProbe('scripts/ptc-guard-probe.mjs', pluginDir, ptcEnv)
    assert.ok(ptcOutput.includes('PTC GUARD OK:'), 'PTC guard probe output is missing: PTC GUARD OK:')
    ptcSummary = ', PTC run_code refusal probe (real PTC root, program not executed, no marker written)'
  }

  console.log(
    `COMPAT OK: DSH ${target} default native root baseline passed `
    + `(temp-copy install, typecheck, full tests, real isolated mount, native codex->implement flow)`
    + ptcSummary,
  )
} catch (error) {
  console.error(`COMPAT FAILED (DSH ${target}): ${error?.message ?? error}`)
  process.exitCode = 1
} finally {
  if (tempRoot !== undefined) {
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch (error) {
      console.error(`COMPAT cleanup failed: ${error?.message ?? error}`)
      process.exitCode = 1
    }
  }
}
