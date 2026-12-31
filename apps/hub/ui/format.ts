import { timestampMs, type Timestamp } from "@bufbuild/protobuf/wkt";
import { AgentKind, type Ending, type Session, type SessionKey } from "@ccx/proto/ccx/v1/fleet_pb.ts";

export function ago(t: Timestamp | undefined, now: number): string {
  if (!t) return "";
  const min = Math.floor((now - timestampMs(t)) / 60_000);
  if (min < 1) return "たった今";
  if (min < 60) return `${min} 分前`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} 時間前`;
  return `${Math.floor(min / 60 / 24)} 日前`;
}

const CLOCK = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
export const clock = (t: Timestamp | undefined): string => (t ? CLOCK.format(timestampMs(t)) : "");

/** center は依頼の id を小文字にして持つ。一覧の id は届いたまま */
export const idOf = (k: SessionKey | undefined): string => (k ? JSON.stringify([k.machine, k.user, k.sessionId.toLowerCase()]) : "");

/** 呼び名が無い session は、最初に頼んだことで呼ぶ */
export const nameOf = (s: Session): string => s.state?.label || s.digest?.firstPrompt || "会話が届いていないセッション";

export const agentOf = (k: SessionKey | undefined): string => {
  if (k?.agent === AgentKind.CLAUDE_CODE) return "Claude Code";
  if (k?.agent === AgentKind.DEVIN) return "Devin";
  return "種類の分からないエージェント";
};

/** ccx の repodir (~/.ccx/<host>/<owner>/<repo>/<id>) は repo の名前で、それ以外は home を ~ にして見せる */
export function placeOf(cwd: string): string {
  const repo = /\/\.ccx\/[^/]+\/([^/]+\/[^/]+)\/[^/]+/.exec(cwd);
  return repo ? repo[1]! : cwd.replace(/^\/(home|Users)\/[^/]+(?=\/|$)/, "~");
}

const NO_REASON = "閉じた (理由の記録なし)";
/** SessionEnd の hook の reason (Claude Code の文書にある値)。知らない値はそのまま見せる */
const REASONS = new Map(Object.entries({
  prompt_input_exit: "入力待ちの画面で閉じた",
  logout: "ログアウトした",
  clear: "/clear で新しい会話に移った",
  resume: "別の会話に切り替えた",
  other: NO_REASON,
}));

export function endingOf(e: Ending | undefined): string {
  if (e?.reaped) return "使われないまま時間が過ぎ、ccx-agent が止めた";
  if (e?.reason) return REASONS.get(e.reason) ?? e.reason;
  if (e?.at) return NO_REASON;
  return "終わりの知らせが届いていない";
}
