import { useInfiniteQuery, useQuery } from "@connectrpc/connect-query";
import { keepPreviousData } from "@tanstack/react-query";

import { FleetService, SessionView, type Session } from "@ccx/proto/ccx/v1/fleet_pb.ts";

import { errorText, REFRESH_MS, useActions } from "./center.tsx";
import { ago, agentOf, clock, idOf, nameOf, placeOf } from "./format.ts";
import { sessionHref } from "./route.ts";

const PAGE = 50;

export const TABS = [
  { id: "unsorted", name: "未整理", view: SessionView.UNSORTED, empty: "未整理のセッションはありません" },
  { id: "later", name: "あとで", view: SessionView.LATER, empty: "「あとで」に入れたセッションはありません" },
  { id: "running", name: "動作中", view: SessionView.RUNNING, empty: "動いているセッションはありません" },
  { id: "done", name: "終わり", view: SessionView.DONE, empty: "終わりにしたセッションはありません" },
] as const;
export type Tab = (typeof TABS)[number];

/** タブに出す件数。検索しているあいだは当たった数なので、どのタブにあるかが分かる */
export function useCount(tab: Tab, query: string): number | undefined {
  return useQuery(FleetService.method.listSessions, { view: tab.view, query, limit: 1 }, { refetchInterval: REFRESH_MS, placeholderData: keepPreviousData }).data?.totalSize;
}

export function List({ tab, query }: { tab: Tab; query: string }) {
  const q = useInfiniteQuery(
    FleetService.method.listSessions,
    { view: tab.view, query, limit: PAGE, pageToken: "" },
    { pageParamKey: "pageToken", getNextPageParam: (last) => last.nextPageToken || undefined, refetchInterval: REFRESH_MS, placeholderData: keepPreviousData },
  );
  // 読んでいる間に上へ動いた session は、2 つのページに載りうる
  const sessions = [...new Map((q.data?.pages ?? []).flatMap((p) => p.sessions).map((s) => [idOf(s.key), s] as const)).values()];
  const total = q.data?.pages.at(-1)?.totalSize ?? 0;
  return (
    <section aria-label={tab.name} className={q.isPlaceholderData ? "stale" : undefined}>
      {q.error && <p className="bad">{errorText(q.error)}</p>}
      {q.isPending && <p className="quiet">読み込んでいます…</p>}
      {q.data && sessions.length === 0 && <p className="quiet">{query ? "当たるセッションはありません" : tab.empty}</p>}
      <ul className="rows">
        {sessions.map((s) => (
          <Row key={idOf(s.key)} s={s} tab={tab} />
        ))}
      </ul>
      {q.hasNextPage && (
        <p className="more">
          <button type="button" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            さらに表示
          </button>
          <span className="quiet">
            {total} 件のうち {sessions.length} 件
          </span>
        </p>
      )}
    </section>
  );
}

function Row({ s, tab }: { s: Session; tab: Tab }) {
  const a = useActions(s);
  const now = Date.now();
  const d = s.digest;
  const when = d?.lastTalked ?? s.lastSeen;
  const later = tab.view === SessionView.LATER ? s.state : undefined;
  const facts = [later ? `${ago(later.laterAt, now)}に「あとで」` : "", d ? `${d.turns} 往復` : "", placeOf(s.cwd), s.state?.task].filter(Boolean);
  return (
    <li className="row">
      <div className="head">
        <a className="name" href={sessionHref(s.key)}>
          {nameOf(s)}
        </a>
        <span className="quiet" title={clock(when)}>
          {ago(when, now)} · {s.key?.machine} · {agentOf(s.key)}
        </span>
      </div>
      {later?.laterNote && <Line name="次にやる" text={later.laterNote} />}
      {s.state?.label && d?.firstPrompt && <Line name="頼んだこと" text={d.firstPrompt} />}
      {d?.lastReply && <Line name="最後の返答" text={d.lastReply} />}
      <div className="foot">
        <span className="quiet facts">{facts.join(" · ")}</span>
        {tab.id !== "running" && (
          <span className="acts">
            {tab.id !== "done" && (
              <button type="button" className="main" disabled={!a.canOpen} onClick={a.open}>
                続きを開く
              </button>
            )}
            {a.marks.map((m) => (
              <button key={m.label} type="button" disabled={a.busy} onClick={() => a.mark(m)}>
                {m.label}
              </button>
            ))}
          </span>
        )}
      </div>
      {tab.id !== "running" && a.note && (
        <p className="note" role="status">
          {a.note}
        </p>
      )}
    </li>
  );
}

function Line({ name, text }: { name: string; text: string }) {
  return (
    <div className="line">
      <span className="key">{name}</span>
      <span className="text" title={text}>
        {text}
      </span>
    </div>
  );
}
