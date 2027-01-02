import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Root } from "react-dom/client";

import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";

import { openDb, type Db } from "../src/db/open.ts";
import { markRequests } from "../src/db/schema.ts";
import { ObjectStore } from "../src/objects.ts";
import { createApp } from "../src/server.ts";
import { ingest } from "../src/store.ts";

// 本物の center に向けて画面を動かす。見た目はここでは見ない (ブラウザで確かめる)
const TOKEN = "ui-test-token-0123456789";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let db: Db;
let dir: string;
let server: ReturnType<typeof Bun.serve>;
let win: Window;
let root: Root | undefined;
/** center が受けた RPC。method の名前だけ */
let calls: string[];
/** 次から断る method */
let refuse: string;
/** 断り始めるまでに通す数 */
let spare: number;
/** 断るときの code。internal は、画面が間を置いて聞き直す */
let code: string;
/** 答えが遅れる method */
let late: string;
/** 印の依頼に答える前に、agent がもう片付けている */
let quick: boolean;
/** 印の依頼への答えを、これが終わるまで待たせる */
let held: Promise<void> | undefined;
let seq = 0;

// React は document を global から読む。他の test file に残らないよう、終わったら戻す
const NAMES = ["window", "document", "location", "localStorage", "addEventListener", "removeEventListener", "scrollTo", "scrollY", "HTMLElement", "HTMLIFrameElement", "Node", "Element", "IS_REACT_ACT_ENVIRONMENT"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let App: typeof import("./app.tsx").App;

function expose(w: Window): void {
  const from = w as unknown as Record<string, unknown>;
  for (const n of NAMES) {
    const v = n === "window" ? w : n === "IS_REACT_ACT_ENVIRONMENT" ? true : from[n];
    const value = n.endsWith("EventListener") || n === "scrollTo" ? (v as (...a: unknown[]) => unknown).bind(w) : v;
    Object.defineProperty(globalThis, n, { value, configurable: true, writable: true });
  }
}

beforeAll(async () => {
  for (const n of NAMES) saved.set(n, Object.getOwnPropertyDescriptor(globalThis, n));
  expose(new Window({ url: "http://127.0.0.1/ui" }));
  // react-dom は読み込むときに document の有無を見る
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ App } = await import("./app.tsx"));
  (await import("./center.tsx")).pace.pendingMs = 100;
});
afterAll(() => {
  for (const [n, d] of saved) {
    if (d) Object.defineProperty(globalThis, n, d);
    else delete (globalThis as Record<string, unknown>)[n];
  }
});

function serve(token?: string): void {
  const app = createApp(db, new ObjectStore(dir), { token });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const method = new URL(req.url).pathname.split("/").at(-1)!;
      calls.push(method);
      if (method === "RequestMark") await held;
      if (method === late) await Bun.sleep(150);
      if (method === refuse && spare-- <= 0) return new Response(JSON.stringify({ code, message: "no room" }), { status: 500, headers: { "content-type": "application/json" } });
      const res = await app.fetch(req);
      if (quick && method === "RequestMark") await agentMarks();
      return res;
    },
  });
}

beforeEach(async () => {
  calls = [];
  refuse = "";
  spare = 0;
  code = "internal";
  late = "";
  quick = false;
  held = undefined;
  db = openDb(":memory:");
  dir = await mkdtemp(join(tmpdir(), "ccx-ui-app-"));
});
afterEach(async () => {
  await React.act(async () => root?.unmount());
  root = undefined;
  await win?.happyDOM.close();
  void server?.stop(true);
  db.$client.close();
  await rm(dir, { recursive: true, force: true });
});

function put(id: string, at: number, payload: object, over: object = {}): void {
  seq += 1;
  ingest(db, [{ eventId: `u${seq}`, machine: "m1", user: "dev", seq, receivedAtMs: at, producer: Producer.CLAUDE_CODE_HOOK, payload: new TextEncoder().encode(JSON.stringify({ session_id: id, ...payload })), ...over }]);
}
const DAY = 86_400_000;
type Seed = { label?: string; archived?: boolean; turns?: number; agoMs?: number; machine?: string };
function session(id: string, o: Seed = {}): void {
  const at = Date.now() - (o.agoMs ?? DAY);
  const over = { machine: o.machine ?? "m1" };
  for (let i = 1; i <= (o.turns ?? 1); i++) {
    put(id, at + i * 10, { hook_event_name: "UserPromptSubmit", prompt: `q${i} of ${id}`, cwd: "/home/dev/.ccx/github.com/o/r/01X" }, over);
    put(id, at + i * 10 + 1, { hook_event_name: "Stop", last_assistant_message: `a${i} of ${id}`, cwd: "/home/dev/.ccx/github.com/o/r/01X" }, over);
  }
  mark(id, Boolean(o.archived), o.label ?? "", over);
}
const mark = (id: string, archived: boolean, label = "", over: object = {}, note?: string) =>
  put(id, Date.now(), { state: { archived, label, later: note === undefined ? null : { at: new Date().toISOString(), note } }, rev: ++seq }, { producer: Producer.CCX_SESSION_STATE, ...over });
const running = (...ids: string[]) => put("", Date.now(), { session_ids: ids }, { producer: Producer.CCX_AGENT_RUNNING });

/** 条件が満たされるまで、画面の仕事を進める */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await React.act(() => Bun.sleep(10));
  }
  throw new Error(`never: ${what}\n${text()}`);
}
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const main = () => $$("main").find((m) => !m.hidden) ?? document.body;
const text = () => main().textContent ?? "";
const rows = () => $$("main:not([hidden]) .row");
const names = () => rows().map((r) => r.querySelector(".name")!.textContent);
const button = (name: string, within: Element = main()) => [...within.querySelectorAll("button")].find((b) => b.textContent === name);
const click = (e: Element | undefined) => {
  if (!e) throw new Error(`nothing to click\n${text()}`);
  return React.act(async () => (e as HTMLElement).click());
};
async function go(hash: string): Promise<void> {
  await React.act(async () => {
    location.hash = hash;
    await Bun.sleep(5);
  });
}
async function type(sel: string, value: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>(sel)!;
  await React.act(async () => {
    // React は value の setter を差し替えて変化を見るので、元の setter で入れる
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("input", { bubbles: true }));
  });
}
async function open(hash = "", o: { token?: string; saved?: string } = {}): Promise<void> {
  serve(o.token);
  win = new Window({ url: `http://127.0.0.1:${server.port}/ui${hash}` });
  expose(win);
  if (o.saved) localStorage.setItem("ccx-center-token", o.saved);
  const div = document.body.appendChild(document.createElement("div"));
  await React.act(async () => {
    root = createRoot(div);
    root.render(<App />);
  });
}
/** m1 の ccx-agent のふりをして、待っている印の依頼を 1 つ片付ける */
const agentMarks = (ok = true): Promise<void> => React.act(() => finishOne(ok));
async function finishOne(ok: boolean): Promise<void> {
  const rpc = (m: string, body: object) =>
    fetch(`http://127.0.0.1:${server.port}/ccx.v1.MarkService/${m}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ request: { id: string; claimToken: string; off?: boolean; mark: string; note?: string; key: { sessionId: string } } }>);
  const { request: r } = await rpc("ClaimMark", { machine: "m1", user: "dev" });
  const later = r.mark === "SESSION_MARK_LATER";
  if (ok) mark(r.key.sessionId, !later && !r.off, "", {}, later && !r.off ? (r.note ?? "") : undefined);
  await rpc("FinishMark", { id: r.id, claimToken: r.claimToken, outcome: ok ? "MARK_OUTCOME_DONE" : "MARK_OUTCOME_FAILED", detail: ok ? "" : "disk full" });
}

test("the tabs split every session, each with its count, and a row says what the session was", async () => {
  session(uuid(1), { label: "herdr", turns: 2 });
  session(uuid(2));
  session(uuid(3), { archived: true, label: "over" });
  session(uuid(4), { label: "busy" });
  running(uuid(4));
  await open();
  await until("both rows", () => rows().length === 2);
  await until("the counts", () => $$("nav a").map((a) => a.textContent).join() === "未整理 2,あとで 0,動作中 1,終わり 1");
  const row = rows().find((r) => r.textContent!.includes("herdr"))!;
  for (const s of ["1 日前", "m1", "Claude Code", `q1 of ${uuid(1)}`, `a2 of ${uuid(1)}`, "2 往復", "o/r"]) expect(row.textContent).toContain(s);
  // a session without a label goes by what was asked first
  expect(names()).toContain(`q1 of ${uuid(2)}`);

  await go("#/running");
  await until("the running one", () => names().join() === "busy");
  expect(rows()[0]!.querySelectorAll("button")).toHaveLength(0);
  await go("#/done");
  await until("the done one", () => names().join() === "over");
  expect([...rows()[0]!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["未整理に戻す"]);
});

test("a search asks the center, narrows the counts too, and stays in the address", async () => {
  session(uuid(1), { label: "alpha" });
  session(uuid(2), { label: "beta" });
  session(uuid(3), { label: "beta done", archived: true });
  await open();
  await until("two rows", () => rows().length === 2);
  await type("input[type=search]", " beta ");
  await until("one row", () => names().join() === "beta");
  await until("the counts", () => $$("nav a").map((a) => a.textContent).join() === "未整理 1,あとで 0,動作中 0,終わり 1");
  expect(location.hash).toBe("#/unsorted?q=beta");
  await type("input[type=search]", "nothing like it");
  await until("no row", () => text().includes("当たるセッションはありません"));
});

test("opening a session right after typing stays there; the search goes on when back", async () => {
  session(uuid(1), { label: "alpha" });
  session(uuid(2), { label: "beta" });
  await open();
  await until("two rows", () => rows().length === 2);
  await type("input[type=search]", "beta");
  await go(`#/session/m1/dev/${uuid(1)}`);
  await React.act(() => Bun.sleep(400));
  expect(location.hash).toContain("#/session/");
  await go("#/unsorted");
  await until("the search", () => names().join() === "beta");
});

test("a failed mark does not hide the Open pressed after it", async () => {
  session(uuid(1), { label: "alpha" });
  running();
  await open();
  await until("the row", () => rows().length === 1);
  refuse = "RequestMark";
  await click(button("終わり"));
  await until("the refusal", () => text().includes("no room"));
  await click(button("続きを開く"));
  await until("it waits", () => text().includes("m1 の ccx-agent を待っています"));
  expect(text()).not.toContain("no room");
});

test("a token that stops being good brings the gate at the press, not at the next reading", async () => {
  session(uuid(1), { label: "alpha" });
  running();
  await open("", { token: TOKEN, saved: TOKEN });
  await until("the row", () => rows().length === 1);
  localStorage.setItem("ccx-center-token", "changed-elsewhere-0123");
  await click(button("終わり"));
  await until("the gate", () => document.body.textContent!.includes("断られました"));
});

test("a page at a time, up to the last session", async () => {
  for (let i = 1; i <= 60; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY + i * 1000 });
  await open();
  await until("the first page", () => rows().length === 50);
  expect(text()).toContain("60 件のうち 50 件");
  await click(button("さらに表示"));
  await until("all", () => rows().length === 60);
  expect(new Set(names()).size).toBe(60);
  expect(button("さらに表示")).toBeUndefined();
});

test("Done waits on the machine, then the row leaves and can be brought back", async () => {
  session(uuid(1), { label: "alpha" });
  session(uuid(2), { label: "beta" });
  running();
  await open();
  await until("two rows", () => rows().length === 2);
  const row = (name: string) => rows().find((r) => r.querySelector(".name")!.textContent === name)!;
  await click(button("終わり", row("alpha")));
  await until("it waits", () => row("alpha").textContent!.includes("m1 の ccx-agent を待っています"));
  // what is asked can be taken back while it waits
  expect(button("取り消す", row("alpha"))).toBeDefined();
  expect(button("終わり", row("beta"))!.disabled).toBe(false);

  await agentMarks();
  await until("the row left", () => names().join() === "beta");
  expect($$(".recent li").map((l) => l.textContent)).toEqual(["alpha終わりにしました未整理に戻す"]);
  await click(button("未整理に戻す"));
  // the session is on no list but the done one, so the strip says how the way back stands
  const strip = () => $$(".recent li").map((l) => l.textContent).join();
  await until("the way back waits", () => strip().includes("未整理に戻す依頼が"));
  await agentMarks(false);
  await until("it failed", () => strip() === "alpha未整理に戻せませんでした: disk full未整理に戻す");
  await click(button("未整理に戻す"));
  await until("it waits again", () => strip().includes("未整理に戻す依頼が"));
  await agentMarks();
  await until("it is back", () => rows().length === 2);
});

test("a mark done before the page saw it waiting still takes the row away at once", async () => {
  session(uuid(1), { label: "alpha" });
  session(uuid(2), { label: "beta" });
  running();
  await open();
  await until("the rows", () => rows().length === 2);
  quick = true;
  await click(button("終わり", rows().find((r) => r.textContent!.includes("alpha"))));
  await until("the row left", () => names().join() === "beta");
});

test("a mark the agent has taken no longer reads as waiting for it", async () => {
  session(uuid(1), { label: "alpha" });
  running();
  await open();
  await until("the row", () => rows().length === 1);
  await click(button("終わり"));
  await until("it waits", () => text().includes("ccx-agent を待っています"));
  await fetch(`http://127.0.0.1:${server.port}/ccx.v1.MarkService/ClaimMark`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"machine":"m1","user":"dev"}' });
  await until("it is taken", () => text().includes("m1 の ccx-agent が受け取りました"));
  expect(text()).not.toContain("ccx-agent を待っています");
});

test("what was just done goes by its name also when the list comes later", async () => {
  session(uuid(1), { label: "alpha" });
  running();
  await open();
  await until("the row", () => rows().length === 1);
  await click(button("終わり"));
  await agentMarks();
  await until("the row left", () => rows().length === 0);
  await React.act(async () => root!.unmount());
  void server.stop(true);

  late = "ListSessions";
  await open("#/done");
  await until("the strip", () => $$(".recent a").length === 1);
  expect(rows()).toHaveLength(0);
  await until("the row", () => rows().length === 1);
  expect($$(".recent a").map((a) => a.textContent)).toEqual(names());
});

test("what waits can be called off, and a done session can be put back from its tab", async () => {
  session(uuid(1), { label: "alpha" });
  session(uuid(2), { label: "over", archived: true });
  running();
  await open();
  await until("the row", () => rows().length === 1);
  await click(button("終わり"));
  await until("it waits", () => button("取り消す") !== undefined);
  await click(button("取り消す"));
  await until("the opposite waits", () => text().includes("未整理に戻す依頼が"));
  expect(button("終わり")!.disabled).toBe(false);
  await agentMarks();

  await go("#/done");
  await until("the done one", () => names().join() === "over");
  await click(button("未整理に戻す"));
  await until("it waits", () => text().includes("未整理に戻す依頼が"));
  await agentMarks();
  await until("it left", () => rows().length === 0);
});

test("a session goes to later with a word on what is next, which can be rewritten, and leaves it when done", async () => {
  session(uuid(1), { label: "alpha" });
  running();
  await open(`#/session/m1/dev/${uuid(1)}`);
  await until("the form", () => button("あとで") !== undefined);
  await type(".later input", " merge the PR ");
  await click(button("あとで"));
  await until("it waits", () => text().includes("「あとで」に入れる依頼が"));
  expect(document.querySelector(".later")).toBeNull();
  await agentMarks();
  await until("the note", () => text().includes("次にやるmerge the PR"));
  expect(button("書き直す")!.disabled).toBe(true);
  await type(".later input", "ask first");
  await click(button("書き直す"));
  await until("it waits", () => text().includes("「あとで」に入れる依頼が"));
  await agentMarks();

  await go("#/later");
  await until("the row", () => rows()[0]?.textContent!.includes("ask first") ?? false);
  expect(rows()[0]!.textContent).toContain("たった今に「あとで」");
  await until("the buttons", () => [...rows()[0]!.querySelectorAll("button")].map((b) => b.textContent).join() === "続きを開く,終わり,未整理に戻す");
  // calling off keeps it in later, with its note
  await click(button("終わり", rows()[0]));
  await until("it waits", () => button("取り消す") !== undefined);
  await click(button("取り消す"));
  await until("it is as it was", () => button("終わり") !== undefined);
  await agentMarks();
  await until("still there", () => rows()[0]?.textContent!.includes("ask first") ?? false);
  await click(button("終わり", rows()[0]));
  await until("it waits", () => rows()[0]!.textContent!.includes("終わりにする依頼が"));
  await agentMarks();
  await until("it left", () => rows().length === 0);
});

const box = (label: string) => document.querySelector<HTMLInputElement>(`main:not([hidden]) input[aria-label="${label} を選ぶ"]`)!;
const all = () => document.querySelector<HTMLInputElement>("main:not([hidden]) .many input")!;
const rpc = (m: string, body: object) =>
  fetch(`http://127.0.0.1:${server.port}/ccx.v1.MarkService/${m}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
/** center にある印の依頼: session の番号、印、外すかどうか */
const asked = async () => {
  const { requests } = (await rpc("ListMarkRequests", {})) as { requests: { mark: string; off?: boolean; key: { sessionId: string } }[] };
  return requests.map((r) => `${Number(r.key.sessionId.slice(-1))} ${r.mark.slice(13)} ${r.off === true}`).sort();
};
const pickedNames = () => $$("main:not([hidden]) .row.picked .name").map((n) => n.textContent);
const shiftClick = (e: Element) =>
  React.act(async () => void e.dispatchEvent(new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true })));

test("many are picked at once, a range with Shift, and marked together; so is the way back", async () => {
  // newest first: s1 .. s6
  for (let i = 1; i <= 6; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
  running();
  await open();
  await until("the rows", () => rows().length === 6);
  expect(button("まとめて終わり")).toBeUndefined();
  await click(box("s2"));
  await shiftClick(box("s5"));
  expect(pickedNames()).toEqual(["s2", "s3", "s4", "s5"]);
  await click(box("s3"));
  await click(all());
  expect(pickedNames()).toHaveLength(6);
  await click(box("s1"));
  expect(text()).toContain("5 件を選んでいます");
  await click(button("まとめて終わり"));
  await until("all asked", () => calls.filter((c) => c === "RequestMark").length === 5);
  await until("nothing picked", () => pickedNames().length === 0);
  for (let i = 0; i < 5; i++) await agentMarks();
  await until("one is left", () => names().join() === "s1");
  expect($$(".recent li").map((l) => l.textContent)).toEqual(["5 件終わりにしましたまとめて未整理に戻す"]);
  await click(button("まとめて未整理に戻す"));
  await until("all asked", () => calls.filter((c) => c === "RequestMark").length === 10);
  for (let i = 0; i < 5; i++) await agentMarks();
  await until("all are back", () => rows().length === 6);
});

test("a row that left the list and came back is not picked", async () => {
  for (let i = 1; i <= 3; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
  running();
  await open();
  await until("the rows", () => rows().length === 3);
  await click(box("s1"));
  await click(box("s2"));
  await type("input[type=search]", "s1");
  await until("only s1", () => names().join() === "s1");
  await type("input[type=search]", "");
  await until("all again", () => rows().length === 3);
  expect(pickedNames()).toEqual(["s1"]);
});

test("a token that stops being good brings the gate when many are asked for, and stops the rest", async () => {
  for (let i = 1; i <= 8; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
  running();
  await open("", { token: TOKEN, saved: TOKEN });
  await until("the rows", () => rows().length === 8);
  await click(all());
  localStorage.setItem("ccx-center-token", "changed-elsewhere-0123");
  await click(button("まとめて終わり"));
  await until("the gate", () => document.body.textContent!.includes("断られました"));
  // the first refusal is enough: what was still in line is not asked for
  expect(calls.filter((c) => c === "RequestMark").length).toBeLessThan(8);
});

test("what could not be asked for stays picked, with the reason; what left the list does not", async () => {
  for (let i = 1; i <= 3; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
  running();
  await open();
  await until("the rows", () => rows().length === 3);
  await click(all());
  refuse = "RequestMark";
  await click(button("まとめてあとで"));
  await until("the reason", () => text().includes("3 件は頼めませんでした") && text().includes("no room"));
  expect(pickedNames()).toHaveLength(3);
  refuse = "";
  running(uuid(2));
  await type("input[type=search]", "s");
  await until("s2 left", () => rows().length === 2);
  await click(button("まとめてあとで"));
  await until("two asked", () => calls.filter((c) => c === "RequestMark").length === 5);
});

test("what is picked or let go while many are being asked for stays so", async () => {
  for (let i = 1; i <= 3; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
  running();
  await open();
  await until("the rows", () => rows().length === 3);
  await click(box("s1"));
  await click(box("s2"));
  const { promise, resolve } = Promise.withResolvers<void>();
  held = promise;
  refuse = "RequestMark";
  await click(button("まとめて終わり"));
  await click(box("s2"));
  await click(box("s3"));
  await React.act(async () => resolve());
  // s2 failed as well, but was let go
  await until("the reason", () => text().includes("1 件は頼めませんでした"));
  expect(pickedNames()).toEqual(["s1", "s3"]);
  await click(box("s1"));
  expect(text()).not.toContain("頼めませんでした");
});

test("putting many back to unsorted calls off what waits to end one of them", async () => {
  for (let i = 1; i <= 2; i++) {
    session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
    mark(uuid(i), false, `s${i}`, {}, "");
  }
  running();
  await open("#/later");
  await until("the rows", () => rows().length === 2);
  await click(button("終わり", rows().find((r) => r.textContent!.includes("s1"))));
  await until("it waits", () => text().includes("終わりにする依頼が"));
  await click(all());
  await click(button("まとめて未整理に戻す"));
  await until("nothing picked", () => pickedNames().length === 0);
  expect(await asked()).toEqual(["1 ARCHIVED true", "1 LATER true", "2 LATER true"]);
});

test("putting many back knows of a request put elsewhere since the page last read them", async () => {
  session(uuid(1), { label: "s1" });
  mark(uuid(1), false, "s1", {}, "");
  running();
  await open("#/later");
  await until("the row", () => rows().length === 1);
  await rpc("RequestMark", { key: { machine: "m1", user: "dev", sessionId: uuid(1) }, mark: "SESSION_MARK_ARCHIVED" });
  await click(all());
  await click(button("まとめて未整理に戻す"));
  await until("nothing picked", () => pickedNames().length === 0);
  expect(await asked()).toEqual(["1 ARCHIVED true", "1 LATER true"]);
});

test("putting many back finds a request behind a thousand newer ones", async () => {
  session(uuid(1), { label: "s1" });
  mark(uuid(1), false, "s1", {}, "");
  running();
  await open("#/done");
  await rpc("RequestMark", { key: { machine: "m1", user: "dev", sessionId: uuid(1) }, mark: "SESSION_MARK_ARCHIVED" });
  const [row] = db.select().from(markRequests).all();
  const later = Array.from({ length: 1000 }, (_, i) => ({ ...row!, id: `n${i}`, sessionId: uuid(1000 + i), requestedAtMs: row!.requestedAtMs + 1 + i }));
  for (let i = 0; i < later.length; i += 100) db.insert(markRequests).values(later.slice(i, i + 100)).run();
  await go("#/later");
  await until("the row", () => rows().length === 1);
  await click(all());
  await click(button("まとめて未整理に戻す"));
  await until("nothing picked", () => pickedNames().length === 0);
  const { requests } = (await rpc("ListMarkRequests", { sessionId: uuid(1) })) as { requests: { mark: string; off?: boolean }[] };
  expect(requests.map((r) => `${r.mark.slice(13)} ${r.off === true}`).sort()).toEqual(["ARCHIVED true", "LATER true"]);
});

test("when only some can be brought back at once, it says how many could not, and why", async () => {
  for (let i = 1; i <= 5; i++) session(uuid(i), { label: `s${i}`, agoMs: DAY * i });
  running();
  await open();
  await until("the rows", () => rows().length === 5);
  await click(all());
  await click(button("まとめて終わり"));
  await until("all asked", () => calls.filter((c) => c === "RequestMark").length === 5);
  for (let i = 0; i < 5; i++) await agentMarks();
  await until("the strip", () => button("まとめて未整理に戻す") !== undefined);
  refuse = "RequestMark";
  spare = 3;
  await click(button("まとめて未整理に戻す"));
  await until("the rest is told", () => text().includes("2 件は頼めませんでした: [internal] no room"));
  await until("the way back for them", () => $$(".recent button").filter((b) => b.textContent === "未整理に戻す").length === 2);
  expect(text()).toContain("2 件は頼めませんでした: [internal] no room");
  refuse = "";
  await click($$(".recent button").find((b) => b.textContent === "未整理に戻す"));
  await until("asked", () => !text().includes("頼めませんでした"));
});

test("putting many back also undoes a mark the agent is setting while another waits behind it", async () => {
  session(uuid(1), { label: "s1" });
  mark(uuid(1), false, "s1", {}, "");
  running();
  const key = { machine: "m1", user: "dev", sessionId: uuid(1) };
  await open("#/later");
  await until("the row", () => rows().length === 1);
  await rpc("RequestMark", { key, mark: "SESSION_MARK_ARCHIVED" });
  await rpc("ClaimMark", { machine: "m1", user: "dev" });
  await rpc("RequestMark", { key, mark: "SESSION_MARK_LATER" });
  await click(all());
  await click(button("まとめて未整理に戻す"));
  await until("nothing picked", () => pickedNames().length === 0);
  expect(await asked()).toEqual(["1 ARCHIVED false", "1 ARCHIVED true", "1 LATER false", "1 LATER true"]);
});

test("a mark that failed, or that the center refused, says why on its row and can be asked for again", async () => {
  session(uuid(1), { label: "alpha" });
  running();
  await open();
  await until("the row", () => rows().length === 1);
  refuse = "RequestMark";
  await click(button("終わり"));
  await until("the refusal", () => text().includes("no room"));
  refuse = "";
  await click(button("終わり"));
  await until("it waits", () => text().includes("待っています"));
  await agentMarks(false);
  await until("the failure", () => text().includes("終わりにできませんでした: disk full"));
  expect(button("終わり")!.disabled).toBe(false);
});

test("Open puts a request, and is off where ccx cannot open", async () => {
  session(uuid(1), { label: "here" });
  session("excited-giraffe", { label: "devin" });
  session(uuid(2), { label: "away", machine: "m2" });
  running();
  await open();
  await until("the rows", () => rows().length === 3);
  const row = (name: string) => rows().find((r) => r.querySelector(".name")!.textContent === name)!;
  expect(button("続きを開く", row("devin"))!.disabled).toBe(true);
  expect(row("devin").textContent).toContain("Devin のセッションは");
  expect(button("続きを開く", row("away"))!.disabled).toBe(true);
  expect(row("away").textContent).toContain("m2 から 5 分以上知らせが無く");
  await click(button("続きを開く", row("here")));
  await until("it waits", () => row("here").textContent!.includes("m1 の ccx-agent を待っています"));
  expect(button("続きを開く", row("here"))!.disabled).toBe(true);
  expect(calls).toContain("RequestResume");
});

test("why a session cannot be opened now comes before how an older try went", async () => {
  session(uuid(1), { label: "away", machine: "m2" });
  await open();
  await until("the row", () => rows().length === 1);
  const rpc = (m: string, body: object) =>
    fetch(`http://127.0.0.1:${server.port}/ccx.v1.ResumeService/${m}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ request: { id: string; claimToken: string } }>);
  await rpc("RequestResume", { key: { machine: "m2", user: "dev", sessionId: uuid(1) } });
  const { request: r } = await rpc("ClaimResume", { machine: "m2", user: "dev" });
  await rpc("FinishResume", { id: r.id, claimToken: r.claimToken, outcome: "RESUME_OUTCOME_FAILED", detail: "no pane", exitCode: 1 });
  await React.act(async () => root?.unmount());
  const div = document.body.appendChild(document.createElement("div"));
  await React.act(async () => {
    root = createRoot(div);
    root.render(<App />);
  });
  await until("the row", () => rows().length === 1 && calls.filter((c) => c === "ListResumeRequests").length > 1);
  await React.act(() => Bun.sleep(100));
  expect(text()).toContain("m2 から 5 分以上知らせが無く");
  expect(text()).not.toContain("no pane");
});

test("a session longer than the page can read says so", async () => {
  session(uuid(1), { turns: 1002 });
  await open(`#/session/m1/dev/${uuid(1)}`);
  await until("the note", () => text().includes("この前に 902 往復あります"));
  await click(button("前の往復も読む"));
  await until("the end of it", () => text().includes("この前に 2 往復あります。この画面で読めるのは"));
});

test("the detail shows how it began and where it stopped, and opens the turns between", async () => {
  session(uuid(1), { label: "long", turns: 9 });
  put(uuid(1), Date.now() - 1000, { hook_event_name: "SessionEnd", reason: "logout" });
  running();
  await open("#/done?q=x");
  await go(`#/session/m1/dev/${uuid(1)}`);
  await until("the turns", () => text().includes("途中の 4 往復を開く"));
  const asks = () => $$("main:not([hidden]) .say:not(.answer) .body").map((b) => b.textContent!.split(" ")[0]);
  expect(asks()).toEqual(["q1", "q6", "q7", "q8", "q9"]);
  expect(text()).toContain("ログアウトした");
  await click(button("途中の 4 往復を開く"));
  expect(asks()).toEqual(["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q9"]);
  // back to the list it was opened from
  expect(document.querySelector<HTMLAnchorElement>("main:not([hidden]) a")!.getAttribute("href")).toBe("#/done?q=x");
});

test("a session longer than one answer says how much came before, and reads it when asked", async () => {
  session(uuid(1), { turns: 103 });
  await open(`#/session/m1/dev/${uuid(1)}`);
  await until("the note", () => text().includes("この前に 3 往復あります"));
  // a reading that fails leaves what is there, and can be asked for again
  refuse = "GetSession";
  code = "failed_precondition";
  await click(button("前の往復も読む"));
  await until("the reason", () => text().includes("no room"));
  expect(text()).toContain("この前に 3 往復あります");
  refuse = "";
  late = "GetSession";
  await click(button("前の往復も読む"));
  await until("it reads", () => button("前の往復も読む")?.disabled === true);
  expect(text()).not.toContain("この画面で読めるのは");
  await until("from the start", () => text().includes("途中の 98 往復を開く"));
  expect(text()).toContain(`q1 of ${uuid(1)}`);
});

test("a session the center does not know says so", async () => {
  await open(`#/session/m1/dev/${uuid(9)}`);
  await until("the error", () => text().includes("no session"));
});

test("the token is asked for only when the center refuses, and a wrong one is not kept", async () => {
  session(uuid(1), { label: "alpha" });
  await open("", { token: TOKEN, saved: "an-old-token-0123456789" });
  await until("the gate", () => document.body.textContent!.includes("断られました"));
  expect(localStorage.getItem("ccx-center-token")).toBeNull();
  await type("input[type=password]", TOKEN);
  await click(button("使う", document.body));
  await until("the row", () => rows().length === 1);
  expect(localStorage.getItem("ccx-center-token")).toBe(TOKEN);
  await click(button("token を忘れる"));
  await until("the gate again", () => document.body.textContent!.includes("token を求めています"));
  expect(document.body.textContent).not.toContain("alpha");
});
