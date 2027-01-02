/**
 * picker の契約。
 *
 * 守りたいのは 2 つ。
 *   - 選択の手がかりは initialTask であり、dir-id ではない (人間は id を読まない)
 *   - 選ばなかったときに repodir を返さない (`cd "$(ccx rd cd)"` で HOME に飛ばさないため)
 *
 * fzf は本物を呼ばず、PATH に差し込んだ偽物で挙動を固定する。fzf に何を渡し、その stdout を
 * どう解釈するかという境界そのものがテスト対象なので、ここを mock で潰すと何も検証できない。
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "node:path";

import type { RepodirInfo } from "@ccx/core";

import { candidateLine, openTty, pickByNumber, pickRepodir, resolveSelection } from "./pick.ts";

let bin: string;
let emptyBin: string;
let savedPath: string | undefined;

/** 引数で指定した振る舞いをする fzf を PATH の先頭に置く。 */
async function fakeFzf(script: string) {
  await writeFile(join(bin, "fzf"), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, "fzf"), 0o755);
}

beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "ccx-pick-bin-"));
  emptyBin = await mkdtemp(join(tmpdir(), "ccx-pick-nofzf-"));
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
});

function info(dirId: string, task: string | undefined, over: Partial<RepodirInfo> = {}): RepodirInfo {
  return {
    path: `/root/.ccx/github.com/o/r/${dirId}`,
    dirId,
    spec: { host: "github.com", owner: "o", repo: "r" },
    created: new Date(0),
    meta: task === undefined ? null : ({ initialTask: task } as RepodirInfo["meta"]),
    state: null,
    problems: [],
    git: { branch: "main", dirty: false, unpushed: 0, unpushedBranches: [], hasUpstream: true, stashes: 0 },
    session: { active: false, lastActivity: null, transcripts: 0, sessionIds: [] },
    processes: [],
    ...over,
  };
}

test("候補行は dir-id を先頭に持ち、initialTask を載せる", () => {
  const line = candidateLine(info("01AAA", "fix the flaky test"));
  const fields = line.split("\t");

  expect(fields[0]).toBe("01AAA");
  expect(fields[1]).toBe("o/r");
  expect(fields.at(-1)).toBe("fix the flaky test");
});

test("task が無い repodir も候補から落とさない", () => {
  expect(candidateLine(info("01AAA", undefined)).split("\t").at(-1)).toBe("-");
});

test("initialTask の改行・TAB は潰す。1 候補 = 1 行 / TAB 区切りが選択のプロトコルなので", () => {
  const line = candidateLine(info("01AAA", "fix the\nflaky\ttest\n\nin scan.ts"));

  expect(line.split("\n")).toHaveLength(1);
  expect(line.split("\t")).toHaveLength(5); // 列が増えていない
  expect(line.split("\t").at(-1)).toBe("fix the flaky test in scan.ts");
});

test("改行を含む task でも dir-id で引き当てられる (行が割れていない証拠)", () => {
  const infos = [info("01AAA", "a"), info("01BBB", "multi\nline\ttask")];
  const lines = infos.map(candidateLine).join("\n").split("\n");

  expect(lines).toHaveLength(2);
  expect(resolveSelection(infos, lines[1]!)?.dirId).toBe("01BBB");
});

test("壊れた ccx.json は隠さず候補行に出す。broken と分かる形で選べる", () => {
  const line = candidateLine(
    info("01AAA", undefined, {
      problems: [{ file: "ccx.json", kind: "unreadable", message: "unexpected token" }],
    }),
  );
  const fields = line.split("\t");

  expect(fields[3]).toContain("broken"); // flags
  expect(fields.at(-1)).toBe("!! unexpected token");
});

test("problems が複数あっても 1 行に畳む (ls と同じ summarizeProblems 表現)", () => {
  const line = candidateLine(
    info("01AAA", undefined, {
      problems: [
        { file: "ccx.json", kind: "unreadable", message: "unexpected token" },
        { file: "ccx.state", kind: "missing", message: "ccx.state is missing" },
      ],
    }),
  );

  expect(line.split("\n")).toHaveLength(1);
  expect(line.split("\t").at(-1)).toBe("!! unexpected token (+1 more)");
});

test("選択は表示テキストではなく dir-id で引き当てる", () => {
  const infos = [info("01AAA", "a"), info("01BBB", "b")];
  expect(resolveSelection(infos, candidateLine(infos[1]!))?.dirId).toBe("01BBB");
  expect(resolveSelection(infos, "01ZZZ\tо/r\tmain\t-\tx")).toBeNull();
});

test("候補が 1 つなら picker を出さずにそれを返す", async () => {
  await fakeFzf("exit 1"); // 呼ばれたら選べない = 呼んでいないことの証明になる
  const only = info("01AAA", "a");
  expect((await pickRepodir([only]))?.dirId).toBe("01AAA");
});

test("候補ゼロは選択ではなくエラー", async () => {
  await expect(pickRepodir([])).rejects.toThrow("no repodirs");
});

test("fzf が返した行の repodir を選ぶ", async () => {
  // 2 行目 (01BBB) を選んだ fzf を演じる
  await fakeFzf("sed -n 2p");
  const picked = await pickRepodir([info("01AAA", "a"), info("01BBB", "b")]);
  expect(picked?.dirId).toBe("01BBB");
});

test("ESC / Ctrl-C (exit 130) は null。repodir を返さない", async () => {
  await fakeFzf("exit 130");
  expect(await pickRepodir([info("01AAA", "a"), info("01BBB", "b")])).toBeNull();
});

test("fzf が何にもマッチせず終わった (exit 1) 場合も null", async () => {
  await fakeFzf("exit 1");
  expect(await pickRepodir([info("01AAA", "a"), info("01BBB", "b")])).toBeNull();
});

test("fzf 自身が壊れて死んだ (tty が無い等) のは握り潰さない", async () => {
  await fakeFzf("exit 2");
  await expect(pickRepodir([info("01AAA", "a"), info("01BBB", "b")])).rejects.toThrow(
    "fzf exited with 2",
  );
});

/** 番号選択の入出力を tty ではなくメモリに向ける。 */
function fakeTty(answer: string) {
  const written: string[] = [];
  return {
    tty: {
      write: (text: string) => void written.push(text),
      readLine: () => answer,
    },
    written,
  };
}

test("fzf が無ければ番号選択に降り、選ばれた repodir を返す", async () => {
  process.env.PATH = emptyBin; // fzf の無い PATH
  try {
    const { tty, written } = fakeTty("2");
    const picked = await pickRepodir([info("01AAA", "a"), info("01BBB", "fix the webhook")], tty);

    expect(picked?.dirId).toBe("01BBB");
    // 番号選択でも選択の手がかりは task であること
    expect(written.join("")).toContain("fix the webhook");
  } finally {
    process.env.PATH = `${bin}:${savedPath}`;
  }
});

test("番号選択で範囲外を打ったら repodir を返さずエラー", async () => {
  const { tty } = fakeTty("9");
  await expect(pickByNumber([info("01AAA", "a"), info("01BBB", "b")], tty)).rejects.toThrow(
    "not a choice",
  );
});

test("番号選択で空入力なら null (選ばなかった)", async () => {
  const { tty } = fakeTty("");
  expect(await pickByNumber([info("01AAA", "a"), info("01BBB", "b")], tty)).toBeNull();
});

test("openTty は 2 本目の open が失敗しても、1 本目の fd を宙に浮かせない", () => {
  const closed: number[] = [];
  let handed = 0;

  const flaky = () => {
    handed += 1;
    if (handed === 2) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
    return 7; // 1 本目だけ成功する
  };

  expect(() => openTty(flaky, (fd) => closed.push(fd))).toThrow("no fzf and no tty");
  expect(closed).toEqual([7]); // 開いた分は閉じている
});

test("制御端末が無ければ openTty は意図したエラーにする (生の ENXIO を漏らさない)", () => {
  const noTty = () => {
    throw Object.assign(new Error("ENXIO: no such device or address, open '/dev/tty'"), {
      code: "ENXIO",
    });
  };

  expect(() => openTty(noTty)).toThrow("no fzf and no tty: cannot pick a repodir interactively");
});

/**
 * 実 pty の下で番号選択を最後まで通し、プロセスが終わることを見る。
 *
 * これが無いと、ここは丸ごと穴になる。in-memory の tty double は destroy しなくても
 * プロセスを止めないし、端末なしの実プロセステストは失敗パスしか踏まない。「選べたのに
 * シェルが固まる」は成功パスでしか出ず、しかも README が案内している使い方そのもの
 * (fzf を入れていない人の `ccd`) なので、成功パスを実 pty で踏む必要がある。
 *
 * pty の master 側を握ったまま待つのが要点。`script` のように stdin が EOF で pty ごと
 * 畳まれると、掴みっぱなしの fd があっても子が道連れで終了してしまい、ハングが隠れる。
 */
test("実 pty で番号選択したあと、プロセスが速やかに終わる (tty を掴んだままにしない)", async () => {
  const python = Bun.which("python3");
  if (!python) return; // forkpty を持てない環境ではこの検証はできない

  const root = await mkdtemp(join(tmpdir(), "ccx-pty-root-"));
  for (const id of ["01KXDT8ZV5E008", "01KXDT9ZV5E009"]) {
    const rd = join(root, "github.com", "o", "r", id);
    await mkdir(rd, { recursive: true });
    await Bun.spawn(["git", "init", "--quiet", rd], { stdout: "ignore", stderr: "ignore" }).exited;
  }

  const driver = join(await mkdtemp(join(tmpdir(), "ccx-pty-drv-")), "drive.py");
  await writeFile(
    driver,
    [
      "import os, pty, sys, time, signal, select",
      "bun, cli, root, empty = sys.argv[1:5]",
      "pid, fd = os.forkpty()",
      "if pid == 0:",
      "    os.environ['PATH'] = empty",  // fzf の無い PATH
      "    os.environ['CCX_ROOT'] = root",
      "    os.execv(bun, [bun, 'run', cli, 'rd', 'cd'])",
      "out = b''",
      "def drain():",
      "    global out",
      "    while select.select([fd], [], [], 0)[0]:",
      "        try: chunk = os.read(fd, 4096)",
      "        except OSError: return",
      "        if not chunk: return",
      "        out += chunk",
      "time.sleep(1.5)",
      "os.write(fd, b'2\\n')",
      "deadline = time.time() + 10",
      "while time.time() < deadline:",
      "    drain()",
      "    p, s = os.waitpid(pid, os.WNOHANG)",
      "    if p:",
      "        drain()",
      "        print('EXITED', os.waitstatus_to_exitcode(s))",
      // 選んだ番号の行と、出力された path (stdout の最後の行)
      "        lines = out.decode(errors='replace').replace('\\r', '').splitlines()",
      "        print('MENU2', next((l for l in lines if l.strip().startswith('2)')), ''))",
      "        print('PICKED', next((l for l in reversed(lines) if l.startswith(root)), ''))",
      "        sys.exit(0)",
      "    time.sleep(0.2)",
      "os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)",
      "print('HUNG')",
      "sys.exit(1)",
    ].join("\n"),
  );

  const proc = Bun.spawn(
    [python, driver, Bun.which("bun") ?? process.execPath, join(import.meta.dir, "index.ts"), root, emptyBin],
    { stdout: "pipe", stderr: "ignore" },
  );
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

  // "EXITED" だけを見ると、選んだあとに CLI が異常終了しても通ってしまう。ハングしないことと
  // 正常に終わることは別の主張なので、終了コードまで固定する。
  const lines = out.trim().split("\n");
  expect(lines[0]).toBe("EXITED 0"); // HUNG なら /dev/tty を掴んだまま、EXITED 1 なら落ちている
  expect(code).toBe(0);
  // 打った番号 (2) の repodir、つまり新しい方が出力されている (候補は作成順。readLine が入力を
  // 無視して固定値を返す壊れ方を捕まえる)
  const picked = lines.find((l) => l.startsWith("PICKED "))!.slice(7);
  expect(picked.split("/").at(-1)).toBe("01KXDT9ZV5E009");
}, 30_000);

/**
 * fzf も端末も無い状態で本物の CLI を起動する。
 *
 * openTty の失敗は「stream を作った後に 'error' イベントで飛ぶ」形だと未処理例外になり、生の
 * ENXIO スタックが吐かれる。それを掴めるのはプロセス境界の外だけなので、ここだけは実プロセスを
 * 立てる。CI / cron / `ssh host cmd` / `docker exec` が踏む経路そのもの。
 */
test("端末も fzf も無い環境で、未処理例外ではなく意図したエラーで終わる", async () => {
  // setsid / bun は絶対パスで起動する。PATH を空にするのは fzf を消すためであって、
  // ランナー自身を消すためではない。
  const setsid = Bun.which("setsid");
  const bun = Bun.which("bun") ?? process.execPath;
  if (!setsid) return; // 制御端末を外せない環境ではこの検証はできない

  const root = await mkdtemp(join(tmpdir(), "ccx-notty-root-"));
  // picker まで到達させるには候補が 2 つ要る (1 つなら picker を出さずに返してしまう)
  for (const id of ["01KXDT8ZV5E008", "01KXDT8ZV5E009"]) {
    const rd = join(root, "github.com", "o", "r", id);
    await mkdir(rd, { recursive: true });
    await Bun.spawn(["git", "init", "--quiet", rd], { stdout: "ignore", stderr: "ignore" }).exited;
  }

  const cli = join(import.meta.dir, "index.ts");
  const proc = Bun.spawn([setsid, bun, "run", cli, "repodir", "cd"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      CCX_ROOT: root,
      PATH: emptyBin, // fzf の無い PATH (ランナーは絶対パスで起動している)
    },
  });

  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  expect(err).toContain("no fzf and no tty");
  expect(err).not.toContain("ENXIO"); // 生の syscall エラーを人間に見せない
  expect(out.trim()).toBe(""); // path を出さない = cd が起きない
  expect(code).not.toBe(0);
});
