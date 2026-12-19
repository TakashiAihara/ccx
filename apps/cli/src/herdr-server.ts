/**
 * repodir ごとの herdr サーバー (#379)。herdr は 1 台のサーバーにすべての session を載せると、やり取りの多い短い session ばかりが
 * 前に出て、中長期の session が置き去りになる。そこでリポジトリごとにサーバーを分け、名前を `<owner>.<repo>` にする
 * (例: `TakashiAihara.ccx`)。herdr はサーバーを session と呼ぶが、ccx では session が agent の session を指すので server と呼ぶ。
 *
 * 名前の規則は herdr のもの (0.9.5、src/session.rs の validate_name): ASCII の英数字と `.` `_` `-` だけで 64 バイトまで、
 * `.` と `..` は不可。`/` が使えないので `.` でつなぐ。GitHub の owner 名には `.` が入らないので、最初の `.` で owner と repo に
 * 分け直せる (repo 名の `.` はそのまま残る: `TakashiAihara.foo.bar` は owner TakashiAihara、repo foo.bar)。
 */

import { relative, resolve, sep } from "node:path";

/** herdr がサーバー名として受け取るか */
export function validServer(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) && name !== "." && name !== "..";
}

/**
 * repodir (`<root>/<host>/<owner>/<repo>/<id>`、その下のディレクトリも含む) のサーバー名。repodir の外、owner に `.` が
 * あって分け直せない、herdr が受け取らない名前になる、のどれかなら undefined (サーバーを名指ししない)
 */
export function serverForRepodir(cwd: string, root: string): string | undefined {
  const rel = relative(resolve(root), resolve(cwd));
  if (!rel || rel.startsWith("..")) return undefined;
  const [host, owner, repo, id] = rel.split(sep);
  // .mirror など、repodir でないもの
  if (!host || !owner || !repo || !id || host.startsWith(".")) return undefined;
  if (owner.includes(".")) return undefined;
  const name = `${owner}.${repo}`;
  return validServer(name) ? name : undefined;
}

/** `herdr session list --json` (herdr 0.9.5) の、動いているサーバーの名前。読めなければ null */
export function runningServers(stdout: string): Set<string> | null {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return null;
  }
  const sessions = (v as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions)) return null;
  const names = new Set<string>();
  for (const s of sessions) {
    if (s && typeof s === "object" && (s as { running?: unknown }).running === true) {
      const name = (s as { name?: unknown }).name;
      if (typeof name === "string") names.add(name);
    }
  }
  return names;
}

/** herdr の引数の先頭にサーバーの名指しを置く。herdr は `--` より前ならどこの `--session` も読み、HERDR_SOCKET_PATH より優先する */
export const onServer = (server: string | undefined, args: string[]): string[] => (server ? ["--session", server, ...args] : args);
