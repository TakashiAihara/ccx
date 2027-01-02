import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { FleetService, Liveness } from "@ccx/proto/ccx/v1/fleet_pb.ts";

import { openDb, type Db } from "./db/open.ts";
import { fleetImpl } from "./services.ts";
import { countSessions, ingest, listSessions, RUNNING_FRESH_MS, type IncomingEvent, type ListSessionsFilter } from "./store.ts";

const NOW = 1_800_000_000_000;

let n = 0;
function ev(payload: unknown, over: Partial<IncomingEvent> = {}): IncomingEvent {
  n += 1;
  return { eventId: `e${n}`, machine: "m1", user: "dev", seq: n, receivedAtMs: NOW - 100_000 + n, producer: 1, payload: new TextEncoder().encode(JSON.stringify(payload)), ...over };
}
const seen = (id: string, over?: Partial<IncomingEvent>, more: object = {}) => ev({ session_id: id, hook_event_name: "SessionStart", ...more }, over);
const state = (id: string, s: object, rev?: number, over?: Partial<IncomingEvent>) => ev({ session_id: id, state: s, rev }, { producer: 2, ...over });
const running = (ids: string[], over: Partial<IncomingEvent> = {}) => ev({ session_ids: ids }, { producer: 3, ...over });

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
  n = 0;
});
const ids = (f: Partial<ListSessionsFilter>) => listSessions(db, { limit: 100, nowMs: NOW, ...f }).map((s) => s.sessionId);

describe("query", () => {
  beforeEach(() => {
    ingest(db, [
      ev({ session_id: "a1", hook_event_name: "UserPromptSubmit", prompt: "検索が返ってこない原因を調べて", cwd: "/r/ccx" }),
      ev({ session_id: "a1", hook_event_name: "Stop", last_assistant_message: "Index が無い", cwd: "/r/ccx" }),
      seen("b2", { machine: "m2" }, { cwd: "/r/fuda" }),
      seen("c3", { user: "alice" }),
      state("b2", { label: "設定の移行", task: "https://example.invalid/T-9" }),
      state("c3", { label: "100%_done" }, 1, { user: "alice" }),
    ]);
  });

  test("label、task、頼んだこと、返答、cwd、machine、user、id のどれにも当たる", () => {
    const hit = { 返ってこない: ["a1"], "が無い": ["a1"], "/r/ccx": ["a1"], m2: ["b2"], alice: ["c3"], b2: ["b2"], "100%": ["c3"] };
    for (const [query, want] of Object.entries(hit)) expect([query, ids({ query })]).toEqual([query, want]);
    // この印は m1 のもので、b2 の居る m2 のものではない
    expect(ids({ query: "設定の移行" })).toEqual([]);
    ingest(db, [state("b2", { label: "設定の移行", task: "https://example.invalid/T-9" }, 1, { machine: "m2" })]);
    expect(ids({ query: "設定の移行" })).toEqual(["b2"]);
    expect(ids({ query: "t-9" })).toEqual(["b2"]);
  });

  test("語は全部含むものだけ。英字の大小は分けず、% と _ はただの文字", () => {
    expect(ids({ query: "  INDEX  検索 " })).toEqual(["a1"]);
    expect(ids({ query: "index fuda" })).toEqual([]);
    expect(ids({ query: "1%d" })).toEqual([]);
    expect(ids({ query: "a_" })).toEqual([]);
    expect(ids({ query: "   " })).toHaveLength(3);
  });

  test("件数は絞り込みに従い、limit と after に依らない", () => {
    const f = { limit: 1, nowMs: NOW, query: "m1" };
    const [first] = listSessions(db, f);
    expect(countSessions(db, { ...f, after: first })).toBe(2);
  });
});

test("includeUnknown は報告の途切れたマシンの分も返すが、動いているものと archived は返さない", () => {
  ingest(db, [seen("stopped"), seen("busy"), seen("done"), seen("old", { machine: "m2" }), seen("never", { machine: "m3" }), state("done", { archived: true })]);
  ingest(db, [running(["busy", "busy"])], NOW - 1000);
  ingest(db, [running(["old"], { machine: "m2" })], NOW - RUNNING_FRESH_MS - 1);
  expect(ids({ stoppedOnly: true })).toEqual(["stopped"]);
  expect(ids({ stoppedOnly: true, includeUnknown: true })).toEqual(["never", "old", "stopped"]);
  expect(listSessions(db, { limit: 9, nowMs: NOW }).map((s) => [s.sessionId, s.liveness])).toEqual([
    ["never", "unknown"],
    ["old", "unknown"],
    ["done", "stopped"],
    ["busy", "running"],
    ["stopped", "stopped"],
  ]);
});

describe("ページ送り", () => {
  const client = () => createClient(FleetService, createRouterTransport((r) => r.service(FleetService, fleetImpl(db, () => NOW))));

  test("同じ時刻のものがページの境目にあっても、全部を 1 度ずつ返す", async () => {
    const at = { receivedAtMs: NOW - 50_000 };
    ingest(db, [seen("a", at), seen("b", { ...at, machine: "m0" }), seen("c", { ...at, user: "zed" }), seen("d", at), seen("e", { receivedAtMs: NOW - 40_000 }), seen("f", { receivedAtMs: NOW - 60_000 })]);
    const want = ["e", "b", "a", "d", "c", "f"];
    expect(ids({})).toEqual(want);
    for (const limit of [1, 2, 3, 5, 6]) {
      const got: string[] = [];
      let pageToken = "";
      do {
        const res = await client().listSessions({ limit, pageToken });
        expect(res.totalSize).toBe(6);
        got.push(...res.sessions.map((s) => s.key!.sessionId));
        pageToken = res.nextPageToken;
      } while (pageToken !== "");
      expect(got).toEqual(want);
    }
  });

  test("query と includeUnknown が RPC から届く", async () => {
    ingest(db, [seen("a"), seen("b")]);
    const res = await client().listSessions({ stoppedOnly: true, includeUnknown: true, query: "b" });
    expect(res.sessions.map((s) => [s.key!.sessionId, s.liveness])).toEqual([["b", Liveness.UNSPECIFIED]]);
    expect((await client().listSessions({ stoppedOnly: true })).totalSize).toBe(0);
  });

  test("center が返したものでない page_token と、長すぎる query は断る", async () => {
    const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => ConnectError.from(e).code);
    for (const v of ["x", Buffer.from("[1,2,3,4]").toString("base64url"), Buffer.from('["1","m","u","s"]').toString("base64url"), Buffer.from("null").toString("base64url")])
      expect(await code(client().listSessions({ pageToken: v }))).toBe(Code.InvalidArgument);
    expect(await code(client().listSessions({ query: "x".repeat(201) }))).toBe(Code.InvalidArgument);
    expect(await code(client().listSessions({ query: "x ".repeat(100) }))).toBe("ok");
  });
});

describe("宣言状態の写し (session_state) の作り直し", () => {
  function withFile(fn: (path: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "ccx-state-"));
    try {
      fn(join(dir, "center.db"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const labels = (d: Db) => Object.fromEntries(listSessions(d, { limit: 10, nowMs: NOW }).map((s) => [s.sessionId, s.state?.label]));

  test("この表の無い版の DB を開くと、ingest したときと同じものができる", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [seen("s"), seen("t"), seen("none"), state("s", { label: "new", metadata: { k: "v" } }, 20), state("s", { label: "late" }, 10), state("t", { label: "1" }), state("t", { label: "2" }), state("t", ["broken"])]);
      const before = listSessions(a, { limit: 10, nowMs: NOW });
      expect(labels(a)).toEqual({ s: "new", t: "2", none: undefined });
      a.$client.exec("DROP TABLE session_state; DROP TABLE session_state_mark");
      a.$client.close();
      const b = openDb(path);
      expect(listSessions(b, { limit: 10, nowMs: NOW })).toEqual(before);
      b.$client.close();
    });
  });

  test("表だけを消して目印が残った DB でも、写しを初めから作る (session_digest も)", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [ev({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "asked" }), state("s", { label: "x" })]);
      const before = listSessions(a, { limit: 10, nowMs: NOW });
      a.$client.exec("DROP TABLE session_state; DROP TABLE session_digest");
      a.$client.close();
      const b = openDb(path);
      expect(before[0]).toMatchObject({ state: { label: "x" }, digest: { firstPrompt: "asked" } });
      expect(listSessions(b, { limit: 10, nowMs: NOW })).toEqual(before);
      b.$client.close();
    });
  });

  test("目印だけを消すと、events から導けない行を残さずに作り直す", () => {
    withFile((path) => {
      const a = openDb(path);
      // session_id の無い印は ingest が写さない。作り直しも同じ
      ingest(a, [seen("s"), state("s", { label: "x" }), ev({ state: { label: "nobody" } }, { producer: 2 })]);
      const copy = (d: Db) => d.$client.query("SELECT session_id, label FROM session_state ORDER BY session_id").all();
      a.$client.exec("INSERT INTO session_state SELECT machine, os_user, 'ghost', rev, archived, label, task, role, metadata, later_at_ms, later_note FROM session_state; UPDATE session_state SET rev = 99, label = 'stale'; DELETE FROM session_state_mark");
      a.$client.close();
      const b = openDb(path);
      expect(copy(b)).toEqual([{ session_id: "s", label: "x" }]);
      b.$client.close();
    });
  });

  test("later と最後に頼んだ時刻を知らない版の DB でも、その分を events から作り直し、待っている依頼は残す", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [
        ev({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "q" }),
        state("s", { label: "x", later: { at: new Date(NOW).toISOString(), note: "next" } }),
      ]);
      // その版の表の形に戻す。写しは later を知らずに作られている
      a.$client.exec(`
        ALTER TABLE session_digest DROP COLUMN last_prompt_ms;
        ALTER TABLE session_state DROP COLUMN later_at_ms;
        ALTER TABLE session_state DROP COLUMN later_note;
        INSERT INTO mark_requests (id, machine, os_user, session_id, mark, off, requested_at_ms) VALUES ('r', 'm1', 'dev', 's', 1, 0, 5);
        ALTER TABLE mark_requests DROP COLUMN note;
      `);
      a.$client.close();
      const b = openDb(path);
      expect(listSessions(b, { limit: 9, nowMs: NOW })[0]).toMatchObject({ view: "later", state: { label: "x", later: { atMs: NOW, note: "next" } }, digest: { turns: 1 } });
      expect(b.$client.query("SELECT id, note FROM mark_requests").all()).toEqual([{ id: "r", note: "" }]);
      b.$client.close();
    });
  });

  test("ccx-agent が止まっていた間の prompt は、後で届いても、その後に付けた later を消さない", () => {
    withFile((path) => {
      const a = openDb(path);
      const hex = (NOW - 2_000).toString(16).padStart(12, "0");
      const late = { ...ev({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "q" }), eventId: `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000001`, receivedAtMs: NOW };
      ingest(a, [state("s", { later: { at: new Date(NOW - 1_000).toISOString(), note: "" } }), late]);
      const view = (db: Db) => listSessions(db, { limit: 9, nowMs: NOW })[0]!.view;
      expect(view(a)).toBe("later");
      a.$client.exec("DELETE FROM session_digest; DELETE FROM session_digest_mark");
      a.$client.close();
      const b = openDb(path);
      expect(view(b)).toBe("later");
      ingest(b, [ev({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "go on" }, { receivedAtMs: NOW })]);
      expect(view(b)).toBe("unsorted");
      b.$client.close();
    });
  });

  test("有限でない rev は 0 とみなし、後の印を締め出さない", () => {
    const huge = { ...state("s", {}), payload: new TextEncoder().encode('{"session_id":"s","state":{"label":"huge"},"rev":1e400}') };
    ingest(db, [seen("s"), huge]);
    expect(labels(db)).toEqual({ s: "huge" });
    ingest(db, [state("s", { label: "next" }, 1)]);
    expect(labels(db)).toEqual({ s: "next" });
  });

  test("この表を知らない版に戻して上げ直しても、その間の印を拾う。拾った後は読み直さない", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [seen("s"), state("s", { label: "old" }, 1)]);
      const mark = a.$client.query("SELECT last_event_rowid AS n FROM session_state_mark").get() as { n: number };
      expect(mark.n).toBe(2);
      ingest(a, [state("s", { label: "new" }, 2)]);
      // その版は events にだけ書く
      a.$client.exec("UPDATE session_state SET label = 'old', rev = 1");
      a.$client.run("UPDATE session_state_mark SET last_event_rowid = ?", [mark.n]);
      a.$client.close();

      const b = openDb(path);
      expect(labels(b)).toEqual({ s: "new" });
      b.$client.exec("UPDATE session_state SET label = 'untouched'");
      b.$client.close();
      const c = openDb(path);
      expect(labels(c)).toEqual({ s: "untouched" });
      c.$client.close();
    });
  });
});
