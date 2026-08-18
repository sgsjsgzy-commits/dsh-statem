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
    const child = spawn(cli, [...globalArgs, ...args.filter((a): a is string => a !== undefined)], {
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
    async execute(args: ToolArgs, execCtx: { signal: AbortSignal }) {
      const cliArgs = await exec(args, execCtx.signal)
      const res = await runStatem(cli, globalArgs, cliArgs, execCtx.signal)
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

  // Helper builders ---------------------------------------------------------
  const tool = (cmd: string, description: string,
    params: ParameterSchemaSpec,
    exec: (args: ToolArgs, signal?: AbortSignal) => Promise<Array<string | undefined>>,
    safe = false) =>
    makeTool(cli, globalArgs, cmd, description, params, exec, safe)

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
