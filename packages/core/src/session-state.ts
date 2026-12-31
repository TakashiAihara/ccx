/**
 * session の状態 (#127)。ccx が定義し、transcript と一緒に運ぶ (docs/design/scope.md
 * 「Session state is ccx's to hold」)。
 *
 * 2 種類ある。観測 (running / ended / remote) は事実から導き、手では書かない。
 * 宣言 (archived / later / pinned / label / task / role / heartbeat / metadata) は人か session が書く。archived は
 * Desktop App と同じ語で「一覧から畳む」宣言。「保存先にだけあり手元に無い」観測は remote
 * と呼び、語を分ける。top level は ccx が定義する鍵 (作用する / 形と列を決める)。metadata は利用者の語彙
 * (done / delete-on-end 等) を ccx が意味を持たずに運ぶ入れ物 (#165、#135 の「利用者側の marker は
 * 持たない」を置き換えた): ccx は OSS なので、どの marker を持つかを ccx が決めない。
 *
 * 宣言のローカルの置き場所は `~/.claude/sessions/<id>/` (利用者側の script が marker を
 * 置いていた場所と同じ。Claude Code 自身は `<pid>.json` しか置かない)。`archived` と `pinned` は空
 * ファイル、`label` はテキストで、auto-label hook も `ccx session label` で書く (claude-config#966 より
 * 前の hook は直接書いていた。それもそのまま読む)、`task` は
 * 新しいテキスト。metadata は `meta/<key>` の 1 key 1 ファイル (中身が値、空なら値なし)。
 * shell の読み手 (statusline / hook) が `[ -e … ]` で読めるように、JSON 1 つにはしない。
 * 保存先には `state.json` 1 つにまとめて置く (transcript.ts が push / pull で運ぶ)。
 */

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** writeAtomic の一時ファイル。名前は . で始め、meta/ の読み手 (META_KEY と ccx-agent の metaKey) が key として拾わない */
export const atomicTempPath = (path: string) => join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);

/**
 * 隣の一時ファイルに書いてから rename で置き換える (#167)。別プロセスの session status / tr push が
 * 書きかけを読んで途中の値を出したり state.json に保存したりしない
 */
async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = atomicTempPath(path);
  try {
    await Bun.write(tmp, content);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

// 空文字は未設定と同じ (#176)。?? だと "" が通り、cwd 相対の sessions/ を作る。相対パスの扱いは
// ccx-agent と揃っていない (#237)
export const claudeHome = (env: NodeJS.ProcessEnv = process.env) =>
  env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export const FLAGS = ["archived", "pinned"] as const;
export type Flag = (typeof FLAGS)[number];

/** 「あとで」。at は言った時刻 (ISO 8601、UTC)、note は次にやることの 1 行 (空のこともある) */
export type Later = { at: string; note: string };

/** `ccx session mark` で付け外しするもの */
export const MARKS = ["archived", "later", "pinned"] as const;
export type Mark = (typeof MARKS)[number];
export const isMark = (s: string): s is Mark => (MARKS as readonly string[]).includes(s);

/** 宣言された状態。無いものは false / 空文字 / null */
export type DeclaredState = {
  archived: boolean;
  /** 閉じたが、続きがある。言った後に続きを頼まれたら効かなくなるが、それを見るのは読み手 (center)。ここには言ったことだけが残る */
  later: Later | null;
  /** ccx-agent が idle の回収 (docs/design/reap.md) から外す印 */
  pinned: boolean;
  label: string;
  task: string;
  /** 役割 (worker / pm 等の自由文字列)。ccx は値に意味を持たない。宛先の指定に使う予定で、まだ ccx の中に読み手は無い (docs/design/session-state.md の Role) */
  role: string;
  /** この session の heartbeat の上書き。空なら ccx-agent の既定に従う (docs/design/heartbeat.md) */
  heartbeat: Heartbeat;
  /** 利用者の key/value。ccx は意味を持たない。値が空文字でも key があれば「立っている」 */
  metadata: Metadata;
  /** `ccx session label` が label を変えた記録 (#169)。古い順。消した (空文字にした) ことも 1 件 */
  labelHistory: LabelChange[];
};

export type Metadata = Record<string, string>;
/** at は ISO 8601 (UTC) */
export type LabelChange = { at: string; label: string };

/**
 * ファイル名になるので、区切り・`.` 始まり (`..` を含む)・`=` (CLI の `key=value`) を通さない。
 * 小文字だけなのは session id と同じ理由: 大文字小文字を区別しない fs (macOS の既定) では
 * `Done` と `done` が 1 ファイルになり、pull で片方が消える
 */
// apps/agent/internal/api/api.go の metaKey が同じ規則を写している。変えるなら両方
export const META_KEY = /^[a-z0-9_][a-z0-9_.-]{0,127}$/;
export const META_KEY_RULE = "lowercase letters, digits, _ . - (not starting with . or -), at most 128";
export const isMetaKey = (k: string) => META_KEY.test(k);
const META_DIR = "meta";

/** 渡したものの key が正しい string 値だけを、key 順に並べて返す */
function cleanMetadata(raw: unknown): Metadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  // fromEntries で組む: `out[k] = v` だと `__proto__` (正しい key) が prototype の setter に食われて消える
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([k, v]) => isMetaKey(k) && typeof v === "string")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** writeDeclared に渡す差分。metadata は key ごとで、null はその key を消す */
export type DeclaredPatch = Partial<Omit<DeclaredState, "metadata">> & { metadata?: Record<string, string | null> };

/**
 * 1 行 1 変更の JSONL。追記だけなので、並んで走った 2 つの `session label` が互いの行を消さない。
 * auto-label hook の `label-history.json` (LLM に渡す文脈。hook 固有の形) とは別物
 */
const LABEL_HISTORY_FILE = "labels.jsonl";

function cleanLabelHistory(raw: unknown): LabelChange[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is LabelChange => !!e && typeof e === "object" && typeof e.at === "string" && typeof e.label === "string")
    .map(({ at, label }) => ({ at, label }));
}

/**
 * role は宛先を指す値 (値全体で一致させる) なので 1 行に限る: 制御文字 (改行・タブ) と行区切り (U+2028 / U+2029) を
 * 通さない。読むときはこれに合わないものを「無い」とし (heartbeat と同じ)、書くときは拒む
 */
// apps/hub/src/store.ts の ROLE と apps/agent/internal/api/api.go の role が同じ規則を写している。変えるなら 3 つとも
export const ROLE = /^[^\p{Cc}\u2028\u2029]*$/u;
export const ROLE_RULE = "one line: no newline, tab or other control character";
/** later の note も 1 行に限る (role と同じ規則)。一覧の 1 行に出すもので、メモ帳ではない */
export const LATER_NOTE_MAX = 500;
const isNote = (v: unknown): v is string => typeof v === "string" && ROLE.test(v) && v.length <= LATER_NOTE_MAX;
export function assertNote(note: string): void {
  if (!isNote(note)) throw new Error(`invalid note ${JSON.stringify(note)}: ${ROLE_RULE}, at most ${LATER_NOTE_MAX} characters`);
}
const asLater = (at: unknown, note: unknown): Later | null =>
  typeof at === "string" && !Number.isNaN(Date.parse(at)) ? { at, note: isNote(note) ? note.trim() : "" } : null;

/** 印を 1 つ付け外しする差分。終わったものに続きは無いので、archived と later は一方を付けるともう一方が外れる */
export function markPatch(mark: Mark, on: boolean, note = "", now = new Date()): DeclaredPatch {
  if (mark === "pinned") return { pinned: on };
  if (mark === "archived") return on ? { archived: true, later: null } : { archived: false };
  return on ? { later: { at: now.toISOString(), note }, archived: false } : { later: null };
}

const asRole = (v: unknown): string => (typeof v === "string" && ROLE.test(v) ? v : "");

export const HEARTBEATS = ["on", "off"] as const;
export type Heartbeat = (typeof HEARTBEATS)[number] | "";
const asHeartbeat = (v: unknown): Heartbeat => (HEARTBEATS as readonly unknown[]).includes(v) ? (v as Heartbeat) : "";

export type Lifecycle = "running" | "ended" | "remote" | "unknown";

const FLAG_FILE: Record<Flag, string> = { archived: "archived", pinned: "pinned" };
/** 1 行目が時刻、2 行目が note。shell からは `[ -e later ]` で見える */
const LATER_FILE = "later";
const TEXT_FILE = { label: "label", task: "task", role: "role", heartbeat: "heartbeat" } as const;

/**
 * ccx を通して宣言したことがある、の印。空の状態 (全部外した) と「一度も宣言していない」を
 * 分けるためだけに置く。これが無いと、手元で archived を外した session に保存先の古い
 * archived が pull や status で戻ってくる
 */
const DECLARED_FILE = ".ccx-declared";

export const EMPTY_DECLARED: DeclaredState = { archived: false, later: null, pinned: false, label: "", task: "", role: "", heartbeat: "", metadata: {}, labelHistory: [] };

export const sessionDir = (sessionId: string, home = claudeHome()) => join(home, "sessions", sessionId);

/**
 * meta/<key> 1 つの値 (readDeclared と同じ読み: 末尾の改行 1 つを外す)。無ければ null。
 * 他の key や label が壊れていても、この key は読める (#192)。UTF-8 でない値は readMetadata と同じく
 * 無い (#191)。読めない (ELOOP / EACCES) は投げる
 */
export async function readMetaValue(sessionId: string, key: string, home = claudeHome()): Promise<string | null> {
  if (!isMetaKey(key)) throw new Error(`invalid key ${JSON.stringify(key)}: ${META_KEY_RULE}`);
  const bytes = await Bun.file(join(sessionDir(sessionId, home), META_DIR, key))
    .bytes()
    .catch((e: unknown) => {
      if (errCode(e) === "ENOENT" || errCode(e) === "EISDIR") return null;
      throw e;
    });
  if (bytes === null) return null;
  // TypeError はここでは decode だけが投げる (読みの失敗と混ぜない)
  try {
    return utf8(bytes).replace(/\n$/, "");
  } catch (e) {
    if (e instanceof TypeError) return null;
    throw e;
  }
}

export const isFlag = (s: string): s is Flag => (FLAGS as readonly string[]).includes(s);

export const isEmptyDeclared = (s: DeclaredState) =>
  flagsOf(s).length === 0 && !s.later && !s.label && !s.task && !s.role && !s.heartbeat && Object.keys(s.metadata).length === 0 && s.labelHistory.length === 0;

/** 立っている flag の名前。`ls` の列と JSON の両方で使う */
export const flagsOf = (s: DeclaredState): Flag[] => FLAGS.filter((f) => s[f]);
/** 付いている印の名前。人が読む一覧の列に使う */
export const marksOf = (s: DeclaredState): Mark[] => MARKS.filter((m) => s[m]);

/** 保存先から来た JSON を、欠けた鍵を埋めて DeclaredState にする */
export function normalizeDeclared(raw: unknown): DeclaredState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    archived: r.archived === true,
    later: r.later && typeof r.later === "object" ? asLater((r.later as Partial<Later>).at, (r.later as Partial<Later>).note) : null,
    pinned: r.pinned === true,
    label: typeof r.label === "string" ? r.label : "",
    task: typeof r.task === "string" ? r.task : "",
    role: asRole(r.role),
    heartbeat: asHeartbeat(r.heartbeat),
    metadata: cleanMetadata(r.metadata),
    labelHistory: cleanLabelHistory(r.labelHistory),
  };
}

const sameMetadata = (a: Metadata, b: Metadata) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

export const sameDeclared = (a: DeclaredState, b: DeclaredState) =>
  FLAGS.every((f) => a[f] === b[f]) &&
  a.later?.at === b.later?.at &&
  a.later?.note === b.later?.note &&
  a.label === b.label &&
  a.task === b.task &&
  a.role === b.role &&
  a.heartbeat === b.heartbeat &&
  sameMetadata(a.metadata, b.metadata) &&
  a.labelHistory.length === b.labelHistory.length &&
  a.labelHistory.every((e, i) => e.at === b.labelHistory[i]!.at && e.label === b.labelHistory[i]!.label);

async function readLabelHistory(dir: string): Promise<LabelChange[]> {
  let text: string;
  try {
    text = await Bun.file(join(dir, LABEL_HISTORY_FILE)).text();
  } catch (e) {
    // meta/ と同じ: 無いのは空、読めないのは止める (空にすると push が保存先の履歴を消す)
    if (errCode(e) === "ENOENT") return [];
    throw e;
  }
  const parsed = text.split("\n").flatMap((l) => {
    try {
      return l ? [JSON.parse(l)] : [];
    } catch {
      // 書きかけで切れた行 1 つで履歴全体を失わない
      return [];
    }
  });
  return cleanLabelHistory(parsed);
}

async function readMetadata(dir: string): Promise<Metadata> {
  let names: string[];
  try {
    names = await readdir(join(dir, META_DIR));
  } catch (e) {
    // 無いのは空。読めない (権限 / meta が通常ファイル) を空にすると、push が全 key を消した state.json を送る
    if (errCode(e) === "ENOENT") return {};
    throw e;
  }
  const out: [string, string][] = [];
  // readdir の順は fs 次第。status の表示と state.json の中身を machine 間で揃えるため key 順にする
  for (const k of names.filter(isMetaKey).sort()) {
    try {
      // 書くときに足した末尾の改行 1 つだけを外す。値は利用者のものなので空白は削らない (保存先との往復で変わらない)
      let value: string;
      try {
        value = utf8(await Bun.file(join(dir, META_DIR, k)).bytes());
      } catch (e) {
        // UTF-8 でない値は「無い」(label / task / role と同じ。#191)
        if (e instanceof TypeError) continue;
        throw e;
      }
      out.push([k, value.replace(/\n$/, "")]);
    } catch (e) {
      // ディレクトリは key ではない。ENOENT (readdir の後に消えた / 先の無い symlink) は値を持たない
      // ものとして数えない (先の無い symlink は push で保存先からも消える。そう決めている)。
      // それ以外 (ELOOP / EACCES 等) は空にせず止める (上と同じ理由)
      if (errCode(e) !== "EISDIR" && errCode(e) !== "ENOENT") throw e;
    }
  }
  return Object.fromEntries(out);
}

/** UTF-8 として読めなければ TypeError (置換文字にしない) */
const utf8 = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(b);

const errCode = (e: unknown) => (e && typeof e === "object" && "code" in e ? (e as { code: unknown }).code : undefined);

export async function readDeclared(sessionId: string, home = claudeHome()): Promise<DeclaredState> {
  const dir = sessionDir(sessionId, home);
  const flag = (f: Flag) => Bun.file(join(dir, FLAG_FILE[f])).exists();
  // UTF-8 として読めなければ「無い」(置換文字にしない)。ccx-agent (Go) の読みと揃える (#191。ケースは
  // testdata/text-cases.json と role-cases.json)
  const text = async (name: string) => {
    try {
      return utf8(await Bun.file(join(dir, name)).bytes()).trim();
    } catch {
      return "";
    }
  };
  const [archived, laterText, pinned, label, task, roleText, heartbeat, metadata, labelHistory] = await Promise.all([
    flag("archived"),
    text(LATER_FILE),
    flag("pinned"),
    text(TEXT_FILE.label),
    text(TEXT_FILE.task),
    text(TEXT_FILE.role),
    text(TEXT_FILE.heartbeat),
    readMetadata(dir),
    readLabelHistory(dir),
  ]);
  const [at, ...note] = laterText.split("\n");
  return { archived, later: asLater(at, note.join("\n")), pinned, label, task, role: asRole(roleText), heartbeat: asHeartbeat(heartbeat), metadata, labelHistory };
}

/**
 * 差分だけ書く。flag は空ファイルの有無、label / task / role / heartbeat は中身 (空文字なら消す)。
 * metadata は key ごとに、文字列ならその値で置き (空文字は値なし)、null なら消す。
 * label が今と変われば labels.jsonl に 1 行足す。labelHistory を渡したら (pull) 足さずに丸ごと置く。
 * 渡さなかった鍵は触らない。手元で何も変わらない patch (無い key の unset 等) でも
 * `.ccx-declared` は置く: 手元に無い印を保存先の古い写しが持っていることがあり、ここでの
 * クリアはそれを戻さないという宣言だから
 */
export async function writeDeclared(sessionId: string, patch: DeclaredPatch, home = claudeHome()): Promise<DeclaredState> {
  for (const k of Object.keys(patch.metadata ?? {})) if (!isMetaKey(k)) throw new Error(`invalid metadata key ${JSON.stringify(k)}`);

  // 読み手 (readDeclared) は trim した値を返す。ファイルにも履歴にも同じ値を書く: " a " を重ねて記録しない
  if (patch.label !== undefined) patch = { ...patch, label: patch.label.trim() };
  if (patch.role !== undefined) patch = { ...patch, role: patch.role.trim() };
  // trim の後に判定する: 読み手は trim した値を見るので、末尾の改行だけの "worker\n" は "worker" として通す
  if (patch.role !== undefined && !ROLE.test(patch.role)) throw new Error(`invalid role ${JSON.stringify(patch.role)}: ${ROLE_RULE}`);

  if (patch.later) assertNote(patch.later.note);

  const dir = sessionDir(sessionId, home);
  await mkdir(dir, { recursive: true });
  // 比べる相手は履歴の最後の 1 件で、ファイルではない。ファイルと比べると、label を書いた後・履歴に足す前に
  // 落ちた変更を次の同じ書き込みが「変わっていない」と読み、二度と記録しない。ccx を通さず書かれた名前
  // (claude-config#966 より前の hook が書いたもの) を ccx で書き直したときも記録される。履歴が空なら、空でない名前は記録する (空を空で消すのだけは記録しない)。
  // label と履歴だけを読む: 他 (meta/ 等) が壊れていても label の書き込みは止めない。履歴が読めなければ
  // 履歴には足さない (読めない履歴に続けて書かない。push は同じ読みで止まる)
  const before =
    patch.label !== undefined && patch.labelHistory === undefined
      ? {
          // readDeclared と同じ読み: UTF-8 でない名前は無い (置換文字入りの名前を履歴の種にしない。#191)
          label: await Bun.file(join(dir, TEXT_FILE.label)).bytes().then((b) => utf8(b).trim()).catch(() => ""),
          labelHistory: await readLabelHistory(dir).catch(() => null),
        }
      : undefined;
  // 最初の記録の前に、ccx を通さず付いていた名前 (claude-config#966 より前の hook が書いた label) を 1 件目として残す。時刻はそのファイルの mtime
  const seedAt =
    before?.labelHistory && before.label && before.labelHistory.length === 0 && before.label !== patch.label
      ? // 読んだ後に消えていれば (hook と競った) 種は置かない。時刻の無い名前は残さない
        await stat(join(dir, TEXT_FILE.label)).then((s) => s.mtime.toISOString(), () => undefined)
      : undefined;
  await Bun.write(join(dir, DECLARED_FILE), "");
  for (const f of FLAGS) {
    if (patch[f] === undefined) continue;
    const p = join(dir, FLAG_FILE[f]);
    if (patch[f]) await Bun.write(p, "");
    else await rm(p, { force: true });
  }
  if (patch.later !== undefined) {
    const p = join(dir, LATER_FILE);
    if (patch.later) await writeAtomic(p, `${patch.later.at}\n${patch.later.note.trim()}\n`);
    else await rm(p, { force: true });
  }
  for (const k of ["label", "task", "role", "heartbeat"] as const) {
    if (patch[k] === undefined) continue;
    const p = join(dir, TEXT_FILE[k]);
    if (patch[k]) await writeAtomic(p, `${patch[k]}\n`);
    else await rm(p, { force: true });
  }
  for (const [k, v] of Object.entries(patch.metadata ?? {})) {
    const p = join(dir, META_DIR, k);
    if (v === null) await rm(p, { force: true });
    else await writeAtomic(p, v ? `${v}\n` : "");
  }
  const historyPath = join(dir, LABEL_HISTORY_FILE);
  if (patch.labelHistory !== undefined) {
    const h = cleanLabelHistory(patch.labelHistory);
    if (h.length) {
      // 置き換えの途中を読んだ push が、短い履歴を保存先に書かない
      await writeAtomic(historyPath, h.map((e) => `${JSON.stringify(e)}\n`).join(""));
    } else await rm(historyPath, { force: true });
  } else if (
    before?.labelHistory &&
    (before.labelHistory.length ? before.labelHistory.at(-1)!.label !== patch.label : patch.label !== "" || before.label !== "")
  ) {
    const lines = [...(seedAt ? [{ at: seedAt, label: before.label }] : []), { at: new Date().toISOString(), label: patch.label! }];
    // 書きかけで切れた行 (改行で終わっていない) に続けて書くと、その行ごと読めなくなる。改行を補ってから足す
    const torn = !(await Bun.file(historyPath).text().catch(() => "")).match(/(^|\n)$/);
    await appendFile(historyPath, `${torn ? "\n" : ""}${lines.map((e) => `${JSON.stringify(e)}\n`).join("")}`);
  }
  return readDeclared(sessionId, home);
}

/** 8-4-4-4-12。Claude Code の session id はこの形 (小文字で書かれる) */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Devin CLI の id はそれ自体が完全な id で、別 session の prefix としては扱わない。2 語に限るのは、1 ホストの
 * 1,124 件 (2026-12) がすべて 2 語で、語を増やすほど打ち間違い (`fix-ci-now`) が id として通るため。
 * 長さの上限はファイル名に収めるため (apps/agent/internal/api/api.go が同じ規則を写している。変えるなら両方)
 */
export const DEVIN_SESSION_ID = /^(?!.{129})[a-z]+-[a-z]+$/i;
export const isSessionId = (id: string) => UUID.test(id) || DEVIN_SESSION_ID.test(id);

/** UUID の先頭になりうる形か (`deadbeef-cafe` は Devin の形にも当たる)。位置ごとに 16 進とハイフンを見る */
export const couldBeUuidPrefix = (q: string) =>
  q.length > 0 && q.length < 36 && [...q].every((c, i) => ([8, 13, 18, 23].includes(i) ? c === "-" : /[0-9a-f]/i.test(c)));

/**
 * この machine が、その session の宣言状態を持っているか。宣言を 1 度でも書いた (全部
 * 外した後も含む) か、印が 1 つでもある (label は ccx を通さず書かれていることがある: claude-config#966 より前の hook) とき。
 * 持っているなら、保存先の写しで上書きも補完もしない
 */
export async function holdsDeclared(sessionId: string, home = claudeHome()): Promise<boolean> {
  if (await Bun.file(join(sessionDir(sessionId, home), DECLARED_FILE)).exists()) return true;
  return !isEmptyDeclared(await readDeclared(sessionId, home));
}

/**
 * 印が 1 つでも立っている session の UUID (transcript の有無は問わない。Devin の id は先頭一致の候補にならないので数えない)。ディレクトリが
 * あるだけでは数えない: 印を外した後や、Claude Code 自身が置くファイル (label の履歴
 * 等) で空のディレクトリが残るため。印が読めない session も含める (prefix 解決の候補として)
 */
export async function markedSessionIds(home = claudeHome()): Promise<string[]> {
  let names: string[];
  try {
    // 先頭一致の候補を集めるためのもので、Devin の id は候補にならない (resolveSessionId)
    names = (await readdir(join(home, "sessions"))).filter((n) => UUID.test(n));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const id of names) {
    try {
      if (!isEmptyDeclared(await readDeclared(id, home))) out.push(id);
    } catch (e) {
      // 1 session の読めない印で他の解決を止めない。ただし候補からは外さない: 外すと曖昧な prefix が
      // 一意に見えて、別の session に書く
      console.error(`(${id}: declared state could not be read — fix ${sessionDir(id, home)}: ${e instanceof Error ? e.message : String(e)})`);
      out.push(id);
    }
  }
  return out;
}

/**
 * 完全な id (UUID か Devin の id) はそのまま。先頭一致は known の UUID の中で一意なときだけ通す。
 * 曖昧なら止まる (別の session に印を付けない)。devin: false なら Devin の id を受けず、その形も UUID の先頭として解く
 */
export function resolveSessionId(idOrPrefix: string, known: Iterable<string>, { devin = true } = {}): string {
  // Claude Code の id は小文字。大文字で受けても同じ session を指す (Linux では別のディレクトリになる)
  const q = idOrPrefix.toLowerCase();
  const prefixOf = () => [...new Set(known)].filter((id) => UUID.test(id) && id.startsWith(q)).sort();
  if (UUID.test(q)) return q;
  // devin: false は UUID しか扱わない呼び手 (resume) 用。Devin の形も UUID の先頭としてだけ読む
  if (devin && DEVIN_SESSION_ID.test(q)) {
    // 全部 a-f のハイフン入りの UUID の先頭は Devin の形にも当たる。手元の UUID に当たるなら黙ってどちらかに書かない
    const clash = prefixOf();
    if (clash.length) {
      throw new Error(
        `${idOrPrefix} is the prefix of ${clash.join(", ")} and also a Devin session id: give the full UUID (this Devin id cannot be named while that session is here)`,
      );
    }
    return q;
  }
  const hits = prefixOf();
  if (hits.length === 0) throw new NoLocalSession(idOrPrefix);
  if (hits.length > 1) throw new Error(`${idOrPrefix} matches ${hits.length} sessions: ${hits.join(", ")}`);
  return hits[0]!;
}

export class NoLocalSession extends Error {
  constructor(readonly prefix: string) {
    super(`no local session matches ${prefix}`);
    this.name = "NoLocalSession";
  }
}

