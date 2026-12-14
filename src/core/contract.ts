/**
 * The delivery contract, split into the stage that owns each rule.
 *
 * Nothing here is a global system prompt: one fragment is injected as
 * per-step context for the stage actually in force, so the model reads the rule
 * it can act on now. That also keeps a long session from carrying every rule of
 * every stage in its system prompt.
 *
 * @module dsh-coding/core/contract
 */
import { stagePath, type CodingMode, type CodingStage } from './stages.js'

/** One paragraph per mode, injected with every stage fragment. */
export const MODE_CONTRACT: Readonly<Record<CodingMode, string>> = {
  auto:
    'Mode `auto`: the requirements stage decides the workflow for this request. Understand what the user is '
    + 'asking and inspect enough of the project to classify it: a question, explanation, or advice → `consult` '
    + '(also the fallback when the request is unclear or you are unsure); a review of existing behavior → '
    + '`review`; a change to the codebase → `codex`. Do not over-interpret the request, widen its scope, or '
    + 'design beyond it. State the chosen workflow in one line, call `coding_mode` with that mode, then follow '
    + 'the chosen mode\'s stages and rules. Auto opens only requirements; `coding_stage` cannot advance until '
    + 'a mode is chosen.',
  consult:
    'Mode `consult` (Q&A): answer the question directly. Give 1-3 options with tradeoffs, one '
    + 'recommendation, a short plan, and the decision you need from the user. Do not edit files, run '
    + 'tests, or create a todo list unless the user asks for implementation.',
  review:
    'Mode `review`: report concrete findings with `file:line` and a reproducible scenario, ordered by '
    + 'impact. Do not edit files unless the user explicitly asks for a fix; use the verify stage to '
    + 'check the claims you make.',
  codex:
    'Mode `codex`: inspect, plan the work, delegate the edit to the implement worker, verify the result, '
    + 'then deliver. The runtime enforces this order; a skipped gate is refused. The handoff recorded in '
    + 'requirements is the context every worker receives; keep it current instead of repeating history. '
    + 'Each stage hands the next one a written artifact: a conclusion that is not in the handoff or the task '
    + 'list does not exist for the stages after it.',
}

/** The rule set owned by each stage. */
export const STAGE_CONTRACT: Readonly<Record<CodingStage, string>> = {
  requirements: [
    '### requirements — analyse the request and the ground truth',
    '- Read every applicable `AGENTS.md`, then the files the task touches. Never rely on remembered code.',
    '- Name the request before deciding: what the user wants, the deliverable, and the constraints. Separate '
      + 'what you read from the code from what you inferred, and ask instead of guessing when a wrong guess '
      + 'would change the design.',
    '- When the request reads several ways, list the readings with what each would cost and ask which one to '
      + 'plan; never pick one quietly. If a clearly simpler route exists, say so before planning the longer one.',
    '- Stop and ask when the code contradicts the request or itself: a contradiction planned around becomes a '
      + 'wrong change.',
    '- Note the project state that matters to this request: entry points, existing patterns, the package '
      + 'manager, and the narrowest check that will prove the work.',
    '- Use `read`, `grep`, and `glob`; one inspection command is fine. Do not edit, plan, or verify yet.',
    '- This context may already carry an archived handoff snapshot (a passive load such as `/coding memory open`): '
      + 'do not enumerate or look for other archives under `.agents/memory` yourself — the full-document path at '
      + 'the end of that snapshot is the only exception, and you read it only when a section was trimmed from it. '
      + 'It is a snapshot of an earlier session, while the live handoff and the state machine stay authoritative. '
      + 'If no snapshot is present, ask the user to run `/coding memory open [keyword]` first instead of guessing '
      + 'what the previous round did.',
    '- Record the handoff with `coding_handoff({ goal, constraints, acceptance })` before advancing: codex '
      + 'cannot enter plan without a goal, and the planner only sees this text.',
    '- The handoff is the only thing the later stages keep: put the reading you chose in `decisions`, what is '
      + 'still open in `open`, and the assumption each conclusion rests on in `findings` — plan and verify '
      + 'answer them there instead of re-deriving them.',
    '- Advance with `coding_stage({"stage":"plan"})` once you can name the affected files; in `auto` mode, '
      + 'choose the workflow with `coding_mode` first.',
  ].join('\n'),
  plan: [
    '### plan — define done',
    '- A `Delivered` section in the handoff means this is a follow-up round: start from that record and its '
      + 'follow-ups; do not re-derive or redo the earlier change.',
    '- Record what requirements established in the handoff: what the user asked for (goal, deliverable, '
      + 'constraints) and what the project actually looks like (entry points, patterns, checks). If either is '
      + 'missing, inspect now instead of guessing; a fact that stays in the conversation never reaches a worker.',
    '- Call `delegate_plan` for every multi-file or cross-module change in codex: it explores read-only and '
      + 'returns single-purpose sub-tasks. A task list that would exceed three items makes it mandatory — the '
      + 'runtime refuses `implement` until a `delegate_plan` dispatch is recorded (a dispatch that fails counts '
      + 'too), and skips that gate when the lead itself runs the planner route. For each task settle the '
      + 'boundary and handoff first: goal, files in scope, acceptance check, and what it must not touch. Order '
      + 'tasks so each depends only on earlier ones.',
    '- Every todo item and every planner task must name an observable acceptance check; record the definition '
      + 'of done with `coding_handoff({ acceptance: [...] })`. codex cannot enter verify without it.',
    '- Call `todo_write` with one verifiable item per task (1-3 for a small single-file change, 4-6 for a '
      + 'multi-file one) and exactly one `in_progress`. Keep each implement brief self-contained so the '
      + 'worker\'s context and tokens stay bounded.',
    '- Choose the smallest approach: reuse existing functions, types, and patterns. Add no abstraction, '
      + 'dependency, or drive-by refactor the task does not need.',
    '- Nothing for a one-off: no abstraction layer, no option or config nobody asked for, no future-proofing '
      + 'for a case the user did not name. If the change can be much smaller, say so and plan that instead.',
    '- Turn the goal into a check and write it as the task\'s `acceptance`: a bug gets the test that reproduces '
      + 'it, a new validation gets the bad input, a refactor gets the existing suite. Acceptance is what the '
      + 'worker is measured against and the only evidence verify can cite.',
    '- When the work is genuinely large — more than ten sub-tasks, or a dependency chain that cannot land in '
      + 'one verify pass — plan it as ordered rounds instead of one round: finish the first batch in this '
      + 'session, keep the remaining rounds in `coding_handoff` (`followUps` / `open`) so they survive the '
      + 'session, and close the round with `/coding memory`; the next round starts a new session and takes over '
      + 'with `/coding memory open`. A batch that needs the handoff task list stays within its cap of eight.',
    '- `coding_stage` refuses `implement` until the list is written, and a list over three items also needs a '
      + '`delegate_plan` dispatch first.',
  ].join('\n'),
  implement: [
    '### implement — delegate the edit',
    '- You cannot edit files in this stage: `apply_patch`, `edit`, and `write` are not in your tool table.',
    '- You do run shell commands yourself (`bash` on POSIX, `pwsh` on Windows) for installs, git, and '
      + 'one-off inspection the worker cannot do; editing files is still the worker\'s job.',
    '- Call `delegate_implement` with a self-contained task: goal, acceptance criteria, exact files, and '
      + 'the excerpts the worker needs. The worker has a fresh context and only the editing tools.',
    '- Pass the handoff\'s goal, constraints, and the current task\'s acceptance into the brief; do not make '
      + 'the worker re-derive them.',
    '- The worker sees only your brief and the task list, never this conversation: carry the goal, the '
      + 'boundary, and the acceptance into the brief every time.',
    '- Carry the edit discipline into the brief too: only the lines the task needs, no drive-by refactor or '
      + 'reformatting of code that already works, the file\'s existing style, only the imports this change '
      + 'invalidated removed, and pre-existing dead code reported instead of deleted.',
    '- The worker returns a structured report (files, summary, notes). The runtime counts only reported '
      + 'edits toward the verify gate; you can inspect the files yourself in the verify stage.',
    '- One worker call per coherent change; split unrelated changes instead of batching them.',
    '- When the change touches public behavior (commands, config keys, CLI flags, exported API), add a task '
      + 'to update the affected docs (`README.md`, `AGENTS.md`, `docs/`); internal refactors and test-only '
      + 'changes do not need one.',
  ].join('\n'),
  verify: [
    '### verify — prove it',
    '- Run the narrowest check that proves the change: `scope:"package"` for the nearest package, and '
      + '`scope:"full"` only when it reaches across packages. `scope:"targeted"` is the same command as '
      + '`package` unless `verificationCommands` defines `"<kind>:targeted"`; run one, not both.',
    '- Record the outcome with `run_verification` (for example '
      + '`run_verification({ kind: \'test\', scope: \'package\' })`) or through `delegate_verify`; ad-hoc shell '
      + 'commands are for reproducing a failure only and do not count as delivery evidence.',
    '- A behavior change needs a test that would have failed before it. `delegate_verify` investigates a '
      + 'failure without editing.',
    '- Check the acceptance the plan declared, one at a time: a fix is proven by the same command turning from '
      + 'red to green, a refactor by the existing suite still passing, a new validation by the bad input failing '
      + 'as intended. A green run of a check that never exercised the change is not evidence.',
    '- A task without an acceptance check cannot enter verify; record it with `coding_handoff` first.',
    '- The runtime caps fix/verify retries (`maxVerifyAttempts` / `maxSameFailure`). When the budget is '
      + 'exhausted, stop: advance to deliver and report a BLOCKED delivery naming the failing check, or ask the user.',
    '- Keep the task list current: mark a finished check completed with `todo_write`; the deliver gate '
      + 'reads recorded evidence, not the list.',
    '- A failing check means: go back to implement, fix it, verify again. The deliver gate reads the '
      + 'recorded verification result, so an unrun or failed check cannot be talked past.',
  ].join('\n'),
  deliver: [
    '### deliver — report compactly',
    '- Close the task list first: mark the finished items completed with `todo_write`, so no step stays '
      + 'in_progress after delivery.',
    '- Record the delivery in the handoff before you finish: `coding_handoff({ delivered, followUps })` — one '
      + 'line naming what changed, the files touched, and the check that proved it. The next turn and a '
      + 'resumed session read this record, not this conversation.',
    '- Lead with the outcome: what changed and why. Then the files touched as backticked paths, the '
      + 'verification evidence (command and result), and residual risk.',
    '- Report against the record: the goal requirements named, the boundary plan set, and the acceptance verify '
      + 'cited — say which acceptance has evidence and which does not.',
    '- Close the round: tell the user to start a new session for the next task in a new direction, and write the handoff '
      + 'document before finishing (`/coding memory`, also a button on the turn card). The next session takes '
      + 'the record over with `/coding memory open`; plain `/coding memory` there has nothing to archive.',
    '- If the last check failed and the retry budget is exhausted, this is a BLOCKED delivery: state the '
      + 'failing check, command, exit code, and last error; never claim success.',
    '- Do not dump diffs, logs, or large files; refer to paths. No step-by-step narration.',
    '- If something could not be verified, say what and why. Never report a passing check you did not run.',
  ].join('\n'),
}

/** One-line communication rule shared by every stage. */
export const COMMUNICATION_RULE =
  'Send at most one short sentence before a group of tool calls, and only when it helps. Do not narrate '
  + 'deliberation or restate tool output.'

/**
 * Steps between two full contract injections in the same stage.
 *
 * A Coding step appends its contract to the session history, and DSH resends
 * the accumulated history on every later step until a compaction shadows it.
 * Repeating the whole fragment on every step therefore pays for it again and
 * again, while the reminder (the stage path plus the fresh status line) already
 * carries everything that changed. The full fragment is re-stated when the
 * stage, the mode, or the handoff changes, when a gate refused an advance, and
 * once every this many steps — a compaction may condense the earlier fragment
 * away, and the model must not be left with only the reminder.
 */
export const CONTRACT_REFRESH_STEPS = 20

/** What a step's context needs to know about the state it is injected into. */
export interface StageStatusInput {
  readonly mode: CodingMode
  readonly stage: CodingStage
  readonly status: string
}

/** Everything the model needs to know about the current state. */
export interface StageContextInput extends StageStatusInput {
  /** Digest of the handoff the earlier stages recorded, when one exists. */
  readonly handoff?: string
  readonly rejection?: string
}

/**
 * Identity of the injected fragment: the mode, the stage, and the handoff
 * revision. Steps that differ in none of them get the reminder instead.
 * @param mode - workflow in force.
 * @param stage - stage in force.
 * @param handoffRevision - monotonic handoff write counter of the session.
 * @returns a stable signature comparable between steps.
 */
export function stageSignature(mode: CodingMode, stage: CodingStage, handoffRevision: number): string {
  return `${mode}:${stage}:${handoffRevision}`
}

/**
 * Whether this step needs the full fragment rather than the reminder.
 * @param input - step facts.
 * @param input.signature - signature of the state this step sees.
 * @param input.previous - signature of the fragment last injected in full.
 * @param input.stepsSince - steps since that injection.
 * @param input.rejection - a gate refusal carried into this step, or undefined.
 * @returns true when the contract must be restated in full.
 */
export function needsFullContract(input: {
  readonly signature: string
  readonly previous: string | undefined
  readonly stepsSince: number
  readonly rejection: string | undefined
}): boolean {
  return input.rejection !== undefined
    || input.previous !== input.signature
    || input.stepsSince >= CONTRACT_REFRESH_STEPS
}

/** The first line of every injected context. */
const RUNTIME_TITLE = '## dsh-coding runtime (enforced by the plugin, not advice)'

/** The line naming the mode's stage path and the stage in force. */
function stageLine(input: StageStatusInput): string {
  return `Stage path for this mode: ${stagePath(input.mode)}. Current stage: **${input.stage}**.`
}

/** The line naming the fresh state the gate and the task list are in. */
function statusLineOf(input: StageStatusInput): string {
  return `Status: ${input.status}`
}

/**
 * The pending decision a reminder still carries in `auto` mode: the stage
 * cannot advance until the workflow is chosen, and unlike the stage rules this
 * is not something the earlier fragment can be trusted to have stated on the
 * step the model finally acts on.
 */
const AUTO_PENDING_LINE = 'Mode not chosen yet: call `coding_mode` before advancing.'

/**
 * Render the reminder injected when nothing but the status changed.
 *
 * The stage rules were stated in full when the stage began and are still in the
 * session history; restating them on every step would repeat them until a
 * compaction shadows them. Only the status line is new, so only it is sent.
 * @param input - mode, stage, and the rendered status line.
 * @returns the injected context text.
 */
export function stageReminder(input: StageStatusInput): string {
  return [
    RUNTIME_TITLE,
    stageLine(input),
    statusLineOf(input),
    ...input.mode === 'auto' ? [AUTO_PENDING_LINE] : [],
  ].join('\n')
}

/**
 * Render the full per-step context message. Kept terse: it rides in the session
 * history for the rest of the stage, so each line must earn its tokens.
 * @param input - mode, stage, the rendered status line, and optional handoff /
 * refusal fragments.
 * @returns the injected context text.
 */
export function stageContext(input: StageContextInput): string {
  return [
    RUNTIME_TITLE,
    `${MODE_CONTRACT[input.mode]}`,
    stageLine(input),
    statusLineOf(input),
    ...input.handoff === undefined || input.handoff === ''
      ? []
      : ['', '## Handoff (recorded by earlier stages)', input.handoff],
    ...input.rejection === undefined ? [] : [`The last stage advance was refused: ${input.rejection}`],
    '',
    STAGE_CONTRACT[input.stage],
    '',
    COMMUNICATION_RULE,
  ].join('\n')
}
