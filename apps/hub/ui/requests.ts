import { timestampMs, type Timestamp } from "@bufbuild/protobuf/wkt";
import { AgentKind, Liveness, type Session } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { MarkOutcome, type MarkRequest } from "@ccx/proto/ccx/v1/mark_pb.ts";
import { ResumeOutcome, type ResumeRequest } from "@ccx/proto/ccx/v1/resume_pb.ts";

import { idOf } from "./format.ts";

/** 1 つの session への依頼のうち、いちばん新しいもの */
export type Latest = {
  open?: ResumeRequest;
  mark?: MarkRequest;
  /** 前に付いた印がある。mark がそれを外す依頼なら、session は待っている間も失敗した後も、見ている一覧に居ない */
  wasSet?: boolean;
};

const ms = (t: Timestamp | undefined): number => (t ? timestampMs(t) : 0);

export function latestById(opens: ResumeRequest[], marks: MarkRequest[]): Map<string, Latest> {
  const out = new Map<string, Latest>();
  const at = (id: string) => out.get(id) ?? out.set(id, {}).get(id)!;
  for (const r of opens) {
    const l = at(idOf(r.key));
    if (!l.open || ms(r.requestedAt) > ms(l.open.requestedAt)) l.open = r;
  }
  for (const m of marks) {
    const l = at(idOf(m.key));
    if (m.outcome === MarkOutcome.DONE && !m.off) l.wasSet = true;
    if (!l.mark || ms(m.requestedAt) > ms(l.mark.requestedAt)) l.mark = m;
  }
  return out;
}

export const openPending = (r: ResumeRequest): boolean => !r.finishedAt && !r.expired;

function openNote(r: ResumeRequest): string {
  if (r.finishedAt) {
    if (r.outcome === ResumeOutcome.OPENED) return `開きました: ${r.detail}`;
    if (r.outcome === ResumeOutcome.FAILED) return `開けませんでした (exit ${r.exitCode}): ${r.detail}`;
    return `終わりましたが、開いたかは分かりません: ${r.detail}`;
  }
  if (r.expired)
    return r.claimedAt ? "時間切れです。ccx-agent が受け取った後の返事が無く、開いたかは分かりません" : "時間切れです。受け取る ccx-agent が居なかったので、開きません";
  return r.claimedAt ? "開いています…" : `${r.key?.machine} の ccx-agent を待っています…`;
}

function markNote(m: MarkRequest): string {
  if (!m.finishedAt) return `${m.off ? "未整理に戻す" : "終わりにする"}依頼${m.claimedAt ? `を、${m.key?.machine} の ccx-agent が受け取りました。結果を待っています` : `が、${m.key?.machine} の ccx-agent を待っています`}`;
  if (m.outcome === MarkOutcome.FAILED) return `${m.off ? "未整理に戻せませんでした" : "終わりにできませんでした"}: ${m.detail}`;
  return m.off ? "未整理に戻しました" : "終わりにしました";
}

/** 開けない理由。開けるなら空 */
export function cannotOpen(s: Session): string {
  if (s.key?.agent === AgentKind.DEVIN) return "Devin のセッションは、動いているかの確認も、開くこともまだできません";
  if (s.key?.agent !== AgentKind.CLAUDE_CODE) return "id がどのエージェントのものか分からないので開けません";
  if (s.liveness === Liveness.UNSPECIFIED) return `${s.key.machine} から 5 分以上知らせが無く、動いているか分からないので開けません`;
  return "";
}

export type Standing = {
  note: string;
  canOpen: boolean;
  /** 印のボタン。off は、押したときに頼む向き */
  mark: { label: string; off: boolean };
};

/** 行と詳細に出す依頼の具合と、いま押せるボタン */
export function standingOf(s: Session, latest: Latest | undefined): Standing {
  // 最後に動く前の依頼は、前に止まっていたときのもの。いまの session については何も言わない
  const current = <R extends { requestedAt?: Timestamp }>(r: R | undefined) => (r && ms(r.requestedAt) >= ms(s.lastSeen) ? r : undefined);
  const open = current(latest?.open);
  const mark = current(latest?.mark);
  const refusal = cannotOpen(s);
  const archived = Boolean(s.state?.archived);
  // 待っている依頼があれば、それが通った後の姿から見て反対を頼めるようにする。マシンが何日も居ないことがある
  const willBeDone = mark && !mark.finishedAt ? !mark.off : archived;
  // 効いた印は、一覧の分け方がもう語っている
  const spoken = mark && mark.outcome !== MarkOutcome.DONE ? mark : undefined;
  const markLast = spoken && !(open && ms(open.requestedAt) > ms(spoken.requestedAt));
  // 待っている依頼の具合が先。終わった依頼の結果は、いま開けない理由があるならそちらに譲る
  const opening = open && openPending(open);
  return {
    note: markLast ? markNote(spoken) : opening ? openNote(open) : refusal || (open ? openNote(open) : ""),
    canOpen: refusal === "" && !archived && !opening,
    mark: { off: willBeDone, label: !willBeDone ? "終わり" : archived ? "未整理に戻す" : "取り消す" },
  };
}

export type Recent = { id: string; note: string; undo?: MarkRequest; key: NonNullable<MarkRequest["key"]> };

/** 一覧から消えた session への、この 10 分の操作。新しい順 */
const RECENT_MS = 10 * 60_000;
export function recentOf(latest: Map<string, Latest>, now: number): Recent[] {
  const out: (Recent & { at: number })[] = [];
  for (const { open, mark, wasSet } of latest.values()) {
    const at = ms(mark?.finishedAt ?? mark?.requestedAt);
    // 戻す依頼は、届くまでと失敗したときもここに残す。session は見ている一覧に居ないので、他に出る所が無い
    if (mark?.key && now - at < RECENT_MS && (mark.outcome === MarkOutcome.DONE || (mark.off && wasSet)))
      out.push({ id: mark.id, key: mark.key, note: markNote(mark), undo: mark.off === (mark.outcome === MarkOutcome.FAILED) ? mark : undefined, at });
    if (open?.key && open.outcome === ResumeOutcome.OPENED && now - ms(open.finishedAt) < RECENT_MS)
      out.push({ id: open.id, key: open.key, note: openNote(open), at: ms(open.finishedAt) });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 5);
}
