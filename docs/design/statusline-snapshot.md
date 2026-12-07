# The statusline draws; ccx-agent holds the values

ccx-agent is the one holder of every value the statusline and the herdr agents pane show. Values reach it by six routes (below); the statusline asks it once per render and draws the session snapshot that comes back, and ccx-agent pushes changes to the agents pane itself. Values that only one user's environment has (a cloud bill, a GPU notebook, a PR's CI, a task board) are not ccx's words: ccx runs the user's commands for them (probes) or takes what the user's hooks send, and carries the output without reading it.

## Why

- Goal: make one render cheap enough that the statusline's `refreshInterval` can be turned back on, so idle sessions redraw too. Today one render costs 370-428 ms of wall time, 0.32 s of CPU and 71 process starts (claude-config `statusline-command.sh` on an 8-core machine, 2026-11-29; 338-398 ms re-measured on 2026-12-07, item by item in `measurements/statusline-render-cost.md`). With `refreshInterval` on, every session would pay that at every interval.
- Today the statusline is fetcher, store and view at once. Each render runs `git` 8-9 times, `df`, `akapen list`, `jq` on several files and `ccx-agent status`; `bg_cached` starts `gh`, `docker ps`, `rc-status`, `claude auth status`, cost and quota scripts in the background when a machine-wide `/tmp` cache is past its TTL.
- The herdr agents pane only changes when something renders or a hook runs: the statusline and hooks call `herdr pane report-metadata` themselves. A session that stopped (a `Stop` hook decided why) is not redrawn, so `herdr-stopped-token.sh` exists only to push that one value to the pane. Devin has no statusline at all, so its pane values come from `devin-herdr`, a Python copy of the statusline's rules.
- A session's activity (running, waiting, stopped and why) has four writers today (the Stop hook, resume's re-judging, `devin-herdr`, the statusline), each writing files the others read.
- The center sees none of it: a session's context use, its rate limits, its branch exist only in a terminal.

## To-Be

```mermaid
sequenceDiagram
    participant HK as hook / ccx CLI
    participant SL as statusline
    participant AG as ccx-agent
    participant HD as herdr agents pane
    participant CT as ccx-center
    HK->>AG: declared values (unix socket)
    loop on events and on each probe's interval
        AG->>AG: refresh built-ins and agent probes
    end
    loop every pull interval
        AG->>CT: pull center probe readings
        CT-->>AG: readings
    end
    AG->>HD: on change, report-metadata (keys to tokens from the user's config)
    SL->>AG: render (statusline input), unix socket only
    AG-->>SL: session snapshot
    AG-)CT: on change, copy machine values, activity and declared state
```

- One call per render, as today. The call carries the statusline input and returns the session snapshot. Everything else is already in memory; the handler forks nothing.
- No network on the render path and none on the agents pane path. The center is a copy, not a source the view reads: when it is down, the statusline and the pane still draw what the local ccx-agent holds, and center probe readings show their age.
- While ccx-agent runs, files under `~/.claude/sessions/<id>/` are written by it only. Hooks and the ccx CLI send values over the unix socket; ccx-agent keeps writing the files so a restart, the reaper and older readers still find them. With no ccx-agent, the CLI writes the files itself, as today (`scope.md`: the local thing works with the central pieces absent).

## Routes

A route is how a value first reaches ccx-agent. The way out is the same for every route (render reads it, the agents pane gets it on change, the center gets a copy on change), so routes are named by the way in. To add a value, pick its route with the chart below, then its unit (session / worktree / repo / repo × branch / machine / center) and its interval.

| Route | Who produces the value | When | Examples |
|---|---|---|---|
| declared | a hook or the ccx CLI, sent to ccx-agent the moment it changes | event | activity and why it stopped, archived / pinned / role / label / task / metadata, turns |
| statusline input | Claude Code gives it to the statusline; render hands it to ccx-agent | each render | rate limits, context use, model, cost |
| built-in | ccx-agent itself, from what ccx already depends on | event or always | load, git, a session's memory, login email |
| agent probe | a command the user configured, run by ccx-agent | interval | PR / CI, Remote Control state, akapen reviews, AI quota, Devin usage |
| center probe | a command the user configured on the center host, pulled by agents | interval | the Claude status page, cloud bills that one key on the center host can read |
| view-local | the statusline itself, never through ccx-agent | each render | elapsed time, render count |

```mermaid
flowchart TD
    Q1{Who first knows<br/>the value changed?} -->|a hook or the ccx CLI| D[declared]
    Q1 -->|only Claude Code's statusline input has it| I[statusline input]
    Q1 -->|the render itself| L[view-local]
    Q1 -->|nobody tells; someone must fetch it| Q2{Can ccx fetch it with<br/>what it already depends on?}
    Q2 -->|yes: kernel, git, Claude Code's or Devin's files, herdr| B[built-in]
    Q2 -->|no: a third-party tool or key| Q3{Is it the same value<br/>from every machine?}
    Q3 -->|yes| CP[center probe]
    Q3 -->|no| AP[agent probe]
```

- Why a stopped session shows 🤔 / ✋ / 🚨 / 📭: the Stop hook (claude-config) decides with the user's judging model and sends the result as a declared value. The decision stays in the hook; ccx-agent only holds and forwards the result. The judging model and its key are the user's tools, not ccx's.
- Built-in takes only what ccx already depends on. kaneo, akapen, cr, gh, docker and cost sources are probes, so ccx carries neither their names nor their credentials.

## Values

- Unit: what the value differs by. Sessions sharing a unit share one fetch.
- When: always = in the background whether or not a session exists / while alive = on an interval while a session of that unit runs / event = when a hook, the CLI or a render arrives / input = only in the statusline input.
- Intervals below are starting points, settled when each step is measured. "Today" is claude-config `statusline-command.sh` and its `bg_cached` TTLs (2026-12-05 main).

### Machine and center

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| load, memory, CPU count, disk, host, user | machine | always, 10 s | built-in | sync per render |
| docker count | machine | always, 30 s | agent probe (machine) | `bg_cached` 30 s |
| Claude status page | center | always, 5 min | center probe | `bg_cached` 300 s per machine |

### Accounts

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| Claude rate limits (5 h / week) | Claude account | input; the latest per account is kept | statusline input | stdin |
| plan, login email | Claude home (config dir) | event: that home's `.claude.json` changed | built-in | `bg_cached` 60 s / 3600 s, one email per machine (mixes up a second account in another config dir) |
| AI quota (agy, opencode, copilot, ...), Devin usage | this machine's logins | always, 1-5 min | agent probe (machine) | `bg_cached` 60-300 s |
| Modal / Sakura / Paperspace bill and state, Jev credits | the key's account | always, 5-15 min | center probe when the key is on the center host, otherwise agent probe (machine) | `bg_cached` 300-900 s per machine |
| cr (CodeRabbit CLI) runs left | repo × account | while alive, 5 min | agent probe (repo) | `bg_cached` 300 s per session |

### Repo and branch

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| branch, dirty, ahead / behind, stash, last commit | worktree | event: render, `PostToolUse` of Bash, `CwdChanged`, `Stop`; at most once per few seconds | built-in | 8-9 `git` calls per render |
| PR state and title | repo × branch | while alive, 5 min, and after a push | agent probe (repo × branch) | `bg_cached` 300 s keyed by branch name only, so two repos' same branch name collide |
| CI state | repo × branch | while alive, 1 min while running | agent probe (repo × branch) | `bg_cached` 60 s, same collision |

### Session

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| activity and why it stopped | session | event: `UserPromptSubmit` / `Stop` / `StopFailure` / `SessionStart` | declared (hook) | four writers, files |
| archived, pinned, role, label, task, metadata | session | event: `ccx session ...` | declared (CLI) | the CLI writes files, ccx-agent reads them per request |
| turns, heartbeat count | session | event: prompt, heartbeat | declared (hook) / ccx-agent's own heartbeat | `/tmp` counter / `ccx-agent status` |
| model, context, cache, cost, effort, session name | session | input | statusline input | stdin |
| the same for a Devin session | session | event | built-in, from Devin's own records (`sessions.db`) | none; Devin has no statusline |
| Remote Control state, loaded channels | session | while alive, 1 min | agent probe (session) | `bg_cached` 60 s |
| memory (PSS) | session process | while alive, 1 min | built-in | `bg_cached` 60 s |
| kaneo task title and state | session | event (attach, status change) and while alive, 5 min | declared for the reference, agent probe (session) for title and state | sync per render |
| akapen unresolved count | session | while alive, 1 min | agent probe (session) | `akapen list` per render |
| herdr pane id and socket | session | event: `SessionStart`, resume | declared (hook) | env, frozen at exec (#94) |
| elapsed, render count | render | each render | view-local | `/tmp` files |

- Always-fetched values are per machine, per center or per machine login. Per-session values are fetched only while the session runs or on its events; idle sessions cost no `git` or `gh`.
- Values only the statusline input has (rate limits, context, model) change only when a render brings them. Whether a render started by `refreshInterval` carries fresh input is not checked yet (Open).

## Declared values

- A new RPC on the unix socket only (name decided in step 1) sets one declared value for one session: the existing declared state (`session-state.md`) and the new hook-sent values (activity, pane id and socket). `GetSessionStatus` stays read-only; it is also served over TCP to other hosts.
- `ccx session ...` sends through it instead of writing files. ccx-agent validates with the same rules as today (`text-cases.json`, `role-cases.json`, the metadata key rule), writes the file, and forwards to the center as today.
- When ccx-agent does not answer on its socket, the CLI validates and writes the file itself, as today, so `ccx session ...` and the hooks that call it keep working on a machine without ccx-agent (`scope.md`, "the central pieces may be absent"; `session-state.md`, "local first"). There is still one writer at a time: the CLI writes only when no ccx-agent is there to. A ccx-agent that starts later reads the files, as it does today. A file written by hand is still read, as `session-state.md` says.
- Session ids of both products are accepted (#373, done in #374).

## The render call

- A new RPC on the unix socket only (name decided in step 1). The CLI reads the statusline input from stdin: `ccx-agent render --session <id> < input.json`. A sampled input is 1252 bytes; the request limit is 64 KiB.
- ccx-agent keeps the latest input per session (and the rate limits per account), merges it with what it holds and returns the snapshot. The shape of the snapshot is settled together with the Bun / TS rewrite of claude-config's statusline, which only lays out lines from it.

## The agents pane

- ccx-agent sends `herdr pane report-metadata` itself when a value changes, so an idle session's pane changes too. Sending from outside the pane works: from a bare environment (`env -i HOME PATH`, no `HERDR_*`, the same as the systemd unit) `report-metadata` exited 0 and `herdr pane get` showed the token (2026-12-06). ccx-agent already calls herdr from its unit to deliver messages to Devin.
- Which key goes to which herdr token is the user's config; token names and their order are the user's herdr layout. ccx sends nothing that is not mapped.
- The pane id and socket come from the session's `SessionStart` hook as declared values. When herdr restarts, the tokens are gone; ccx-agent notices the restart and sends what it holds again.
- With this, the statusline, `herdr-stopped-token.sh` and `devin-herdr` stop calling herdr.

## When ccx-agent is down or slow

- The statusline shows nothing for the values ccx-agent serves and marks the agent as unreachable (today's 🛰️✗). It does not fetch them itself. This is the rule `session-state.md` already set for declared state, applied to every value.
- A render that exceeds the budget (today `--timeout 500ms`) is the same as the agent being down. #189 (status takes up to 2 s under host load) is a prerequisite of step 1.
- Mixed versions across machines: claude-config drops its own fetching of a value only after every machine runs a ccx-agent that serves it (#195 is how a lagging machine is noticed).

## Probes

A probe is a command the user configures, run on an interval by ccx-agent or, on the center host, by the center. Its stdout is the probe reading, kept under the probe's key. ccx gives the key and the reading no meaning, the same line as `metadata` in `session-state.md`.

### Where they are configured

- Agent probes: `~/.config/ccx/config.toml` on the machine, `[[probe]]` tables. File only: the config ladder (env, git config) cannot hold an array of tables.
- Center probes: the center host's own config, never received over the wire. An agent cannot tell the center what to run.
- The credentials a probe needs live where it runs, put there by the user. ccx never carries them.

```toml
# ~/.config/ccx/config.toml (a machine)
[[probe]]
key = "pr"
command = "/home/me/bin/my-pr-state"   # gets CCX_SESSION_ID, CCX_CWD, CCX_REPO, CCX_BRANCH, CCX_CLAUDE_HOME
interval = "5m"
scope = "repo-branch"

[[probe]]
key = "ai-quota"
command = "/home/me/bin/ai-quota-refresh"
interval = "5m"
scope = "machine"
```

### Scopes

| Runner | machine | repo | repo-branch | session | global |
|---|---|---|---|---|---|
| agent | once for the machine | once per repo with a running session | once per repo and branch with a running session | once per running session | not allowed |
| center | not allowed | not allowed | not allowed | not allowed | every agent pulls it |

- repo and repo-branch let sessions in the same repo share one `cr usage` or one `gh pr view`. The repo is the session worktree's `origin` URL; a worktree without one is its own repo.
- There is no account scope. What a probe measures is the user's business, and one machine can hold several Claude homes. Claude account values come from the statusline input.

### Running a probe

- Timeout per probe (default 30 s); the process group is killed on timeout. A tick is skipped while the previous run of the same probe and unit is alive.
- Output cap (default 4 KiB); above it the run counts as failed.
- Environment: the agent's, plus `CCX_*` for the unit. The agent's systemd user unit gets the PATH of the shell that ran the installer, less the entries a unit should not carry (`apps/agent/README.md`). A command outside that PATH needs an absolute path.
- A run fails on non-zero exit, timeout or the output cap. Exit 0 with empty stdout is a reading (empty). stderr is logged, not kept.
- A failure keeps the previous reading and records the failure and when it happened; `taken_at` stays the time of the last success. A reading older than 10 intervals is dropped.
- Keys follow the metadata key rule of `session-state.md`. The same key in two scopes of one machine's config is a config error, reported at start. Agent probe readings and center probe readings are kept apart in the snapshot, so a key the center also uses neither collides nor overwrites; the view picks which one it shows.
- The agent pulls center readings every minute (and on start); the center returns all its global readings.

### Against the scope checks

- `scope.md` lists ccx-agent's verbs as COLLECT, START and CARRY. A probe is COLLECT: it gathers a fact and forwards it without deciding anything from it. What is new is that ccx-agent starts the gathering process itself instead of receiving it from a hook.
- It is a concern of its own (`probe`, ADR 0002): inert with no `[[probe]]` table, so on by default does nothing.
- The center gains an executor for the center host's own config. It runs nothing an agent sends.

## What the center keeps

- A copy of each machine's machine values, sessions' activity and declared state, sent asynchronously when they change (not per render: an active session renders 300-430 times an hour). The center keeps the latest; history (#83) is a later decision.
- Rate limits per Claude account, keyed by login email. Percentages are account-wide already, so "what is left" is one report, not a sum. Reports from several machines arrive out of order, so arrival does not decide: per window, a report with a later `resets_at` replaces the kept one, and with the same `resets_at` the higher `used_percentage` is kept (usage only grows inside a window). ccx-agent keeps its per-account value by the same rule. The email stays on the user's LAN, like every other collected field.
- Center probe readings, which agents pull.
- Nothing the statusline or the pane reads goes through the center. Showing another machine's sessions in one pane, if wanted later, is the local ccx-agent pulling them from the center and serving them locally.

## Steps

Each step lands on its own. claude-config drops its own fetching of a value only after every machine's ccx-agent serves it.

| Step | What | Repos | Needs |
|---|---|---|---|
| 0 | Measure one render value by value (ms, process starts), and `ccx-agent status` at idle and under load (#189) | claude-config, ccx | - |
| 1 | The declared-value RPC and the render RPC; `ccx session ...` writes through ccx-agent | ccx | 0, #189 |
| 2 | Activity and why it stopped as declared values; the four writers send to ccx-agent | claude-config, ccx | 1, and claude-config's split of the state mark into two slots |
| 3 | ccx-agent sends to the agents pane; keys to tokens from the user's config; the statusline and helpers stop calling herdr | ccx, claude-config | 2 |
| 4 | Built-ins: machine, git, login email per Claude home, Devin's session values | ccx | 1 |
| 5 | Agent probes; claude-config drops `bg_cached` for moved values | ccx, claude-config | 1 |
| 6 | Copies to the center, and center probes pulled by agents | ccx | 4, 5 |
| 7 | Turn `refreshInterval` back on. Measure one render (one round trip and drawing) under host load, estimate CPU for all sessions × interval, then choose the interval | claude-config | 1-5 |

## Rejected

- Fetch everything at the center: git, load and a session's process live on the machine.
- The statusline or the pane reads through the center: a LAN round trip per render, and nothing on screen when the center is down.
- Hooks keep writing files and ccx-agent watches them: two writers stay, and every reader needs the same validation.
- A separate devin-agent process for Devin sessions: a second resident with the same values; ccx-agent reads Devin's records the same way it reads Claude Code's.
- ccx-agent rebuilds the statusline input from the transcript: rate limits, context window size and fast mode are not in it.
- Build the user's cost, quota, PR and task sources into ccx: they are one user's tools; ccx would carry their names and credentials.
- A center that fetches values tied to each machine's logins (agy, opencode, Devin usage, Claude rate limits): those logins are on the machines.
- Refresh per-session built-ins on a fixed timer: git for idle sessions, and a stale branch between ticks.
- The statusline falls back to its own fetch when ccx-agent does not answer: two paths to keep in step for a state (agent down) that is shown as an error anyway.
- The statusline input or declared writes on `GetSessionStatus`: a write on a read-only RPC that is also served over TCP.

## Open

- Whether a render started by `refreshInterval` gets fresh statusline input (rate limits, context). If not, those stay stale while idle; checked before step 7.
- How the herdr pane id is followed when herdr compacts ids (#94), now that ccx-agent sends to the pane from outside it.
- Built-ins on macOS: no `/proc`; which calls replace it. Covered by tests only.
