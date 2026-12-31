import { afterEach, beforeEach, expect, test } from "bun:test";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentKind, FleetService, SessionView } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import { readConversation } from "./conversation.ts";
import { openDb, type Db } from "./db/open.ts";
import { TOLD } from "./db/schema.ts";
import { ObjectStore } from "./objects.ts";
import { createApp } from "./server.ts";
import { ingest, type IncomingEvent } from "./store.ts";

const NOW = 10_000_000;
const ID = "11111111-2222-3333-4444-555555555555";
const KEY = { machine: "m1", user: "dev", sessionId: ID };
let db: Db;
let dir: string;
let server: ReturnType<typeof Bun.serve>;
let n = 0;

beforeEach(async () => {
  db = openDb(":memory:");
  dir = await mkdtemp(join(tmpdir(), "ccx-conversation-"));
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, new ObjectStore(dir), { now: () => NOW }).fetch });
});
afterEach(async () => {
  void server.stop(true);
  db.$client.close();
  await rm(dir, { recursive: true, force: true });
});

const client = () => createClient(FleetService, createConnectTransport({ httpVersion: "1.1", baseUrl: `http://127.0.0.1:${server.port}` }));
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => ConnectError.from(e).code);

function put(at: number, payload: Record<string, unknown>, over: Partial<IncomingEvent> = {}): void {
  n += 1;
  const body = new TextEncoder().encode(JSON.stringify({ session_id: ID, ...payload }));
  ingest(db, [{ eventId: `c${n}`, machine: "m1", user: "dev", seq: n, receivedAtMs: at, producer: Producer.CLAUDE_CODE_HOOK, payload: body, ...over }], NOW);
}
const ask = (at: number, prompt: string, over?: Partial<IncomingEvent>) => put(at, { hook_event_name: "UserPromptSubmit", prompt }, over);
const answer = (at: number, text: string, over?: Partial<IncomingEvent>) => put(at, { hook_event_name: "Stop", last_assistant_message: text }, over);
const end = (at: number, reason: string) => put(at, { hook_event_name: "SessionEnd", reason });
const reap = (at: number) => put(at, { reaped: { reason: "expired" } }, { producer: Producer.CCX_AGENT_REAPED });
const running = (ids: string[], at = NOW) => put(at, { session_ids: ids }, { producer: Producer.CCX_AGENT_RUNNING });

const pairs = (limit = 100) => readConversation(db.$client, KEY, limit).turns.map((t) => [t.asked, t.askedAtMs, t.answer, t.answeredAtMs]);
const ending = () => readConversation(db.$client, KEY, 100).ending;

test("a turn is what was asked with the last answer before the next ask, oldest first", () => {
  ask(10, "first");
  put(11, { hook_event_name: "PreToolUse", tool_name: "Bash" });
  answer(12, "half way");
  answer(14, "done");
  ask(20, "interrupted");
  ask(30, "second");
  answer(31, "ok");
  expect(pairs()).toEqual([
    ["first", 10, "done", 14],
    ["interrupted", 20, "", null],
    ["second", 30, "ok", 31],
  ]);
});

test("the order is that of the clock, not of arrival", () => {
  answer(31, "b");
  ask(10, "one");
  ask(30, "two");
  answer(11, "a");
  expect(pairs()).toEqual([["one", 10, "a", 11], ["two", 30, "b", 31]]);
});

test("an answer whose ask did not reach the center is kept", () => {
  answer(5, "from before");
  ask(10, "x");
  expect(pairs()).toEqual([["", null, "from before", 5], ["x", 10, "", null]]);
});

test("an answer after the session was opened again is not the answer to what was asked before", () => {
  ask(10, "q1");
  answer(11, "a1");
  put(20, { hook_event_name: "SessionStart" });
  answer(31, "a2");
  expect(pairs()).toEqual([["q1", 10, "a1", 11], ["", null, "a2", 31]]);
  expect(pairs(1)).toEqual([["", null, "a2", 31]]);
});

test("a compaction in the middle of a turn does not split it", () => {
  ask(10, "long work");
  put(20, { hook_event_name: "SessionStart", source: "compact" });
  answer(30, "done");
  expect(pairs()).toEqual([["long work", 10, "done", 30]]);
});

test("heartbeats are not turns, and the text keeps its line breaks", () => {
  ask(10, "a\n  b");
  ask(20, '<channel source="ccx" kind="heartbeat">\nheartbeat\n</channel>');
  answer(21, ".");
  expect(pairs()).toEqual([["a\n  b", 10, "", null]]);
});

test("another session, user or machine does not mix in", () => {
  ask(10, "mine");
  ask(11, "other user", { user: "x" });
  ask(12, "other machine", { machine: "m2" });
  put(13, { session_id: "s2", hook_event_name: "UserPromptSubmit", prompt: "other session" });
  expect(pairs()).toEqual([["mine", 10, "", null]]);
});

test("only the hook's own events are read as talk or as an ending", () => {
  ask(10, "a");
  put(20, { hook_event_name: "SessionEnd", reason: "logout", state: { archived: false }, rev: 1 }, { producer: Producer.CCX_SESSION_STATE });
  put(30, { hook_event_name: "UserPromptSubmit", prompt: "b", state: { archived: false }, rev: 2 }, { producer: Producer.CCX_SESSION_STATE });
  expect(pairs()).toEqual([["a", 10, "", null]]);
  expect(ending()).toEqual({ reason: "", reaped: false, atMs: null });
});

test("a very long text is cut, and says so", () => {
  ask(10, "x".repeat(20_001));
  expect(pairs()[0]![0]).toBe(`${"x".repeat(20_000)}…`);
});

test("the ending is what came after the last turn", () => {
  ask(10, "a");
  expect(ending()).toEqual({ reason: "", reaped: false, atMs: null });
  end(20, "logout");
  expect(ending()).toEqual({ reason: "logout", reaped: false, atMs: 20 });
  // opened again and talked in: how it ended before is not how it stopped now
  ask(30, "b");
  expect(ending()).toEqual({ reason: "", reaped: false, atMs: null });
  // SIGTERM runs the SessionEnd hook too, so a reclaim comes with a reason that says nothing. It is recorded as
  // soon as the signal is sent, before that hook runs
  reap(40);
  end(41, "other");
  expect(ending()).toEqual({ reason: "other", reaped: true, atMs: 41 });
  // opened again, not a word yet
  const start = (at: number) => put(at, { hook_event_name: "SessionStart" });
  start(42);
  expect(ending()).toEqual({ reason: "", reaped: false, atMs: null });
  // killed before its hook ran: the reason before the start is not this one's
  reap(43);
  expect(ending()).toEqual({ reason: "", reaped: true, atMs: 43 });
  // with the start in between lost, a minute apart is another stop, whichever came last
  const min = 60_000;
  end(2 * min, "prompt_input_exit");
  expect(ending()).toEqual({ reason: "prompt_input_exit", reaped: false, atMs: 2 * min });
  reap(4 * min);
  expect(ending()).toEqual({ reason: "", reaped: true, atMs: 4 * min });
  start(4 * min + 1);
  end(4 * min + 2, "x".repeat(400));
  expect(ending()).toEqual({ reason: `${"x".repeat(300)}…`, reaped: false, atMs: 4 * min + 2 });
  // a close that gives no reason does not borrow the one before it
  put(4 * min + 3, { hook_event_name: "SessionEnd" });
  expect(ending()).toEqual({ reason: "", reaped: false, atMs: 4 * min + 3 });
});

test("reading a session goes through the index that holds only what was told", () => {
  const plan = db.$client
    .query(`EXPLAIN QUERY PLAN SELECT producer, received_at_ms, payload FROM events WHERE machine = ? AND os_user = ? AND session_id = ? AND ${TOLD} ORDER BY received_at_ms DESC, seq DESC`)
    .all("m1", "dev", ID) as { detail: string }[];
  expect(plan.map((p) => p.detail)).toEqual([expect.stringContaining("events_told_idx (machine=? AND os_user=? AND session_id=?)")]);
});

test("GetSession returns the session, its newest turns and how many came before", async () => {
  for (let i = 1; i <= 5; i++) {
    ask(i * 10, `q${i}`);
    answer(i * 10 + 1, `a${i}`);
  }
  end(60, "logout");
  const res = await client().getSession({ key: KEY, limit: 2 });
  expect(res.session?.key).toMatchObject({ machine: "m1", user: "dev", sessionId: ID, agent: AgentKind.CLAUDE_CODE });
  expect(res.turns.map((t) => [t.asked, t.answer])).toEqual([["q4", "a4"], ["q5", "a5"]]);
  expect(res.earlierTurns).toBe(3);
  expect(res.ending).toMatchObject({ reason: "logout", reaped: false });
  expect((await client().getSession({ key: KEY })).earlierTurns).toBe(0);
});

test("GetSession refuses a key that is not whole, and a session the center never saw", async () => {
  ask(10, "a");
  expect(await code(client().getSession({}))).toBe(Code.InvalidArgument);
  expect(await code(client().getSession({ key: { ...KEY, user: "" } }))).toBe(Code.InvalidArgument);
  expect(await code(client().getSession({ key: { ...KEY, machine: "m2" } }))).toBe(Code.NotFound);
});

test("every session is in exactly one view", async () => {
  const mark = (id: string, archived: boolean) =>
    put(50, { session_id: id, state: { archived, label: "", task: "", role: "", metadata: {} }, rev: 1 }, { producer: Producer.CCX_SESSION_STATE });
  const later = (id: string, at: number) =>
    put(at, { session_id: id, state: { archived: false, later: { at: new Date(at).toISOString(), note: "next" } }, rev: at }, { producer: Producer.CCX_SESSION_STATE });
  for (const id of ["open", "done", "undone", "live", "live-done"]) put(10, { session_id: id, hook_event_name: "SessionStart" });
  put(10, { session_id: "away", hook_event_name: "SessionStart" }, { machine: "m2" });
  mark("done", true);
  mark("undone", false);
  mark("live-done", true);
  // said while the session was still answering: the answer that follows does not undo it, the next ask does
  for (const id of ["later", "picked-up", "live-later"]) {
    put(10, { session_id: id, hook_event_name: "UserPromptSubmit", prompt: "leave it for later" });
    later(id, 20);
    put(30, { session_id: id, hook_event_name: "Stop", last_assistant_message: "ok" });
  }
  put(40, { session_id: "picked-up", hook_event_name: "UserPromptSubmit", prompt: "go on" });
  running(["live", "live-done", "live-later"]);
  const view = async (v: SessionView) => {
    const res = await client().listSessions({ view: v });
    expect(res.totalSize).toBe(res.sessions.length);
    for (const s of res.sessions) if (v !== SessionView.UNSPECIFIED) expect(s.view).toBe(v);
    return res.sessions.map((s) => s.key!.sessionId).sort();
  };
  expect(await view(SessionView.UNSORTED)).toEqual(["away", "open", "picked-up", "undone"]);
  expect(await view(SessionView.RUNNING)).toEqual(["live", "live-done", "live-later"]);
  expect(await view(SessionView.DONE)).toEqual(["done"]);
  expect(await view(SessionView.LATER)).toEqual(["later"]);
  expect(await view(SessionView.UNSPECIFIED)).toHaveLength(9);
  const s = (await client().listSessions({ query: "next", view: SessionView.LATER })).sessions[0]!;
  expect([s.state!.laterNote, Number(s.state!.laterAt!.nanos)]).toEqual(["next", 20_000_000]);
  // the other two filters say nothing next to a view
  expect((await client().listSessions({ view: SessionView.DONE, stoppedOnly: true })).totalSize).toBe(1);
  expect(await code(client().listSessions({ view: 99 as SessionView }))).toBe(Code.InvalidArgument);
});
