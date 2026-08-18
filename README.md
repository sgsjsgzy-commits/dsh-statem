# dsh-statem

**StateM runbook tools for DeepSeek Harness (DSH)** — an adapter that wraps the
upstream [StateM](https://github.com/henryqin1997/statem) CLI as native DSH tools.

> **Not a fork, not a reimplementation.** This package *adapts* the upstream
> StateM command-line state machine into DeepSeek Harness's tool registry. All
> state-machine logic lives in the upstream Python package; this package only
> shells out to the `statem` CLI and renders its `--json` output for the DSH
> agent loop and UI.

## Attribution (出处声明)

| | |
|---|---|
| **Paper** | StateM: Reaching 95.3% Raw Accuracy, or a $15 Frontier Run, on Terminal-Bench 2.1 via Harness Scaling |
| **arXiv** | [arXiv:2608.15089](https://arxiv.org/abs/2608.15089) |
| **Upstream repo** | [github.com/henryqin1997/statem](https://github.com/henryqin1997/statem) |
| **Upstream license** | [Apache License 2.0](https://github.com/henryqin1997/statem/blob/main/LICENSE) |
| **This package** | `@dsh-external/dsh-statem` — a DSH adapter wrapping the upstream CLI |

- The upstream code is © its authors (Qin, Lu, Wang, Wang) and licensed under
  Apache-2.0; see [`NOTICE`](./NOTICE) and the upstream LICENSE.
- This adapter package is licensed under **Apache-2.0** as well (see
  [`LICENSE`](./LICENSE)), in compliance with upstream terms. The LICENSE file
  includes the upstream copyright notice.
- **Modifications**: the upstream StateM core is used unchanged (as a
  dependency). The adapter itself is original work that only calls the upstream
  CLI. Any changes we make are additive wrapper code, clearly marked as
  `dsh-statem`'s own.

### Is this plagiarism / does it violate the license?

**No.** Apache-2.0 explicitly permits redistribution, modification, and
derivative works as long as you (1) retain copyright and license notices,
(2) state that you changed the files, and (3) keep the same license. This
package satisfies all three: it retains the upstream notice (`NOTICE`),
documents that it is an adapter (this README), and ships Apache-2.0.

## What this plugin does

It exposes the StateM CLI as DSH tools so the agent can drive stateful runbooks
natively:

| Tool | Maps to |
|---|---|
| `statem_start` | `statem start <spec> [--run-id ID]` — create/resume a run |
| `statem_validate` | `statem validate <spec>` — check runbook structure |
| `statem_cur` | `statem cur` — current node + prompt |
| `statem_next` | `statem next` — allowed outgoing transitions |
| `statem_goto` | `statem goto <node>` — checked transition (gates run) |
| `statem_save` | `statem save` — persist state, run out_hook |
| `statem_history` | `statem history [--tail N]` — transition record |
| `statem_state` | `statem state` — full graph |
| `statem_dynamic` | `statem dynamic [list\|write\|clear]` — task-specific checks |

All tools run `statem <cmd> ... --json` and return the parsed JSON.

## Requirements

- **Python ≥ 3.11** with the upstream `statem` package installed and `statem` on
  `PATH`:
  ```bash
  git clone https://github.com/henryqin1997/statem.git
  cd statem && python3 -m pip install -e .
  ```
- A runbook YAML (see upstream `examples/coding-agent.yaml`).

## Install into DSH

This package is built as a DSH bundle plugin. Build and inject it:

```bash
bash scripts/build.sh          # compile src/ → lib/
# then install the bundle into your DSH profile (e.g. via dev_install_package)
```

Configuration (plugin settings):

| Key | Default | Meaning |
|---|---|---|
| `cli` | `statem` | Path to the statem CLI executable |
| `globalArgs` | `[]` | Extra args prepended to every call (e.g. `["--state-dir", "$HOME/.local/state/statem/myproj"]`) |

## Typical agent loop

```
statem_validate statem.yaml
statem_start statem.yaml --run-id demo
statem_cur
# ... agent works ...
statem_goto execute        # gates run; may block
statem_save                # before pausing
statem_history --tail 10   # handoff context
```

## License

Apache-2.0. See [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).
