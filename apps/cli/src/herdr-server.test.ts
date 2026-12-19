/** repodir ごとの herdr サーバーの名前 (#379) */

import { expect, test } from "bun:test";

import { onServer, runningServers, serverForRepodir, validServer } from "./herdr-server.ts";

const root = "/home/u/.repodirs";

test("repodir のサーバー名は <owner>.<repo>、その下のディレクトリでも同じ", () => {
  expect(serverForRepodir(`${root}/github.com/TakashiAihara/ccx/01KXDGS6PVE009`, root)).toBe("TakashiAihara.ccx");
  expect(serverForRepodir(`${root}/github.com/TakashiAihara/ccx/01KXDGS6PVE009/apps/cli`, root)).toBe("TakashiAihara.ccx");
  expect(serverForRepodir(`${root}/github.com/TakashiAihara/ccx/01KXDGS6PVE009/`, `${root}/`)).toBe("TakashiAihara.ccx");
});

test("repo 名の . はそのまま残り、最初の . で owner と repo に分け直せる", () => {
  const name = serverForRepodir(`${root}/github.com/TakashiAihara/foo.bar/01KXDGS6PVE009`, root)!;
  expect(name).toBe("TakashiAihara.foo.bar");
  const at = name.indexOf(".");
  expect([name.slice(0, at), name.slice(at + 1)]).toEqual(["TakashiAihara", "foo.bar"]);
});

test("repodir でなければ名指ししない", () => {
  expect(serverForRepodir("/home/u/work/ccx", root)).toBeUndefined();
  expect(serverForRepodir(root, root)).toBeUndefined();
  expect(serverForRepodir(`${root}/github.com/TakashiAihara/ccx`, root)).toBeUndefined();
  expect(serverForRepodir(`${root}/.mirror/github.com/TakashiAihara/ccx.git`, root)).toBeUndefined();
  expect(serverForRepodir(`${root}-other/github.com/TakashiAihara/ccx/01KXDGS6PVE009`, root)).toBeUndefined();
});

test("入れ子の owner (GitLab の subgroup) は名指しせず、repo を取り違えない", () => {
  expect(serverForRepodir(`${root}/gitlab.com/group/sub/app/01KXDGS6PVE009`, root)).toBeUndefined();
  expect(serverForRepodir(`${root}/gitlab.com/group/sub/app/01KXDGS6PVE009/src`, root)).toBeUndefined();
});

test("dir-id の無いパスは repodir とみなさない", () => {
  expect(serverForRepodir(`${root}/github.com/TakashiAihara/ccx/scratch`, root)).toBeUndefined();
});

test("owner に . があって分け直せない名前、herdr が受け取らない名前は名指ししない", () => {
  expect(serverForRepodir(`${root}/git.example.com/my.org/repo/01KXDGS6PVE009`, root)).toBeUndefined();
  expect(serverForRepodir(`${root}/github.com/${"o".repeat(40)}/${"r".repeat(30)}/01KXDGS6PVE009`, root)).toBeUndefined();
  expect(serverForRepodir(`${root}/example.com/team/répo/01KXDGS6PVE009`, root)).toBeUndefined();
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
