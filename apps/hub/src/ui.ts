// 止まった session を選んで元のマシンで開き直す人向けのページ (#261)。HTML 1 枚に
// style と script を入れる。script は UI_SCRIPT の 1 つだけで、server.ts がその hash を CSP に載せる。
// token は人が入力欄に入れ、この page には埋め込まない。
export const UI_SCRIPT = String.raw`(() => {
  "use strict";
  const TOKEN_KEY = "ccx-center-token";
  const WAIT_SECONDS = 40;
  const PAGE = 100;
  // what the center gives in one answer at most
  const MAX_LIMIT = 1000;
  const SEARCH_WAIT_MS = 250;
  const RECENT_LIMIT = 50;
  const PENDING_MS = 2000;
  const REFRESH_MS = 30000;
  // a mark waits for as long as its machine is away, so only a fresh one is worth watching closely
  const MARK_WATCH_MS = 60000;
  const MAX_MARKS = 1000;

  const $ = (id) => document.getElementById(id);
  const gate = $("gate");
  const app = $("app");
  const tokenIn = $("token-in");
  const gateMsg = $("gate-msg");
  const search = $("search");
  const listMsg = $("list-msg");
  const reqMsg = $("req-msg");
  const more = $("more");
  const rows = $("rows");
  const recent = $("recent");

  // one row object per stopped session, kept across reloads so a click or focus survives a redraw
  const rowsByKey = new Map();
  // a failed RequestResume shows on its row until that row's next Open
  const rowErr = new Map();
  const busy = new Set();
  let sessions = [];
  let requests = [];
  // the requests to mark a session as done (archived) or to take that back
  let marks = [];
  // how many rows the person asked for: PAGE, and PAGE more per press of "Show more"
  let want = PAGE;
  // labels seen so far, so that a request keeps its label when a search takes its session off the list
  const labels = new Map();

  // gen moves when the token changes or the gate comes back; a response from an older gen writes nothing
  let gen = 0;
  // one list read and one request read in flight at a time; an answer from an older gen is dropped
  let listGen = -1;
  let listAgain = false;
  let searchTimer = 0;
  let reqGen = -1;
  let reqAgain = false;
  let reqTimer = 0;

  const token = () => localStorage.getItem(TOKEN_KEY) || "";
  const visible = () => !app.hidden && document.visibilityState === "visible";

  function rpc(path, body) {
    const t = token();
    return fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(t ? { authorization: "Bearer " + t } : {}) },
      body: JSON.stringify(body),
    })
      .then((res) =>
        res.text().then((text) => {
          if (!res.ok) throw { status: res.status, text };
          return text ? JSON.parse(text) : {};
        }),
      )
      .catch((e) => {
        throw e.status ? e : { status: 0, text: String(e) };
      });
  }

  const errText = (e) =>
    e.status ? "error: " + e.status + " " + e.text.slice(0, 200) : "error: " + e.text;

  const ago = (iso) => {
    const t = Date.parse((iso || "").replace(/\.\d+Z$/, "Z"));
    if (Number.isNaN(t)) return "-";
    const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (sec < 60) return sec + "s";
    if (sec < 3600) return Math.floor(sec / 60) + "m";
    if (sec < 86400) return Math.floor(sec / 3600) + "h";
    return Math.floor(sec / 86400) + "d";
  };

  // the center stores a requested id lowercased; a listed id is as ingested
  const rowKey = (k) => JSON.stringify([k.machine, k.user, (k.sessionId || "").toLowerCase()]);
  const msOf = (t) => (t ? Date.parse(t) : NaN);

  // the text for one request, and whether Open may be pressed for its session
  function statusOf(r) {
    if (r.finishedAt) {
      const detail = r.detail || "";
      if (r.outcome === "RESUME_OUTCOME_OPENED") return { text: "opened: " + detail, open: true };
      if (r.outcome === "RESUME_OUTCOME_FAILED") {
        // proto3 JSON leaves out a zero exit code
        const code = r.exitCode === undefined ? 0 : r.exitCode;
        return { text: "failed (exit " + code + "): " + detail, open: true };
      }
      return { text: "finished, outcome unknown: " + detail, open: true };
    }
    if (r.expired) {
      const text = r.claimedAt
        ? "expired: a ccx-agent took it but did not answer, so whether it opened is not known"
        : "expired: no ccx-agent took it, so it will not be opened";
      return { text, open: true };
    }
    if (r.claimedAt) return { text: "taken by the ccx-agent, opening...", open: false };
    return { text: "requested, waiting for the ccx-agent on " + r.key.machine, open: false };
  }

  // the text for one mark request, and whether Done may be pressed for its session
  function markStatusOf(m) {
    if (!m.finishedAt) {
      const what = m.off ? "undoing done" : "done";
      const text = m.claimedAt ? what + ": taken by the ccx-agent" : what + ": waiting for the ccx-agent on " + m.key.machine;
      return { text, done: Boolean(m.off) };
    }
    if (m.outcome === "MARK_OUTCOME_FAILED") return { text: (m.off ? "not undone: " : "not marked done: ") + (m.detail || ""), done: true };
    return { text: m.off ? "done was taken back" : "marked done", done: true };
  }

  function td(text, cls) {
    const e = document.createElement("td");
    e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }

  // one labelled line of the conversation. The CSS cuts it at two lines; the title holds all the center sent
  function talkLine(name) {
    const line = document.createElement("div");
    line.className = "line";
    const key = document.createElement("span");
    key.className = "key";
    key.textContent = name;
    const text = document.createElement("span");
    text.className = "text";
    line.append(key, text);
    return { line, text };
  }

  function setTalk(t, text) {
    t.line.hidden = !text;
    t.text.textContent = text;
    t.text.title = text;
  }

  // the ccx-agent counts only Claude Code processes as running, and only a Claude Code session can be opened
  function cannotOpen(agent, liveness, machine) {
    if (agent === "AGENT_KIND_CLAUDE_CODE") {
      // proto3 JSON leaves out LIVENESS_UNSPECIFIED
      return liveness ? "" : "the ccx-agent on " + machine + " has not reported for 5 minutes, so whether this is running is not known";
    }
    if (agent === "AGENT_KIND_DEVIN") return "ccx cannot tell whether a Devin session is running, and cannot open one yet";
    return "the id is not one of a known agent, so ccx cannot open this session";
  }

  function showGate(msg) {
    newGen();
    app.hidden = true;
    gate.hidden = false;
    gateMsg.textContent = msg;
    tokenIn.focus();
  }

  function showApp() {
    gate.hidden = true;
    gateMsg.textContent = "";
    app.hidden = false;
  }

  // 401 with a saved token: the center refused it. 401 without one: the center wants a token
  function unauthorized() {
    const msg = token() ? "the center refused the token" : "the center asks for a token";
    localStorage.removeItem(TOKEN_KEY);
    showGate(msg);
  }

  function newGen() {
    gen++;
    reqAgain = false;
    listAgain = false;
    clearTimeout(reqTimer);
    clearTimeout(searchTimer);
    want = PAGE;
    more.hidden = true;
    labels.clear();
    rowsByKey.clear();
    rowErr.clear();
    busy.clear();
    rows.textContent = "";
    sessions = [];
    requests = [];
    marks = [];
    recentById.clear();
    listMsg.textContent = "";
    reqMsg.textContent = "";
    render();
  }

  function makeRow(rk) {
    const row = { s: null, tr: document.createElement("tr") };
    row.btn = document.createElement("button");
    row.btn.type = "button";
    row.btn.textContent = "Open";
    row.btn.addEventListener("click", () => openSession(row.s));
    row.done = document.createElement("button");
    row.done.type = "button";
    row.done.textContent = "Done";
    row.done.title = "mark this session as archived on its machine, which takes it off this list";
    row.done.addEventListener("click", () => markSession(row.s.key, false));
    row.note = document.createElement("div");
    row.note.className = "state";
    const open = document.createElement("td");
    open.append(row.btn, row.done, row.note);
    row.name = document.createElement("div");
    row.name.className = "name";
    row.asked = talkLine("asked");
    row.answer = talkLine("last answer");
    row.facts = document.createElement("div");
    row.facts.className = "facts";
    row.label = td("", "talk");
    row.label.append(row.name, row.asked.line, row.answer.line, row.facts);
    row.task = td("", "wrap");
    row.cwd = td("", "wrap");
    row.machine = td("");
    row.user = td("");
    row.seen = td("");
    row.sid = td("");
    row.tr.append(open, row.label, row.task, row.cwd, row.machine, row.user, row.seen, row.sid);
    rowsByKey.set(rk, row);
    return row;
  }

  function fill(row, rk, s) {
    const st = s.state || {};
    // a request put before the session was last seen belongs to an earlier stop of it (the session
    // opened and ran since), so it no longer says anything about this row
    const current = (r) => rowKey(r.key) === rk && !(msOf(r.requestedAt) < msOf(s.lastSeen));
    const latest = requests.find(current);
    const status = latest ? statusOf(latest) : { text: "", open: true };
    const mark = marks.find(current);
    const marked = mark ? markStatusOf(mark) : { text: "", done: true };
    // what was asked for last is what the row speaks of. A mark that went through takes the row off the list,
    // so on a row that is still here it is the past (someone took it back since)
    const markFirst = mark && mark.outcome !== "MARK_OUTCOME_DONE" && !(latest && msOf(latest.requestedAt) > msOf(mark.requestedAt));
    const err = rowErr.get(rk) || "";
    const agent = s.key.agent === "AGENT_KIND_DEVIN" ? "Devin" : "";
    const refusal = cannotOpen(s.key.agent, s.liveness, s.key.machine);
    const note = err || (markFirst ? marked.text : refusal || status.text);
    const d = s.digest || {};
    row.s = s;
    row.note.textContent = note;
    row.note.hidden = !note;
    row.btn.disabled = refusal !== "" || busy.has(rk) || !status.open;
    row.done.disabled = busy.has(rk) || !marked.done;
    row.name.textContent = st.label || "-";
    setTalk(row.asked, d.firstPrompt || "");
    setTalk(row.answer, d.lastReply || "");
    // proto3 JSON leaves out a zero count
    const turns = d.turns || 0;
    row.facts.textContent = d.lastTalked
      ? [agent, turns + (turns === 1 ? " turn" : " turns"), "last talked " + ago(d.lastTalked) + " ago"].filter(Boolean).join(" · ")
      : [agent, "no conversation reached the center"].filter(Boolean).join(" · ");
    row.task.textContent = st.task || "";
    row.cwd.textContent = s.cwd || "";
    row.machine.textContent = s.key.machine;
    row.user.textContent = s.key.user;
    row.seen.textContent = ago(s.lastSeen);
    row.sid.textContent = s.key.sessionId.slice(0, 8);
    row.sid.title = s.key.sessionId;
  }

  // rows are reused by key, so a reload changes text and disabled state only; a row moves only when
  // the server's order changed
  function renderRows() {
    const keys = new Set(sessions.map((s) => rowKey(s.key)));
    for (const [rk, row] of rowsByKey) {
      if (!keys.has(rk)) {
        row.tr.remove();
        rowsByKey.delete(rk);
      }
    }
    sessions.forEach((s, i) => {
      const rk = rowKey(s.key);
      const row = rowsByKey.get(rk) || makeRow(rk);
      fill(row, rk, s);
      if (rows.children[i] !== row.tr) rows.insertBefore(row.tr, rows.children[i] || null);
    });
  }

  // rows of "Recent requests" by request id, reused so that a redraw does not take a press of Undo away
  const recentById = new Map();

  function makeRecent(id) {
    const row = { r: null, tr: document.createElement("tr"), text: document.createElement("div"), cells: ["wrap", "", "", "", ""].map((c) => td("", c)) };
    row.undo = document.createElement("button");
    row.undo.type = "button";
    row.undo.textContent = "Undo";
    row.undo.addEventListener("click", () => markSession(row.r.key, true));
    const status = td("", "wrap");
    status.append(row.text, row.undo);
    row.tr.append(status, ...row.cells);
    recentById.set(id, row);
    return row;
  }

  function renderRecent() {
    const shown = [...requests, ...marks].sort((a, b) => msOf(b.requestedAt) - msOf(a.requestedAt)).slice(0, RECENT_LIMIT);
    const ids = new Set(shown.map((r) => r.id));
    for (const id of recentById.keys()) if (!ids.has(id)) recentById.delete(id);
    const trs = shown.map((r) => {
      const rk = rowKey(r.key);
      const row = recentById.get(r.id) || makeRecent(r.id);
      const isMark = marks.includes(r);
      row.r = r;
      row.text.textContent = isMark ? markStatusOf(r).text : statusOf(r).text;
      // what ccx printed there, e.g. that the center did not hear of the mark
      row.text.title = isMark ? r.detail || "" : "";
      // only the newest mark of a session can be taken back: one that is set or waits to be, or one whose
      // Undo failed, since that session is still marked and so on no other list
      row.undo.hidden = !isMark || Boolean(r.off) !== (r.outcome === "MARK_OUTCOME_FAILED") || marks.find((m) => rowKey(m.key) === rk) !== r;
      row.undo.disabled = busy.has(rk);
      const [label, machine, user, sid, at] = row.cells;
      label.textContent = labels.get(rk) || "-";
      machine.textContent = r.key.machine;
      user.textContent = r.key.user;
      sid.textContent = r.key.sessionId.slice(0, 8);
      sid.title = r.key.sessionId;
      at.textContent = ago(r.requestedAt);
      return row.tr;
    });
    if (!trs.length) {
      const none = td("no requests yet");
      none.colSpan = 6;
      const tr = document.createElement("tr");
      tr.append(none);
      trs.push(tr);
    }
    trs.forEach((tr, i) => {
      if (recent.children[i] !== tr) recent.insertBefore(tr, recent.children[i] || null);
    });
    while (recent.children.length > trs.length) recent.children[trs.length].remove();
  }

  function render() {
    renderRows();
    renderRecent();
  }

  // the newest count rows that match, over as many answers as that takes. Stops early once current() is
  // false, since load() drops what was read then
  async function readList(query, count, current) {
    const out = [];
    let pageToken = "";
    for (;;) {
      const limit = Math.min(MAX_LIMIT, count - out.length);
      const data = await rpc("/ccx.v1.FleetService/ListSessions", { stoppedOnly: true, includeUnknown: true, query, limit, pageToken });
      out.push(...(data.sessions || []));
      pageToken = data.nextPageToken || "";
      if (!pageToken || out.length >= count || !current()) return { sessions: out, total: data.totalSize || 0, more: pageToken !== "" };
    }
  }

  async function load() {
    if (app.hidden) return;
    if (listGen === gen) {
      listAgain = true;
      return;
    }
    const g = gen;
    const query = search.value.trim();
    const count = want;
    listGen = g;
    // the first list can take a while; an empty table alone reads as broken
    if (!sessions.length) {
      listMsg.className = "msg";
      listMsg.textContent = "loading...";
    }
    try {
      const data = await readList(query, count, () => g === gen && query === search.value.trim());
      if (g !== gen) return;
      // the search changed while this one was read: its rows are not what the box says any more
      if (query !== search.value.trim()) {
        listAgain = true;
        return;
      }
      sessions = data.sessions;
      for (const s of sessions) labels.set(rowKey(s.key), (s.state && s.state.label) || "");
      more.hidden = !data.more;
      listMsg.className = "msg";
      if (sessions.length) listMsg.textContent = sessions.length < data.total ? sessions.length + " of " + data.total + " sessions" : data.total === 1 ? "1 session" : data.total + " sessions";
      else listMsg.textContent = query ? "no session matches" : "no stopped sessions";
      render();
    } catch (e) {
      if (g !== gen) return;
      if (e.status === 401) return unauthorized();
      listMsg.className = "msg err";
      listMsg.textContent = errText(e);
    } finally {
      if (listGen === g) listGen = -1;
      if (g === gen && listAgain) {
        listAgain = false;
        load();
      }
    }
  }

  function scheduleRequests() {
    clearTimeout(reqTimer);
    if (!visible()) return;
    const pending = requests.some((r) => !r.finishedAt && !r.expired) || marks.some((m) => !m.finishedAt && Date.now() - msOf(m.requestedAt) < MARK_WATCH_MS);
    reqTimer = setTimeout(() => {
      if (visible()) loadRequests();
    }, pending ? PENDING_MS : REFRESH_MS);
  }

  async function loadRequests() {
    if (app.hidden) return;
    if (reqGen === gen) {
      reqAgain = true;
      return;
    }
    const g = gen;
    reqGen = g;
    try {
      const [opens, asked] = await Promise.all([
        rpc("/ccx.v1.ResumeService/ListResumeRequests", { limit: RECENT_LIMIT }),
        rpc("/ccx.v1.MarkService/ListMarkRequests", { limit: MAX_MARKS }),
      ]);
      if (g !== gen) return;
      const waited = new Set(marks.filter((m) => !m.finishedAt).map((m) => m.id));
      requests = opens.requests || [];
      // the center lists the unfinished ones first; here the newest says how a session stands
      marks = (asked.requests || []).sort((a, b) => msOf(b.requestedAt) - msOf(a.requestedAt));
      reqMsg.textContent = "";
      render();
      // a mark that was just set, or taken back, changes which sessions are on the list
      if (marks.some((m) => m.finishedAt && waited.has(m.id))) load();
    } catch (e) {
      if (g !== gen) return;
      if (e.status === 401) return unauthorized();
      reqMsg.textContent = errText(e);
    } finally {
      if (reqGen === g) reqGen = -1;
      if (g === gen) {
        if (reqAgain) {
          reqAgain = false;
          loadRequests();
        } else {
          scheduleRequests();
        }
      }
    }
  }

  async function openSession(s) {
    const rk = rowKey(s.key);
    const g = gen;
    busy.add(rk);
    rowErr.delete(rk);
    render();
    try {
      const data = await rpc("/ccx.v1.ResumeService/RequestResume", { key: s.key, waitSeconds: WAIT_SECONDS });
      if (g !== gen) return;
      // show the request at once, so Open stays off until the next read of the list replaces it
      if (data.request) requests = [data.request, ...requests.filter((r) => r.id !== data.request.id)];
      loadRequests();
    } catch (e) {
      if (g !== gen) return;
      if (e.status === 401) return unauthorized();
      rowErr.set(rk, errText(e));
    } finally {
      if (g === gen) {
        busy.delete(rk);
        render();
      }
    }
  }

  async function markSession(key, off) {
    const rk = rowKey(key);
    const g = gen;
    busy.add(rk);
    rowErr.delete(rk);
    render();
    try {
      const data = await rpc("/ccx.v1.MarkService/RequestMark", { key, mark: "SESSION_MARK_ARCHIVED", off });
      if (g !== gen) return;
      if (data.request) marks = [data.request, ...marks.filter((m) => m.id !== data.request.id)];
      loadRequests();
    } catch (e) {
      if (g !== gen) return;
      if (e.status === 401) return unauthorized();
      rowErr.set(rk, errText(e));
      // the session of an Undo is usually not on the list, so its error has no row to show on
      if (off) reqMsg.textContent = errText(e);
    } finally {
      if (g === gen) {
        busy.delete(rk);
        render();
      }
    }
  }

  function saveToken() {
    const t = tokenIn.value.trim();
    if (!t) return;
    newGen();
    localStorage.setItem(TOKEN_KEY, t);
    tokenIn.value = "";
    showApp();
    load();
    loadRequests();
  }

  $("save-token").addEventListener("click", saveToken);
  tokenIn.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveToken();
  });
  $("refresh").addEventListener("click", () => {
    load();
    loadRequests();
  });
  $("forget").addEventListener("click", () => {
    localStorage.removeItem(TOKEN_KEY);
    newGen();
    // a center without a token answers without one; the gate is only for a center that asks
    showApp();
    load();
    loadRequests();
  });
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      want = PAGE;
      load();
    }, SEARCH_WAIT_MS);
  });
  more.addEventListener("click", () => {
    want += PAGE;
    load();
  });
  document.addEventListener("visibilitychange", () => {
    if (visible()) {
      load();
      loadRequests();
    }
  });
  setInterval(() => {
    if (visible()) load();
  }, REFRESH_MS);

  // without a saved token the first list goes out with no Authorization; the gate appears only on 401
  showApp();
  load();
  loadRequests();
})();`
  // the browser hashes the script with its line breaks as LF; a CRLF checkout would otherwise
  // hash differently and the page would stop running with no error shown
  .replace(/\r\n?/g, "\n");

export const UI_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ccx sessions</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1d1f21;
  --muted: #5f6672;
  --line: #d0d7de;
  --accent: #0b57d0;
  --bad: #b42318;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #16181c;
    --fg: #e6e8eb;
    --muted: #9aa3ad;
    --line: #2f353d;
    --accent: #7aa7ff;
    --bad: #ff8a80;
  }
}
:root[data-theme="dark"] {
  --bg: #16181c;
  --fg: #e6e8eb;
  --muted: #9aa3ad;
  --line: #2f353d;
  --accent: #7aa7ff;
  --bad: #ff8a80;
}
[hidden] { display: none !important; }
body {
  margin: 0;
  padding: 16px;
  background: var(--bg);
  color: var(--fg);
  font: 14px/1.5 system-ui, sans-serif;
}
h1 { font-size: 18px; margin: 0 0 12px; }
h2 { font-size: 15px; margin: 18px 0 6px; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
input {
  font: inherit;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: var(--bg);
  color: var(--fg);
  min-width: 0;
}
input[type="search"] { flex: 1 1 14rem; max-width: 100%; }
button {
  font: inherit;
  padding: 5px 10px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
}
button.primary { border-color: var(--accent); color: var(--accent); }
button:disabled { opacity: 0.5; cursor: default; }
td button + button { margin-left: 6px; }
.scroll + .bar { margin-top: 8px; }
.msg { margin: 8px 0; color: var(--muted); }
.msg.err { color: var(--bad); }
.scroll {
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 6px;
}
table { border-collapse: collapse; width: max-content; min-width: 100%; }
th, td {
  text-align: left;
  vertical-align: top;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
th { color: var(--muted); font-weight: 600; }
td.wrap { white-space: normal; overflow-wrap: anywhere; max-width: 28rem; }
td.talk { white-space: normal; overflow-wrap: anywhere; min-width: 22rem; max-width: 40rem; }
.name { font-weight: 600; }
.line { display: flex; gap: 8px; margin-top: 2px; }
.key { flex: 0 0 5.5rem; color: var(--muted); font-size: 12px; line-height: 21px; }
.text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; min-width: 0; }
.facts { margin-top: 2px; font-size: 12px; color: var(--muted); }
.state { margin-top: 4px; font-size: 12px; color: var(--muted); white-space: normal; overflow-wrap: anywhere; max-width: 22rem; }
</style>
</head>
<body>
<h1>ccx: stopped sessions</h1>

<section id="gate" hidden>
  <p class="msg">Enter the center token (CCX_CENTER_TOKEN). It is kept in this browser only.</p>
  <div class="bar">
    <input id="token-in" type="password" autocomplete="off" aria-label="center token">
    <button id="save-token" class="primary" type="button">Save token</button>
  </div>
  <p id="gate-msg" class="msg err"></p>
</section>

<section id="app" hidden>
  <div class="bar">
    <input id="search" type="search" maxlength="200" placeholder="search all: label, asked, last answer, task, cwd, machine, user or session id" aria-label="search">
    <button id="refresh" type="button">Refresh</button>
    <button id="forget" type="button">Forget token</button>
  </div>

  <h2>Recent requests</h2>
  <p id="req-msg" class="msg err"></p>
  <div class="scroll">
    <table>
      <thead>
        <tr>
          <th>status</th>
          <th>label</th>
          <th>machine</th>
          <th>user</th>
          <th>session</th>
          <th>requested</th>
        </tr>
      </thead>
      <tbody id="recent"></tbody>
    </table>
  </div>

  <h2>Stopped sessions</h2>
  <p id="list-msg" class="msg"></p>
  <div class="scroll">
    <table>
      <thead>
        <tr>
          <th>actions</th>
          <th>session</th>
          <th>task</th>
          <th>cwd</th>
          <th>machine</th>
          <th>user</th>
          <th>last seen</th>
          <th>id</th>
        </tr>
      </thead>
      <tbody id="rows"></tbody>
    </table>
  </div>
  <div class="bar"><button id="more" type="button" hidden>Show more</button></div>
</section>

<script>${UI_SCRIPT}</script>
</body>
</html>
`;
