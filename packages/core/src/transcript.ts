/**
 * session の transcript を S3 互換の保存先に置き、別マシンで取り出す (#121)。
 *
 * 保存先は S3 の API を話すものなら何でもよい。既定は ccx-center の object API
 * (apps/hub/src/objects.ts) だが、利用者が自分の bucket を指してもコードは変わらない。
 *
 * レイアウトは Hive 形式 (`key=value` のディレクトリ) で、DuckDB が manifest 無しに
 * machine / user / session_id を列として読める:
 *
 *   <prefix>transcripts/machine=<m>/user=<u>/session_id=<id>/transcript.jsonl   ローカルと byte 同一
 *                                                            /tool-results/<name>  JSONL が参照する退避ファイル
 *                                                            /subagents/<path>     subagent の transcript と meta (入れ子あり)
 *                                                            /workflows/<path>     Workflow の run (wf_<id>.json) と script (scripts/)
 *                                                            /session.json         cwd / branch / version / size / sha256
 *                                                            /transcript.json      Devin CLI の記録 (transcript.jsonl の代わり。devin-transcript.ts)
 *                                                            /state.json           宣言された状態 (archived / label / task / metadata 等。session-state.ts)
 *                                                            /history/<ms>-<op>-<machine>.json  push / pull / prune の履歴
 *
 * transcript.jsonl は変換しない。Claude Code が `--resume` で読むのはこのファイルその
 * もので、置き直した先で byte が違えば会話が壊れる。
 *
 * 履歴 (history/) は上書きせず 1 操作 1 オブジェクトで足す。「いつどのマシンで
 * resume されたか」は必須の記録で、同じ会話を別のマシンで別のタスクに使う運用が
 * あるため、二重の pull を拒む lease は持たない。
 */

import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { parseRepoSpec } from "./repospec.ts";
import { encodeCwd } from "./scan.ts";
import { claudeHome, DEVIN_SESSION_ID, holdsDeclared, isEmptyDeclared, normalizeDeclared, readDeclared, sameDeclared, UUID, writeDeclared, type DeclaredState } from "./session-state.ts";

export type TranscriptStore = {
  /** S3 互換の endpoint。ccx-center なら hub.url と同じ */
  endpoint: string;
  bucket: string;
  /** key の前に付ける。空か、`/` で終わる文字列 */
  prefix: string;
  region?: string;
  /** center の token (#158)。center の object API は S3 の access key id として受ける */
  token?: string;
};

export type Origin = { machine: string; user: string };

export type LocalTranscript = {
  sessionId: string;
  path: string;
  /** ~/.claude/projects/<encoded cwd> */
  projectDir: string;
  mtime: Date;
  /** <projectDir>/<sessionId>/tool-results。無ければ null */
  toolResultsDir: string | null;
  /** <projectDir>/<sessionId>/subagents。無ければ null */
  subagentsDir: string | null;
  /** <projectDir>/<sessionId>/workflows。無ければ null */
  workflowsDir: string | null;
};

/**
 * tool-results の外で transcript と一緒に運ぶ <sessionId>/ の下のディレクトリ。subagents/ の入れ子
 * (workflows/wf_<id>/) は subagent の transcript で、<sessionId>/workflows/ は run の記録と script
 */
const CARRIED = ["subagents", "workflows"] as const;
type Carried = (typeof CARRIED)[number];

/** session.json。保存先に置いた時点の事実 */
export type SessionMeta = {
  sessionId: string;
  machine: string;
  user: string;
  cwd: string;
  gitBranch: string;
  /** Claude Code のバージョン (transcript の各レコードが持つ) */
  version: string;
  size: number;
  sha256: string;
  pushedAt: string;
  toolResults: ToolResult[];
  /** subagents/ の下の全ファイル (相対パス)。無いのは subagents を運ぶ前に push された写し */
  subagents?: ToolResult[];
  /** workflows/ の下の全ファイル。無いのは workflows を運ぶ前に push された写し */
  workflows?: ToolResult[];
  /**
   * cwd の git remote (origin) から取った `host/owner/repo`。pull した側がここから
   * repodir を作る。cwd が git の外なら無い
   */
  repo?: string;
  /** 記録を書いた agent。無いのは Claude Code。`devin` は transcript.jsonl ではなく transcript.json を持つ (#349) */
  agent?: "devin";
  /** Devin が付けた題。sessions.db から取る (記録の JSON には無い) */
  title?: string;
};

export type ToolResult = { name: string; sha256: string };

/** cwd の origin を `host/owner/repo` に。git の外 / origin 無し / cwd が無い、は undefined */
export async function repoOf(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined;
  try {
    const proc = Bun.spawn(["git", "-C", cwd, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0 || !out.trim()) return undefined;
    const s = parseRepoSpec(out.trim(), { defaultHost: "github.com" });
    return `${s.host}/${s.owner}/${s.repo}`;
  } catch {
    return undefined;
  }
}

export type HistoryEntry = {
  /** `state` は state.json だけを書いた (transcript は同じ) */
  op: "push" | "pull" | "prune" | "state";
  machine: string;
  user: string;
  at: string;
};

/** machine は config の `machine` (ccx-agent と同じ規則) を渡す。省けば hostname */
export const localOrigin = (machine = hostname()): Origin => ({ machine, user: userInfo().username });

/** ~/.claude/projects 配下の <uuid>.jsonl を全部。cwd の別を問わない (session id が鍵) */
export async function localTranscripts(home = claudeHome()): Promise<LocalTranscript[]> {
  const projects = join(home, "projects");
  let dirs: string[];
  try {
    dirs = await readdir(projects);
  } catch {
    return [];
  }
  const out: LocalTranscript[] = [];
  for (const d of dirs) {
    const projectDir = join(projects, d);
    let names: string[];
    try {
      names = await readdir(projectDir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const sessionId = n.slice(0, -".jsonl".length);
      if (!UUID.test(sessionId)) continue;
      const path = join(projectDir, n);
      // 先の無い symlink / readdir の後に消えた transcript (tr prune 等) は、その 1 件を飛ばす。一覧全体を
      // 止めない (#253)。それ以外の読めない (EACCES 等) は投げる
      const s = await stat(path).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (!s) continue;
      const tr = join(projectDir, sessionId, "tool-results");
      const sa = join(projectDir, sessionId, "subagents");
      const wf = join(projectDir, sessionId, "workflows");
      out.push({
        sessionId,
        path,
        projectDir,
        mtime: s.mtime,
        toolResultsDir: (await isDir(tr)) ? tr : null,
        subagentsDir: (await isDir(sa)) ? sa : null,
        workflowsDir: (await isDir(wf)) ? wf : null,
      });
    }
  }
  return out.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
}

/**
 * pid がその session のプロセスとして生きているか。
 *
 * `kill(pid, 0)` は「その番号のプロセスがある」しか言わず、pid は巡回する。Claude Code は
 * sessions/<pid>.json に `procStart` (Linux の /proc/<pid>/stat 22 番目、起動時刻の tick)
 * を書くので、/proc があればそれと突き合わせる。EPERM は「ある (他人のもの)」で、
 * 死んでいるのは ESRCH だけ
 */
async function pidAlive(pid: number, procStart: string | undefined): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (!procStart) return true;
  try {
    const statLine = await Bun.file(`/proc/${pid}/stat`).text();
    // comm に空白が入りうるので、`)` の後ろから数える。starttime は `)` 以降の 20 番目
    const after = statLine.slice(statLine.lastIndexOf(")") + 2).split(" ");
    return after[19] === procStart;
  } catch {
    // /proc が無い (macOS) — kill の答えで判定する
    return true;
  }
}

/**
 * その id の transcript が手元のどこかの project にあるか。1 件を見るために localTranscripts で
 * 全件を stat しない (#233)。localTranscripts と同じく projects/<dir>/<id>.jsonl だけを見るが、ファイルで
 * あるものだけを数え、先の無い symlink は「無い」と答え、どこにも無いうえに読めないもの (EACCES / ELOOP 等)
 * があれば投げる (localTranscripts は読めない project ディレクトリを飛ばす)
 */
export async function hasLocalTranscript(sessionId: string, home = claudeHome()): Promise<boolean> {
  return (await findLocalTranscript(sessionId, home)) !== null;
}

/** hasLocalTranscript と同じ探し方で、見つかった transcript のパスを返す。無ければ null */
export async function findLocalTranscript(sessionId: string, home = claudeHome()): Promise<string | null> {
  if (!UUID.test(sessionId)) return null;
  const projects = join(home, "projects");
  // 無いのは「無い」、読めない (EACCES 等) のは投げる。消えかけの transcript (先の無い symlink) は無い
  const absent = (e: unknown) => {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  };
  const dirs = await readdir(projects).catch((e: unknown): string[] => (absent(e), []));
  // 見つかれば、他のディレクトリが読めなくても在る。どこにも無く、読めないものがあったときだけ投げる
  const paths = dirs.map((d) => join(projects, d, `${sessionId}.jsonl`));
  const found = await Promise.allSettled(paths.map((p) => stat(p).then((s) => s.isFile(), absent)));
  const hit = found.findIndex((r) => r.status === "fulfilled" && r.value);
  if (hit !== -1) return paths[hit]!;
  const failed = found.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return null;
}

/**
 * 今動いている session の id。Claude Code が ~/.claude/sessions/<pid>.json に
 * 自分の pid と sessionId を書くので、そのプロセスが生きているものだけを数える。
 */
export async function runningSessionIds(home = claudeHome()): Promise<Set<string>> {
  const dir = join(home, "sessions");
  const ids = new Set<string>();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return ids;
  }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const j = (await Bun.file(join(dir, n)).json()) as { pid?: number; sessionId?: string; procStart?: string };
      if (!j.pid || !j.sessionId) continue;
      if (await pidAlive(j.pid, j.procStart)) ids.add(j.sessionId);
    } catch {
      /* 読めない */
    }
  }
  return ids;
}

/**
 * transcript の先頭から cwd / gitBranch / version を持つ最初のレコードを拾う。
 * 行ごとに読み、全部見ても揃わなければ (git の外で走った session に gitBranch は
 * 無い) 上限で止める。ファイル全体をメモリに載せない
 */
export async function transcriptFacts(
  path: string,
  maxLines = 500,
): Promise<Pick<SessionMeta, "cwd" | "gitBranch" | "version">> {
  const facts = { cwd: "", gitBranch: "", version: "" };
  const decoder = new TextDecoder();
  let rest = "";
  let seen = 0;
  outer: for await (const chunk of Bun.file(path).stream()) {
    rest += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = rest.indexOf("\n")) !== -1) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (!line) continue;
      seen += 1;
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        if (!facts.cwd && typeof r.cwd === "string") facts.cwd = r.cwd;
        if (!facts.gitBranch && typeof r.gitBranch === "string") facts.gitBranch = r.gitBranch;
        if (!facts.version && typeof r.version === "string") facts.version = r.version;
      } catch {
        /* 書きかけの行 */
      }
      if ((facts.cwd && facts.gitBranch && facts.version) || seen >= maxLines) break outer;
    }
  }
  return facts;
}

/** history/ の 1 件。op / machine / user / at が文字列でなければ null (並べられず、表示が壊れる) */
function parseHistoryEntry(text: string): HistoryEntry | null {
  let e: unknown;
  try {
    e = JSON.parse(text);
  } catch {
    return null;
  }
  // 配列 / 数値 / 文字列は下の検査で落ちる。null だけは添字で投げる
  if (e === null) return null;
  const r = e as Record<string, unknown>;
  return ["op", "machine", "user", "at"].every((k) => typeof r[k] === "string") ? (r as HistoryEntry) : null;
}

export async function sha256(path: string): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) h.update(chunk);
  return h.digest("hex");
}

/**
 * 取得した transcript が push の写しか、その後ろに live 同期 (#120) が行を足したものか。
 * live 同期は center の object の末尾に足すだけなので、push が hash した bytes はそのまま
 * 先頭に残る。足した部分は改行で終わる行だけ (center が書きかけを受け取らない)。
 */
async function sha256Blob(b: Blob): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of b.stream()) h.update(chunk);
  return h.digest("hex");
}

async function matchesPushedPrefix(path: string, meta: { sha256: string; size: number }): Promise<boolean> {
  const f = Bun.file(path);
  if (f.size <= meta.size) return false;
  const last = new Uint8Array(await f.slice(f.size - 1).arrayBuffer());
  if (last[0] !== 0x0a) return false;
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of f.slice(0, meta.size).stream()) h.update(chunk);
  return h.digest("hex") === meta.sha256;
}

const isDir = (p: string) => stat(p).then((x) => x.isDirectory()).catch(() => false);

/** dir の下の全ファイルの相対パスと sha256。無ければ空。subagents は workflows/wf_<id>/ の入れ子を持つ */
async function localFiles(dir: string | null): Promise<ToolResult[]> {
  if (!dir) return [];
  // 無いのは空と同じ。読めない / ディレクトリでない、を空と読むと prune が運んでいないものを消す
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const names = entries
    .filter((d) => d.isFile())
    .map((d) => relative(dir, join(d.parentPath, d.name)))
    .sort(byString);
  const out: ToolResult[] = [];
  for (const name of names) out.push({ name, sha256: await sha256(join(dir, name)) });
  return out;
}

const sameFiles = (a: ToolResult[], b: ToolResult[]) =>
  a.length === b.length && a.every((x, i) => x.name === b[i]!.name && x.sha256 === b[i]!.sha256);

const carriedOf = (m: SessionMeta, k: Carried) => m[k] ?? [];
const carriedDir = (t: LocalTranscript, k: Carried) => t[`${k}Dir` as const];
const sameCarried = (m: SessionMeta, local: Record<Carried, ToolResult[]>) => CARRIED.every((k) => sameFiles(carriedOf(m, k), local[k]));

/** local のファイル (名前と sha256) がどれも remote にあるか */
const holdsAll = (remote: ToolResult[], local: ToolResult[]) => {
  const have = new Set(remote.map((r) => `${r.name}\0${r.sha256}`));
  return local.every((r) => have.has(`${r.name}\0${r.sha256}`));
};

/** 運ぶディレクトリごとの全ファイル */
async function carriedFiles(dirs: (k: Carried) => string | null): Promise<Record<Carried, ToolResult[]>> {
  const lists = await Promise.all(CARRIED.map((k) => localFiles(dirs(k))));
  return Object.fromEntries(CARRIED.map((k, i) => [k, lists[i]!])) as Record<Carried, ToolResult[]>;
}

/** 保存先が書いた相対パスを dir の下に解く。外へ出る名前 (絶対パス / ..) は置かない */
function under(dir: string, name: string): string {
  const dest = join(dir, name);
  const rel = relative(dir, dest);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`refusing to install ${name}: not a path under ${dir}`);
  return dest;
}

const byString = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

export class NoTranscriptStore extends Error {
  constructor() {
    super(
      [
        "no transcript store — nowhere to push to or pull from.",
        "",
        "The store is the center's object API, so the hub URL has to be http(s):",
        "  CCX_HUB_URL=http://host:8791",
        "  ~/.config/ccx/config.toml   [hub] url = \"http://host:8791\"",
      ].join("\n"),
    );
    this.name = "NoTranscriptStore";
  }
}

/**
 * S3 の access key id。保存先は center なので center の token (center は署名を検証せず
 * access key id だけを見る)。token の無い center にはダミー。手元の AWS_ACCESS_KEY_ID は使わない。
 * Bun.S3Client と DuckDB の両方がこれを使う
 */
export function s3AccessKeyId(store: TranscriptStore): string {
  return store.token ?? "ccx";
}

/** center は region を見ないが、S3 クライアントは署名に要る */
export const S3_REGION = "us-east-1";

function makeS3(store: TranscriptStore): Bun.S3Client {
  return new Bun.S3Client({
    endpoint: store.endpoint,
    bucket: store.bucket,
    region: S3_REGION,
    accessKeyId: s3AccessKeyId(store),
    secretAccessKey: "ccx",
    // 手元の AWS の一時資格情報 (起動時の env の AWS_SESSION_TOKEN / S3_SESSION_TOKEN) を center に
    // 送らない (#213)。Bun は null / undefined / "" を「未指定」として env の値を
    // x-amz-security-token で送る。空白 1 つなら、ヘッダは毎回付くが値は空になる (Bun 1.4.2 / 1.4.3 で実測)。
    // 署名は " " で計算されるので、署名を検証する相手 (実 S3 / MinIO) には通らない。center は検証しない。
    // shortcut: Bun の挙動頼み。明示の "" を「トークン無し」と扱う Bun が出たら "" にする
    sessionToken: " ",
  });
}

/** 単独で意味を持つ 8 文字以上の先頭一致を、保存先の session id に解く */
export class AmbiguousSessionId extends Error {
  constructor(prefix: string, readonly matches: string[]) {
    super(`${prefix} matches ${matches.length} sessions: ${matches.join(", ")}`);
    this.name = "AmbiguousSessionId";
  }
}

/**
 * status `state` は state.json だけが変わった (transcript は同じ)。手元の宣言が読めなければ state は null で
 * stateError に理由。transcript は運び、state.json は書かない (読めなかった key を消した写しを置かない)。
 * status `refused` は何も書かずに止めた (reason に理由)。`behind` は手元が他のマシンの最新の写しの途中までで、
 * 送るものが無い (何も書かない。失敗ではない)。dryRun では status は「書いたらどうなったか」で、
 * store には何も書かない
 */
export type PushResult = { status: "pushed" | "state" | "unchanged" | "refused" | "behind"; reason?: string; meta: SessionMeta; state: DeclaredState | null; stateError?: string };

/** force は他のマシンが先へ進めた写しがあっても置く。dryRun は判定だけして store に書かない */
export type PushOptions = { force?: boolean; dryRun?: boolean };
export type PullResult = {
  status: "pulled" | "already-here";
  meta: SessionMeta;
  /** 保存先の state.json。無ければ null (state.json より前に push されたもの) */
  state: DeclaredState | null;
  /** state を手元の印に写したか。手元に印が既にあれば写さない */
  stateApplied: boolean;
  /** 手元の宣言が読めず写さなかったときの理由 (読めない手元は「持っている」側に倒す) */
  stateError?: string;
  path: string;
  /** --force で押し退けた元のファイルの退避先 */
  replaced?: string;
};
export type PruneResult = { status: "pruned" | "refused"; reason?: string; meta: SessionMeta | null };

export class TranscriptClient {
  readonly s3: Bun.S3Client;

  constructor(
    readonly store: TranscriptStore,
    readonly origin: Origin = localOrigin(),
    s3?: Bun.S3Client,
  ) {
    this.s3 = s3 ?? makeS3(store);
  }

  private root(): string {
    return `${this.store.prefix}transcripts/`;
  }

  /** そのマシン・ユーザーの session の key prefix */
  keyPrefix(sessionId: string, origin: Origin = this.origin): string {
    return `${this.root()}machine=${origin.machine}/user=${origin.user}/session_id=${sessionId}/`;
  }

  /** delimiter 付きの一覧で 1 段だけ降りる。返るのは `<prefix><name>/` の name */
  private async children(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.s3.list({ prefix, delimiter: "/", continuationToken: token });
      for (const p of page.commonPrefixes ?? []) out.push(p.prefix.slice(prefix.length, -1));
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async readMeta(key: string): Promise<SessionMeta | null> {
    try {
      return (await this.s3.file(key).json()) as SessionMeta;
    } catch (e) {
      // 置きかけ (transcript はあるが session.json がまだ無い) と読めない JSON は無いものとして扱う。
      // 保存先が答えない (5xx / 切断) は投げる: 「無い」と読むと tr ls -s が exit 1 を返し、push が
      // 前回の写しを見落とす (#183)
      if ((e as { code?: string })?.code === "NoSuchKey" || e instanceof SyntaxError) return null;
      throw e;
    }
  }

  /**
   * 保存先の state.json。無ければ null (「無い」と「全部 false」を混ぜない)。null を返すのは
   * 無いと確かめられたときだけで、保存先が答えない / 読めない JSON は投げる — 握りつぶすと
   * push が「保存先は空」と読んで手元の解除を送らず、unchanged と報告する
   */
  async readRemoteDeclared(sessionId: string, origin: Origin = this.origin): Promise<DeclaredState | null> {
    const f = this.s3.file(`${this.keyPrefix(sessionId, origin)}state.json`);
    if (!(await f.exists())) return null;
    return normalizeDeclared(await f.json());
  }

  /**
   * 保存先のその origin の下に session.json があるか。1 HEAD で済むので `session ls` の remote
   * 判定に使う (`find` は全 machine を list する)。保存先が答えなければ投げる (「無い」にしない)
   */
  async inStore(sessionId: string, origin: Origin = this.origin): Promise<boolean> {
    return this.s3.file(`${this.keyPrefix(sessionId, origin)}session.json`).exists();
  }

  /**
   * 保存先にある session を全部 (machine を渡せばその下だけ、prefix で絞る)。
   * session.json を 1 つずつ読む: 一覧 3 段 + session 数の GET。件数が効くまで
   * index は持たない (ファイルが真実源)
   */
  async list(machine?: string): Promise<SessionMeta[]> {
    const machines = machine ? [`machine=${machine}`] : await this.children(this.root());
    const keys: string[] = [];
    for (const m of machines) {
      for (const u of await this.children(`${this.root()}${m}/`)) {
        for (const s of await this.children(`${this.root()}${m}/${u}/`)) keys.push(`${this.root()}${m}/${u}/${s}/session.json`);
      }
    }
    // 1 件が読めなくても一覧は止めない。読めなかったことは黙らず stderr に出す
    const read = async (k: string) => {
      try {
        return await this.readMeta(k);
      } catch (e) {
        console.error(`(could not read ${k}: ${e instanceof Error ? e.message : String(e)})`);
        return null;
      }
    };
    const metas = (await Promise.all(keys.map(read))).filter((m): m is SessionMeta => m !== null);
    return metas.sort((a, b) => byString(b.pushedAt, a.pushedAt));
  }

  /** 同じ id の写しを全部 (別マシンから push されたものを含む)。新しい push が先 */
  async findAll(sessionId: string): Promise<SessionMeta[]> {
    const out: SessionMeta[] = [];
    for (const m of await this.children(this.root())) {
      for (const u of await this.children(`${this.root()}${m}/`)) {
        const meta = await this.readMeta(`${this.root()}${m}/${u}/session_id=${sessionId}/session.json`);
        if (meta) out.push(meta);
      }
    }
    return out.sort((a, b) => byString(b.pushedAt, a.pushedAt));
  }

  /** どのマシンの下にあっても session id で見つける。複数あれば最後に push されたもの */
  async find(sessionId: string): Promise<SessionMeta | null> {
    return (await this.findAll(sessionId))[0] ?? null;
  }

  /**
   * `ls` が出す短い id (先頭一致) を保存先の完全な id にする。完全な id はそのまま。
   * 一意でなければ AmbiguousSessionId、無ければ null。Devin の id は完全な形でだけ当たる
   * (resolveSessionId と同じ規則。先頭一致の候補は UUID だけ)
   */
  async resolve(idOrPrefix: string): Promise<string | null> {
    if (UUID.test(idOrPrefix)) return idOrPrefix;
    const devin = DEVIN_SESSION_ID.test(idOrPrefix) ? idOrPrefix.toLowerCase() : null;
    const ids = new Set<string>();
    for (const m of await this.children(this.root())) {
      for (const u of await this.children(`${this.root()}${m}/`)) {
        for (const s of await this.children(`${this.root()}${m}/${u}/`)) {
          const id = s.replace(/^session_id=/, "");
          if (DEVIN_SESSION_ID.test(id) ? id === devin : id.startsWith(idOrPrefix)) ids.add(id);
        }
      }
    }
    if (ids.size > 1) throw new AmbiguousSessionId(idOrPrefix, [...ids].sort());
    return [...ids][0] ?? null;
  }

  async history(meta: SessionMeta): Promise<HistoryEntry[]> {
    const prefix = `${this.keyPrefix(meta.sessionId, meta)}history/`;
    const out: HistoryEntry[] = [];
    let token: string | undefined;
    do {
      const page = await this.s3.list({ prefix, continuationToken: token });
      for (const o of page.contents ?? []) {
        // 壊れた 1 件で tr ls 全体を止めない (#172)。読めないのは取得の失敗で、それは投げる
        const e = parseHistoryEntry(await this.s3.file(o.key).text());
        if (e) out.push(e);
        else console.error(`(skipped ${o.key}: not a history entry)`);
      }
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
    return out.sort((a, b) => byString(a.at, b.at));
  }

  async record(prefix: string, op: HistoryEntry["op"]): Promise<void> {
    const now = new Date();
    const e: HistoryEntry = { op, machine: this.origin.machine, user: this.origin.user, at: now.toISOString() };
    // key は時刻順に並び、同じ ms に 2 回書いても上書きしない
    const key = `${prefix}history/${now.getTime()}-${op}-${this.origin.machine}-${randomUUID().slice(0, 8)}.json`;
    await this.s3.write(key, JSON.stringify(e));
  }

  /** object の長さ。無ければ null。無い以外の失敗は投げる (無いと読み替えると、伸びた写しを見逃す) */
  async objectSize(key: string): Promise<number | null> {
    try {
      return (await this.s3.file(key).stat()).size;
    } catch (e) {
      if ((e as { code?: string })?.code === "NoSuchKey") return null;
      throw e;
    }
  }

  /**
   * push すると、別のマシンが先へ進めた版が pull で選ばれなくなるなら、その理由 (#219)。pull は最後に
   * push された写しを取るので、見るのはそれ 1 つ。自分のものか、手元がそれを続けたもの (pull して resume
   * した) なら通す。他のマシンの写しは消えない (自分の prefix にしか書かない) が、pull からは隠れる。
   * 自分の prefix の object が手元より長いのは手元を切り詰めたときで、それは push で直す (live-transcript.md)。
   * 判定と書き込みの間に他のマシンが push すれば、それは見えない (store に条件付き書き込みが無い)
   */
  private async forkRisk(
    sessionId: string,
    snapshot: string,
    size: number,
    localDigest: string,
    files: { toolResults: ToolResult[]; carried: Record<Carried, ToolResult[]> },
  ): Promise<{ status: "refused" | "behind"; reason: string } | null> {
    const [latest] = await this.findAll(sessionId);
    if (!latest || (latest.machine === this.origin.machine && latest.user === this.origin.user)) return null;
    // その写しが live 同期で伸びていれば、伸びた分まで続けていないと、その分が pull から隠れる。
    // 長さを見た後に伸びても、hash するのは見た長さまで (その間の追記で誤って止めない)
    const key = `${this.keyPrefix(sessionId, latest)}transcript.jsonl`;
    const grown = await this.objectSize(key);
    const [len, digest] = grown !== null && grown > latest.size ? [grown, await sha256Blob(this.s3.file(key).slice(0, grown))] : [latest.size, latest.sha256];
    // 手元が短ければ hash するまでもなく続けていない
    if (len <= size && (await sha256Blob(Bun.file(snapshot).slice(0, len))) === digest) return null;
    const who = `${latest.machine}/${latest.user} pushed a copy at ${latest.pushedAt}`;
    // 手元がその写しの途中までで、手元のファイルもどれもその写しにある: 送るものが無い (session は向こうで
    // 進んだ)。失敗ではない。空の手元は何の途中でもある (Bun の slice(0, 0) は 1 byte 返すので hash しない)
    const prefix = size === 0 || (size < len && (await sha256Blob(this.s3.file(key).slice(0, size))) === localDigest);
    const filesThere = holdsAll(latest.toolResults, files.toolResults) && CARRIED.every((k) => holdsAll(carriedOf(latest, k), files.carried[k]));
    if (prefix && filesThere) return { status: "behind", reason: `${who} that continues the local one; pull it (--no-repodir to skip the repodir)` };
    return { status: "refused", reason: `${who} that the local one does not continue` };
  }

  /** 保存先の object を読み戻して sha256 を取る。session.json の値ではなく実体で比べるため */
  async remoteSha256(key: string): Promise<string | null> {
    if (!(await this.s3.exists(key))) return null;
    const h = new Bun.CryptoHasher("sha256");
    for await (const chunk of this.s3.file(key).stream()) h.update(chunk);
    return h.digest("hex");
  }

  /** 手元の宣言状態が保存先の state.json と違えば書く。書いた (dryRun なら書くはずだった) かを返す */
  async syncDeclared(sessionId: string, state: DeclaredState, dryRun: boolean): Promise<boolean> {
    const remote = await this.readRemoteDeclared(sessionId);
    if (remote && sameDeclared(remote, state)) return false;
    // 印が 1 つも無い session に空の state.json を置かない。無いのは空と同じ意味で、
    // 印を付けたことのない session ごとに PUT が 1 つ増えるだけになる
    if (!remote && isEmptyDeclared(state)) return false;
    if (!dryRun) await this.s3.write(`${this.keyPrefix(sessionId)}state.json`, JSON.stringify(state, null, 2));
    return true;
  }

  /**
   * 置く。同じ内容 (transcript の sha256 と、tool-results / subagents / workflows の名前と sha256 が一致) なら
   * 何も書かない。動いている session でも push できるが、ハッシュと転送は同じ
   * スナップショットから取る (追記の途中で読むと session.json と実体がずれる)。
   * 順序は transcript → tool-results → subagents / workflows → session.json で、session.json が最後。
   * subagents / workflows は動いている subagent / run が書き足すので、transcript と同じくスナップショット (tmpdir に
   * push ごとに 1 つずつ作る) から送る。transcript とも互いとも別の瞬間に取るので、同じ時点の写しとは限らない。
   * 途中で落ちれば session.json が古いままなので、次の push が同じ判定で書き直す。
   * state.json は transcript と独立に、ローカルの印と違うときだけ書く (印は transcript
   * が変わらなくても変わる)。
   */
  async push(t: LocalTranscript, home = claudeHome(), opts: PushOptions = {}): Promise<PushResult> {
    const prefix = this.keyPrefix(t.sessionId);
    const snapshot = `${t.path}.push-tmp`;
    const snapshots: Partial<Record<Carried, string>> = {};
    let state: DeclaredState | null = null;
    let stateError: string | undefined;
    try {
      state = await readDeclared(t.sessionId, home);
    } catch (e) {
      stateError = e instanceof Error ? e.message : String(e);
    }
    const syncState = async () => state !== null && this.syncDeclared(t.sessionId, state, Boolean(opts.dryRun));
    try {
      await Bun.write(snapshot, Bun.file(t.path));
      for (const k of CARRIED) {
        const dir = carriedDir(t, k);
        if (!dir) continue;
        snapshots[k] = await mkdtemp(join(tmpdir(), `ccx-push-${k}-`));
        await cp(dir, snapshots[k]!, { recursive: true });
      }
      const [digest, facts, toolResults, carried] = await Promise.all([
        sha256(snapshot),
        transcriptFacts(snapshot),
        localFiles(t.toolResultsDir),
        carriedFiles((k) => snapshots[k] ?? null),
      ]);
      const repo = await repoOf(facts.cwd);
      const size = (await stat(snapshot)).size;

      const metaKey = `${prefix}session.json`;
      const prev = await this.readMeta(metaKey);
      if (
        prev &&
        prev.sha256 === digest &&
        prev.size === size &&
        // live 同期 (#120) は session.json を書き換えずに object を伸ばす。手元を切り詰めた
        // 後の push は session.json と同じでも object が長いので、置き直さないと store が直らない
        (await this.objectSize(`${prefix}transcript.jsonl`)) === size &&
        sameFiles(prev.toolResults, toolResults) &&
        sameCarried(prev, carried)
      ) {
        if (!(await syncState())) return { status: "unchanged", meta: prev, state, stateError };
        // transcript は運んでいないが、印が変わったことは履歴に残す (いつ・どのマシンが)
        if (!opts.dryRun) await this.record(prefix, "state");
        return { status: "state", meta: prev, state, stateError };
      }

      const meta: SessionMeta = {
        sessionId: t.sessionId,
        machine: this.origin.machine,
        user: this.origin.user,
        ...facts,
        size,
        sha256: digest,
        pushedAt: new Date().toISOString(),
        toolResults,
        ...carried,
        ...(repo ? { repo } : {}),
      };
      if (!opts.force) {
        const risk = await this.forkRisk(t.sessionId, snapshot, size, digest, { toolResults, carried });
        if (risk) return { ...risk, meta, state, stateError };
      }
      if (opts.dryRun) return { status: "pushed", meta, state, stateError };

      await this.s3.write(`${prefix}transcript.jsonl`, Bun.file(snapshot));
      // tool-results は 1 度置いたら変わらない (名前と sha256 が前回と同じなら送らない)
      const already = new Map((prev?.toolResults ?? []).map((r) => [r.name, r.sha256]));
      for (const r of toolResults) {
        if (already.get(r.name) === r.sha256) continue;
        await this.s3.write(`${prefix}tool-results/${r.name}`, Bun.file(join(t.toolResultsDir!, r.name)));
      }
      for (const k of CARRIED) {
        const was = new Map((prev ? carriedOf(prev, k) : []).map((r) => [r.name, r.sha256]));
        for (const r of carried[k]) {
          if (was.get(r.name) === r.sha256) continue;
          await this.s3.write(`${prefix}${k}/${r.name}`, Bun.file(join(snapshots[k]!, r.name)));
        }
      }

      await this.s3.write(metaKey, JSON.stringify(meta, null, 2));
      await syncState();
      await this.record(prefix, "push");
      return { status: "pushed", meta, state, stateError };
    } finally {
      await rm(snapshot, { force: true });
      for (const s of Object.values(snapshots)) await rm(s, { recursive: true, force: true });
    }
  }

  /**
   * 取り出して `claude --resume <id>` が見つける場所に置く。置き場所は元の cwd の
   * encoded dir。そのパスがこのマシンに無くても Claude Code は id で引く (#110)。
   * tool-results と subagents / workflows を先に置き (手元に同じ名前の別内容があれば、transcript と同じく
   * force なしでは止まり、force なら隣に退避する)、transcript は最後に rename で現れる。途中で落ちても
   * transcript が無いので次の pull がやり直す。手元に同じ id の別内容があれば、
   * 上書きせず止まる。force で越えるときも、元のファイルは隣に退避して消さない
   * (push されていない続きかもしれない)。
   * 保存先の state.json は、この machine がその session の宣言を持っていないときだけ写す
   * (holdsDeclared)。持っていれば (印を付けた / 全部外した / transcript より先に付けた)
   * 触らない — 手元の宣言を古い写しで上書きも復活もさせない。already-here でも同じ判定で
   * 写すので、前の pull が印を写す前に落ちていても、pull をやり直せば直る。
   */
  async pull(sessionId: string, home = claudeHome(), force = false): Promise<PullResult> {
    const meta = await this.find(sessionId);
    if (!meta) throw new Error(`session ${sessionId} is not in the store`);
    const prefix = this.keyPrefix(sessionId, meta);
    const state = await this.readRemoteDeclared(sessionId, meta);

    const projectDir = join(home, "projects", encodeCwd(meta.cwd || "unknown"));
    const path = join(projectDir, `${sessionId}.jsonl`);
    const trDir = join(projectDir, sessionId, "tool-results");
    const dirOf = (k: Carried) => join(projectDir, sessionId, k);

    let replaced: string | undefined;
    const stamp = Date.now();
    // 手元が session.json と同じで、object も session.json の長さのままなら、取らずに済む
    // (live 同期は object を伸ばすだけで、push は session.json を書き直す)。object が無い
    // ときも、手元が session.json の写しなら揃っている
    if ((await Bun.file(path).exists()) && (await sha256(path)) === meta.sha256) {
      const objSize = await this.objectSize(`${prefix}transcript.jsonl`);
      if (objSize === null || objSize === meta.size) {
        const [tr, carried] = await Promise.all([localFiles(trDir), carriedFiles(dirOf)]);
        if (sameFiles(tr, meta.toolResults) && sameCarried(meta, carried)) {
          return { status: "already-here", meta, state, ...(await this.applyState(sessionId, state, home)), path };
        }
      }
    }
    // 付属ファイルも手元の別内容を黙って上書きしない (subagent は push 後も追記されうる)。
    // transcript を取る前に全部を見る (断るなら取る前に断る)
    const plan = [
      ...meta.toolResults.map((r) => ({ key: `tool-results/${r.name}`, dest: under(trDir, r.name), sha256: r.sha256 })),
      ...CARRIED.flatMap((k) => carriedOf(meta, k).map((r) => ({ key: `${k}/${r.name}`, dest: under(dirOf(k), r.name), sha256: r.sha256 }))),
    ];
    const todo: ((typeof plan)[number] & { replace: boolean })[] = [];
    for (const f of plan) {
      const cur = (await Bun.file(f.dest).exists()) ? await sha256(f.dest) : null;
      if (cur === f.sha256) continue;
      if (cur && !force) {
        throw new Error(
          `${f.dest} exists with different content than the store's copy; pass --force to overwrite (the local file is kept next to it as .replaced-<time>)`,
        );
      }
      todo.push({ ...f, replace: cur !== null });
    }

    // transcript は最初に隣へ取り、手元との比較はその取得物に対して行う。比べてから取ると、
    // 間に push が object を置き換えたとき、比べたものと入れるものが別になる (手元の
    // 続きを退避せずに消しうる)
    await mkdir(projectDir, { recursive: true });
    const tmp = `${path}.pull-tmp`;
    try {
      await Bun.write(tmp, this.s3.file(`${prefix}transcript.jsonl`));
      if ((await sha256(tmp)) !== meta.sha256 && !(await matchesPushedPrefix(tmp, meta))) {
        throw new Error(`downloaded transcript for ${sessionId} does not match session.json sha256; not installed`);
      }

      if (await Bun.file(path).exists()) {
        const localDigest = await sha256(path);
        // 比べる相手は session.json ではなく取得した実体。live 同期 (#120) が push の後に
        // 伸ばしているので、手元がその先頭なら「古い写し」で、黙って新しくしてよい
        const got = Bun.file(tmp);
        const localSize = Bun.file(path).size;
        const localIsPrefix = localSize <= got.size && (await sha256Blob(got.slice(0, localSize))) === localDigest;
        if (localIsPrefix && localSize < got.size) {
          // 手元は取得した写しの先頭なので force は要らない。ただ退避はする: 比べた後、
          // 置き換えるまでの間に手元で動いている session が書き足すことがあり、退避は
          // 置き換える瞬間のファイルを残す
          replaced = `${path}.replaced-${stamp}`;
        } else if (localIsPrefix) {
          // transcript は同じ。tool-results と subagents / workflows まで揃っていれば何もしない
          const [tr, carried] = await Promise.all([localFiles(trDir), carriedFiles(dirOf)]);
          if (sameFiles(tr, meta.toolResults) && sameCarried(meta, carried)) {
            // transcript は揃っている。前の pull が印を写す前に落ちていたら、ここで写し直す
            return { status: "already-here", meta, state, ...(await this.applyState(sessionId, state, home)), path };
          }
        } else if (!force) {
          throw new Error(
            `${path} exists with different content than the store's copy (local ${localDigest} is not the beginning of the store's transcript); pass --force to overwrite (the local file is kept next to it as .replaced-<time>)`,
          );
        } else {
          replaced = `${path}.replaced-${stamp}`;
        }
      }

      for (const f of todo) {
        await mkdir(dirname(f.dest), { recursive: true });
        // 隣に取ってから入れ替える。壊れた取得で手元の写しを消さない
        const ftmp = `${f.dest}.pull-tmp`;
        try {
          await Bun.write(ftmp, this.s3.file(`${prefix}${f.key}`));
          if ((await sha256(ftmp)) !== f.sha256) throw new Error(`downloaded ${f.key} for ${sessionId} does not match session.json; not installed`);
          if (f.replace) await rename(f.dest, `${f.dest}.replaced-${stamp}`);
          await rename(ftmp, f.dest);
        } finally {
          await rm(ftmp, { force: true });
        }
      }

      if (replaced) await rename(path, replaced);
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
    const applied = await this.applyState(sessionId, state, home);
    await this.record(prefix, "pull");
    return { status: "pulled", meta, state, ...applied, path, replaced };
  }

  async applyState(sessionId: string, state: DeclaredState | null, home: string): Promise<{ stateApplied: boolean; stateError?: string }> {
    if (!state) return { stateApplied: false };
    try {
      if (await holdsDeclared(sessionId, home)) return { stateApplied: false };
    } catch (e) {
      // 手元の宣言が読めないなら「持っている」側に倒す: 上書きしない。transcript の取り込みは止めない
      return { stateApplied: false, stateError: e instanceof Error ? e.message : String(e) };
    }
    await writeDeclared(sessionId, state, home);
    return { stateApplied: true };
  }

  /**
   * ローカルの写しを消す。消してよいのは、保存先のどれかの写し (どのマシンが push
   * したものでもよい) が transcript も tool-results も subagents / workflows も今のローカルと byte 一致
   * すると読み戻せたときだけ。動いている session は消さない。消すのは transcript と
   * tool-results と subagents / workflows だけで、<projectDir>/<id>/ に他のものがあれば残す。
   */
  async prune(t: LocalTranscript, running: Set<string>): Promise<PruneResult> {
    if (running.has(t.sessionId)) return { status: "refused", reason: "session is running", meta: null };
    const copies = await this.findAll(t.sessionId);
    if (copies.length === 0) return { status: "refused", reason: "not in the store (push first)", meta: null };

    const localDigest = await sha256(t.path);
    const [localTr, local] = await Promise.all([localFiles(t.toolResultsDir), carriedFiles((k) => carriedDir(t, k))]);
    const candidates = copies.filter((m) => m.sha256 === localDigest && sameFiles(m.toolResults, localTr) && sameCarried(m, local));
    if (candidates.length === 0) {
      // subagents / workflows を運ぶ前の写しは一覧を持たない。消せば一度も運んでいないものを失う
      const missing = CARRIED.find((k) =>
        copies.some((m) => !m[k] && local[k].length && m.sha256 === localDigest && sameFiles(m.toolResults, localTr)),
      );
      const reason = missing
        ? `the store's copy was pushed before ${missing} were carried (push again)`
        : "no copy in the store matches the local files (push again)";
      return { status: "refused", reason, meta: copies[0]! };
    }

    let verified: SessionMeta | null = null;
    for (const meta of candidates) {
      const prefix = this.keyPrefix(t.sessionId, meta);
      if ((await this.remoteSha256(`${prefix}transcript.jsonl`)) !== localDigest) continue;
      let ok = true;
      const files = [
        ...meta.toolResults.map((r) => [`tool-results/${r.name}`, r.sha256] as const),
        ...CARRIED.flatMap((k) => carriedOf(meta, k).map((r) => [`${k}/${r.name}`, r.sha256] as const)),
      ];
      for (const [key, digest] of files) {
        if ((await this.remoteSha256(`${prefix}${key}`)) !== digest) {
          ok = false;
          break;
        }
      }
      if (ok) {
        verified = meta;
        break;
      }
    }
    if (!verified) {
      return { status: "refused", reason: "the store's copy does not read back identical (push again)", meta: candidates[0]! };
    }

    await unlink(t.path);
    for (const dir of [t.toolResultsDir, ...CARRIED.map((k) => carriedDir(t, k))]) if (dir) await rm(dir, { recursive: true, force: true });
    // 運んだものしか無かったなら親も畳む。他に何かあれば触らない
    await rmdir(join(t.projectDir, t.sessionId)).catch(() => undefined);
    await this.record(this.keyPrefix(t.sessionId, verified), "prune");
    return { status: "pruned", meta: verified };
  }
}
