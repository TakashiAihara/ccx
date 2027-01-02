/**
 * gc の安全弁。ここが間違うと作業が消える。
 *
 * 「終わった」と「消してよい」は別の軸であることを固定する。done マーカーは AI agent の
 * 宣言であって許可ではない。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config } from "./config.ts";
import { blockers, checkBranches, isSafeToRemove, plan, reclaim } from "./gc.ts";
import { git } from "./git.ts";
import { metaPath, statePath, writeState } from "./meta.ts";
import { ensureMirror } from "./mirror.ts";
import { createRepodir } from "./repodir.ts";
import { parseRepoSpec } from "./repospec.ts";
import { encodeCwd, scanRepodirs, type RepodirInfo } from "./scan.ts";

const REMOTE = "https://github.com/test-owner/demo.git";

let tmp: string;
let cfg: Config;
let saved: string | undefined;

const spec = () => parseRepoSpec("test-owner/demo", { defaultHost: "github.com" });
const find = (infos: RepodirInfo[], path: string) => infos.find((i) => i.path === path)!;

/** 今の HEAD から branch を切り、files を 1 commit で足す。そのブランチに居るまま返る */
async function commitOn(path: string, branch: string, files: Record<string, string>): Promise<void> {
  await git(["config", "user.email", "t@example.com"], path);
  await git(["config", "user.name", "t"], path);
  await git(["switch", "--quiet", "-c", branch], path);
  for (const [f, body] of Object.entries(files)) {
    await Bun.write(join(path, f), body);
    await git(["add", f], path);
  }
  await git(["commit", "--quiet", "-m", `work on ${branch}`], path);
}

/** cwd で動いて閉じた session の transcript を置く。最後の書き込みは 1 日前 */
async function closedSession(home: string, cwd: string, id: string): Promise<string> {
  const path = join(home, "projects", encodeCwd(cwd), `${id}.jsonl`);
  await Bun.write(path, "{}\n");
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await utimes(path, yesterday, yesterday);
  return path;
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "ccx-gc-"));
  const source = join(tmp, "source.git");

  const work = join(tmp, "work");
  await git(["init", "--quiet", "--initial-branch", "main", work]);
  await git(["config", "user.email", "t@example.com"], work);
  await git(["config", "user.name", "t"], work);
  await Bun.write(join(work, "README.md"), "# demo\n");
  await git(["add", "README.md"], work);
  await git(["commit", "--quiet", "-m", "init"], work);
  await git(["clone", "--quiet", "--bare", work, source]);
  await git(["symbolic-ref", "HEAD", "refs/heads/main"], source);

  const gitconfig = join(tmp, "gitconfig");
  await Bun.write(gitconfig, `[url "file://${source}"]\n\tinsteadOf = ${REMOTE}\n`);
  saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;

  cfg = {
    root: join(tmp, "repodirs"),
    mirrorRoot: join(tmp, "repodirs", ".mirror"),
    defaultHost: "github.com",
    machine: "test-machine",
    protocol: "https",
    mirrorMaxAgeMs: 600_000,
    defaults: { agent: "claude" },
    resume: { command: "claude --resume {session_id}", agent: "claude" },
  };
});

afterAll(async () => {
  if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved;
  await rm(tmp, { recursive: true, force: true });
});

describe("blockers", () => {
  test("何も持っていない repodir は削除して安全", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    const info = find(await scanRepodirs(cfg), r.path);

    expect(blockers(info)).toEqual([]);
    expect(isSafeToRemove(info)).toBe(true);
  });

  test("cwd が repodir の中にあるプロセスがあれば止める。隣の名前の dir は数えない (#221)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    const proc = await mkdtemp(join(tmp, "proc-"));
    const fake = async (pid: number, cwd: string, comm: string) => {
      await mkdir(join(proc, String(pid)), { recursive: true });
      await symlink(cwd, join(proc, String(pid), "cwd"));
      await Bun.write(join(proc, String(pid), "comm"), `${comm}\n`);
    };
    await fake(101, r.path, "zsh");
    await fake(102, join(r.path, "apps"), "vim");
    await fake(103, `${r.path}x`, "bash");
    await fake(104, tmp, "bash");
    await Bun.write(join(proc, "self"), "");

    const info = find(await scanRepodirs(cfg, { procRoot: proc }), r.path);
    expect(info.processes.sort((a, b) => a.pid - b.pid)).toEqual([{ pid: 101, command: "zsh" }, { pid: 102, command: "vim" }]);
    expect(blockers(info)).toContain("2 process(es) have their cwd in it: 101 zsh, 102 vim");
  });

  describe("手元に transcript が残る session の repodir は、閉じていても残す (#371)", () => {
    const A = "aaaaaaaa-0000-4000-8000-000000000001";
    const B = "bbbbbbbb-0000-4000-8000-000000000002";
    const kept = (...ids: string[]) => [
      `transcripts of ${ids.length} session(s) are still on this machine: ${ids.map((i) => i.slice(0, 8)).join(", ")} (to free it: ccx tr push <id>..., then ccx tr prune <id>...)`,
    ];
    const setup = async () => {
      const r = await createRepodir(cfg, spec(), {}, "0.1.0");
      const home = await mkdtemp(join(tmp, "claude-"));
      const check = async (claudeHomes = [home], c = cfg, path = r.path) => blockers(find(await scanRepodirs(c, { claudeHomes }), path));
      return { r, home, check };
    };

    test("1 日前に閉じた session で止まり、transcript が消えれば止まらない", async () => {
      const { r, home, check } = await setup();
      const transcript = await closedSession(home, r.path, A);
      expect(await check()).toEqual(kept(A));
      await rm(transcript);
      expect(await check()).toEqual([]);
    });

    test("どの config dir にあっても数える。repodir の中の dir で動いた session も数える", async () => {
      const { r, home, check } = await setup();
      const other = await mkdtemp(join(tmp, "claude-"));
      await closedSession(home, join(r.path, "apps/cli"), B);
      await closedSession(other, r.path, A);
      expect(await check([home, other])).toEqual(kept(A, B));
      expect(await check([home])).toEqual(kept(B));
    });

    test("別の repodir の transcript では止まらない", async () => {
      const { home, check } = await setup();
      const neighbour = await createRepodir(cfg, spec(), {}, "0.1.0");
      await closedSession(home, neighbour.path, A);
      await closedSession(home, cfg.root, B);
      expect(await check()).toEqual([]);
    });

    test("root が symlink を通っていても、実パスで記録された transcript を数える", async () => {
      const { r, home, check } = await setup();
      const link = join(tmp, "root-link-371");
      await symlink(cfg.root, link);
      await closedSession(home, r.path, A);
      expect(await check([home], { ...cfg, root: link }, r.path.replace(cfg.root, link))).toEqual(kept(A));
    });

    test("path に / . _ 以外の記号があっても、Claude Code が付ける名前と tr pull が付ける名前の両方を数える", async () => {
      const { home } = await setup();
      const c = { ...cfg, root: join(tmp, "my root:3000") };
      const r = await createRepodir(c, spec(), {}, "0.1.0");
      const check = async () => blockers(find(await scanRepodirs(c, { claudeHomes: [home] }), r.path));
      const id = r.path.split("/").at(-1)!;
      await Bun.write(join(home, "projects", `${tmp.replaceAll(/[/._]/g, "-")}-my-root-3000-github-com-test-owner-demo-${id}`, `${A}.jsonl`), "{}\n");
      await closedSession(home, r.path, B);
      expect(await check()).toEqual(["a session is active", ...kept(A, B)]);
    });

    test("tr prune が消さないもの (session id でない名前、先の無い symlink) では止まらない", async () => {
      const { r, home, check } = await setup();
      await closedSession(home, r.path, "agent-0123abcd");
      await symlink(join(home, "nowhere"), join(home, "projects", encodeCwd(r.path), `${A}.jsonl`));
      expect(await check()).toEqual([]);
    });

    test("transcript の有無を調べられなければ止める", async () => {
      const unknown = ["cannot determine whether session transcripts are still on this machine"];
      const { r, home, check } = await setup();
      // 自分を指す symlink は ELOOP。root で走っても読めない
      const project = join(home, "projects", encodeCwd(r.path));
      await mkdir(join(home, "projects"));
      await symlink(project, project);
      expect(await check()).toEqual(unknown);

      const broken = await mkdtemp(join(tmp, "claude-"));
      await symlink(join(broken, "projects"), join(broken, "projects"));
      expect(await check([broken])).toEqual(unknown);
      // Claude Code を使っていないだけの machine では止めない
      expect(await check([join(tmp, "no-claude-here")])).toEqual([]);
    });
  });

  test("root が symlink を通っていても、実パスの cwd を数える (#221)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    const link = join(tmp, "root-link");
    await symlink(cfg.root, link);
    const proc = await mkdtemp(join(tmp, "proc-"));
    await mkdir(join(proc, "201"), { recursive: true });
    await symlink(r.path, join(proc, "201", "cwd"));
    await Bun.write(join(proc, "201", "comm"), "zsh\n");
    const viaLink = { ...cfg, root: link };
    const info = (await scanRepodirs(viaLink, { procRoot: proc })).find((i) => i.dirId === r.path.split("/").at(-1))!;
    expect(info.processes).toEqual([{ pid: 201, command: "zsh" }]);
  });

  test.skipIf(process.platform !== "linux")("本物の /proc: repodir の中で動くシェルを数える (#221)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    const p = Bun.spawn(["sleep", "60"], { cwd: r.path });
    try {
      const info = find(await scanRepodirs(cfg), r.path);
      expect(info.processes).toContainEqual({ pid: p.pid, command: "sleep" });
    } finally {
      p.kill();
      await p.exited;
    }
  });

  test("working tree が dirty なら止める", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await Bun.write(join(r.path, "scratch.txt"), "unsaved\n");

    const info = find(await scanRepodirs(cfg), r.path);
    expect(blockers(info)).toContain("the working tree is dirty");
  });

  test("未 push commit があれば止める", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await git(["config", "user.email", "t@example.com"], r.path);
    await git(["config", "user.name", "t"], r.path);
    await Bun.write(join(r.path, "new.txt"), "work\n");
    await git(["add", "new.txt"], r.path);
    await git(["commit", "--quiet", "-m", "unpushed work"], r.path);

    const info = find(await scanRepodirs(cfg), r.path);
    expect(info.git.unpushed).toBe(1);
    expect(blockers(info)).toContain("1 unpushed commit(s)");
  });

  test("今のブランチが push 済みでも、他のローカルブランチの未 push commit で止める (#370)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(r.path, "feat/other", { "only-here.txt": "work\n" });
    await git(["switch", "--quiet", "main"], r.path);

    const info = find(await scanRepodirs(cfg), r.path);
    expect(info.git.unpushed).toBe(0);
    expect(blockers(info)).toEqual(["unpushed commit(s) on local branch(es): feat/other (1)"]);

    const p = await plan([info]);
    expect(p.remove).toHaveLength(0);
  });

  test("今のブランチがローカルのブランチを upstream にしていても、未 push を見落とさない (#370)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(r.path, "feat/base", { "base.txt": "work\n" });
    await git(["switch", "--quiet", "--track", "-c", "feat/top", "feat/base"], r.path);

    const info = find(await scanRepodirs(cfg), r.path);
    expect(info.git.unpushed).toBe(0);
    expect(blockers(info)).toEqual(["unpushed commit(s) on local branch(es): feat/base (1), feat/top (1)"]);
  });

  test("今のブランチで数えた未 push を、他のブランチとして 2 度言わない (#370)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(r.path, "feat/current", { "current.txt": "work\n" });

    const info = find(await scanRepodirs(cfg), r.path);
    expect(blockers(info)).toEqual(["1 unpushed commit(s)"]);
  });

  test("他のブランチを調べられなければ止める (#370)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    // 壊れた ref が 1 つあると、git は --branches の列挙で失敗する
    await Bun.write(join(r.path, ".git", "refs", "heads", "broken"), `${"1".repeat(40)}\n`);

    const info = find(await scanRepodirs(cfg), r.path);
    expect(info.git.unpushed).toBe(0);
    expect(blockers(info)).toEqual(["cannot determine whether other local branches are pushed"]);
  });

  test("stash があれば止める", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await git(["config", "user.email", "t@example.com"], r.path);
    await git(["config", "user.name", "t"], r.path);
    await Bun.write(join(r.path, "README.md"), "# changed\n");
    await git(["stash", "push", "--quiet"], r.path);

    const info = find(await scanRepodirs(cfg), r.path);
    expect(info.git.stashes).toBe(1);
    expect(blockers(info)).toContain("1 stash(es)");
  });
});

describe("squash merge 済みのブランチは回収を妨げない (#370)", () => {
  /** source の main に files を 1 commit で入れ、mirror を更新する (forge の squash merge の代わり) */
  async function landOnMain(files: Record<string, string>): Promise<void> {
    const dir = await mkdtemp(join(tmp, "land-"));
    await git(["clone", "--quiet", join(tmp, "source.git"), dir]);
    await git(["config", "user.email", "t@example.com"], dir);
    await git(["config", "user.name", "t"], dir);
    for (const [f, body] of Object.entries(files)) {
      await Bun.write(join(dir, f), body);
      await git(["add", f], dir);
    }
    await git(["commit", "--quiet", "-m", "squashed"], dir);
    await git(["push", "--quiet", "origin", "main"], dir);
    await ensureMirror(cfg, spec(), { force: true });
  }

  test("中身が上流に入ったブランチだけなら消し、入っていないものがあればその名前だけを理由にして残す", async () => {
    const merged = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(merged.path, "feat/merged", { "merged.txt": "merged\n" });
    await git(["switch", "--quiet", "main"], merged.path);

    const mixed = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(mixed.path, "feat/merged", { "merged.txt": "merged\n" });
    await git(["switch", "--quiet", "main"], mixed.path);
    await commitOn(mixed.path, "feat/late", { "late.txt": "never pushed\n" });
    await git(["switch", "--quiet", "main"], mixed.path);

    await landOnMain({ "merged.txt": "merged\n" });

    const infos = (await scanRepodirs(cfg)).filter((i) => i.path === merged.path || i.path === mixed.path);
    // 確かめる手段を渡さなければ、どちらも残る
    expect((await plan(infos)).remove).toEqual([]);

    const p = await plan(infos, { checkBranches: (i) => checkBranches(cfg, i) });
    expect(p.keep.map((c) => [c.info.path, c.blockers])).toEqual([
      [mixed.path, ["unpushed commit(s) on local branch(es): feat/late (1)"]],
    ]);
    expect(await reclaim(p.remove)).toEqual([merged.path]);
    expect(await git(["log", "-1", "--format=%s", "feat/late"], mixed.path)).toBe("work on feat/late");
  });

  test("今のブランチは、ローカルのブランチを upstream にしていて中身が上流に入っていても残す", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(r.path, "feat/base", { "stacked.txt": "stacked\n" });
    await git(["switch", "--quiet", "--track", "-c", "feat/top", "feat/base"], r.path);
    await landOnMain({ "stacked.txt": "stacked\n" });

    const p = await plan([find(await scanRepodirs(cfg), r.path)], { checkBranches: (i) => checkBranches(cfg, i) });
    expect(p.keep.map((c) => c.blockers)).toEqual([["unpushed commit(s) on local branch(es): feat/top (1)"]]);
  });

  test("他の理由で残るものは、履歴を歩いてまで確かめない", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await commitOn(r.path, "feat/x", { "x.txt": "x\n" });
    await git(["switch", "--quiet", "main"], r.path);
    const info = find(await scanRepodirs(cfg), r.path);

    let asked = 0;
    const check = async () => void asked++;
    await plan([info], { checkBranches: check, minAgeMs: 60_000 });
    await plan([info], { checkBranches: check, finishedOnly: true });
    expect(asked).toBe(0);
    await plan([info], { checkBranches: check });
    expect(asked).toBe(1);
  });
});

describe("done マーカーは許可ではない", () => {
  test("done でも未 push commit があれば削除されない", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await git(["config", "user.email", "t@example.com"], r.path);
    await git(["config", "user.name", "t"], r.path);
    await Bun.write(join(r.path, "precious.txt"), "do not lose me\n");
    await git(["add", "precious.txt"], r.path);
    await git(["commit", "--quiet", "-m", "unpushed"], r.path);

    // AI agent が「終わった」と宣言した
    await writeState(r.path, {
      desired: "stopped",
      done: { at: new Date().toISOString(), by: "session:abc" },
    });

    const infos = await scanRepodirs(cfg);
    const p = await plan(infos.filter((i) => i.path === r.path), { finishedOnly: true });

    expect(p.remove).toHaveLength(0);
    expect(p.keep[0]!.blockers).toContain("1 unpushed commit(s)");
    expect(await Bun.file(join(r.path, "precious.txt")).exists()).toBe(true);
  });

  test("done かつ何も持っていなければ削除対象になる", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await writeState(r.path, {
      desired: "stopped",
      done: { at: new Date().toISOString(), by: "session:abc" },
    });

    const infos = await scanRepodirs(cfg);
    const p = await plan(infos.filter((i) => i.path === r.path), { finishedOnly: true });

    expect(p.remove).toHaveLength(1);
    expect(p.remove[0]!.finished).toBe("marked done by session:abc");
  });

  test("--finished-only では、終わっていない clean な repodir を残す", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");

    const infos = await scanRepodirs(cfg);
    const p = await plan(infos.filter((i) => i.path === r.path), { finishedOnly: true });

    expect(p.remove).toHaveLength(0);
    expect(p.keep[0]!.blockers).toContain("not finished");
  });
});

describe("壊れた metadata は回収を妨げない", () => {
  // 検証を足したことで「壊れた dir こそ消せない」罠が生まれると、issue #13 が防ごうと
  // した「正体不明のディレクトリが溜まる」状態を、逆に固定してしまう。gc の判断材料は
  // あくまで作業の有無 (blockers) であって、metadata が読めるかどうかではない。
  test("ccx.json が壊れていても、作業が無ければ回収できる", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await Bun.write(metaPath(r.path), '{ "schema": 1, "agent"');
    await rm(statePath(r.path));

    const info = find(await scanRepodirs(cfg), r.path);

    // 壊れていることは見えている。それでも回収は妨げない
    expect(info.meta).toBeNull();
    expect(info.state).toBeNull();
    expect(info.problems).not.toEqual([]);
    expect(blockers(info)).toEqual([]);

    const p = await plan([info], {});
    expect(p.remove).toHaveLength(1);

    const removed = await reclaim(p.remove);
    expect(removed).toEqual([r.path]);
    expect(await Bun.file(join(r.path, "README.md")).exists()).toBe(false);
  });

  test("metadata が壊れていても、作業を持っていれば守る", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    await Bun.write(metaPath(r.path), "not json at all");
    await Bun.write(join(r.path, "precious.txt"), "do not lose me\n");

    const info = find(await scanRepodirs(cfg), r.path);
    expect(blockers(info)).toContain("the working tree is dirty");

    const p = await plan([info], {});
    expect(p.remove).toHaveLength(0);
    expect(await Bun.file(join(r.path, "precious.txt")).exists()).toBe(true);
  });
});

describe("plan と reclaim", () => {
  test("minAge より新しいものは残す", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");

    const infos = await scanRepodirs(cfg);
    const p = await plan(infos.filter((i) => i.path === r.path), { minAgeMs: 60_000 });

    expect(p.remove).toHaveLength(0);
    expect(p.keep[0]!.blockers).toContain("younger than the minimum age");
  });

  test("reclaim は消す直前に読み直し、plan の後に始まった作業を消さない (#370)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    const p = await plan([find(await scanRepodirs(cfg), r.path)]);
    expect(p.remove).toHaveLength(1);

    await commitOn(r.path, "feat/late", { "late.txt": "after planning\n" });
    await git(["switch", "--quiet", "main"], r.path);
    expect(await reclaim(p.remove)).toEqual([]);
    expect(await git(["log", "-1", "--format=%s", "feat/late"], r.path)).toBe("work on feat/late");
  });

  test("plan の後で transcript が置かれた repodir は消さない (tr pull など) (#371)", async () => {
    const r = await createRepodir(cfg, spec(), {}, "0.1.0");
    const home = await mkdtemp(join(tmp, "claude-"));
    const savedHome = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = home;
    try {
      const p = await plan([find(await scanRepodirs(cfg), r.path)]);
      expect(p.remove).toHaveLength(1);

      const transcript = await closedSession(home, r.path, "aaaaaaaa-0000-4000-8000-000000000001");
      expect(await reclaim(p.remove)).toEqual([]);
      expect(await Bun.file(join(r.path, "README.md")).exists()).toBe(true);

      await rm(transcript);
      expect(await reclaim(p.remove)).toEqual([r.path]);
    } finally {
      if (savedHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedHome;
    }
  });

  test("reclaim は blockers を再評価し、危険なものは消さない", async () => {
    const safe = await createRepodir(cfg, spec(), {}, "0.1.0");
    const risky = await createRepodir(cfg, spec(), {}, "0.1.0");

    const infos = await scanRepodirs(cfg);
    const p = await plan(
      infos.filter((i) => i.path === safe.path || i.path === risky.path),
      {},
    );
    expect(p.remove).toHaveLength(2);

    // plan を作った「後」に危険な状態になった
    await Bun.write(join(risky.path, "late.txt"), "appeared after planning\n");
    const fresh = await scanRepodirs(cfg);
    const candidates = p.remove.map((c) => ({
      ...c,
      info: find(fresh, c.info.path),
    }));

    const removed = await reclaim(candidates);

    expect(removed).toEqual([safe.path]);
    expect(await Bun.file(join(risky.path, "late.txt")).exists()).toBe(true);
    expect(await Bun.file(join(safe.path, "README.md")).exists()).toBe(false);
  });
});
