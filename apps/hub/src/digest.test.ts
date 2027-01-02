import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentKind } from "@ccx/proto/ccx/v1/fleet_pb.ts";

import { openDb, type Db } from "./db/open.ts";
import { agentKindOf, buildSessionDigest, EXCERPT_CHARS, talkOf } from "./digest.ts";
import { ingest, listSessions, type IncomingEvent } from "./store.ts";

const BEAT = '<channel source="ccx" kind="heartbeat">\nheartbeat\n</channel>';

let n = 0;
function ev(receivedAtMs: number, payload: Record<string, unknown>, over: Partial<IncomingEvent> = {}): IncomingEvent {
  n += 1;
  const body = new TextEncoder().encode(JSON.stringify({ session_id: "s", ...payload }));
  return { eventId: `e${n}`, machine: "m1", user: "dev", seq: n, receivedAtMs, producer: 1, payload: body, ...over };
}
const asked = (at: number, prompt: string, over?: Partial<IncomingEvent>) => ev(at, { hook_event_name: "UserPromptSubmit", prompt }, over);
const answered = (at: number, text: string, over?: Partial<IncomingEvent>) => ev(at, { hook_event_name: "Stop", last_assistant_message: text }, over);
const digestOf = (db: Db, sessionId = "s") => listSessions(db, { limit: 10, nowMs: 0 }).find((s) => s.sessionId === sessionId)?.digest;

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
  n = 0;
});

describe("会話の抜き書き", () => {
  test("最初に頼んだことと最後の返答、回数、最後に話した時刻を持つ", () => {
    ingest(db, [asked(100, "first"), answered(200, "one"), asked(300, "second"), answered(400, "two")]);
    expect(digestOf(db)).toEqual({ firstPrompt: "first", lastReply: "two", turns: 2, lastTalkedMs: 400 });
  });

  test("届く順が時刻の順と逆でも同じになる (spool の再送)", () => {
    const all = [asked(100, "first"), answered(200, "one"), asked(300, "second"), answered(400, "two")];
    for (const e of all.reverse()) ingest(db, [e]);
    expect(digestOf(db)).toEqual({ firstPrompt: "first", lastReply: "two", turns: 2, lastTalkedMs: 400 });
  });

  test("時刻が同じなら seq で決める", () => {
    ingest(db, [asked(100, "seq5", { seq: 5 }), asked(100, "seq4", { seq: 4 }), asked(100, "seq6", { seq: 6 })]);
    ingest(db, [answered(100, "seq8", { seq: 8 }), answered(100, "seq9", { seq: 9 }), answered(100, "seq7", { seq: 7 })]);
    expect(digestOf(db)).toMatchObject({ firstPrompt: "seq4", lastReply: "seq9" });
  });

  test("heartbeat の往復は回数にも時刻にも入らない。last_seen は動く", () => {
    ingest(db, [asked(100, "first"), answered(200, "one"), asked(300, BEAT), answered(400, ".")]);
    expect(digestOf(db)).toEqual({ firstPrompt: "first", lastReply: "one", turns: 1, lastTalkedMs: 200 });
    expect(listSessions(db, { limit: 1 })[0]!.lastSeenMs).toBe(400);
  });

  test("会話の event が無い session は null。同じ event の再送では増えない", () => {
    const e = asked(100, "first");
    ingest(db, [e]);
    ingest(db, [e, ev(100, { session_id: "quiet", hook_event_name: "SessionStart" })]);
    expect(digestOf(db)!.turns).toBe(1);
    expect(digestOf(db, "quiet")).toBeNull();
  });

  test("session は machine と user ごとに別", () => {
    ingest(db, [asked(100, "m1"), asked(100, "m2", { machine: "m2" }), asked(100, "other", { user: "other" })]);
    expect(listSessions(db, { limit: 10 }).map((s) => `${s.machine}/${s.user}:${s.digest!.firstPrompt}:${s.digest!.turns}`).sort()).toEqual(["m1/dev:m1:1", "m1/other:other:1", "m2/dev:m2:1"]);
  });

  test("hook 以外の producer は入らない", () => {
    ingest(db, [answered(100, "hook"), answered(200, "state", { producer: 2 })]);
    expect(digestOf(db)!.lastReply).toBe("hook");
  });
});

describe("talkOf", () => {
  const prompt = (p: string) => talkOf({ hookEventName: "UserPromptSubmit", prompt: p, lastAssistantMessage: "" });
  const reply = (r: string) => talkOf({ hookEventName: "Stop", prompt: "", lastAssistantMessage: r });

  test("heartbeat は開きタグの kind 属性だけで見分ける", () => {
    expect(prompt(BEAT)).toBeNull();
    expect(prompt('<channel kind="heartbeat">\nheartbeat\n</channel>')).toBeNull();
    expect(prompt('<channel source="x" event_kind="heartbeat">\nhi\n</channel>')).not.toBeNull();
    expect(prompt('<channel source="ccx" kind="message">\nwhy kind="heartbeat"?\n</channel>')).not.toBeNull();
    expect(prompt('why kind="heartbeat"?')).not.toBeNull();
  });

  test("空の本文と「.」だけの返答は会話ではない", () => {
    expect([prompt("  "), reply(""), reply(" .\n")]).toEqual([null, null, null]);
    expect(reply("..")).toEqual({ kind: "reply", text: ".." });
  });

  test("長い本文は文字の境目で切り、切った印を付ける", () => {
    expect(prompt("あ".repeat(EXCERPT_CHARS))!.text).toBe("あ".repeat(EXCERPT_CHARS));
    expect(prompt("あ".repeat(EXCERPT_CHARS + 1))!.text).toBe(`${"あ".repeat(EXCERPT_CHARS)}…`);
    // 2 単位の文字
    expect(prompt("😀".repeat(EXCERPT_CHARS))!.text).toBe("😀".repeat(EXCERPT_CHARS));
    expect(prompt("a" + "😀".repeat(EXCERPT_CHARS))!.text).toBe(`a${"😀".repeat(EXCERPT_CHARS - 1)}…`);
  });
});

test("agent の種類は id の形で分ける", () => {
  expect(agentKindOf("11111111-2222-3333-4444-555555555555")).toBe(AgentKind.CLAUDE_CODE);
  expect(agentKindOf("excited-giraffe")).toBe(AgentKind.DEVIN);
  expect(agentKindOf("s")).toBe(AgentKind.UNSPECIFIED);
});

describe("events からの作り直し", () => {
  function withFile(fn: (path: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "ccx-digest-"));
    try {
      fn(join(dir, "center.db"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const all = (d: Db) => listSessions(d, { limit: 10, nowMs: 0 }).map((s) => [s.sessionId, s.digest]);

  test("この表の無い版の DB を開くと、ingest したときと同じものができる", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [
        asked(300, "second"),
        asked(100, "first"),
        answered(400, "two"),
        answered(200, "one"),
        asked(500, BEAT),
        answered(600, "."),
        answered(700, "state", { producer: 2 }),
        ev(50, { session_id: "excited-giraffe", hook_event_name: "UserPromptSubmit", prompt: "devin" }),
      ]);
      const before = all(a);
      expect(before).toEqual([
        ["s", { firstPrompt: "first", lastReply: "two", turns: 2, lastTalkedMs: 400 }],
        ["excited-giraffe", { firstPrompt: "devin", lastReply: "", turns: 1, lastTalkedMs: 50 }],
      ]);
      a.$client.exec("DROP TABLE session_digest; DROP TABLE session_digest_mark");
      a.$client.close();

      const b = openDb(path);
      expect(all(b)).toEqual(before);
      // 作り直した行にも続きを足せる
      ingest(b, [asked(50, "zeroth"), answered(650, "three")]);
      expect(digestOf(b)).toEqual({ firstPrompt: "zeroth", lastReply: "three", turns: 3, lastTalkedMs: 650 });
      b.$client.close();
    });
  });

  test("この表を知らない版に戻して上げ直しても、その間の分だけを数え直す", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [asked(100, "first"), ev(100, { session_id: "keep", hook_event_name: "UserPromptSubmit", prompt: "keep" })]);
      const mark = a.$client.query("SELECT last_event_rowid AS n FROM session_digest_mark").get() as { n: number };
      ingest(a, [answered(200, "one"), asked(300, "second")]);
      // その版は session_summary と目印は進めるが、session_digest は知らない
      a.$client.exec("UPDATE session_digest SET turns = 1, last_reply = '', last_reply_ms = NULL, last_talked_ms = 100 WHERE session_id = 's'");
      a.$client.exec("UPDATE session_digest SET first_prompt = 'untouched' WHERE session_id = 'keep'");
      a.$client.run("UPDATE session_digest_mark SET last_event_rowid = ?", [mark.n]);
      // 目印が末尾に居ない間の ingest は、目印を進めない
      ingest(a, [answered(400, "two")]);
      expect(a.$client.query("SELECT last_event_rowid AS n FROM session_digest_mark").get()).toEqual(mark);
      a.$client.close();

      const b = openDb(path);
      expect(digestOf(b)).toEqual({ firstPrompt: "first", lastReply: "two", turns: 2, lastTalkedMs: 400 });
      expect(digestOf(b, "keep")!.firstPrompt).toBe("untouched");
      expect(b.$client.query("SELECT last_event_rowid AS n FROM session_digest_mark").get()).toEqual({ n: 5 });
      b.$client.close();
    });
  });

  test("0 件を渡せば何もしない", () => {
    ingest(db, [asked(100, "first")]);
    buildSessionDigest(db.$client, db, []);
    expect(digestOf(db)!.firstPrompt).toBe("first");
  });

  test("ingest は目印を末尾まで進めるので、次に開いても作り直さない", () => {
    withFile((path) => {
      const a = openDb(path);
      ingest(a, [asked(100, "first")]);
      a.$client.exec("UPDATE session_digest SET first_prompt = 'untouched'");
      a.$client.close();
      const b = openDb(path);
      expect(digestOf(b)!.firstPrompt).toBe("untouched");
      b.$client.close();
    });
  });
});
