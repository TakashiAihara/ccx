/** repodir ごとの herdr サーバーの名前 (#379) */

import { expect, test } from "bun:test";

import { onServer, runningServers, serverForRepodir, validServer } from "./herdr-server.ts";

const root = "/home/u/.repodirs";

/** パスだけで決まる場合: dir-id の名前のディレクトリはどれも clone とみなす */
const byPath = (cwd: string, r: string) => serverForRepodir(cwd, r, () => true);

test("repodir のサーバー名は <owner>.<repo>、その下のディレクトリでも同じ", () => {
  expect(byPath(`${root}/github.com/TakashiAihara/ccx/01KXDGS6PVE009`, root)).toBe("TakashiAihara.ccx");
  expect(byPath(`${root}/github.com/TakashiAihara/ccx/01KXDGS6PVE009/apps/cli`, root)).toBe("TakashiAihara.ccx");
  expect(byPath(`${root}/github.com/TakashiAihara/ccx/01KXDGS6PVE009/`, `${root}/`)).toBe("TakashiAihara.ccx");
});

test("repo 名の . はそのまま残り、最初の . で owner と repo に分け直せる", () => {
  const name = byPath(`${root}/github.com/TakashiAihara/foo.bar/01KXDGS6PVE009`, root)!;
  expect(name).toBe("TakashiAihara.foo.bar");
  const at = name.indexOf(".");
  expect([name.slice(0, at), name.slice(at + 1)]).toEqual(["TakashiAihara", "foo.bar"]);
});

test("repodir でなければ名指ししない", () => {
  expect(serverForRepodir("/home/u/work/ccx", root)).toBeUndefined();
  expect(serverForRepodir(root, root)).toBeUndefined();
  expect(byPath(`${root}/github.com/TakashiAihara/ccx`, root)).toBeUndefined();
  expect(byPath(`${root}/.mirror/github.com/TakashiAihara/ccx.git`, root)).toBeUndefined();
  expect(byPath(`${root}-other/github.com/TakashiAihara/ccx/01KXDGS6PVE009`, root)).toBeUndefined();
});

test("入れ子の owner (GitLab の subgroup) は名指しせず、repo を取り違えない", () => {
  expect(byPath(`${root}/gitlab.com/group/sub/app/01KXDGS6PVE009`, root)).toBeUndefined();
  expect(byPath(`${root}/gitlab.com/group/sub/app/01KXDGS6PVE009/src`, root)).toBeUndefined();
});

test("repo 名が dir-id の形でも、clone でなければ境目にしない", () => {
  const clone = `${root}/gitlab.com/group/sub/01KXDGS6PVE009/01KXDXSV3SE009`;
  const isClone = (dir: string) => dir === clone;
  expect(serverForRepodir(clone, root, isClone)).toBeUndefined();
  expect(serverForRepodir(`${root}/github.com/TakashiAihara/01KXDGS6PVE009/01KXDXSV3SE009`, root, (d) => d === `${root}/github.com/TakashiAihara/01KXDGS6PVE009/01KXDXSV3SE009`)).toBe(
    "TakashiAihara.01KXDGS6PVE009",
  );
});

test("境目の候補が 2 つあれば、どちらとも決めずに名指ししない", () => {
  // group/sub の repodir 01KXDGS6PVE009 の中に、owner group/sub・repo 01KXDGS6PVE009 の repodir がある
  const outer = `${root}/gitlab.com/group/sub/01KXDGS6PVE009`;
  const inner = `${outer}/01KXDXSV3SE009`;
  const isClone = (dir: string) => dir === outer || dir === inner;
  expect(serverForRepodir(inner, root, isClone)).toBeUndefined();
  expect(serverForRepodir(`${inner}/src`, root, isClone)).toBeUndefined();
});

test("既定では .git のあるディレクトリを clone とみなす", async () => {
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const r = await mkdtemp(`${tmpdir()}/ccx-herdr-server-`);
  try {
    const dir = `${r}/github.com/TakashiAihara/ccx/01KXDGS6PVE009`;
    await mkdir(`${dir}/src`, { recursive: true });
    expect(serverForRepodir(`${dir}/src`, r)).toBeUndefined();
    await mkdir(`${dir}/.git`);
    expect(serverForRepodir(`${dir}/src`, r)).toBe("TakashiAihara.ccx");
  } finally {
    await rm(r, { recursive: true, force: true });
  }
});

test("symlink を通った root や cwd でも、実体で比べて同じ repodir に着く", async () => {
  const { mkdtemp, mkdir, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const r = await mkdtemp(`${tmpdir()}/ccx-herdr-server-`);
  try {
    const dir = `${r}/real/github.com/TakashiAihara/ccx/01KXDGS6PVE009`;
    await mkdir(`${dir}/.git`, { recursive: true });
    await symlink(`${r}/real`, `${r}/link`);
    await symlink(dir, `${r}/here`);
    expect(serverForRepodir(dir, `${r}/link`)).toBe("TakashiAihara.ccx");
    expect(serverForRepodir(`${r}/here`, `${r}/real`)).toBe("TakashiAihara.ccx");
  } finally {
    await rm(r, { recursive: true, force: true });
  }
});

test("dir-id の無いパスは repodir とみなさない", () => {
  expect(byPath(`${root}/github.com/TakashiAihara/ccx/scratch`, root)).toBeUndefined();
});

test("owner に . があって分け直せない名前、herdr が受け取らない名前は名指ししない", () => {
  expect(byPath(`${root}/git.example.com/my.org/repo/01KXDGS6PVE009`, root)).toBeUndefined();
  expect(byPath(`${root}/github.com/${"o".repeat(40)}/${"r".repeat(30)}/01KXDGS6PVE009`, root)).toBeUndefined();
  expect(byPath(`${root}/example.com/team/répo/01KXDGS6PVE009`, root)).toBeUndefined();
});

test("サーバー名の規則は herdr のもの", () => {
  expect(validServer("TakashiAihara.ccx")).toBe(true);
  expect(validServer("a".repeat(64))).toBe(true);
  for (const bad of ["", ".", "..", "a/b", "a b", "a".repeat(65)]) expect(validServer(bad)).toBe(false);
});

test("session list --json から動いているサーバーだけを拾い、読めなければ null", () => {
  const out = JSON.stringify({
    sessions: [
      { name: "default", default: true, running: true },
      { name: "TakashiAihara.ccx", default: false, running: true },
      { name: "TakashiAihara.fuda", default: false, running: false },
    ],
  });
  expect(runningServers(out)).toEqual(new Set(["default", "TakashiAihara.ccx"]));
  expect(runningServers("nope")).toBeNull();
  expect(runningServers("{}")).toBeNull();
});

test("名指しは引数の先頭に置き、無ければ引数はそのまま", () => {
  expect(onServer("a.b", ["pane", "get", "w1:p1"])).toEqual(["--session", "a.b", "pane", "get", "w1:p1"]);
  expect(onServer(undefined, ["pane", "get", "w1:p1"])).toEqual(["pane", "get", "w1:p1"]);
});
