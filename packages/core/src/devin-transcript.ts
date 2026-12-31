/**
 * Devin CLI の会話の記録を、Claude Code の transcript と同じ保存先に置く (#349)。
 *
 * 手元にあるもの (`<data>` = $DEVIN_SESSIONS_DIR か ${XDG_DATA_HOME:-~/.local/share}/devin):
 *
 *   <data>/cli/transcripts/<id>.json      1 session = 1 つの JSON (ATIF: agent / steps / final_metrics)。毎ターン書き直す
 *   <data>/cli/sessions.db                会話の本体 (SQLite)。Devin はここから再開する。ccx は題と cwd を読むだけで、書かない
 *   <data>/cli/session_locks/<id>.lock    動いている間、Devin が flock を握るファイル。終わってもファイルは残る
 *
 * Claude Code の記録と違うのは 2 点。
 *
 * - JSON は追記されず、縮む。会話の要約 (compaction) や resume の後は末尾の区間だけになる。新しいほうで
 *   上書きすると前半が保存先から消えるので、前の写しの step が 1 つでも欠けるなら、前の写しを
 *   transcript-<sha256>.json として残してから置く。残した写しは消さない
 * - id (`aback-ring` のような 2 語) は 1 台の中でしか一意でない。別のマシンの同じ id は別の会話なので、
 *   push も prune も自分の (machine, user) の写しだけを見る
 *
 * 保存先では `session_id=<id>/` に transcript.jsonl の代わりに transcript.json を置き、session.json に
 * agent: "devin" と書く。byte はどちらも手元と同じ。
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { claudeHome, DEVIN_SESSION_ID, readDeclared, type DeclaredState } from "./session-state.ts";
import { repoOf, sha256, type PruneResult, type PullResult, type PushResult, type SessionMeta, type TranscriptClient } from "./transcript.ts";

export type DevinPaths = { transcripts: string; db: string; locks: string };

export function devinPaths(env: NodeJS.ProcessEnv = process.env): DevinPaths {
  const cli = join(env.DEVIN_SESSIONS_DIR || join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "devin"), "cli");
  return { transcripts: join(cli, "transcripts"), db: env.CHISEL_SESSION_DB || join(cli, "sessions.db"), locks: join(cli, "session_locks") };
}

export type LocalDevinTranscript = { sessionId: string; path: string; mtime: Date };

const isAbsent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/** 手元の Devin の記録を全部、新しい順に。Devin を使っていないマシンでは空。読めないのは投げる */
export async function localDevinTranscripts(paths = devinPaths()): Promise<LocalDevinTranscript[]> {
  const names = await readdir(paths.transcripts).catch((e: unknown): string[] => {
    if (isAbsent(e)) return [];
    throw e;
  });
  const out: LocalDevinTranscript[] = [];
  for (const n of names) {
    const sessionId = n.slice(0, -".json".length);
    if (!n.endsWith(".json") || !DEVIN_SESSION_ID.test(sessionId)) continue;
    const path = join(paths.transcripts, n);
    // Devin は古い記録を自分で消すので、readdir の後に無くなることがある
    const s = await stat(path).catch((e: unknown) => {
      if (isAbsent(e)) return null;
      throw e;
    });
    if (s?.isFile()) out.push({ sessionId, path, mtime: s.mtime });
  }
  return out.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
}

/**
 * その session が動いているか。分からなければ null (/proc の無い macOS、session_locks の無い版)。
 *
 * 見るのは lock ファイルの inode がどれかの lock に出るかだけで、device は比べない: btrfs や overlayfs では
 * stat の device と /proc/locks の device が違い、比べると動いているものを「止まっている」と読む。
 * inode だけなら、外れても「動いている」側 (消さない側) に外れる
 */
export async function devinRunning(sessionId: string, paths = devinPaths(), procLocks = "/proc/locks"): Promise<boolean | null> {
  try {
    const held = await readFile(procLocks, "utf8");
    if (!(await stat(paths.locks)).isDirectory()) return null;
    const ino = await stat(join(paths.locks, `${sessionId}.lock`), { bigint: true }).then(
      (s) => s.ino,
      (e: unknown) => {
        if (isAbsent(e)) return null;
        throw e;
      },
    );
    if (ino === null) return false;
    return [...held.matchAll(/ [0-9a-f]+:[0-9a-f]+:(\d+) /g)].some((m) => BigInt(m[1]!) === ino);
  } catch {
    return null;
  }
}

/** sessions.db の行から、記録の JSON に無いものを取る。db か行が無い / 読めないなら null */
function sessionRow(db: string, sessionId: string): { cwd: string; title: string } | null {
  try {
    const d = new Database(db, { readonly: true });
    try {
      d.run("PRAGMA busy_timeout = 2000");
      // 列を名指ししない: 表は Devin の更新で変わるので、無い列は空にして残りを使う
      const r = d.query("SELECT * FROM sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | null;
      const text = (v: unknown) => (typeof v === "string" ? v : "");
      return r && { cwd: text(r.working_directory), title: text(r.title) };
    } finally {
      d.close();
    }
  } catch {
    return null;
  }
}

/** 記録の step (1 つずつ JSON の文字列) と Devin の版。会話の記録として読めなければ投げる */
function parseTrajectory(text: string): { steps: string[]; version: string } {
  const j = JSON.parse(text) as { steps?: unknown; agent?: { version?: unknown } } | null;
  if (!Array.isArray(j?.steps)) throw new Error("no steps array");
  const version = j.agent?.version;
  return { steps: j.steps.map((s) => JSON.stringify(s)), version: typeof version === "string" ? version : "" };
}

/** next が prev の step を 1 つ残らず持つか。prev が読めなければ「持たない」(残す側に倒す) */
function holdsEveryStep(next: string[], prev: string): boolean {
  try {
    const have = new Set(next);
    return parseTrajectory(prev).steps.every((s) => have.has(s));
  } catch {
    return false;
  }
}

const digestOf = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const TRANSCRIPT = "transcript.json";

/**
 * 記録を保存先に置く。同じ内容なら何も書かない。順序は 前の写しの退避 → transcript.json → session.json で、
 * 途中で落ちても、次の push が保存先の実体を読んで同じ判定をやり直す
 */
export async function pushDevin(
  c: TranscriptClient,
  t: LocalDevinTranscript,
  opts: { dryRun?: boolean; home?: string; paths?: DevinPaths } = {},
): Promise<PushResult> {
  const prefix = c.keyPrefix(t.sessionId);
  const metaKey = `${prefix}session.json`;
  const bytes = await Bun.file(t.path).bytes();
  let steps: string[];
  let version: string;
  try {
    ({ steps, version } = parseTrajectory(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch (e) {
    throw new Error(`${t.path} is not a whole Devin transcript (${e instanceof Error ? e.message : String(e)}); if Devin is writing it, push again`);
  }

  let state: DeclaredState | null = null;
  let stateError: string | undefined;
  try {
    state = await readDeclared(t.sessionId, opts.home ?? claudeHome());
  } catch (e) {
    stateError = e instanceof Error ? e.message : String(e);
  }
  const syncState = async () => state !== null && c.syncDeclared(t.sessionId, state, Boolean(opts.dryRun));

  const prev = await c.readMeta(metaKey);
  const row = sessionRow((opts.paths ?? devinPaths()).db, t.sessionId);
  const cwd = row?.cwd || prev?.cwd || "";
  const title = row?.title || prev?.title;
  // cwd が片付けられた後の push で、前に分かっていた repo を消さない
  const repo = (await repoOf(cwd)) ?? (prev?.cwd === cwd ? prev.repo : undefined);
  const digest = digestOf(bytes);
  const same = prev?.sha256 === digest && (await c.objectSize(prefix + TRANSCRIPT)) === bytes.length;
  if (prev && same && prev.cwd === cwd && prev.title === title && prev.repo === repo) {
    if (!(await syncState())) return { status: "unchanged", meta: prev, state, stateError };
    if (!opts.dryRun) await c.record(prefix, "state");
    return { status: "state", meta: prev, state, stateError };
  }

  const meta: SessionMeta = {
    sessionId: t.sessionId,
    machine: c.origin.machine,
    user: c.origin.user,
    agent: "devin",
    cwd,
    gitBranch: "",
    version,
    size: bytes.length,
    sha256: digest,
    pushedAt: new Date().toISOString(),
    toolResults: [],
    ...(title ? { title } : {}),
    ...(repo ? { repo } : {}),
  };
  if (opts.dryRun) return { status: "pushed", meta, state, stateError };

  if (!same) {
    // session.json ではなく実体を見る: 前の push が途中で落ちていると、両者は別のものを指す
    if ((await c.objectSize(prefix + TRANSCRIPT)) !== null) {
      const old = await c.s3.file(prefix + TRANSCRIPT).bytes();
      if (digestOf(old) !== digest && !holdsEveryStep(steps, new TextDecoder().decode(old))) {
        await c.s3.write(`${prefix}transcript-${digestOf(old)}.json`, old);
      }
    }
    await c.s3.write(prefix + TRANSCRIPT, bytes);
  }
  await c.s3.write(metaKey, JSON.stringify(meta, null, 2));
  await syncState();
  await c.record(prefix, "push");
  return { status: "pushed", meta, state, stateError };
}

/**
 * 手元の JSON を消す。消してよいのは、session が動いておらず、このマシンが push した写しを読み戻して byte が
 * 一致したときだけ。sessions.db と lock ファイルには触らない。
 *
 * 確かめた後に Devin が書き直した記録を消さないよう、先に隣の名前へ移し、移したものの hash を取り直してから
 * 消す。違っていれば元に戻す
 */
export async function pruneDevin(
  c: TranscriptClient,
  t: LocalDevinTranscript,
  running: () => Promise<boolean | null> = () => devinRunning(t.sessionId),
): Promise<PruneResult> {
  const refuse = (reason: string, meta: SessionMeta | null = null): PruneResult => ({ status: "refused", reason, meta });
  const prefix = c.keyPrefix(t.sessionId);
  const meta = await c.readMeta(`${prefix}session.json`);
  if (!meta) return refuse("not in the store from this machine (push first)");
  const digest = await sha256(t.path);
  if (meta.sha256 !== digest) return refuse("the store's copy does not match the local file (push again)", meta);
  if ((await c.remoteSha256(prefix + TRANSCRIPT)) !== digest) return refuse("the store's copy does not read back identical (push again)", meta);
  const busy = async () => {
    const live = await running();
    if (live === null) return "cannot tell whether the session is running (needs Devin's session_locks and /proc/locks)";
    return live ? "session is running" : null;
  };
  const before = await busy();
  if (before) return refuse(before, meta);

  // 名前は毎回変える: 戻せずに残した前回の分を上書きしない
  const held = `${t.path}.ccx-prune-${randomUUID().slice(0, 8)}`;
  await rename(t.path, held);
  // 移す前に始まった session は、移したファイルを開いたまま書ける。その lock をここで見てから hash を取る
  // (移した後に始まった session は、このファイルを開けない)
  const why = (await busy()) ?? ((await sha256(held)) !== digest ? "the local file changed while it was being checked (push again)" : null);
  if (why) {
    // link は上書きしない: 移した後に Devin が新しい記録を書いていれば、そちらを残す
    const back = await link(held, t.path).then(() => true, () => false);
    if (back) await unlink(held);
    return refuse(`${why}${back ? "" : `; the file that was there is kept as ${held}`}`, meta);
  }
  await unlink(held);
  await c.record(prefix, "prune");
  return { status: "pruned", meta };
}

/**
 * 記録を手元の元の場所へ戻す。Devin の再開には要らない (sessions.db から再開する)。prune を取り消せるように
 * するためのもの。写しが複数のマシンにあれば別の会話なので、自分のものが無ければ止まる。手元に同じ名前の会話があるときも同じ
 */
export async function pullDevin(
  c: TranscriptClient,
  sessionId: string,
  opts: { force?: boolean; home?: string; paths?: DevinPaths } = {},
): Promise<PullResult> {
  const copies = (await c.findAll(sessionId)).filter((m) => m.agent === "devin");
  const own = copies.find((m) => m.machine === c.origin.machine && m.user === c.origin.user);
  if (!own && copies.length > 1) {
    throw new Error(`${sessionId} is a different Devin session on each of ${copies.map((m) => `${m.machine}/${m.user}`).join(", ")}, and none is this machine's`);
  }
  // 手元の sessions.db に同じ名前の会話があれば、別のマシンの写しはそれとは別の会話。置くと、次の push がこのマシンの
  // ものとして保存先に置いてしまう
  if (!own && copies[0] && sessionRow((opts.paths ?? devinPaths()).db, sessionId)) {
    throw new Error(`this machine has its own Devin session ${sessionId}, and the store's copy is another one, from ${copies[0].machine}/${copies[0].user}`);
  }
  const meta = own ?? copies[0];
  if (!meta) throw new Error(`Devin session ${sessionId} is not in the store`);
  const prefix = c.keyPrefix(sessionId, meta);
  const state = await c.readRemoteDeclared(sessionId, meta);
  const applyState = () => c.applyState(sessionId, state, opts.home ?? claudeHome());
  const path = join((opts.paths ?? devinPaths()).transcripts, `${sessionId}.json`);
  const here = (await Bun.file(path).exists()) ? await sha256(path) : null;
  if (here === meta.sha256) return { status: "already-here", meta, state, ...(await applyState()), path };
  const differs = () =>
    new Error(`${path} exists with different content than the store's copy; pass --force to overwrite (the local file is kept next to it as .replaced-<time>)`);
  if (here && !opts.force) throw differs();

  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.pull-tmp`;
  let replaced: string | undefined;
  try {
    await Bun.write(tmp, c.s3.file(prefix + TRANSCRIPT));
    if ((await sha256(tmp)) !== meta.sha256) throw new Error(`downloaded transcript for ${sessionId} does not match session.json sha256; not installed`);
    if (here) {
      replaced = `${path}.replaced-${Date.now()}`;
      await rename(path, replaced);
    }
    // rename ではなく link: 取得している間に Devin が書いたファイルを黙って置き換えない
    await link(tmp, path).catch((e: NodeJS.ErrnoException) => {
      throw e.code === "EEXIST" ? differs() : e;
    });
  } finally {
    await rm(tmp, { force: true });
  }
  const applied = await applyState();
  await c.record(prefix, "pull");
  return { status: "pulled", meta, state, ...applied, path, replaced };
}
