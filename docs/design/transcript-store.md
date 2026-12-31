# Transcript store

A session's memory is its transcript: `~/.claude/projects/<encoded cwd>/<session id>.jsonl`, which
`claude --resume <id>` reads. Everything else about the session (the repodir, the branch, the
working tree) can be rebuilt; the transcript cannot. `ccx transcript` puts it in `ccx-center` and
brings it back on any machine. (#121)

## What it is for

- A finished session's transcript need not stay on the host it ran on. Push it, verify, prune the
  local copy.
- The same conversation can be resumed on another machine — or forked into a different task there.
- Every transcript in one place, in a layout DuckDB reads directly, so the fleet's history is
  searchable without a second copy.

## The store is the center

The store is `ccx-center`'s object API (`apps/hub/README.md`) and nothing else: the endpoint is the
hub URL, and there is no setting to point it at another S3 (MinIO, R2, AWS). That setting existed
until #210 and was removed: ccx is built around the center, and live sync (`live-transcript.md`)
needs an append S3 does not have. The object API still speaks S3, because the clients reading it —
Bun's S3 client for push / pull and DuckDB's `httpfs` for search — are S3 clients. `bucket` and
`prefix` stay as settings: they say where inside the center the objects go.

This is the usual invariant (`scope.md`): the centre adds reach, it is never a dependency for acting
locally. With no store configured, `ccx transcript` says so and exits `3` (the same code `ccx session`
uses for a missing center); `ccx repodir` does not notice. A center reachable from other machines has
to be bound beyond loopback, which the center refuses unless told the network is trusted
(`apps/hub/README.md`).

`machine` in the layout follows ccx-agent's rule (`CCX_MACHINE` / `ccx.machine` / `machine` / hostname),
so the center's events and the store name a machine the same way and a DuckDB join between them holds.

## Layout

```text
<prefix>transcripts/machine=<m>/user=<u>/session_id=<id>/transcript.jsonl   byte-identical to the local file
                                                         /tool-results/<name>  files the JSONL refers to
                                                         /subagents/<path>     subagent transcripts and their meta (nested: workflows/wf_<id>/…)
                                                         /workflows/<path>     Workflow runs (wf_<id>.json) and their scripts (scripts/)
                                                         /transcript.json      a Devin CLI session's transcript, in place of transcript.jsonl (below)
                                                         /session.json         cwd, gitBranch, version, size, sha256, pushedAt
                                                         /state.json           declared state: archived, label, task, metadata, label history (#127 / #165 / #169)
                                                         /history/<ms>-<op>-<machine>.json   one object per push / pull / prune
```

- `key=value` directories are Hive partitioning: DuckDB turns `machine`, `user` and `session_id`
  into columns with `hive_partitioning=true`, no manifest needed.
- `transcript.jsonl` is never transformed. Claude Code reads that file; a byte that differs is a
  broken conversation. A pull is installed only after the download's sha256 matches `session.json`.
- `history/` is append-only. It answers "when, and on which machine, was this resumed" — and it is
  not a lock. Two machines may pull the same session on purpose (the same context, a different
  task), so nothing refuses a second pull.

## Verbs

| verb | does | refuses when |
|---|---|---|
| `push [id...] \| --ended \| --archived` | snapshot the file, put transcript, tool-results, subagents and workflows (hashed, only the ones not already there; subagents and workflows from a per-push snapshot in the temp dir, since a running subagent or run writes to them; each is taken at its own moment, not the transcript's), session.json; record `push`. `state.json` is written whenever the local marks differ from the store's copy, even when the transcript is unchanged (reported as `state`, recorded as a `state` history entry). `--dry-run` reports what each would be and writes nothing to the store | the copy `pull` would pick (the last pushed) is another machine's and the local file does not continue it (byte prefix): that machine resumed the session and went on, and this push would hide its copy from `pull` (#219). `--force` pushes anyway; afterwards this machine's copy is the last one, so its next push is not refused. When the local file is only the start of that copy (the session went on over there), there is nothing to push: the status is `behind`, nothing is written and it is not an error. A local file cut back below this machine's own object is not refused: `push` is what repairs it (live-transcript.md). Unchanged content is skipped, not an error |
| `pull <id \| prefix>...` | tool-results, subagents and workflows first (each downloaded next to its place and verified before it is renamed in; a name that leaves the session dir is refused; a local file with the same name and different content stops the pull like the transcript does, and `--force` keeps it as `.replaced-<time>`), then the transcript by rename into `~/.claude/projects/<encoded original cwd>/`; the store's `state.json` becomes the local marks only when this machine holds none for the session (a mark set here — before the transcript, or after an earlier pull — is never overwritten by the store's copy); record `pull`; then, when `session.json` names a repo, a **fresh repodir on the default branch** (mirror refreshed) and the `cd … && claude --resume <id>` line to run (`--no-repodir` skips it). A repodir that cannot be made (the mirror cannot be fetched) is a warning and `repodirError` in `--json`: the transcript is in place, so the pull counts as done (#168). Several ids are pulled one by one; one that fails does not stop the rest, the exit is 1, and a table of session → status → repodir ends the output (#217) | a local file with the same id has different content (`--force` replaces it and keeps the old file as `.replaced-<time>`); a download does not match `session.json`; an ambiguous prefix |
| `ls [-m machine]` | every `session.json`, newest push first, with its flags and label and who last pulled it | — |
| `prune [id...] \| --ended \| --archived` | delete the local transcript, tool-results, subagents and workflows (nothing else under `<id>/`); record `prune` | the session is running; no copy in the store has the same transcript, tool-results, subagents and workflows (a copy pushed before subagents or workflows were carried has no list for them, so push again); the matching copy, **read back and hashed**, differs from the local files |
| `search <text> \| --sql` | DuckDB (embedded) over `transcripts/**/transcript.jsonl` and `state.json`; `transcripts`, `history` and `sessions` views | — |
| `stats [--tz] [--json]` | the same DuckDB, one row per day in `--tz` (default: this machine's), every day from the first to the last record (a quiet day is a row of zeros); the columns are below | — |

`stats` columns. "Typed" means a record Claude Code marks `origin.kind = human` (skill slash commands included; built-in ones such as `/model` or `/clear` carry no origin and are not counted); one copy per session is read, and a fork's copy of its parent's records is not counted twice. The rules and the measurements behind them are in `apps/cli/src/stats.ts`.

| column | what it counts |
|---|---|
| `prompts` | inputs the person typed, including ones typed while the AI was working (`queued`) that never became a turn of their own |
| `queued` | inputs typed while the AI was working (pulled back into the input box with popAll, or taken at once by an idle AI: not counted) |
| `interrupts` | Esc pressed mid-turn, also while a tool ran (not the marker a tool refusal leaves, nor a tool cut off by the session ending) |
| `rejected` | tool calls the person refused at a permission prompt. A prompt the person accepted leaves no record, so this view cannot list auto-approve candidates |
| `rule_denied` | tool calls a hook or a settings rule refused; no person involved |
| `turns` | instructions: from one typed input to the next, including the work the AI did on notifications and channel events in between |
| `tools_per_turn` | tool calls per turn (median) |
| `run_min_p50` | minutes the AI worked in a turn: from each input, notification, channel event or answer to an AskUserQuestion to the last answer it led to, summed; time spent waiting for any of them is left out, and replies Claude Code synthesised (API errors, "No response requested." on a resume) are not answers; a turn with no answer is left out (median) |
| `wait_min_p50` | minutes from the AI's last answer (heartbeat replies excluded) to the next typed input in the same session (median; waits over 6 h are left out as time away) |
| `sessions` / `machines` | sessions with a typed input, Esc or refusal that day / machines that pushed the copy read for a session with records on that day — a day with only one machine may be one whose other machine has not pushed yet |

Several machines may hold a copy of the same session (each pushes under its own `machine=`); `find`
takes the newest `pushedAt`, and `prune` accepts any copy that matches. A session id given as an
argument may be the 8-character prefix `ls` prints, resolved against the store (`pull`) or the local
files (`push` / `prune`); an ambiguous prefix stops the command rather than picking one.

`--ended` is every local session with no live Claude Code process (`~/.claude/sessions/<pid>.json`
names the pid; a dead pid does not count) — an observation. `--archived` is every local session
someone archived (`ccx session mark archived`) — a declaration; `prune --archived` additionally
skips running ones, so a session archived while still open is not counted as a refusal. Both together is the
intersection. The states themselves are `session-state.md`'s subject; here they are only selectors
and one more object to carry.

The pull lands under the **original** cwd's encoded directory even if that path does not exist on
this machine: Claude Code finds a session by id across project directories (measured in #110), so
the path is an address, not a requirement. The working tree is a separate matter: `push` records the
cwd's `origin` as `host/owner/repo` in `session.json`, and `pull` makes a new repodir from it on the
repo's default branch — not on the session's old branch, because whatever that branch had that was
not pushed is not in the transcript either. The resumed session starts from a clean, current tree
and reads its own history for what it was doing.

## Devin CLI sessions (#349)

`push`, `prune`, `search`, `ls` and `pull` take Devin CLI sessions with the same ids-or-selector
arguments. The code is `packages/core/src/devin-transcript.ts`. What Devin keeps on the machine, under
`$DEVIN_SESSIONS_DIR` or `${XDG_DATA_HOME:-~/.local/share}/devin`:

| file | what it is | what ccx does |
|---|---|---|
| `cli/transcripts/<id>.json` | one JSON object per session (ATIF: `agent`, `steps`, `final_metrics`), rewritten after each turn | push, read back, delete |
| `cli/sessions.db` | the conversation itself; Devin resumes from it | reads the session's cwd and title, never writes |
| `cli/session_locks/<id>.lock` | held with `flock` while the session runs; the file stays afterwards | looks its inode up in `/proc/locks` to tell a running session |

The transcript is stored in Devin's own form, byte for byte, as `transcript.json`; `session.json` says
`agent: "devin"`. It differs from Claude Code's in three ways that shape the code:

- **It shrinks.** After a compaction or a resume, Devin's file holds only the last stretch of the
  conversation (measured on d1, 2026-11). When the new file lacks any step of the copy in the store, `push` keeps
  that copy as `transcript-<sha256>.json` before it writes the new one. Kept copies are never deleted.
- **Its id is only unique on one machine.** Two machines can each have an `aback-ring`, and they are
  different conversations. `push` and `prune` look only at this machine's own copy, and `pull` stops
  when several other machines have one. A Devin id is matched whole, never as a prefix (`resolveSessionId`).
- **It is not what Devin resumes from.** `prune` deletes only the JSON, so the session still opens in
  Devin, and `sessions.db` keeps its size. `pull` puts the JSON back where it was, for reading; it does not make the session
  resumable on another machine.

`prune` refuses a session whose lock is held, and also one it cannot tell about (no `/proc/locks` on
macOS, no `session_locks`). `--ended` leaves those out with a line on stderr. It moves the file aside,
looks at the lock and hashes it once more, and only then deletes it, so a turn written during the check is put back.

Not covered: a session with no JSON. Devin keeps about the newest 100 files (d1, 2026-12-11: 1,389 of 1,489
sessions had none), so older conversations are only in `sessions.db`, and what was never pushed before
Devin dropped it cannot be searched. `stats` counts Claude Code sessions only.

## Querying

```sql
SELECT session_id, machine, message.model, message.usage.output_tokens
FROM read_json('s3://<bucket>/<prefix>transcripts/**/transcript.jsonl',
               format='newline_delimited', map_inference_threshold=-1, hive_partitioning=true)
WHERE type = 'assistant';
```

(This picks columns. A `SELECT *` over a schema DuckDB inferred rejects any key its sample lacks —
the `transcripts` view below states the sampled schema to avoid that.)

With `ccx-center` as the store: `CREATE SECRET (TYPE s3, ENDPOINT '127.0.0.1:8791', URL_STYLE 'path',
USE_SSL false, KEY_ID 'x', SECRET 'x')` — the center accepts any signature. `ccx transcript search`
does exactly this and exposes five views for `--sql`: `transcripts` (structured; its columns are
inferred from the first 32 files in path order (up to DuckDB's `sample_size` records) and then stated, so a key that only later files carry
is absent, and a later value that does not fit the sampled type fails the query. Dates and times
(`timestamp` too) stay strings; cast them in the query. Path order puts the
earliest machines' sessions in the sample and a new session rarely sorts into it, so a field only
newer sessions carry can stay absent for good — read such keys from `lines` with `json->>'key'`. If
the sampled files hold no record keys (besides session_id / machine / user), building the view fails
and points at `lines`. `union_by_name` would
infer from every file and passed 3 GB on 1304 files before the query ran), `lines` (`json` = the raw record — what the text search reads, because the
structured form renders every absent key as `"x":null` and a search for "null" would hit every row),
`devin_steps` (one row per step of a Devin session: `json` = the step, `file` = the copy it came from; a step
in a kept copy and in the current one is two rows, which the text search folds into one. `lines` and
`transcripts` hold Claude Code only)
and `history` (`op` / `machine` / `user` / `occurred_at` from the record itself; `pushed_by_machine`
/ `pushed_by_user` from the path — the two differ for a pull), and `sessions` (one row per
`state.json` copy, so a session pushed from two machines has two rows: `label` / `task` / `archived`
/ `metadata` / `label_history` / `label_recorded_at` (when ccx last recorded a label, not when the
hook last changed it), `json` raw; empty when no session has declared state; a `state.json` that is
not valid JSON is left out rather than failing the search; `archived` is true only for a JSON
`true`, as `pull` reads it, while `label` / `task` are the raw values). The
text search reads `lines`, `devin_steps` as rows of type `devin.user` / `devin.agent` / `devin.system` (the last ones
listed after everything else: Devin records its rules and instructions there, so a common word hits every session), and, as rows of type `ccx.state` listed first (one per session copy; a
search for a name should show the sessions, and with a state that has no recorded label the time is
NULL, which would sort it behind every transcript hit), the values of `sessions` — label, task, metadata (keys too: a key
with no value, like `done`, is its own content) and every past label, not `state.json`'s own key
names (a search for "label" would otherwise hit every session) — so a session is found by any name
it has had (#169). `-s <id|prefix>` narrows the glob so
only that session's files are fetched; without it every transcript is read on each invocation
(measured by the reviewer: 401 objects / 50.9 MB → 0.69 s, 209 MB RSS; one 20 MB line → 4.3 s,
432 MB), and `history/` is only read for `--sql`.

### How DuckDB rides inside the binary

`@duckdb/node-api` is a thin N-API shim (`duckdb.node`) that `dlopen`s `libduckdb` from next to
itself by SONAME. Inside a `bun build --compile` binary there is no "next to itself", so
`scripts/duckdb-assets.ts` (run by `postinstall` and by `scripts/build.ts`) fetches the platform's
`libduckdb` and the matching `httpfs` extension into `.build/duckdb/`, `apps/cli/src/duckdb-assets.ts`
embeds them as file assets, and `openDuckDB` writes them to `~/.cache/ccx/duckdb/<version>/` on first
use and `dlopen`s the library through `bun:ffi` before the shim loads — the shim then resolves the
already-loaded copy. `httpfs` is `LOAD`ed from the cache by path, so the first search does not go to
extensions.duckdb.org. Measured on linux-x64: binary 175 MB, first search 0.26 s (writes 92 MB to the
cache), then 0.18 s, over one 3 MB transcript; the cache holds 92 MB per DuckDB version and
platform and is never pruned (`rm -r ~/.cache/ccx/duckdb` is the whole cleanup). macOS is built the
same way but has not been run, and the shim there resolves
`@rpath/libduckdb.dylib` through dyld's rpath search rather than the preloaded copy, so `search` on
macOS is expected to fail until #125 is done; the other verbs are unaffected. Windows is not a target:
the assets script refuses `win32` rather than preparing Linux files.

Cross-builds: the bundler resolves every `require('@duckdb/node-bindings-<platform>/duckdb.node')`
branch, so `scripts/build.ts` marks every platform but the target as external and the assets script
drops the target's bindings package next to `@duckdb/node-bindings` (where that `require` resolves
from — under `node_modules/.bun/` in an isolated install) when it is not the host's. Measured: a
`bun-linux-arm64` build from linux-x64 bundles and links (not run — no arm64 host).

## Measured (2026-09-19, one host, real center on loopback)

`push` → `prune` (local file gone) → `pull` → `claude --resume <id> -p "what was the token?"`
answered with the token given in the first turn. The two-host round trip (#121's acceptance) is the
same sequence with `CCX_HUB_URL` pointing at a center both hosts reach; it has **not** been run on two
real machines yet — `apps/cli/src/transcript.test.ts` stands two config dirs in for two machines.

## Not here

- ccx-agent pushing and pruning on its own when a session ends and `archived` says so (#129)
- a timestamp inside `state.json`: when a mark changed is the `state` entry in `history/`, which
  names the machine and user too
- retention in the store
- transcript deltas for accounting (#120) — a different route with a different consumer
- a `pull --cwd` to land the file under a different project directory: Claude Code finds the session by
  id wherever it is (#110), so the original cwd's directory is used and the option was dropped
- an index over the store: `ls` is three levels of listing plus one GET per session; fine for hundreds,
  not for tens of thousands
