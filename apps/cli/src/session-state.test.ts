/**
 * 宣言された状態が保存先と往復すること (#127)。transcript.test.ts と同じく本物の
 * center の object API を loopback で立て、2 つの CLAUDE_CONFIG_DIR を 2 台に見立てる
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb } from "@ccx/hub/src/db/open.ts";
import { ObjectStore } from "@ccx/hub/src/objects.ts";
import { createApp } from "@ccx/hub/src/server.ts";
import { ingest, listEvents, listSessions } from "@ccx/hub/src/store.ts";

import { encodeCwd, EMPTY_DECLARED, holdsDeclared, localOrigin, localTranscripts, readDeclared, TranscriptClient, writeDeclared, type LocalTranscript } from "@ccx/core";

import { declaredFor, lifecycleOf } from "./session-state.ts";
import { select } from "./transcript.ts";

const SID = "0f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
/** label の履歴。時刻は書いた瞬間のものなので形だけ見る */
const h = (...labels: string[]) => labels.map((label) => ({ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), label }));
const SID2 = "1f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
const SID3 = "2f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
const SID4 = "3f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
const CWD = "/home/a/.ccx/github.com/o/r/01AAAAAAAAAAAA";

let server: ReturnType<typeof Bun.serve>;
let db: ReturnType<typeof openDb>;
let root: string;
let homeA: string;
let homeB: string;
let A: TranscriptClient;
let B: TranscriptClient;

const body = (msg: string) => `${JSON.stringify({ type: "user", cwd: CWD, gitBranch: "main", version: "2.1.300", message: msg })}\n`;

async function seed(home: string, id: string, msg = "hello"): Promise<LocalTranscript> {
  const projectDir = join(home, "projects", encodeCwd(CWD));
  await mkdir(projectDir, { recursive: true });
  await Bun.write(join(projectDir, `${id}.jsonl`), body(msg));
  return (await localTranscripts(home)).find((t) => t.sessionId === id)!;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ccx-sstore-"));
  homeA = await mkdtemp(join(tmpdir(), "ccx-shomeA-"));
  homeB = await mkdtemp(join(tmpdir(), "ccx-shomeB-"));
  db = openDb(":memory:");
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, new ObjectStore(root)).fetch });
  const store = { endpoint: `http://127.0.0.1:${server.port}`, bucket: "ccx", prefix: "p/" };
  A = new TranscriptClient(store, { machine: "host-a", user: "alice" });
  B = new TranscriptClient(store, { machine: "host-b", user: "bob" });
});

afterEach(async () => {
  void server.stop(true);
  db.$client.close();
  await Promise.all([root, homeA, homeB].map((d) => rm(d, { recursive: true, force: true })));
});

describe("session state travels with the transcript", () => {
  const stateKey = () => join(root, "ccx", `p/transcripts/machine=host-a/user=alice/session_id=${SID}/state.json`);

  test("push writes state.json from the local marks; a mark changed after push goes up as `state` without re-sending the transcript", async () => {
    const t = await seed(homeA, SID);
    // 印が 1 つも無ければ state.json を置かない (無い = 空)
    expect((await A.push(t, homeA)).status).toBe("pushed");
    expect(await Bun.file(stateKey()).exists()).toBe(false);
    expect(await A.readRemoteDeclared(SID)).toBeNull();

    await writeDeclared(SID, { archived: true, label: "L", task: "kaneo ccx#1", role: "worker" }, homeA);
    const r1 = await A.push(t, homeA);
    expect(r1.status).toBe("state");
    expect(r1.state).toEqual({ archived: true, later: null, pinned: false, label: "L", task: "kaneo ccx#1", role: "worker", heartbeat: "", metadata: {}, labelHistory: h("L") });
    expect(await Bun.file(stateKey()).json()).toEqual(r1.state);
    expect(await A.readRemoteDeclared(SID)).toEqual(r1.state);

    expect((await A.push(t, homeA)).status).toBe("unchanged");

    // 名前を変えて戻すと label は同じでも履歴が違う: 運ぶ
    await writeDeclared(SID, { label: "M" }, homeA);
    await writeDeclared(SID, { label: "L" }, homeA);
    expect((await A.push(t, homeA)).status).toBe("state");
    expect((await A.readRemoteDeclared(SID))?.labelHistory).toEqual(h("L", "M", "L"));

    // dry-run は印だけの変更でも state.json も履歴も書かない (#219)
    await writeDeclared(SID, { role: "dry" }, homeA);
    const historyBefore = (await A.history((await A.find(SID))!)).length;
    expect((await A.push(t, homeA, { dryRun: true })).status).toBe("state");
    expect((await A.readRemoteDeclared(SID))?.role).not.toBe("dry");
    expect((await A.history((await A.find(SID))!)).length).toBe(historyBefore);

    // role だけの変更でも運ぶ
    await writeDeclared(SID, { role: "pm" }, homeA);
    expect((await A.push(t, homeA)).status).toBe("state");
    expect((await A.readRemoteDeclared(SID))?.role).toBe("pm");

    await writeDeclared(SID, { task: "kaneo ccx#2" }, homeA);
    const storedTranscript = join(root, "ccx", `p/transcripts/machine=host-a/user=alice/session_id=${SID}/transcript.jsonl`);
    const before = (await stat(storedTranscript)).mtimeMs;
    await Bun.sleep(20);
    const r2 = await A.push(t, homeA);
    // transcript の object は書き直されていない
    expect((await stat(storedTranscript)).mtimeMs).toBe(before);
    expect(r2.status).toBe("state");
    expect((await Bun.file(stateKey()).json()).task).toBe("kaneo ccx#2");
    // transcript は置き直していないが、印が変わったことは履歴に残る
    expect((await A.history(r2.meta)).map((e) => e.op)).toEqual(["push", "state", "state", "state", "state"]);

    // 印を外しても運ぶ (「無い」ではなく「false」を置く)
    await writeDeclared(SID, { archived: false, label: "", task: "", role: "" }, homeA);
    expect((await A.push(t, homeA)).status).toBe("state");
    expect(await A.readRemoteDeclared(SID)).toEqual({ ...EMPTY_DECLARED, labelHistory: h("L", "M", "L", "") });
  });

  test("an unreadable meta/ fails only the state: push still carries the transcript, pull still installs it", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { metadata: { owner: "alice" } }, homeA);
    await A.push(t, homeA);
    await rm(join(homeA, "sessions", SID, "meta"), { recursive: true });
    await Bun.write(join(homeA, "sessions", SID, "meta"), "not a dir");
    await Bun.write(t.path, body("more"));
    const r = await A.push((await localTranscripts(homeA)).find((x) => x.sessionId === SID)!, homeA);
    expect(r.status).toBe("pushed");
    expect(r.state).toBeNull();
    expect(r.stateError).toMatch(/ENOTDIR/);
    // 保存先の key は消えない (空として読んで書き直していない)
    expect((await Bun.file(stateKey()).json()).metadata).toEqual({ owner: "alice" });

    await rm(join(homeA, "sessions", SID, "meta"));
    await writeDeclared(SID, { archived: true, metadata: { owner: null } }, homeA);
    await A.push(t, homeA);
    await Bun.write(join(homeB, "sessions", SID, "meta"), "not a dir");
    const p = await B.pull(SID, homeB);
    expect(p.status).toBe("pulled");
    // 読めない手元は「持っている」側: 上書きしない。理由は stateError に
    expect(p.stateApplied).toBe(false);
    expect(p.stateError).toMatch(/ENOTDIR/);
    expect(await Bun.file(join(homeB, "sessions", SID, "archived")).exists()).toBe(false);
  });

  test("metadata goes up in state.json, is re-sent when only metadata changes, and comes down as meta/<key> files", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { metadata: { done: "", owner: "alice" } }, homeA);
    expect((await A.push(t, homeA)).status).toBe("pushed");
    expect((await Bun.file(stateKey()).json()).metadata).toEqual({ done: "", owner: "alice" });

    await writeDeclared(SID, { metadata: { owner: null, note: " two words " } }, homeA);
    expect((await A.push(t, homeA)).status).toBe("state");
    expect((await A.readRemoteDeclared(SID))?.metadata).toEqual({ done: "", note: " two words " });

    expect((await B.pull(SID, homeB)).stateApplied).toBe(true);
    expect(await Bun.file(join(homeB, "sessions", SID, "meta", "done")).exists()).toBe(true);
    expect(await Bun.file(join(homeB, "sessions", SID, "meta", "note")).text()).toBe(" two words \n");
    expect((await readDeclared(SID, homeB)).metadata).toEqual({ done: "", note: " two words " });
  });

  test("pull installs the store's state as local marks on a fresh machine, but never over marks this machine already holds", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true, label: "L", role: "worker" }, homeA);
    await A.push(t, homeA);

    const r = await B.pull(SID, homeB);
    expect(r.status).toBe("pulled");
    expect(r.stateApplied).toBe(true);
    expect(r.state).toEqual({ archived: true, later: null, pinned: false, label: "L", task: "", role: "worker", heartbeat: "", metadata: {}, labelHistory: h("L") });
    expect(await readDeclared(SID, homeB)).toEqual(r.state!);
    expect(await Bun.file(join(homeB, "sessions", SID, "archived")).exists()).toBe(true);
    expect(await Bun.file(join(homeB, "sessions", SID, "role")).text()).toBe("worker\n");

    // B で印を変えてから再度 pull (already-here) しても、B の印は保存先の古い写しで消えない
    await writeDeclared(SID, { archived: false, task: "kaneo ccx#9" }, homeB);
    const again = await B.pull(SID, homeB);
    expect(again.status).toBe("already-here");
    expect(again.stateApplied).toBe(false);
    expect(again.state?.archived).toBe(true);
    expect(await readDeclared(SID, homeB)).toEqual({ archived: false, later: null, pinned: false, label: "L", task: "kaneo ccx#9", role: "worker", heartbeat: "", metadata: {}, labelHistory: h("L") });

    // transcript より先に印だけ付けたマシンに pull しても、その印は残る (保存先の写しは適用しない)
    await rm(join(homeB, "projects"), { recursive: true, force: true });
    await writeDeclared(SID, { archived: false, label: "", task: "mine", role: "" }, homeB);
    const pre = await B.pull(SID, homeB);
    expect(pre.status).toBe("pulled");
    expect(pre.stateApplied).toBe(false);
    expect(await readDeclared(SID, homeB)).toEqual({ ...EMPTY_DECLARED, task: "mine", labelHistory: h("L", "") });
  });

  test("clearing the last mark is a declaration: the store's old archived does not come back through status or pull", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true }, homeA);
    await A.push(t, homeA);
    expect((await A.prune(t, new Set())).status).toBe("pruned");
    // 手元で外す (transcript はもう手元に無い = remote)
    await writeDeclared(SID, { archived: false }, homeA);
    expect(await holdsDeclared(SID, homeA)).toBe(true);
    expect(await declaredFor(SID, homeA, "remote", A)).toEqual(EMPTY_DECLARED);
    const r = await A.pull(SID, homeA);
    expect(r.status).toBe("pulled");
    expect(r.stateApplied).toBe(false);
    expect((await readDeclared(SID, homeA)).archived).toBe(false);
    // 外した状態は次の push で保存先にも届く
    const [back] = await localTranscripts(homeA);
    expect((await A.push(back!, homeA)).status).toBe("state");
    expect(await A.readRemoteDeclared(SID)).toEqual(EMPTY_DECLARED);
  });

  test("an unreachable store is an error, not an empty store: push does not report unchanged, reads throw", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true }, homeA);
    await A.push(t, homeA);
    await writeDeclared(SID, { archived: false }, homeA);
    const dead = new TranscriptClient({ endpoint: "http://127.0.0.1:1", bucket: "ccx", prefix: "p/" }, { machine: "host-a", user: "alice" });
    await expect(dead.readRemoteDeclared(SID)).rejects.toThrow();
    await expect(dead.inStore(SID)).rejects.toThrow();
    await expect(dead.push(t, homeA)).rejects.toThrow();
    // 本物の保存先ではまだ archived のまま (送れていない) — 次の push が送る
    expect((await A.readRemoteDeclared(SID))?.archived).toBe(true);
    expect((await A.push(t, homeA)).status).toBe("state");
  });

  test("a pull that died after the transcript but before the marks is repaired by pulling again", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true, task: "kaneo ccx#1" }, homeA);
    await A.push(t, homeA);
    expect((await B.pull(SID, homeB)).stateApplied).toBe(true);
    // 印を写す前に落ちた状態を作る
    await rm(join(homeB, "sessions", SID), { recursive: true, force: true });
    const again = await B.pull(SID, homeB);
    expect(again.status).toBe("already-here");
    expect(again.stateApplied).toBe(true);
    expect(await readDeclared(SID, homeB)).toEqual({ archived: true, later: null, pinned: false, label: "", task: "kaneo ccx#1", role: "", heartbeat: "", metadata: {}, labelHistory: [] });
  });

  test("a session pushed before state.json existed pulls with state null and leaves local marks alone", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true }, homeA);
    await A.push(t, homeA);
    await rm(stateKey());
    expect(await A.readRemoteDeclared(SID)).toBeNull();
    // 新しい machine (印も無い) に pull しても、無い state は何も書かない (空を書いて「宣言済み」にしない)
    const fresh = await B.pull(SID, homeB);
    expect(fresh.status).toBe("pulled");
    expect(fresh.state).toBeNull();
    expect(fresh.stateApplied).toBe(false);
    expect(await holdsDeclared(SID, homeB)).toBe(false);
    await rm(join(homeB, "projects"), { recursive: true, force: true });
    await writeDeclared(SID, { task: "mine" }, homeB);
    const r = await B.pull(SID, homeB);
    expect(r.status).toBe("pulled");
    expect(r.state).toBeNull();
    expect(await readDeclared(SID, homeB)).toEqual({ ...EMPTY_DECLARED, task: "mine" });
  });

  test("lifecycle: running by pid, ended by a local transcript, remote by the store (any machine's copy, or one origin's), unknown otherwise", async () => {
    const t = await seed(homeA, SID);
    expect(await lifecycleOf(SID, new Set([SID]), true, A)).toBe("running");
    expect(await lifecycleOf(SID, new Set(), true, A)).toBe("ended");
    // 手元に無く、保存先にも無い → unknown。保存先が無い → unknown (「無い」とは言わない)
    expect(await lifecycleOf(SID, new Set(), false, A)).toBe("unknown");
    expect(await lifecycleOf(SID, new Set(), false, null)).toBe("unknown");
    await A.push(t, homeA);
    expect(await lifecycleOf(SID, new Set(), false, A)).toBe("remote");
    // 別マシンが push した写しでも remote (origin 無し = 全 machine を探す)
    expect(await lifecycleOf(SID, new Set(), false, B)).toBe("remote");
    // origin を渡せばその下だけ: host-a の写しは host-b の下には無い
    expect(await lifecycleOf(SID, new Set(), false, B, { machine: "host-a", user: "alice" })).toBe("remote");
    expect(await lifecycleOf(SID, new Set(), false, B, { machine: "host-b", user: "bob" })).toBe("unknown");
  });

  test("declaredFor shows local marks first, and the store's state.json only for a remote session with no local marks", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true, label: "L" }, homeA);
    await A.push(t, homeA);
    // 手元に印がある → 手元 (保存先とは違えても)
    await writeDeclared(SID, { label: "newer" }, homeA);
    expect((await declaredFor(SID, homeA, "ended", A)).label).toBe("newer");
    // remote で手元に印が無い → 保存先
    expect(await declaredFor(SID, homeB, "remote", B)).toEqual({ archived: true, later: null, pinned: false, label: "L", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: h("L") });
    expect(await declaredFor(SID, homeB, "remote", B, { machine: "host-a", user: "alice" })).toEqual({ archived: true, later: null, pinned: false, label: "L", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: h("L") });
    // remote でなければ保存先は見ない。保存先が無ければ手元 (空)
    expect(await declaredFor(SID, homeB, "unknown", B)).toEqual(EMPTY_DECLARED);
    expect(await declaredFor(SID, homeB, "remote", null)).toEqual(EMPTY_DECLARED);
  });
});

describe("select: --ended / --archived", () => {
  test("--archived picks archived sessions (running included for push, excluded for prune); --ended --archived is the intersection", async () => {
    await seed(homeA, SID, "one");
    await seed(homeA, SID2, "two");
    // SID3: ended だが archived ではない。--ended と --ended --archived を区別するための対照
    await seed(homeA, SID3, "three");
    await writeDeclared(SID, { archived: true }, homeA);
    // SID2 を「動いている」に見せる
    await mkdir(join(homeA, "sessions"), { recursive: true });
    await Bun.write(join(homeA, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID2 }));
    await writeDeclared(SID2, { archived: true }, homeA);

    const ids = (r: { picked: LocalTranscript[] }) => r.picked.map((t) => t.sessionId).sort();
    expect(ids(await select([], { archived: true }, { home: homeA }))).toEqual([SID, SID2]);
    expect(ids(await select([], { archived: true }, { home: homeA, excludeRunning: true }))).toEqual([SID]);
    expect(ids(await select([], { ended: true }, { home: homeA }))).toEqual([SID, SID3]);
    expect(ids(await select([], { ended: true, archived: true }, { home: homeA }))).toEqual([SID]);

    await writeDeclared(SID, { archived: false }, homeA);
    expect(ids(await select([], { archived: true }, { home: homeA }))).toEqual([SID2]);
    expect(ids(await select([], { ended: true, archived: true }, { home: homeA }))).toEqual([]);

    // 明示の id は選択子を要らない。何も無ければ止まる
    expect(ids(await select([SID.slice(0, 8)], {}, { home: homeA }))).toEqual([SID]);
    await expect(select([], {}, { home: homeA })).rejects.toThrow(/--ended .* --archived/);
  });

  test("prune's selection says which archived sessions it left out as running, and only those (#144)", async () => {
    await seed(homeA, SID, "one");
    await seed(homeA, SID2, "two");
    await seed(homeA, SID3, "three");
    // SID2: archived and running. SID3: running, not archived (the selector never matches it)
    await mkdir(join(homeA, "sessions"), { recursive: true });
    await Bun.write(join(homeA, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID2 }));
    await Bun.write(join(homeA, "sessions", `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: SID3 }));
    await writeDeclared(SID, { archived: true }, homeA);
    await writeDeclared(SID2, { archived: true }, homeA);

    const ids = (ts: LocalTranscript[]) => ts.map((t) => t.sessionId).sort();
    const pruneArchived = await select([], { archived: true }, { home: homeA, excludeRunning: true });
    expect([ids(pruneArchived.picked), ids(pruneArchived.skippedRunning)]).toEqual([[SID], [SID2]]);
    // push takes running sessions, so it skips none
    const pushArchived = await select([], { archived: true }, { home: homeA });
    expect([ids(pushArchived.picked), ids(pushArchived.skippedRunning)]).toEqual([[SID, SID2], []]);
    // --ended means not running: a running session is outside the selector, not skipped by it
    const pruneEnded = await select([], { ended: true }, { home: homeA, excludeRunning: true });
    expect([ids(pruneEnded.picked), ids(pruneEnded.skippedRunning)]).toEqual([[SID], []]);
    // An id given by name goes to prune itself, which refuses it there (and says so)
    const byId = await select([SID2], {}, { home: homeA, excludeRunning: true });
    expect([ids(byId.picked), ids(byId.skippedRunning)]).toEqual([[SID2], []]);

    // A running session whose state cannot be read: prune leaves it alone either way, so that
    // is no failure there; push --archived, which would have carried it, still exits 1
    await Bun.write(join(homeA, "sessions", SID3, "meta"), "not a dir");
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      expect(ids((await select([], { archived: true }, { home: homeA, excludeRunning: true })).picked)).toEqual([SID]);
      expect(process.exitCode).toBe(0);
      expect(ids((await select([], { archived: true }, { home: homeA })).picked)).toEqual([SID, SID2]);
      expect(process.exitCode).toBe(1);
    } finally {
      // Assigning undefined does not clear it in Bun; an exit code left at 1 fails the whole run
      process.exitCode = before ?? 0;
    }
  });
});

describe("ccx session (the CLI itself, no center, no store)", () => {
  const cli = join(import.meta.dir, "index.ts");
  async function run(args: string[], env: Record<string, string> = {}) {
    const p = Bun.spawn(["bun", "run", cli, "session", ...args], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  }

  test("mark / --off / label '' / task / status resolve the id from the argument, a prefix, or CLAUDE_CODE_SESSION_ID", async () => {
    await seed(homeA, SID);
    // 引数無し + env 無し → 止まる
    const none = await run(["mark", "archived"], { CLAUDE_CODE_SESSION_ID: "" });
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/CLAUDE_CODE_SESSION_ID/);
    // env の id も引数と同じ規則: UUID でなければ止まる、大文字は小文字の id に書く
    const bad = await run(["mark", "archived"], { CLAUDE_CODE_SESSION_ID: "../../etc" });
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/not a session id/);
    expect((await run(["mark", "archived"], { CLAUDE_CODE_SESSION_ID: SID.toUpperCase() })).code).toBe(0);
    expect((await readDeclared(SID, homeA)).archived).toBe(true);
    expect((await run(["mark", "archived", "--off", SID])).code).toBe(0);

    expect((await run(["mark", "archived"], { CLAUDE_CODE_SESSION_ID: SID })).code).toBe(0);
    expect((await run(["label", "scope｜step", SID.slice(0, 8)])).code).toBe(0);
    expect((await run(["task", "kaneo ccx#1", SID])).code).toBe(0);
    expect(await readDeclared(SID, homeA)).toEqual({ archived: true, later: null, pinned: false, label: "scope｜step", task: "kaneo ccx#1", role: "", heartbeat: "", metadata: {}, labelHistory: h("scope｜step") });

    expect((await run(["mark", "archived", "--off", SID])).code).toBe(0);
    expect((await run(["label", "", SID])).code).toBe(0);
    expect(await readDeclared(SID, homeA)).toEqual({ ...EMPTY_DECLARED, task: "kaneo ccx#1", labelHistory: h("scope｜step", "") });

    // role: task と同じく 1 行。status に出て、空文字で消える
    expect((await run(["role", "worker", SID])).out).toMatch(/role = worker/);
    expect((await run(["status", SID])).out).toMatch(/role\s+worker/);
    const multi = await run(["role", "a\nb", SID]);
    expect(multi.code).not.toBe(0);
    expect(multi.err).toMatch(/invalid role/);
    expect((await readDeclared(SID, homeA)).role).toBe("worker");
    expect((await run(["role", "", SID])).out).toMatch(/role cleared/);
    expect((await readDeclared(SID, homeA)).role).toBe("");

    // heartbeat: on / off は上書き、default は外す。ccx-agent は同じファイルを読む
    expect((await run(["heartbeat", "off", SID])).out).toMatch(/heartbeat off/);
    expect(await Bun.file(join(homeA, "sessions", SID, "heartbeat")).text()).toBe("off\n");
    expect((await run(["status", SID])).out).toMatch(/heartbeat\s+off/);
    expect((await run(["heartbeat", "default", SID])).code).toBe(0);
    expect((await readDeclared(SID, homeA)).heartbeat).toBe("");
    expect((await run(["status", SID])).out).toMatch(/heartbeat\s+default/);
    const badHb = await run(["heartbeat", "sometimes", SID]);
    expect(badHb.code).toBe(1);
    expect(badHb.err).toMatch(/unknown setting sometimes/);


    // remote は観測、done は利用者側の marker: どちらも mark できない
    for (const word of ["remote", "done"]) {
      const bad = await run(["mark", word, SID]);
      expect(bad.code).toBe(1);
      expect(bad.err).toMatch(new RegExp(`unknown mark ${word}`));
    }
    expect((await run(["mark", "archived", "ffffffff"])).err).toMatch(/no local session matches ffffffff/);

    // status: 保存先が無いので lifecycle は手元から (transcript あり = ended)。--json の形は mark と同じ鍵 + lifecycle
    const st = await run(["status", SID.slice(0, 8), "--json"]);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.out)).toEqual({ sessionId: SID, lifecycle: "ended", ...EMPTY_DECLARED, task: "kaneo ccx#1", labelHistory: h("scope｜step", "") });
    const mark = await run(["mark", "archived", SID, "--json"]);
    expect(Object.keys(JSON.parse(mark.out))).toEqual(["sessionId", "archived", "later", "pinned", "label", "task", "role", "heartbeat", "metadata", "labelHistory"]);
    expect((await run(["status", SID])).out).toMatch(/lifecycle\s+ended\n.*flags\s+archived/);
  });

  test("pin writes the flag ccx-agent reads before reclaiming, for an id, a prefix or this session", async () => {
    await seed(homeA, SID);
    // ccx-agent は同じ空ファイルの有無を読む (docs/design/reap.md)
    await seed(homeA, SID2);
    const both = await run(["pin", SID.slice(0, 8), SID2]);
    expect([both.code, both.err, both.out]).toEqual([0, "", `pinned on  ${SID}\npinned on  ${SID2}\n`]);
    expect((await readDeclared(SID2, homeA)).pinned).toBe(true);
    expect(await Bun.file(join(homeA, "sessions", SID, "pinned")).text()).toBe("");
    expect((await run(["status", SID])).out).toMatch(/flags\s+pinned/);
    const off = await run(["pin", "--off"], { CLAUDE_CODE_SESSION_ID: SID });
    expect([off.code, off.err, off.out]).toEqual([0, "", `pinned off  ${SID}\n`]);
    expect(await Bun.file(join(homeA, "sessions", SID, "pinned")).exists()).toBe(false);
  });

  test("mark / label / task / role take many ids; one that fails is said and the rest are written (#144)", async () => {
    await seed(homeA, SID);
    await seed(homeA, SID2);
    const both = await run(["mark", "archived", SID, SID2.slice(0, 8)]);
    expect([both.code, both.err]).toEqual([0, ""]);
    expect(both.out).toBe(`archived on  ${SID}\narchived on  ${SID2}\n`);
    expect([(await readDeclared(SID, homeA)).archived, (await readDeclared(SID2, homeA)).archived]).toEqual([true, true]);

    // An unknown id in the middle: the ones around it are still written, and the exit is 1
    const gap = await run(["label", "L", SID, "ffffffff", SID2]);
    expect(gap.code).toBe(1);
    expect(gap.err).toMatch(/\(ffffffff: not written: no local session matches ffffffff\)/);
    expect(gap.out).toBe(`label = L  ${SID}\nlabel = L  ${SID2}\n`);
    expect([(await readDeclared(SID, homeA)).label, (await readDeclared(SID2, homeA)).label]).toEqual(["L", "L"]);

    // --json with several ids is an array, one entry per session written
    const js = await run(["task", "kaneo ccx#1", SID, SID2, "--json"]);
    expect(js.code).toBe(0);
    expect((JSON.parse(js.out) as { sessionId: string; task: string }[]).map((e) => [e.sessionId, e.task])).toEqual([
      [SID, "kaneo ccx#1"],
      [SID2, "kaneo ccx#1"],
    ]);
    const off = await run(["mark", "archived", "--off", SID, SID2, "--json"]);
    expect((JSON.parse(off.out) as { archived: boolean }[]).map((e) => e.archived)).toEqual([false, false]);

    // A value every session rejects writes none of them
    const bad = await run(["role", "a\nb", SID, SID2]);
    expect(bad.code).toBe(1);
    expect(bad.err.match(/not written: invalid role/g)?.length).toBe(2);
    expect([(await readDeclared(SID, homeA)).role, (await readDeclared(SID2, homeA)).role]).toEqual(["", ""]);
  });

  test("the first `ccx transcript` on a host with no center says that none is set and how to set one (#144)", async () => {
    const xdg = await mkdtemp(join(tmpdir(), "ccx-xdg-"));
    try {
      const p = Bun.spawn(["bun", "run", cli, "tr", "push", "--ended"], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: "", XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect(code).toBe(3);
      expect(err).toMatch(/no transcript store/);
      expect(err).toMatch(/CCX_HUB_URL=http:\/\/host:8791/);
      expect(err).toMatch(/config\.toml\s+\[hub\] url = "http:\/\/host:8791"/);
    } finally {
      await rm(xdg, { recursive: true, force: true });
    }
  });

  test("a full id does not enumerate the local sessions; a prefix does (#177)", async () => {
    await seed(homeA, SID);
    // 印の読めない別の session。列挙するとその警告が stderr に出る
    const other = "9e8d7c6b-5a49-4382-9172-6b5a4c3d2e1f";
    await mkdir(join(homeA, "sessions", other), { recursive: true });
    await Bun.write(join(homeA, "sessions", other, "meta"), "not a dir");
    const full = await run(["label", "renamed", SID]);
    expect([full.code, full.err]).toEqual([0, ""]);
    expect((await readDeclared(SID, homeA)).label).toBe("renamed");
    const prefix = await run(["label", "again", SID.slice(0, 8)]);
    expect([prefix.code, prefix.err]).toEqual([0, expect.stringContaining(`${other}: declared state could not be read`)]);
  });

  test("a Devin CLI session id is written and read like a full id, without enumerating (#373)", async () => {
    // 印の読めない別の session。列挙するとその警告が stderr に出る
    const other = "9e8d7c6b-5a49-4382-9172-6b5a4c3d2e1f";
    await mkdir(join(homeA, "sessions", other), { recursive: true });
    await Bun.write(join(homeA, "sessions", other, "meta"), "not a dir");
    const label = await run(["label", "--", "x", "Some-Slug"]);
    expect([label.code, label.err]).toEqual([0, ""]);
    expect((await run(["role", "impl", "some-slug"])).code).toBe(0);
    expect(await readDeclared("some-slug", homeA)).toEqual({ ...EMPTY_DECLARED, label: "x", role: "impl", labelHistory: h("x") });
    expect((await run(["status", "some-slug"])).out).toMatch(/role\s+impl/);
    // CLAUDE_CODE_SESSION_ID 越しでも同じ規則で通る
    // env 越しも列挙しない (読めない印の警告が出ない)
    const env = await run(["task", "kaneo ccx#122"], { CLAUDE_CODE_SESSION_ID: "Some-Slug" });
    expect([env.code, env.err]).toEqual([0, ""]);
    expect((await readDeclared("some-slug", homeA)).task).toBe("kaneo ccx#122");

    // 手元の UUID の先頭にも当たる Devin の形は、どちらにも書かずに止まる
    const hex = "deadbeef-cafe-4000-8000-000000000001";
    await seed(homeA, hex);
    const clash = await run(["label", "y", "deadbeef-cafe"]);
    expect(clash.code).toBe(1);
    expect(clash.err).toMatch(/give the full UUID/);
    // 大文字の引数も、CLAUDE_CODE_SESSION_ID 越しも同じく止まる
    for (const r of [
      await run(["label", "y", "DEADBEEF-CAFE"]),
      await run(["label", "y"], { CLAUDE_CODE_SESSION_ID: "deadbeef-cafe" }),
      await run(["label", "y"], { CLAUDE_CODE_SESSION_ID: "DEADBEEF-CAFE" }),
    ]) {
      expect([r.code, r.err]).toEqual([1, expect.stringMatching(/give the full UUID/)]);
    }
    expect((await readDeclared("deadbeef-cafe", homeA)).label).toBe("");
    expect((await readDeclared(hex, homeA)).label).toBe("");
  });

  test("meta set key / key=value / unset write meta/<key>; bad keys stop before writing", async () => {
    await seed(homeA, SID);
    for (const k of ["..", "a/b", "=x", ".x", "Done"]) {
      const bad = await run(["meta", "set", k, SID]);
      expect(bad.code).toBe(1);
      expect(bad.err).toMatch(/invalid key/);
    }
    // Bun.file().exists() はディレクトリに false を返すので、existsSync で見る
    expect(existsSync(join(homeA, "sessions", SID))).toBe(false);

    expect((await run(["meta", "set", "done", SID])).out).toMatch(/^done set/);
    expect((await run(["meta", "set", "owner=alice=b", SID.slice(0, 8)])).out).toMatch(/^owner = alice=b/);
    expect(await Bun.file(join(homeA, "sessions", SID, "meta", "done")).text()).toBe("");
    expect((await readDeclared(SID, homeA)).metadata).toEqual({ done: "", owner: "alice=b" });
    expect((await run(["status", SID])).out).toMatch(/metadata\s+done,owner="alice=b"/);
    // key= は key だけと同じ (値なし)
    expect(JSON.parse((await run(["meta", "set", "flag=", SID, "--json"])).out).metadata.flag).toBe("");
    expect(JSON.parse((await run(["meta", "unset", "flag", SID, "--json"])).out).metadata).toEqual({ done: "", owner: "alice=b" });

    const unset = await run(["meta", "unset", "owner", SID, "--json"]);
    expect(JSON.parse(unset.out).metadata).toEqual({ done: "" });
    expect((await run(["meta", "unset", "done"], { CLAUDE_CODE_SESSION_ID: SID })).code).toBe(0);
    expect(await readDeclared(SID, homeA)).toEqual(EMPTY_DECLARED);
    expect((await run(["status", SID])).out).toMatch(/metadata\s+-/);
  });

  test("status of a running session answers without looking for its transcript, even if a project dir cannot be read (#233)", async () => {
    const live = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
    await mkdir(join(homeA, "sessions"), { recursive: true });
    await Bun.write(join(homeA, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: live }));
    const loop = join(homeA, "projects", "-loop", `${live}.jsonl`);
    await mkdir(join(homeA, "projects", "-loop"), { recursive: true });
    await symlink(loop, loop);
    const r = await run(["status", live, "--json"]);
    expect([r.code, JSON.parse(r.out).lifecycle]).toEqual([0, "running"]);
  });

  test("meta get: the value, an empty line for a key without one; exit 1 when unset, 2 when it cannot read (#192)", async () => {
    await seed(homeA, SID);
    await run(["meta", "set", "owner=alice", SID]);
    await run(["meta", "set", "done", SID]);
    expect(await run(["meta", "get", "owner", SID])).toMatchObject({ code: 0, out: "alice\n" });
    expect(await run(["meta", "get", "done"], { CLAUDE_CODE_SESSION_ID: SID })).toMatchObject({ code: 0, out: "\n" });
    const none = await run(["meta", "get", "nope", SID]);
    expect([none.code, none.out, none.err]).toEqual([1, "", expect.stringContaining("nope is not set")]);

    // 読めないのは「無い」ではない
    expect((await run(["meta", "get", "../x", SID])).code).toBe(2);
    const ghost = await run(["meta", "get", "owner", "ffffffff-0000-4000-8000-000000000000"]);
    expect([ghost.code, ghost.err]).toEqual([2, expect.stringContaining("on this machine")]);
    // 印をまだ付けていない (sessions/<id>/ が無い) が transcript はある session は「無い」(1)
    const fresh = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
    await seed(homeA, fresh);
    const unset = await run(["meta", "get", "done"], { CLAUDE_CODE_SESSION_ID: fresh });
    expect([unset.code, unset.err]).toEqual([1, expect.stringContaining("done is not set")]);
    // 使い方の誤りも 2
    expect((await run(["meta", "get"], { CLAUDE_CODE_SESSION_ID: SID })).code).toBe(2);
    expect((await run(["meta", "get", "owner", SID, "--json"])).code).toBe(2);
    expect((await run(["meta", "get", "--help"])).code).toBe(0);
    // 他の key が壊れていても、この key は読める
    await symlink("loop", join(homeA, "sessions", SID, "meta", "loop"));
    expect(await run(["meta", "get", "owner", SID])).toMatchObject({ code: 0, out: "alice\n", err: "" });
    // その key 自身が読めなければ「無い」(1) ではなく 2
    const loop = await run(["meta", "get", "loop", SID]);
    expect([loop.code, loop.out, loop.err]).toEqual([2, "", expect.stringContaining("ELOOP")]);
  });
});

describe("ccx session with a center: marks are reported as events, and session ls reads them back", () => {
  const cli = join(import.meta.dir, "index.ts");
  async function run(args: string[], env: Record<string, string> = {}) {
    const p = Bun.spawn(["bun", "run", cli, "session", ...args], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: `http://127.0.0.1:${server.port}`, CCX_MACHINE: "host-a", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  }
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const hook = (machine: string, user: string, sid: string, n: number) => ({
    eventId: `h-${machine}-${n}`,
    machine,
    user,
    seq: n,
    receivedAtMs: 1000 + n,
    producer: 1,
    payload: enc({ session_id: sid, hook_event_name: "PostToolUse", cwd: "/w" }),
  });

  test("meta set / unset report the whole state, metadata included", async () => {
    await seed(homeA, SID);
    ingest(db, [hook("host-a", localOrigin().user, SID, 1)]);
    const center = () => listSessions(db, { limit: 10 }).find((r) => r.sessionId === SID)?.state?.metadata;
    expect((await run(["meta", "set", "owner=alice", SID])).code).toBe(0);
    expect(center()).toEqual({ owner: "alice" });
    expect((await run(["meta", "unset", "owner", SID])).code).toBe(0);
    expect(center()).toEqual({});
  });

  test("mark / label / task send one state event each; the center keeps the latest; an unreachable center is a note, not a failure", async () => {
    await seed(homeA, SID);
    expect((await run(["mark", "archived", SID])).code).toBe(0);
    expect((await run(["label", "L", SID])).code).toBe(0);
    expect((await run(["task", "kaneo ccx#1", SID])).code).toBe(0);
    expect((await run(["role", "pm", SID])).code).toBe(0);
    // hook が 1 件も無い session は center の一覧に出ないが、event 自体は届いている
    ingest(db, [hook("host-a", localOrigin().user, SID, 1)]);
    const rows = listSessions(db, { limit: 10 });
    const me = rows.find((r) => r.sessionId === SID);
    expect(me?.state).toEqual({ archived: true, label: "L", task: "kaneo ccx#1", role: "pm", metadata: {}, later: null });
    // hook の統計は増えない (state event は 4 件届いている)
    expect(me?.eventCount).toBe(1);

    const down = await run(["mark", "archived", "--off", SID], { CCX_HUB_URL: "http://127.0.0.1:1" });
    expect(down.code).toBe(0);
    expect(down.err).toMatch(/did not confirm the state/);
    expect((await readDeclared(SID, homeA)).archived).toBe(false);
    // center は古いまま (送れていない)。次の mark が送り直す
    expect(listSessions(db, { limit: 10 }).find((r) => r.sessionId === SID)?.state?.archived).toBe(true);
    expect((await run(["label", "again", SID])).code).toBe(0);
    expect(listSessions(db, { limit: 10 }).find((r) => r.sessionId === SID)?.state).toEqual({ archived: false, label: "again", task: "kaneo ccx#1", role: "pm", metadata: {}, later: null });
    // 届いたのは 5 回 (mark / label / task / role / label。--off は center が落ちていて届いていない)
    const sent = listEvents(db, { includePayload: true, limit: 20 }).filter((e) => e.producer === 2);
    expect(sent.length).toBe(5);
    // どの報告も送り手の rev (送る直前の時刻) を持ち、送った順に増える (center はこれで最新を決める)
    const revs = sent.map((e) => JSON.parse(new TextDecoder().decode(e.payload!)).rev as number).reverse();
    expect(revs.every((r) => typeof r === "number" && r > 1_700_000_000_000)).toBe(true);
    expect([...revs].sort((x, y) => x - y)).toEqual(revs);
    // label の履歴は送らない (center は読まない。毎回全件で太る)。label そのものは送る
    const last = JSON.parse(new TextDecoder().decode(sent[0]!.payload!)).state as Record<string, unknown>;
    expect(last.label).toBe("again");
    expect("labelHistory" in last).toBe(false);
    expect((await readDeclared(SID, homeA)).labelHistory.length).toBeGreaterThan(0);

    // A Devin CLI id (#373) is reported the same way: the center takes it, there is no confirmation note
    const devin = await run(["label", "D", "some-slug"]);
    expect([devin.code, devin.err]).toEqual([0, ""]);
    const ids = listEvents(db, { includePayload: true, limit: 50 })
      .filter((e) => e.producer === 2)
      .map((e) => JSON.parse(new TextDecoder().decode(e.payload!)).session_id as string);
    expect(ids).toContain("some-slug");
  });

  test("mark with many ids reports each session written, once; a broken setting is said once (#144)", async () => {
    await seed(homeA, SID);
    await seed(homeA, SID2);
    const r = await run(["mark", "archived", SID, "ffffffff", SID2]);
    expect(r.code).toBe(1);
    const sent = listEvents(db, { includePayload: true, limit: 20 }).filter((e) => e.producer === 2);
    const reported = sent.map((e) => JSON.parse(new TextDecoder().decode(e.payload!)) as { session_id: string; state: { archived: boolean } });
    expect(reported.map((x) => [x.session_id, x.state.archived]).sort()).toEqual([
      [SID, true],
      [SID2, true],
    ]);

    const broken = await run(["mark", "archived", "--off", SID, SID2], { CCX_PROTOCOL: "gopher" });
    expect(broken.code).toBe(0);
    expect(broken.err.match(/config could not be read/g)?.length).toBe(1);
    expect([(await readDeclared(SID, homeA)).archived, (await readDeclared(SID2, homeA)).archived]).toEqual([false, false]);
  });

  test("a broken unrelated setting does not stop the local write (only the report is skipped)", async () => {
    await seed(homeA, SID);
    const r = await run(["mark", "archived", SID], { CCX_PROTOCOL: "gopher" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^archived on/);
    expect(r.err).toMatch(/config could not be read/);
    expect((await readDeclared(SID, homeA)).archived).toBe(true);
    const st = await run(["status", SID, "--json"], { CCX_PROTOCOL: "gopher" });
    expect(st.code).toBe(0);
    expect(JSON.parse(st.out).archived).toBe(true);
  });

  test("tr pull reports the state it installed; session show names the state events", async () => {
    const t = await seed(homeA, SID);
    await writeDeclared(SID, { archived: true, task: "kaneo ccx#1", role: "worker" }, homeA);
    await A.push(t, homeA);
    const p = Bun.spawn(["bun", "run", cli, "tr", "pull", SID, "--no-repodir"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: homeB, CCX_HUB_URL: `http://127.0.0.1:${server.port}`, CCX_TRANSCRIPT_PREFIX: "p/", CCX_MACHINE: "host-b" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(`${code} ${err}`).toBe("0 ");
    expect(out).toMatch(/^pulled/);
    expect(out).toMatch(/^state .*task: kaneo ccx#1  role: worker/m);
    const ls = Bun.spawn(["bun", "run", cli, "tr", "ls"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: homeB, CCX_HUB_URL: `http://127.0.0.1:${server.port}`, CCX_TRANSCRIPT_PREFIX: "p/", CCX_MACHINE: "host-b" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [lsOut, , lsCode] = await Promise.all([new Response(ls.stdout).text(), new Response(ls.stderr).text(), ls.exited]);
    expect(lsCode).toBe(0);
    expect(lsOut.split("\n").find((l) => l.startsWith(SID.slice(0, 8)))).toMatch(/ role:worker( |$)/);
    expect(err).not.toMatch(/did not take/);
    ingest(db, [hook("host-b", localOrigin().user, SID, 9)]);
    expect(listSessions(db, { limit: 10 }).find((r) => r.machine === "host-b")?.state).toEqual({ archived: true, label: "", task: "kaneo ccx#1", role: "worker", metadata: {}, later: null });
    const show = await run(["show", SID, "-m", "host-b"]);
    expect(show.out).toMatch(/ccx\.session\.state/);
    expect(show.out).toMatch(/PostToolUse/);
  });

  test("mark with many ids sends the batch in one request, and a silent center is one line, not one per session (#144)", async () => {
    await seed(homeA, SID);
    await seed(homeA, SID2);
    await seed(homeA, SID3);
    let received = 0;
    const silent = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        received += 1;
        return new Promise<Response>(() => {});
      },
    });
    try {
      const r = await run(["mark", "archived", SID, SID2, SID3], { CCX_HUB_URL: `http://127.0.0.1:${silent.port}` });
      expect(r.code).toBe(0);
      expect(received).toBe(1);
      expect(r.err.match(/did not confirm/g)?.length).toBe(1);
      expect(r.err).toMatch(/did not confirm the states of 3 sessions/);
      expect((await readDeclared(SID3, homeA)).archived).toBe(true);

      // Nothing written, nothing sent
      const none = await run(["mark", "archived", "ffffffff", "eeeeeeee"], { CCX_HUB_URL: `http://127.0.0.1:${silent.port}` });
      expect(none.code).toBe(1);
      expect(none.err).toMatch(/\(eeeeeeee: not written/);
      expect(none.err).not.toMatch(/did not confirm/);
      expect(received).toBe(1);
    } finally {
      void silent.stop(true);
    }
  }, 20_000);

  test("a center that accepts the connection and never answers does not hold mark hostage (deadline)", async () => {
    await seed(homeA, SID);
    let received = 0;
    const silent = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        received += 1;
        return new Promise<Response>(() => {});
      },
    });
    try {
      const started = Date.now();
      const p = Bun.spawn(["bun", "run", cli, "session", "mark", "archived", SID], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: `http://127.0.0.1:${silent.port}`, CCX_MACHINE: "host-a" },
        stdout: "pipe",
        stderr: "pipe",
      });
      // 結果行は center の返事を待たずに出る: 最初の出力が、終了 (= 期限切れ) より十分前に届く
      const reader = p.stdout.getReader();
      const first = await reader.read();
      const firstAt = Date.now();
      expect(new TextDecoder().decode(first.value)).toMatch(/^archived on/);
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      const exitedAt = Date.now();
      expect(code).toBe(0);
      expect(err).toMatch(/did not confirm the state/);
      expect(exitedAt - firstAt).toBeGreaterThan(1500);
      expect(exitedAt - started).toBeLessThan(10_000);
      // 期限切れで諦めたのであって、送っていないのではない
      expect(received).toBeGreaterThan(0);
      expect((await readDeclared(SID, homeA)).archived).toBe(true);
    } finally {
      void silent.stop(true);
    }
  }, 15_000);

  test("session ls: another machine's or user's row shows the center's copy; this machine's row shows the local files", async () => {
    const user = localOrigin().user;
    await seed(homeA, SID);
    await writeDeclared(SID, { archived: true, label: "local" }, homeA);
    ingest(db, [
      hook("host-a", user, SID, 1),
      // center は古い写しを持っている: このマシンの行では手元が勝つ
      { eventId: "st-a", machine: "host-a", user, seq: 0, receivedAtMs: 1001, producer: 2, payload: enc({ session_id: SID, state: { archived: false, label: "stale-center", task: "" } }) },
      hook("host-x", "u", SID2, 2),
      { eventId: "st-x", machine: "host-x", user: "u", seq: 3, receivedAtMs: 1003, producer: 2, payload: enc({ session_id: SID2, state: { archived: true, label: "from-x", task: "", role: "worker", metadata: { owner: "x", "Bad/key": "y" } } }) },
      hook("host-x", "u", SID3, 4),
      // 同じ session id を別の origin も持ち、別の state を持つ (session id だけで束ねると取り違える)
      { eventId: "st-x3", machine: "host-x", user: "u", seq: 5, receivedAtMs: 1007, producer: 2, payload: enc({ session_id: SID3, state: { archived: false, label: "x3", task: "" } }) },
      hook("host-x", "u", SID4, 6),
      // 同じマシンの別ユーザー: 手元の ~/.claude は別なので center の写し
      hook("host-a", "someone-else", SID3, 5),
      { eventId: "st-o", machine: "host-a", user: "someone-else", seq: 0, receivedAtMs: 1006, producer: 2, payload: enc({ session_id: SID3, state: { archived: true, label: "other-user", task: "" } }) },
    ]);
    const r = await run(["ls", "--json"]);
    expect(r.code).toBe(0);
    const rows = JSON.parse(r.out) as { key: { sessionId: string; machine: string; user: string }; lifecycle: string | null; state: unknown }[];
    const by = (id: string, u?: string) => rows.find((x) => x.key.sessionId === id && (!u || x.key.user === u))!;
    expect(by(SID).state).toEqual({ archived: true, later: null, pinned: false, label: "local", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: h("local") });
    expect(by(SID).lifecycle).toBe("ended");
    // center の SessionState (fleet.proto) は heartbeat と同じく label の履歴を持たない: 空で出る
    expect(by(SID2).state).toEqual({ archived: true, later: null, pinned: false, label: "from-x", task: "", role: "worker", heartbeat: "", metadata: { owner: "x" }, labelHistory: [] });
    expect(by(SID3, "u").state).toEqual({ archived: false, later: null, pinned: false, label: "x3", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: [] });
    expect(by(SID3, "someone-else").state).toEqual({ archived: true, later: null, pinned: false, label: "other-user", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: [] });
    // center に 1 件も届いていない他マシンの session は null
    expect(by(SID4).state).toBeNull();
    // 表でも role が列に出る (宛先を選ぶ読み手が見る面)
    expect((await run(["ls"])).out.split("\n").find((l) => l.startsWith(SID2.slice(0, 8)))).toMatch(/ role:worker( |$)/);

    // このマシンの 1 行の印が読めなくても一覧は出る。その行は null
    await Bun.write(join(homeA, "sessions", SID, "meta"), "not a dir");
    const broken = await run(["ls", "--json"]);
    expect(broken.code).toBe(0);
    expect(broken.err).toMatch(new RegExp(`${SID}: declared state could not be read`));
    const rows2 = JSON.parse(broken.out) as typeof rows;
    expect(rows2.find((x) => x.key.sessionId === SID)!.state).toBeNull();
    expect(rows2.find((x) => x.key.sessionId === SID2)!.state).not.toBeNull();
  });

  test("tr prune --archived lists an archived session it left alone as running, and still exits 0 (#144)", async () => {
    const t = await seed(homeA, SID);
    await seed(homeA, SID2);
    await seed(homeA, SID3);
    await writeDeclared(SID, { archived: true }, homeA);
    await writeDeclared(SID2, { archived: true }, homeA);
    expect((await A.push(t, homeA)).status).toBe("pushed");
    // SID2 archived and running; SID3 running and not archived (not matched, so not listed)
    await Bun.write(join(homeA, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID2 }));
    await Bun.write(join(homeA, "sessions", `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: SID3 }));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: `http://127.0.0.1:${server.port}`, CCX_TRANSCRIPT_PREFIX: "p/", CCX_MACHINE: "host-a" };
    const prune = async (...extra: string[]) => {
      const p = Bun.spawn(["bun", "run", cli, "tr", "prune", "--archived", ...extra], { env, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    };

    const first = await prune("--json");
    expect(first.code).toBe(0);
    const rows = JSON.parse(first.out) as { sessionId: string; status: string; reason?: string }[];
    expect(rows.map((r) => [r.sessionId, r.status]).sort()).toEqual([
      [SID, "pruned"],
      [SID2, "skipped"],
    ]);
    expect(rows.find((r) => r.sessionId === SID2)!.reason).toBe("session is running");
    // The running session is still there
    expect((await localTranscripts(homeA)).map((x) => x.sessionId).sort()).toEqual([SID2, SID3]);

    const text = await prune();
    expect(text.code).toBe(0);
    expect(text.out).toBe(`skipped ${SID2}  session is running\n`);
    expect(text.out).not.toMatch(new RegExp(SID3));
  });

  test("tr push --archived skips a session whose state cannot be read and pushes the rest", async () => {
    await seed(homeA, SID);
    await seed(homeA, SID2);
    await writeDeclared(SID, { archived: true }, homeA);
    await writeDeclared(SID2, { archived: true }, homeA);
    await Bun.write(join(homeA, "sessions", SID2, "meta"), "not a dir");
    const p = Bun.spawn(["bun", "run", cli, "tr", "push", "--archived"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: `http://127.0.0.1:${server.port}`, CCX_TRANSCRIPT_PREFIX: "p/", CCX_MACHINE: "host-a" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code).toBe(1);
    expect(out).toMatch(new RegExp(`pushed\\s+${SID}`));
    expect(out).not.toMatch(new RegExp(SID2));
    expect(err).toMatch(new RegExp(`${SID2}: skipped, declared state could not be read`));

    // id を名指しした push は transcript を運び、state.json は書かずに exit 1
    const q = Bun.spawn(["bun", "run", cli, "tr", "push", SID2, "--json"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: homeA, CCX_HUB_URL: `http://127.0.0.1:${server.port}`, CCX_TRANSCRIPT_PREFIX: "p/", CCX_MACHINE: "host-a" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [qout, qerr, qcode] = await Promise.all([new Response(q.stdout).text(), new Response(q.stderr).text(), q.exited]);
    expect(qcode).toBe(1);
    expect(qerr).toMatch(/state\.json not written/);
    expect(JSON.parse(qout)[0]).toMatchObject({ sessionId: SID2, status: "pushed", state: null });
  });
});
