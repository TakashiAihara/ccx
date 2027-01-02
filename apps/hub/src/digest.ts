import type { Database } from "bun:sqlite";
import { sql } from "drizzle-orm";

import { AgentKind } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import type { Db, SessionKey } from "./db/open.ts";
import { derive } from "./derive.ts";

/**
 * session ごとの会話の抜き書き (session_digest)。一覧で「これは何だったか」を思い出すためのもの。
 *
 * session_summary と同じく events が正で、これは写し。ingest が events と同じトランザクションで足し、
 * 目印 (session_digest_mark) が無ければ起動時に events から作る (db/open.ts)。抜き出し方を直したときは
 * 目印の行を消して起動し直す。
 */
export type SessionDigest = {
  /** 最初に頼んだこと。頭の EXCERPT_CHARS 文字まで */
  firstPrompt: string;
  /** 最後の返答。同上 */
  lastReply: string;
  turns: number;
  lastTalkedMs: number;
};

/** 一覧の 1 行に出す分。500 行 × 2 本を 1 回の応答で返すので、全文は持たない (全文は events にある) */
export const EXCERPT_CHARS = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** packages/core/src/session-state.ts の DEVIN_SESSION_ID と同じ (hub は core に依存しない) */
const DEVIN_SESSION_ID = /^(?!.{129})[a-z]+-[a-z]+$/i;

/**
 * session の agent の種類。hook の event は Producer.CLAUDE_CODE_HOOK でしか届かず、Devin も Claude Code の hook の設定を
 * 読んで同じ経路で送ってくるので、id の形で分ける。UUID を使う別の agent の event を受けるようにするときは、送り手が種類を
 * 名乗る必要がある
 */
export function agentKindOf(sessionId: string): AgentKind {
  if (UUID.test(sessionId)) return AgentKind.CLAUDE_CODE;
  if (DEVIN_SESSION_ID.test(sessionId)) return AgentKind.DEVIN;
  return AgentKind.UNSPECIFIED;
}

type Talk = { kind: "prompt" | "reply"; text: string };

/**
 * event 1 件から会話の片側を取り出す。会話でないものは null。
 *
 * heartbeat の往復 (docs/design/heartbeat.md) は会話に数えない。頼む側は `<channel ...>` の開きタグの属性で、返す側は
 * 返答が「.」だけであることで見分ける。返す側を直前の prompt と組にしないのは、event が時刻順に届くとは限らないため
 */
export function talkOf(e: { hookEventName: string; prompt: string; lastAssistantMessage: string }): Talk | null {
  if (e.hookEventName === "UserPromptSubmit") {
    const text = e.prompt.trim();
    if (text === "" || /^<channel\b[^>]*\skind="heartbeat"/.test(text)) return null;
    return { kind: "prompt", text: excerpt(text) };
  }
  if (e.hookEventName === "Stop") {
    const text = e.lastAssistantMessage.trim();
    if (text === "" || text === ".") return null;
    return { kind: "reply", text: excerpt(text) };
  }
  return null;
}

/** 文字の途中 (サロゲートペア) で切らない */
function excerpt(text: string): string {
  // 長い本文を丸ごと文字の配列にしない。1 文字は UTF-16 で高々 2 単位
  const chars = Array.from(text.slice(0, (EXCERPT_CHARS + 1) * 2));
  return chars.length > EXCERPT_CHARS ? `${chars.slice(0, EXCERPT_CHARS).join("")}…` : text;
}

type HookEvent = {
  machine: string;
  user: string;
  sessionId: string;
  receivedAtMs: number;
  seq: number;
  hookEventName: string;
  prompt: string;
  lastAssistantMessage: string;
};

/**
 * 新しく入った hook の event 1 件を session_digest に足す。届く順は時刻順と限らない (spool の再送) ので、
 * 最初の prompt は (received_at_ms, seq) がより小さいとき、最後の返答はより大きいときだけ置き換える
 */
export function digest(tx: Pick<Db, "run">, e: HookEvent): void {
  const talk = talkOf(e);
  if (!talk) return;
  const key = sql`${e.machine}, ${e.user}, ${agentKindOf(e.sessionId)}, ${e.sessionId}`;
  if (talk.kind === "prompt") {
    const earlier = sql`(first_prompt_ms IS NULL OR (excluded.first_prompt_ms, excluded.first_prompt_seq) < (first_prompt_ms, first_prompt_seq))`;
    tx.run(sql`
      INSERT INTO session_digest (machine, os_user, agent, session_id, turns, first_prompt, first_prompt_ms, first_prompt_seq, last_reply, last_talked_ms)
      VALUES (${key}, 1, ${talk.text}, ${e.receivedAtMs}, ${e.seq}, '', ${e.receivedAtMs})
      ON CONFLICT (machine, os_user, agent, session_id) DO UPDATE SET
        turns = turns + 1,
        first_prompt = CASE WHEN ${earlier} THEN excluded.first_prompt ELSE first_prompt END,
        first_prompt_ms = CASE WHEN ${earlier} THEN excluded.first_prompt_ms ELSE first_prompt_ms END,
        first_prompt_seq = CASE WHEN ${earlier} THEN excluded.first_prompt_seq ELSE first_prompt_seq END,
        last_talked_ms = max(last_talked_ms, excluded.last_talked_ms)
    `);
    return;
  }
  const later = sql`(last_reply_ms IS NULL OR (excluded.last_reply_ms, excluded.last_reply_seq) > (last_reply_ms, last_reply_seq))`;
  tx.run(sql`
    INSERT INTO session_digest (machine, os_user, agent, session_id, turns, first_prompt, last_reply, last_reply_ms, last_reply_seq, last_talked_ms)
    VALUES (${key}, 0, '', ${talk.text}, ${e.receivedAtMs}, ${e.seq}, ${e.receivedAtMs})
    ON CONFLICT (machine, os_user, agent, session_id) DO UPDATE SET
      last_reply = CASE WHEN ${later} THEN excluded.last_reply ELSE last_reply END,
      last_reply_ms = CASE WHEN ${later} THEN excluded.last_reply_ms ELSE last_reply_ms END,
      last_reply_seq = CASE WHEN ${later} THEN excluded.last_reply_seq ELSE last_reply_seq END,
      last_talked_ms = max(last_talked_ms, excluded.last_talked_ms)
  `);
}

/** 目印が events の末尾に居るか。居ないときに進めてはいけない理由は ingest (store.ts) と同じ */
export function isDigestAtTail(tx: Pick<Db, "all">): boolean {
  return tx.all<{ ok: number }>(sql`SELECT (SELECT last_event_rowid FROM session_digest_mark WHERE id = 1) = (SELECT coalesce(max(rowid), 0) FROM events) AS ok`)[0]?.ok === 1;
}

export function markDigested(tx: Pick<Db, "run">): void {
  tx.run(sql`
    INSERT INTO session_digest_mark (id, last_event_rowid) VALUES (1, (SELECT coalesce(max(rowid), 0) FROM events))
    ON CONFLICT (id) DO UPDATE SET last_event_rowid = excluded.last_event_rowid
  `);
}

/**
 * session_digest を events から作り直す。keys を渡せばその session だけ、省けば全部。
 *
 * 会話の 2 種類の hook だけを索引 (events_hook_idx / events_session_idx) で引き、payload は 1 件ずつ読んで捨てる。
 * 全部を作るのはこの表を足した版を初めて起動したときで、その間 center は応答しない
 */
export function buildSessionDigest(sqlite: Database, tx: Pick<Db, "run">, keys?: SessionKey[]): void {
  if (keys?.length === 0) return;
  const only = keys ? `AND (machine, os_user, session_id) IN (VALUES ${keys.map(() => "(?, ?, ?)").join(", ")})` : "";
  // 単項の + は hook の索引を選ばせないため。keys があるときにそちらを使うと、数件の session のために全部の会話の event を読む
  const hook = keys ? "+hook_event_name" : "hook_event_name";
  const args = (keys ?? []).flatMap((k) => [k.machine, k.os_user, k.session_id]);
  sqlite.prepare(`DELETE FROM session_digest WHERE 1 ${only}`).run(...args);
  const rows = sqlite
    .prepare(
      `SELECT machine, os_user, seq, received_at_ms, payload FROM events
       WHERE ${hook} IN ('UserPromptSubmit', 'Stop') AND producer = ${Producer.CLAUDE_CODE_HOOK} AND session_id != '' ${only}`,
    )
    .iterate(...args) as Iterable<{ machine: string; os_user: string; seq: number; received_at_ms: number; payload: Uint8Array }>;
  for (const r of rows) {
    const d = derive(r.payload);
    // 派生列でなく payload から読み直した id を使うので、読めない payload はここで落ちる
    if (d.sessionId !== "") digest(tx, { ...d, machine: r.machine, user: r.os_user, seq: r.seq, receivedAtMs: r.received_at_ms });
  }
}

/** 渡した session と同じ順で返す。抜き書きの無い session は null */
export function readDigests(db: Db, sessions: { machine: string; user: string; sessionId: string }[]): (SessionDigest | null)[] {
  const find = db.$client.query<{ first_prompt: string; last_reply: string; turns: number; last_talked_ms: number }, [string, string, number, string]>(
    "SELECT first_prompt, last_reply, turns, last_talked_ms FROM session_digest WHERE machine = ? AND os_user = ? AND agent = ? AND session_id = ?",
  );
  return sessions.map((s) => {
    const r = find.get(s.machine, s.user, agentKindOf(s.sessionId), s.sessionId);
    return r ? { firstPrompt: r.first_prompt, lastReply: r.last_reply, turns: r.turns, lastTalkedMs: r.last_talked_ms } : null;
  });
}
