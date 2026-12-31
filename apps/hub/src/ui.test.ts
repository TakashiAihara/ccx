import { afterEach, beforeEach, expect, test } from "bun:test";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb, type Db } from "./db/open.ts";
import { ObjectStore } from "./objects.ts";
import { createApp } from "./server.ts";

// ページを token 無しで返すこと、ページ以外は今までどおり token が要ること、CSP がページの script 1 つだけを許すこと。
// 画面の動きは apps/hub/ui/app.test.tsx が見る
const TOKEN = "ui-test-token-0123456789";
let server: ReturnType<typeof Bun.serve>;
let db: Db;
let objectsDir: string;
let base: string;

beforeEach(async () => {
  db = openDb(":memory:");
  objectsDir = await mkdtemp(join(tmpdir(), "ccx-ui-objects-"));
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, new ObjectStore(objectsDir), { token: TOKEN }).fetch });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  void server.stop(true);
  db.$client.close();
  await rm(objectsDir, { recursive: true, force: true });
});

const rpc = (path: string, body: unknown, token?: string) =>
  fetch(`${base}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

test("GET /ui returns the page without a token", async () => {
  const res = await fetch(`${base}/ui`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(await res.text()).toStartWith("<!doctype html>");
});

// ページの中の script は 1 つだけ。テストはそれを取り出して、構文と CSP のハッシュを確かめる
async function pageScript() {
  const html = await (await fetch(`${base}/ui`)).text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  expect(scripts).toHaveLength(1);
  return { html, script: scripts[0]! };
}

function directives(csp: string) {
  return Object.fromEntries(
    csp
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map(([name, ...values]) => [name!, values]),
  );
}

test("the page's script parses", async () => {
  const { script } = await pageScript();
  expect(() => new Function(script)).not.toThrow();
});

test("the page may talk only to the center itself, and runs only its own script", async () => {
  const csp = (await fetch(`${base}/ui`)).headers.get("content-security-policy") ?? "";
  const d = directives(csp);
  expect(d["default-src"]).toEqual(["'none'"]);
  expect(d["connect-src"]).toEqual(["'self'"]);
  // 'unsafe-inline' ではなく、この 1 つの script のハッシュだけを許す
  const { script } = await pageScript();
  const hash = new Bun.CryptoHasher("sha256").update(script).digest("base64");
  expect(d["script-src"]).toEqual([`'sha256-${hash}'`]);
});

test("only GET and HEAD of /ui itself skip the token", async () => {
  expect((await fetch(`${base}/ui`, { method: "HEAD" })).status).toBe(200);
  expect((await fetch(`${base}/ui`, { method: "POST" })).status).toBe(401);
  expect((await fetch(`${base}/ui/x`)).status).toBe(401);
  expect((await rpc("ccx.v1.FleetService/ListSessions", { stoppedOnly: true })).status).toBe(401);
});

test("the bundle holds nothing that would end its script early", async () => {
  // pageScript() reads up to the first </script>, so a stray one inside would leave a script that does not parse
  const { html, script } = await pageScript();
  expect(html.match(/<\/script/gi)).toHaveLength(1);
  // compared as a flag, since a failure would print the whole bundle
  expect(script.includes("<!--")).toBe(false);
  expect(script.length).toBeGreaterThan(100_000);
});
