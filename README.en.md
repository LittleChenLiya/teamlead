[中文](README.zh.md) | English | [日本語](README.ja.md) | [한국어](README.ko.md) | [Español](README.es.md)

# teamlead

A team lead for Codex, Claude Code and other coding agents: one goal becomes parallel task lines, verified artifacts, resumable runs and one merged report.

The same engine ships as the `teamlead` CLI, an MCP server and a DeepSeek Harness plugin. Your agent understands and calls; teamlead schedules, executes and keeps a recoverable record.

[![npm](https://img.shields.io/npm/v/@xiangyixie/teamlead.svg)](https://www.npmjs.com/package/@xiangyixie/teamlead) [![MCP Registry](https://img.shields.io/badge/MCP-Registry-2f81f7)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.LittleChenLiya/teamlead) [![Glama score](https://glama.ai/mcp/servers/LittleChenLiya/teamlead/badges/score.svg)](https://glama.ai/mcp/servers/LittleChenLiya/teamlead) [![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com) [![Listed in Awesome MCP Servers](https://sagargupta.online/awesome-mcp-servers/badge.svg)](https://github.com/Sagargupta16/awesome-mcp-servers) [![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/littlechenliya/teamlead)

Listed in [awesome-mcp-servers](https://github.com/Sagargupta16/awesome-mcp-servers), [Awesome-MCP-ZH](https://github.com/yzfly/Awesome-MCP-ZH), [awesome-mcp-list](https://github.com/MobinX/awesome-mcp-list), [awesome-agent-orchestrators](https://github.com/andyrewlee/awesome-agent-orchestrators) and [mcpservers.org](https://mcpservers.org/servers/littlechenliya/teamlead).

```bash
# First run: a read-only repo tour; uses your existing Claude/Codex login
npx -y @xiangyixie/teamlead demo

# Nothing installed yet? The same command replays a recorded run instead
npx -y @xiangyixie/teamlead demo --replay

# Connect Codex and/or Claude Code: register MCP and the auto-dispatch rules
npx -y @xiangyixie/teamlead setup --host codex
npx -y @xiangyixie/teamlead setup --host claude

# Or run your own goal directly without a host
npx -y @xiangyixie/teamlead run "Group feedback.csv into three themes and write a one-page release note into deliverables/" --backend codex
```

Node ≥ 22.15, zero runtime dependencies, state stays local. `demo` starts a read-only repository tour through the selected backend; when no `claude` / `codex` / `opencode` is installed it falls back to a recorded replay, says so, and still writes a real run record, a real artifact check, a real review and a real merged report. `teamlead doctor` shows which backend it would use. `setup` backs up existing files first; add `--dry-run` to preview changes.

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

`doctor` lists whether `claude` / `codex` / `opencode` are found, and when it falls back to the copy a desktop app installed. Child agents use those CLIs' own login state; teamlead never stores a key.

## Roles, reusable flows, and the moments a person decides

Five things used to exist only in the engine and the Chinese manual. They are now first-class in the CLI, so a terminal user gets the same team the host console shows.

### Roles: `teamlead roles`

Four built-in execution roles ship with the engine: 研究员 (researcher), 执行者 (executor), 写作员 (writer) and 复核员 (reviewer), each with its own tools and permissions. `teamlead roles` prints the roster; the host console assigns them to subtasks.

```bash
teamlead roles
```

### Independent review: `--reviewer`

With `--reviewer`, every finished line is inspected by a **separate child process** before its result counts. The reviewer gets the goal, the acceptance conditions and the workspace, returns `{"verdict":"pass"|"fail", evidence, issues}`, and a rejected line is marked `unverified` instead of being reported as done.

```bash
teamlead run "fix the failing upload test and prove it" --backend codex --reviewer
```

A host reviewer runs under a preset that removes write tools. The CLI has no host presets, so `--reviewer` uses a child of the same backend: the same permissions as the worker it inspects. Treat its verdict as evidence, not as a sandbox boundary.

### Reusable flows: `teamlead flow`, `--flow`

Long work has a few recurring shapes. They are written down once as templates — a fixed skeleton with named holes, plus when *not* to use them — and reused instead of retyping the prompt.

```bash
teamlead flow list
teamlead flow show bugfix-verify
teamlead run --flow bugfix-verify \
  --set symptom="upload returns 500 for files over 2 MB" \
  --set reproduction="npm test -- upload" \
  --set expected="the upload succeeds and the file is stored" \
  --set scope="src/upload/, test/"
```

Four built-ins ship: `bugfix-verify`, `review-fix`, `docs-examples`, `research-report`. A missing parameter is refused with the exact `--set` to add; a template never fills in a plausible default. Custom flows live in `<stateDir>/templates/<id>.json` with the same fields.

### The human decision gate: `attention` + `teamlead answer`

A worker that genuinely needs your call ends its reply with one structured question (question, options, why it cannot decide), and delivers everything that does not depend on the answer. The run keeps that question as an open item; answering it continues **the same run** instead of starting a new one.

```bash
teamlead sessions                                        # which runs are waiting on you
teamlead answer 20261214T134215-32b1 "方案 A" --attention q3
```

In DeepSeek Harness this is the approval card you click; standalone it is that command. A generic "confirm every step" gate is deliberately not offered — it turns long work into a queue of prompts.

### HTML deliverables: `--html`, and checked artifacts

A subtask can declare the files it will produce; the run checks size and type before the line counts (HTML is verified as text, an image must really be an image, not a renamed text file). A declared file that is missing fails the line. The run report itself also renders as one self-contained HTML page — inline CSS and SVG, no scripts, no network:

```bash
teamlead run "turn the feedback into a release note" --backend codex --html release.html
teamlead report <runId> --html run.html
```

### IM entry: `--im`

Send the finished run to a Feishu group bot. One HTTPS POST to a custom-bot webhook, no app credentials, no SDK:

```bash
teamlead run "..." --backend codex --im "$FEISHU_BOT_WEBHOOK"
```

The webhook URL carries the bot secret, so it is never printed, never written into an error and never stored in the run record. A failed delivery warns and leaves the run result untouched.

Hosted in DeepSeek Harness, the Feishu integration goes further: an event starts a run and the answer is posted back into the same thread. That inbound side needs a host; the CLI has the outbound side only.

### Multi-session control: `teamlead sessions`

The host board shows live cards because it sits inside a session that can start and answer runs. The terminal equivalent reads the same run files and answers "what needs me, what is running, what can be resumed":

```bash
teamlead sessions
teamlead sessions --json
```

Each row carries status, progress, age and the next command (`status --wait`, `resume`, `answer`). It does not pretend to switch a conversation it does not own; the run records under `~/.teamlead/state` are the shared truth between the terminal, the board and the host.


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
dsh plugin --profile web add @xiangyixie/teamlead
```

Restart DSH afterwards. The plugin runs on the session's model route, so no extra API key.

### Task lines: several jobs at once

![Task lines in the console conversation](https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/console-task-lines.png)

### All done: summary and artifacts

![Summary and artifacts once everything finished](https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/console-summary.png)

### A card appears only when you need to decide

![An approval card waiting for a decision](https://raw.githubusercontent.com/LittleChenLiya/teamlead/main/docs/images/approval-card.png)

## What it does today

- Simple goals are executed directly; complex ones become parallel subtasks, four at a time by default.
- Four execution roles, reusable flows, an independent reviewer, a human decision gate, HTML deliverables, an IM exit and a terminal session overview are reachable from the CLI, not only from the host console.
- Reads the repository ontology (modules, entry points, dependencies, conventions) before dispatching, so it knows where the work goes. No paid model calls, no source changes.
- Progress, your added requirements, and artifacts stay in one conversation; standalone, the same records land in the state directory where you can read them later.
- Each run records decisions, dead ends, and next steps; the relevant ones come back before the next plan. Notes are searchable, editable, deletable, timestamped and sourced.
- A user profile is on by default: facts, preferences, and decisions with their reasons, stored separately and reused across projects.
- Browser and Windows desktop control run in the background without stealing focus. Dangerous actions still need your approval.
- Declared artifacts are verified against the working directory; a missing file is an error that names the directories searched, not a claim of success.
- Long work resumes: goal mode has machine checks and round limits, cron tasks fire on schedule, and a host restart does not end the run.
- Spending is capped, the cost is printed, and the call log stays next to the artifacts.

## FAQ

**Can I see what it does before installing anything?** Yes. `npx -y @xiangyixie/teamlead demo` needs neither a host nor an agent CLI: with no backend installed it replays a recorded run and says so. The plan, the parallel lines, the artifact check, the independent review and the merged report are real records; only the child turns are recorded. Install `claude` / `codex` and rerun the same command for the live version.

**Do I need a host for roles, flows, review, the decision gate and IM?** No. `teamlead roles`, `teamlead flow`, `--reviewer`, `teamlead answer`, `teamlead sessions`, `--html` and `--im` all work from the terminal. Two things stay host-side: the clickable approval card, and the inbound Feishu event that starts a run from a chat message.

**Do I need an API key?** No. teamlead drives the CLI agents you already installed and logged in, and stores no credentials. If a backend is missing, `teamlead doctor` says which command it looked for.

**Does it only work with Claude Code?** No. `run --backend codex` and `--backend opencode` select Codex CLI and OpenCode, and `--agent-command` points at any command that takes a prompt and writes into the working directory.

**What happens if a session dies or I close the terminal?** Run state lives under `~/.teamlead/state`, and `resume` starts only the lines that were not finished. Completed lines are not re-run.

**How does it decide a task line is done?** Each line declares the files or command output it will produce, and the run checks them before marking the line complete. A line that claims success without its artifacts is reported as failed.

**Why parallel lines instead of one long session?** One context degrades as it fills. Splitting a goal into dependency-aware lines keeps each prompt small, and independent lines finish at the same time instead of one after another.

**What stops runaway cost?** Per-run call and token caps: the run stops at the cap and prints what it spent. There is no per-step approval gate: standalone, a run either answers its own question or leaves one open for `teamlead answer`; approval cards exist only in the DSH plugin.

**Is it a sandbox?** No. Agents write directly to your working tree. Independent lines are expected to own different files, but review before merging and use a branch or worktree for anything risky.

## Boundaries

- A job one model call can answer is a net loss here.
- Subtasks are delegated one level deep. Standalone runs use the installed CLI's own login; teamlead stores no credentials.
- The local console listens on `127.0.0.1` only, mints a new token on every start, requires `Authorization: Bearer`, and rejects any Host header that is not loopback.
- Desktop control works in the background; an elevated action that bypasses confirmation needs your click on the card.

## Upgrading from the old name

This project was called `dsh-superagent`, published as `@xiangyixie/dsh-superagent`. It is now teamlead, published as `@xiangyixie/teamlead`. Existing installs keep working; to upgrade, `remove` first and then `add`. The plugin id inside DSH, the tool names (`superagent_*`) and the state directory are unchanged, so old sessions and old state need no migration.

Both names install: `@xiangyixie/teamlead` is live, and the old package is marked deprecated on npm with a pointer to the new one.

## Docs

If it saves you the job of juggling sessions, a star keeps it going: [Star the repo](https://github.com/LittleChenLiya/teamlead)

- [Full Chinese manual](README.zh.md) (every config key, troubleshooting, internals)
- [Host compatibility](docs/host-compat.md)
- [Changelog](CHANGELOG.md)

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

MIT License
