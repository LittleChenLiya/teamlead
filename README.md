[中文](README.zh.md) | English | [日本語](README.ja.md) | [한국어](README.ko.md) | [Español](README.es.md)

# teamlead

A team lead for Codex, Claude Code and other coding agents: one goal becomes parallel task lines, verified artifacts, resumable runs and one merged report.

The same engine ships as the `teamlead` CLI, an MCP server and a DeepSeek Harness plugin. Your agent understands and calls; teamlead schedules, executes and keeps a recoverable record.

[![npm](https://img.shields.io/npm/v/@xiangyixie/teamlead.svg)](https://www.npmjs.com/package/@xiangyixie/teamlead) [![MCP Registry](https://img.shields.io/badge/MCP-Registry-2f81f7)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.LittleChenLiya/teamlead) [![Glama score](https://glama.ai/mcp/servers/LittleChenLiya/teamlead/badges/score.svg)](https://glama.ai/mcp/servers/LittleChenLiya/teamlead) [![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com) [![Listed in Awesome MCP Servers](https://sagargupta.online/awesome-mcp-servers/badge.svg)](https://github.com/Sagargupta16/awesome-mcp-servers) [![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/littlechenliya/teamlead) [![teamlead MCP on mcprush](https://mcprush.com/badge/teamlead-mcp/score.svg)](https://mcprush.com/to/teamlead-mcp?ref=badge)

Listed in [awesome-mcp-servers](https://github.com/Sagargupta16/awesome-mcp-servers), [Awesome-MCP-ZH](https://github.com/yzfly/Awesome-MCP-ZH), [awesome-mcp-list](https://github.com/MobinX/awesome-mcp-list), [awesome-agent-orchestrators](https://github.com/andyrewlee/awesome-agent-orchestrators) and [mcpservers.org](https://mcpservers.org/servers/littlechenliya/teamlead).

```bash
# First run: a read-only repo tour; uses your existing Claude/Codex login
npx -y @xiangyixie/teamlead demo

# Connect Codex and/or Claude Code: register MCP and the auto-dispatch rules
npx -y @xiangyixie/teamlead setup --host codex
npx -y @xiangyixie/teamlead setup --host claude

# Or run your own goal directly without a host
npx -y @xiangyixie/teamlead run "Group feedback.csv into three themes and write a one-page release note into deliverables/" --backend codex
```

Node ≥ 22.15, zero runtime dependencies, state stays local. That floor is for running the CLI on its own; inside DeepSeek Harness the host is stricter (`dsh@0.2.2-rc.1` needs Node ≥ 24.9.0, 0.3.x needs `^24.22.3 || >=26.13.1`), so follow the host's floor there. `demo` starts a read-only repository tour through the selected backend; run `teamlead doctor` first to check it. `setup` backs up existing files first; add `--dry-run` to preview changes.

The npm package is `@xiangyixie/teamlead`, published by the same author as the GitHub account [LittleChenLiya](https://github.com/LittleChenLiya).

<img width="760" alt="One real run in DeepSeek Harness: one goal handed to the superagent, which runs it and returns the summary and artifacts in a session" src="https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/demo.gif">

## What it takes off your plate

|  | Several sessions by hand | teamlead |
| --- | --- | --- |
| Dispatch | Write each prompt, re-explain the project | One goal, split by dependency |
| Progress | Switch windows, remember who is where | Every line reports into one place |
| Interruption | Closing a window or restarting the host loses the thread | State is on disk, the run resumes |
| Blast radius | You notice after the fact | It stops before acting, naming source, path, reason |
| Delivery | Copy, stitch, write the summary yourself | Artifacts are checked against the run's working directory, then summarized |

If these five rows are what your day looks like, a star helps.

Unlike a host's built-in subagents: the plan, the parallelism, the acceptance checks and the merged report are one resumable run record. Restart the host or kill the process, and it continues from the same plan.

## What that command does

What happens, in order:

1. It reads the working directory and splits the goal into subtasks that can run at the same time.
2. It runs them with an agent CLI you already installed and logged in (default `claude`, or `--backend codex` / `--backend opencode`).
3. It watches each line; a failure keeps its reason instead of claiming success.
4. It merges everything into one report and prints it.

Progress and reports live under `~/.teamlead/state`, so a killed process can be picked up again:

```bash
teamlead status <runId> --wait 600   # keep waiting until it ends or times out
teamlead resume <runId>              # continue from the recorded plan after a crash
teamlead report <runId>              # print the merged report only
teamlead cancel <runId>              # stop the lines that are still running
teamlead list                        # recent runs
teamlead doctor                      # which command is used, where state lives
```

`doctor` lists whether `claude` / `codex` / `opencode` are found, and when it falls back to the copy a desktop app installed. Child agents use those CLIs' own login state; teamlead never stores a key. `--agent-command` is written into the local run record so `resume` can reuse it — do not put keys in the command line; a command that looks like it carries one is not persisted and `resume` asks for it again.

### Hard ceilings on spend and time (1.0.1)

`--max-calls`, `--max-tokens` and `--deadline` are three independent limits, and each one counts something different:

- **`--max-calls`** counts every child process the run starts, including planning attempts and repair retries. `--max-calls 2` is usually "one planning attempt + one subtask", not two subtasks.
- **`--max-tokens`** only works when the child agent reports usage. A custom `--agent-command` usually reports nothing, so this ceiling never trips; the call count and the deadline still apply.
- **`--deadline`** is one execution window, not the whole run: finishing a queue and every `resume` restart it. `0` is rejected instead of being read as "no limit".

A resume can tighten a ceiling but never raise it; a run stopped by one of them needs a new run, not a bigger budget on the old one.

### OpenCode: the desktop app already brings a CLI

The OpenCode desktop installer ships a CLI. On Windows teamlead finds it by itself, with nothing extra to install and nothing to add to PATH:

```bash
teamlead run "Group the feedback in feedback.csv into three themes, put them in deliverables/" --backend opencode
```

It runs `opencode run --auto --format json`: `--auto` lets the child edit files without a permission prompt nobody can answer, and `--format json` is what makes tokens and cost readable. The account you logged into in the desktop app applies as is.

If `opencode` is already on PATH (say `npm i -g opencode-ai`), that copy is used instead.

### Bring your own agent command

`claude`, `codex` and `opencode` are built in. Anything else goes through `--agent-command`, or the `TEAMLEAD_AGENT_COMMAND` env var. There is one rule: the command reads the prompt from stdin and writes the answer to stdout.

```bash
teamlead run "translate the README into English" --agent-command "my-agent"
```

The lines below follow each project's own docs. Neither command is installed on this machine, so start with a one-line goal when you try one:

| CLI | How to wire it | Notes |
| --- | --- | --- |
| Gemini CLI | `--agent-command "gemini"` | Piping into `gemini` is its headless mode and the answer goes to stdout. Add `--yolo` for it to actually edit files; without it you only get advice |
| Qwen Code | `--agent-command "qwen"` | Same lineage as Gemini CLI, piped input is treated as headless input too; `-p "..."` works as well, but the prompt then has to sit in the argument |

Some commands take no stdin and only accept a file holding the message (for example `aider`). Write `{prompt_file}` in the command line instead: teamlead writes the prompt to a temp file, substitutes its path, and removes the file afterwards.

```bash
teamlead run "turn note.md into a step list" --agent-command "aider --message-file {prompt_file} --yes-always"
```

Output from these commands is read as plain text; only the claude JSON envelope and the opencode event stream carry usage, so token counts for the rest are recorded as unknown. Commands not listed here (Cursor CLI, Crush, …) work as long as they satisfy the rule above; no flags are made up for the ones I have not installed.

Qoder, Trae, DeepSeek Harness, Codex++, ChatGPT and 豆包 are graphical apps with nothing to call from a terminal, so they cannot be a backend: teamlead needs a command that reads stdin and writes stdout.

### Point the child at another gateway

When `claude` or `codex` is configured to go through a host-only gateway, a headless run hangs on that route. `--agent-env` changes the route for one run without touching the global config:

```bash
teamlead run "translate the README" --backend codex \
  --agent-env CODEX_HOME=/path/to/relay-codex \
  --agent-env OPENAI_API_KEY=sk-...
```

Put a one-off `config.toml` in that `CODEX_HOME`: `base_url` points at a relay that speaks the Responses API, and `env_key = "OPENAI_API_KEY"` makes the key arrive from the flag above.

`--agent-env` repeats, and `KEY=VALUE` stays one argument. Values show up in the process list; for anything long-lived, prefer a key already present in the parent environment over a flag.

## One real run

`--backend codex` in an empty directory, told to write `hello.txt`:

```
$ teamlead run "create hello.txt here with the text teamlead ok" --backend codex
[teamlead] started 20261204T021135-aa53
20261204T021135-aa53  completed  2/2 subtasks done

- Create the text file: done, hello.txt contains "teamlead ok" (11 bytes).
- Check the contents: the file exists and matches what was asked.
```

Kill it halfway, come back later:

```
$ teamlead list
20261204T021325-d6ef  interrupted  0/1 subtasks done  host process stopped while the run was active

$ teamlead resume 20261204T021325-d6ef
20261204T021325-d6ef  completed  1/1 subtasks done
```

The output above is from a real terminal, not edited by hand beyond translating the Chinese report.

Planning reports progress every 30 seconds. The default total limit is 180 seconds per attempt, and 90 seconds without any child output stops an idle attempt early for retry. Continuous output from a slow model is not treated as idleness. Tune with `--planner-timeout <seconds>` and `--planner-idle-timeout <seconds>`; `0` disables the corresponding limit. Standalone CLI guidance never points to a nonexistent `superagent_answer`, and terminal runs no longer show planner questions that were bypassed by the assumptions path.

## Connect Codex / Claude Code (MCP)

One command registers the MCP server and installs the auto-dispatch rules:

```bash
npx -y @xiangyixie/teamlead setup --host codex --backend codex
npx -y @xiangyixie/teamlead setup --host claude --backend claude
```

Options: `--host codex|claude|all`, `--dry-run`, `--no-agents-md`, `--cwd`, `--state-dir`. Codex uses `~/.codex/config.toml` and `AGENTS.md`; Claude Code uses `~/.claude.json` and `~/.claude/CLAUDE.md` by default. `CODEX_HOME` / `CLAUDE_CONFIG_DIR` redirect them to the corresponding profile directories. Existing files are backed up, and repeat runs only update teamlead's own block; `--dry-run` writes nothing and creates no backups.

Auto-dispatch stays conservative: it starts a run for two or more independent workstreams, cross-file changes or long-running jobs, while a single answer or small edit stays in the current agent. Use `--no-agents-md` to skip the rules, remove the `<!-- teamlead:begin -->` … `<!-- teamlead:end -->` block, or say "do not use teamlead for this request". To unregister MCP: `codex mcp remove teamlead`, `claude mcp remove teamlead`, or delete the config entry.

Restart the host and state the goal directly; naming teamlead is optional. `teamlead_run` / `resume` first sends a very short backend probe by default. Known login, gateway or quota failures stop before creating a doomed run; skip with `preflight: false` or CLI `--no-preflight`.

Real host acceptance is intentionally not part of `npm test`. `--mode setup` needs no model login; `list` and `run` modes require a logged-in host CLI and model quota:

```bash
npm run acceptance:host-mcp -- --host codex --mode run
npm run acceptance:host-mcp -- --host claude --mode list
npm run acceptance:host-mcp -- --host codex --mode setup
```

The script records dry-run's zero writes, setup idempotence/backups, host MCP discovery, the MCP stdio handshake, an actual host tool call, and a real worker run separately. It verifies that the backup is byte-identical to the pre-setup config, a second setup leaves config bytes unchanged, existing instruction files stay untouched with `--no-agents-md`, and another MCP server plus Claude project/top-level state survive. Codex gets a temporary `CODEX_HOME`; its copied auth file is deleted afterwards. Claude gets a temporary strict MCP config and isolated HOME / `CLAUDE_CONFIG_DIR`, leaving the real `~/.claude.json` and session directories untouched. `--mode setup` verifies setup, discovery and handshake without a model login or quota; `--mode list` also calls `teamlead_list`; `--mode run` additionally starts a real run with at least two subtasks through the host, calls `teamlead_status`, and verifies `hello.txt`. Evidence is retained under the system temp directory by default, and any failed layer makes the command exit non-zero. When Claude is logged out or the Codex gateway returns 502, setup/handshake may pass while the host tool call remains explicitly blocked; that is not an end-to-end pass.

On Windows headless Codex, a tool call can stop at `user cancelled MCP tool call` unless an approval policy is selected. The acceptance command uses `--dangerously-bypass-approvals-and-sandbox` for this purpose; use it only in the disposable workspace. Manual automation needs the same flag or an equivalent explicit approval policy.

### Other MCP hosts / manual config

Cursor and other MCP hosts can add the server manually:

```json
{
  "mcpServers": {
    "teamlead": { "command": "npx", "args": ["-y", "@xiangyixie/teamlead", "mcp"] }
  }
}
```

Six tools are exposed: `teamlead_run`, `teamlead_status`, `teamlead_resume`, `teamlead_list`, `teamlead_report`, `teamlead_cancel`. A model can pass `waitSeconds` to wait for a result, or take the `runId` and check back later. Completed quick answers arrive as early answers while slower file tasks are still running.

### Install as a Claude Code plugin

If you would rather not paste that config, install this repository as a plugin marketplace: the same MCP server is mounted for you, plus six slash commands.

```bash
claude plugin marketplace add LittleChenLiya/teamlead
claude plugin install teamlead@teamlead
```

Then dispatch work from your own conversation:

```
/teamlead:run Group the feedback in feedback.csv into three themes, then write a one-page release note into deliverables/
/teamlead:list
/teamlead:status 20261204T021135-aa53
/teamlead:report 20261204T021135-aa53
/teamlead:resume 20261204T021325-d6ef
/teamlead:cancel 20261204T021325-d6ef
```

The plugin carries no second implementation: a few command files and one `.mcp.json`, still pointing at `npx -y @xiangyixie/teamlead mcp`.

## Use it inside DeepSeek Harness

Installed as a plugin, the sidebar gains a **Superagent** entry: every task line's progress, your mid-run corrections, approval cards and artifacts stay in one conversation, and a host restart resumes the run.

```bash
dsh plugin --profile web add @xiangyixie/teamlead@1.0.2
```

Bump that version when you upgrade. Installing without a version lets pnpm's minimum-release-age policy skip a fresh release and report success for an older one.

Restart DSH afterwards. The plugin runs on the session's model route, so no extra API key.

A plain conversation starts with only `superagent_help`. The Superagent panel declares the ten core tools (`superagent_start`, `superagent_status`, `superagent_list`, `superagent_cancel`, `superagent_resume`, `superagent_followup`, `superagent_inject`, `superagent_answer`, `superagent_repo_wiki`, `superagent_help`). Calling `superagent_help` adds `superagent_goal`, `superagent_memory`, `superagent_template`, `superagent_schedule` and `superagent_audit` for the rest of the session, plus `superagent_ontology` when `ontology.enabled` is on. Sixteen in total.

### Task lines: several jobs at once

![Task lines in the console conversation](https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/console-task-lines.png)

### All done: summary and artifacts

![Summary and artifacts once everything finished](https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/console-summary.png)

### A card appears only when you need to decide

![An approval card waiting for a decision](https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/approval-card.png)

## What it does today

- Simple goals are executed directly; complex ones become parallel subtasks, four at a time by default.
- Reads the repository ontology (modules, entry points, dependencies, conventions) before dispatching, so it knows where the work goes. No paid model calls, no source changes.
- Progress, your added requirements, and artifacts stay in one conversation; standalone, the same records land in the state directory where you can read them later.
- Each run records decisions, dead ends, and next steps; the relevant ones come back before the next plan. Notes are searchable, editable, deletable, timestamped and sourced.
- A user profile is on by default: facts, preferences, and decisions with their reasons, stored separately and reused across projects.
- Browser and Windows desktop control run in the background without stealing focus. Dangerous actions still need your approval.
- Declared artifacts are verified against the working directory; a missing file is an error that names the directories searched, not a claim of success.
- Long work resumes: goal mode has machine checks and round limits, cron tasks fire on schedule, and a host restart does not end the run.
- Spending is capped, the cost is printed, and the call log stays next to the artifacts.

## FAQ

**Do I need an API key?** No. teamlead drives the CLI agents you already installed and logged in, and stores no credentials. If a backend is missing, `teamlead doctor` says which command it looked for.

**Does it only work with Claude Code?** No. `run --backend codex` and `--backend opencode` select Codex CLI and OpenCode, and `--agent-command` points at any command that takes a prompt and writes into the working directory.

**What happens if a session dies or I close the terminal?** Run state lives under `~/.teamlead/state`, and `resume` starts only the lines that were not finished. Completed lines are not re-run.

**How does it decide a task line is done?** Each line declares the files or command output it will produce, and the run checks them before marking the line complete. A line that claims success without its artifacts is reported as failed.

**Why parallel lines instead of one long session?** One context degrades as it fills. Splitting a goal into dependency-aware lines keeps each prompt small, and independent lines finish at the same time instead of one after another.

**What stops runaway cost?** Per-run call and token caps: the run stops at the cap and prints what it spent. Standalone CLI mode has no approval gate; approval cards exist only in the DSH plugin.

**Is it a sandbox?** No. Agents write directly to your working tree. Independent lines are expected to own different files, but review before merging and use a branch or worktree for anything risky.

**What happens when two lines write the same file?** `workspaceIsolation` gives each worker its own git worktree and branch, and the branches are merged back one at a time. A conflict is aborted and both sides kept. A local file already sitting at a path the branch changes holds that branch back instead of being overwritten — including an ignored file, which plain `git status` hides and `git merge` would silently replace. A declared artifact under an ignored path (`dist/`) is force-added so it reaches the branch, which means it becomes a tracked file. A checkout is only deleted when harvesting found nothing, the branch is not ahead of HEAD, and nothing uncommitted or ignored is left in it; a declared artifact counts as delivered only when the checkout's index tracks it or the main checkout already has the same bytes, so releasing never deletes the only copy. When a declared artifact never reaches the main checkout the worktree is kept, the run drops to `partial`, and status names the files and how to finish (copy them out, or `git add -f` and commit there first). When what is left is only undeclared build output or dependencies (`node_modules`), the worktree is kept and named too, but the run stays `completed` and no copy instruction is printed. Scope: isolation covers workers only. The planner inherits the session directory, the aggregator and the acceptance judge run in a run-scoped scratch directory, and the reviewer runs inside the worker's checkout with the read-only preset you configured (without one, the review is recorded as unverified and never spawned).

## Boundaries

- A job one model call can answer is a net loss here.
- Subtasks are delegated one level deep. Standalone runs use the installed CLI's own login; teamlead stores no credentials.
- The local console listens on `127.0.0.1` only, mints a new token on every start, requires `Authorization: Bearer`, and rejects any Host header that is not loopback.
- Desktop control works in the background; an elevated action that bypasses confirmation needs your click on the card.

## Upgrading from the old name

This project was called `dsh-superagent`, published as `@xiangyixie/dsh-superagent`. It is now teamlead, published as `@xiangyixie/teamlead`. Installs that already exist on DSH 0.2 keep working. On 0.3 you have to switch to `@xiangyixie/teamlead@1.0.0`: the old package's `engines.dsh` range stops below 0.3, so the host rejects it before installing anything. Upgrading is `remove` first and then `add`. The plugin id inside DSH, the tool names (`superagent_*`) and the state directory are unchanged, so old sessions and old state need no migration.

Both names exist on npm: `@xiangyixie/teamlead` is live, and the old package is marked deprecated with a pointer to the new one.

## Tests, eval and benchmark

```bash
npm run check             # what CI runs: tests + packed-file check + first-run eval
npm test                  # tests only, no network
npm run eval:first-run    # 5 deterministic scenarios through the real CLI entry
npm run benchmark:parity  # stub harness only; there is no real comparison yet
```

`eval:first-run` drives `bin/teamlead.js` with the fake backend in `test/fixtures/fake-agent-cli.mjs`, isolated state and a throwaway workspace — no network, no model quota, about 12 seconds. It covers: a one-line answer, two parallel subtasks, a report-only deliverable accepted, a short reply rejected (negative control), and an auth failure classified as `auth` with a doctor/login hint. It runs once per build, from `npm run check` — not from `npm test`.

It does not cover model quality, the real `claude` / `codex` / `opencode` CLIs (login, quota, rate limits), the DSH host, or the browser UI. `npm run test:host-integration` is a subset of `test/*.test.mjs`, so it already runs in `npm test` and CI and needs no login. `npm run acceptance:host-mcp` needs a login only for its `list` / `run` modes (`--mode setup` needs none), and `npm run acceptance:real-prompt` needs a real backend; all three acceptance commands stay out of CI.

Reading the output: one `PASS <scenario> (<ms>)` line per scenario, then `5/5 场景通过`. A failing scenario makes the command exit 1, which fails `npm run check` and the CI job. `--json` prints a machine-readable summary; `--only=<scenario>` reruns one.

`benchmark:parity` is a stub: both sides run the same deterministic fixtures, so its scores are not a comparison and should not be quoted. A real run needs `--config` with two real runners. The cases, the runner protocol and an empty result table (numbers marked 待实测, pending measurement) are in [docs/benchmark-parity.md](docs/benchmark-parity.md).

## Docs

If it saves you the job of juggling sessions, a star keeps it going: [Star the repo](https://github.com/LittleChenLiya/teamlead)

- [Full Chinese manual](README.zh.md) (every config key, troubleshooting, internals)
- [Host compatibility](docs/host-compat.md)
- [Changelog](CHANGELOG.md)

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

MIT License
