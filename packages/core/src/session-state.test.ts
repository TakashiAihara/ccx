import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  atomicTempPath,
  claudeHome,
  EMPTY_DECLARED,
  isMetaKey,
  readMetaValue,
  flagsOf,
  holdsDeclared,
  isEmptyDeclared,
  couldBeUuidPrefix,
  isSessionId,
  markedSessionIds,
  markPatch,
  normalizeDeclared,
  readDeclared,
  resolveSessionId,
  sameDeclared,
  sessionDir,
  writeDeclared,
} from "./session-state.ts";

const SID = "0f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
const textCases = (await Bun.file(join(import.meta.dir, "../testdata/text-cases.json")).json()) as {
  text: { file?: string; hex?: string; value: string }[];
  meta: { file?: string; hex?: string; value: string | null }[];
};

const roleCases = (await Bun.file(join(import.meta.dir, "../testdata/role-cases.json")).json()) as {
  rule: { value: string; valid: boolean }[];
  read: { file?: string; hex?: string; role: string }[];
};
/** label の履歴。時刻は書いた瞬間のものなので形だけ見る */
const h = (...labels: string[]) => labels.map((label) => ({ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), label }));
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ccx-state-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("claudeHome: an empty CLAUDE_CONFIG_DIR is the same as unset (#176)", () => {
  const def = claudeHome({});
  expect(def).toBe(join(homedir(), ".claude"));
  expect(claudeHome({ CLAUDE_CONFIG_DIR: "" })).toBe(def);
  expect(claudeHome({ CLAUDE_CONFIG_DIR: "/x/acct" })).toBe("/x/acct");
});

describe("session-state: local files under ~/.claude/sessions/<id>/", () => {
  test("nothing written reads as the empty state; archived is an empty file, label the hook's text file", async () => {
    expect(await readDeclared(SID, home)).toEqual(EMPTY_DECLARED);
    expect(isEmptyDeclared(await readDeclared(SID, home))).toBe(true);

    const dir = join(home, "sessions", SID);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "archived"), "");
    await Bun.write(join(dir, "label"), "scope｜step\n");
    // 利用者側の marker (done / delete) は ccx の状態ではない: 読まない。pinned は ccx-agent が読むので top level に上げた (docs/design/reap.md)
    await Bun.write(join(dir, "done"), "");
    await Bun.write(join(dir, "pinned"), "");
    await Bun.write(join(dir, "delete"), "");
    const s = await readDeclared(SID, home);
    // ccx を通さず書かれた label (claude-config#966 より前の hook) は履歴に残らない (ccx が見ていない)
    expect(s).toEqual({ archived: true, later: null, pinned: true, label: "scope｜step", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: [] });
    expect(flagsOf(s)).toEqual(["archived", "pinned"]);
  });

  test("writeDeclared touches only the keys given, clears on false / empty string, and reads back", async () => {
    expect(await writeDeclared(SID, { archived: true, pinned: false, label: "x" }, home)).toEqual({ archived: true, later: null, pinned: false, label: "x", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: h("x") });
    expect(await Bun.file(join(home, "sessions", SID, "archived")).exists()).toBe(true);
    expect(await Bun.file(join(home, "sessions", SID, "label")).text()).toBe("x\n");

    // task を書いても archived / label は残る
    expect(await writeDeclared(SID, { task: "kaneo ccx#1" }, home)).toEqual({ archived: true, later: null, pinned: false, label: "x", task: "kaneo ccx#1", role: "", heartbeat: "", metadata: {}, labelHistory: h("x") });
    expect(await writeDeclared(SID, { archived: false, pinned: false, label: "" }, home)).toEqual({ ...EMPTY_DECLARED, task: "kaneo ccx#1", labelHistory: h("x", "") });
    expect(await Bun.file(join(home, "sessions", SID, "archived")).exists()).toBe(false);
    expect(await Bun.file(join(home, "sessions", SID, "label")).exists()).toBe(false);

    // role も同じ形: 1 行のファイル、空文字で消える、他の鍵は触らない
    expect((await writeDeclared(SID, { role: "worker" }, home)).role).toBe("worker");
    expect(await Bun.file(join(home, "sessions", SID, "role")).text()).toBe("worker\n");
    expect(await writeDeclared(SID, { role: "" }, home)).toEqual({ ...EMPTY_DECLARED, task: "kaneo ccx#1", labelHistory: h("x", "") });
    expect(await Bun.file(join(home, "sessions", SID, "role")).exists()).toBe(false);
    expect(normalizeDeclared({ role: "pm" }).role).toBe("pm");
    // 保存先の写し (state.json / center) から pinned が戻る。true 以外は立てない
    expect([normalizeDeclared({ pinned: true }).pinned, normalizeDeclared({ pinned: "yes" }).pinned, normalizeDeclared({}).pinned]).toEqual([true, false, false]);
    expect(sameDeclared(EMPTY_DECLARED, { ...EMPTY_DECLARED, role: "pm" })).toBe(false);
    expect(isEmptyDeclared({ ...EMPTY_DECLARED, role: "pm" })).toBe(false);

    // role は 1 行。書くときは拒み (何も書かない)、保存先やファイルから来た合わない値は「無い」と読む
    // 読み手と同じく trim して書く: ファイルと読んだ値を食い違わせない
    await writeDeclared(SID, { role: " worker " }, home);
    expect(await Bun.file(join(home, "sessions", SID, "role")).text()).toBe("worker\n");
    // 判定は trim の後: 読み手が "worker" と読む値を、書くときだけ拒まない
    expect((await writeDeclared(SID, { role: "worker\n" }, home)).role).toBe("worker");
    for (const { value, valid } of roleCases.rule) {
      if (valid) continue;
      await expect(writeDeclared(SID, { role: value }, home)).rejects.toThrow(/invalid role/);
    }
    expect((await readDeclared(SID, home)).role).toBe("worker");
    for (const { value, valid } of roleCases.rule) expect([value, normalizeDeclared({ role: value }).role]).toEqual([value, valid ? value : ""]);
    for (const c of roleCases.read) {
      await Bun.write(join(home, "sessions", SID, "role"), c.hex ? Buffer.from(c.hex, "hex") : c.file!);
      expect([c.file ?? c.hex, (await readDeclared(SID, home)).role]).toEqual([c.file ?? c.hex, c.role]);
    }
    await writeDeclared(SID, { role: "" }, home);
  });

  test("a label file that is not UTF-8 is not seeded into the label history (#191)", async () => {
    const dir = join(home, "sessions", SID);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "label"), Buffer.from("77ff72", "hex"));
    const s = await writeDeclared(SID, { label: "named" }, home);
    expect(s.labelHistory.map((e) => e.label)).toEqual(["named"]);
  });

  test("label / task / meta are read by the table shared with ccx-agent: not UTF-8 is absent, JS trim (#191)", async () => {
    const dir = join(home, "sessions", SID);
    await mkdir(join(dir, "meta"), { recursive: true });
    const bytes = (c: { file?: string; hex?: string }) => (c.hex ? Buffer.from(c.hex, "hex") : c.file!);
    for (const c of textCases.text) {
      await Bun.write(join(dir, "label"), bytes(c));
      await Bun.write(join(dir, "task"), bytes(c));
      const s = await readDeclared(SID, home);
      expect([c.file ?? c.hex, s.label, s.task]).toEqual([c.file ?? c.hex, c.value, c.value]);
    }
    for (const c of textCases.meta) {
      await Bun.write(join(dir, "meta", "k"), bytes(c));
      expect([c.file ?? c.hex, (await readDeclared(SID, home)).metadata.k ?? null, await readMetaValue(SID, "k", home)]).toEqual([c.file ?? c.hex, c.value, c.value]);
    }
  });

  test("label history: one line per change, not per write; a pulled history replaces the file; a torn line is skipped", async () => {
    const file = join(home, "sessions", SID, "labels.jsonl");
    await writeDeclared(SID, { label: "a" }, home);
    // 同じ名前の書き直し (前後の空白だけ違うものも) と、label を含まない patch は記録しない
    await writeDeclared(SID, { label: "a" }, home);
    await writeDeclared(SID, { label: " a " }, home);
    expect(await Bun.file(join(home, "sessions", SID, "label")).text()).toBe("a\n");
    await writeDeclared(SID, { task: "t" }, home);
    // 比べる相手は履歴の最後: label ファイルだけ先に変わっていても (claude-config#966 より前の hook が書いた / 履歴に足す前に落ちた) 記録する
    await Bun.write(join(home, "sessions", SID, "label"), "b\n");
    await writeDeclared(SID, { label: "b" }, home);
    const s = await writeDeclared(SID, { label: "c" }, home);
    expect(s.labelHistory).toEqual(h("a", "b", "c"));

    // 書きかけで切れた行は飛ばす (履歴全体を失わない)。次の変更も切れた行に続けて書かず、失わない
    await appendFile(file, '{"at":"2026-');
    expect((await readDeclared(SID, home)).labelHistory).toEqual(h("a", "b", "c"));
    expect((await writeDeclared(SID, { label: "d" }, home)).labelHistory).toEqual(h("a", "b", "c", "d"));

    // pull が渡す履歴は足さずに丸ごと置き、label が変わっても重ねて記録しない
    const pulled = [{ at: "2026-09-01T00:00:00.000Z", label: "x" }];
    expect((await writeDeclared(SID, { label: "x", labelHistory: pulled }, home)).labelHistory).toEqual(pulled);
    expect(await writeDeclared(SID, { labelHistory: [] }, home)).toMatchObject({ label: "x", labelHistory: [] });
    expect(await Bun.file(file).exists()).toBe(false);

    // 保存先の壊れた形は落とす
    expect(normalizeDeclared({ labelHistory: [{ at: "t", label: "ok" }, { at: 1, label: "n" }, null, "s"] }).labelHistory).toEqual([{ at: "t", label: "ok" }]);
    expect(normalizeDeclared({ labelHistory: "nope" }).labelHistory).toEqual([]);
  });

  test("a broken meta/ or labels.jsonl does not stop the label itself from being written", async () => {
    const dir = join(home, "sessions", SID);
    await mkdir(join(dir, "labels.jsonl"), { recursive: true });
    await Bun.write(join(dir, "meta"), "not a directory");
    await expect(writeDeclared(SID, { label: "second" }, home)).rejects.toThrow();
    expect(await Bun.file(join(dir, "label")).text()).toBe("second\n");
  });

  test("history terms: a history alone is not empty; same length with a different entry is not the same", () => {
    const one = { ...EMPTY_DECLARED, labelHistory: [{ at: "t1", label: "a" }] };
    expect(isEmptyDeclared(one)).toBe(false);
    expect(sameDeclared(one, { ...EMPTY_DECLARED, labelHistory: [{ at: "t1", label: "b" }] })).toBe(false);
    expect(sameDeclared(one, { ...EMPTY_DECLARED, labelHistory: [{ at: "t2", label: "a" }] })).toBe(false);
    expect(sameDeclared(one, { ...EMPTY_DECLARED, labelHistory: [{ at: "t1", label: "a" }] })).toBe(true);
  });

  test("label history: the name a session had before ccx first recorded one is kept, dated by the label file", async () => {
    const dir = join(home, "sessions", SID);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "label"), "from-hook\n");
    await utimes(join(dir, "label"), new Date("2026-09-01T00:00:00Z"), new Date("2026-09-01T00:00:00Z"));
    const s = await writeDeclared(SID, { label: "by-ccx" }, home);
    expect(s.labelHistory).toEqual([{ at: "2026-09-01T00:00:00.000Z", label: "from-hook" }, { at: expect.any(String), label: "by-ccx" }]);
    // hook が付けた名前と同じ名前を ccx で書いても、最初の記録として残る (履歴が空のときにファイルと比べない)
    await rm(join(dir, "labels.jsonl"));
    await Bun.write(join(dir, "label"), "same\n");
    expect((await writeDeclared(SID, { label: "same" }, home)).labelHistory).toEqual(h("same"));
    // hook が付けた名前を ccx で消すと、その名前 (種) と消したことの 2 件
    await rm(join(dir, "labels.jsonl"));
    await Bun.write(join(dir, "label"), "to-clear\n");
    expect((await writeDeclared(SID, { label: "" }, home)).labelHistory.map((e) => e.label)).toEqual(["to-clear", ""]);
    // 空を空で消すのは記録しない
    await rm(join(dir, "labels.jsonl"));
    await rm(join(dir, "label"), { force: true });
    expect((await writeDeclared(SID, { label: "" }, home)).labelHistory).toEqual([]);
    await writeDeclared(SID, { label: "by-ccx" }, home);
    // 種を置くのは最初の 1 回だけ
    await Bun.write(join(dir, "label"), "from-hook-again\n");
    expect((await writeDeclared(SID, { label: "next" }, home)).labelHistory.map((e) => e.label)).toEqual(["by-ccx", "next"]);
  });

  test("heartbeat is on / off / unset; anything else in the file or the store reads as unset", async () => {
    const file = join(home, "sessions", SID, "heartbeat");
    expect((await writeDeclared(SID, { heartbeat: "off" }, home)).heartbeat).toBe("off");
    expect(await Bun.file(file).text()).toBe("off\n");
    expect(isEmptyDeclared(await readDeclared(SID, home))).toBe(false);
    expect((await writeDeclared(SID, { heartbeat: "on" }, home)).heartbeat).toBe("on");
    expect((await writeDeclared(SID, { heartbeat: "" }, home)).heartbeat).toBe("");
    expect(await Bun.file(file).exists()).toBe(false);

    await Bun.write(file, "maybe\n");
    expect((await readDeclared(SID, home)).heartbeat).toBe("");
    expect(normalizeDeclared({ heartbeat: "yes" }).heartbeat).toBe("");
    expect(normalizeDeclared({ heartbeat: "off" }).heartbeat).toBe("off");
    expect(sameDeclared({ ...EMPTY_DECLARED, heartbeat: "on" }, EMPTY_DECLARED)).toBe(false);
  });

  test("label / task / role / heartbeat / meta/<key> are replaced by rename, leaving no temp file (#167)", async () => {
    const dir = join(home, "sessions", SID);
    const names = ["label", "task", "role", "heartbeat", "meta/owner"];
    await writeDeclared(SID, { label: "a", task: "t1", role: "r1", heartbeat: "off", metadata: { owner: "alice" } }, home);
    const ino = async () => Promise.all(names.map(async (n) => (await stat(join(dir, n))).ino));
    const before = await ino();
    await writeDeclared(SID, { label: "b", task: "t2", role: "r2", heartbeat: "on", metadata: { owner: "bob" } }, home);
    const after = await ino();
    // 上書きなら inode は変わらない。rename で置き換えたものだけが変わる
    expect(names.filter((_, i) => before[i] === after[i])).toEqual([]);
    const left = [...(await readdir(dir)), ...(await readdir(join(dir, "meta")))].filter((n) => n.endsWith(".tmp"));
    expect(left).toEqual([]);
  });

  test("writeDeclared writes each value to a dot temp file next to its target, never to the target (#167)", async () => {
    const spy = spyOn(Bun, "write");
    try {
      await writeDeclared(SID, { label: "a", task: "t", metadata: { owner: "alice" } }, home);
      const paths = spy.mock.calls.map((c) => String(c[0]));
      const dir = join(home, "sessions", SID);
      for (const target of [join(dir, "label"), join(dir, "task"), join(dir, "meta", "owner")]) {
        expect(paths).not.toContain(target);
        const tmp = paths.filter((p) => dirname(p) === dirname(target) && basename(p).startsWith(`.${basename(target)}.`));
        expect(tmp.length).toBe(1);
        expect(isMetaKey(basename(tmp[0]!))).toBe(false);
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("readMetaValue reads one key like readDeclared: absent or a directory is null, one trailing newline removed (#192)", async () => {
    const meta = join(home, "sessions", SID, "meta");
    await mkdir(join(meta, "dir"), { recursive: true });
    await Bun.write(join(meta, "owner"), "alice\n\n");
    expect(await readMetaValue(SID, "owner", home)).toBe("alice\n");
    expect(await readMetaValue(SID, "dir", home)).toBeNull();
    expect(await readMetaValue(SID, "none", home)).toBeNull();
    await expect(readMetaValue(SID, "../x", home)).rejects.toThrow(/invalid key/);
    // UTF-8 でない値は readDeclared の metadata と同じく無い (#191)
    await Bun.write(join(meta, "bin"), new Uint8Array([0x61, 0xff, 0x62]));
    expect(await readMetaValue(SID, "bin", home)).toBeNull();
    expect((await readDeclared(SID, home)).metadata.bin).toBeUndefined();
    // その key 自身が読めないのは無いではない
    await symlink("loop", join(meta, "loop"));
    await expect(readMetaValue(SID, "loop", home)).rejects.toThrow(/ELOOP/);
  });

  test("the temp file sits next to the target and its name is never a metadata key (#167)", () => {
    const p = atomicTempPath("/h/sessions/x/meta/owner");
    expect(dirname(p)).toBe("/h/sessions/x/meta");
    expect(basename(p)).toMatch(/^\.owner\..+\.tmp$/);
    expect(isMetaKey(basename(p))).toBe(false);
  });

  test("metadata: one file per key under meta/, empty file = key with no value, null removes it", async () => {
    const dir = join(home, "sessions", SID, "meta");
    expect((await writeDeclared(SID, { metadata: { done: "", owner: "alice" } }, home)).metadata).toEqual({ done: "", owner: "alice" });
    expect(await Bun.file(join(dir, "done")).text()).toBe("");
    expect(await Bun.file(join(dir, "owner")).text()).toBe("alice\n");
    expect(isEmptyDeclared(await readDeclared(SID, home))).toBe(false);
    expect(await markedSessionIds(home)).toEqual([SID]);

    // 他の鍵は触らない
    expect((await writeDeclared(SID, { metadata: { owner: null }, task: "t" }, home)).metadata).toEqual({ done: "" });
    expect(await Bun.file(join(dir, "owner")).exists()).toBe(false);
    expect(await writeDeclared(SID, { metadata: { done: null }, task: "" }, home)).toEqual(EMPTY_DECLARED);
    expect(await markedSessionIds(home)).toEqual([]);

    // パスになる key は通さない (書く前に止まる: まだ何も無い session に、ディレクトリも作らない)
    const fresh = "1f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
    for (const k of ["..", ".hidden", "a/b", "a=b", "", "-x", "Done", "x".repeat(129)]) {
      await expect(writeDeclared(fresh, { metadata: { [k]: "" } }, home)).rejects.toThrow(/invalid metadata key/);
    }
    expect(existsSync(join(home, "sessions", fresh))).toBe(false);
    // 無い key の unset も宣言: 保存先の古い写しに残る key を pull が戻さない
    expect(await writeDeclared(fresh, { metadata: { nope: null } }, home)).toEqual(EMPTY_DECLARED);
    expect(await holdsDeclared(fresh, home)).toBe(true);
    // __proto__ は正しい key: prototype の setter に食われず残る。値の空白と改行は往復で変わらない
    // (リテラル `{ __proto__: … }` は key を作らないので JSON から組む)
    const oddMeta = normalizeDeclared(JSON.parse('{"metadata": {"__proto__": "p", "sp": "  two  ", "nl": "a\\n"}}')).metadata;
    expect(Object.keys(oddMeta)).toEqual(["__proto__", "nl", "sp"]);
    const back = (await writeDeclared(SID, { metadata: oddMeta }, home)).metadata;
    expect(Object.entries(back)).toEqual([["__proto__", "p"], ["nl", "a\n"], ["sp", "  two  "]]);
    await writeDeclared(SID, { metadata: Object.fromEntries(Object.keys(oddMeta).map((k) => [k, null])) }, home);
    // 手で置かれた不正な名前のファイルは読まない
    await Bun.write(join(dir, ".swp"), "");
    // key の形でもディレクトリは読めない (EISDIR): 数えず、readDeclared も落ちない
    await mkdir(join(dir, "sub"), { recursive: true });
    expect((await readDeclared(SID, home)).metadata).toEqual({});
    // 読めない key のファイル (自分を指す symlink = ELOOP) は数えずに済ませない
    await symlink("loop", join(dir, "loop"));
    await expect(readDeclared(SID, home)).rejects.toThrow(/ELOOP/);
    // 先の無い symlink (ENOENT) は無い key
    await rm(join(dir, "loop"));
    await symlink("nowhere", join(dir, "gone"));
    expect((await readDeclared(SID, home)).metadata).toEqual({});
    // 読めない meta は空にしない (空で push すると保存先の key を消す)
    await rm(dir, { recursive: true });
    await Bun.write(dir, "not a dir");
    await expect(readDeclared(SID, home)).rejects.toThrow(/ENOTDIR/);
    // 解決の候補には残す (外すと曖昧な prefix が一意に見える)。他の session の解決も止めない
    const other = "2f9a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
    await writeDeclared(other, { task: "t" }, home);
    expect((await markedSessionIds(home)).sort()).toEqual([SID, other].sort());
    await rm(dir);
  });

  test("normalizeDeclared keeps valid string metadata; sameDeclared compares metadata by content, not key order", () => {
    expect(normalizeDeclared({ metadata: { b: "2", a: "", "../x": "", n: 1 } }).metadata).toEqual({ a: "", b: "2" });
    expect(normalizeDeclared({ metadata: ["a"] }).metadata).toEqual({});
    expect(sameDeclared({ ...EMPTY_DECLARED, metadata: { a: "1", b: "" } }, { ...EMPTY_DECLARED, metadata: { b: "", a: "1" } })).toBe(true);
    expect(sameDeclared({ ...EMPTY_DECLARED, metadata: { a: "1" } }, { ...EMPTY_DECLARED, metadata: { a: "" } })).toBe(false);
    expect(sameDeclared({ ...EMPTY_DECLARED, metadata: { a: "" } }, EMPTY_DECLARED)).toBe(false);
    expect(sameDeclared(EMPTY_DECLARED, { ...EMPTY_DECLARED, metadata: { a: "" } })).toBe(false);
  });

  test("normalizeDeclared fills missing keys and drops wrong types; sameDeclared compares every field", () => {
    expect(normalizeDeclared(null)).toEqual(EMPTY_DECLARED);
    // truthy な文字列は true ではない。知らない鍵 (done 等) は捨てる
    expect(normalizeDeclared({ archived: "yes", label: 3, task: "t", done: true })).toEqual({ ...EMPTY_DECLARED, task: "t" });
    expect(normalizeDeclared({ archived: true })).toEqual({ ...EMPTY_DECLARED, archived: true });
    expect(sameDeclared(EMPTY_DECLARED, { ...EMPTY_DECLARED })).toBe(true);
    expect(sameDeclared(EMPTY_DECLARED, { ...EMPTY_DECLARED, archived: true })).toBe(false);
    expect(sameDeclared(EMPTY_DECLARED, { ...EMPTY_DECLARED, label: "a" })).toBe(false);
    expect(sameDeclared(EMPTY_DECLARED, { ...EMPTY_DECLARED, task: "a" })).toBe(false);
  });

  test("markedSessionIds lists uuid dirs with a mark only; resolveSessionId accepts a full id anywhere and a prefix only when unique", async () => {
    await writeDeclared(SID, { archived: true }, home);
    await mkdir(join(home, "sessions", "not-a-uuid"), { recursive: true });
    await Bun.write(join(home, "sessions", "12345.json"), "{}");
    // 印を外して空になったディレクトリ / hook のファイルしか無いディレクトリは数えない
    const cleared = `${SID.slice(0, 8)}-0000-4000-8000-000000000000`;
    await writeDeclared(cleared, { archived: true }, home);
    await writeDeclared(cleared, { archived: false }, home);
    await Bun.write(join(home, "sessions", cleared, "label-history.json"), "{}");
    expect(await markedSessionIds(home)).toEqual([SID]);
    expect(await markedSessionIds(join(home, "nope"))).toEqual([]);

    const other = `${SID.slice(0, 8)}-ffff-4fff-8fff-ffffffffffff`;
    expect(resolveSessionId(SID.slice(0, 8), [SID])).toBe(SID);
    // 大文字で受けても小文字の id に解く (Linux では別ディレクトリになり、push が印を見失う)
    expect(resolveSessionId(SID.toUpperCase(), [])).toBe(SID);
    expect(resolveSessionId(SID.slice(0, 8).toUpperCase(), [SID])).toBe(SID);
    expect(() => resolveSessionId(SID.slice(0, 8), [SID, other])).toThrow(/matches 2 sessions/);
    expect(resolveSessionId(SID.slice(0, 10), [SID, other])).toBe(SID);
    expect(() => resolveSessionId("ffffffff", [SID])).toThrow(/no local session/);
    // 完全な id は手元に無くても通す (印は transcript より前に付けることがある)
    expect(resolveSessionId(other, [])).toBe(other);
  });

  test("a Devin CLI session id (word-word) is a full id: resolved as itself, never a prefix candidate (#373)", async () => {
    // 印のある Devin の id も先頭一致の候補 (markedSessionIds) には入らない
    await writeDeclared("aback-ring", { label: "x" }, home);
    await writeDeclared(SID, { archived: true }, home);
    expect(await markedSessionIds(home)).toEqual([SID]);

    // 手元に無くても、別の Devin id の先頭に当たっても、それ自身
    expect(resolveSessionId("brave-shape", [])).toBe("brave-shape");
    expect(resolveSessionId("aback-ring", ["aback-ring", "aback-ringer"])).toBe("aback-ring");
    expect(resolveSessionId("a-" + "b".repeat(126), [])).toBe("a-" + "b".repeat(126));
    expect(resolveSessionId("Aback-Ring", [])).toBe("aback-ring");
    // 一語は Devin の id ではない: 今までどおり先頭一致 (UUID の先頭として)
    expect(() => resolveSessionId("aback", ["aback-ring"])).toThrow(/no local session/);
    // 区切り・数字・3 語以上・長すぎるものは id にならない (パスに使う)
    for (const bad of ["../etc", "-slug", "a--b", "ab12-cd", "aback-ring-x", "a-" + "b".repeat(127)]) {
      expect(() => resolveSessionId(bad, [])).toThrow(/no local session/);
    }
    expect(isSessionId("Some-Slug")).toBe(true);
    expect(isSessionId("aback-ring-x")).toBe(false);
    expect(() => resolveSessionId("aback-", [])).toThrow(/no local session/);
    expect(() => resolveSessionId("some-slug/x", [])).toThrow(/no local session/);
    expect(() => resolveSessionId("../x-y", [])).toThrow(/no local session/);
    // 全部 a-f の UUID の先頭は Devin の形にも当たる: 手元の UUID に当たれば止まる、当たらなければ Devin の id
    const hex = "deadbeef-cafe-4000-8000-000000000001";
    expect(() => resolveSessionId("deadbeef-cafe", [hex, "aback-ring"])).toThrow(/prefix of deadbeef-cafe-4000-8000-000000000001 and also a Devin session id/);
    expect(() => resolveSessionId("deadbeef-ca", [hex])).toThrow(/give the full UUID/);
    expect(resolveSessionId("deadbeef-cafe", ["deadbeef-0000-4000-8000-000000000001"])).toBe("deadbeef-cafe");
    // UUID しか扱わない呼び手 (resume) では、Devin の形も UUID の先頭として解く
    expect(resolveSessionId("deadbeef-cafe", [hex], { devin: false })).toBe(hex);
    expect(() => resolveSessionId("aback-ring", [hex], { devin: false })).toThrow(/no local session/);
    expect(couldBeUuidPrefix("deadbeef-cafe")).toBe(true);
    expect(couldBeUuidPrefix("deadbeef")).toBe(true);
    expect(couldBeUuidPrefix("DEADBEEF-CAFE")).toBe(true);
    expect(couldBeUuidPrefix("dead-beef")).toBe(false);
    expect(couldBeUuidPrefix("dead-bee")).toBe(false);
    expect(couldBeUuidPrefix("deadbeef-cafe-4000-8000a")).toBe(false);
    expect(couldBeUuidPrefix("deadbeef-cafe-4000-8000-")).toBe(true);
    expect(couldBeUuidPrefix("deadbeef-cafe-")).toBe(true);
    expect(couldBeUuidPrefix("deadbeef-cafg")).toBe(false);
    expect(couldBeUuidPrefix("")).toBe(false);
    expect(couldBeUuidPrefix(hex)).toBe(false);
  });
});

describe("later", () => {
  const at = new Date("2026-12-31T01:02:03.004Z");
  const file = () => join(sessionDir(SID, home), "later");

  test("it keeps when it was said and one line, and goes with archived only one at a time", async () => {
    await writeDeclared(SID, markPatch("archived", true), home);
    expect(await writeDeclared(SID, markPatch("later", true, " merge it ", at), home)).toMatchObject({ archived: false, later: { at: at.toISOString(), note: "merge it" } });
    expect(await Bun.file(file()).text()).toBe(`${at.toISOString()}\nmerge it\n`);
    // other marks leave it alone
    expect((await writeDeclared(SID, markPatch("pinned", true), home)).later?.note).toBe("merge it");
    expect(await writeDeclared(SID, markPatch("archived", true), home)).toMatchObject({ archived: true, later: null });
    expect(await Bun.file(file()).exists()).toBe(false);
    expect((await writeDeclared(SID, markPatch("later", true, "", at), home)).later).toEqual({ at: at.toISOString(), note: "" });
    expect((await writeDeclared(SID, markPatch("later", false), home)).later).toBeNull();
  });

  test("a note that is not one short line is refused before anything is written", async () => {
    for (const note of ["a\nb", "a\tb", "x".repeat(501)]) await expect(writeDeclared(SID, markPatch("later", true, note), home)).rejects.toThrow("invalid note");
    expect(await holdsDeclared(SID, home)).toBe(false);
  });

  test("a file without a time is no mark, and a note of more lines is dropped", async () => {
    await mkdir(sessionDir(SID, home), { recursive: true });
    for (const [text, later] of [["", null], ["soon\n", null], [`${at.toISOString()}`, { at: at.toISOString(), note: "" }], [`${at.toISOString()}\na\nb\n`, { at: at.toISOString(), note: "" }]] as const) {
      await Bun.write(file(), text);
      expect((await readDeclared(SID, home)).later).toEqual(later);
    }
  });

  test("it is part of the state that travels with the transcript", () => {
    const s = normalizeDeclared({ later: { at: at.toISOString(), note: "n" } });
    expect(s.later).toEqual({ at: at.toISOString(), note: "n" });
    expect([isEmptyDeclared(s), sameDeclared(s, EMPTY_DECLARED), sameDeclared(s, normalizeDeclared(JSON.parse(JSON.stringify(s))))]).toEqual([false, false, true]);
    // said again with the same line is still news to the store
    expect(sameDeclared(s, { ...s, later: { ...s.later!, at: new Date(0).toISOString() } })).toBe(false);
    for (const later of [true, "x", { note: "n" }, { at: 1 }, { at: "soon" }]) expect(normalizeDeclared({ later }).later).toBeNull();
  });
});
