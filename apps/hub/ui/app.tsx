import { TransportProvider } from "@connectrpc/connect-query";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { isTransient, isUnauthorized, RequestsProvider, token, transport, useMarkMany, useNames, useRequests } from "./center.tsx";
import { Detail } from "./detail.tsx";
import { idOf } from "./format.ts";
import { List, TABS, useCount, type Tab } from "./list.tsx";
import { recentOf, type MarkAction, type Recent } from "./requests.ts";
import { listHref, readRoute, sessionHref, type Route } from "./route.ts";

const SEARCH_WAIT_MS = 250;

function useRoute(): Route {
  const hash = useSyncExternalStore(
    (changed) => {
      addEventListener("hashchange", changed);
      return () => removeEventListener("hashchange", changed);
    },
    () => location.hash,
  );
  return readRoute(hash);
}

/** 経過時間の表示と「さっきの操作」を進める */
function useTick(ms: number): void {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** token を持たない center はそのまま答えるので、入力欄は 401 が来てから出す */
export function App() {
  const [refused, setRefused] = useState("");
  const [session, setSession] = useState(() => start(setRefused));
  if (refused)
    return (
      <Gate
        why={refused}
        save={(t) => {
          token.set(t);
          setRefused("");
          setSession(start(setRefused));
        }}
      />
    );
  return (
    <TransportProvider transport={session.transport}>
      <QueryClientProvider client={session.client}>
        <RequestsProvider>
          <Screen
            forget={() => {
              token.clear();
              setSession(start(setRefused));
            }}
          />
        </RequestsProvider>
      </QueryClientProvider>
    </TransportProvider>
  );
}

/** token ごとに作り直す。前の token で読んだものを、次の人に見せない */
function start(refuse: (why: string) => void) {
  const onError = (e: unknown) => {
    if (!isUnauthorized(e)) return;
    refuse(token.get() ? "この token は center に断られました" : "この center は token を求めています");
    token.clear();
    client.clear();
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: { queries: { retry: (n, e) => isTransient(e) && n < 2 } },
  });
  return { client, transport: transport() };
}

function Gate({ why, save }: { why: string; save: (t: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      className="gate"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) save(value.trim());
      }}
    >
      <h1>ccx</h1>
      <p className="bad">{why}</p>
      <label>
        center の token (CCX_CENTER_TOKEN)。このブラウザの中だけに置きます
        <input type="password" autoComplete="off" autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      <button type="submit" className="main">
        使う
      </button>
    </form>
  );
}

function Screen({ forget }: { forget: () => void }) {
  useTick(30_000);
  const route = useRoute();
  // 詳細を見ている間も、一覧は同じタブと検索のまま裏に残す。戻ったときに同じ所から続けられる
  const lastList = useRef({ tab: TABS[0].id as string, query: "" });
  if (route.at === "list") lastList.current = route;
  const { query } = lastList.current;
  const tab = TABS.find((t) => t.id === lastList.current.tab) ?? TABS[0];

  const onList = route.at === "list";
  const scroll = useRef(0);
  useEffect(() => {
    if (!onList) return;
    const keep = () => {
      scroll.current = scrollY;
    };
    addEventListener("scroll", keep, { passive: true });
    return () => removeEventListener("scroll", keep);
  }, [onList]);
  useLayoutEffect(() => {
    // 値を返さない。Chrome の scrollTo は Promise を返し、React はそれを片付けの関数として呼ぼうとする
    void scrollTo(0, onList ? scroll.current : 0);
  }, [onList]);

  return (
    <>
      <main hidden={!onList}>
        <header>
          <nav>
            {TABS.map((t) => (
              <TabLink key={t.id} tab={t} on={t === tab} query={query} />
            ))}
          </nav>
          <Search tab={tab} query={query} shown={onList} />
        </header>
        <RecentStrip />
        <List key={tab.id} tab={tab} query={query} />
        <footer>
          <button type="button" className="plain" onClick={forget}>
            token を忘れる
          </button>
        </footer>
      </main>
      {route.at === "session" && (
        <main>
          <Detail key={sessionHref(route.key)} session={route.key} back={{ href: listHref(tab.id, query), name: tab.name }} />
        </main>
      )}
    </>
  );
}

function TabLink({ tab, on, query }: { tab: Tab; on: boolean; query: string }) {
  const count = useCount(tab, query);
  return (
    <a href={listHref(tab.id, query)} aria-current={on ? "page" : undefined}>
      {tab.name} <span className="count">{count ?? ""}</span>
    </a>
  );
}

function Search({ tab, query, shown }: { tab: Tab; query: string; shown: boolean }) {
  const [value, setValue] = useState(query);
  // 戻る・進むで検索が変わったら、欄もそれに合わせる
  const [seen, setSeen] = useState(query);
  if (seen !== query) {
    setSeen(query);
    if (value.trim() !== query) setValue(query);
  }
  useEffect(() => {
    const next = value.trim();
    // 打ってすぐ詳細を開いたら、そこから一覧へ引き戻さない。続きは戻ったときに探す
    if (next === query || !shown) return;
    // 打つたびに履歴を増やすと、戻るボタンが 1 文字ずつになる
    const t = setTimeout(() => location.replace(listHref(tab.id, next)), SEARCH_WAIT_MS);
    return () => clearTimeout(t);
  }, [value, query, tab.id, shown]);
  return <input type="search" maxLength={200} aria-label="検索" placeholder="会話・呼び名・場所・マシンから探す" value={value} onChange={(e) => setValue(e.target.value)} />;
}

/** 印を付けた session は見ている一覧から消えるので、取り消す道をここに残す */
function RecentStrip() {
  const { latest, error } = useRequests();
  const recent = recentOf(latest, Date.now());
  const many = useMarkMany();
  // 一部だけ頼めたときは行の組み方が変わるので、頼めなかったことは行ではなくここで言う。まだ戻せるものだけ
  const failed = (many.data ?? []).filter((f) => recent.some((r) => r.undo && r.keys.some((k) => idOf(k) === idOf(f.key))));
  return (
    <>
      {error && <p className="bad">{error}</p>}
      {failed.length > 0 && (
        <p className="bad" role="status">
          {failed.length} 件は頼めませんでした: {failed[0]!.why}
        </p>
      )}
      {recent.length > 0 && (
        <ul className="recent" aria-label="さっきの操作">
          {recent.map((r) => (
            <RecentRow key={r.id} r={r} busy={many.isPending} undo={(action) => many.mutate({ keys: r.keys, action })} />
          ))}
        </ul>
      )}
    </>
  );
}

function RecentRow({ r, busy, undo }: { r: Recent; busy: boolean; undo: (a: MarkAction) => void }) {
  const names = useNames();
  const [key] = r.keys;
  const action = r.undo;
  return (
    <li>
      {r.keys.length > 1 ? <b>{r.keys.length} 件</b> : <a href={sessionHref(key)}>{names.get(idOf(key)) ?? `${key!.machine} の ${key!.sessionId.slice(0, 8)}`}</a>}
      <span>{r.note}</span>
      {action && (
        <button type="button" disabled={busy} onClick={() => undo(action)}>
          {r.keys.length > 1 ? "まとめて" : ""}
          {action.label}
        </button>
      )}
    </li>
  );
}
