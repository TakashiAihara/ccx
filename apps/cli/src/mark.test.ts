/**
 * `ccx session mark --machine` と `--if-unused-since`。CLI を子プロセスで走らせ、本物の center と往復させる。
 * 相手のマシンの ccx-agent の代わりは、同じ center に client で話すこのテスト
 */

import { createClient } from "@connectrpc/connect";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb } from "@ccx/hub/src/db/open.ts";
import { ObjectStore } from "@ccx/hub/src/objects.ts";
import { createApp } from "@ccx/hub/src/server.ts";
import { ingest } from "@ccx/hub/src/store.ts";
import { Producer } from "@ccx/proto/ccx/v1/ingest_pb.ts";
import { MarkOutcome, MarkService, SessionMark } from "@ccx/proto/ccx/v1/mark_pb.ts";

import { centerTransport } from "./fleet.ts";
import { markRemote, tellMark } from "./mark-remote.ts";

const CLI = join(import.meta.dir, "index.ts");
const A = "0f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
const B = "1f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";

let home: string;
let db: ReturnType<typeof openDb>;
let server: ReturnType<typeof Bun.serve>;
let agent: ReturnType<typeof createClient<typeof MarkService>>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ccx-mark-"));
  db = openDb(":memory:");
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, new ObjectStore(join(home, "objects"))).fetch });
  agent = createClient(MarkService, centerTransport({ url: `http://127.0.0.1:${server.port}` }));
});
afterEach(async () => {
  void server.stop(true);
  db.$client.close();
  await rm(home, { recursive: true, force: true });
});

const mark = (args: string[], env: Record<string, string> = {}) => session(["mark", ...args], env);
async function session(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", CLI, "session", ...args], {
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: home,
      CLAUDE_CODE_SESSION_ID: "",
      CCX_CONFIG: join(home, "absent.toml"),
      XDG_CONFIG_HOME: join(home, "xdg"),
      CCX_HUB_URL: `http://127.0.0.1:${server.port}`,
      CCX_HUB_TOKEN: "",
      CCX_MACHINE: "here",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
    cwd: home,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}
const archived = (id: string) => existsSync(join(home, "sessions", id, "archived"));
/** m2 の agent が依頼を取り、結果を返す */
async function answer(outcome: MarkOutcome, detail = "") {
  for (;;) {
    const { request } = await agent.claimMark({ machine: "m2", user: "dev" });
    if (request) return (await agent.finishMark({ id: request.id, claimToken: request.claimToken, outcome, detail })).request!;
    await Bun.sleep(20);
  }
}

test("別のマシンの印は center に頼み、手元には書かない。付いたと返れば exit 0", async () => {
  const [r, got] = await Promise.all([mark(["archived", A.toUpperCase(), "--off", "-m", "m2", "-u", "dev"]), answer(MarkOutcome.DONE)]);
  expect(got).toMatchObject({ key: { machine: "m2", user: "dev", sessionId: A }, off: true });
  expect(r).toMatchObject({ code: 0, stdout: `archived off  ${A} on m2\n`, stderr: "" });
  expect(existsSync(join(home, "sessions"))).toBe(false);
});

test("相手が付けなかったら、その理由と exit 1。他の id は続ける", async () => {
  const run = mark(["archived", A, B, "-m", "m2", "-u", "dev", "--json"]);
  const first = await answer(MarkOutcome.FAILED, "it is running");
  await answer(MarkOutcome.DONE);
  const r = await run;
  expect(r.code).toBe(1);
  expect(r.stderr).toBe(`(${first.key!.sessionId} on m2: not written: it is running)\n`);
  expect((JSON.parse(r.stdout) as { key: { sessionId: string } }[]).map((x) => x.key.sessionId)).toEqual([A, B]);
});

test("マシンが取りに来なければ、待っている依頼をそのまま返す (依頼は center に残る)", async () => {
  const r = await markRemote({ center: agent, key: { machine: "away", user: "dev", sessionId: A }, mark: SessionMark.ARCHIVED, off: false, note: "", waitMs: 30, pollMs: 5 });
  expect(r.finishedAt).toBeUndefined();
  expect(tellMark(r)).toEqual({ line: `archived on  ${A} on away: waiting on the center until that machine's ccx-agent takes it`, failed: false });
  const taken = (await agent.claimMark({ machine: "away", user: "dev" })).request!;
  expect(taken.id).toBe(r.id);
  expect(tellMark(taken).line).toContain("has taken it");
});

test("別のマシンには、完全な id で、archived と later だけを頼める", async () => {
  for (const [args, why] of [
    [["archived", "0f9a"], "not a full session id"],
    [["archived"], "give the full session id"],
    [["pinned", A], "only archived"],
  ] as const) {
    const r = await mark([...args, "-m", "m2"]);
    expect([r.code, r.stderr.includes(why)]).toEqual([1, true]);
  }
  expect((await mark(["archived", A, "-m", "m2"], { CCX_HUB_URL: "" })).code).toBe(3);
  expect((await agent.listMarkRequests({})).requests).toHaveLength(0);
});

test("--if-unused-since は、その後に使われた session と動いている session に付けない", async () => {
  const project = join(home, "projects", "p");
  await mkdir(project, { recursive: true });
  await Bun.write(join(project, `${A}.jsonl`), "{}\n");
  const used = new Date("2026-12-01T00:00:00Z");
  await utimes(join(project, `${A}.jsonl`), used, used);

  const late = await mark(["archived", A, "--if-unused-since", "2026-11-30T00:00:00Z"]);
  expect([late.code, late.stderr.includes("was used after 2026-11-30"), archived(A)]).toEqual([1, true, false]);

  await mkdir(join(home, "sessions"), { recursive: true });
  await Bun.write(join(home, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: A }));
  const running = await mark(["archived", A, "--if-unused-since", "2026-12-02T00:00:00Z"]);
  expect([running.code, running.stderr.includes("is running"), archived(A)]).toEqual([1, true, false]);
  await rm(join(home, "sessions", `${process.pid}.json`));

  expect((await mark(["archived", A, "--if-unused-since", "2026-12-02T00:00:00Z"])).code).toBe(0);
  // transcript が消えていれば、使われたとは言えない
  expect((await mark(["archived", B, "--if-unused-since", "2026-12-02T00:00:00Z"])).code).toBe(0);
  expect([archived(A), archived(B)]).toEqual([true, true]);
  expect((await mark(["archived", B, "--if-unused-since", "soon"])).code).toBe(1);
});

test("later は時刻と 1 行を添えて残り、別のマシンにも頼める。--note は later を付けるときだけ", async () => {
  const later = join(home, "sessions", A, "later");
  const here = await mark(["later", A, "--note", "PR を merge する"]);
  expect(here).toMatchObject({ code: 0, stdout: `later on  ${A}\n` });
  expect(await Bun.file(later).text()).toMatch(/^\d{4}-.*Z\nPR を merge する\n$/);
  expect((await mark(["archived", A])).code).toBe(0);
  expect([existsSync(later), archived(A)]).toEqual([false, true]);

  const [r, got] = await Promise.all([mark(["later", B, "--note", "next", "-m", "m2", "-u", "dev"]), answer(MarkOutcome.DONE)]);
  expect(got).toMatchObject({ mark: SessionMark.LATER, note: "next", off: false });
  expect(r.stdout).toBe(`later on  ${B} on m2\n`);

  for (const args of [["archived", A, "--note", "x"], ["later", A, "--off", "--note", "x"]]) {
    const bad = await mark(args);
    expect([bad.code, bad.stderr.includes("--note goes with setting later")]).toEqual([1, true]);
  }
});

test("付かない note は、別のマシンに頼む前に理由を言って断る", async () => {
  for (const note of ["two\nlines", "x".repeat(501)]) {
    const r = await mark(["later", B, "--note", note, "-m", "m2", "-u", "dev"]);
    expect([r.code, r.stderr.includes("invalid note"), r.stderr.includes("did not answer")]).toEqual([1, true, false]);
  }
  expect((await agent.listMarkRequests({})).requests).toEqual([]);
});

test("別のマシンの session の「あとで」は、時刻も 1 行も ls に出る", async () => {
  const at = "2026-12-30T01:02:03.000Z";
  const put = (seq: number, producer: Producer, payload: object) =>
    ingest(db, [{ eventId: `e${seq}`, machine: "m2", user: "dev", seq, receivedAtMs: Date.now(), producer, payload: new TextEncoder().encode(JSON.stringify({ session_id: B, ...payload })) }]);
  put(1, Producer.CLAUDE_CODE_HOOK, { hook_event_name: "Stop", cwd: "/w" });
  put(2, Producer.CCX_SESSION_STATE, { state: { archived: false, later: { at, note: "ask first" } }, rev: 1 });
  const said = (await session(["ls"])).stdout;
  expect(said).toContain("later");
  expect(said).toContain("next:ask first");
  const r = await session(["ls", "--json"]);
  expect((JSON.parse(r.stdout) as { state: { later: unknown } }[]).map((s) => s.state.later)).toEqual([{ at, note: "ask first" }]);
});
