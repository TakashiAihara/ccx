import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";

import { AgentKind } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { MarkOutcome, MarkService, SessionMark, type MarkRequest } from "@ccx/proto/ccx/v1/mark_pb.ts";

import type { Db } from "./db/open.ts";
import { markRequests } from "./db/schema.ts";
import { agentKindOf } from "./digest.ts";
import { capDetail, wakeAgent } from "./resume.ts";
import { isNote } from "./state.ts";

/**
 * mark.proto の実装 (docs/design/session-state.md「Marking a session on another machine」)。人が置いた印の依頼を、その
 * session のあるマシンの ccx-agent が取りに来て `ccx session mark` で付け、結果を返す。
 *
 * resume.ts と違って依頼に期限が無い: 印は何度付けても同じで、遅れて付いても困らない (その間に使われた session には、
 * マシンの側の ccx が付けない)。
 */

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

/**
 * 取られた依頼を「実行中」とみなす時間。agent 側の最も長い道筋は、Claim の応答 (30 秒の上限) + 実行 (30 秒で打ち切り、
 * 出力を 5 秒待つ、mark.go) + Finish (30 秒の上限を 3 回と、その間の 2 秒ずつ) で 160 秒を切る
 */
export const MARK_LEASE_MS = 180_000;

type Row = typeof markRequests.$inferSelect;

const running = (r: Row, nowMs: number) => r.claimedAtMs !== null && nowMs < r.claimedAtMs + MARK_LEASE_MS;

const invalid = (why: string): ConnectError => new ConnectError(why, Code.InvalidArgument);

function toRequest(r: Row): MarkRequest {
  return {
    $typeName: "ccx.v1.MarkRequest",
    id: r.id,
    key: { $typeName: "ccx.v1.SessionKey", machine: r.machine, user: r.user, sessionId: r.sessionId, agent: agentKindOf(r.sessionId) },
    mark: r.mark as SessionMark,
    off: r.off,
    requestedAt: timestampFromMs(r.requestedAtMs),
    claimedAt: r.claimedAtMs === null ? undefined : timestampFromMs(r.claimedAtMs),
    finishedAt: r.finishedAtMs === null ? undefined : timestampFromMs(r.finishedAtMs),
    outcome: r.outcome as MarkOutcome,
    detail: r.detail,
    claimToken: r.claimToken,
    note: r.note,
  };
}

/** 終わっていない依頼を、置かれた順に */
function unfinished(tx: Pick<Db, "select">, machine: string, user: string, ...more: SQL[]): Row[] {
  return tx
    .select()
    .from(markRequests)
    .where(and(eq(markRequests.machine, machine), eq(markRequests.user, user), isNull(markRequests.finishedAtMs), ...more))
    .orderBy(markRequests.requestedAtMs, sql`rowid`)
    .all();
}

export function markImpl(db: Db, now: () => number, agentToken?: string): ServiceImpl<typeof MarkService> {
  return {
    requestMark(req) {
      const key = req.key;
      if (!key?.machine || !key.user) throw invalid("key.machine and key.user are required");
      const sessionId = key.sessionId.toLowerCase();
      if (agentKindOf(sessionId) === AgentKind.UNSPECIFIED) throw invalid(`key.session_id is not a session id: ${key.sessionId}`);
      if (req.mark !== SessionMark.ARCHIVED && req.mark !== SessionMark.LATER) throw invalid(`mark is not one that can be asked for: ${req.mark}`);
      if (req.note !== "" && (req.mark !== SessionMark.LATER || req.off)) throw invalid("note goes with setting later");
      if (!isNote(req.note)) throw invalid("note is one line of at most 500 characters");
      const nowMs = now();

      // 探してから書くまでに、別のプロセスの依頼が割り込まないようにする (resume.ts と同じ)
      const { request, waiting } = db.transaction(
        (tx) => {
          const last = unfinished(tx, key.machine, key.user, eq(markRequests.sessionId, sessionId)).at(-1);
          if (last && running(last, nowMs)) {
            // 実行中のものと同じ内容なら足さない。逆なら、それが終わった後に渡す依頼として下で足す
            // claim_token は取った agent だけが知っていればよい
            if (last.mark === req.mark && last.off === req.off && last.note === req.note) return { request: { ...toRequest(last), claimToken: "" }, waiting: false };
          } else if (last && (!req.off || last.mark === req.mark)) {
            // 付ける依頼は前のどの印にも取って代わる (archived と later は一方しか付かない)。外す依頼が消してよいのは同じ印の
            // 依頼だけ: 待っている「終わり」は、「あとで」を外しても残る
            // まだ付いていない依頼は、後から言われたほうだけを残す。requested_at も今にする: 前に置いてから今までに
            // 使われた session でも、今また「終わり」と言われたなら付ける。その前の依頼が実行中で内容が同じでも、こちらは
            // 消さない: 実行中のほうは前の時刻で断られるかもしれず、2 度付けても困らない
            const next = { mark: req.mark, off: req.off, note: req.note, requestedAtMs: nowMs, claimedAtMs: null, claimToken: "" };
            tx.update(markRequests).set(next).where(eq(markRequests.id, last.id)).run();
            return { request: toRequest({ ...last, ...next }), waiting: true };
          }
          const row: Row = {
            id: Bun.randomUUIDv7(),
            machine: key.machine,
            user: key.user,
            sessionId,
            mark: req.mark,
            off: req.off,
            requestedAtMs: nowMs,
            claimedAtMs: null,
            finishedAtMs: null,
            outcome: MarkOutcome.UNSPECIFIED,
            detail: "",
            claimToken: "",
            note: req.note,
          };
          tx.insert(markRequests).values(row).run();
          return { request: toRequest(row), waiting: true };
        },
        { behavior: "immediate" },
      );

      // 依頼はもう保存してあるので、起こしの失敗で RPC を失敗にしない
      if (waiting && agentToken) {
        try {
          wakeAgent(db, key.machine, key.user, agentToken, nowMs);
        } catch (err: unknown) {
          console.error(`wake ${key.machine}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { $typeName: "ccx.v1.RequestMarkResponse", request };
    },

    listMarkRequests(req) {
      const where: SQL[] = [];
      if (req.machine) where.push(eq(markRequests.machine, req.machine));
      if (req.user) where.push(eq(markRequests.user, req.user));
      if (req.sessionId) where.push(eq(markRequests.sessionId, req.sessionId.toLowerCase()));
      const rows = db
        .select()
        .from(markRequests)
        .where(and(...where))
        // 何日も待っている依頼が、その後に終わった依頼に押し出されて見えなくならないように
        .orderBy(sql`${markRequests.finishedAtMs} IS NOT NULL`, desc(markRequests.requestedAtMs), desc(sql`rowid`))
        .limit(Math.min(req.limit || DEFAULT_LIMIT, MAX_LIMIT))
        .all();
      // claim_token は取った agent だけが知っていればよい
      return { $typeName: "ccx.v1.ListMarkRequestsResponse", requests: rows.map((r) => ({ ...toRequest(r), claimToken: "" })) };
    },

    claimMark(req) {
      if (!req.machine || !req.user) throw invalid("machine and user are required");
      const nowMs = now();
      const claimed = db.transaction(
        (tx) => {
          const rows = unfinished(tx, req.machine, req.user);
          const busy = new Set(rows.filter((r) => running(r, nowMs)).map((r) => r.sessionId));
          const row = rows.find((r) => !busy.has(r.sessionId));
          if (!row) return undefined;
          const next = { claimedAtMs: nowMs, claimToken: Bun.randomUUIDv7() };
          tx.update(markRequests).set(next).where(eq(markRequests.id, row.id)).run();
          return toRequest({ ...row, ...next });
        },
        { behavior: "immediate" },
      );
      return { $typeName: "ccx.v1.ClaimMarkResponse", request: claimed };
    },

    finishMark(req) {
      if (req.outcome !== MarkOutcome.DONE && req.outcome !== MarkOutcome.FAILED) throw invalid(`outcome is not DONE nor FAILED: ${req.outcome}`);
      const nowMs = now();
      const request = db.transaction(
        (tx) => {
          const row = tx.select().from(markRequests).where(eq(markRequests.id, req.id)).get();
          if (!row) throw new ConnectError(`no mark request: ${req.id}`, Code.NotFound);
          if (row.claimedAtMs === null || row.finishedAtMs !== null) {
            throw new ConnectError(`the mark request is not claimed: ${req.id}`, Code.FailedPrecondition);
          }
          if (row.claimToken !== req.claimToken) {
            throw new ConnectError(`the mark request ${req.id} was claimed again; this result is stale`, Code.FailedPrecondition);
          }
          const next = { finishedAtMs: nowMs, outcome: req.outcome, detail: capDetail(req.detail) };
          tx.update(markRequests).set(next).where(eq(markRequests.id, req.id)).run();
          return toRequest({ ...row, ...next });
        },
        { behavior: "immediate" },
      );
      return { $typeName: "ccx.v1.FinishMarkResponse", request };
    },
  };
}
