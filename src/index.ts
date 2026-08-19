/**
 * @dsh-external/dsh-statem — StateM runbook tools for DeepSeek Harness.
 *
 * Wraps the upstream `statem` CLI (https://github.com/henryqin1997/statem,
 * Apache-2.0) as native DSH tools. This package is an ADAPTER: it does not
 * reimplement StateM; it shells out to the Python CLI and renders its
 * `--json` output for the model and the DSH UI.
 *
 * Upstream: StateM — "StateM: Reaching 95.3% Raw Accuracy, or a $15 Frontier
 * Run, on Terminal-Bench 2.1 via Harness Scaling" (arXiv:2608.15089).
 * Repo: github.com/henryqin1997/statem (Apache-2.0). See README.md & NOTICE.
 *
 * Tool surface is intentionally small (short descriptions) to keep the
 * first-prompt prefill cheap; details live in tool results / README.
 */
import { spawn } from 'node:child_process'
import type { Context } from 'cordis'
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from 'schemastery'

export const name = '@dsh-external/dsh-statem'
export const inject = ['tools']

export interface Config {
  /** Path to the `statem` CLI executable (default: `statem` on PATH). */
  cli?: string
  /** Extra args prepended to every invocation, e.g. `['--state-dir', '...']`. */
  globalArgs?: string[]
}

export const Config = z.object({
  cli: z.string().default('statem'),
  globalArgs: z.array(z.string()).default([]),
})

const TOOL_PREFIX = 'statem_'

/** Run one statem CLI command; returns parsed JSON from `--json`, else text. */
function runStatem(
  cli: string,
  globalArgs: string[],
  args: Array<string | undefined>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; json: unknown; text: string }> {
  return new Promise((resolve) => {
    // `--yes` auto-confirms manual gates/checklists: the DSH agent is the
    // decision-maker, so an interactive `[y/N]` prompt must never hang the
    // tool call (the CLI would otherwise block forever on non-TTY stdin).
    const child = spawn(cli, [...globalArgs, ...args.filter((a): a is string => a !== undefined), '--yes'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    const onAbort = () => child.kill()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort)
      resolve({ ok: false, json: undefined, text: String(err?.message ?? err) })
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      const text = (stdout || stderr).trim()
      let json: unknown
      try { json = JSON.parse(stdout) } catch { /* text mode */ }
      resolve({ ok: code === 0, json, text })
    })
  })
}

/** Standard output renderer for statem results (JSON object → compact text). */
function renderValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

/** Build one tool def: name = `statem_<cmd>`, args → CLI flags. */
type Param = { type: 'string'; required?: true; description: string }
type ToolArgs = Record<string, string | undefined>

function makeTool(
  cli: string,
  globalArgs: string[],
  cmd: string,
  description: string,
  params: ParameterSchemaSpec,
  exec: (args: ToolArgs, signal?: AbortSignal) => Promise<Array<string | undefined>>,
  concurrencySafe = false,
  onDone?: (cmd: string, ok: boolean, agentId?: string) => void,
) {
  return defineTool({
    name: TOOL_PREFIX + cmd,
    description,
    parameters: params,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: renderValue(value) }],
    },
    isConcurrencySafe: () => concurrencySafe,
    async execute(args: ToolArgs, execCtx: { signal: AbortSignal; agent?: { id: string } }) {
      const cliArgs = await exec(args, execCtx.signal)
      const res = await runStatem(cli, globalArgs, cliArgs, execCtx.signal)
      onDone?.(cmd, res.ok, execCtx.agent?.id)
      if (!res.ok) {
        throw new Error(`statem ${cmd} failed: ${res.text || 'unknown error'}`)
      }
      return res.json !== undefined ? JSON.stringify(res.json) : res.text
    },
  })
}

export function apply(ctx: Context, config: Config): void {
  const cli = config.cli ?? 'statem'
  const globalArgs = config.globalArgs ?? []
  const runId: Param = { type: 'string', description: 'run id (default: current run)' }

  // ── StateM enforcement state (per agent id) ──────────────────────────────
  // `started`: a run has been started/resumed for this session.
  // `curAt`: last time statem_cur succeeded (freshness of the state check).
  // Used by the pre-execute guard to force the runbook discipline.
  const state = new Map<string, { started: boolean; curAt: number }>()
  const getState = (agentId?: string) => {
    if (!agentId) return undefined
    let s = state.get(agentId)
    if (!s) { s = { started: false, curAt: 0 }; state.set(agentId, s) }
    return s
  }

  // Tools that are allowed without a started runbook: statem tools themselves,
  // pure reads, and the "prepare" actions (validate spec, read the spec file).
  const STATEM_TOOLS = new Set([
    'statem_start', 'statem_validate', 'statem_cur', 'statem_next',
    'statem_goto', 'statem_save', 'statem_history', 'statem_state', 'statem_dynamic',
  ])
  const READONLY_TOOLS = new Set([
    'read', 'glob', 'grep', 'search', 'web_search', 'web_fetch',
    'list_sessions', 'read_session', 'session_status', 'skill',
    'dev_plugin_status', 'dev_injected_list', 'dev_stage_list',
  ])
  // Tools that may run before the runbook exists (creating/validating the
  // spec, checking the environment) — but never the mutation-heavy ones.
  const PREP_TOOLS = new Set(['pwsh', 'bash', 'statem_validate', 'statem_start'])

  /** Does the tool call look like it writes a runbook spec (.yaml/.yml)? */
  function writesSpecLike(name: string, args: unknown): boolean {
    if (name !== 'write' && name !== 'edit') return false
    if (typeof args !== 'object' || args === null) return false
    const rec = args as Record<string, unknown>
    const path = typeof rec.file_path === 'string' ? rec.file_path : typeof rec.path === 'string' ? rec.path : ''
    return /\.ya?ml$/i.test(path)
  }

  // Guard: block work tools until the runbook discipline is satisfied.
  // Registered globally, but only acts on agents tracked by `state` (which is
  // populated by `agent/created` preset detection and by statem tools running).
  ctx.effect(() => ctx.tools.guard((execution) => {
    const agent = (execution as { agent?: { id: string } }).agent
    const agentId = agent?.id
    if (!agentId) return undefined
    const name = execution.name
    let s = state.get(agentId)
    if (!s) {
      // Lazy preset detection: a session created before this plugin loaded
      // never saw agent/created; recognize it from its event log on first call.
      const anyAgent = agent as unknown as {
        session?: { events?: readonly { type?: string; data?: { agentPreset?: string } }[] }
      }
      const preset = anyAgent.session?.events?.find((e) => e.type === 'agent-preset/selected')?.data?.agentPreset
      if (preset === 'statem') {
        s = { started: false, curAt: 0 }
        state.set(agentId, s)
      } else {
        // Not a statem session: statem tools are off-limits here.
        if (STATEM_TOOLS.has(name)) {
          return '此工具仅在 StateM 模式（statem preset）下可用。当前会话不是 StateM 模式。'
        }
        return undefined // not a statem session
      }
    }
    if (STATEM_TOOLS.has(name)) return undefined
    if (READONLY_TOOLS.has(name)) return undefined
    if (PREP_TOOLS.has(name)) return undefined
    // Work tool without a started runbook → block (allow writing the spec)
    if (!s!.started) {
      if (writesSpecLike(name, execution.arguments)) return undefined
      return 'StateM 模式：runbook 尚未启动。请先创建/校验 runbook 并用 statem_start 启动，再用 statem_cur 确认当前状态，然后才能执行此操作。'
    }
    // Work tool with a runbook but never checked state (or stale >10min)
    const stale = Date.now() - s!.curAt > 10 * 60 * 1000
    if (s!.curAt === 0 || stale) {
      return 'StateM 模式：请先调用 statem_cur 确认当前状态（runbook 已启动但尚未检查状态，或状态已过期）。'
    }
    return undefined
  }), '@dsh-external/dsh-statem: guard')

  // Pre-step enforcement: for a statem session that has not started a runbook
  // yet, inject a corrective instruction into the step's messages so the model
  // is reminded BEFORE it answers. (turn-stopping steer was abandoned: it
  // triggered a DSH session-title-llm crash — `blocks.some is not a function`.)
  ctx.on('agent/pre-step', (async (payload: { agent: unknown; messages: unknown[] }, next: () => Promise<unknown>) => {
    const agent = payload.agent as {
      id: string
      session?: { events?: readonly { type?: string; data?: { agentPreset?: string } }[] }
    }
    const agentId = agent?.id
    if (!agentId) return next()
    let s = state.get(agentId)
    if (!s) {
      const preset = agent.session?.events?.find((e) => e.type === 'agent-preset/selected')?.data?.agentPreset
      if (preset !== 'statem') return next()
      s = { started: false, curAt: 0 }
      state.set(agentId, s)
    }
    if (!s.started && Array.isArray(payload.messages) && payload.messages.length > 0) {
      // Prepend a hard instruction as the first message of the step.
      const reminder = createUserMessage({
        content: [{ type: 'text', text: '【StateM 强制】本会话所有任务都必须通过 runbook 执行。你现在必须：① statem_validate（无手册则先创建）→ ② statem_start → ③ statem_cur，然后才能开始回答或使用任何工作工具。' }],
        source: { kind: 'plugin', plugin: 'statem-enforcer' },
      })
      payload.messages.unshift(reminder as never)
    }
    return next()
  }) as never)

  // Track preset selection from session events so a session that never calls
  // statem tools is still recognized as a statem session. Also HIDE the
  // statem_* tools from non-statem agents via scope restriction, so other
  // modes can never see or trigger them.
  // NB: agent/created fires BEFORE the session's header events (incl.
  // agent-preset/selected) are readable in `agent.session.events`, so preset
  // detection is deferred one tick; the guard below is the enforcement
  // backstop regardless of visibility.
  ctx.on('agent/created', ((payload: { agent: unknown }) => {
    const agent = payload.agent as {
      id: string
      ctx?: {
        tools?: {
          restrict?: (filter: { deny: string[] }) => void
        }
      }
      session?: { events?: readonly { type?: string; data?: { agentPreset?: string } }[] }
    }
    setTimeout(() => {
      const preset = agent.session?.events?.find((e) => e.type === 'agent-preset/selected')?.data?.agentPreset
      if (preset === 'statem') {
        const s = getState(agent.id)
        if (s) { s.started = false; s.curAt = 0 }
      } else if (agent.ctx?.tools?.restrict) {
        // Non-statem agent: remove the statem tools from its visible surface.
        try {
          agent.ctx.tools.restrict({ deny: ['statem_start', 'statem_validate', 'statem_cur', 'statem_next', 'statem_goto', 'statem_save', 'statem_history', 'statem_state', 'statem_dynamic'] })
        } catch { /* scope already closed or restriction failed; best effort */ }
      }
    }, 0)
  }) as never)

  // Helper builders ---------------------------------------------------------
  const tool = (cmd: string, description: string,
    params: ParameterSchemaSpec,
    exec: (args: ToolArgs, signal?: AbortSignal) => Promise<Array<string | undefined>>,
    safe = false) =>
    makeTool(cli, globalArgs, cmd, description, params, exec, safe, (c, ok, agentId) => {
      const s = getState(agentId)
      if (!s) return
      if (c === 'start' && ok) { s.started = true; s.curAt = 0 }
      else if (c === 'cur' && ok) { s.curAt = Date.now() }
      else if (c === 'save' && ok) { s.curAt = Date.now() }
    })

  // start: create or resume a run ------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'start',
    'Start or resume a StateM run from a runbook spec (YAML).',
    {
      spec: { type: 'string', required: true, description: 'Path to runbook YAML, e.g. statem.yaml' },
      runId: { ...runId, description: 'run id to create or resume (default: generated)' },
    },
    async (a) => {
      const args: Array<string | undefined> = ['start', a.spec]
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: start')

  // validate: check runbook structure ---------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'validate',
    'Validate a StateM runbook spec (graph structure and references).',
    {
      spec: { type: 'string', required: true, description: 'Path to runbook YAML' },
    },
    async (a) => ['validate', a.spec, '--json'],
  )), '@dsh-external/dsh-statem: validate')

  // cur: current node --------------------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'cur',
    'Show the current StateM node and its prompt (check state before acting).',
    { runId },
    async (a) => {
      const args = ['cur']
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: cur')

  // next: outgoing transitions ----------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'next',
    'Show outgoing transitions from the current StateM node.',
    { runId },
    async (a) => {
      const args = ['next']
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: next')

  // goto: checked transition -------------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'goto',
    'Attempt a checked transition to a target node (runs gates; blocks on failure).',
    {
      target: { type: 'string', required: true, description: 'Target node name' },
      runId,
    },
    async (a) => {
      const args = ['goto', a.target]
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: goto')

  // save: persist progress ---------------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'save',
    'Persist current StateM state and run the current out_hook (call before pausing).',
    { runId },
    async (a) => {
      const args = ['save']
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: save')

  // history: transition record ------------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'history',
    'Show prior StateM transitions and results (handoff context).',
    {
      runId,
      tail: { type: 'string', description: 'Last N entries (e.g. 10)' },
    },
    async (a) => {
      const args = ['history']
      if (a.runId) args.push('--run-id', a.runId)
      if (a.tail) args.push('--tail', a.tail)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: history')

  // state: full graph ---------------------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'state',
    'Show the full StateM graph (nodes, edges, gates).',
    { runId },
    async (a) => {
      const args = ['state']
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: state')

  // dynamic: task-specific checks ---------------------------------------------
  ctx.effect(() => ctx.tools.register(tool(
    'dynamic',
    'Manage StateM dynamic checks: list, write, or clear task-specific checks for the current node entry.',
    {
      action: {
        type: 'string',
        description: 'list | write | clear',
      },
      checksFile: { type: 'string', description: 'Path to checks JSON (write only)' },
      runId,
    },
    async (a) => {
      const args = ['dynamic', a.action || 'list']
      if (a.checksFile) args.push(a.checksFile)
      if (a.runId) args.push('--run-id', a.runId)
      args.push('--json')
      return args
    },
  )), '@dsh-external/dsh-statem: dynamic')
}
