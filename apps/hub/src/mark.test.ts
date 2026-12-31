/** MarkService: 人が置いた印の依頼を、そのマシンの ccx-agent が取りに来て結果を返す。HTTP で往復させ、時計は固定する */

import { createClient, Code, ConnectError } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentKind } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { MarkOutcome, MarkService, SessionMark } from "@ccx/proto/ccx/v1/mark_pb.ts";

import { openDb, type Db } from "./db/open.ts";
import { MARK_LEASE_MS } from "./mark.ts";
import { ObjectStore } from "./objects.ts";
import { createApp } from "./server.ts";
import { ingest } from "./store.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const T0 = 1_800_000_000_000;
const DAY = 86_400_000;

let server: ReturnType<typeof Bun.serve>;
let db: Db;
let objectsDir: string;
let now = T0;
let client: ReturnType<typeof createClient<typeof MarkService>>;

const serve = (agentToken?: string) => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, new ObjectStore(objectsDir), { now: () => now, agentToken }).fetch });
  client = createClient(MarkService, createConnectTransport({ baseUrl: `http://127.0.0.1:${server.port}`, httpVersion: "1.1" }));
};

beforeEach(async () => {
  now = T0;
  db = openDb(":memory:");
  objectsDir = await mkdtemp(join(tmpdir(), "ccx-mark-objects-"));
  serve();
});

afterEach(async () => {
  void server.stop(true);
  db.$client.close();
  await rm(objectsDir, { recursive: true, force: true });
});

const ask = async (sessionId = A, off = false, machine = "m1") =>
  (await client.requestMark({ key: { machine, user: "dev", sessionId }, mark: SessionMark.ARCHIVED, off })).request!;
const claim = async (machine = "m1") => (await client.claimMark({ machine, user: "dev" })).request;
const finish = (r: { id: string; claimToken: string }, outcome = MarkOutcome.DONE, detail = "") =>
  client.finishMark({ id: r.id, claimToken: r.claimToken, outcome, detail });
const list = async (q = {}) => (await client.listMarkRequests(q)).requests;
const code = (p: Promise<unknown>) => p.then(() => "ok" as const, (e: unknown) => ConnectError.from(e).code);

test("マシンが何日も止まっていても依頼は残り、戻った agent が取って結果を返す", async () => {
  const asked = await ask();
  expect(asked).toMatchObject({ key: { machine: "m1", user: "dev", sessionId: A, agent: AgentKind.CLAUDE_CODE }, mark: SessionMark.ARCHIVED, off: false });
  now += 30 * DAY;
  expect(await claim("m2")).toBeUndefined();
  const got = (await claim())!;
  expect(got.id).toBe(asked.id);
  expect(Number(got.requestedAt!.seconds)).toBe(T0 / 1000);
  expect(await claim()).toBeUndefined();
  expect((await finish(got, MarkOutcome.FAILED, "why")).request).toMatchObject({ outcome: MarkOutcome.FAILED, detail: "why" });
  expect(await claim()).toBeUndefined();
  // 終わった後の依頼は新しいもの
  expect((await ask()).id).not.toBe(asked.id);
});

test("取られる前に取り消すと、その依頼が外す依頼に変わる。付け直せば、今の時刻の依頼に戻る", async () => {
  const first = await ask();
  now += 1000;
  expect(await ask(A, true)).toMatchObject({ id: first.id, off: true });
  now += 1000;
  const again = await ask();
  expect(again).toMatchObject({ id: first.id, off: false });
  expect(Number(again.requestedAt!.seconds)).toBe(T0 / 1000 + 2);
  expect(await list()).toHaveLength(1);
});

test("実行中の依頼と同じ内容はそれを返し、逆の内容は、それが終わるまで渡さない", async () => {
  await ask();
  const on = (await claim())!;
  expect(await ask()).toMatchObject({ id: on.id, claimToken: "" });
  const off = await ask(A, true);
  expect(off.id).not.toBe(on.id);
  // 別の session の依頼は待たせない
  const other = await ask(B);
  expect((await claim())!.id).toBe(other.id);
  expect(await claim()).toBeUndefined();
  await finish(on);
  expect(await claim()).toMatchObject({ id: off.id, off: true });
});

test("実行中のあいだに外す・付けると言い直しても、残るのは最後の内容の依頼 1 件", async () => {
  await ask();
  const running = (await claim())!;
  const off = await ask(A, true);
  now += 1000;
  expect(await ask()).toMatchObject({ id: off.id, off: false });
  await finish(running, MarkOutcome.FAILED, "used since");
  const last = (await claim())!;
  expect(last).toMatchObject({ id: off.id, off: false });
  expect(Number(last.requestedAt!.seconds)).toBe(T0 / 1000 + 1);
  await finish(last);
  expect(await claim()).toBeUndefined();
});

test("取ったまま落ちた agent の依頼は、180 秒後に置かれた順のまま取り直せて、古い結果は断る", async () => {
  await ask();
  const dead = (await claim())!;
  const off = await ask(A, true);
  now += MARK_LEASE_MS - 1;
  expect(await claim()).toBeUndefined();
  now += 1;
  const again = (await claim())!;
  expect(again.id).toBe(dead.id);
  expect(await claim()).toBeUndefined();
  expect(await code(finish(dead))).toBe(Code.FailedPrecondition);
  await finish(again);
  expect(await code(finish(again))).toBe(Code.FailedPrecondition);
  expect((await claim())!.id).toBe(off.id);
});

test("一覧は終わっていないものが先で、絞れて、claim_token を出さない", async () => {
  await ask(A);
  now += DAY;
  await ask(B, false, "m2");
  await finish((await claim("m2"))!);
  now += DAY;
  await ask("excited-giraffe");
  await claim();
  expect((await list()).map((r) => r.key!.sessionId)).toEqual(["excited-giraffe", A, B]);
  expect((await list()).map((r) => r.claimToken)).toEqual(["", "", ""]);
  expect((await list({ limit: 1 }))).toHaveLength(1);
  expect((await list({ sessionId: A.toUpperCase() })).map((r) => r.key!.sessionId)).toEqual([A]);
  expect((await list({ machine: "m2", user: "dev" }))).toHaveLength(1);
  expect((await list({ user: "alice" }))).toHaveLength(0);
});

test("session id でないもの、知らない印、宛先の無い依頼、結果の無い Finish は断る", async () => {
  const key = { machine: "m1", user: "dev", sessionId: A };
  for (const bad of [{ key: { ...key, sessionId: "--off" }, mark: 1 }, { key: { ...key, machine: "" }, mark: 1 }, { key: { ...key, user: "" }, mark: 1 }, { key, mark: 0 }, { key, mark: 9 }, { mark: 1 }]) {
    expect(await code(client.requestMark(bad))).toBe(Code.InvalidArgument);
  }
  const r = await ask();
  expect(await code(client.claimMark({ machine: "m1" }))).toBe(Code.InvalidArgument);
  expect(await code(client.finishMark({ id: r.id, outcome: MarkOutcome.DONE }))).toBe(Code.FailedPrecondition);
  expect(await code(client.finishMark({ id: r.id }))).toBe(Code.InvalidArgument);
  expect(await code(client.finishMark({ id: "none", outcome: MarkOutcome.DONE }))).toBe(Code.NotFound);
});

test("置いたとき、起こす宛先を報告している agent を起こす", async () => {
  const hits: string[] = [];
  const agent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (hits.push(new URL(req.url).pathname), Response.json({})) });
  try {
    void server.stop(true);
    serve("agent-token-for-tests-0123456789");
    const payload = new TextEncoder().encode(JSON.stringify({ session_ids: [], api_url: `http://127.0.0.1:${agent.port}` }));
    ingest(db, [{ eventId: "r1", machine: "m1", user: "dev", seq: 1, receivedAtMs: now, producer: 3, payload }], now);
    await ask();
    for (let i = 0; i < 100 && hits.length === 0; i++) await Bun.sleep(5);
    expect(hits).toEqual(["/ccx.v1.AgentService/Wake"]);
  } finally {
    void agent.stop(true);
  }
});

const later = async (note = "", off = false) =>
  (await client.requestMark({ key: { machine: "m1", user: "dev", sessionId: A }, mark: SessionMark.LATER, off, note })).request!;

test("付ける依頼は待っているどの印にも取って代わる。外す依頼が消すのは同じ印の依頼だけ", async () => {
  const first = await ask();
  expect(await later("next")).toMatchObject({ id: first.id, mark: SessionMark.LATER, note: "next", off: false });
  expect(await ask()).toMatchObject({ id: first.id, mark: SessionMark.ARCHIVED, note: "" });
  // 「終わり」が待っているところで「あとで」を外しても、「終わり」は残る
  const off = await later("", true);
  expect(off.id).not.toBe(first.id);
  expect((await claim())!).toMatchObject({ id: first.id, mark: SessionMark.ARCHIVED });
});

test("同じ session の印は、種類が違っても 1 つずつ順に渡す", async () => {
  await ask();
  const running = (await claim())!;
  const next = await later("next");
  expect(next.id).not.toBe(running.id);
  expect(await claim()).toBeUndefined();
  // 同じ印でも、添えた 1 行が違えば別の依頼
  await finish(running);
  const on = (await claim())!;
  expect(on.id).toBe(next.id);
  expect((await later("next")).id).toBe(next.id);
  expect((await later("other")).id).not.toBe(next.id);
});

test("note は later を付けるときだけで、1 行に限る", async () => {
  const req = (over: object) => code(client.requestMark({ key: { machine: "m1", user: "dev", sessionId: A }, mark: SessionMark.LATER, ...over }));
  expect(await req({ note: "x".repeat(500) })).toBe("ok");
  for (const over of [{ note: "x".repeat(501) }, { note: "a\nb" }, { note: "x", off: true }, { note: "x", mark: SessionMark.ARCHIVED }]) expect(await req(over)).toBe(Code.InvalidArgument);
});
