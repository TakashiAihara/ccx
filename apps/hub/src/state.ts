import type { Database } from "bun:sqlite";
import { sql } from "drizzle-orm";

import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import type { Db } from "./db/open.ts";

export type SessionState = {
  archived: boolean;
  label: string;
  task: string;
  role: string;
  /** 利用者の key/value。center は意味を持たずに運ぶ (#165)。core の META_KEY に合わない key と string でない値は落とす */
  metadata: Record<string, string>;
  /** 「あとで」。言われていなければ null */
  later: { atMs: number; note: string } | null;
};

/**
 * packages/core/src/session-state.ts の META_KEY と同じ (hub は core に依存しない)。events には
 * 届いた payload のまま残る。落とすのは写すとき: 形の崩れた key を ListSessions で返さない
 */
const META_KEY = /^[a-z0-9_][a-z0-9_.-]{0,127}$/;
/** packages/core/src/session-state.ts の ROLE と同じ。合わない role は「無い」として持つ */
const ROLE = /^[^\p{Cc}\u2028\u2029]*$/u;
/** 同じく LATER_NOTE_MAX と、later の note の規則 */
export const isNote = (v: unknown): v is string => typeof v === "string" && ROLE.test(v) && v.length <= 500;

function parseLater(v: unknown): SessionState["later"] {
  const { at, note } = (v && typeof v === "object" ? v : {}) as { at?: unknown; note?: unknown };
  const atMs = typeof at === "string" ? Date.parse(at) : Number.NaN;
  return Number.isNaN(atMs) ? null : { atMs, note: isNote(note) ? note : "" };
}

/** 読めない payload は null。rev が無いか有限の数でなければ 0 (1e400 は Infinity と読め、保存すると以後の印が全部負ける) */
function parseState(payload: Uint8Array): { state: SessionState; rev: number } | null {
  try {
    const o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as { state?: Record<string, unknown>; rev?: unknown };
    const s = o?.state;
    if (!s || typeof s !== "object" || Array.isArray(s)) return null;
    return {
      rev: typeof o.rev === "number" && Number.isFinite(o.rev) ? o.rev : 0,
      state: {
        archived: s.archived === true,
        label: typeof s.label === "string" ? s.label : "",
        task: typeof s.task === "string" ? s.task : "",
        role: typeof s.role === "string" && ROLE.test(s.role) ? s.role : "",
        metadata:
          s.metadata && typeof s.metadata === "object" && !Array.isArray(s.metadata)
            ? Object.fromEntries(Object.entries(s.metadata).filter(([k, v]) => META_KEY.test(k) && typeof v === "string") as [string, string][])
            : {},
        later: parseLater(s.later),
      },
    };
  } catch {
    return null;
  }
}

/**
 * 宣言状態の event 1 件を session_state (session ごとに最新の 1 行) に写す (#270)。
 *
 * - 読めない payload は無いものとして扱う。前の読める 1 件が残る (読めない event を墓標にしない)
 * - 「最新」は送り手が付けた `rev` (その machine の CLI が送る直前の時刻 ms)。1 つの
 *   (machine, user, session) の中では同じ時計なので比べられる。到着順だけで決めると、
 *   先に書いて遅れて届いた古い写しが後から勝つ。rev が同じ (同じ ms) か無い (rev を
 *   送らない版) ときだけ、後から届いた方を取る
 */
export function putState(tx: Pick<Db, "run">, e: { machine: string; user: string; sessionId: string; payload: Uint8Array }): void {
  const p = parseState(e.payload);
  if (!p) return;
  tx.run(sql`
    INSERT INTO session_state (machine, os_user, session_id, rev, archived, label, task, role, metadata, later_at_ms, later_note)
    VALUES (${e.machine}, ${e.user}, ${e.sessionId}, ${p.rev}, ${p.state.archived ? 1 : 0}, ${p.state.label}, ${p.state.task}, ${p.state.role}, ${JSON.stringify(p.state.metadata)}, ${p.state.later?.atMs ?? null}, ${p.state.later?.note ?? ""})
    ON CONFLICT (machine, os_user, session_id) DO UPDATE SET
      rev = excluded.rev, archived = excluded.archived, label = excluded.label, task = excluded.task, role = excluded.role, metadata = excluded.metadata,
      later_at_ms = excluded.later_at_ms, later_note = excluded.later_note
    WHERE excluded.rev >= rev
  `);
}

/**
 * rowid が after より後の宣言状態を、届いた順に写す。null なら今ある写しを捨てて初めから。同じ event を 2 度写しても結果は変わらないので、
 * 目印より後に自分で写した分が混ざっていてもよい
 */
export function catchUpSessionState(sqlite: Database, tx: Pick<Db, "run">, after: number | null): void {
  if (after === null) tx.run(sql`DELETE FROM session_state`);
  const rows = sqlite
    .prepare(`SELECT machine, os_user, session_id, payload FROM events WHERE producer = ${Producer.CCX_SESSION_STATE} AND session_id != '' AND rowid > ? ORDER BY rowid`)
    .iterate(after ?? 0) as Iterable<{ machine: string; os_user: string; session_id: string; payload: Uint8Array }>;
  for (const r of rows) putState(tx, { machine: r.machine, user: r.os_user, sessionId: r.session_id, payload: r.payload });
}
