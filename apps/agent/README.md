# ccx-agent — the ccx resident agent

One process per machine, run as your user (never root). In this first cut (#90)
it does exactly one thing:

**Hooks hand it data over a local socket. It forwards that data to ccx-center.
Nothing else.**

Observing repodirs, starting sessions, delivering channels, threshold
warnings — all of that sits on top of this and is out of scope here (#7, #20,
#23, #83).

## One process, five concerns (ADR 0002)

ccx-agent is a modular monolith: one binary, but its jobs are separate internal
modules behind an interface, each independently toggled in config.

| Concern | Does | Default | Status |
|---|---|---|---|
| **collect** | hooks → center | on (inert without a center) | built (#90) |
| **carry** | broker → session | off (inert without a broker) | later (#23) |
| **persistence** | keep a `desired: running` session alive | **off, opt-in** | later (#20) |
| **heartbeat** | keep idle sessions' prompt caches warm | on (inert until a session loads the channel) | built (#142) |
| **livetranscript** | append running sessions' transcripts to the store | on (only with collect and an http(s) hub) | built (#120) |

Persistence is off by default because it is the only *active* verb — it spawns
and restarts sessions (START), so it is never on by surprise. `collect` and
`heartbeat` are implemented; the other two slot into the same `concern.Run` the
same way when built. `internal/concern` is the interface; `internal/collect` and
`internal/heartbeat` are modules.
A ccx-agent with every concern off is a valid state.

Live transcript (`livetranscript`) needs collect: collect's hook events are what
say which sessions are running. Its toggle is in the configuration table below.

## The commands

```text
ccx-agent serve    the resident agent: owns the socket, spools what arrives,
                   forwards it to the center, retries on outage, loses nothing
                   across restarts.

ccx-agent hook     thin: read a hook payload from stdin, hand it to the running
                   ccx-agent over the local socket, exit. This is what Claude Code hooks
                   invoke. It never fails a session — it always exits 0.

ccx-agent devin-hook
                   the same for Devin's hooks, for `ccx msg send`: passes the payload
                   to the running ccx-agent and prints what it answers (a `later`
                   message for the turn). Kept on this machine, not forwarded.
                   Always exits 0.
```

## Asking the agent (status API)

```text
ccx-agent status --session <id> [--json] [--timeout <dur>]
                   ask the running serve about one session and print JSON:
                   its declared state (archived / label / task / role / metadata),
                   its heartbeat (enabled / listening / declared / wanted /
                   registered / next / sent / idleReason / beatsSinceReal /
                   lastBeatAt / cacheTtl),
                   and collect (spool backlog, last reach of the center).

ccx-agent render --session <id> [--timeout <dur>]
                   the same question from a statusline, with the JSON Claude Code
                   gave it on stdin (at most 64 KiB; pass "{}" when there is none,
                   an empty stdin is refused).
                   Prints the declared state, the heartbeat, and `served`: the
                   names of what this ccx-agent can answer. Exits 2 on a bad id,
                   input or --timeout, 1 when there is no answer: serve down, too
                   slow, older than render, or a stdin not read in time.
```

`render` is `ccx.v1.SessionService` (packages/proto/ccx/v1/session.proto), served on
the unix socket only. `status` is `ccx.v1.AgentService`
(packages/proto/ccx/v1/agent.proto), one handler on two listeners:

- a unix socket (`ccx-api.sock`, mode 0600), always on. This is what statusline
  uses. With serve down, `ccx-agent status` prints nothing and exits 1 (a
  malformed session id is 2, checked before dialing) — there is no fallback that
  reads the files some other way. The client finds the socket from the
  environment and the filesystem, never config (`CCX_API_SOCKET`, else next to `CCX_SOCKET`, else under
  `XDG_RUNTIME_DIR`, else `/run/user/<uid>/ccx` if a systemd-run agent's socket
  is there, else `~/.ccx/run`):
  set these the same way for serve (its systemd unit) and for the shell the
  statusline runs in, or the statusline shows nothing as if serve were down.
- TCP, for agents on other hosts. Off unless `CCX_API_LISTEN` is set, and then
  every request needs `Authorization: Bearer <API token>` (`CCX_API_TOKEN`, else
  the file `api-token` next to config.toml, mode 0600). Without one serve
  refuses to open it (the unix side stays up). The API token is apart from the
  hub token on purpose: reading an agent must not need the center's write
  credential. One API token is shared by every host. It is plain HTTP, so the
  token crosses the network in the clear, and any holder can read every host's
  session labels, tasks and metadata; TLS is #180. `claudeHome` in a request is
  ignored here. An API token that cannot be used (the file readable by others
  or unreadable, or the same value as the hub token, from the file or
  `CCX_API_TOKEN`) keeps TCP closed and is logged; the rest of serve runs.

Fields with no value come back as `null` (timestamps) or empty: `nextAt` is
null whenever no heartbeat is scheduled, and `lastError` stays after a later
success (compare `lastErrorAt` with `lastForwardedAt`).

When `nextAt` is null, `idleReason` says why: `not_wanted` (declared off,
archived, or no declaration with the machine's default off), `short_ttl` (the
last request wrote a 5-minute cache; serve also logs when this starts and ends),
`expired` (the cache is already gone), `turn_running`, `max_idle`,
`beat_pending` (a pushed beat has not reached the transcript yet),
`push_failed` (the push failed; the next look tries again), `no_request` (no
answered request yet; a session before its first prompt has no transcript and
reads this too), or `transcript_unreadable` (the transcript could not be read,
or was read before and is gone; a transcript deleted on purpose reads this
until the session ends). It is empty only when a heartbeat is scheduled, the
session is not registered (or registered a moment ago and not looked at yet),
or heartbeat is off in serve's config (`enabled` is false). A
heartbeat just pushed reads `beat_pending` until serve next looks (up to a
minute), so a healthy session shows it for about a minute in every interval.

`beatsSinceReal` is how many heartbeats reached the transcript since its last
real record (a person's prompt, another channel's event, a message from another
session); unlike `sent`, it is counted from the transcript, so it goes back to 0
on a prompt and survives a serve restart. A read that fails keeps the last count
(0 if serve has not read the transcript once since it started).

`lastBeatAt` is the last heartbeat that reached the transcript (null if none);
`cacheTtl` is the TTL the last cache-writing request used (`5m` / `1h`, empty
before any). Both are read from the transcript, so they survive a serve restart,
and a read that fails keeps their last value.

`nextAt`, `idleReason`, `beatsSinceReal`, `lastBeatAt` and `cacheTtl` are looked
at again each minute, so they can be a minute behind.

Connect unary is HTTP POST + JSON, so curl works too:

```bash
curl -s --unix-socket "$XDG_RUNTIME_DIR/ccx/ccx-api.sock" -H 'Content-Type: application/json' \
  -d '{"sessionId":"<id>"}' http://ccx-agent/ccx.v1.AgentService/GetSessionStatus
```

## The per-session channel

```text
ccx-agent channel  the MCP channel server Claude Code spawns for each session.
                   It registers the session with serve and pushes what serve
                   sends: today, a heartbeat that keeps an idle session's
                   prompt cache warm (docs/design/heartbeat.md).
```

Register it once, then load it as a channel:

```bash
claude mcp add -s user ccx -- ccx-agent channel
claude --dangerously-load-development-channels server:ccx
```

A user-scope registration starts `ccx-agent channel` in every session, flag or not (about 11MB RSS each,
measured in review); without the flag its pushes are dropped. On a 5-minute cache TTL (API key, usage
credits) a heartbeat never lands in time; serve sees that in the transcript and does not beat.

Load several channels by listing them after the one flag
(`server:akapen server:ccx`). A server passed with `--mcp-config` is not accepted as a channel.

The heartbeat's settings live in the configuration table below (`[heartbeat]`).
Sessions are not kept warm unless they opt in: `ccx session heartbeat on`, run
by the person or by the session itself (with no id it targets this session).
A heartbeat is not free on every plan; see docs/design/heartbeat.md.
A heartbeat turn is an isMeta user record whose opening `<channel>` tag carries
the attribute ` kind="heartbeat"` (leading space: the whole name); tools that count
a session's activity should skip it.

## The path a hook event takes

```text
  Claude Code hook  ──stdin──▶  ccx-agent hook  ──unix socket──▶  ccx-agent serve
                                    │ (socket down?)              │
                                    ▼                             ▼
                              ~/.ccx/spool/incoming/       ~/.ccx/spool/<seq>.pb
                              (drained on next start)             │
                                                          ──Connect/protobuf──▶  ccx-center
```

The hook stays thin (#18): it writes and returns. Forwarding, retrying and
buffering are ccx-agent's job, not the hook's — a hook that talked to the network
could block a session on a timeout.

## What it guarantees

- **A hook never blocks the session.** The socket write has a short deadline; if
  ccx-agent is down or wedged, the hook drops the event in `incoming/` and exits 0.
- **The center being down loses nothing.** Events spool to `~/.ccx/spool` and
  forward in order when the center returns.
- **A ccx-agent crash loses nothing.** The spool is durable numbered files; on
  restart, forwarding resumes from the oldest un-acked event.
- **At-least-once.** An event may be delivered twice (e.g. ccx-agent is killed after
  the center acked but before the spool file was deleted); the center drops the
  duplicate by `event_id`. Duplicates are acceptable; losing an event is not.
- **An event the center refuses does not hold the rest back.** When the center
  itself answers `InvalidArgument` or `FailedPrecondition` (it will not store that
  event, e.g. its origin is empty), sending it again cannot succeed, so ccx-agent moves it
  to `~/.ccx/spool/dead/`, logs one line, and goes on with the next event. It is
  not retried; `ccx agent status` shows how many are there. Every other error
  (center down, timeout, `Unauthenticated`, a reply the client could not read) keeps
  the event and retries it.
- **It forwards bytes; it does not read them.** The payload is opaque to ccx-agent —
  there is no branch in the forward path that depends on its content
  (`docs/design/scope.md`: COLLECT + CARRY, never CONSULT). The parsed shape
  (session, hook type) is derived by the center (#91).

## Configuration

Everything resolves env → git config → file → default (see
`packages/core/config`). All optional; with nothing set, ccx-agent runs and spools,
it simply has no center to forward to.

| What | env | git config | config.toml | default |
|---|---|---|---|---|
| center URL | `CCX_HUB_URL` | `ccx.hubUrl` | `[hub] url` | none (spool only) |
| machine name | `CCX_MACHINE` | `ccx.machine` | `machine` | hostname |
| socket | `CCX_SOCKET` | — | — | `$XDG_RUNTIME_DIR/ccx/ccx-agent.sock` (without `XDG_RUNTIME_DIR`: `/run/user/<uid>/ccx/ccx-agent.sock` if it exists, else `~/.ccx/run/ccx-agent.sock`) |
| spool | `CCX_SPOOL` | — | — | `~/.ccx/spool` |
| collect on/off | `CCX_COLLECT` | `ccx.collect` | `[collect] enabled` | on |
| carry on/off | `CCX_CARRY` | `ccx.carry` | `[carry] enabled` | off |
| persistence on/off | `CCX_PERSISTENCE` | `ccx.persistence` | `[persistence] enabled` | off |
| heartbeat on/off | `CCX_HEARTBEAT` | `ccx.heartbeat` | `[heartbeat] enabled` | on |
| heartbeat for sessions with no declaration | `CCX_HEARTBEAT_DEFAULT` | `ccx.heartbeatDefault` | `[heartbeat] default` | off |
| heartbeat interval | `CCX_HEARTBEAT_INTERVAL` | `ccx.heartbeatInterval` | `[heartbeat] interval` | `50m` |
| heartbeat stops after no real use for | `CCX_HEARTBEAT_MAX_IDLE` | `ccx.heartbeatMaxIdle` | `[heartbeat] maxIdle` | `12h` (`off` = no cap) |
| reap on/off (stop sessions keepalive has let go of; needs the heartbeat concern; docs/design/reap.md) | `CCX_REAP` | — | `[reap] enabled` | off |
| reap tick, and the spacing between stops (one session at most per tick; at least `10s`) | `CCX_REAP_INTERVAL` | — | `[reap] interval` | `1m` |
| reap leaves this many running sessions (not counting ones already signalled) | `CCX_REAP_KEEP_MIN` | — | `[reap] keepMin` | `0` |
| channel socket | `CCX_CHANNEL_SOCKET` | — | — | `ccx-channel.sock` next to the hook socket |
| status API socket | `CCX_API_SOCKET` | — | — | `ccx-api.sock` next to the hook socket |
| status API over TCP (`host:port`) | `CCX_API_LISTEN` | `ccx.apiListen` | `[api] listen` | off (needs the API token) |
| wake address (reported to the center) | `CCX_API_URL` | `ccx.apiUrl` | `[api] url` | none (the center does not wake this agent) |
| status API token (TCP) | `CCX_API_TOKEN` | — | — (file `api-token` next to config.toml, 0600) | none |
| live transcript on/off | `CCX_TRANSCRIPT_LIVE` | — | `[transcript] live` | on (only with an http(s) hub) |
| a send says where it came from (repo, branch, cwd, session, label, role, the msg_id it answers) | `CCX_MESSAGE_META` | — | `[message] meta` | on (`ccx msg send --no-meta` / the tool's `no_meta` for one send) |

The wake address is where the center calls `Wake` on this agent when a new resume request arrives. It is separate from `[api] listen`, since the address the center reaches may not be the one the agent binds. Unset, the agent is only polled. Waking also needs `[api] listen` and the API token (the same value as the center's `CCX_CENTER_AGENT_TOKEN`). If either is missing, the agent does not report the address and logs the reason, so the center keeps only polling it.

Toggle values accept `1/true/on/yes` and `0/false/off/no`.

Collect stamps every event with the machine name and the user name, and the center
rejects an event without them. If either is empty (the hostname or the current user
could not be read), ccx-agent logs `collect off ...` and runs without collect and the
live transcript; heartbeat and the status API keep running, and `ccx agent status`
reports ccx-agent as not running (it probes the hook socket). Hooks keep falling back
to `incoming/` until it is fixed (set `CCX_MACHINE`, or `USER` and `HOME` for the
released binaries, which do not use the system's user database) and ccx-agent is
restarted.

The live transcript appends a running session's `transcript.jsonl` to the store
through the center (`docs/design/live-transcript.md`), so the center holds the
conversation as it runs instead of only after the session ends. It follows
`[transcript]` in config.toml — the same bucket and prefix `ccx transcript`
uses — and needs an http(s) hub, because the store is the center's object API
(#210). With a hub that is not http(s) serve logs one line saying why it is off
(and `ccx transcript push` has no store either). With an http(s) hub and live
sync turned off, `ccx transcript push` at the end of the session still carries
the transcript. Turning it off (`CCX_TRANSCRIPT_LIVE=off`) keeps the
agent from reading transcripts at all. It has no git config key: git config is
being taken out of the resolution, so a new setting does not start there.

The machine name defaults to the hostname but is overridable, because hostnames
collide (cloned VMs, same-named containers) and the center keys records on it
(#92).

Note: a unix socket path is capped near 108 bytes by the kernel. ccx-agent fails fast
with a clear message if `CCX_SOCKET` (or the default under a very deep `$HOME`)
exceeds that — set `CCX_SOCKET` to something shorter.

## Install

From a release, with the CLI:

```bash
curl -fsSL https://raw.githubusercontent.com/TakashiAihara/ccx/main/scripts/install.sh | sh -s -- --with-agent
```

This puts `ccx` and `ccx-agent` from one release in `~/.local/bin`, writes
`ccx-agent.service` from that release into the user manager's unit directory
(usually `~/.config/systemd/user`), and enables it with
`systemctl --user` — a user unit, running as whoever ran the script, never a system
unit. Run it again to upgrade: it restarts the agent on the new binary and rewrites
the unit, so put local changes in a drop-in (`systemctl --user edit ccx-agent`), not
in the unit file. Where `systemctl --user` cannot reach a user manager, and on macOS
for now, it installs both binaries, sets up no service, and tells you to keep
`ccx-agent serve` running as your user under your own supervisor.

The unit is given the PATH of the shell that ran the script (entries a unit cannot
carry as is are left out and listed), because a resume the center asks for runs
`ccx session resume`, which calls `herdr` by name. That copy is taken again on each
rerun, so a rerun from a shell without herdr on PATH replaces it; the script warns
when herdr is not on the PATH it wrote. A PATH set in a drop-in wins over that copy
from then on. Under your own supervisor, give `ccx-agent serve` a PATH that has herdr.

From source, with Go: `bun run install:agent` builds `~/.local/bin/ccx-agent`; install
the unit from `apps/agent/systemd/ccx-agent.service` by hand (its header says how).

To keep it up across logout, the user needs lingering: `loginctl enable-linger "$USER"`.

Then two steps install does not do for you:

1. Point it at a center: `git config --global ccx.hubUrl http://<center>:8791` (or
   `[hub] url` in the config file). Without one it spools and forwards nowhere. It
   reads the setting at start, so `systemctl --user restart ccx-agent` after. An
   exported `CCX_HUB_URL` does not reach the service; that takes a drop-in with
   `Environment=`.
   If the center has a token (`CCX_CENTER_TOKEN`, #158), put the same value in
   `~/.config/ccx/hub-token` (mode 600). Without it the center refuses every event
   and ccx-agent keeps them spooled.
   The token goes in every call to the center as `Authorization: Bearer`, so with
   an `http://` center URL on another host the token, and every event and
   transcript the agent forwards, cross the network in the clear. Where the
   network is not trusted, put TLS in front of the center and use its `https://`
   URL (TLS by default is #357). ccx-agent follows no redirect from the center
   (#353), so the URL must be the one that answers: a front that redirects http to
   https makes every call fail, after the token has already gone out in the
   clear; set the https URL itself.
2. Wire the hooks (below).

## Wiring the hooks

`ccx hooks install <tool>...` does this for you (install.sh runs it with the tools you pick):

```bash
ccx hooks install claude devin
```

- `claude` adds `ccx-agent hook` to `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) on the four events below; `devin` adds `ccx-agent devin-hook` to `~/.config/devin/config.json` on the three under "Devin (messages)".
- The hooks run the `ccx-agent` next to `ccx` (where install.sh puts both), else the one on PATH, by its absolute path; with neither, they call `ccx-agent` by name and it says so.
- Hooks already there stay. ccx's own of that kind are replaced by one per event, so a rerun, or a ccx-agent moved elsewhere, leaves one each.
- A config linked into a git work tree (a dotfiles checkout; the file or a dir above it is the link, dangling or not) is not written: it prints the hooks to add there instead. With no link on the way it is written even inside a repo (a home kept in git).
- Sessions already running get the hooks when started again (Devin reads them at start).

To wire them by hand instead, the entries are below.

The center builds `ccx session ls` from hook events alone: a session appears with its
first event, its age is its latest event, and it counts as ended once a `SessionEnd`
arrives. The smallest set that keeps that list right:

| Event | Why |
|---|---|
| `SessionStart` | the session appears as soon as it starts, before its first prompt |
| `UserPromptSubmit` | activity when a turn starts, not only when it ends |
| `Stop` | the end of each turn |
| `SessionEnd` | the only signal that it ended (`--active`) |

```json
{ "hooks": {
  "SessionStart":     [ { "hooks": [ { "type": "command", "command": "ccx-agent hook" } ] } ],
  "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "ccx-agent hook" } ] } ],
  "Stop":             [ { "hooks": [ { "type": "command", "command": "ccx-agent hook" } ] } ],
  "SessionEnd":       [ { "hooks": [ { "type": "command", "command": "ccx-agent hook" } ] } ]
} }
```

`ccx-agent` must be on the PATH Claude Code runs hooks with; if it is not, write the
absolute path (`~/.local/bin/ccx-agent hook`) — a hook that cannot find it drops the
event.

Each payload is forwarded to the center as is: `UserPromptSubmit` carries the prompt
text, `Stop` the last assistant message. The center URL is plain HTTP unless you put
TLS in front of it.

Any other event can be added the same way; `ccx session show` then has more to show.
`PostToolUse` is the one to think about: its payload is often tens of KB, and it
fires on every tool call.

### Devin (messages)

`ccx msg send --mode later` and `--wait` read Devin's hooks (`docs/design/messaging.md`).
Add these entries to `~/.config/devin/config.json`, appending to each event's array if it already has hooks
(replacing the arrays drops the hooks already there):

```json
{ "hooks": {
  "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "ccx-agent devin-hook", "timeout": 10 } ] } ],
  "PreToolUse":       [ { "hooks": [ { "type": "command", "command": "ccx-agent devin-hook", "timeout": 10 } ] } ],
  "Stop":             [ { "hooks": [ { "type": "command", "command": "ccx-agent devin-hook", "timeout": 10 } ] } ]
} }
```

Tool events other than `ask_user_question` end in `devin-hook` without a call to ccx-agent.

## Checking it end to end

```bash
ccx agent status          # running, spool 0, center reachable
ccx session ls            # a row with this machine's name appears after the next hook
ccx session mark archived # from inside a session; the flag shows in `ccx session ls` on any other machine
```

`incoming` in `ccx agent status` counts events hooks dropped while the agent was down;
they are taken in when it starts. `dead` counts events the center refused; they stay
in `~/.ccx/spool/dead/` and are not sent again.
