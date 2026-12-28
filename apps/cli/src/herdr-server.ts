/**
 * repodir ごとの herdr サーバー (#379)。herdr は 1 台のサーバーにすべての session を載せると、やり取りの多い短い session ばかりが
 * 前に出て、中長期の session が置き去りになる。そこでリポジトリごとにサーバーを分け、名前を `<owner>.<repo>` にする
 * (例: `TakashiAihara.ccx`)。herdr はサーバーを session と呼ぶが、ccx では session が agent の session を指すので server と呼ぶ。
 *
 * 名前の規則は herdr のもの (0.9.5、src/session.rs の validate_name): ASCII の英数字と `.` `_` `-` だけで 64 バイトまで、
 * `.` と `..` は不可。`/` が使えないので `.` でつなぐ。GitHub の owner 名には `.` が入らないので、最初の `.` で owner と repo に
 * 分け直せる (repo 名の `.` はそのまま残る: `TakashiAihara.foo.bar` は owner TakashiAihara、repo foo.bar)。
 */

import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { isDirId } from "@ccx/core";

/** herdr がサーバー名として受け取るか */
export function validServer(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) && name !== "." && name !== "..";
}

/**
 * repodir (`<root>/<host>/<owner>/<repo>/<id>`、その下のディレクトリも含む) のサーバー名。repodir の外、owner が入れ子
 * (GitLab の subgroup など、`<owner>` が `group/sub` になる) か `.` を含んで分け直せない、herdr が受け取らない名前に
 * なる、のどれかなら undefined (サーバーを名指ししない)
 */
export function serverForRepodir(cwd: string, root: string, isClone: (dir: string) => boolean = (dir) => existsSync(join(dir, ".git"))): string | undefined {
  // symlink を通った root や cwd でも同じ repodir に着くよう、実体のパスで比べる (無いパスは書かれたまま)
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  root = real(root);
  const rel = relative(root, real(cwd));
  if (!rel || rel.startsWith("..")) return undefined;
  const parts = rel.split(sep);
  // .mirror など、repodir でないもの
  if (!parts[0] || parts[0].startsWith(".")) return undefined;
  // repodir の境目は、dir-id の名前で .git を持つディレクトリ。owner が入れ子だと repo の位置がずれ、repo 名が dir-id の形の
  // こともあるので、パスの位置でも名前だけでもなく、そこが clone であることで決める
  const clones = parts.flatMap((p, i) => (i >= 3 && isDirId(p) && isClone(join(root, ...parts.slice(0, i + 1))) ? [i] : []));
  // 境目の候補が 2 つ以上 (repodir の中に、それを owner/repo とする別の repodir がある) なら、どちらか決めずに名指ししない
  if (clones.length !== 1) return undefined;
  const at = clones[0]!;
  const owner = parts.slice(1, at - 1);
  const repo = parts[at - 1]!;
  if (owner.length !== 1 || owner[0]!.includes(".")) return undefined;
  const name = `${owner[0]}.${repo}`;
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
