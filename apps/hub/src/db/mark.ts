import { sql, type SQL } from "drizzle-orm";

import type { Db } from "./open.ts";

/**
 * events から作る写し (session_summary / session_digest / session_state) が、events のどこまでを写したかの目印。
 * 写しごとに分けるのは、その写しを知らない版の center が書いた行を見つけるため。その版は、知っている写しの目印だけを
 * 末尾まで進める。どれも `id = 1` の 1 行だけを持つ
 */
export type Mark = "session_summary_mark" | "session_digest_mark" | "session_state_mark";

const END: SQL = sql`(SELECT coalesce(max(rowid), 0) FROM events)`;

/** 目印の位置 (events の rowid)。行が無ければ null で、写しを初めから作る */
export function readMark(tx: Pick<Db, "all">, mark: Mark): number | null {
  return tx.all<{ n: number }>(sql`SELECT last_event_rowid AS n FROM ${sql.identifier(mark)} WHERE id = 1`)[0]?.n ?? null;
}

/** 目印が events の末尾に居るか。居ないなら、目印の後に他の版の center が書いた行がある (store.ts の ingest) */
export function isAtEnd(tx: Pick<Db, "all">, mark: Mark): boolean {
  return tx.all<{ ok: number }>(sql`SELECT (SELECT last_event_rowid FROM ${sql.identifier(mark)} WHERE id = 1) = ${END} AS ok`)[0]?.ok === 1;
}

/** 目印を events の末尾へ進める。rowid の最大は索引 1 回で引ける */
export function moveToEnd(tx: Pick<Db, "run">, mark: Mark): void {
  tx.run(sql`
    INSERT INTO ${sql.identifier(mark)} (id, last_event_rowid) VALUES (1, ${END})
    ON CONFLICT (id) DO UPDATE SET last_event_rowid = excluded.last_event_rowid
  `);
}
