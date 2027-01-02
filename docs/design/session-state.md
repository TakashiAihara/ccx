# Session state

ccx is the integrated management of parallel sessions, and a session's state is the thing being
managed (`scope.md`, "Session state is ccx's to hold"). This document says what that state is, where
it lives, and how it travels. (#127)

## Two kinds, kept apart

| Kind | Values | Who writes it | Where it comes from |
|---|---|---|---|
| Observed | `running` / `ended` / `remote` / `unknown` | nobody — derived | a live pid (`~/.claude/sessions/<pid>.json`), a local transcript, a copy in the store |
| Declared | `archived` (flag), `later` (when it was said, and one line), `pinned` (flag), `label` (free text), `task` (one external reference), `role` (free text), `heartbeat` (on / off override), `metadata` (the user's own key/value) | a person or the session, through `ccx session` | files under `~/.claude/sessions/<id>/` |

`remote` means "no transcript on this machine, a copy in the store": it is what `push` + `prune`
leave behind, and it is never typed by hand. `unknown` is what ccx says when it cannot tell — no
local transcript and no store to ask — rather than guessing `ended` or `remote`.

`archived` is the first flag: "folded away, not in the working set", the word the Claude Desktop app
uses (user decision, 2026-09-21). It says nothing about where the transcript is — an archived
session may still be on this machine, and a `remote` one need not be archived. What a person *does*
with it — fold it in a list, push and prune it, close it — stays on the methodology side;
`ccx-agent` (#129) acts on it only as a flag it did not originate.

`pinned` is the second flag: "do not reclaim this session when it goes idle", read by `ccx-agent`'s
reaper (`reap.md`; user decision 2026-11-22). It was a user marker in `metadata`'s sense until ccx
started acting on it, and was promoted by the rule below. An existing `meta/pinned` is not read
(ccx never reads a metadata key); moving such marks to `ccx session pin` is the user's migration.
The center's fleet `SessionState` (`fleet.proto`) does not carry `pinned` (nor `heartbeat`): rows read from the
center show it false. The reaper is local and reads the file on the machine it runs on, so nothing reads the pin
from the center.

`later` is "closed, but there is more to do": the thing people said on closing a session and that nothing kept, so
the session was lost among the finished ones. It holds the time it was said and, optionally, one line on what is next
(at most 500 characters; a list row shows it, it is not a notepad). It has no due date: what to do when is a task
manager's (`scope.md`). It and `archived` exclude each other, so setting one clears the other. It stops counting once
the session is asked something after it was said, because then it was picked up. Whoever reads it decides that, by
comparing the two times; the file only records what was said. The comparison is with the last ask and not the last
answer: a session told "mark this for later" sets the mark in the middle of a turn, and its own answer always comes after.
The ask counts from when its hook ran (the time in its event id), not from when `ccx-agent` passed it on, which can be
much later if the agent was down.

There is no other flag on purpose. The top-level keys are the ones ccx defines — it acts on them
(`archived`: `ccx-agent` and the `--archived` selectors; `later`: the center, which lists it apart; `pinned`: `ccx-agent`'s reaper; `heartbeat`: `ccx-agent`) or gives them a
fixed shape and a column (`label`, `task`, `role`).
Everything else a workflow wants to hang on a session goes in `metadata` (#165, 2026-09-26,
replacing #135's "the user's markers stay their own files"). ccx is a public tool, so which markers
exist is the user's vocabulary, not ccx's: one person's `done` / `delete-on-end` are
another's `reviewed` / `owner=alice`. ccx stores, carries and shows metadata and never reads a key. A key that ccx later
wants to act on is promoted to the top level, not read out of `metadata`.

## Where it lives

Declared state is local first — a `ccx session mark` works with no center and no store
(`scope.md`'s invariant).

| Key | File | Form |
|---|---|---|
| `archived` | `~/.claude/sessions/<id>/archived` | empty file present = true |
| `later` | `~/.claude/sessions/<id>/later` | first line: when it was said (ISO 8601 UTC); second line: what is next, may be empty. A file whose first line is not a time is no mark |
| `pinned` | `~/.claude/sessions/<id>/pinned` | empty file present = true |
| `label` | `…/label` | one line of text |
| `task` | `…/task` | one line of text, e.g. `kaneo ccx#1`, `owner/repo#123` |
| `role` | `…/role` | one line of text, e.g. `worker`, `pm`; no newline, tab or other control character (`ccx session role` refuses one, and a file or a store copy holding one — or a file that is not UTF-8 — reads as no role; the rule and its test cases are shared by core, the center and `ccx-agent`: `packages/core/testdata/role-cases.json`) |
| `heartbeat` | `…/heartbeat` | `on` / `off`; absent = `ccx-agent`'s default |
| `metadata` | `…/meta/<key>` | one file per key; its content is the value, an empty file is a key with no value |
| `labelHistory` | `…/labels.jsonl` | one `{"at": <ISO 8601 UTC>, "label": <text>}` line per change, oldest first; a clear is a line with `""` |

Every text file above is read the same way by core and `ccx-agent` (#191; cases in
`packages/core/testdata/text-cases.json`): a file that is not UTF-8 is absent — `label` / `task` /
`role` / `heartbeat` read as empty, a meta key is left out — rather than carried with replacement
characters. A push then sends it as absent, so the store (and a pull elsewhere) loses that value too;
that is accepted, because a value nobody can read is not worth spreading. `label` / `task` / `role` /
`heartbeat` are trimmed as JavaScript trims (a BOM is space, U+0085 is not); a meta value keeps its
spaces and loses one leading BOM and one trailing newline.

A metadata key is a file name, so it is limited to lowercase letters, digits, `_`, `.` and `-`,
does not start with `.` or `-`, and is at most 128 characters; `=` is excluded so
`meta set key=value` has one reading, and upper case is excluded for the same reason session ids
are lowercased — on a case-insensitive filesystem (macOS's default) `Done` and `done` would be one
file. The center drops keys outside this rule too. A value is kept as given (only the one trailing
newline ccx writes is removed on read); `key` and `key=` both set the key with no value. A file per
key rather than one JSON keeps a shell reader at `[ -e …/meta/done ]` — a hook can test a key
without parsing JSON. That path is therefore an interface for readers: changing it breaks the
scripts that read it, and ccx-agent's status API (`ccx.v1.AgentService`, kaneo ccx#34) reads the
same files (`ReadDeclared` in `apps/agent/internal/api`). The statusline is meant to ask that API
(`ccx-agent status --session <id>`) rather than the files (the switch is claude-config#97, outside
this repo), so what it shows and what the agent alone knows (heartbeat, spool, center reach) come
from one place; with the agent down it shows nothing rather than a value read some other way. Writers go through `ccx session meta` — a
file written by hand is read, but it does not leave `.ccx-declared` and is not reported to the
center until the next write through ccx. A hand-written `role` that breaks the one-line rule is
less than that: it reads as no role, so a session holding only it counts as unmarked, and `pull`
installs the store's state over it (removing the file when the store has no role). `meta set key=value` rather than `meta set key [value]`:
with both the value and `[id]` optional, `meta set done <id>` would read the id as the value.

`meta unset` is a declaration like `mark --off`, even for a key that is not there locally: it leaves
`.ccx-declared`, so `pull` no longer installs the store's state for that session on this machine. A
hook should unset only on the sessions it means to, not on every session "just in case".

The map travels whole, not merged per key: each machine's `state.json` and each machine's center
row hold that machine's full state, and `pull` takes the copy of the machine that last pushed the
transcript.

A ccx or center older than #165 does not know `metadata`: a `pull` by an old ccx installs the other
keys only, a `push` by an old ccx that changed another key rewrites `state.json` without it, and an
old center returns rows without it. Update the center and every machine's ccx before relying on
metadata across machines.

Claude Code itself writes only `~/.claude/sessions/<pid>.json` there (which ccx already reads); the
`<id>/` directories were created by the user's own scripts and hook, and ccx puts its files beside
theirs. The considered alternative, `~/.ccx/sessions/<id>/state.json`, would have needed every
shell reader (statusline, hooks) to learn a new place; a file per key lets a hook test `-f`. Moving
is one function (`sessionDir` in `packages/core/src/session-state.ts`) if that ever changes.

`label` is the file the auto-label hook rewrites on every prompt, through `ccx session label` since
claude-config#966 (before that the hook wrote the file itself; without ccx on the host it now writes nothing). `ccx session label` sets it, and
the next prompt in a running session may replace it; a pulled label likewise lasts until the resumed
session's first prompt. ccx carries whatever is there — the current name — and does not compete
with the hook.

`labelHistory` is ccx's own record of `ccx session label` (#169, 2026-09-26: the user wants every
name a session had to be searchable across machines). A label write (trimmed) appends a line only
when it differs from the last recorded name (with nothing recorded yet, any non-empty name is
recorded), so rewriting the same name adds nothing, while a change the file already has but the history lacks —
a hook from before claude-config#966 wrote it, or ccx died between the two writes — is recorded by the next write of that name;
a write made on disk without ccx (such a hook) is not recorded by itself,
except that the first line ccx writes is preceded by the name the session already had, dated by the
`label` file's mtime (the names from before ccx recorded any are the ones searched for first). That
mtime is the file's last write — such a hook's last rename, or a pull — so the first entry's `at` is
"had this name by then", not "renamed at". A label write reads only `label` and `labels.jsonl`
beforehand, so a broken `meta/` does not stop the label from being written; an unreadable history
adds no line (the next `push` stops on the same read).
Append-only, so two `ccx session label` racing each other keep both lines — but with no lock, the
last line can name the loser while the `label` file holds the winner. A torn last line is skipped on
read, and the next append starts on a new line so it does not join the torn one; an unreadable file
is an error, like `meta/` (an empty history would make `push` drop the store's). `pull` installs the
store's history whole, without adding a line for the label it installs. It is part of the declared
state, so a history-only difference (a name changed and changed back) makes `push` write
`state.json`. It has no cap and clearing the label keeps it: the point is every name the session
had (measured by the reviewer: 500 changes → a 60 KB `state.json`). The auto-label hook's `label-history.json`
is the hook's own file (the context it gives the LLM) and is not read; `label-trail.jsonl` is gone since
the hook writes through `ccx session label` (claude-config#966).

Two copies leave the machine, for two readers:

- `state.json` in the store, next to `session.json` (`transcript-store.md`): what `pull` installs on
  another machine. Written by `ccx tr push`.
- an event at the center (`ingest.proto`, `PRODUCER_CCX_SESSION_STATE`): what `ccx session ls`
  shows for other machines' rows. Sent by `ccx session mark` / `label` / `task` / `role` / `meta` right after the local
  write, best effort — no center means nothing is sent, an unreachable center is one line on stderr
  and the next mark sends the whole state again; a center that accepts and never answers is cut off
  after a short deadline (and reported as "not confirmed", since it may have been recorded); a config
  that cannot be read skips the report but not the local write; `ccx tr pull` reports the state it
  installed the same way. Each report carries `rev`, the sender's clock just before sending; within
  one (machine, user, session) that is one clock, so the center keeps the readable event with the
  highest `rev` (arrival order only breaks ties) — a report written first but delivered late does not
  overwrite a newer one. It reads one row per session, not the history (`Session.state` in
  `fleet.proto`), and does not count these as hooks: a mark never
  moves `last_seen`, and a session whose only events are marks is not listed (a machine without
  `ccx-agent` wired sends marks the center accepts but never shows). `ccx session show` prints them
  as `ccx.session.state`.

The center's copy lags by construction in two cases, both accepted: a report that did not get
through (the next mark resends the whole state), and `label` written on disk without ccx (a hook
from before claude-config#966) — the center's `label` is the last one a
`ccx session label` (or `tr pull`) sent. (User decision, 2026-09-21:
  the center has a database, the list should come from it rather than from one GET per row.)

The local files stay the source of truth; both copies are projections of them, and a copy that is
missing (`null`) is "the center / the store has not heard", not "no mark".

## Verbs

| Verb | Does |
|---|---|
| `ccx session mark archived [id...] [--off]` | set or clear the flag; report the whole state to the center if one is configured. With several ids, one that fails is said on stderr, the rest are written, and the exit is 1; the center gets one report for the batch |
| `ccx session mark archived <id...> -m <machine> [-u <user>] [--off]` | ask that machine's ccx-agent to do it, through the center (below). Full ids only |
| `ccx session mark later [id...] [--note <text>] [--off]` | say that the session is to be picked up again, with what is next; the same `-m` as above asks another machine |
| `ccx session mark <mark> [id...] --if-unused-since <time>` | the same as without it, but refuse a session that is running here or whose transcript changed after that time. What ccx-agent passes for a request from elsewhere |
| `ccx session pin [id...] [--off]` | set or clear `pinned` (the same as `mark pinned`); report as above |
| `ccx session label <text> [id...]` | set the label; an empty string clears it; report as above |
| `ccx session task <ref> [id...]` | set the task reference; an empty string clears it; report as above |
| `ccx session role <role> [id...]` | set the role; an empty string clears it; report as above |
| `ccx session meta set <key>[=<value>] [id]` | set a metadata key, with or without a value; report as above |
| `ccx session meta unset <key> [id]` | remove a metadata key; report as above |
| `ccx session status [id]` | lifecycle + declared state. This machine's declaration wins (including one that cleared everything); the store's `state.json` is read only for a `remote` session this machine never declared. A prefix that nothing local knows is tried against the store |
| `ccx session ls` | the center's list, with lifecycle and flags for this machine's rows (pid, local transcript; one GET to the store under this machine's own prefix for `remote`, never a listing) and, for other machines' rows, the state the center last received from `ccx session mark` — no store access for those |
| `ccx tr push` | writes `state.json` whenever it differs from the store's copy, transcript changed or not (`state` in the output, `state` in `history/`) |
| `ccx tr pull` | the store's `state.json` becomes the local marks only when this machine holds no declaration for that session; a declaration made here — including clearing the last mark — is never overwritten or revived. Checked on `already-here` too, so a pull that died after the transcript but before the marks is repaired by pulling again |
| `ccx tr ls` | flags, role and label per stored session |
| `--archived` on `push` / `prune` | selector: every local session with the flag; `prune` also skips running ones |

`[id]` defaults to `CLAUDE_CODE_SESSION_ID` (validated and lowercased like an argument), so a session can mark itself from a hook or a skill. A
prefix is accepted when it is unique among the UUIDs of local transcripts and marked sessions; a full id is
accepted even when nothing local knows it (a mark may precede the transcript). A full id is a Claude Code
UUID or a Devin CLI session id: two letter-only words joined by a hyphen, at most 128 characters
(`aback-ring`; all 1,124 ids on one host in 2026-12 had this shape, and more words would let typos such as
`fix-ci-now` pass as ids). A Devin id is always a full id and never a prefix candidate (#373). An id that
is both Devin-shaped and the prefix of a local UUID (`deadbeef-cafe`), as an argument or as
`CLAUDE_CODE_SESSION_ID`, is refused: give the full UUID. A Devin session with such an id cannot be named
while that local UUID exists; it would need both words made of a-f letters, the first exactly 8 and the
second at most 4. A UUID only the store knows is not checked. Only the declared state (`ccx session ...`, including `ccx session heartbeat`) and
`ccx-agent status` accept Devin ids; transcripts, resume and ccx-agent's heartbeat concern take UUIDs, and
resume reads a Devin-shaped argument as a UUID prefix. Ids are lowercased:
Claude Code's are, and on Linux `0F9A…/archived` would be a different directory that `push` never
reads. A directory under `~/.claude/sessions/` counts as marked (for prefix resolution) only while a
mark file (a metadata file under `meta/` included) is in it. Separately, every `ccx session mark / label / task / role / meta` leaves `.ccx-declared` there:
"this machine has declared state for this session", which is what keeps a cleared `archived` from
coming back from an older copy in the store. The store is read strictly: a missing `state.json` is
"no state", but a store that does not answer is an error, never an empty store. The local `meta/`
is read the same way: missing is empty, unreadable is an error (an empty map would make `push`
drop the keys from `state.json`). The error stays with that session — `tr push` still carries its
transcript without writing `state.json` (exit 1), `pull` treats it as holding a declaration,
`session ls` shows its row with `state: null`, and `--archived` skips it (exit 1); each with a note
on stderr. Prefix resolution still counts it as a candidate, so an ambiguous prefix stays
ambiguous, while `mark` / `status` on that session itself fail with the read error.

## Marking a session on another machine

Going through sessions that were closed and forgotten (`/ui`, `resume.md`) means saying "this one is
over" about sessions on several machines. The marks are files on the machine the session ran on, and
the center holds a copy, so the center does not write the mark itself. It keeps a request, that
machine's ccx-agent takes it and runs `ccx session mark`, and the report that command always sends
brings the center's copy up to date (`ccx.v1.MarkService`, `packages/proto/ccx/v1/mark.proto`). The
shape is the resume request's (`resume.md`): the agent asks every 5 s or when the center wakes it, a
claim carries a token, and a result under an older token is refused. `archived` and `later` can be asked for.

What differs from a resume request:

- It does not expire. A session opened days after someone asked is a surprise; a mark set days later
  is what they asked for. A machine that was off takes all that waited when it is back.
- It is about the session as it was when the request was made. If someone has used the session since,
  "over" no longer holds, so the agent passes the time of the request (`--if-unused-since`) and ccx
  refuses when the session is running there or its transcript changed after it. The two times come
  from two clocks (the center's and the machine's), so a request made within their difference of the
  session's last write can be refused; asking again later works. No transcript there (pruned, or a
  Devin session) is not a reason to refuse. Taking the mark back (`--off`) has no such check.
- A new request replaces the one that waits for the same session, and moves its time to now: setting a mark
  replaces any, since `archived` and `later` exclude each other; taking one off replaces only a request about
  that same mark. While an agent is running one, the next waits behind it, so the last word is the one that stays.

A claimed request whose result does not come back within 180 s is offered again; marking twice does
no harm. An agent from before this service never asks, so requests for its machine wait until it is
updated. Anyone holding the center's token can ask for a mark on any machine, as they can ask for a
session to be opened.

## Role

`role` says what a session *is* — `worker`, `pm`, whatever the user's methodology names (kaneo
ccx#47, 2026-09-27). It is top level, not `metadata`, because ccx is to act on it: `scope.md` counts
"attach a role to a session" and "address a session by role" as ccx's job, the launcher of #82
picks a skill from it, and ccx never reads a metadata key. Nothing in ccx acts on it yet — it is
carried, shown (`session status` / `ls`, `tr ls`, `tr pull`, `ccx-agent status`) and found by
`tr search` (a substring match over the store copies as they are, so it also finds a role the
readers take as none; addressing is not search) until
addressing and #82 are built;
a key that ccx will act on starts at the top level rather than moving there later. What it is not:

- a vocabulary: ccx gives no value a meaning and checks none. Which roles exist, and what a
  `worker` may not do, is the methodology's (`scope.md`)
- required: most sessions have none, and an unset role changes nothing
- a set: one value per session, and addressing is to match the whole value exactly, never a part
  of it. A session that is two things gets a value of its own; if addressing turns out to need
  several roles per session, that is a new field with its own shape, not a separator inside this one
- history: a later write replaces it, unlike `label` (whose history is kept because names are
  searched for)
- a name: `label` is what a session is called and what it is doing now, and the auto-label hook
  rewrites it every prompt; `role` is set on purpose and stays until someone changes it

The repodir's `.git/ccx.json` `role` of GitHub ccx#82 (not built) is a launch default, not a second
source: the launcher writes it into the session with `ccx session role`, and from then on the
session's declared state is what everything reads — the center, `ccx-agent status`, a hook deciding
how to treat a worker. This changes #82's "one source, read by the hook and by the launcher": the
hook reads the session, because a repodir can hold several sessions over its life and a role is
about one of them. The launcher copies the default once and does not keep the two in step, so a
later change to `ccx.json` reaches only sessions started after it. `claude --resume` keeps the
session id, so a resumed session keeps its role; `--fork-session` makes a new id with no role
until the launcher (or someone) writes one, and so does `--bg --resume` of a session that is
already running, which starts a copy under a new id (`claude --help`, 2.1.283).

A ccx or center older than this change does not know `role`, the same way as `metadata` above: a
`pull` by an old ccx installs the other keys only, a `push` by an old ccx that changed another key
rewrites `state.json` without it, and an old center returns rows without it. Update the center and
every machine's ccx before relying on it across machines.

## Not here

- deriving `archived` from the store: the earlier draft had `archived` as the observed "only in the
  store" value; the user wanted it as a declaration, so that fact is now `remote` and `archived` is
  a flag
- the label history at the center: the report leaves it out (nothing there reads it, and resending
  the whole history on every mark grows the center's events with the square of its length — 11.8 MB
  for one session at 500 changes, measured by the reviewer), so `session ls` shows other machines'
  rows with an empty history. Search reads the store's `state.json`, which has it
- removing `~/.claude/sessions/<id>/` when a transcript is pruned or deleted: the marks outlive the
  transcript on purpose (`archived` on a remote session is still a fact about it), and the directory
  also holds the hook's own files
- the meaning of any metadata key: moving the user's `done` / `delete-on-end` markers
  onto `ccx session meta`, and keeping what they do (delete on end), is the
  user's migration in claude-config, not ccx's
- what `ccx-agent` (#129) reads: it runs on the machine, so the local files — `state.json` is for
  another machine to read
