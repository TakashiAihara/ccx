import { afterEach, beforeEach, expect, test } from "bun:test";

import { UI_SCRIPT } from "./ui.ts";

// ページの script を、使っている分だけの偽の DOM の上で動かす。見るのは、いつ何を center に聞き、答えのどれを画面に
// 残すか。見た目はここでは見ない (ブラウザで確かめる)
class El {
  children: El[] = [];
  parent: El | null = null;
  hidden = false;
  disabled = false;
  value = "";
  className = "";
  title = "";
  private text = "";
  private on: Record<string, (() => void)[]> = {};
  get textContent(): string {
    return this.children.length > 0 ? this.children.map((c) => c.textContent).join("") : this.text;
  }
  set textContent(v: string) {
    this.children = [];
    this.text = v;
  }
  append(...els: El[]) {
    for (const e of els) this.insertBefore(e, null);
  }
  insertBefore(e: El, before: El | null) {
    e.remove();
    e.parent = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, e);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  focus() {}
  addEventListener(name: string, f: () => void) {
    (this.on[name] ??= []).push(f);
  }
  fire(name: string) {
    for (const f of this.on[name] ?? []) f();
  }
}

const REQUEST = { id: "r1", key: { machine: "m1", user: "u", sessionId: "1" }, requestedAt: "2026-12-28T00:00:00Z" };
type Req = { query: string; limit: number; pageToken: string };
type Answer = { sessions?: unknown[]; nextPageToken?: string; totalSize?: number };

let ids: Record<string, El>;
let asked: Req[];
let answer: (r: Req) => Answer | Promise<Answer>;
let timers: { f: () => void; ms: number }[];

const session = (id: string, over: object = {}) => ({ key: { machine: "m1", user: "u", sessionId: id, agent: "AGENT_KIND_CLAUDE_CODE" }, liveness: "LIVENESS_STOPPED", state: { label: `L${id}` }, ...over });
/** total 件ある center。page_token は次の番号 */
const center =
  (total: number) =>
  (r: Req): Answer => {
    const from = Number(r.pageToken || 0);
    const to = Math.min(total, from + r.limit);
    return { sessions: Array.from({ length: to - from }, (_, i) => session(String(from + i))), nextPageToken: to < total ? String(to) : undefined, totalSize: total };
  };
const settle = () => Bun.sleep(5);
const shown = () => ids.rows!.children.length;
/** 予約された timer のうち、この長さのものを動かす */
function tick(ms: number) {
  const due = timers.filter((t) => t.ms === ms);
  timers = timers.filter((t) => t.ms !== ms);
  for (const t of due) t.f();
}

beforeEach(() => {
  ids = {};
  asked = [];
  timers = [];
  answer = center(3);
});
afterEach(() => {
  timers = [];
});

async function open() {
  const document = { getElementById: (id: string) => (ids[id] ??= new El()), createElement: () => new El(), addEventListener() {}, visibilityState: "visible" };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const fetch = async (path: string, init: { body: string }) => {
    if (!path.endsWith("/ListSessions")) return new Response(JSON.stringify({ requests: [REQUEST] }));
    const r = JSON.parse(init.body) as Req;
    asked.push(r);
    return new Response(JSON.stringify(await answer(r)));
  };
  const setTimeout = (f: () => void, ms: number) => {
    timers.push({ f, ms });
    return f;
  };
  const clearTimeout = (f: unknown) => {
    timers = timers.filter((t) => t.f !== f);
  };
  new Function("document", "localStorage", "fetch", "setTimeout", "clearTimeout", "setInterval", UI_SCRIPT)(document, localStorage, fetch, setTimeout, clearTimeout, () => 0);
  await settle();
}
async function type(text: string) {
  ids.search!.value = text;
  ids.search!.fire("input");
  tick(250);
  await settle();
}

test("the first list asks for one page, with machines that stopped reporting", async () => {
  await open();
  expect(asked).toEqual([{ stoppedOnly: true, includeUnknown: true, query: "", limit: 100, pageToken: "" }] as unknown as Req[]);
  expect(shown()).toBe(3);
  expect(ids["list-msg"]!.textContent).toBe("3 sessions");
  expect(ids.more!.hidden).toBe(true);
});

test("Show more adds a page, up to the last session", async () => {
  answer = center(250);
  await open();
  expect([shown(), ids.more!.hidden, ids["list-msg"]!.textContent]).toEqual([100, false, "100 of 250 sessions"]);
  for (const want of [200, 250]) {
    ids.more!.fire("click");
    await settle();
    expect(shown()).toBe(want);
  }
  expect([ids.more!.hidden, ids["list-msg"]!.textContent]).toEqual([true, "250 sessions"]);
});

test("more rows than one answer holds are read over several, each from where the last ended", async () => {
  answer = center(5000);
  await open();
  for (let i = 0; i < 10; i++) ids.more!.fire("click");
  await settle();
  expect(shown()).toBe(1100);
  expect(asked.slice(-2).map((r) => [r.limit, r.pageToken])).toEqual([
    [1000, ""],
    [100, "1000"],
  ]);
});

test("a search stops a long read after the answer in hand", async () => {
  answer = center(5000);
  await open();
  for (let i = 0; i < 9; i++) ids.more!.fire("click");
  await settle();
  let release = () => {};
  answer = (r) => (r.query === "" ? new Promise((ok) => (release = () => ok(center(5000)(r)))) : center(3)(r));
  ids.more!.fire("click");
  await type("x");
  const before = asked.length;
  release();
  await settle();
  expect(asked.slice(before).map((r) => r.query)).toEqual(["x"]);
  expect(shown()).toBe(3);
});

test("the search goes to the center and starts again from one page", async () => {
  answer = center(250);
  await open();
  ids.more!.fire("click");
  await settle();
  await type(" 原因 ");
  expect(asked.at(-1)).toMatchObject({ query: "原因", limit: 100 });
  answer = () => ({});
  await type("zzz");
  expect([shown(), ids["list-msg"]!.textContent]).toEqual([0, "no session matches"]);
});

test("an answer to an older search is dropped, and the newest search is asked", async () => {
  await open();
  const held: Record<string, () => void> = {};
  answer = (r) => new Promise((ok) => (held[r.query] = () => ok({ sessions: [session(r.query)], totalSize: 1 })));
  const titles = () => ids.rows!.children.map((r) => r.children.at(-1)!.title);
  await type("slow");
  await type("fast");
  // one read at a time: "fast" waits for "slow"
  expect(asked.at(-1)!.query).toBe("slow");
  held.slow!();
  await settle();
  expect(titles()).toEqual(["0", "1", "2"]);
  expect(asked.at(-1)!.query).toBe("fast");
  held.fast!();
  await settle();
  expect(titles()).toEqual(["fast"]);
});

test("a request keeps its session's label while a search hides the session, and drops it once the label is gone", async () => {
  const label = () => ids.recent!.children[0]!.children[1]!.textContent;
  await open();
  expect(label()).toBe("L1");
  answer = () => ({});
  await type("zzz");
  expect(label()).toBe("L1");
  answer = () => ({ sessions: [session("1", { state: {} })], totalSize: 1 });
  await type("");
  expect(label()).toBe("-");
});

test("a session on a machine that stopped reporting is listed, with Open off and the reason", async () => {
  // not "1": its request is still waiting, which turns Open off by itself
  answer = () => ({ sessions: [session("5"), session("6", { liveness: undefined })], totalSize: 2 });
  await open();
  const open_ = ids.rows!.children.map((r) => r.children[0]!.children);
  expect(open_.map(([btn]) => btn!.disabled)).toEqual([false, true]);
  expect(open_[1]![1]!.textContent).toContain("m1 has not reported");
});
