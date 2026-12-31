/**
 * Devin CLI の記録の push / prune / pull / 選択を、本物の保存先 (ccx-center の object API) に対して回す (#349)。
 * 記録も sessions.db も作り物で、形は ATIF の仕様と d1 の実測 (トップレベルの鍵、縮むこと、lock) に合わせてある。
 * 本物の Devin が書いたファイルは使っていない。
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb } from "@ccx/hub/src/db/open.ts";
import { ObjectStore } from "@ccx/hub/src/objects.ts";
import { createApp } from "@ccx/hub/src/server.ts";

import {
  devinPaths,
  devinRunning,
  encodeCwd,
  localDevinTranscripts,
  pruneDevin,
  pullDevin,
  pushDevin,
  readDeclared,
  TranscriptClient,
  writeDeclared,
  type DevinPaths,
} from "@ccx/core";

import { lifecycleOf } from "./session-state.ts";
import { select } from "./transcript.ts";

const ID = "aback-ring";
const ID2 = "woolly-princess";
const UUID1 = "deadbeef-cafe-4000-8000-000000000001";

let server: ReturnType<typeof Bun.serve>;
let db: ReturnType<typeof openDb>;
let root: string;
let home: string;
let data: string;
let paths: DevinPaths;
let A: TranscriptClient;
let B: TranscriptClient;

const step = (n: number, source = "agent") => ({ step_id: n, source, timestamp: `2026-12-01T00:00:0${n}Z`, message: `step ${n} 本文` });
const atif = (steps: unknown[], extra = {}) => JSON.stringify({ schema_version: "ATIF-v1.7", session_id: ID, agent: { name: "devin", version: "3000.17.16" }, steps, ...extra }, null, 1);

async function seed(id: string, body: string): Promise<void> {
  await Bun.write(join(paths.transcripts, `${id}.json`), body);
}
const local = async (id = ID) => (await localDevinTranscripts(paths)).find((t) => t.sessionId === id)!;
const push = async (id = ID, c = A, opts = {}) => pushDevin(c, await local(id), { home, paths, ...opts });
const stopped = () => Promise.resolve(false);
const at = (c: TranscriptClient, id: string, name: string) => c.s3.file(`${c.keyPrefix(id)}${name}`);
const stored = async (c = A, id = ID) => (await readdir(join(root, "ccx", c.keyPrefix(id)))).filter((n) => n.startsWith("transcript")).sort();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ccx-devin-store-"));
  home = await mkdtemp(join(tmpdir(), "ccx-devin-home-"));
  data = await mkdtemp(join(tmpdir(), "ccx-devin-data-"));
  paths = devinPaths({ XDG_DATA_HOME: data });
  await mkdir(paths.transcripts, { recursive: true });
  await mkdir(paths.locks);
  const d = new Database(paths.db);
  d.run("PRAGMA journal_mode = WAL");
  d.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, title TEXT, created_at INTEGER)");
  d.run("INSERT INTO sessions VALUES (?, ?, ?, ?)", [ID, "/w/repo", "stop the consumer", 1764547200]);
  d.close();
  db = openDb(":memory:");
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, new ObjectStore(root)).fetch });
  const store = { endpoint: `http://127.0.0.1:${server.port}`, bucket: "ccx", prefix: "p/" };
  A = new TranscriptClient(store, { machine: "host-a", user: "alice" });
  B = new TranscriptClient(store, { machine: "host-b", user: "bob" });
});

afterEach(async () => {
  void server.stop(true);
  db.$client.close();
  await Promise.all([root, home, data].map((d) => rm(d, { recursive: true, force: true })));
});

describe("devin: local side", () => {
  test("only <word>-<word>.json is a transcript, and a machine without Devin has none", async () => {
    await seed(ID, atif([step(1)]));
    await seed("export", "{}");
    await Bun.write(join(paths.transcripts, `${ID}.json.ccx-prune`), "{}");
    expect((await localDevinTranscripts(paths)).map((t) => t.sessionId)).toEqual([ID]);
    expect(await localDevinTranscripts(devinPaths({ XDG_DATA_HOME: join(data, "nope") }))).toEqual([]);
  });

  test("the places follow Devin's own variables", () => {
    expect(devinPaths({ XDG_DATA_HOME: "/x" }).transcripts).toBe("/x/devin/cli/transcripts");
    expect(devinPaths({ XDG_DATA_HOME: "/x", DEVIN_SESSIONS_DIR: "/s" }).locks).toBe("/s/cli/session_locks");
    expect(devinPaths({ DEVIN_SESSIONS_DIR: "/s", CHISEL_SESSION_DB: "/o.db" })).toEqual({ transcripts: "/s/cli/transcripts", db: "/o.db", locks: "/s/cli/session_locks" });
  });

  test("running is a lock held on the session's lock file; the file alone says nothing; unknown is null", async () => {
    // 作り物の /proc/locks: 握られている lock の行に、その inode が出る
    const lock = join(paths.locks, `${ID}.lock`);
    await Bun.write(lock, "");
    const ino = (await Bun.file(lock).stat()).ino;
    const table = join(data, "locks");
    await Bun.write(table, `1: POSIX  ADVISORY  WRITE 10 08:01:1${ino} 0 EOF\n`);
    expect(await devinRunning(ID, paths, table)).toBe(false);
    // device は stat と食い違うことがある (btrfs / overlayfs) ので、違っていても動いている側に倒す
    await Bun.write(table, `1: POSIX  ADVISORY  WRITE 10 08:01:1${ino} 0 EOF\n2: FLOCK  ADVISORY  WRITE 11 ff:ff:${ino} 0 EOF\n`);
    expect(await devinRunning(ID, paths, table)).toBe(true);
    expect(await devinRunning(ID2, paths, table)).toBe(false);

    expect(await devinRunning(ID, paths, join(data, "no-proc"))).toBeNull();
    await rm(paths.locks, { recursive: true });
    expect(await devinRunning(ID, paths, table)).toBeNull();
  });

  test.if(process.platform === "linux")("a real flock on the lock file reads as running, and as stopped once released", async () => {
    const lock = join(paths.locks, `${ID}.lock`);
    const p = Bun.spawn(["flock", lock, "sh", "-c", "echo held; exec cat"], { stdin: "pipe", stdout: "pipe" });
    try {
      await p.stdout.getReader().read();
      expect(await devinRunning(ID, paths)).toBe(true);
    } finally {
      p.stdin.end();
      await p.exited;
    }
    expect(await devinRunning(ID, paths)).toBe(false);
  });
});

describe("devin: push", () => {
  test("the file goes up byte for byte, with the cwd and title only sessions.db knows; the same again writes nothing", async () => {
    const body = atif([step(1, "user"), step(2)], { final_metrics: { total_steps: 2 } });
    await seed(ID, body);
    await writeDeclared(ID, { label: "consumer" }, home);
    const r = await push();
    expect(r.status).toBe("pushed");
    expect(await at(A, ID, "transcript.json").text()).toBe(body);
    expect(await A.find(ID)).toMatchObject({ agent: "devin", cwd: "/w/repo", title: "stop the consumer", version: "3000.17.16", size: Buffer.byteLength(body) });
    expect((await A.readRemoteDeclared(ID))?.label).toBe("consumer");

    expect((await push()).status).toBe("unchanged");
    await writeDeclared(ID, { label: "renamed" }, home);
    expect((await push()).status).toBe("state");
    expect((await A.history((await A.find(ID))!)).map((h) => h.op)).toEqual(["push", "state"]);
  });

  test("a sessions.db that is gone does not stop the push, nor erase what an earlier push knew", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    await rm(paths.db);
    await seed(ID, atif([step(1), step(2)]));
    expect((await push()).meta).toMatchObject({ cwd: "/w/repo", title: "stop the consumer" });
    await seed(ID2, atif([step(1)]));
    expect((await push(ID2)).status).toBe("pushed");
  });

  test("the repo is read from the cwd's origin, and stays known after the cwd is reclaimed", async () => {
    const cwd = join(data, "work");
    const git = (...args: string[]) => Bun.spawn(["git", ...args], { stdout: "ignore", stderr: "ignore" }).exited;
    await git("init", cwd);
    await git("-C", cwd, "remote", "add", "origin", "https://github.com/o/r.git");
    const d = new Database(paths.db);
    d.run("UPDATE sessions SET working_directory = ?", [cwd]);
    d.close();
    await seed(ID, atif([step(1)]));
    expect((await push()).meta.repo).toBe("github.com/o/r");
    await rm(cwd, { recursive: true });
    expect((await push()).status).toBe("unchanged");
    await seed(ID, atif([step(1), step(2)]));
    expect((await push()).meta.repo).toBe("github.com/o/r");
  });

  test("a title given later is pushed though the transcript is the same", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    const d = new Database(paths.db);
    d.run("UPDATE sessions SET title = 'new title'");
    d.close();
    expect((await push()).status).toBe("pushed");
    expect((await A.find(ID))?.title).toBe("new title");
    expect(await stored()).toEqual(["transcript.json"]);
  });

  test("a transcript that lost its beginning (compaction) does not take it out of the store", async () => {
    const whole = atif([step(1), step(2), step(3)]);
    await seed(ID, whole);
    const first = (await push()).meta;
    const tail = atif([step(3), step(4)]);
    await seed(ID, tail);
    await push();
    expect(await stored()).toEqual([`transcript-${first.sha256}.json`, "transcript.json"]);
    expect(await at(A, ID, `transcript-${first.sha256}.json`).text()).toBe(whole);
    expect(await at(A, ID, "transcript.json").text()).toBe(tail);

    // 普通に伸びただけなら、前の写しは増えない
    await seed(ID, atif([step(3), step(4), step(5)]));
    await push();
    expect(await stored()).toEqual([`transcript-${first.sha256}.json`, "transcript.json"]);
  });

  test("a push cut off before session.json leaves nothing the next one overwrites unseen", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    // transcript.json だけ進み、session.json は前のまま、という途中の姿
    const orphan = atif([step(1), step(2)]);
    await at(A, ID, "transcript.json").write(orphan);
    await seed(ID, atif([step(3)]));
    await push();
    const kept = (await stored()).filter((n) => n !== "transcript.json");
    expect(kept).toHaveLength(1);
    expect(await at(A, ID, kept[0]!).text()).toBe(orphan);
  });

  test("a half-written file is refused, and the store's copy stays", async () => {
    const body = atif([step(1)]);
    await seed(ID, body);
    await push();
    for (const bad of [body.slice(0, -5), "", "[]", "null", '{"steps":{}}']) {
      await seed(ID, bad);
      await expect(push()).rejects.toThrow(/not a whole Devin transcript/);
    }
    expect(await at(A, ID, "transcript.json").text()).toBe(body);
  });

  test("--dry-run says pushed and writes nothing", async () => {
    await seed(ID, atif([step(1)]));
    expect((await push(ID, A, { dryRun: true })).status).toBe("pushed");
    expect(await A.find(ID)).toBeNull();
  });
});

describe("devin: prune", () => {
  const prune = async (running: () => Promise<boolean | null> = stopped, c = A) => pruneDevin(c, await local(), running);

  test("deletes the transcript once the store reads back identical, and nothing else of Devin's", async () => {
    await seed(ID, atif([step(1)]));
    await seed(ID2, atif([step(1)]));
    await Bun.write(join(paths.locks, `${ID}.lock`), "");
    const dbBefore = await Bun.file(paths.db).bytes();
    expect(await prune()).toMatchObject({ status: "refused", reason: expect.stringContaining("push first") });
    await push();
    expect((await prune()).status).toBe("pruned");
    expect(await readdir(paths.transcripts)).toEqual([`${ID2}.json`]);
    expect(await readdir(paths.locks)).toEqual([`${ID}.lock`]);
    expect(await Bun.file(paths.db).bytes()).toEqual(dbBefore);
    expect((await A.history((await A.find(ID))!)).map((h) => h.op)).toEqual(["push", "prune"]);
  });

  test("refuses a session that is running, and one it cannot tell about", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    expect(await prune(() => Promise.resolve(true))).toMatchObject({ status: "refused", reason: "session is running" });
    expect(await prune(() => Promise.resolve(null))).toMatchObject({ status: "refused", reason: expect.stringContaining("cannot tell") });
    expect(await local()).toBeDefined();
  });

  test("refuses when the file went on after the push, or the store's bytes are not what session.json says", async () => {
    const body = atif([step(1)]);
    await seed(ID, body);
    await push();
    await seed(ID, atif([step(1), step(2)]));
    expect(await prune()).toMatchObject({ status: "refused", reason: expect.stringContaining("does not match") });
    await seed(ID, body);
    await at(A, ID, "transcript.json").write(body.replace("step 1", "step X"));
    expect(await prune()).toMatchObject({ status: "refused", reason: expect.stringContaining("read back") });
    await at(A, ID, "transcript.json").delete();
    expect(await prune()).toMatchObject({ status: "refused", reason: expect.stringContaining("read back") });
    expect(await Bun.file((await local()).path).text()).toBe(body);
  });

  test("a file Devin rewrites between the check and the delete is put back", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    const later = atif([step(1), step(2)]);
    let asked = 0;
    const r = await prune(async () => {
      asked += 1;
      if (asked === 1) await seed(ID, later);
      return false;
    });
    expect(r).toMatchObject({ status: "refused", reason: expect.stringContaining("changed while") });
    expect(await readdir(paths.transcripts)).toEqual([`${ID}.json`]);
    expect(await Bun.file((await local()).path).text()).toBe(later);
  });

  test("a session that starts just before the file is moved aside gets it back; a file kept earlier is not overwritten", async () => {
    const body = atif([step(1)]);
    await seed(ID, body);
    await push();
    // 1 回目 (移す前) は止まっていて、2 回目 (移した後) は動いている / 分からない
    for (const second of [true, null]) {
      const answers: (boolean | null)[] = [false, second];
      expect((await prune(() => Promise.resolve(answers.shift()!))).status).toBe("refused");
      expect(await readdir(paths.transcripts)).toEqual([`${ID}.json`]);
    }

    // 移した後に Devin が新しい記録を書いたら、どちらも残す。次の prune も残したほうに触らない
    const newer = atif([step(1), step(2)]);
    let asked = 0;
    const r = await prune(async () => {
      asked += 1;
      if (asked === 2) await seed(ID, newer);
      return asked === 2;
    });
    expect(r.reason).toContain("is kept as");
    await push();
    expect((await prune()).status).toBe("pruned");
    const left = await readdir(paths.transcripts);
    expect(left).toHaveLength(1);
    expect(await Bun.file(join(paths.transcripts, left[0]!)).text()).toBe(body);
  });

  test("another machine's session of the same name is not this one's copy", async () => {
    await seed(ID, atif([step(1)]));
    await push(ID, B);
    expect(await prune()).toMatchObject({ status: "refused", reason: expect.stringContaining("from this machine") });
  });
});

describe("devin: pull", () => {
  test("puts a pruned transcript back byte for byte, and never over a different one without --force", async () => {
    const body = atif([step(1)]);
    await seed(ID, body);
    await writeDeclared(ID, { label: "consumer" }, home);
    await push();
    await pruneDevin(A, await local(), stopped);
    const homeB = join(home, "other");
    const r = await pullDevin(A, ID, { home: homeB, paths });
    expect([r.status, r.stateApplied]).toEqual(["pulled", true]);
    expect((await readDeclared(ID, homeB)).label).toBe("consumer");
    expect(await Bun.file(r.path).text()).toBe(body);
    expect((await pullDevin(A, ID, { home, paths })).status).toBe("already-here");

    await seed(ID, atif([step(9)]));
    await expect(pullDevin(A, ID, { home, paths })).rejects.toThrow(/different content/);
    const forced = await pullDevin(A, ID, { home, paths, force: true });
    expect(await Bun.file(forced.path).text()).toBe(body);
    expect(await Bun.file(forced.replaced!).text()).toBe(atif([step(9)]));
  });

  test("a file Devin writes while the copy is being fetched is not replaced", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    const path = (await local()).path;
    await rm(path);
    const written = atif([step(7)]);
    // 手元に無いことを見た後、transcript.json を取りに行く時点で Devin が書く
    const slow = new TranscriptClient(A.store, A.origin);
    const file = slow.s3.file.bind(slow.s3);
    slow.s3.file = ((key: string) => {
      if (key.endsWith("/transcript.json")) writeFileSync(path, written);
      return file(key);
    }) as typeof slow.s3.file;
    await expect(pullDevin(slow, ID, { home, paths })).rejects.toThrow(/different content/);
    expect(await readdir(paths.transcripts)).toEqual([`${ID}.json`]);
    expect(await Bun.file(path).text()).toBe(written);
  });

  test("a damaged copy is not installed", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    await rm(join(paths.transcripts, `${ID}.json`));
    await at(A, ID, "transcript.json").write(atif([step(2)]));
    await expect(pullDevin(A, ID, { home, paths })).rejects.toThrow(/does not match session.json/);
    expect(await readdir(paths.transcripts)).toEqual([]);
  });

  test("the same name on two other machines is two sessions: neither is picked", async () => {
    await seed(ID, atif([step(1)]));
    await push(ID, B);
    const C = new TranscriptClient(A.store, { machine: "host-c", user: "carol" });
    const fresh = devinPaths({ XDG_DATA_HOME: join(data, "host-c") });
    expect((await pullDevin(C, ID, { home, paths: fresh })).status).toBe("pulled");
    await push(ID, A);
    await expect(pullDevin(C, ID, { home, paths: fresh })).rejects.toThrow(/different Devin session on each of/);
  });

  test("another machine's session is not put in the place of this machine's own one of that name", async () => {
    // このマシンの会話は sessions.db にだけ残り、JSON は Devin が消した
    await seed(ID, atif([step(1)]));
    await push(ID, B);
    await rm(join(paths.transcripts, `${ID}.json`));
    await expect(pullDevin(A, ID, { home, paths, force: true })).rejects.toThrow(/has its own Devin session/);
    expect(await readdir(paths.transcripts)).toEqual([]);
  });
});

describe("devin: naming and selecting", () => {
  test("the store resolves a Devin id only when it is whole", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    expect(await A.resolve(ID)).toBe(ID);
    expect(await A.resolve("Aback-Ring")).toBe(ID);
    expect(await A.resolve("aback-rin")).toBeNull();
    expect(await A.resolve("aback")).toBeNull();
  });

  test("a copy in the store does not make a Devin session `remote`: whether it runs here is not looked at", async () => {
    await seed(ID, atif([step(1)]));
    await push();
    expect(await lifecycleOf(ID, new Set(), false, A)).toBe("unknown");
  });

  test("ids and selectors take Devin sessions apart from Claude Code's; a clash stops", async () => {
    await seed(ID, atif([step(1)]));
    await seed("deadbeef-cafe", atif([step(1)]));
    await Bun.write(join(home, "projects", encodeCwd("/w"), `${UUID1}.jsonl`), "{}\n");
    await writeDeclared(ID, { archived: true }, home);
    const names = async (ids: string[], sel: Parameters<typeof select>[1], opts = {}) => {
      const r = await select(ids, sel, { home, devin: paths, ...opts });
      return { claude: r.picked.map((t) => t.sessionId), devin: r.devin.picked.map((t) => t.sessionId).sort() };
    };
    expect(await names([ID.toUpperCase()], {})).toEqual({ claude: [], devin: [ID] });
    await expect(names(["aback"], {})).rejects.toThrow(/no local transcript/);
    for (const id of ["deadbeef-cafe", "DEADBEEF-CAFE"]) await expect(names([id], {})).rejects.toThrow(/also the prefix of/);
    expect(await names([], { archived: true })).toEqual({ claude: [], devin: [ID] });
    // 自分の home を渡す呼び手 (テスト) は、名指ししない限り本物の Devin の置き場所を見ない
    const before = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = data;
    try {
      expect((await localDevinTranscripts()).length).toBe(2);
      expect((await select([], { archived: true }, { home })).devin.picked).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = before;
    }
  });

  test.if(process.platform === "linux")("--ended leaves out a running Devin session, prune --archived says it skipped it", async () => {
    await seed(ID, atif([step(1)]));
    await seed(ID2, atif([step(1)]));
    await writeDeclared(ID, { archived: true }, home);
    const p = Bun.spawn(["flock", join(paths.locks, `${ID}.lock`), "sh", "-c", "echo held; exec cat"], { stdin: "pipe", stdout: "pipe" });
    try {
      await p.stdout.getReader().read();
      const ended = await select([], { ended: true }, { home, devin: paths });
      expect(ended.devin.picked.map((t) => t.sessionId)).toEqual([ID2]);
      const archived = await select([], { archived: true }, { home, devin: paths, excludeRunning: true });
      expect([archived.devin.picked, archived.devin.skippedRunning.map((t) => t.sessionId)]).toEqual([[], [ID]]);
    } finally {
      p.stdin.end();
      await p.exited;
    }
  });

  test.if(process.platform === "linux")("the command: push --ended, ls, prune --ended, pull", async () => {
    const body = atif([step(1)]);
    await seed(ID, body);
    const tr = async (...args: string[]) => {
      const p = Bun.spawn(["bun", "run", join(import.meta.dir, "index.ts"), "tr", ...args], {
        env: { ...process.env, CCX_HUB_URL: A.store.endpoint, CCX_TRANSCRIPT_PREFIX: "p", CCX_MACHINE: "host-a", XDG_CONFIG_HOME: root, CLAUDE_CONFIG_DIR: home, XDG_DATA_HOME: data, DEVIN_SESSIONS_DIR: "", CHISEL_SESSION_DB: "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    };
    expect(await tr("push", "--ended")).toMatchObject({ code: 0, out: expect.stringMatching(/^pushed +aback-ring .*\/w\/repo\n$/) });
    expect((await tr("ls")).out).toMatch(/^aback-ring +host-a .*\/w\/repo +devin\n$/);
    expect(await tr("prune", "--ended")).toMatchObject({ code: 0, out: expect.stringMatching(/^pruned +aback-ring /) });
    expect(await readdir(paths.transcripts)).toEqual([]);
    const back = await tr("pull", ID);
    expect([back.code, back.out]).toEqual([0, expect.stringContaining("resumes from its own sessions.db")]);
    expect(await Bun.file(join(paths.transcripts, `${ID}.json`)).text()).toBe(body);
  }, 20_000);
});
