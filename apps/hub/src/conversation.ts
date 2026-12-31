import type { Database } from "bun:sqlite";

import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import { TOLD } from "./db/schema.ts";
import { derive } from "./derive.ts";
import { excerpt, talkOf } from "./digest.ts";

/** fleet.proto の Turn と Ending。1 つの session の event から、会話と止まり方を読む */
export type Turn = { asked: string; askedAtMs: number | null; answer: string; answeredAtMs: number | null };
export type Ending = { reason: string; reaped: boolean; atMs: number | null };

/** 1 つの本文の上限。貼られたログのような長いものを画面へ丸ごと送らない */
const TEXT_CHARS = 20_000;
/** 回収の signal から SessionEnd の hook までにかかりうる時間。これより離れた 2 つは別の停止 */
const SAME_STOP_MS = 60_000;

type Reply = { text: string; atMs: number };
const unasked = (r: Reply): Turn => ({ asked: "", askedAtMs: null, answer: excerpt(r.text, TEXT_CHARS), answeredAtMs: r.atMs });

/**
 * 新しいほうから limit 往復と、その後の止まり方。往復は古い順に返す。
 *
 * 新しい順に 1 行ずつ読んで、limit 往復がそろった所で止める。止まり方は、最後の往復より後の、いちばん新しい停止だけを見る:
 * 前に閉じて開き直した session では、前の終わり方は今の止まり方ではない
 */
export function readConversation(sqlite: Database, key: { machine: string; user: string; sessionId: string }, limit: number): { turns: Turn[]; ending: Ending } {
  const rows = sqlite
    .prepare(`SELECT producer, received_at_ms, payload FROM events WHERE machine = ? AND os_user = ? AND session_id = ? AND ${TOLD} ORDER BY received_at_ms DESC, seq DESC`)
    .iterate(key.machine, key.user, key.sessionId) as Iterable<{ producer: number; received_at_ms: number; payload: Uint8Array }>;

  const turns: Turn[] = [];
  const ending: Ending = { reason: "", reaped: false, atMs: null };
  // まだ頼んだほうに出会っていない返答。同じ往復の中では、先に出会ったもの (新しいほう) が最後の返答
  let reply: Reply | null = null;
  // 止まり方を読み終えたか。会話か SessionStart (開き直したときも来る) より古いものは、前に止まったときのもの。その間に
  // ある SessionEnd と回収の記録は同じ停止のことで、順は決まっていない: 回収は signal を送ってすぐ記録され、SessionEnd の
  // hook はその後に走る。SessionStart が届いていないこともあるので、2 つめの SessionEnd と、離れた時刻でも区切る
  let stopped = false;
  let ended = false;
  for (const r of rows) {
    const d = derive(r.payload);
    const reaped = r.producer === Producer.CCX_AGENT_REAPED;
    if (reaped || d.hookEventName === "SessionEnd") {
      if ((!reaped && ended) || (ending.atMs !== null && ending.atMs - r.received_at_ms > SAME_STOP_MS)) stopped = true;
      if (stopped) continue;
      if (reaped) ending.reaped = true;
      else {
        ending.reason = excerpt(d.reason);
        ended = true;
      }
      ending.atMs ??= r.received_at_ms;
      continue;
    }
    if (d.hookEventName === "SessionStart") {
      // 会話の圧縮でも来る。続いている往復の途中のことが多く、開き直しではない
      if (d.source === "compact") continue;
      stopped = true;
      // 開き直した後の返答を、開き直す前に頼んだことの答えにしない。頼んだほうは届いていない
      if (reply) {
        turns.push(unasked(reply));
        reply = null;
        if (turns.length === limit) break;
      }
      continue;
    }
    const talk = talkOf(d);
    if (!talk) continue;
    stopped = true;
    if (talk.kind === "reply") {
      reply ??= { text: talk.text, atMs: r.received_at_ms };
      continue;
    }
    turns.push({ asked: excerpt(talk.text, TEXT_CHARS), askedAtMs: r.received_at_ms, answer: reply ? excerpt(reply.text, TEXT_CHARS) : "", answeredAtMs: reply?.atMs ?? null });
    reply = null;
    if (turns.length === limit) break;
  }
  if (reply && turns.length < limit) turns.push(unasked(reply));
  return { turns: turns.reverse(), ending };
}
