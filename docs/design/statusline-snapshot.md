# The statusline draws; ccx-agent holds the values

The goal is one place for the values of every session: ccx-agent holds those of its machine, ccx-center will hold a copy for every machine, and the web UI (#46, #83) will show them (decided 2026-12-29; the steps say what is built). For a user who chooses it as the source, ccx-agent is also where the statusline and the herdr agents pane take their values from. A value reaches the view by one of six routes (below), five of them through ccx-agent; the statusline asks it once per render and draws the session snapshot that comes back. ccx-agent holds data and draws nothing: the statusline and the pane are both the view's, a separate program (decided 2026-12-27). Values that only one user's environment has (a cloud bill, a GPU notebook, a PR's CI, a task board) are not ccx's words: ccx runs the user's commands for them (probes) or reads what the user's hooks declared, and carries the output without reading it.

## Why

- First goal: the values of every session in one place, visible from the web UI. Today rate limits, cost, the context window's size and the state of the worktree exist only in a terminal. The center holds the model and token counts inside the stored transcripts (`live-transcript.md`), and no page shows them.
- Second goal: make one render cheap enough that the statusline's `refreshInterval` can be turned back on, so idle sessions redraw too. The shell version of the statusline cost 338-398 ms of wall time and 81-83 process starts (claude-config `statusline-command.sh` on an 8-core machine, 2026-12-07, value by value in `measurements/statusline-render-cost.md`; an earlier count on 2026-11-29 gave 370-428 ms, 0.32 s of CPU and 71 process starts). The Bun / TS version that replaced it took 126 ms (median of 12 direct runs, 2026-12-29); about 100 ms of that was waiting for one command (`akapen list`), and it fell to 66 ms the same day when that command was made faster. The view is to drop that command altogether, which leaves about 27 ms. With `refreshInterval` on, every session pays one render at every interval.
- The statusline is fetcher, store and view at once. Each render of the shell version ran `git` 8-9 times, `df`, `akapen list`, `jq` on several files and `ccx-agent status` (the Bun / TS version runs `git` 6 times, `akapen list` and `ccx-agent status`, and reads the rest in-process); `bg_cached` starts `gh`, `docker ps`, `rc-status`, `claude auth status`, cost and quota scripts in the background when a machine-wide `/tmp` cache is past its TTL.
- The herdr agents pane only changes when something renders or a hook runs: the statusline and hooks call `herdr pane report-metadata` themselves. A session that stopped (a `Stop` hook decided why) is not redrawn, so `herdr-stopped-token.sh` exists only to push that one value to the pane. Devin has no statusline at all, so its pane values come from `devin-herdr`, a Python copy of the statusline's rules.
- A session's activity (running, waiting, stopped and why) has four writers today (the Stop hook, resume's re-judging, `devin-herdr`, the statusline), each writing files the others read.

## To-Be

```mermaid
sequenceDiagram
    participant HK as hook / ccx CLI
    participant SL as statusline
    participant AG as ccx-agent
    participant HD as herdr agents pane
    participant CT as ccx-center
    participant WB as web UI
    HK->>HK: write the session's declared-state files
    loop on events and on each probe's interval
        AG->>AG: refresh built-ins and agent probes
    end
    loop every pull interval
        AG->>CT: pull center probe readings
        CT-->>AG: center probe readings
    end
    SL->>AG: render (statusline input), unix socket only
    AG->>AG: read the declared-state files
    AG-->>SL: session snapshot
    HK->>AG: render with an empty input, for the pane
    AG-->>HK: session snapshot
    SL->>HD: report-metadata (rows built by the view)
    HK->>HD: the same, from a hook of the view (Devin's only way)
    AG-)CT: on change, copy machine and session values
    HK-)CT: the CLI reports declared state, as today
    WB->>CT: the latest values of every machine and session
```

- One call per render, as today. The call carries the statusline input and returns the session snapshot. Declared values are read from the session's files at the call; everything else is already in memory. The handler forks nothing.
- No network on the render path and none on the agents pane path. The view never asks the center: center probe readings reach it only through what the local ccx-agent last pulled. When the center is down, the statusline and the pane still draw what the local ccx-agent holds, and center probe readings show their age.
- ccx's declared-state files under `~/.claude/sessions/<id>/` (`session-state.md`) stay written by the ccx CLI, with or without ccx-agent. Other files there (a hook's own, such as claude-config's `label-history.json`) are not ccx's and are left alone.

## Routes

A route is how a value first reaches ccx-agent. Routes are named by the way in. The ways out differ little: render returns all but the statusline input and view-local, and the center gets a copy of all but its own probe readings and view-local (declared state from the CLI, the rest from ccx-agent). view-local is the exception: it never leaves the statusline. To add a value, pick its route with the chart below, then its unit (session / worktree / repo / repo × branch / machine / center) and its interval.

| Route | Who produces the value | When | Examples |
|---|---|---|---|
| declared | the ccx CLI, run by a person or a hook, writes the session's files the moment it changes; ccx-agent reads them when asked | event | activity and why it stopped, archived / pinned / role / label / task / metadata |
| statusline input | Claude Code gives it to the statusline; render hands it to ccx-agent | each render | rate limits, context use, model, cost |
| built-in | ccx-agent itself, from what ccx already depends on | event or always | load, git, a session's memory, login email, turns (counted from the hook events ccx-agent receives) |
| agent probe | a command the user configured, run by ccx-agent | interval | PR / CI, Remote Control state, AI quota, Devin usage |
| center probe | a command the user configured on the center host, pulled by agents | interval | the Claude status page, cloud bills that one key on the center host can read |
| view-local | the statusline itself, never through ccx-agent | each render | elapsed time, render count |

```mermaid
flowchart TD
    Q1{Who first knows<br/>the value changed?} -->|a hook or the ccx CLI| D[declared]
    Q1 -->|only Claude Code's statusline input has it| I[statusline input]
    Q1 -->|the render itself| L[view-local]
    Q1 -->|nobody tells; someone must fetch it| Q2{Can ccx fetch it with<br/>what it already depends on?}
    Q2 -->|yes: kernel, git, Claude Code's or Devin's files| B[built-in]
    Q2 -->|no: a third-party tool or key| Q3{Is it the same value<br/>from every machine?}
    Q3 -->|yes, and its key can live on the center host| CP[center probe]
    Q3 -->|yes, but its key lives on the machine| AP
    Q3 -->|no| AP[agent probe]
```

- akapen's review documents (their links and unresolved counts) have no row here (decided 2026-12-29). They are a way into another tool: a link is used once, to open it, and the count is of threads nobody closed, not of work left, so nothing is learned from either by collecting them. The question to ask before adding a value is that one: what would someone looking at every session learn from it?
- Why a stopped session shows 🤔 / ✋ / 🚨 / 📭: the Stop hook (claude-config) decides with the user's judging model and writes the result as a declared value (today the metadata key `stopped`, which render already returns). The decision stays in the hook; ccx-agent only passes the result on. The judging model and its key are the user's tools, not ccx's.
- Built-in takes only what ccx already depends on: the kernel, git, and Claude Code's and Devin's own files. Two of those files are new readers: the Claude home's `.claude.json` (login email, plan) and Devin's `sessions.db`. kaneo, cr, gh, docker and cost sources are probes, so ccx carries neither their names nor their credentials.
- The statusline input already carries the PR number, URL and review state, and the repo, when Claude Code knows them (`measurements/hooks-statusline-fields.md`). The statusline uses them from its own stdin when present; the PR / CI probe adds what the input lacks (CI) and serves sessions whose input has no PR yet.

## Values

- Unit: what the value differs by. Sessions sharing a unit share one fetch.
- When: always = in the background whether or not a session exists / while alive = on an interval while a session of that unit runs / event = when a hook, the CLI or a render arrives / input = only in the statusline input.
- Intervals below are starting points, settled when each step is measured. "Today" is the shell version, claude-config `statusline-command.sh`, and its `bg_cached` TTLs (2026-12-05 main).

### Machine and center

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| load, memory, CPU count, disk, host, user | machine | always, 10 s | built-in | sync per render |
| docker count | machine | always, 30 s | agent probe (machine) | `bg_cached` 30 s |
| Claude status page | center | always, 5 min | center probe | `bg_cached` 300 s per machine |

### Accounts

| Value | Unit | When | Route | Today |
|---|---|---|---|---|
| Claude rate limits (5 h / week) | Claude account | input; the center merges them per account | statusline input | stdin |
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
| activity and why it stopped | session | event: the view's hooks | declared, as metadata | four writers, files |
| archived, pinned, role, label, task, metadata | session | event: `ccx session ...` | declared (CLI) | the CLI writes files, ccx-agent reads them per request (`pinned` only for its reaper; render does not return it) |
| turns, heartbeat count | session | event: prompt, heartbeat | built-in, from the `UserPromptSubmit` events ccx-agent receives less heartbeat turns / ccx-agent's own heartbeat | `/tmp` counter / `ccx-agent status` |
| model, context, cache, cost, effort, session name | session | input | statusline input | stdin |
| the same for a Devin session | session | event | built-in, from Devin's own records (`sessions.db`) | none; Devin has no statusline |
| Remote Control state, loaded channels | session | while alive, 1 min | agent probe (session) | `bg_cached` 60 s |
| memory (PSS) | session process (from the pid file Claude Code writes under `<claude home>/sessions/`) | while alive, 1 min | built-in | `bg_cached` 60 s |
| kaneo task title and state | session | while alive, 5 min; a hook can ask for a run on attach | declared for the reference, agent probe (session) for title and state | sync per render |
| elapsed, render count | render | each render | view-local | `/tmp` files |

- "While alive" means while the unit has a session whose lifecycle is `running` (`session-state.md`).
- After a ccx-agent restart: declared values are reread from the files, built-ins and probes run on start, and the statusline input is empty until the session's next render.
- Always-fetched values are per machine, per center or per machine login. Per-session values are fetched only while the session runs or on its events. A running session that waits for input costs only its while-alive probes; ended and archived sessions cost nothing and keep their last values.
- Values only the statusline input has (rate limits, context, model) change only when a render brings them. Whether a render started by `refreshInterval` carries fresh input is not checked yet (Open).

## Declared values

- The ccx CLI writes them and ccx-agent reads them on each request, as it does today (`ReadDeclared`). A change is in the next answer without anybody telling ccx-agent, and a request costs a few file reads (`measurements/statusline-render-cost.md`, "The render call").
- Nothing tells ccx-agent that a value changed, because nothing in it waits for one: it draws nothing, and it reads the files when asked.
- The view's hooks write through the CLI too (`ccx session meta set stopped=...`), so the center hears of a session's activity as of any other declared value. Which of a session's hooks wins when a slow `Stop` finishes after the next `UserPromptSubmit` is settled where they write, in the view.
- Session ids of both products are accepted (#373, done in #374).

## The render call

- `Render` in `SessionService`, on the unix socket only. The CLI reads the statusline input from stdin: `ccx-agent render --session <id> < input.json`. It carries the session's `CLAUDE_CONFIG_DIR`; empty means it was unset, and ccx-agent then reads its own home. The difference matters from step 6a: the account file, which ties rate limits and the login email to the right account, is `~/.claude.json` when the variable is unset and `<dir>/.claude.json` when it is set, even to `~/.claude`. A sampled input is 1252 bytes; the CLI reads at most 64 KiB of stdin and the service accepts requests up to 128 KiB. A caller's mistake (the id, a `--timeout` that is not positive, an input that is not a JSON object or is too large) exits 2; anything else that leaves it without an answer (serve down, too slow, a stdin that is not closed, a ccx-agent older than render) exits 1, so a statusline moves from `status` to `render` only once its machine's ccx-agent has it.
- In the first version (step 1) render checks the input and keeps nothing; keeping starts with its first reader, the copy to the center (step 6a). From then on ccx-agent keeps the latest input per session. An empty object is never kept: it is what a caller without an input sends (a hook, Devin). An input from before a session's first response replaces the kept one although its context is null and its cost 0; the center then shows the session as it is, just started or resumed. Renders of one session are handled one at a time and the last to arrive is kept. The input carries nothing that orders it, so two overlapping renders can arrive in the opposite order to the one Claude Code produced them in, and a late render can roll context or cost back until the next render. This is accepted rather than ordered by a time the statusline stamps, which would only say when it read the input.
- ccx-agent merges the input with what it holds and returns the snapshot. The snapshot names the values this ccx-agent serves, so during a mixed-version rollout the statusline knows which ones it must still fetch itself rather than show nothing. The shape was settled with the statusline's Bun / TS version, its first reader: `served`, `declared` (metadata values as text, which ccx does not interpret) and `heartbeat` as `GetSessionStatus` returns it. A named value whose key is missing from the answer (an older `ccx-agent` binary in front of a newer serve drops fields it does not know) counts as not served. `collect` is left to `status`: the statusline does not show it. The statusline input is not returned; the statusline draws from its own stdin.

## The agents pane

- The view draws the pane as it draws the statusline: it takes the values from ccx-agent, builds the rows (icons, order, several values in one row) and calls `herdr pane report-metadata` itself. ccx-agent never sends to the pane (decided 2026-12-27; the plan of 2026-12-06 had ccx-agent send).
- One pane row holds several values and an icon, so a ccx-agent that sent it would have to know the view's layout, or a config language for it. With the view sending, an icon changes without touching ccx.
- A pane changes when the view runs: at a render or a hook. So the pane of an idle session still does not follow a value that changes meanwhile (a label set from another session, a CI result), as described under Why. For Claude, step 7 closes that, since idle sessions render again; for Devin it stays.
- A hook has no statusline input, so it cannot draw context or model. It reports only the tokens it has values for; herdr keeps the others as the last render set them.
- Devin has no statusline, so its hooks draw the whole pane, with Devin's session values once ccx-agent serves them (step 4a).
- Following a pane when herdr compacts its ids (#94) and sending again after a herdr restart are the view's, as today.
- ccx-agent still calls herdr to deliver a message to a Devin session (`messaging.md`). That types into a session; it draws nothing.

## When ccx-agent is down or slow

- With ccx-agent chosen as the source and no answer, the statusline shows nothing for every value it knows how to take from ccx-agent, and marks the agent as unreachable (today's 🛰️✗). It fetches a value itself only when an answer came that does not name it, or when it has no way to take that value from ccx-agent yet. This is the rule `session-state.md` already set for declared state, applied to every value, git branch and load included.
- This does not break `scope.md`'s promise that the local thing works with the central pieces absent: that promise is about acting (`ccx session ...` writes the files itself, with or without ccx-agent). The statusline is a view of ccx-agent, and an absent agent is shown as absent.
- A render that exceeds the budget (today `--timeout 500ms`) is the same as the agent being down. #189 (status took up to 2 s under host load) does not come from a busy CPU alone: with 30 busy loops on the one core that ccx-agent and its caller ran on, no render took more than 261 ms (`measurements/statusline-render-cost.md`). Nor did it recur with a backlog in the spool, 20 callers at once or hooks arriving meanwhile, each tried alone (`status` took 90 ms at most). In 24 hours of one call every 20 s on a machine in use, none of 4,319 calls failed or passed 500 ms; the longest, 342 ms, came with almost no I/O pressure and is unexplained. The most likely cause is stalled disk I/O: calls passed 200 ms while it was high in 2026-09 and not after. That is an estimate; it was not reproduced. It has to be settled before the view takes from render what it reads or fetches locally today, since those values now survive a stalled agent and then would not. Building the values in ccx-agent does not wait for it.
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
- A probe reading is text from third parties (a PR title, a bill), shown in a terminal and in herdr, and copied to the center. A reading that is not UTF-8 or holds a character the message body refuses (`refusedInBody` in `apps/agent/internal/message` is the one definition: today Unicode Cc and Cf, U+2028 and U+2029, so ESC and bidi overrides too, but not tab, newline, ZWNJ or ZWJ) fails the run. That rule moves to a shared place with its own test vectors in step 5; `text-cases.json` does not refuse control characters and is not the rule here.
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

- A copy of what ccx-agent holds per machine and per session (the session snapshot without declared values and center probe readings, and the latest statusline input; declared state goes there from the CLI, as today), sent asynchronously when it changes and at most once a minute per session or machine (an active session renders 300-430 times an hour). A change inside the minute waits and the latest value goes out when it ends, so the last value before a session goes idle arrives. The center overwrites one row per session, as it does for the list of running sessions (`PRODUCER_CCX_AGENT_RUNNING` in `ingest.proto`), and keeps when it was taken; history (#83) is a later decision. A ccx-agent that restarted has nothing to send until the next render and blanks nothing.
- Which sessions have these values: interactive Claude Code sessions whose statusline calls render. The others (`claude -p`, Devin until step 4a) are shown as not known, not as zero.
- Rate limits per Claude account, keyed by login email. Percentages are account-wide already, so "what is left" is one report, not a sum. Reports from several machines arrive out of order, so arrival does not decide: per window, the report with the latest `resets_at` counts, and among those with the same `resets_at` the highest `used_percentage` (usage only grows inside a window). The center works this out from the session rows when it is asked and keeps no value per account, so a wrong report is gone once its session sends the next one. `resets_at` is compared to the minute, so a second of rounding does not open a new window, and a report whose `resets_at` is already past, or further ahead than the window's length, is dropped. A kept window whose `resets_at` has passed is shown as unknown. The merge is the center's; ccx-agent sends each session's input as it came and adds the login email of the Claude home, read when the input arrived. After a login to another account in the same home, a session still running may report the old account's limits under the new email until its next response. A center shared by several users shows them each other's email, limits and cost, as it already does their hook events.
- Center probe readings, which agents pull.
- Rendering and pane updates make no call to the center; center probe readings are shown from what ccx-agent last pulled. Showing another machine's sessions in one pane, if wanted later, is the local ccx-agent pulling them from the center and serving them locally.

## Steps

Each step lands on its own. Where the user's config says to use ccx-agent, the statusline stops fetching a value itself once ccx-agent serves it. The Bun / TS version replaced the shell one before step 1, with the fetching ported along, and it keeps that fetching for users without ccx-agent (decided 2026-12-27): the source is chosen by config, never switched because ccx-agent failed to answer. That version and the hooks it came with live in their own repo, "view" in the table.

| Step | What | Repos | Needs |
|---|---|---|---|
| 0 | Measure one render value by value (ms, process starts), and `ccx-agent status` at idle and under load (#189). Done at load 5-13 (`measurements/statusline-render-cost.md`); a busy CPU on 2026-12-27; a backlog, concurrent calls and 24 hours of use on 2026-12-28; stalled I/O not measured | claude-config, ccx | - |
| 1 | The render RPC. Done (#376) | ccx | 0 |
| 2a | The view calls render, with its statusline input, where it calls `status` today. The same values come back under the same budget, so nothing new depends on ccx-agent | view | 1 |
| 2b | The view takes activity from render instead of the files | view | 2a, #189 |
| 3 | One place in the view builds the pane's rows and calls herdr, for the statusline, the hooks and Devin. It takes a value from the snapshot once `served` names it, and until then from where the view gets it today | view | 2b |
| 4a | Built-ins: git first, then machine, plan, session memory, turns, Devin's session values | ccx | 1 |
| 4b | The view takes each from render once `served` names it | view | 2a, 4a, #189 |
| 5 | Agent probes; the view stops running its own fetches for moved values when it uses ccx-agent | ccx, view | 1, 4a (repo and branch come from the git built-in), #189 for the view's part |
| 6a | ccx-agent keeps the latest statusline input of each session and copies it to the center with the login email of its Claude home, which says whose rate limits they are; the web UI shows rate limits per account, and context, model and cost per session | ccx | 1; values arrive once a view does 2a |
| 6b | Git and the other built-ins copied to the center and shown in the web UI | ccx | 4a, 6a |
| 6c | Agent probe readings copied to the center and shown in the web UI | ccx | 5, 6a |
| 6d | Center probes, pulled by agents | ccx | 5 |
| 7 | Turn `refreshInterval` back on. Measure one render (one round trip, drawing, and the pane's report when a row changed) under host load, estimate CPU for all sessions × interval, then choose the interval | view | 2b, 3, 4b, the view's part of 5 |

The order is by what the web UI can show first, not by number (decided 2026-12-29): 2a and 6a (rate limits, context, model, cost), then git (4a and 6b), then PR / CI, then AI quota (5 and 6c). The rest of each step follows in no set order. The first four come first because render already receives them, so nothing new has to be fetched, and because rate limits, cost and the window's size reach ccx no other way.

#189 is what 2b, 4b and the view's part of 5 wait for. It is settled by finding the cause, or by calls sampled through a stretch of high I/O pressure (the level of 2026-09, about 70% `io full`) staying inside the budget.

### Documents to update with the steps

- `scope.md`: the verbs gain running probes (COLLECT).
- ADR 0002: the new concern (`probe`).
- `session-state.md`: the statusline asks render instead of `status` (step 2a).
- `apps/agent/README.md`: `[[probe]]`.
- `session.proto` ("stores nothing") and the glossary's "statusline input" ("only checks it"), `ingest.proto` and `apps/hub/README.md`: step 6a.

## Rejected

- Fetch everything at the center: git, load and a session's process live on the machine.
- The statusline or the pane reads through the center: a LAN round trip per render, and nothing on screen when the center is down.
- ccx-agent watches the declared-state files: reading them at the request already gives the latest value.
- ccx-agent takes the declared values over an RPC (`SetDeclared`) and is the only one to write the files (the plan of 2026-12-06, dropped 2026-12-27): its reason was ccx-agent sending to the pane, and the CLI would still need its own writer for a machine without ccx-agent, so the same writer would exist in two languages.
- ccx-agent sends to the agents pane: the rows are the view's (The agents pane).
- A separate devin-agent process for Devin sessions: a second resident with the same values; ccx-agent reads Devin's records the same way it reads Claude Code's.
- ccx-agent rebuilds the statusline input from the transcript: rate limits, context window size and fast mode are not in it.
- Build the user's cost, quota, PR and task sources into ccx: they are one user's tools; ccx would carry their names and credentials.
- A center that fetches values tied to each machine's logins (agy, opencode, Devin usage, Claude rate limits): those logins are on the machines.
- Refresh per-session built-ins on a fixed timer: git for idle sessions, and a stale branch between ticks.
- The statusline falls back to its own fetch when ccx-agent does not answer: two paths to keep in step for a state (agent down) that is shown as an error anyway.
- The statusline input on `GetSessionStatus`: a write on a read-only RPC that is also served over TCP.

## Open

- Which session id wins when `--session` and the `session_id` inside the statusline input differ. Harmless while render keeps nothing; decided in step 6a, before it does.
- How a probe reading says its colour or link. Which key is drawn where is the statusline's own config (decided 2026-12-27), ccx gives the reading no meaning, and a reading cannot carry escape sequences (ESC is refused): decided with that config before step 5.
- Whether a render started by `refreshInterval` gets fresh statusline input (rate limits, context). If not, those stay stale while idle; checked before step 7.
- Whether `resets_at` is identical across machines for one account (the merge rule assumes it to the minute): checked in step 6a.
- Where in the web UI the values go: today's `/ui` lists stopped sessions to reopen. Decided in step 6a.
- Built-ins on macOS: no `/proc`; which calls replace it. Covered by tests only.
