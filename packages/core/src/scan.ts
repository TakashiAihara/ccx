/**
 * repodir の走査と状態の導出。
 *
 * ccx.json / ccx.state に書いてあるのは「生成時の不変の事実」と「望まれる状態」だけ。
 * ブランチ・dirty・未 push・stash・session の生死は、そのつど git と Claude の状態
 * ディレクトリから導出する。複製すれば必ず同期ずれを起こすため。
 */

import { readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Config } from "./config.ts";
import { dirIdToDate, isDirId } from "./dirid.ts";
import { git } from "./git.ts";
import type { Landed } from "./landed.ts";
import {
  loadMeta,
  loadState,
  type MetaProblem,
  type RepodirMeta,
  type RepodirState,
} from "./meta.ts";
import type { RepoSpec } from "./repospec.ts";
import { claudeHome, UUID } from "./session-state.ts";

/** この時間だけ session の JSONL が更新されていなければ、生きていないとみなす */
export const SESSION_IDLE_MS = 15 * 60 * 1000;

/** どの remote ref にも無い commit を持つローカルブランチ */
export type UnpushedBranch = {
  branch: string;
  /** ブランチの先の commit。landed がどの中身への答えかを示す */
  tip: string;
  commits: number;
  /** 中身が上流に入っているか (#220)。走査では見ない (高い) ので無い。gc.ts の checkBranches が入れる */
  landed?: Landed;
};

export type GitState = {
  branch: string | null;
  dirty: boolean;
  /** upstream に無い commit の数。upstream 自体が無ければ、全 commit を数えない代わりに null */
  unpushed: number | null;
  /**
   * unpushed に出ないローカルブランチのうち、どの remote ref にも無い commit を持つもの (#370)。
   * 今のブランチも、unpushed が 0 なら見る (ローカルのブランチを upstream にしていると 0 になる)。
   * 調べられなければ null
   */
  unpushedBranches: UnpushedBranch[] | null;
  hasUpstream: boolean;
  stashes: number;
};

export type SessionState = {
  active: boolean;
  lastActivity: Date | null;
  transcripts: number;
  /**
   * 手元に transcript が残っている session の id (#371)。動いているかは問わない。数えるのは tr prune が消せる
   * もの (<uuid>.jsonl) だけ: それ以外を数えると、push しても repodir を手放せない。調べられなければ null
   */
  sessionIds: string[] | null;
};

export type RepodirInfo = {
  path: string;
  dirId: string;
  spec: RepoSpec;
  created: Date;
  /** 検証を通ったメタデータ。通らなければ null。半端に読めた値は渡さない */
  meta: RepodirMeta | null;
  state: RepodirState | null;
  /**
   * ccx.json / ccx.state の検証で見つかった問題。空なら健全。
   *
   * 壊れた repodir を黙って飛ばすと、正体不明のディレクトリが残る。それは各 dir に
   * メタデータを持たせた理由そのものなので、読めなかったことを必ず持ち上げる。
   */
  problems: MetaProblem[];
  git: GitState;
  session: SessionState;
  /** cwd がこの repodir の中にあるプロセス (エージェントの抜けたシェル等)。消すと削除済みの dir に取り残される (#221) */
  processes: CwdProcess[];
};

export type CwdProcess = { pid: number; command: string };

/**
 * /proc/<pid>/cwd を全部読む。読めないもの (他ユーザー / 消えた) は飛ばす。/proc の無いホスト
 * (macOS) では空で、そこでは数えない。repodir の中から ccx を叩けば、そのシェルが中にいるので止まる。
 * shortcut: Linux の /proc だけ。macOS で要るなら lsof -d cwd で足す
 */
export async function cwdProcesses(procRoot = "/proc"): Promise<(CwdProcess & { cwd: string })[]> {
  let names: string[];
  try {
    names = (await readdir(procRoot)).filter((n) => /^\d+$/.test(n));
  } catch {
    return [];
  }
  const out = await Promise.all(
    names.map(async (n) => {
      try {
        const cwd = await readlink(join(procRoot, n, "cwd"));
        const command = (await Bun.file(join(procRoot, n, "comm")).text().catch(() => "?")).trim();
        return { pid: Number(n), command, cwd };
      } catch {
        return null;
      }
    }),
  );
  return out.filter((p) => p !== null);
}

/**
 * Claude Code の project ディレクトリ名。cwd の / . _ をすべて - に潰したもの。
 */
export function encodeCwd(path: string): string {
  return path.replace(/[/._]/g, "-");
}

/**
 * session の transcript がある場所。CLAUDE_CONFIG_DIR (#232) と ~/.claude の両方を見る:
 * ccx を叩いた shell と session とで CLAUDE_CONFIG_DIR が違っても (片方だけに設定がある等)、見る範囲を
 * 以前 (~/.claude だけ) より狭めない。それ以外の config dir (cswap の別アカウント等) の session は
 * 見えず、transcript が残っていても repodir は守られない。動いている間だけ、cwd の process が守る (/proc を
 * 読むので Linux だけ)
 */
export const defaultClaudeHomes = () => [...new Set([claudeHome(), join(homedir(), ".claude")])];

/** 無いのは「無い」、読めない (EACCES 等) のは「分からない」。混ぜると、残っている transcript を無いと読む */
const isAbsent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

/**
 * project ディレクトリを探すときの鍵。Claude Code は英数字以外をすべて - にする (cli.js 2.1.42 で確認) ので、
 * encodeCwd では host の port (forge:3000) や root の空白で名前が食い違う。tr pull は encodeCwd の名前で
 * 置くので、両方を同じ鍵に寄せる
 */
const projectKey = (name: string) => name.replace(/[^a-zA-Z0-9]/g, "-");

type ProjectDirs = {
  /** projectKey にした cwd → その cwd か、その中の dir で動いた session の project ディレクトリ */
  under: Map<string, string[]>;
  /** 読めない config dir があった */
  incomplete: boolean;
};

/**
 * すべての config dir の projects/ を 1 度だけ読む。repodir ごとに読むと、repodir の数だけ増える。
 * 名前から cwd は戻せない (/ も . も -) ので、- で切れる先頭部分すべてから引けるようにする。
 * 余分に当たるのは名前が <dir-id>- で始まるものだけで、dir-id は他と重ならない
 */
async function projectDirs(homes: string[]): Promise<ProjectDirs> {
  const out: ProjectDirs = { under: new Map(), incomplete: false };
  for (const projects of homes.map((home) => join(home, "projects"))) {
    const names = await readdir(projects).catch((e: unknown): string[] => {
      if (!isAbsent(e)) out.incomplete = true;
      return [];
    });
    for (const name of names) {
      const key = projectKey(name);
      for (let end = key.indexOf("-", 1); ; end = key.indexOf("-", end + 1)) {
        const prefix = end === -1 ? key : key.slice(0, end);
        const dirs = out.under.get(prefix);
        if (dirs) dirs.push(join(projects, name));
        else out.under.set(prefix, [join(projects, name)]);
        if (end === -1) break;
      }
    }
  }
  return out;
}

/** paths は同じ repodir を指すパス (root が symlink を通っていると、session は実パスで記録する) */
async function sessionState(paths: string[], idleMs: number, projects: ProjectDirs): Promise<SessionState> {
  let last: Date | null = null;
  let transcripts = 0;
  let unknown = projects.incomplete;
  const ids = new Set<string>();

  for (const dir of new Set(paths.flatMap((p) => projects.under.get(projectKey(p)) ?? []))) {
    try {
      for (const n of await readdir(dir)) {
        if (!n.endsWith(".jsonl")) continue;
        // 先の無い symlink / 読む間に消えた transcript (tr prune 等) は無いものとする
        const s = await stat(join(dir, n)).catch((e: unknown) => {
          if (isAbsent(e)) return null;
          throw e;
        });
        if (!s) continue;
        transcripts++;
        if (!last || s.mtime > last) last = s.mtime;
        const id = n.slice(0, -".jsonl".length);
        if (UUID.test(id)) ids.add(id);
      }
    } catch (e) {
      if (!isAbsent(e)) unknown = true;
    }
  }

  return {
    active: last !== null && Date.now() - last.getTime() < idleMs,
    lastActivity: last,
    transcripts,
    sessionIds: unknown ? null : [...ids].sort(),
  };
}

/** どの remote ref にも無い commit を持つローカルブランチ。skip は unpushed で数え済みのブランチ */
async function unpushedBranches(path: string, skip: string | null): Promise<UnpushedBranch[]> {
  // ほとんどの repodir には無い。1 回で済ませ、あるときだけブランチごとに数える
  if (!(await git(["rev-list", "-1", "--branches", "--not", "--remotes"], path))) return [];

  // refname:short は同名の tag があると heads/x になるので、全体を取って自分で削る
  const refs = (await git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"], path)).split("\n").filter(Boolean);
  const out: UnpushedBranch[] = [];
  for (const line of refs) {
    const tip = line.slice(0, line.indexOf(" "));
    const branch = line.slice(tip.length + " refs/heads/".length);
    if (branch === skip) continue;
    const commits = Number(await git(["rev-list", "--count", tip, "--not", "--remotes"], path));
    if (commits > 0) out.push({ branch, tip, commits });
  }
  return out;
}

async function gitState(path: string): Promise<GitState> {
  const [branch, status, stash] = await Promise.all([
    git(["branch", "--show-current"], path).catch(() => ""),
    git(["status", "--porcelain"], path).catch(() => ""),
    git(["stash", "list"], path).catch(() => ""),
  ]);

  let unpushed: number | null = null;
  let hasUpstream = false;
  try {
    // upstream が無ければ失敗する。有無だけを先に聞くと、repodir ごとに git が 1 つ増える
    unpushed = Number(await git(["rev-list", "--count", "@{upstream}..HEAD"], path));
    hasUpstream = true;
  } catch {
    // upstream が無い = 一度も push されていないブランチ。commit があるかは別に見る
    hasUpstream = false;
    try {
      const n = Number(await git(["rev-list", "--count", "HEAD", "--not", "--remotes"], path));
      unpushed = n;
    } catch {
      unpushed = null;
    }
  }

  return {
    branch: branch || null,
    dirty: status.trim() !== "",
    unpushed,
    unpushedBranches: await unpushedBranches(path, unpushed ? branch : null).catch(() => null),
    hasUpstream,
    stashes: stash.trim() === "" ? 0 : stash.trim().split("\n").length,
  };
}

async function readOne(
  path: string,
  spec: RepoSpec,
  dirId: string,
  idleMs: number,
  projects: ProjectDirs,
  procs: (CwdProcess & { cwd: string })[],
): Promise<RepodirInfo> {
  const real = await realpath(path).catch(() => path);
  const [meta, state, g, s] = await Promise.all([
    loadMeta(path),
    loadState(path),
    gitState(path),
    sessionState([path, real], idleMs, projects),
  ]);

  return {
    path,
    dirId,
    spec,
    // 生成時刻は meta が正なら meta から、壊れていれば dir-id から導出する
    created: meta.value ? new Date(meta.value.created) : dirIdToDate(dirId),
    meta: meta.value,
    state: state.value,
    problems: [...meta.problems, ...state.problems],
    git: g,
    session: s,
    // /proc の cwd は実パス。root が symlink を通っていても一致させる
    processes: procs.filter((p) => p.cwd === real || p.cwd.startsWith(`${real}/`)).map(({ pid, command }) => ({ pid, command })),
  };
}

/**
 * 1 つの repodir を読み直す。走査から削除までの間に起きたことを拾うため。
 * 上流に入ったという答え (landed) は、ブランチの先が動いていなければ引き継ぐ (中身が同じなので変わらない)
 */
export async function rereadRepodir(info: RepodirInfo): Promise<RepodirInfo> {
  const now = await readOne(info.path, info.spec, info.dirId, SESSION_IDLE_MS, await projectDirs(defaultClaudeHomes()), await cwdProcesses());
  for (const b of now.git.unpushedBranches ?? []) {
    b.landed = info.git.unpushedBranches?.find((o) => o.branch === b.branch && o.tip === b.tip)?.landed;
  }
  return now;
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && e.name !== ".mirror")
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Whether a repodir's current branch matches `pattern` (#280).
 *
 * Without `*` or `?` the pattern is an exact branch name: a substring match would make
 * `main` also select `fix/main-loop`. `*` matches any run of characters including `/`, because
 * branch names are namespaced with `/` and `fix/*` is meant to cover `fix/a/b` as well. `?`
 * matches one character. Everything else is literal. A detached HEAD (null) never matches; that
 * includes a repodir in the middle of a rebase, where `git branch --show-current` prints nothing.
 */
export function branchMatches(pattern: string, branch: string | null): boolean {
  if (branch === null) return false;
  if (!/[*?]/.test(pattern)) return branch === pattern;

  const body = pattern
    .split("")
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[\\^$.|+()[\]{}]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`).test(branch);
}

export type ScanOptions = {
  /** repo で絞る (host/owner/repo の部分一致) */
  filter?: string;
  /** Only repodirs whose current branch matches this name or glob (see branchMatches) */
  branch?: string;
  idleMs?: number;
  /** テスト用。session の transcript を探す Claude の config dir (既定は defaultClaudeHomes) */
  claudeHomes?: string[];
  /** テスト用。cwd を読む /proc の場所 */
  procRoot?: string;
};

/** root 配下の repodir をすべて読む。<host>/<owner>/<repo>/<dir-id> の 4 階層。 */
export async function scanRepodirs(cfg: Config, opts: ScanOptions = {}): Promise<RepodirInfo[]> {
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS;
  const projects = await projectDirs(opts.claudeHomes ?? defaultClaudeHomes());
  const found: Promise<RepodirInfo>[] = [];
  const procs = await cwdProcesses(opts.procRoot);

  for (const host of await subdirs(cfg.root)) {
    for (const owner of await subdirs(join(cfg.root, host))) {
      for (const repo of await subdirs(join(cfg.root, host, owner))) {
        const slug = `${host}/${owner}/${repo}`;
        if (opts.filter && !slug.includes(opts.filter)) continue;

        for (const dirId of await subdirs(join(cfg.root, host, owner, repo))) {
          if (!isDirId(dirId)) continue;
          const path = join(cfg.root, host, owner, repo, dirId);
          found.push(readOne(path, { host, owner, repo }, dirId, idleMs, projects, procs));
        }
      }
    }
  }

  const all = await Promise.all(found);
  const branch = opts.branch;
  const kept = branch === undefined ? all : all.filter((i) => branchMatches(branch, i.git.branch));
  return kept.sort((a, b) => a.created.getTime() - b.created.getTime());
}
