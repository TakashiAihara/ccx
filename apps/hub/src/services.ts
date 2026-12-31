import { timestampDate, timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";

import type { Db } from "./db/open.ts";
import { IngestService } from "@ccx/proto/ccx/v1/ingest_pb.ts";
import { FleetService, Liveness, SessionView, type Session } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { readConversation } from "./conversation.ts";
import { agentKindOf } from "./digest.ts";
import { countSessions, ingest, listEvents, listSessions, UnreadableRunningList, type IncomingEvent, type ListSessionsFilter, type SessionCursor, type SessionRow } from "./store.ts";

/** fleet.proto の既定と上限。0 は「指定なし」なので既定に落ちる。 */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

function clampLimit(v: number): number {
  if (!v) return DEFAULT_LIMIT;
  return Math.min(v, MAX_LIMIT);
}

/** ListSessions の query の長さの上限。語の数だけ条件が増えるので、SQL が大きくなりすぎないように */
const MAX_QUERY = 200;

/** 読み手にとっては不透明な文字列。中身は一覧の最後の行の位置 */
function pageToken(s: SessionCursor): string {
  return Buffer.from(JSON.stringify([s.lastSeenMs, s.machine, s.user, s.sessionId])).toString("base64url");
}

function readPageToken(token: string): SessionCursor {
  try {
    const v = JSON.parse(Buffer.from(token, "base64url").toString()) as unknown;
    if (Array.isArray(v) && v.length === 4 && Number.isInteger(v[0]) && v.slice(1).every((x) => typeof x === "string")) {
      const [lastSeenMs, machine, user, sessionId] = v as [number, string, string, string];
      return { lastSeenMs, machine, user, sessionId };
    }
  } catch {
    // 下のエラーに落とす
  }
  throw new ConnectError("page_token is not one this center returned", Code.InvalidArgument);
}

/** unknown は proto では「動いているとも止まっているとも言えない」の値 */
function toLiveness(l: SessionRow["liveness"]): Liveness {
  if (l === "running") return Liveness.RUNNING;
  if (l === "stopped") return Liveness.STOPPED;
  return Liveness.UNSPECIFIED;
}

const VIEW = {
  [SessionView.UNSPECIFIED]: undefined,
  [SessionView.UNSORTED]: "unsorted",
  [SessionView.RUNNING]: "running",
  [SessionView.DONE]: "done",
  [SessionView.LATER]: "later",
} as const satisfies Record<SessionView, ListSessionsFilter["view"]>;

function toView(v: SessionView): ListSessionsFilter["view"] {
  // 知らない値を「絞らない」と読むと、新しい画面が古い center に聞いたとき、どのタブにも全部が並ぶ
  if (!(v in VIEW)) throw new ConnectError(`view is not one this center knows: ${v}`, Code.InvalidArgument);
  return VIEW[v];
}

const VIEW_VALUE: Record<SessionRow["view"], SessionView> = {
  unsorted: SessionView.UNSORTED,
  running: SessionView.RUNNING,
  done: SessionView.DONE,
  later: SessionView.LATER,
};

function toState({ later, ...state }: NonNullable<SessionRow["state"]>): Session["state"] {
  return { $typeName: "ccx.v1.SessionState", ...state, laterAt: at(later?.atMs ?? null), laterNote: later?.note ?? "" };
}

function toSession(s: SessionRow): Session {
  return {
    $typeName: "ccx.v1.Session",
    key: { $typeName: "ccx.v1.SessionKey", machine: s.machine, user: s.user, sessionId: s.sessionId, agent: agentKindOf(s.sessionId) },
    firstSeen: timestampFromMs(s.firstSeenMs),
    lastSeen: timestampFromMs(s.lastSeenMs),
    endedAt: s.endedAtMs === null ? undefined : timestampFromMs(s.endedAtMs),
    cwd: s.cwd,
    transcriptPath: s.transcriptPath,
    eventCount: BigInt(s.eventCount),
    lastHook: s.lastHook,
    state: s.state ? toState(s.state) : undefined,
    view: VIEW_VALUE[s.view],
    liveness: toLiveness(s.liveness),
    digest: s.digest
      ? {
          $typeName: "ccx.v1.SessionDigest",
          firstPrompt: s.digest.firstPrompt,
          lastReply: s.digest.lastReply,
          turns: s.digest.turns,
          lastTalked: timestampFromMs(s.digest.lastTalkedMs),
        }
      : undefined,
  };
}

const at = (ms: number | null) => (ms === null ? undefined : timestampFromMs(ms));

export function ingestImpl(db: Db, now: () => number = Date.now): ServiceImpl<typeof IngestService> {
  return {
    ingest(req) {
      const batch: IncomingEvent[] = req.events.map((e) => {
        // event_id はこの先ずっと同一性の軸になる。無いまま入れると重複排除が
        // 効かず、再送のたびに行が増える。バッチごと弾く (all-or-nothing)。
        if (!e.eventId) {
          throw new ConnectError("event_id is required", Code.InvalidArgument);
        }
        if (!e.origin?.machine || !e.origin.user) {
          throw new ConnectError(
            `event ${e.eventId}: origin.machine and origin.user are required`,
            Code.InvalidArgument,
          );
        }
        return {
          eventId: e.eventId,
          machine: e.origin.machine,
          user: e.origin.user,
          seq: Number(e.seq),
          // ccx-agent が received_at を付けそこねた場合だけ center の時計に落ちる。
          // 時刻を持たない行を作るより、どちらの時計かが分かる形で埋めるほうがよい。
          receivedAtMs: e.receivedAt ? timestampDate(e.receivedAt).getTime() : now(),
          producer: e.producer,
          payload: e.payload,
        };
      });

      // ingest は 1 トランザクション。例外が出れば 1 件も保存されない。
      try {
        return { accepted: ingest(db, batch, now()) };
      } catch (e) {
        // 読めない「動いている一覧」を「何も動いていない」として持つと、その (machine, user) の
        // 全 session が止まったことになる (ingest.proto)
        if (e instanceof UnreadableRunningList) throw new ConnectError(e.message, Code.InvalidArgument);
        throw e;
      }
    },
  };
}

export function fleetImpl(db: Db, now: () => number = Date.now): ServiceImpl<typeof FleetService> {
  return {
    listSessions(req) {
      if (req.query.length > MAX_QUERY) throw new ConnectError(`query is at most ${MAX_QUERY} characters`, Code.InvalidArgument);
      const limit = clampLimit(req.limit);
      const filter: ListSessionsFilter = {
        machine: req.machine || undefined,
        user: req.user || undefined,
        activeOnly: req.activeOnly,
        limit,
        nowMs: now(),
        view: toView(req.view),
        stoppedOnly: req.view === SessionView.UNSPECIFIED && req.stoppedOnly,
        includeUnknown: req.includeUnknown,
        query: req.query,
        after: req.pageToken ? readPageToken(req.pageToken) : undefined,
      };
      // 1 件多く読んで、続きがあるかを見る
      const read = listSessions(db, { ...filter, limit: limit + 1 });
      const rows = read.slice(0, limit);

      return {
        nextPageToken: read.length > limit ? pageToken(rows[limit - 1]!) : "",
        totalSize: countSessions(db, filter),
        sessions: rows.map(toSession),
      };
    },

    getSession(req) {
      const key = req.key;
      if (!key?.machine || !key.user || !key.sessionId) throw new ConnectError("key.machine, key.user and key.session_id are required", Code.InvalidArgument);
      const s = listSessions(db, { machine: key.machine, user: key.user, sessionId: key.sessionId, limit: 1, nowMs: now() })[0];
      if (!s) throw new ConnectError(`no session ${key.sessionId} on ${key.machine} (${key.user})`, Code.NotFound);
      const { turns, ending } = readConversation(db.$client, s, clampLimit(req.limit));
      const asked = turns.filter((t) => t.askedAtMs !== null).length;
      return {
        session: toSession(s),
        turns: turns.map((t) => ({ $typeName: "ccx.v1.Turn" as const, asked: t.asked, askedAt: at(t.askedAtMs), answer: t.answer, answeredAt: at(t.answeredAtMs) })),
        earlierTurns: Math.max(0, (s.digest?.turns ?? 0) - asked),
        ending: { $typeName: "ccx.v1.Ending" as const, reason: ending.reason, reaped: ending.reaped, at: at(ending.atMs) },
      };
    },

    listEvents(req) {
      const rows = listEvents(db, {
        machine: req.machine || undefined,
        user: req.user || undefined,
        sessionId: req.sessionId || undefined,
        hookEventName: req.hookEventName || undefined,
        sinceMs: req.since ? timestampDate(req.since).getTime() : undefined,
        untilMs: req.until ? timestampDate(req.until).getTime() : undefined,
        includePayload: req.includePayload,
        limit: clampLimit(req.limit),
      });

      return {
        events: rows.map((e) => ({
          $typeName: "ccx.v1.EventRecord" as const,
          eventId: e.eventId,
          machine: e.machine,
          user: e.user,
          seq: BigInt(e.seq),
          receivedAt: timestampFromMs(e.receivedAtMs),
          parsed: e.parsed,
          producer: e.producer,
          sessionId: e.sessionId,
          hookEventName: e.hookEventName,
          cwd: e.cwd,
          payload: e.payload ?? new Uint8Array(0),
        })),
      };
    },
  };
}
