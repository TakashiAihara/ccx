import { and, desc, eq, gte, lt, sql, type SQL } from "drizzle-orm";

import { AgentKind } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import { isAtEnd, moveToEnd } from "./db/mark.ts";
import type { Db } from "./db/open.ts";
import { agentEndpoints, agentRunning, events } from "./db/schema.ts";
import { derive } from "./derive.ts";
import { digest, type SessionDigest } from "./digest.ts";
import { putState, type SessionState } from "./state.ts";

export type IncomingEvent = {
  eventId: string;
  machine: string;
  user: string;
  seq: number;
  receivedAtMs: number;
  producer: number;
  payload: Uint8Array;
};

export type StoredEvent = {
  eventId: string;
  machine: string;
  user: string;
  seq: number;
  receivedAtMs: number;
  producer: number;
  parsed: boolean;
  sessionId: string;
  hookEventName: string;
  cwd: string;
  transcriptPath: string;
  payload: Uint8Array | null;
};

export type SessionRow = {
  machine: string;
  user: string;
  sessionId: string;
  firstSeenMs: number;
  lastSeenMs: number;
  endedAtMs: number | null;
  cwd: string;
  transcriptPath: string;
  lastHook: string;
  eventCount: number;
  /** 最後に届いた宣言状態 (Producer.CCX_SESSION_STATE)。1 件も無ければ null */
  state: SessionState | null;
  /** その (machine, user) の最新の「動いている一覧」から読んだ状態 (#261) */
  liveness: "running" | "stopped" | "unknown";
  view: SessionView;
  /** 何を頼まれ、最後に何と答えたか (digest.ts)。会話の event が 1 件も無ければ null */
  digest: SessionDigest | null;
};

/**
 * 読めない「動いている一覧」をバッチごと断る時に投げる。読めない一覧を「何も動いて
 * いない」として持つのは、一覧の無い (machine, user) を unknown にするのと同じ扱い
 * になってしまうから (ingest.proto)
 */
export class UnreadableRunningList extends Error {
  constructor(eventId: string) {
    super(`event ${eventId}: the running session list is not {"session_ids": ["..."]}`);
    this.name = "UnreadableRunningList";
  }
}

/**
 * SQLite のホスト変数の上限 (32766) に対する余裕を見た刻み幅。1 行 12 列なので
 * 500 行で 6000 個。ccx-agent は今のところ 1 件ずつ送ってくるが、契約は複数件を許して
 * いるので、送り手が変わっても壊れないところに置いておく。
 */
const CHUNK = 500;

/**
 * 「動いている session の一覧」(Producer.CCX_AGENT_RUNNING) を新しいとみなす窓 (#261)。
 *
 * 一覧は ccx-agent が送る。送られなくなった (machine, user) については、session が
 * 止まったとも動いているとも言えないので、stopped ではなく unknown に落とす。
 */
export const RUNNING_FRESH_MS = 5 * 60 * 1000;

/**
 * バッチを 1 トランザクションで入れる。返すのは「新規に保存された件数」。
 *
 * 全か無か (ingest.proto)。1 件でも失敗したら例外が投げられ、トランザクションごと
 * 巻き戻る。ccx-agent はこの all-or-nothing に乗って spool を消すので、部分的に保存して
 * 成功を返すことがあってはならない。
 *
 * 既知の event_id は黙って捨てる。転送は at-least-once なので、二度届くのは
 * 異常ではなく正常系。
 *
 * 「動いている一覧」(Producer.CCX_AGENT_RUNNING) だけは events に入れない。1 件ごとに
 * (machine, user) の行を上書きし、受け取った時刻は center の時計 (nowMs) で持つ。
 */
export function ingest(db: Db, batch: IncomingEvent[], nowMs = Date.now()): number {
  if (batch.length === 0) return 0;

  const lists = batch.filter((e) => e.producer === Producer.CCX_AGENT_RUNNING);
  const rows = batch
    .filter((e) => e.producer !== Producer.CCX_AGENT_RUNNING)
    .map((e) => {
      const d = derive(e.payload);
      return {
        eventId: e.eventId,
        machine: e.machine,
        user: e.user,
        seq: e.seq,
        receivedAtMs: e.receivedAtMs,
        producer: e.producer,
        payload: Buffer.from(e.payload),
        parsed: d.parsed,
        sessionId: d.sessionId,
        hookEventName: d.hookEventName,
        cwd: d.cwd,
        transcriptPath: d.transcriptPath,
        prompt: d.prompt,
        lastAssistantMessage: d.lastAssistantMessage,
      };
    });

  return db.transaction((tx) => {
    let accepted = 0;
    // 目印が events の末尾に居るときだけ、この ingest の後で末尾まで進める。末尾に居ないなら、目印の後に他の版の center が
    // 書いた行があるので、進めるとその行を数えないまま越えてしまう。進めずに置けば次の起動で作り直す (#340)
    const caughtUp = (["session_summary_mark", "session_digest_mark", "session_state_mark"] as const).filter((m) => isAtEnd(tx, m));
    for (let i = 0; i < rows.length; i += CHUNK) {
      const inserted = tx
        .insert(events)
        .values(rows.slice(i, i + CHUNK).map(({ prompt: _p, lastAssistantMessage: _r, ...row }) => row))
        .onConflictDoNothing()
        .returning({ id: events.eventId })
        .all();
      accepted += inserted.length;
      // RETURNING の順は保証されないので、保存した順 (バッチの並び) で集計する。同じ event_id が 2 つあれば
      // 保存されるのは先の行なので、集計も先の行で取る
      const fresh = new Set(inserted.map((x) => x.id));
      for (const r of rows.slice(i, i + CHUNK)) {
        if (!fresh.delete(r.eventId)) continue;
        if (r.sessionId === "") continue;
        if (r.producer === Producer.CCX_SESSION_STATE) putState(tx, r);
        if (r.producer !== Producer.CLAUDE_CODE_HOOK) continue;
        summarize(tx, r);
        digest(tx, r);
      }
    }
    if (rows.length > 0) for (const m of caughtUp) moveToEnd(tx, m);
    // 同じ (machine, user) が同じバッチに 2 つあれば、後のものが残る
    for (const l of lists) {
      const ids = JSON.stringify(parseSessionIds(l));
      tx.insert(agentRunning)
        .values({ machine: l.machine, user: l.user, sessionIds: ids, receivedAtMs: nowMs })
        .onConflictDoUpdate({
          target: [agentRunning.machine, agentRunning.user],
          set: { sessionIds: ids, receivedAtMs: nowMs },
        })
        .run();
      // 宛先が読めないことは一覧を断る理由にしない。古い宛先を残すと別の場所へ起こしに行くので消す
      const apiUrl = apiURLOf(l);
      // 送られてきたのに使えない宛先は、黙って消すと agent の側から理由が見えない
      if (apiUrl === null && hasApiUrl(l)) console.error(`running list from ${l.machine}/${l.user}: api_url is not an origin-only http(s) URL; not waking it`);
      if (apiUrl === null) {
        tx.delete(agentEndpoints)
          .where(and(eq(agentEndpoints.machine, l.machine), eq(agentEndpoints.user, l.user)))
          .run();
      } else {
        tx.insert(agentEndpoints)
          .values({ machine: l.machine, user: l.user, apiUrl, receivedAtMs: nowMs })
          .onConflictDoUpdate({
            target: [agentEndpoints.machine, agentEndpoints.user],
            set: { apiUrl, receivedAtMs: nowMs },
          })
          .run();
      }
      accepted += 1;
    }
    return accepted;
    // 上の目印を読む SELECT が先に来るので、deferred だと WAL (openDb が設定する) では読んだ後で書き込みに上げるときに、
    // 間に他プロセスが書いていると SQLITE_BUSY_SNAPSHOT で落ちる (busy_timeout では待てない)。書き込みロックを先に取る (#340)
  }, { behavior: "immediate" });
}

/**
 * 一覧が名指しする起こしの宛先 (#261)。origin (scheme://host[:port]) だけを通し、正規化した形で返す。
 * center は RPC の path を足して token を送るので、path / query / fragment / userinfo があると送り先を一覧が決めてしまう。
 * 無い・文字列でない・不正なものは null。parseSessionIds の後に呼ぶので、payload は JSON と分かっている
 */
/** 一覧が api_url のキーを持っているか (値が使えるかは問わない) */
function hasApiUrl(l: IncomingEvent): boolean {
  const o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(l.payload)) as { api_url?: unknown };
  return o.api_url !== undefined;
}

function apiURLOf(l: IncomingEvent): string | null {
  const o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(l.payload)) as { api_url?: unknown };
  const raw = o.api_url;
  if (typeof raw !== "string") return null;
  return apiOrigin(raw);
}

/**
 * The shape rule of the agent's apiURLFrom (packages/core/config/config.go): scheme, "//", no path,
 * query, fragment or userinfo, and the port. Both sides read packages/core/config/testdata/api_url_cases.json.
 * WHATWG URL alone is looser: it resolves "/.." and "/%2e" to "/", reads "http:/h" and "http:\\h"
 * as "http://h", drops tabs and newlines, and takes an empty or zero-led port.
 * So the shape is checked on the string first, and new URL only reads and normalizes the host.
 * Which characters a host may hold still differs: Go and WHATWG each apply their own host grammar.
 */
export function apiOrigin(value: string): string | null {
  const raw = value.trim();
  // "//" then an authority with no path, query, fragment, userinfo, backslash, space or control character
  const m = /^(https?):\/\/([^/?#\\@\x00-\x20\x7f]+)\/?$/i.exec(raw);
  if (!m) return null;
  // A port, when there is a ":" after the host, is digits without a leading zero; new URL refuses one above 65535
  // An authority this does not split ("[::1]x", "[::1") is left to new URL, which refuses it
  const port = /^(?:\[[^\]]*\]|[^:[\]]*)(?::(.*))?$/.exec(m[2]!)?.[1];
  if (port !== undefined && !/^[1-9][0-9]*$/.test(port)) return null;
  // The string checks above already fix the scheme, the empty path and the absent userinfo
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    // A host WHATWG cannot read ("[::1]x", "999.1.1.1")
    return null;
  }
}

/** 一覧は `{"session_ids": ["...", ...]}` で、それ以外の形は読めていないとみなす */
function parseSessionIds(l: IncomingEvent): string[] {
  try {
    const o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(l.payload)) as { session_ids?: unknown };
    if (Array.isArray(o?.session_ids) && o.session_ids.every((v) => typeof v === "string")) {
      return o.session_ids;
    }
  } catch {
    // 下の Error に落とす
  }
  throw new UnreadableRunningList(l.eventId);
}

export type ListSessionsFilter = {
  machine?: string;
  user?: string;
  activeOnly?: boolean;
  limit: number;
  /** liveness の判定に使う時計。既定は center の時計 */
  nowMs?: number;
  /** stopped で archived でないものだけを返す */
  stoppedOnly?: boolean;
  /** stoppedOnly のとき、動いているか分からない (unknown) ものも返す */
  includeUnknown?: boolean;
  /** 片付き具合で分けたうちの 1 つ (fleet.proto の SessionView) */
  view?: SessionView;
  sessionId?: string;
  /** 空白で区切った語を全部含むものだけを返す (SEARCHED) */
  query?: string;
  /** この session より後ろだけを返す。直前の応答の最後の行 */
  after?: SessionCursor;
};

/** 一覧の並び (last_seen の新しい順、同じ時刻は鍵の順) の中の位置 */
export type SessionCursor = { lastSeenMs: number; machine: string; user: string; sessionId: string };

/**
 * 新しく入った hook の event 1 件を session_summary に足す (#307)。届く順は時刻順と限らない (spool の再送) ので、
 * cwd / transcript_path / last_hook は (received_at_ms, seq) が今までより新しいときだけ置き換える。
 * ON CONFLICT の SET の右辺は全部更新前の行の値で評価される。
 */
function summarize(tx: Pick<Db, "run">, r: { machine: string; user: string; sessionId: string; receivedAtMs: number; seq: number; hookEventName: string; cwd: string; transcriptPath: string }): void {
  const ended = r.hookEventName === "SessionEnd" ? r.receivedAtMs : null;
  const newer = sql`(excluded.last_seen_ms, excluded.last_seq) > (last_seen_ms, last_seq)`;
  tx.run(sql`
    INSERT INTO session_summary (machine, os_user, session_id, first_seen_ms, last_seen_ms, last_seq, ended_at_ms, event_count, cwd, transcript_path, last_hook)
    VALUES (${r.machine}, ${r.user}, ${r.sessionId}, ${r.receivedAtMs}, ${r.receivedAtMs}, ${r.seq}, ${ended}, 1, ${r.cwd}, ${r.transcriptPath}, ${r.hookEventName})
    ON CONFLICT (machine, os_user, session_id) DO UPDATE SET
      first_seen_ms = min(first_seen_ms, excluded.first_seen_ms),
      event_count = event_count + 1,
      ended_at_ms = max(coalesce(ended_at_ms, excluded.ended_at_ms), coalesce(excluded.ended_at_ms, ended_at_ms)),
      cwd = CASE WHEN ${newer} THEN excluded.cwd ELSE cwd END,
      transcript_path = CASE WHEN ${newer} THEN excluded.transcript_path ELSE transcript_path END,
      last_hook = CASE WHEN ${newer} THEN excluded.last_hook ELSE last_hook END,
      last_seq = CASE WHEN ${newer} THEN excluded.last_seq ELSE last_seq END,
      last_seen_ms = max(last_seen_ms, excluded.last_seen_ms)
  `);
}

/** query の語を探す所。語は空白を含まないので、改行でつなげば 2 つの値にまたがって当たらない */
const SEARCHED = sql`lower(
  coalesce(st.label, '') || char(10) || coalesce(st.task, '') || char(10) || coalesce(st.later_note, '') || char(10) || coalesce(d.first_prompt, '') || char(10) || coalesce(d.last_reply, '')
  || char(10) || s.cwd || char(10) || s.machine || char(10) || s.os_user || char(10) || s.session_id)`;

export type SessionView = "unsorted" | "later" | "running" | "done";

/**
 * どの session もちょうど 1 つに当たる。
 *
 * later は、言った後に続きを頼んでいれば効かない。比べるのは最後に頼んだ時刻で、最後の返答ではない: session の中で
 * 「あとで」を付けさせると、その回の返答は必ず印より後に来る。どちらもそのマシンの時計
 */
const VIEW = sql`CASE
  WHEN l.session_id IS NOT NULL THEN 'running'
  WHEN st.archived = 1 THEN 'done'
  WHEN st.later_at_ms >= coalesce(d.last_prompt_ms, 0) THEN 'later'
  ELSE 'unsorted' END`;

/** ccx.v1.AgentKind の値を全部。session_digest の鍵は agent を含むので、名指ししないと索引を session_id まで使えない。
 * 種類は id から決まる (digest.ts の agentKindOf) ので、1 つの session に当たる行は 1 つ。その決め方を変えるときは、目印を消して
 * 写しを作り直す。残った古い種類の行があると、同じ session が 2 度並ぶ */
const AGENT_KINDS = sql.raw(Object.values(AgentKind).filter((v) => typeof v === "number").join(", "));

/**
 * ListSessions の FROM と WHERE。一覧と件数で同じものを使う。
 *
 * session は session_summary (ingest が events と同じトランザクションで更新する写し) から読む (#307)。宣言状態
 * (session_state)、会話の抜き書き (session_digest)、動いている一覧 (agent_running) は、載った session の属性として
 * 横に付ける。印だけ届いて hook が 1 件も無い session は一覧に出ない — center が一覧するのは hook が観測した session で、
 * 印はその属性 (ccx-agent が配線されていないマシンの印は届いても見えない)。
 *
 * 絞り込みを全部 SQL で済ませるのは、LIMIT を効かせるため (#270)。JS で絞ると、全 session を読んでからでないと切れない。
 */
function sessionsFrom(f: ListSessionsFilter): { live: SQL; from: SQL; where: SQL } {
  const freshSince = (f.nowMs ?? Date.now()) - RUNNING_FRESH_MS;
  // DISTINCT は、同じ id を 2 度載せた一覧で行が増えないように
  const live = sql`live AS MATERIALIZED (
    SELECT DISTINCT a.machine, a.os_user, j.value AS session_id
    FROM agent_running a, json_each(a.session_ids) j WHERE a.received_at_ms >= ${freshSince}
  )`;
  const from = sql`
    FROM session_summary s
    LEFT JOIN session_state st ON st.machine = s.machine AND st.os_user = s.os_user AND st.session_id = s.session_id
    LEFT JOIN session_digest d ON d.machine = s.machine AND d.os_user = s.os_user AND d.agent IN (${AGENT_KINDS}) AND d.session_id = s.session_id
    LEFT JOIN agent_running a ON a.machine = s.machine AND a.os_user = s.os_user AND a.received_at_ms >= ${freshSince}
    LEFT JOIN live l ON l.machine = s.machine AND l.os_user = s.os_user AND l.session_id = s.session_id`;

  const where: SQL[] = [sql`1`];
  if (f.machine) where.push(sql`s.machine = ${f.machine}`);
  if (f.user) where.push(sql`s.os_user = ${f.user}`);
  if (f.sessionId) where.push(sql`s.session_id = ${f.sessionId}`);
  if (f.view) where.push(sql`${VIEW} = ${f.view}`);
  if (f.activeOnly) where.push(sql`s.ended_at_ms IS NULL`);
  if (f.stoppedOnly) {
    where.push(sql`l.session_id IS NULL AND coalesce(st.archived, 0) = 0`);
    if (!f.includeUnknown) where.push(sql`a.machine IS NOT NULL`);
  }
  for (const word of (f.query ?? "").split(/\s+/)) if (word !== "") where.push(sql`instr(${SEARCHED}, lower(${word})) > 0`);
  return { live, from, where: sql.join(where, sql` AND `) };
}

/**
 * last_seen の新しい順に limit 件。liveness は (machine, user) の最新の一覧だけで決める。一覧が無いか古ければ unknown で、
 * 止まったとは言わない
 */
export function listSessions(db: Db, f: ListSessionsFilter): SessionRow[] {
  const { live, from, where } = sessionsFrom(f);
  const c = f.after;
  // 1 つめの条件で索引の範囲が決まり、2 つめは同じ時刻の中の続き
  const after = c
    ? sql`AND s.last_seen_ms <= ${c.lastSeenMs} AND (s.last_seen_ms < ${c.lastSeenMs} OR (s.machine, s.os_user, s.session_id) > (${c.machine}, ${c.user}, ${c.sessionId}))`
    : sql``;
  const rows = db.all<{
    machine: string;
    os_user: string;
    session_id: string;
    first_seen_ms: number;
    last_seen_ms: number;
    ended_at_ms: number | null;
    cwd: string;
    transcript_path: string;
    last_hook: string;
    event_count: number;
    liveness: SessionRow["liveness"];
    archived: number | null;
    label: string;
    task: string;
    role: string;
    metadata: string;
    later_at_ms: number | null;
    later_note: string;
    view: SessionView;
    turns: number | null;
    first_prompt: string;
    last_reply: string;
    last_talked_ms: number;
  }>(sql`
    WITH ${live}
    SELECT s.machine, s.os_user, s.session_id, s.first_seen_ms, s.last_seen_ms, s.ended_at_ms, s.cwd, s.transcript_path, s.last_hook, s.event_count,
           CASE WHEN a.machine IS NULL THEN 'unknown' WHEN l.session_id IS NULL THEN 'stopped' ELSE 'running' END AS liveness,
           st.archived, st.label, st.task, st.role, st.metadata, st.later_at_ms, st.later_note, ${VIEW} AS view,
           d.turns, d.first_prompt, d.last_reply, d.last_talked_ms
    ${from}
    WHERE ${where} ${after}
    ORDER BY s.last_seen_ms DESC, s.machine, s.os_user, s.session_id
    LIMIT ${f.limit}
  `);
  return rows.map((r) => ({
    machine: r.machine,
    user: r.os_user,
    sessionId: r.session_id,
    firstSeenMs: r.first_seen_ms,
    lastSeenMs: r.last_seen_ms,
    endedAtMs: r.ended_at_ms,
    cwd: r.cwd,
    transcriptPath: r.transcript_path,
    lastHook: r.last_hook,
    eventCount: r.event_count,
    state: r.archived === null ? null : { archived: r.archived === 1, label: r.label, task: r.task, role: r.role, metadata: JSON.parse(r.metadata) as Record<string, string>, later: r.later_at_ms === null ? null : { atMs: r.later_at_ms, note: r.later_note } },
    liveness: r.liveness,
    view: r.view,
    digest: r.turns === null ? null : { firstPrompt: r.first_prompt, lastReply: r.last_reply, turns: r.turns, lastTalkedMs: r.last_talked_ms },
  }));
}

/** 条件に合う session の数。limit と after は見ない */
export function countSessions(db: Db, f: ListSessionsFilter): number {
  const { live, from, where } = sessionsFrom(f);
  return db.all<{ n: number }>(sql`WITH ${live} SELECT count(*) AS n ${from} WHERE ${where}`)[0]!.n;
}

export type ListEventsFilter = {
  machine?: string;
  user?: string;
  sessionId?: string;
  hookEventName?: string;
  sinceMs?: number;
  untilMs?: number;
  includePayload: boolean;
  limit: number;
};

/**
 * SELECT を組み立てるところだけを切り出してある。payload を要求されていないときに
 * 列そのものを SELECT していないことは、返り値からは確かめられない (どちらでも
 * payload は null になる)。組み立てた SQL を見るしかないので、そこに触れる口を
 * 開けておく。
 */
export function listEventsQuery(db: Db, f: ListEventsFilter) {
  const where: SQL[] = [];
  if (f.machine) where.push(eq(events.machine, f.machine));
  if (f.user) where.push(eq(events.user, f.user));
  if (f.sessionId) where.push(eq(events.sessionId, f.sessionId));
  if (f.hookEventName) where.push(eq(events.hookEventName, f.hookEventName));
  // since は含み、until は含まない (fleet.proto)。境界の event が両方の窓に
  // 出るのを避ける。
  if (f.sinceMs !== undefined) where.push(gte(events.receivedAtMs, f.sinceMs));
  if (f.untilMs !== undefined) where.push(lt(events.receivedAtMs, f.untilMs));

  // payload を要求されていないなら、列そのものを SELECT しない。select() を引数
  // 無しで呼ぶと SELECT * になり、SQLite は捨てるだけの BLOB を全行ぶん読む。
  // limit 1000 x 数十 KB で、返さない値のために数十 MB を読むことになる。
  const columns = {
    eventId: events.eventId,
    machine: events.machine,
    user: events.user,
    seq: events.seq,
    receivedAtMs: events.receivedAtMs,
    producer: events.producer,
    parsed: events.parsed,
    sessionId: events.sessionId,
    hookEventName: events.hookEventName,
    cwd: events.cwd,
    transcriptPath: events.transcriptPath,
  };

  return db
    .select(f.includePayload ? { ...columns, payload: events.payload } : columns)
    .from(events)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(events.receivedAtMs), desc(events.seq))
    .limit(f.limit);
}

export function listEvents(db: Db, f: ListEventsFilter): StoredEvent[] {
  return listEventsQuery(db, f).all().map((r) => ({
    eventId: r.eventId,
    machine: r.machine,
    user: r.user,
    seq: r.seq,
    receivedAtMs: r.receivedAtMs,
    producer: r.producer,
    parsed: r.parsed,
    sessionId: r.sessionId,
    hookEventName: r.hookEventName,
    cwd: r.cwd,
    transcriptPath: r.transcriptPath,
    // 既定で載せないのは PostToolUse の payload が数十 KB になるため
    // (fleet.proto)。一覧が読めなくなる。
    payload: "payload" in r && r.payload ? new Uint8Array(r.payload as Buffer) : null,
  }));
}
