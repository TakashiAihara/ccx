/**
 * 回収 (gc)。
 *
 * repodir が 55 個溜まったのは、命名が悪かったからではなく、消す仕組みが無かったから。
 * だから gc は後付けの便利機能ではなく、この層の中核。
 *
 * 安全側の原則: 「消してよい」と「終わった」は別。作業が失われうる状態なら、何が
 * 終わったと言っていようが消さない。
 */

import { rm } from "node:fs/promises";

import type { Config } from "./config.ts";
import { defaultBranch } from "./git.ts";
import { unpushedLanded, type Landed } from "./landed.ts";
import { mirrorPath } from "./mirror.ts";
import { rereadRepodir, type RepodirInfo, type UnpushedBranch } from "./scan.ts";

/** 削除してはいけない理由。空なら削除して安全。 */
export function blockers(info: RepodirInfo): string[] {
  const out: string[] = [];

  if (info.session.active) out.push("a session is active");
  // 閉じただけの session は、repodir が無くなると元の cwd で再開できない (#371)
  const ids = info.session.sessionIds;
  if (ids === null) out.push("cannot determine whether session transcripts are still on this machine");
  else if (ids.length > 0) {
    out.push(`transcripts of ${ids.length} session(s) are still on this machine: ${ids.map((i) => i.slice(0, 8)).join(", ")} (to free it: ccx tr push <id>..., then ccx tr prune <id>...)`);
  }
  if (info.processes.length > 0) {
    const ps = info.processes.map((p) => `${p.pid} ${p.command}`).join(", ");
    out.push(`${info.processes.length} process(es) have their cwd in it: ${ps}`);
  }
  if (info.git.dirty) out.push("the working tree is dirty");
  if (info.git.unpushed === null) out.push("cannot determine whether commits are pushed");
  else if (info.git.unpushed > 0) out.push(`${info.git.unpushed} unpushed commit(s)`);
  if (info.git.unpushedBranches === null) out.push("cannot determine whether other local branches are pushed");
  else {
    // 中身が上流に入ったと確かめたものだけ除く。まだ確かめていない (landed が無い) ものは止める。
    // 今のブランチは、入っていても止める (unpushed > 0 と同じ扱い。ローカルのブランチを upstream にしているとこちらに出る)
    const lost = info.git.unpushedBranches.filter((b) => !b.landed?.landed || b.branch === info.git.branch);
    if (lost.length > 0) out.push(`unpushed commit(s) on local branch(es): ${lost.map((b) => `${b.branch} (${b.commits})`).join(", ")}`);
  }
  if (info.git.stashes > 0) out.push(`${info.git.stashes} stash(es)`);

  return out;
}

/** 未 push の commit の中身が上流に入っているか (#220)。branch が無ければ HEAD。調べられなければ「入っていない」 */
export async function checkLanded(cfg: Config, info: RepodirInfo, branch?: UnpushedBranch): Promise<Landed> {
  try {
    const mirror = mirrorPath(cfg, info.spec);
    const head = await defaultBranch(mirror).catch(() => "");
    return await unpushedLanded(info.path, {
      branch,
      baseBranch: info.meta?.baseBranch,
      mirror: head ? { path: mirror, branch: head } : undefined,
    });
  } catch (e) {
    return { landed: false, how: `could not check: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`, missing: [] };
  }
}

/**
 * 他のブランチの未 push commit について、中身が上流に入っているかを info に書き込む (#370)。
 * squash merge の repo では merge 済みのブランチがどれも未 push に見えるので、これを見ないと何も回収できない。
 * 1 ブランチずつ: 履歴を歩く git を同時に走らせない
 */
export async function checkBranches(cfg: Config, info: RepodirInfo): Promise<void> {
  for (const b of info.git.unpushedBranches ?? []) b.landed ??= await checkLanded(cfg, info, b);
}

export const isSafeToRemove = (info: RepodirInfo) => blockers(info).length === 0;

/**
 * 「終わった」と言えるか。安全性とは独立の軸。
 *
 * done マーカーは AI agent の宣言であって許可ではない。終わったと言っていても、
 * 未 push commit があれば blockers が止める。
 */
export type Finished =
  | { finished: true; reason: string }
  | { finished: false; reason: null };

export function finishedByMarker(info: RepodirInfo): Finished {
  const done = info.state?.done;
  return done ? { finished: true, reason: `marked done by ${done.by}` } : { finished: false, reason: null };
}

/**
 * goal (Issue / PR) の状態から終了を判定する。gh に委譲する。
 * gh が無い / 認証されていない場合は「判定できない」として false を返す。
 */
export async function finishedByGoal(info: RepodirInfo): Promise<Finished> {
  const issue = info.meta?.goal?.issue;
  if (issue) {
    const state = await ghJson(["issue", "view", issue, "--json", "state", "--jq", ".state"]);
    if (state === "CLOSED") return { finished: true, reason: `${issue} is closed` };
  }

  // PR は保存していない。ブランチから引く。
  if (info.git.branch && info.meta) {
    const { host, owner, repo } = info.spec;
    if (host === "github.com") {
      const state = await ghJson([
        "pr", "list",
        "--repo", `${owner}/${repo}`,
        "--head", info.git.branch,
        "--state", "merged",
        "--json", "number",
        "--jq", ".[0].number // empty",
      ]);
      if (state) return { finished: true, reason: `PR #${state} is merged` };
    }
  }

  return { finished: false, reason: null };
}

async function ghJson(args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(["gh", ...args], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env },
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out.trim() || null : null;
  } catch {
    return null;
  }
}

export type Candidate = {
  info: RepodirInfo;
  blockers: string[];
  finished: string | null;
};

export type PlanOptions = {
  /** 「終わった」と判定できるものだけを対象にする */
  finishedOnly?: boolean;
  /** これより新しい repodir は対象にしない (ミリ秒) */
  minAgeMs?: number;
  /** goal (Issue / PR) の状態を gh に問い合わせる */
  checkGoal?: boolean;
  /**
   * 未 push の commit を持つ他のブランチについて、中身が上流に入っているかを確かめる (checkBranches)。
   * 渡さなければ、そういうブランチのある repodir はすべて残る
   */
  checkBranches?: (info: RepodirInfo) => Promise<void>;
};

export type Plan = {
  remove: Candidate[];
  keep: Candidate[];
};

export async function plan(infos: RepodirInfo[], opts: PlanOptions = {}): Promise<Plan> {
  const remove: Candidate[] = [];
  const keep: Candidate[] = [];

  for (const info of infos) {
    let b = blockers(info);

    let f = finishedByMarker(info);
    if (!f.finished && opts.checkGoal) f = await finishedByGoal(info);

    const tooYoung =
      opts.minAgeMs !== undefined && Date.now() - info.created.getTime() < opts.minAgeMs;

    // 履歴を歩くので、答えが結果を変えるとき (他に残す理由が無いとき) だけ見る
    if (opts.checkBranches && b.length === 1 && info.git.unpushedBranches?.length && !tooYoung && (f.finished || !opts.finishedOnly)) {
      await opts.checkBranches(info);
      b = blockers(info);
    }

    const c: Candidate = { info, blockers: b, finished: f.reason };

    if (b.length > 0 || tooYoung || (opts.finishedOnly && !f.finished)) {
      if (tooYoung) c.blockers = [...b, "younger than the minimum age"];
      if (opts.finishedOnly && !f.finished && b.length === 0 && !tooYoung) {
        c.blockers = ["not finished"];
      }
      keep.push(c);
    } else {
      remove.push(c);
    }
  }

  return { remove, keep };
}

/**
 * 実際に削除する。plan を通していない info は受け付けない設計にはしていないので、
 * 呼ぶ側が plan().remove だけを渡すこと。plan は repodir を順に調べて時間がかかりうる (履歴を歩く、gh に
 * 聞く) ので、消す直前に 1 つずつ読み直し、その間に作業や session が始まっていれば消さない。
 * force は人が理由を見たうえで消すと決めたもの (rd rm --force) で、見直さない (#116)。
 * 戻り値は消したパス
 */
export async function reclaim(candidates: Candidate[], opts: { force?: boolean } = {}): Promise<string[]> {
  const removed: string[] = [];

  for (const c of candidates) {
    if (!opts.force && (blockers(c.info).length > 0 || blockers(await rereadRepodir(c.info)).length > 0)) continue;
    await rm(c.info.path, { recursive: true, force: true });
    removed.push(c.info.path);
  }

  return removed;
}
