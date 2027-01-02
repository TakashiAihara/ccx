/**
 * `ccx session mark --machine` の別マシン側 (docs/design/session-state.md「Marking a session on another machine」)。
 *
 * center に依頼を置く。そのマシンの ccx-agent が取りに行って手元の `ccx session mark` を走らせる。マシンが止まって
 * いれば依頼は center に残って待つので、ここでは少しだけ待ち、まだなら「待っている」と言って終わる (失敗ではない)
 */

import { MarkOutcome, SessionMark, type MarkRequest } from "@ccx/proto/ccx/v1/mark_pb.ts";

import type { SessionKeyLike } from "./resume-remote.ts";
import { sleep } from "./resume.ts";

/** center との話し方。MarkService の client をそのまま渡せる */
export type MarkCenter = {
  requestMark(arg: { key: SessionKeyLike; mark: SessionMark; off: boolean; note: string }): Promise<{ request?: MarkRequest }>;
  listMarkRequests(arg: SessionKeyLike): Promise<{ requests: MarkRequest[] }>;
};

/** agent が取りに来る間隔 (5 秒) と、付けて返すまでを待てる長さ */
const WAIT_MS = 10_000;

/** 依頼を置き、終わるか waitMs が過ぎるまで読んで、最後に見た依頼を返す */
export async function markRemote(o: {
  center: MarkCenter;
  key: SessionKeyLike;
  mark: SessionMark;
  off: boolean;
  note: string;
  waitMs?: number;
  pollMs?: number;
}): Promise<MarkRequest> {
  const placed = (await o.center.requestMark({ key: o.key, mark: o.mark, off: o.off, note: o.note })).request;
  if (!placed) throw new Error("the center did not return the mark request it was asked to keep");
  let latest = placed;
  const deadline = Date.now() + (o.waitMs ?? WAIT_MS);
  while (!latest.finishedAt && Date.now() < deadline) {
    await sleep(o.pollMs ?? 500);
    // 依頼はもう center にある。読み直しの失敗は、付いたかをまだ知らないというだけなので、次で読む
    const { requests } = await o.center.listMarkRequests(o.key).catch(() => ({ requests: [] as MarkRequest[] }));
    latest = requests.find((r) => r.id === placed.id) ?? latest;
  }
  return latest;
}

/** 1 件の結果を人に言う 1 行と、失敗かどうか */
export function tellMark(r: MarkRequest): { line: string; failed: boolean } {
  const where = `${r.key?.sessionId} on ${r.key?.machine}`;
  const what = `${r.mark === SessionMark.LATER ? "later" : "archived"} ${r.off ? "off" : "on"}`;
  if (!r.finishedAt && r.claimedAt) return { line: `${what}  ${where}: that machine's ccx-agent has taken it and has not answered yet`, failed: false };
  if (!r.finishedAt) return { line: `${what}  ${where}: waiting on the center until that machine's ccx-agent takes it`, failed: false };
  if (r.outcome === MarkOutcome.DONE) return { line: `${what}  ${where}`, failed: false };
  return { line: `(${where}: not written: ${r.detail})`, failed: true };
}
