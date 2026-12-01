/**
 * Handoff-document tests: the file name, the composed Markdown, the truncation
 * bound, and the two write outcomes (recorded write, actionable failure).
 *
 * `composeMemoryDocument` is pure and `writeMemoryDocument` only talks to the
 * injected fs service, so both halves are asserted without touching a real
 * filesystem: the fake service records what the Host would have written.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  MEMORY_LIMIT,
  MEMORY_TITLE_LIMIT,
  compactArchive,
  composeMemoryDocument,
  memoryFileName,
  readLatestMemory,
  sessionTitleOf,
  writeMemoryDocument,
} from '../lib/commands/memory.js'
import { createState } from '../lib/core/state.js'

/** The instant every filename assertion uses: 2026-07-15T06:30:12Z. */
const AT = Date.UTC(2026, 6, 15, 6, 30, 12)

/** One passing verification outcome, as `run_verification` records it. */
function outcome(overrides = {}) {
  return {
    passed: true,
    kind: 'test',
    scope: 'package',
    source: 'lead',
    command: 'pnpm test',
    exitCode: 0,
    durationMs: 12,
    failedTests: [],
    errors: [],
    ranAt: 9,
    ...overrides,
  }
}

/** The handoff a codex run records before delivering. */
function handoffOf(overrides = {}) {
  return {
    version: 1,
    goal: 'ship the flag',
    delivered: 'turn 1: shipped the flag',
    constraints: ['no new dependency'],
    acceptance: ['the failing test passes'],
    findings: [],
    decisions: [],
    open: [],
    followUps: ['harden the parser'],
    tasks: [],
    changes: [{ file: 'src/a.ts', summary: 'added the flag' }],
    updatedAt: 7,
    ...overrides,
  }
}

/** One complete document input; overrides replace whole fields. */
function inputOf(overrides = {}) {
  return {
    sessionId: 'session-1',
    cwd: 'D:/proj',
    mode: 'codex',
    stage: 'deliver',
    turn: 4,
    blocked: false,
    handoff: handoffOf(),
    plan: [{ content: 'ship the flag', status: 'completed' }],
    verification: outcome(),
    files: ['src/a.ts', 'src/b.ts'],
    transitions: [{ from: 'verify', to: 'deliver', at: 5, reason: 'verification passed' }],
    now: AT,
    ...overrides,
  }
}

/** A fake fs service that records writes instead of performing them. */
function createFakeFs(writes) {
  return {
    async resolve(path) {
      return { targetKey: path, displayPath: `D:/proj/${path}` }
    },
    async writeText(target, content, expected) {
      writes.push({ target, content, expected })
      return { operation: 'create', version: 'v1' }
    },
  }
}

/** A fake fs service backed by an in-memory `files` map, for the read path. */
function createFakeReader(files, unreadable = new Set()) {
  return {
    async resolve(path) {
      return { targetKey: path, displayPath: `D:/proj/${path}` }
    },
    async stat(target) {
      const key = String(target.targetKey).replace(/[\\/]+$/u, '')
      const sep = key.includes('\\') ? '\\' : '/'
      for (const child of files.keys()) {
        if (child === key || child.startsWith(key + sep)) return { type: 'directory' }
      }
      return undefined
    },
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
    async readText(target) {
      const key = String(target.targetKey)
      if (unreadable.has(key)) throw new Error('EACCES: denied')
      return files.get(key)
    },
  }
}

/** One `.agents/memory` key built with the platform separator. */
function memoryKey(name) {
  return join('.agents', 'memory', name)
}

test('a handoff document name stamps UTC first and cleans the title', () => {
  assert.equal(MEMORY_LIMIT, 20000, 'the document keeps its budget')
  assert.equal(MEMORY_TITLE_LIMIT, 40, 'the title has a fixed code-point cap')
  assert.equal(memoryFileName('session-1', AT), '20260715-063012-session-1.md')
  assert.equal(memoryFileName('a/b c', AT), '20260715-063012-a-b-c.md', 'path separators and spaces become dashes')
  assert.equal(memoryFileName('', AT), '20260715-063012-session.md', 'an empty title falls back to session')
  assert.equal(memoryFileName('   ', AT), '20260715-063012-session.md', 'a blank title falls back to session')
  assert.equal(
    memoryFileName('a/b:c*?"<>|', AT),
    '20260715-063012-a-b-c.md',
    'every Windows-illegal character is folded into a dash run',
  )
  assert.equal(
    memoryFileName('fix the bug. ', AT),
    '20260715-063012-fix-the-bug.md',
    'a trailing dot and space are eaten instead of trailing the name',
  )

  const long = memoryFileName('x'.repeat(60), AT)
  const longStem = long.slice('20260715-063012-'.length, -'.md'.length)
  assert.equal(longStem.length, MEMORY_TITLE_LIMIT, 'an oversized title is cut to the code-point cap')

  const emoji = memoryFileName('😀'.repeat(50), AT)
  const emojiStem = emoji.slice('20260715-063012-'.length, -'.md'.length)
  assert.equal(Array.from(emojiStem).length, MEMORY_TITLE_LIMIT, 'the cut never splits a surrogate pair')

  // An unusable instant must not throw: the file is still a Markdown document.
  assert.match(memoryFileName('session-1', Number.NaN), /\.md$/u)
  assert.match(memoryFileName('session-1', Number.POSITIVE_INFINITY), /\.md$/u)
})

test('sessionTitleOf reads the snapshot and never throws', () => {
  assert.equal(sessionTitleOf({ get: () => ({ title: '  hello  ' }) }, {}), 'hello')
  assert.equal(sessionTitleOf({ get: () => undefined }, {}), '', 'a missing snapshot reads as an empty title')
  assert.equal(sessionTitleOf({ get: () => { throw new Error('x') } }, {}), '', 'a throwing service reads as empty')
  assert.equal(sessionTitleOf(undefined, {}), '', 'a Host without the service reads as empty')
  assert.equal(sessionTitleOf({}, {}), '', 'a service without get reads as empty')
})

test('the composed document carries the run handoff, the plan, and the verification', () => {
  const document = composeMemoryDocument(inputOf())

  assert.match(document, /# Coding 任务交接文档/u)
  assert.match(document, /## 目标/u)
  assert.match(document, /ship the flag/u, 'the goal reaches the document')
  assert.match(document, /## 交付记录/u)
  assert.match(document, /turn 1: shipped the flag/u, 'the delivery record reaches the document')
  assert.match(document, /## 后续跟进/u)
  assert.match(document, /harden the parser/u)
  assert.match(document, /## 任务清单/u)
  assert.match(document, /\[x\] ship the flag/u)
  assert.match(document, /## 改动文件/u)
  assert.match(document, /src\/a\.ts — added the flag/u)
  assert.match(document, /## 验证/u)
  assert.match(document, /pnpm test/u, 'the verification command reaches the document')
  assert.match(document, /- 结果: passed/u)
  assert.match(document, /## 阶段轨迹/u)
  assert.match(document, /verify → deliver/u)
  assert.match(document, /session-1/u)
})

test('empty handoff sections are omitted instead of rendered as headings', () => {
  const document = composeMemoryDocument(inputOf({
    handoff: undefined,
    plan: [],
    files: [],
    transitions: [],
    verification: undefined,
  }))

  assert.match(document, /# Coding 任务交接文档/u, 'an empty run still yields a document')
  assert.doesNotMatch(document, /## 决策/u)
  assert.doesNotMatch(document, /## 后续跟进/u)
  assert.doesNotMatch(document, /## 验收标准/u)
})

test('compactArchive keeps the seven follow-up sections and drops the rest', () => {
  const document = composeMemoryDocument(inputOf({
    handoff: handoffOf({ open: ['which default?'] }),
  }))

  const compact = compactArchive(document)

  for (const kept of ['## 目标', '## 验收标准', '## 交付记录', '## 后续跟进', '## 待答问题', '## 改动文件', '## 未并表的改动路径']) {
    assert.match(compact, new RegExp(kept, 'u'), `${kept} belongs to the follow-up summary`)
  }
  for (const dropped of [
    '## 约束',
    '## 决策',
    '## 发现',
    '## 任务清单',
    '## 交接任务（planner）',
    '## 验证',
    '## 阶段轨迹',
    '## 下一轮怎么接',
  ]) {
    assert.doesNotMatch(compact, new RegExp(dropped, 'u'), `${dropped} is trimmed from the summary`)
  }
  assert.match(compact, /- src\/b\.ts/u, 'the unlisted path itself survives the trim')
})

test('compactArchive keeps the document header and the original section order', () => {
  const document = composeMemoryDocument(inputOf({
    handoff: handoffOf({ open: ['which default?'] }),
  }))

  const compact = compactArchive(document)
  const kept = ['## 目标', '## 验收标准', '## 交付记录', '## 后续跟进', '## 待答问题', '## 改动文件', '## 未并表的改动路径']

  assert.match(compact, /^# Coding 任务交接文档\n/u, 'the title line survives')
  assert.match(compact, /- 会话: session-1/u, 'the header block survives')
  assert.match(compact, /ship the flag/u, 'the kept section bodies survive verbatim')
  assert.ok(
    compact.indexOf('# Coding 任务交接文档') < compact.indexOf('## 目标'),
    'the header stays in front of the first kept section',
  )

  const positions = kept.map(heading => compact.indexOf(heading))
  const sorted = [...positions].sort((a, b) => a - b)
  assert.deepEqual(positions, sorted, 'the kept sections keep the document order')
})

test('compactArchive returns a document without any follow-up section unchanged', () => {
  const decisionsOnly = '# Coding 任务交接文档\n\n- 会话: c\n\n## 决策\n- keep it small\n'
    + '\n## 阶段轨迹\n- verify → deliver（verification passed）\n'
  const untitled = '# notes\n\nnothing shaped like a handoff document here.\n'

  assert.equal(compactArchive(decisionsOnly), decisionsOnly, 'no follow-up section means the full document')
  assert.equal(compactArchive(untitled), untitled, 'a document without an `## ` heading is returned as-is')
})

test('an oversized delivery record is truncated and marked', () => {
  const document = composeMemoryDocument(inputOf({
    handoff: handoffOf({ delivered: 'x'.repeat(30000) }),
  }))

  assert.ok(document.length <= MEMORY_LIMIT + 64, `the document stays bounded, got ${document.length}`)
  assert.match(document, /（文档已截断）/u)
})

test('writeMemoryDocument writes one new file under .agents/memory', async () => {
  const writes = []
  const fake = createFakeFs(writes)
  const ctx = { get: (name) => (name === 'fs' ? fake : undefined) }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }
  const state = createState('session-1', 'codex')
  state.stage = 'deliver'
  state.turn = 2
  state.handoff = handoffOf({ goal: 'fix the flag' })
  state.files.add('src/a.ts')

  const result = await writeMemoryDocument(ctx, agent, state)

  assert.equal(result.ok, true)
  assert.match(
    result.name,
    /^\d{8}-\d{6}-fix-the-flag\.md$/u,
    'without a sessionTitle service the handoff goal names the file',
  )
  assert.match(result.displayPath, /\.agents/u)
  assert.match(result.displayPath, /\.md$/u)

  assert.equal(writes.length, 1, 'one document per press')
  assert.deepEqual(
    writes[0].expected,
    { kind: 'createIfAbsent' },
    'a repeated press creates a new file instead of overwriting the last one',
  )
  assert.match(writes[0].content, /# Coding 任务交接文档/u)
  assert.match(writes[0].content, /fix the flag/u, 'the recorded goal reaches the file')
})

test('writeMemoryDocument prefers the session title over the handoff goal', async () => {
  const writes = []
  const fake = createFakeFs(writes)
  const titleService = { get: () => ({ title: 'weekly report' }) }
  const ctx = {
    get: (name) => (name === 'fs' ? fake : name === 'sessionTitle' ? titleService : undefined),
  }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }
  const state = createState('session-1', 'codex')
  state.stage = 'deliver'
  state.handoff = handoffOf({ goal: 'fix the flag' })

  const result = await writeMemoryDocument(ctx, agent, state)

  assert.equal(result.ok, true)
  assert.match(result.name, /weekly-report\.md$/u, 'the session title wins over the goal')
})

test('a Host without the fs service reports the reason and the next move', async () => {
  const ctx = { get: () => undefined }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }
  const state = createState('session-1', 'codex')

  const result = await writeMemoryDocument(ctx, agent, state)

  assert.equal(result.ok, false)
  assert.match(result.reason, /fs service/u)
  assert.equal(typeof result.action, 'string')
  assert.notEqual(result.action.trim(), '', 'a failure always names what to do next')
})

test('a failing write becomes a receipt instead of an exception', async () => {
  const ctx = {
    get: (name) => (name === 'fs'
      ? {
        async resolve(path) {
          return { targetKey: path, displayPath: `D:/proj/${path}` }
        },
        async writeText() {
          throw new Error('disk full')
        },
      }
      : undefined),
  }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }
  const state = createState('session-1', 'codex')
  state.handoff = handoffOf({ goal: 'fix the flag' })

  const result = await writeMemoryDocument(ctx, agent, state)

  assert.equal(result.ok, false)
  assert.match(result.reason, /disk full/u)
  assert.equal(typeof result.action, 'string')
})

test('writeMemoryDocument refuses a session with nothing to archive', async () => {
  const writes = []
  const ctx = { get: (name) => (name === 'fs' ? createFakeFs(writes) : undefined) }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }
  const state = createState('session-1', 'codex')

  const result = await writeMemoryDocument(ctx, agent, state)

  assert.equal(result.ok, false)
  assert.match(result.reason, /no archivable record/u)
  assert.match(result.action, /\/coding memory open/u, 'the receipt names the command that loads an earlier round')
  assert.equal(writes.length, 0, 'an empty session writes no document')
})

test('writeMemoryDocument archives a session that only ran a verification', async () => {
  const writes = []
  const ctx = { get: (name) => (name === 'fs' ? createFakeFs(writes) : undefined) }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }
  const state = createState('session-1', 'codex')
  state.verification = outcome()

  const result = await writeMemoryDocument(ctx, agent, state)

  assert.equal(result.ok, true)
  assert.equal(writes.length, 1, 'a recorded check is enough to archive')
  assert.match(writes[0].content, /## 验证/u)
})

/** One reader `ctx`/`agent` pair over an in-memory `.agents/memory` directory. */
function readerOf(fake) {
  return {
    ctx: { get: (name) => (name === 'fs' ? fake : undefined) },
    agent: { session: { header: { cwd: 'D:/proj' } }, ctx: {} },
  }
}

/** The three-file directory the read assertions share; `notes.md` is not a handoff document. */
function archiveOf() {
  return new Map([
    [memoryKey('20260715-063012-fix-flag.md'), '# Coding 任务交接文档\n\n- 会话: a\n\n## 目标\nship the flag\n'],
    [memoryKey('20260716-101500-weekly-report.md'), '# Coding 任务交接文档\n\n- 会话: b\n\n## 交付记录\nturn 1: shipped it\n'],
    [memoryKey('notes.md'), '# notes\n'],
  ])
}

test('readLatestMemory loads the newest archived handoff document', async () => {
  const { ctx, agent } = readerOf(createFakeReader(archiveOf()))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, true)
  assert.equal(result.name, '20260716-101500-weekly-report.md', 'the time-ordered name picks the newest one')
  assert.match(result.content, /- 会话: b/u)
  assert.match(result.displayPath, /\.agents/u)
})

test('readLatestMemory filters by a case-insensitive filename keyword', async () => {
  const { ctx, agent } = readerOf(createFakeReader(archiveOf()))

  const fix = await readLatestMemory(ctx, agent, { keyword: 'fix' })
  assert.equal(fix.ok, true)
  assert.equal(fix.name, '20260715-063012-fix-flag.md')
  assert.match(fix.content, /- 会话: a/u)

  const upper = await readLatestMemory(ctx, agent, { keyword: 'FIX' })
  assert.equal(upper.ok, true)
  assert.equal(upper.name, '20260715-063012-fix-flag.md', 'the keyword match ignores case')
})

test('readLatestMemory reports an empty archive as a receipt', async () => {
  const { ctx, agent } = readerOf(createFakeReader(new Map()))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /no handoff document under/u)
  assert.equal(typeof result.action, 'string')
  assert.notEqual(result.action.trim(), '', 'a failure always names what to do next')
})

test('readLatestMemory treats a missing archive directory as an empty archive', async () => {
  // 首次使用时 `.agents/memory` 还不存在：stat 读不到目标，listDir 会抛 ENOENT。
  const fake = {
    async resolve(path) {
      return { targetKey: path, displayPath: `D:/proj/${path}` }
    },
    async stat() {
      return undefined
    },
    async listDir() {
      throw new Error('ENOENT: no such file or directory')
    },
    async readText() {
      return ''
    },
  }
  const { ctx, agent } = readerOf(fake)

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /no handoff document under/u, 'a missing directory reads as an empty archive')
  assert.equal(typeof result.action, 'string')
  assert.notEqual(result.action.trim(), '', 'a failure always names what to do next')
  assert.doesNotMatch(result.reason, /ENOENT|filesystem/u, 'a first run is not a filesystem problem')

  const keyword = await readLatestMemory(ctx, agent, { keyword: 'weekly' })
  assert.equal(keyword.ok, false)
  assert.match(keyword.reason, /no handoff document matches "weekly"/u, 'the keyword still names itself')
  assert.notEqual(keyword.action.trim(), '')
})

test('readLatestMemory names the keyword when nothing matches', async () => {
  const { ctx, agent } = readerOf(createFakeReader(archiveOf()))

  const result = await readLatestMemory(ctx, agent, { keyword: 'no-such-keyword' })

  assert.equal(result.ok, false)
  assert.match(result.reason, /no-such-keyword/u)
})

test('a failing listDir becomes a receipt instead of an exception', async () => {
  const fake = {
    async resolve(path) {
      return { targetKey: path, displayPath: `D:/proj/${path}` }
    },
    async stat() {
      return { type: 'directory' }
    },
    async listDir() {
      throw new Error('EACCES: denied')
    },
    async readText() {
      return ''
    },
  }
  const { ctx, agent } = readerOf(fake)

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /EACCES/u)
})

test('a Host without the fs service cannot read a handoff document', async () => {
  const ctx = { get: () => undefined }
  const agent = { session: { header: { cwd: 'D:/proj' } }, ctx: {} }

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /fs service/u)
})

/** 空会话写出的快照：只有表头与固定尾节，没有任何记录章节。 */
const EMPTY_SNAPSHOT = '# Coding 任务交接文档\n\n- 会话: c\n- 模式 / 阶段: auto / requirements\n'
  + '- 轮次: turn 0\n\n## 下一轮怎么接\n'
  + '- 这份文档是本轮状态机与 coding_handoff 记录的存档快照；下一轮继续时以 coding_handoff 的实时记录为准。\n'

test('readLatestMemory skips the empty snapshot a new session wrote', async () => {
  const files = new Map([
    [memoryKey('20260715-063012-fix-flag.md'), '# Coding 任务交接文档\n\n- 会话: a\n\n## 目标\nship the flag\n'],
    [memoryKey('20260716-101500-session.md'), EMPTY_SNAPSHOT],
  ])
  const { ctx, agent } = readerOf(createFakeReader(files))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, true)
  assert.equal(result.name, '20260715-063012-fix-flag.md', 'the empty snapshot never shadows a real handoff')
  assert.match(result.content, /ship the flag/u)
})

test('readLatestMemory reports an archive of empty snapshots as empty', async () => {
  const files = new Map([
    [memoryKey('20260715-063012-session.md'), EMPTY_SNAPSHOT],
    [memoryKey('20260716-101500-session.md'), EMPTY_SNAPSHOT],
  ])
  const { ctx, agent } = readerOf(createFakeReader(files))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /no handoff document under/u)
  assert.notEqual(result.action.trim(), '', 'a failure always names what to do next')
})

test('readLatestMemory skips a candidate it cannot read', async () => {
  const newest = memoryKey('20260716-101500-fix-flag.md')
  const files = new Map([
    [memoryKey('20260715-063012-weekly-report.md'), '# Coding 任务交接文档\n\n- 会话: a\n\n## 目标\nship the flag\n'],
    [newest, '# Coding 任务交接文档\n\n- 会话: b\n\n## 目标\nharden the parser\n'],
  ])
  const { ctx, agent } = readerOf(createFakeReader(files, new Set([newest])))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, true, 'one unreadable candidate never fails the whole archive')
  assert.equal(result.name, '20260715-063012-weekly-report.md', 'the older readable handoff is used instead')
  assert.match(result.content, /ship the flag/u)
})

test('readLatestMemory reports a read failure only when no candidate can be read', async () => {
  const files = new Map([
    [memoryKey('20260715-063012-weekly-report.md'), '# Coding 任务交接文档\n\n- 会话: a\n\n## 目标\nship the flag\n'],
    [memoryKey('20260716-101500-fix-flag.md'), '# Coding 任务交接文档\n\n- 会话: b\n\n## 目标\nharden the parser\n'],
  ])
  const { ctx, agent } = readerOf(createFakeReader(files, new Set(files.keys())))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /EACCES/u, 'the filesystem reason survives')
  assert.match(result.action, /filesystem/u, 'the receipt still says what to fix')
})

test('readLatestMemory reports a read failure over an archive holding only empty snapshots', async () => {
  const unreadable = memoryKey('20260716-101500-session.md')
  const files = new Map([
    [memoryKey('20260715-063012-session.md'), EMPTY_SNAPSHOT],
    [unreadable, EMPTY_SNAPSHOT],
  ])
  const { ctx, agent } = readerOf(createFakeReader(files, new Set([unreadable])))

  const result = await readLatestMemory(ctx, agent)

  assert.equal(result.ok, false)
  assert.match(result.reason, /EACCES/u, 'an unread candidate is not silently reported as an empty archive')
  assert.doesNotMatch(result.reason, /no handoff document under/u)
})
