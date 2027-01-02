# Glossary

One word, one meaning. Each entry says where the thing exists so the definition can be checked, not
believed.

## Words that were colliding

- **state (session)** vs **state (repodir)** — a *session's* state is the subject of
  `docs/design/session-state.md` (`DeclaredState` in `packages/core/src/session-state.ts`; observed
  lifecycle in `apps/cli/src/session-state.ts`). A *repodir's* state is `.git/ccx.state`
  (`RepodirState` in `packages/core/src/meta.ts`, `desired` / `done`). Prose says "session state" or
  "repodir state"; never bare "state" when both are in scope. `done` in `.git/ccx.state` is about the
  working copy; a session has no `done` (its flag is `archived`), so an archived session's repodir can
  still be not done.
- **archived** vs **remote** — *archived* is declared: someone folded the session away (the word
  the Claude Desktop app uses; user decision 2026-09-21). *remote* is observed: the transcript is in
  the store and not on this machine. A session can be either without the other. `--archived` and
  `--ended` on `ccx tr` are the declared and the observed selector, and nothing else.
- **channel (Claude Code)** vs **channel (ccx)** — a *Claude Code channel* is the mechanism: an MCP server
  whose `notifications/claude/channel` pushes an event into a session. The *ccx channel* is one such
  server, `ccx-agent channel`. Prose says "the ccx channel" for ours.
- **done** — a repodir word only (`.git/ccx.state`). The user's `~/.claude/sessions/<id>/done`
  marker is not ccx's; ccx's word for a folded-away session is `archived`.
- **hub** vs **center** — the same thing. *hub* is the older word and survives in `apps/hub`, the
  config keys (`CCX_HUB_URL` / `ccx.hubUrl` / `hub.url`) and the design docs; prose says "center".
- **broker** vs **center** — the design docs (`architecture.md`, `transport.md`) draw the *broker* as
  a separate transport between center and ccx-agent. It does not exist. Messages to another machine go
  through the center (`MessageRelayService`, #138); whether anything else needs a broker is not decided.
  Don't write "broker" for the center.

## Sessions

- **session** — one Claude Code conversation, identified by its UUID; its transcript is
  `~/.claude/projects/<encoded cwd>/<id>.jsonl`. A Devin CLI session, named by two words, is one too where
  a command says it takes them (declared state, `ccx transcript`).
- **lifecycle** — the observed state of a session: `running` / `ended` / `remote` / `unknown`
  (`Lifecycle` in `packages/core/src/session-state.ts`). Derived, never written.
- **declared state** — what a person or the session recorded about it: the flags `archived` and `pinned`, a
  `label`, a `task`, a `role`, a `heartbeat` override and `metadata` (`DeclaredState`). Local files under
  `~/.claude/sessions/<id>/`; `state.json` in the store.
- **flag** — a boolean in the declared state: `archived` (#135) and `pinned` (`session-state.md`).
- **metadata** — the user's own key/value pairs in the declared state (`meta/<key>`, #165). ccx
  carries them and gives the keys no meaning; a key with an empty value is still set. A
  metadata key with no value is not a flag: flags are defined by ccx, metadata keys by the user.
- **archived** — the flag meaning "folded away; not in the working set". Declared, never derived.
- **remote** — a session whose transcript is in the store and not on this machine. A lifecycle
  value, not a flag.
- **label** — a free-text name for a session (`~/.claude/sessions/<id>/label`).
- **label history** — every label `ccx session label` gave a session, with when
  (`~/.claude/sessions/<id>/labels.jsonl`; `labelHistory` in `state.json`). Not the auto-label hook's
  `label-history.json`, which is the hook's own file.
- **task** — one external reference for what the session is on, e.g. `kaneo ccx#1`
  (`~/.claude/sessions/<id>/task`).
- **role** — what a session is, e.g. `worker` or `pm` (`~/.claude/sessions/<id>/role`). One free-text
  value; ccx gives no value a meaning. Not the `label` (its name) (`docs/design/session-state.md`, "Role").
- **store** — the center's S3-compatible object API, where `ccx transcript` pushes to (`docs/design/transcript-store.md`).
- **center** — `ccx-center` (`apps/hub`), which collects hook events and serves the store.
  Formerly called the hub.
- **broker** — the planned carrier of messages to ccx-agent (`docs/design/transport.md`). Not built.
- **ccx-agent** — the per-machine resident process (formerly `ccxd`, #131).
- **channel** — `ccx-agent channel`, the MCP server Claude Code spawns per session. It registers the session
  with `ccx-agent serve` and pushes into the session what serve sends (`apps/agent/internal/channel`).
- **heartbeat** — a channel event with the attribute ` kind="heartbeat"` (the whole name) that wakes an idle session for one short turn so
  its prompt cache does not expire (`docs/design/heartbeat.md`). Not a message; a heartbeat turn is not use.
  Decided by the `heartbeat` concern in serve; a session's own `on` / `off` is declared state.
- **message** — text one session sends another through `ccx msg send` (or the ccx channel's `send_message`
  tool) and ccx-agent's `MessageService` (`packages/proto/ccx/v1/message.proto`, `docs/design/messaging.md`).
  A Claude Code session receives it as a channel event with `kind="message"`. Not a heartbeat.
- **mode (message)** — how the receiver reads a message: `later` / `after-turn` / `urgent`
  (`DeliveryMode`). Chosen by the sender; how it is delivered (herdr prompt, channel, hook) is ccx-agent's
  choice and is not a mode.
- **ack** — what ccx-agent tells the sender happened to a message (`SendResponse.State`): `sent`,
  `working`, `not-started`, `queued` (a `later` message held for the receiver's next turn), and with
  `--wait` `question` (the receiver asked, with its options) and `done` (its turn ended, with its last
  answer). A refusal is not an ack; nothing was sent.
- **relay (message)** — carrying a message to another machine's ccx-agent through the center
  (`MessageRelayService` in `message.proto`, the `relay_messages` table, `apps/agent/internal/message/relay.go`).
  The sender's ccx-agent puts it; the receiver's claims it once and reports the acks.
- **statusline input** — the JSON Claude Code writes to the statusline command's stdin (model, context use, rate limits, ...). Some fields (rate limits, context window size, fast mode, cost, output style) are in nothing else; other fields are also in hooks or the transcript (`docs/design/measurements/hooks-statusline-fields.md`). `ccx-agent render` takes it and for now only checks it (`docs/design/statusline-snapshot.md`).
- **session snapshot** — what ccx-agent's render call returns for one session: declared values, the heartbeat, and later built-in values and probe readings (not built yet). It does not hold the statusline input. Not the store's per-push snapshot (`transcript-store.md`).
- **probe** — a command the user configures for ccx-agent, or on the center host for the center, to run on an interval (`[[probe]]`, `docs/design/statusline-snapshot.md`). Not the `collect` concern, which forwards hook events and runs nothing. Planned, not built.
- **probe reading** — one probe's last successful output, kept under the probe's key with when it was taken. ccx gives it no meaning, like `metadata`. Prose says "probe reading", not bare "reading". Planned, not built.
- **route** — how a value first reaches ccx-agent: *declared* (the ccx CLI, run by a person or a hook, wrote it to the session's files), *statusline input*, *built-in* (ccx-agent fetches it with what ccx already depends on), *agent probe*, *center probe*, or *view-local* (the statusline keeps it and ccx-agent never sees it) (`docs/design/statusline-snapshot.md`). Named by the way in; view-local never leaves the statusline. The *declared* route is built; of the others only the heartbeat, a built-in, is.
- **agent probe** vs **center probe** — a probe run by ccx-agent on a machine vs one run by the center on its own host and pulled by agents. Bare "probe" means either.

## Repodirs

- **repodir** — an independent clone made by `ccx repodir new` (`docs/design/repodir.md`).
- **did (dir-id)** — a repodir's name: 14 Crockford base32 characters, a millisecond timestamp followed by 20
  random bits. Not unique by itself; a new repodir reserves its id with mkdir.
