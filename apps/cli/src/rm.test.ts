/**
 * ccx rd rm を CLI として叩く。blockers を見て止まること、--force で本当に消えること (#116)、
 * 中にシェルがいる repodir を止めること (#221)、rd ls のパスでも指せること。rd gc / rm が、今のブランチ以外に
 * しか無い未 push の commit を消さないこと (#370)。閉じた session の transcript が手元に残る repodir を消さないこと (#371)。
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRepodir, encodeCwd, git, parseRepoSpec, type Config } from "@ccx/core";

const REMOTE = "https://github.com/test-owner/demo.git";
const cli = join(import.meta.dir, "index.ts");

let tmp: string;
let cfg: Config;
let gitconfig: string;
let savedGitConfig: string | undefined;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "ccx-rm-"));
  const work = join(tmp, "work");
  const source = join(tmp, "source.git");
  await git(["init", "--quiet", "--initial-branch", "main", work]);
  await git(["config", "user.email", "t@example.com"], work);
  await git(["config", "user.name", "t"], work);
  await Bun.write(join(work, "README.md"), "# demo\n");
  await git(["add", "README.md"], work);
  await git(["commit", "--quiet", "-m", "init"], work);
  await git(["clone", "--quiet", "--bare", work, source]);
  await git(["symbolic-ref", "HEAD", "refs/heads/main"], source);
  gitconfig = join(tmp, "gitconfig");
  await Bun.write(gitconfig, `[url "file://${source}"]\n\tinsteadOf = ${REMOTE}\n`);
  savedGitConfig = process.env.GIT_CONFIG_GLOBAL;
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
  if (savedGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedGitConfig;
  await rm(tmp, { recursive: true, force: true });
});

const ccxRm = (...args: string[]) => ccxRd("rm", ...args);

async function ccxRd(...args: string[]) {
  const p = Bun.spawn(["bun", "run", cli, "rd", ...args], {
    env: { ...process.env, CCX_ROOT: cfg.root, GIT_CONFIG_GLOBAL: gitconfig, XDG_CONFIG_HOME: tmp, CCX_HUB_URL: "", CLAUDE_CONFIG_DIR: join(tmp, "claude") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const exists = (p: string) => stat(p).then(() => true, () => false);

test.skipIf(process.platform !== "linux")("rd rm refuses a repodir a shell is still in; --force removes it for real; a path selects it (#116, #221)", async () => {
  const r = await createRepodir(cfg, parseRepoSpec("test-owner/demo", { defaultHost: "github.com" }), {}, "0.1.0");
  const shell = Bun.spawn(["sleep", "60"], { cwd: r.path });
  try {
    const refused = await ccxRm(r.path.split("/").at(-1)!);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`have their cwd in it: ${shell.pid} sleep`);
    expect(await exists(r.path)).toBe(true);

    // パスは repodir と一致するものだけ。dir-id で終わるだけの別のパスでは選ばない
    const wrong = await ccxRm(join(tmp, r.path.split("/").at(-1)!), "--force");
    expect([wrong.code, wrong.err]).toEqual([1, expect.stringContaining("no repodir matches")]);
    const root = await ccxRm("/", "--force");
    expect([root.code, root.err]).toEqual([1, expect.stringContaining("no repodir matches")]);
    expect(await exists(r.path)).toBe(true);

    const forced = await ccxRm(`${r.path}/`, "--force");
    expect([forced.code, forced.err]).toEqual([0, expect.stringContaining("(forced)")]);
    expect(await exists(r.path)).toBe(false);
  } finally {
    shell.kill();
    await shell.exited;
  }
});

test("rd gc --yes and rd rm keep commits that are only on another local branch, and name the branch (#370)", async () => {
  const r = await createRepodir(cfg, parseRepoSpec("test-owner/demo", { defaultHost: "github.com" }), {}, "0.1.0");
  await git(["config", "user.email", "t@example.com"], r.path);
  await git(["config", "user.name", "t"], r.path);
  await git(["switch", "--quiet", "-c", "feat/other"], r.path);
  await Bun.write(join(r.path, "only-here.txt"), "work\n");
  await git(["add", "only-here.txt"], r.path);
  await git(["commit", "--quiet", "-m", "work"], r.path);
  await git(["switch", "--quiet", "main"], r.path);
  const reason = "unpushed commit(s) on local branch(es): feat/other (1)";

  const dry = await ccxRd("gc");
  expect(dry.err).toContain(`${reason} (feat/other: not landed: not in origin/main; only-here.txt)`);
  const gc = await ccxRd("gc", "--yes");
  expect([gc.code, gc.out, gc.err]).toEqual([0, "", expect.stringContaining(reason)]);
  const refused = await ccxRm(r.path);
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining(reason)]);
  expect(await exists(r.path)).toBe(true);

  // 中身が上流 (mirror) に入れば、止める理由にならない
  const land = join(tmp, "land");
  await git(["clone", "--quiet", join(tmp, "source.git"), land]);
  await git(["config", "user.email", "t@example.com"], land);
  await git(["config", "user.name", "t"], land);
  await Bun.write(join(land, "only-here.txt"), "work\n");
  await git(["add", "only-here.txt"], land);
  await git(["commit", "--quiet", "-m", "squashed"], land);
  await git(["push", "--quiet", "origin", "main"], land);
  await git(["--git-dir", join(cfg.mirrorRoot, "github.com/test-owner/demo.git"), "remote", "update"]);
  const removed = await ccxRm(r.path);
  expect([removed.code, removed.out.trim()]).toEqual([0, r.path]);
  expect(await exists(r.path)).toBe(false);
}, 30_000); // ccx を 4 回起動する

test("rd gc --yes and rd rm keep a repodir while a closed session's transcript is on this machine, and name the session (#371)", async () => {
  const r = await createRepodir(cfg, parseRepoSpec("test-owner/demo", { defaultHost: "github.com" }), {}, "0.1.0");
  const transcript = join(tmp, "claude", "projects", encodeCwd(r.path), "aaaaaaaa-0000-4000-8000-000000000001.jsonl");
  await Bun.write(transcript, "{}\n");
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await utimes(transcript, yesterday, yesterday);
  const reason = "transcripts of 1 session(s) are still on this machine: aaaaaaaa (to free it: ccx tr push <id>..., then ccx tr prune <id>...)";

  const gc = await ccxRd("gc", "--yes");
  expect([gc.code, gc.out, gc.err]).toEqual([0, "", expect.stringContaining(reason)]);
  const refused = await ccxRm(r.path);
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining(reason)]);
  expect(await exists(r.path)).toBe(true);

  // --force は repodir だけを消す。transcript には触らない
  const forced = await ccxRm(r.path, "--force");
  expect([forced.code, forced.err]).toEqual([0, expect.stringContaining("(forced)")]);
  expect([await exists(r.path), await exists(transcript)]).toEqual([false, true]);
}, 30_000); // ccx を 3 回起動する
