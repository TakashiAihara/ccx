# The statusline draws; ccx-agent holds the values

ccx-agent is the one holder of every value the statusline and the herdr agents pane show. Values reach it by six routes (below); the statusline asks it once per render and draws the session snapshot that comes back, and ccx-agent pushes changes to the agents pane itself. Values that only one user's environment has (a cloud bill, a GPU notebook, a PR's CI, a task board) are not ccx's words: ccx runs the user's commands for them (probes) or takes what the user's hooks send, and carries the output without reading it.

## Why

- Goal: make one render cheap enough that the statusline's `refreshInterval` can be turned back on, so idle sessions redraw too. Today one render costs 338-398 ms of wall time and 81-83 process starts (claude-config `statusline-command.sh` on an 8-core machine, 2026-12-07, value by value in `measurements/statusline-render-cost.md`; an earlier count on 2026-11-29 gave 370-428 ms, 0.32 s of CPU and 71 process starts). With `refreshInterval` on, every session would pay that at every interval. Those are the shell version's numbers; the Bun / TS version that replaced it does the same fetching and took 387-477 ms (8 runs through a preview wrapper, 2026-12-27).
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
        CT-->>AG: center probe readings
    end
    AG->>HD: on change, report-metadata (keys to tokens from the user's config)
    SL->>AG: render (statusline input), unix socket only
    AG-->>SL: session snapshot
    AG-)CT: on change, copy machine values, activity and declared state
```

- One call per render, as today. The call carries the statusline input and returns the session snapshot. Everything else is already in memory; the handler forks nothing.
- No network on the render path and none on the agents pane path. The view never asks the center: center probe readings reach it only through what the local ccx-agent last pulled. When the center is down, the statusline and the pane still draw what the local ccx-agent holds, and center probe readings show their age.
- While ccx-agent runs, ccx's declared-state files under `~/.claude/sessions/<id>/` (`session-state.md`) are written by it only. Other files there (a hook's own, such as claude-config's `label-history.json`) are not ccx's and are left alone. Hooks and the ccx CLI send values over the unix socket; ccx-agent keeps writing the files so a restart, the reaper and older readers still find them. With no ccx-agent, the CLI writes the files itself, as today (`scope.md`: the local thing works with the central pieces absent).

## Routes

A route is how a value first reaches ccx-agent. The way out is the same for every route that goes through ccx-agent (render reads it, the agents pane gets it on change, the center gets a copy on change), so routes are named by the way in. view-local is the exception: it never leaves the statusline. To add a value, pick its route with the chart below, then its unit (session / worktree / repo / repo × branch / machine / center) and its interval.

| Route | Who produces the value | When | Examples |
|---|---|---|---|
| declared | a hook or the ccx CLI, sent to ccx-agent the moment it changes | event | activity and why it stopped, archived / pinned / role / label / task / metadata, herdr pane id |
| statusline input | Claude Code gives it to the statusline; render hands it to ccx-agent | each render | rate limits, context use, model, cost |
| built-in | ccx-agent itself, from what ccx already depends on | event or always | load, git, a session's memory, login email, turns (counted from the hook events ccx-agent receives) |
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
    Q3 -->|yes, and its key can live on the center host| CP[center probe]
    Q3 -->|yes, but its key lives on the machine| AP
    Q3 -->|no| AP[agent probe]
```

- Why a stopped session shows 🤔 / ✋ / 🚨 / 📭: the Stop hook (claude-config) decides with the user's judging model and sends the result as a declared value. The decision stays in the hook; ccx-agent only holds and forwards the result. The judging model and its key are the user's tools, not ccx's.
- Built-in takes only what ccx already depends on: the kernel, git, herdr, and Claude Code's and Devin's own files. Two of those files are new readers: the Claude home's `.claude.json` (login email, plan) and Devin's `sessions.db`. kaneo, akapen, cr, gh, docker and cost sources are probes, so ccx carries neither their names nor their credentials.
- The statusline input already carries the PR number, URL and review state, and the repo, when Claude Code knows them (`measurements/hooks-statusline-fields.md`). ccx-agent uses them when present; the PR / CI probe adds what the input lacks (CI) and serves sessions whose input has no PR yet.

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
| cloud bills, GPU notebook state, paid API credits | the key's account | always, 5-15 min | center probe when the key is on the center host, otherwise agent probe (machine) | `bg_cached` 300-900 s per machine |
| cr (CodeRabbit CLI) runs left | repo × this machine's cr login | while alive, 5 min | agent probe (repo); one cr login per machine user, so repo is enough | `bg_cached` 300 s per session |

### Repo and branch

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| branch, dirty, ahead / behind, stash, last commit | worktree | event: `UserPromptSubmit`, `PostToolUse` of Bash, `CwdChanged`, `Stop`; at most once per few seconds. Not on render: with `refreshInterval` on, render is a timer | built-in | 8-9 `git` calls per render |
| PR state and title | repo × branch | while alive, 5 min; a hook can ask for a run after a push | agent probe (repo × branch) | `bg_cached` 300 s keyed by branch name only, so two repos' same branch name collide |
| CI state | repo × branch | while alive, 1 min | agent probe (repo × branch) | `bg_cached` 60 s, same collision |

### Session

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| activity and why it stopped | session | event: `UserPromptSubmit` / `Stop` / `StopFailure` / `SessionStart` | declared (hook) | four writers, files |
| archived, pinned, role, label, task, metadata | session | event: `ccx session ...` | declared (CLI) | the CLI writes files, ccx-agent reads them per request |
| turns, heartbeat count | session | event: prompt, heartbeat | built-in, from the `UserPromptSubmit` events ccx-agent receives less heartbeat turns / ccx-agent's own heartbeat | `/tmp` counter / `ccx-agent status` |
| model, context, cache, cost, effort, session name | session | input | statusline input | stdin |
| the same for a Devin session | session | event | built-in, from Devin's own records (`sessions.db`) | none; Devin has no statusline |
| Remote Control state, loaded channels | session | while alive, 1 min | agent probe (session) | `bg_cached` 60 s |
| memory (PSS) | session process (from the pid file Claude Code writes under `<claude home>/sessions/`) | while alive, 1 min | built-in | `bg_cached` 60 s |
| kaneo task title and state | session | while alive, 5 min; a hook can ask for a run on attach | declared for the reference, agent probe (session) for title and state | sync per render |
| akapen unresolved count | machine (one `akapen list` lists every session's documents) | while alive, 1 min | agent probe (machine); the view picks the session's rows | `akapen list --session` per render |
| herdr pane id and socket | session | event: `SessionStart`, resume | declared (hook) | env, frozen at exec (#94) |
| elapsed, render count | render | each render | view-local | `/tmp` files |

- "While alive" means while the unit has a session whose lifecycle is `running` (`session-state.md`).
- After a ccx-agent restart: declared values are reread from the files, built-ins and probes run on start, and the statusline input is empty until the session's next render.
- Always-fetched values are per machine, per center or per machine login. Per-session values are fetched only while the session runs or on its events. A running session that waits for input costs only its while-alive probes; ended and archived sessions cost nothing and keep their last values.
- Values only the statusline input has (rate limits, context, model) change only when a render brings them. Whether a render started by `refreshInterval` carries fresh input is not checked yet (Open).

## Declared values

- A new RPC in a new service served on the unix socket only (`AgentService` is also served over TCP): `SetDeclared` in `SessionService` sets one declared value for one session: the existing declared state (`session-state.md`) and the new hook-sent values (activity, pane id and socket). The request carries the session's Claude home (`CLAUDE_CONFIG_DIR`, or `~/.claude`), as `GetSessionStatus` already does, so the files live under `<claude home>/sessions/<id>/` and account values go to the right login.
- Hook-sent values carry the time of the hook event. ccx-agent keeps the later one, so a slow `Stop` hook that finishes after the next `UserPromptSubmit` does not mark a running session as stopped.
- New values are checked like the old ones before they are kept or passed on: a pane id of herdr's id shape, a socket path that is absolute, activity one of a fixed set. ccx-agent passes them to herdr as separate arguments, never through a shell. `GetSessionStatus` stays read-only; it is also served over TCP to other hosts.
- `ccx session ...` sends through it instead of writing files. ccx-agent validates with the same rules as today (`text-cases.json`, `role-cases.json`, the metadata key rule), writes the file, and forwards to the center as today.
- When no ccx-agent is listening (the socket is missing or the connection is refused), the CLI validates and writes the file itself, as today, so `ccx session ...` and the hooks that call it keep working on a machine without ccx-agent (`scope.md`, "the central pieces may be absent"; `session-state.md`, "local first"). There is still one writer at a time: the CLI writes only when no ccx-agent is there to. A ccx-agent that answers that it does not know the RPC (an older ccx-agent, `Unimplemented`) counts as absent: the CLI writes the file, as today. A ccx-agent that accepted the connection but does not answer in time is not absent: the CLI fails with the agent's error and writes nothing, because the request may still land after a file write and undo it. A ccx-agent that starts later reads the files, as it does today. A file written by hand is still read, as `session-state.md` says: ccx-agent compares the mtimes of the session's declared-state files (and of `meta/`) on each request, a few `stat` calls and no fork, and rereads a file whose mtime changed or that appeared or disappeared (a removed file is an absent value, as `session-state.md` says). A directory's mtime alone would miss a file rewritten in place.
- Session ids of both products are accepted (#373, done in #374).
- Moving the write into ccx-agent means porting the whole TS writer, not only its validation: label history, `.ccx-declared`, torn-line handling and `rev`. The CLI keeps its TS writer for the no-agent case, so both writers run the same test vectors (`packages/core/testdata/`).

## The render call

- `Render` in `SessionService`, on the unix socket only. The CLI reads the statusline input from stdin: `ccx-agent render --session <id> < input.json`. Like the declared-value request, it carries the session's `CLAUDE_CONFIG_DIR`; empty means it was unset, and ccx-agent then reads its own home. The difference matters from step 4: the account file, which ties rate limits and the login email to the right account, is `~/.claude.json` when the variable is unset and `<dir>/.claude.json` when it is set, even to `~/.claude`. A sampled input is 1252 bytes; the CLI reads at most 64 KiB of stdin and the service accepts requests up to 128 KiB. A caller's mistake (the id, an input that is not a JSON object or is too large) exits 2; no answer in time exits 1, and so does a ccx-agent older than render (`unimplemented`), so a statusline moves from `status` to `render` only once its machine's ccx-agent has it.
- In the first version (step 1) render checks the input and keeps nothing; keeping starts with its first reader, the agents pane (step 3). From then on ccx-agent keeps the latest input per session (and the rate limits per account). Renders of one session are handled one at a time and the last to arrive is kept. The input carries nothing that orders it, so two overlapping renders can arrive in the opposite order to the one Claude Code produced them in, and a late render can roll context or cost back until the next render. This is accepted rather than ordered by a time the statusline stamps, which would only say when it read the input.
- ccx-agent merges the input with what it holds and returns the snapshot. The snapshot names the values this ccx-agent serves, so during a mixed-version rollout the statusline knows which ones it must still fetch itself rather than show nothing. The shape was settled with the statusline's Bun / TS version, its first reader: `served`, `declared` (metadata values as text, which ccx does not interpret) and `heartbeat` as `GetSessionStatus` returns it. `collect` is left to `status`: the statusline does not show it. The statusline input is not returned; the statusline draws from its own stdin.

## The agents pane

- ccx-agent sends `herdr pane report-metadata` itself when a value changes, so an idle session's pane changes too. Sending from outside the pane works: from a bare environment (`env -i HOME PATH`, no `HERDR_*`, the same as the systemd unit) `report-metadata` exited 0 and `herdr pane get` showed the token (2026-12-06). ccx-agent already calls herdr from its unit to deliver messages to Devin.
- Which key goes to which herdr token is the user's config; token names and their order are the user's herdr layout. ccx sends nothing that is not mapped.
- ccx-agent sends under its own `--source`, not the statusline's, so during the rollout the two writers do not clear each other's tokens. Before sending, it checks that the pane still belongs to the session (herdr compacts pane ids, #94); how is decided in step 3. Sending to a pane that changed hands would write into another session's row.
- The pane id and socket come from the session's `SessionStart` hook as declared values. When herdr restarts, the tokens are gone; ccx-agent notices the restart and sends what it holds again.
- With this, the statusline, `herdr-stopped-token.sh` and `devin-herdr` stop calling herdr.

## When ccx-agent is down or slow

- The statusline shows nothing for the values ccx-agent serves and marks the agent as unreachable (today's 🛰️✗). It does not fetch them itself. This is the rule `session-state.md` already set for declared state, applied to every value, git branch and load included.
- This does not break `scope.md`'s promise that the local thing works with the central pieces absent: that promise is about acting (`ccx session ...` still writes, through the fallback above). The statusline is a view of ccx-agent, and an absent agent is shown as absent.
- A render that exceeds the budget (today `--timeout 500ms`) is the same as the agent being down. #189 (status takes up to 2 s under host load) is a prerequisite of moving values behind render (steps 4-5), not of render itself: render does not count the spool as status does, and at load 5 it answered 60 of 60 calls within 8.0 ms (2026-12-27). Heavy load is still to measure.
- Mixed versions across machines: a statusline that uses ccx-agent keeps fetching a value itself until `served` names it (#195 is how a lagging machine is noticed).

## Probes

A probe is a command the user configures, run on an interval by ccx-agent or, on the center host, by the center. Its stdout is the probe reading, kept under the probe's key. ccx gives the key and the reading no meaning, the same line as `metadata` in `session-state.md`.

### Where they are configured

- Agent probes: `~/.config/ccx/config.toml` on the machine, `[[probe]]` tables. File only, and that is a security boundary, not only a format limit: a probe is a command ccx-agent runs, so it must never come from a repo's `.git/config` or an inherited environment, where opening an untrusted repo would run its commands.
- Center probes: the center host's own config, never received over the wire. An agent cannot tell the center what to run.
- The credentials a probe needs live where it runs, put there by the user. ccx never carries them.

```toml
# ~/.config/ccx/config.toml (a machine)
[[probe]]
key = "pr"
command = ["/home/me/bin/my-pr-state", "--json"]
interval = "5m"
scope = "repo-branch"

[[probe]]
key = "ai-quota"
command = ["/home/me/bin/ai-quota-refresh"]
interval = "5m"
scope = "machine"
```

### Scopes

| Runner | machine | repo | repo-branch | session | global |
|---|---|---|---|---|---|
| agent | once for the machine | once per repo with a running session | once per repo and branch with a running session | once per running session | not allowed |
| center | not allowed | not allowed | not allowed | not allowed | every agent pulls it |

- repo and repo-branch let sessions in the same repo share one `cr usage` or one `gh pr view`. The repo key is the session worktree's `origin` URL reduced to host and path (scheme, user, credentials and a trailing `.git` dropped; the scp form `user@host:owner/repo` becomes `host/owner/repo`), so SSH and HTTPS remotes of one repo meet and no token reaches a key, an env value or a log. A worktree without `origin` is its own repo, keyed by its git directory's absolute path. A detached HEAD is keyed by its commit instead of a branch.
- What each scope's command gets, besides the agent's environment:

| Scope | `CCX_*` | Working directory |
|---|---|---|
| machine | none | `$HOME` |
| repo | `CCX_REPO`, `CCX_CWD` | `CCX_CWD`: the worktree of one running session in the repo, the longest-running one |
| repo-branch | `CCX_REPO`, `CCX_BRANCH`, `CCX_CWD` | as repo, among sessions on that branch |
| session | `CCX_SESSION_ID`, `CCX_CWD`, `CCX_CLAUDE_HOME` | `CCX_CWD` |
| global (center) | none | the center's home |
- There is no account scope. What a probe measures is the user's business, and one machine can hold several Claude homes. Claude account values come from the statusline input.

### Running a probe

- `command` is an argv list, run directly without a shell; a user who wants a shell writes `["sh", "-c", "..."]`. Its first element must be an absolute path or a bare name looked up in the agent's PATH; a relative path (`./bin/x`) is a config error, because repo and session probes run inside a worktree and would run a file from that repo.
- Timeout per probe (default 30 s); the process group is killed on timeout. A tick is skipped while the previous run of the same probe and unit is alive.
- Output cap (default 4 KiB); the process group is killed when stdout passes it, and the run counts as failed. stderr is capped the same way before it is logged.
- At most a few probe runs at once per machine (default 4); the rest wait. Each probe's first run is placed at a random point inside its interval, so a restart does not start every probe in the same second.
- A hook or a person can ask for one run now (`ccx-agent probe run --key <key> --session <id>`, name decided in step 5), for example after a push or a task attach. ccx-agent does not read the probe reading, so it cannot change an interval by what it says.
- Environment: the agent's, plus `CCX_*` for the unit. The agent's systemd user unit gets the PATH of the shell that ran the installer, less the entries a unit should not carry (`apps/agent/README.md`). A command outside that PATH needs an absolute path.
- A probe reading is text from third parties (a PR title, a bill), shown in a terminal, sent to herdr and copied to the center. A reading that is not UTF-8 or holds a character the message body refuses (`refusedInBody` in `apps/agent/internal/message` is the one definition: today Unicode Cc and Cf, U+2028 and U+2029, so ESC and bidi overrides too, but not tab, newline, ZWNJ or ZWJ) fails the run. That rule moves to a shared place with its own test vectors in step 5; `text-cases.json` does not refuse control characters and is not the rule here.
- A run fails on non-zero exit, timeout or the output cap. Exit 0 with empty stdout is a probe reading (empty). stderr is logged, not kept.
- A failure keeps the previous probe reading and records the failure and when it happened; `taken_at` stays the time of the last success. A probe reading older than 10 of its own intervals is dropped; center probe readings carry their interval in the pull response so agents apply the same rule.
- Keys follow the metadata key rule of `session-state.md`. The same key in two scopes of one machine's config is a config error, reported at start. Agent probe readings and center probe readings are kept apart in the snapshot, so a key the center also uses neither collides nor overwrites; the view picks which one it shows.
- The agent pulls center probe readings every minute (and on start); the center returns all of them.

### Against the scope checks

- `scope.md` lists ccx-agent's verbs as COLLECT, START and CARRY. A probe is COLLECT: it gathers a fact and forwards it without deciding anything from it. What is new is that ccx-agent starts the gathering process itself instead of receiving it from a hook.
- It is a concern of its own (`probe`, ADR 0002): inert with no `[[probe]]` table, so on by default does nothing.
- The center gains an executor for the center host's own config. It runs nothing an agent sends.
- Center probe readings go to every agent that the center accepts. A center shared by several users shares them too, so a probe that reads one user's account belongs in that user's agent probes, not on a shared center.

## What the center keeps

- A copy of what ccx-agent holds per machine and per session (the session snapshot and the latest statusline input), sent asynchronously when it changes (not per render: an active session renders 300-430 times an hour), and machine values at most once a minute. The center keeps the latest; history (#83) is a later decision.
- Rate limits per Claude account, keyed by login email. Percentages are account-wide already, so "what is left" is one report, not a sum. Reports from several machines arrive out of order, so arrival does not decide: per window, a report with a later `resets_at` replaces the kept one, and with the same `resets_at` the higher `used_percentage` is kept (usage only grows inside a window). `resets_at` is compared to the minute, so a second of rounding does not open a new window, and a report whose `resets_at` is already past, or further ahead than the window's length, is dropped. ccx-agent keeps its per-account value by the same rule. The email stays on the user's LAN, like every other collected field.
- Center probe readings, which agents pull.
- Rendering and pane updates make no call to the center; center probe readings are shown from what ccx-agent last pulled. Showing another machine's sessions in one pane, if wanted later, is the local ccx-agent pulling them from the center and serving them locally.

## Steps

Each step lands on its own. Where the user's config says to use ccx-agent, the statusline stops fetching a value itself once ccx-agent serves it. The Bun / TS version replaced the shell one before step 1, with the fetching ported along, and it keeps that fetching for users without ccx-agent (decided 2026-12-27): the source is chosen by config, never switched because ccx-agent failed to answer. That version and the hooks it came with live in their own repo; "claude-config" in the table covers it.

| Step | What | Repos | Needs |
|---|---|---|---|
| 0 | Measure one render value by value (ms, process starts), and `ccx-agent status` at idle and under load (#189). Done at load 5-13 (`measurements/statusline-render-cost.md`); heavy load still to measure | claude-config, ccx | - |
| 1 | The declared-value RPC and the render RPC; `ccx session ...` writes through ccx-agent | ccx | 0 |
| 2 | Activity and why it stopped as declared values; the Stop hook and resume's re-judging send to ccx-agent (the statusline and `devin-herdr` stop writing it) | claude-config, ccx | 1, and claude-config's split of the state mark into two slots |
| 3 | ccx-agent sends to the agents pane; keys to tokens from the user's config; the statusline and helpers stop calling herdr | ccx, claude-config | 2, 4 |
| 4 | Built-ins: machine, git, login email per Claude home, session memory, turns, Devin's session values | ccx | 1, #189 |
| 5 | Agent probes; claude-config stops running `bg_cached` for moved values when it uses ccx-agent | ccx, claude-config | 1, 4 (repo and branch come from the git built-in) |
| 6 | Copies to the center, and center probes pulled by agents | ccx | 4, 5 |
| 7 | Turn `refreshInterval` back on. Measure one render (one round trip and drawing) under host load, estimate CPU for all sessions × interval, then choose the interval | claude-config | 1-6 |

### Documents to update with the steps

- `scope.md`: the verbs gain running probes (COLLECT) and sending to herdr (CARRY), and "Observed / Declared" notes that the declared route also carries hook-sent facts.
- `architecture.md`: "`ccx` does not know `ccx-agent` exists" no longer holds for `ccx session ...`, which tries ccx-agent first.
- ADR 0002: the new concerns (`probe`, the herdr sender).
- `session-state.md`: who writes the files, and the hook-sent values.
- `apps/agent/README.md`: the new unix-only service and the hooks it asks for.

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

- Which session id wins when `--session` and the `session_id` inside the statusline input differ. Harmless while render keeps nothing; decided in step 3, before it does.
- How a probe reading says its colour or link. Which key is drawn where is the statusline's own config (decided 2026-12-27), ccx gives the reading no meaning, and a reading cannot carry escape sequences (ESC is refused): decided with that config before step 5.
- Whether a render started by `refreshInterval` gets fresh statusline input (rate limits, context). If not, those stay stale while idle; checked before step 7.
- How the herdr pane id is followed when herdr compacts ids (#94), now that ccx-agent sends to the pane from outside it.
- How ccx-agent notices a herdr restart (and a changed socket for running sessions) so it can send its values again: decided in step 3.
- Whether `resets_at` is identical across machines for one account (the merge rule assumes it to the minute): checked in step 6.
- Built-ins on macOS: no `/proc`; which calls replace it. Covered by tests only.
