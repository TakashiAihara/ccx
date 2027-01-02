import type { Command } from "commander";

import {
  assertNote,
  claudeHome,
  flagsOf,
  isMark,
  isMetaKey,
  META_KEY_RULE,
  markPatch,
  MARKS,
  loadConfig,
  localOrigin,
  hasLocalTranscript,
  localTranscripts,
  holdsDeclared,
  findLocalTranscript,
  markedSessionIds,
  NoLocalSession,
  readDeclared,
  readMetaValue,
  sessionDir,
  resolveSessionId,
  runningSessionIds,
  TranscriptClient,
  couldBeUuidPrefix,
  DEVIN_SESSION_ID,
  isSessionId,
  writeDeclared,
  type DeclaredState,
  type Lifecycle,
  type Origin,
} from "@ccx/core";

import { createClient } from "@connectrpc/connect";
import { toJson } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

import { IngestService, Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import { MarkRequestSchema, MarkService, SessionMark } from "@ccx/proto/ccx/v1/mark_pb.ts";

import { centerTransport, NoCenterConfigured, unreachable, type Hub } from "./fleet.ts";
import { markRemote, tellMark } from "./mark-remote.ts";
import { isRemote } from "./resume.ts";

import { table } from "./format.ts";

/**
 * `ccx session mark / label / task / role / heartbeat / meta / status` — 宣言された状態をローカルに
 * 書き、読む (#127、metadata は #165)。
 *
 * 書く側 (mark / label / task / role / heartbeat / meta) は center も保存先も要らない (docs/design/scope.md の
 * invariant)。読む側 (status) は手元を先に見て、手元に無い session (remote) だけ
 * 保存先の state.json を読む。保存先が無ければ unknown と言う。id を省くと自分の
 * session (`CLAUDE_CODE_SESSION_ID`。Claude Code が hook / Bash に渡す)。
 */

async function knownIds(home: string): Promise<string[]> {
  const [ts, marked] = await Promise.all([localTranscripts(home), markedSessionIds(home)]);
  return [...ts.map((t) => t.sessionId), ...marked];
}

/** 手元 (transcript と印) で解けなければ、保存先の一覧 (remote な session) でも試す */
async function target(idOrPrefix: string | undefined, home: string, store: TranscriptClient | null = null): Promise<string> {
  if (idOrPrefix) {
    try {
      // 完全な id なら列挙しない (2,353 session で 1 回 0.3〜0.4 s。auto-label が毎 prompt で呼ぶ。#177)。
      // ただし UUID の先頭にもなる Devin の形は、手元の UUID と衝突しないかを見るために列挙する
      return resolveSessionId(idOrPrefix, await candidates(idOrPrefix, home));
    } catch (e) {
      if (!(e instanceof NoLocalSession) || !store) throw e;
      const id = await store.resolve(idOrPrefix.toLowerCase()).catch(() => null);
      if (!id) throw e;
      return id;
    }
  }
  const own = process.env.CLAUDE_CODE_SESSION_ID;
  if (!own) throw new Error("give a session id, or run inside a Claude Code session (CLAUDE_CODE_SESSION_ID)");
  // 引数と同じ規則で通す (session id 検証 + 衝突の確認 + 小文字化)。id でない値をパスに使わない
  if (!isSessionId(own)) throw new Error(`CLAUDE_CODE_SESSION_ID is not a session id: ${own}`);
  return resolveSessionId(own, await candidates(own, home));
}

/** resolveSessionId に渡す手元の id。先頭一致は UUID にしか当たらないので、UUID の先頭になりえない id (完全な UUID を含む) なら空 */
async function candidates(id: string, home: string): Promise<string[]> {
  return couldBeUuidPrefix(id) ? await knownIds(home) : [];
}

/**
 * 設定を読む。読めなければ stderr に 1 行出して null — 手元の宣言を読み書きするだけの
 * 操作 (mark / label / task / status) を、関係の無い設定 (clone の protocol 等) の誤りで
 * 止めない
 */
async function configOrNull(): Promise<Awaited<ReturnType<typeof loadConfig>> | null> {
  try {
    return await loadConfig();
  } catch (e) {
    console.error(`(ccx config could not be read: ${e instanceof Error ? e.message : String(e)}; center and store are skipped)`);
    return null;
  }
}

/** 保存先が設定されていれば client、無ければ null。無いのはエラーではない (見えないだけ) */
async function storeOrNull(): Promise<TranscriptClient | null> {
  const cfg = await configOrNull();
  return cfg?.transcript ? new TranscriptClient(cfg.transcript, localOrigin(cfg.machine)) : null;
}

/** 手元に書いた後で center に写す。設定が読めなければ写さない (書き込みは済んでいる) */
async function reportAfterWrite(sessionId: string, state: DeclaredState): Promise<void> {
  const cfg = await configOrNull();
  if (cfg) await reportState(cfg.hub, cfg.machine, sessionId, state);
}

/**
 * 書いた宣言状態を center にも写す (ingest.proto の PRODUCER_CCX_SESSION_STATE)。
 * center が無ければ何もしない、届かなければ stderr に 1 行出して終わる — 真実源は
 * 手元のファイルで、center は index。次の mark が送り直す。exit code は変えない
 */
const REPORT_TIMEOUT_MS = 3000;

const withoutHistory = ({ labelHistory: _, ...rest }: DeclaredState) => rest;

export async function reportState(hub: Hub | undefined, machine: string | undefined, sessionId: string, state: DeclaredState): Promise<void> {
  await reportStates(hub, machine, [{ sessionId, state }]);
}

/**
 * The same report for several sessions in one ingest call (#144): one request and one
 * deadline for the batch, so 71 sessions do not open 71 requests, or print 71 lines when the
 * center is silent
 */
export async function reportStates(
  hub: Hub | undefined,
  machine: string | undefined,
  items: { sessionId: string; state: DeclaredState }[],
): Promise<void> {
  if (!hub || items.length === 0) return;
  const origin = localOrigin(machine);
  const client = createClient(IngestService, centerTransport(hub));
  try {
    await client.ingest(
      {
        events: items.map(({ sessionId, state }) => ({
          origin: { machine: origin.machine, user: origin.user },
          eventId: randomUUID(),
          // seq は spool の rowid のためのもの。ccx は spool を持たないので 0。順序は payload の rev
          seq: 0n,
          receivedAt: timestampFromMs(Date.now()),
          producer: Producer.CCX_SESSION_STATE,
          // rev: 送る直前の時刻。同じ session の報告どうしを center が並べるのに使う (同じ machine の
          // 時計なので比べられる)。先に書いて遅れて届いた古い写しが、後の写しに勝たないように
          // label の履歴は送らない: center は読まず (fleet.proto に欄が無い)、毎回全件を送ると 1 session で
          // 履歴の長さの 2 乗で events が太る。検索は保存先の state.json を読む (#169)
          payload: new TextEncoder().encode(JSON.stringify({ session_id: sessionId, state: withoutHistory(state), rev: Date.now() })),
        })),
      },
      // 繋がった後に黙る center で mark を止めない。期限切れは「受け取ったと言われなかった」で
      // あって「届かなかった」ではない (center が書いた後に返事だけ遅れたこともありうる)
      { timeoutMs: REPORT_TIMEOUT_MS },
    );
  } catch (e) {
    const what = items.length === 1 ? "the state" : `the states of ${items.length} sessions`;
    console.error(`(center ${hub.url} did not confirm ${what}: ${e instanceof Error ? e.message : String(e)}; it may or may not have been recorded there — it is recorded locally, and the next mark sends it again)`);
  }
}

/**
 * 観測される状態。running は pid、ended は手元に transcript がある、remote は手元に
 * 無く保存先にある。保存先が無いか答えなければ unknown (「無い」とは言わない)。
 * origin を渡せばその下だけを 1 GET で見る (`session ls` の行ごと用)。渡さなければ
 * 全 machine を探す (`find`。1 件を見る `status` 用)
 */
export async function lifecycleOf(
  sessionId: string,
  running: Set<string>,
  hasTranscript: boolean,
  store: TranscriptClient | null,
  origin?: Origin,
): Promise<Lifecycle> {
  if (running.has(sessionId)) return "running";
  if (hasTranscript) return "ended";
  // running と hasTranscript は Claude Code のものしか見ていない。保存先に写しがあるだけで、手元で動いている Devin の
  // session を remote と言わない (#349)。同じ名前の別マシンの session は別の会話でもある
  if (DEVIN_SESSION_ID.test(sessionId)) return "unknown";
  if (!store) return "unknown";
  try {
    const there = origin ? await store.inStore(sessionId, origin) : (await store.find(sessionId)) !== null;
    return there ? "remote" : "unknown";
  } catch (e) {
    // 「保存先に無い」と「保存先が答えない」を同じ unknown にしない: 後者は stderr に出す
    warnStore(store, e);
    return "unknown";
  }
}

let warned = false;
function warnStore(store: TranscriptClient, e: unknown): void {
  if (warned) return;
  warned = true;
  console.error(`(transcript store ${store.store.endpoint} did not answer: ${e instanceof Error ? e.message : String(e)}; lifecycle and flags from it are unknown)`);
}

/**
 * 表示する宣言状態。この machine が宣言を持っていればそれ (全部外した状態を含む)、持って
 * いなければ (remote なら) 保存先の state.json。手元が勝つのは方針であって、手元が新しい
 * 保証ではない — 別の machine が後から保存先を書き換えていることはある
 */
export async function declaredFor(
  sessionId: string,
  home: string,
  lifecycle: Lifecycle,
  store: TranscriptClient | null,
  origin?: Origin,
): Promise<DeclaredState> {
  const local = await readDeclared(sessionId, home);
  if ((await holdsDeclared(sessionId, home)) || lifecycle !== "remote" || !store) return local;
  const remote = await (origin
    ? store.readRemoteDeclared(sessionId, origin)
    : store.find(sessionId).then((m) => (m ? store.readRemoteDeclared(sessionId, m) : null))
  ).catch((e: unknown) => {
    warnStore(store, e);
    return null;
  });
  return remote ?? local;
}

/**
 * Writes one declaration to each session named (#144). With no id or one id it behaves as the
 * single-id verb always did: an error stops the command, and --json prints one object.
 * With several, a session that cannot be resolved or written is reported on stderr and the
 * rest are still written (exit 1 at the end); --json prints an array of the ones written.
 * The center is told after all the local writes, so a slow center does not hold them up.
 * The same session given twice (an id and its prefix) is written and reported twice; writing
 * the same value again changes nothing (the label history only grows when the label changes).
 */
export async function writeEach(
  args: string[],
  json: boolean,
  apply: (id: string, home: string) => Promise<DeclaredState>,
  line: (id: string, s: DeclaredState) => string,
): Promise<void> {
  const home = claudeHome();
  if (args.length <= 1) {
    const id = await target(args[0], home);
    const s = await apply(id, home);
    // The write is reported first; a slow center does not hide that it is done
    if (json) console.log(JSON.stringify({ sessionId: id, ...s }, null, 2));
    else console.log(line(id, s));
    await reportAfterWrite(id, s);
    return;
  }

  const written: { id: string; s: DeclaredState }[] = [];
  for (const arg of args) {
    try {
      const id = await target(arg, home);
      const s = await apply(id, home);
      written.push({ id, s });
      if (!json) console.log(line(id, s));
    } catch (e) {
      console.error(`(${arg}: not written: ${e instanceof Error ? e.message : String(e)})`);
      process.exitCode = 1;
    }
  }
  if (json) console.log(JSON.stringify(written.map(({ id, s }) => ({ sessionId: id, ...s })), null, 2));

  // One config read for the batch, so a broken config is said once, not once per session
  const cfg = await configOrNull();
  if (cfg) await reportStates(cfg.hub, cfg.machine, written.map(({ id, s }) => ({ sessionId: id, state: s })));
}

/**
 * The session was closed when someone elsewhere asked for the mark at `since`; refuse when it has been
 * used after that. A session with no transcript here (pruned, or Devin's) says nothing against it.
 */
async function refuseIfUsedSince(id: string, home: string, since: number): Promise<void> {
  if ((await runningSessionIds(home)).has(id)) throw new Error(`${id} is running on this machine, so it is not marked`);
  const path = await findLocalTranscript(id, home);
  if (path && (await stat(path)).mtimeMs > since) {
    throw new Error(`${id} was used after ${new Date(since).toISOString()}, so it is not marked`);
  }
}

function parseTime(v: string): number {
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new Error(`not a time: ${v}`);
  return ms;
}

/** `ccx session mark --machine`: leave the request on the center for that machine's ccx-agent */
async function markElsewhere(
  mark: SessionMark,
  ids: string[],
  o: { machine?: string; user?: string; off?: boolean; note?: string; json?: boolean },
  cfg: Awaited<ReturnType<typeof loadConfig>>,
): Promise<void> {
  const hub = cfg.hub;
  if (!hub) throw new NoCenterConfigured();
  const me = localOrigin(cfg.machine);
  if (ids.length === 0) throw new Error("give the full session id to mark on another machine");
  // Checked before anything is asked for: a prefix can only be resolved from this machine's sessions
  for (const id of ids) if (!isSessionId(id)) throw new Error(`${id} is not a full session id; another machine's session is named only by its full id`);
  const center = createClient(MarkService, centerTransport(hub));
  const results = await Promise.allSettled(
    ids.map((id) =>
      markRemote({ center, key: { machine: o.machine ?? me.machine, user: o.user ?? me.user, sessionId: id.toLowerCase() }, mark, off: Boolean(o.off), note: o.note ?? "" }),
    ),
  );
  const answered = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (o.json) {
    const out = answered.map((r) => toJson(MarkRequestSchema, r));
    console.log(JSON.stringify(ids.length === 1 ? (out[0] ?? null) : out, null, 2));
  }
  for (const r of answered) {
    const { line, failed } = tellMark(r);
    if (failed) process.exitCode = 1;
    if (failed) console.error(line);
    else if (!o.json) console.log(line);
  }
  const lost = results.find((r) => r.status === "rejected");
  if (lost) throw unreachable(hub.url, lost.reason);
}

const show = (id: string, lifecycle: Lifecycle, s: DeclaredState) =>
  table([
    ["session", id],
    ["lifecycle", lifecycle],
    ["flags", flagsOf(s).join(",") || "-"],
    ["later", s.later ? [s.later.at, s.later.note].filter(Boolean).join("  ") : "-"],
    ["label", s.label || "-"],
    // 中身 (いつ何に変えたか) は --json と `ccx tr search`
    ["label history", s.labelHistory.length ? `${s.labelHistory.length} entries` : "-"],
    ["task", s.task || "-"],
    ["role", s.role || "-"],
    ["heartbeat", s.heartbeat || "default"],
    // 値に区切り (, =) や改行があれば JSON の文字列で出す。1 行 1 項目の表を崩さない
    ["metadata", Object.entries(s.metadata).map(([k, v]) => (!v ? k : /[,=\s"]/.test(v) ? `${k}=${JSON.stringify(v)}` : `${k}=${v}`)).join(",") || "-"],
  ]);

const MANY_IDS = "full ids or unique prefixes, one or more (default: this session)";

export function registerSessionState(session: Command): void {
  session
    .command("mark")
    .description(`Declare a mark on a session: ${MARKS.join(" | ")} (--off to clear; setting archived clears later, and the other way round)`)
    .argument("<mark>", MARKS.join(" | "))
    .argument("[session-id...]", MANY_IDS)
    .option("--off", "clear the mark instead of setting it")
    .option("--note <text>", "with later: what to do next, in one line")
    .option("-m, --machine <name>", "have that machine's ccx-agent set it there, through the center; it waits there while the machine is away (archived and later only, full ids)")
    .option("-u, --user <name>", "have that user's ccx-agent set it, through the center (with -m, or alone on this machine)")
    .option("--if-unused-since <time>", "set it only if the session is not running here and its transcript has not changed since (what ccx-agent passes for a request from elsewhere)", parseTime)
    .option("--json", "print the resulting state as JSON (an array when several ids are given)")
    .action(async (mark: string, ids: string[], o) => {
      if (!isMark(mark)) throw new Error(`unknown mark ${mark}; one of ${MARKS.join(", ")}`);
      if (o.note !== undefined && (mark !== "later" || o.off)) throw new Error("--note goes with setting later");
      // Said here also for another machine: a refusal by the center would read as a center that did not answer
      if (o.note !== undefined) assertNote(o.note);
      if (o.machine || o.user) {
        const cfg = await loadConfig();
        if (isRemote({ machine: o.machine, user: o.user }, localOrigin(cfg.machine))) {
          if (mark === "pinned") throw new Error("only archived and later can be set on another machine, not pinned");
          if (o.ifUnusedSince !== undefined) throw new Error("--if-unused-since is for this machine's sessions; a request to another machine already carries its time");
          return markElsewhere(mark === "later" ? SessionMark.LATER : SessionMark.ARCHIVED, ids, o, cfg);
        }
      }
      await writeEach(
        ids,
        Boolean(o.json),
        async (id, home) => {
          if (o.ifUnusedSince !== undefined) await refuseIfUsedSince(id, home, o.ifUnusedSince);
          return writeDeclared(id, markPatch(mark, !o.off, o.note), home);
        },
        (id) => `${mark} ${o.off ? "off" : "on"}  ${id}`,
      );
    });

  const TEXT_VERBS = {
    label: ["Name a session (free text; an empty string clears it)", "the label"],
    task: ["Point a session at the task it is on, e.g. kaneo ccx#1 or owner/repo#123 (an empty string clears it)", "one external reference"],
    role: ["Say what a session is, e.g. worker or pm (free text; ccx gives it no meaning; an empty string clears it)", "one role"],
  } as const;
  for (const key of ["label", "task", "role"] as const) {
    const [description, argument] = TEXT_VERBS[key];
    session
      .command(key)
      .description(description)
      .argument(`<${key}>`, argument)
      .argument("[session-id...]", MANY_IDS)
      .option("--json", "print the resulting state as JSON (an array when several ids are given)")
      .action(async (value: string, ids: string[], o) => {
        await writeEach(
          ids,
          Boolean(o.json),
          (id, home) => writeDeclared(id, { [key]: value.trim() }, home),
          (id, s) => `${key} ${s[key] ? `= ${s[key]}` : "cleared"}  ${id}`,
        );
      });
  }

  session
    .command("pin")
    .description("Keep ccx-agent from reclaiming this session when it goes idle (docs/design/reap.md); --off to allow it again")
    .argument("[session-id...]", MANY_IDS)
    .option("--off", "clear the pin")
    .option("--json", "print the resulting state as JSON (an array when several ids are given)")
    .action(async (ids: string[], o) => {
      await writeEach(
        ids,
        Boolean(o.json),
        (id, home) => writeDeclared(id, { pinned: !o.off }, home),
        (id) => `pinned ${o.off ? "off" : "on"}  ${id}`,
      );
    });

  session
    .command("heartbeat")
    .description("Keep this session's prompt cache warm or not, over ccx-agent's default (default clears the override)")
    .argument("<setting>", "on | off | default")
    .argument("[session-id]", "full id or unique prefix (default: this session)")
    .option("--json", "print the resulting state as JSON")
    .action(async (setting: string, idOrPrefix: string | undefined, o) => {
      if (!["on", "off", "default"].includes(setting)) throw new Error(`unknown setting ${setting}; one of on, off, default`);
      const home = claudeHome();
      const id = await target(idOrPrefix, home);
      const s = await writeDeclared(id, { heartbeat: setting === "default" ? "" : (setting as "on" | "off") }, home);
      if (o.json) console.log(JSON.stringify({ sessionId: id, ...s }, null, 2));
      else console.log(`heartbeat ${s.heartbeat || "default"}  ${id}`);
      await reportAfterWrite(id, s);
    });

  const meta = session
    .command("meta")
    .description("User-defined key/value on a session. ccx gives the keys no meaning; they live in ~/.claude/sessions/<id>/meta/<key>");

  meta
    .command("set")
    .description("Set a key, with or without a value (key alone = present with no value)")
    .argument("<key[=value]>", "e.g. done, or owner=alice")
    .argument("[session-id]", "full id or unique prefix (default: this session)")
    .option("--json", "print the resulting state as JSON")
    .action(async (kv: string, idOrPrefix: string | undefined, o) => {
      const eq = kv.indexOf("=");
      const key = eq < 0 ? kv : kv.slice(0, eq);
      const value = eq < 0 ? "" : kv.slice(eq + 1);
      if (!isMetaKey(key)) throw new Error(`invalid key ${JSON.stringify(key)}: ${META_KEY_RULE}`);
      const home = claudeHome();
      const id = await target(idOrPrefix, home);
      const s = await writeDeclared(id, { metadata: { [key]: value } }, home);
      if (o.json) console.log(JSON.stringify({ sessionId: id, ...s }, null, 2));
      else console.log(`${key}${value ? ` = ${value}` : " set"}  ${id}`);
      await reportAfterWrite(id, s);
    });

  meta
    .command("get")
    .description("Print a key's value (an empty line for a key set without one). Exit 1: the key is not set (a value that is not UTF-8 counts as not set); exit 2: it could not be read (bad key or arguments, no such session on this machine, unreadable file)")
    .argument("<key>")
    .argument("[session-id]", "full id or unique prefix (default: this session)")
    // 使い方の誤りも「無い」(1) と取り違えないよう 2 にする。--help は 0 のまま
    .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
    .action(async (key: string, idOrPrefix: string | undefined) => {
      // 保存形式 (meta/<key> のファイル) を直に読む道具を作らないための口 (#192)。`if ccx session meta get k`
      // で「無い」と「読めなかった」を取り違えないよう、grep と同じく 1 と 2 に分ける。値は手元のものだけ
      let value: string | null;
      let id: string;
      try {
        const home = claudeHome();
        id = await target(idOrPrefix, home);
        // 印をまだ 1 つも付けていない session は sessions/<id>/ を持たない。transcript があれば手元の session
        const local =
          (await stat(sessionDir(id, home)).then(() => true, () => false)) ||
          (await hasLocalTranscript(id, home));
        if (!local) throw new Error(`no session ${id} on this machine`);
        value = await readMetaValue(id, key, home);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(2);
      }
      if (value === null) {
        console.error(`${key} is not set  ${id}`);
        process.exitCode = 1;
        return;
      }
      console.log(value);
    });

  meta
    .command("unset")
    .description("Remove a key")
    .argument("<key>")
    .argument("[session-id]", "full id or unique prefix (default: this session)")
    .option("--json", "print the resulting state as JSON")
    .action(async (key: string, idOrPrefix: string | undefined, o) => {
      if (!isMetaKey(key)) throw new Error(`invalid key ${JSON.stringify(key)}: ${META_KEY_RULE}`);
      const home = claudeHome();
      const id = await target(idOrPrefix, home);
      const s = await writeDeclared(id, { metadata: { [key]: null } }, home);
      if (o.json) console.log(JSON.stringify({ sessionId: id, ...s }, null, 2));
      else console.log(`${key} unset  ${id}`);
      await reportAfterWrite(id, s);
    });

  session
    .command("status")
    .description("Lifecycle (observed) and declared state of one session, from local files and the store")
    .argument("[session-id]", "full id or unique prefix (default: this session)")
    .option("--json", "print as JSON")
    .action(async (idOrPrefix: string | undefined, o) => {
      const home = claudeHome();
      const store = await storeOrNull();
      const id = await target(idOrPrefix, home, store);
      // 動いている session は transcript を見に行かない (読めない project があっても status は答える)
      const running = await runningSessionIds(home);
      const hasTranscript = running.has(id) || (await hasLocalTranscript(id, home));
      const lifecycle = await lifecycleOf(id, running, hasTranscript, store);
      const s = await declaredFor(id, home, lifecycle, store);
      if (o.json) console.log(JSON.stringify({ sessionId: id, lifecycle, ...s }, null, 2));
      else for (const line of show(id, lifecycle, s)) console.log(line);
    });
}
