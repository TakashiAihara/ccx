import { useInfiniteQuery, useQuery } from "@connectrpc/connect-query";
import { keepPreviousData } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { FleetService, SessionView, type Session } from "@ccx/proto/ccx/v1/fleet_pb.ts";

import { errorText, REFRESH_MS, useActions, useMarkMany } from "./center.tsx";
import { ago, agentOf, clock, idOf, nameOf, placeOf } from "./format.ts";
import { MARKS, type MarkAction } from "./requests.ts";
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

  // 選んだものは id で覚える。一覧から消えたものは忘れる: 後で戻ってきたときに、選んだ覚えのないまま次の操作に入らないように
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const chosen = sessions.filter((s) => picked.has(idOf(s.key)));
  if (chosen.length < picked.size) setPicked(new Set(chosen.map((s) => idOf(s.key))));
  const last = useRef("");
  const pick = (id: string, on: boolean, range: boolean) => {
    const ids = sessions.map((s) => idOf(s.key));
    const from = range ? ids.indexOf(last.current) : -1;
    const to = ids.indexOf(id);
    last.current = id;
    setPicked((old) => {
      const next = new Set(old);
      for (const i of from < 0 ? [id] : ids.slice(Math.min(from, to), Math.max(from, to) + 1)) on ? next.add(i) : next.delete(i);
      return next;
    });
  };
  const marks = MARKS[tab.view];
  const many = useMarkMany();
  const send = (action: MarkAction) => {
    const keys = chosen.map((s) => s.key!);
    many.mutate(
      { keys, action },
      {
        // 頼めたものだけを外す。頼めなかったものと、待っている間に選び直したものは、そのまま
        onSuccess: (failed) => {
          const asked = new Set(keys.map(idOf)).difference(new Set(failed.map((f) => idOf(f.key))));
          setPicked((old) => new Set(old).difference(asked));
        },
      },
    );
  };
  const failed = (many.data ?? []).filter((f) => picked.has(idOf(f.key)));
  return (
    <section aria-label={tab.name} className={q.isPlaceholderData ? "stale" : undefined}>
      {q.error && <p className="bad">{errorText(q.error)}</p>}
      {q.isPending && <p className="quiet">読み込んでいます…</p>}
      {q.data && sessions.length === 0 && <p className="quiet">{query ? "当たるセッションはありません" : tab.empty}</p>}
      {marks.length > 0 && sessions.length > 0 && (
        <div className={chosen.length > 0 ? "many on" : "many"}>
          <label>
            <input
              type="checkbox"
              checked={chosen.length === sessions.length}
              ref={(e) => {
                if (e) e.indeterminate = chosen.length > 0 && chosen.length < sessions.length;
              }}
              onChange={(e) => setPicked(new Set(e.target.checked ? sessions.map((s) => idOf(s.key)) : []))}
            />
            {chosen.length > 0 ? `${chosen.length} 件を選んでいます` : `見えている ${sessions.length} 件を選ぶ`}
          </label>
          {chosen.length > 0 && (
            <span className="acts">
              {marks.map((m) => (
                <button key={m.label} type="button" disabled={many.isPending} onClick={() => send(m)}>
                  まとめて{m.label}
                </button>
              ))}
            </span>
          )}
          {failed.length > 0 && (
            <p className="bad" role="status">
              {failed.length} 件は頼めませんでした: {failed[0]!.why}
            </p>
          )}
        </div>
      )}
      <ul className="rows">
        {sessions.map((s) => {
          const id = idOf(s.key);
          return <Row key={id} s={s} tab={tab} picked={picked.has(id)} pick={marks.length > 0 ? (on, range) => pick(id, on, range) : undefined} />;
        })}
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

type RowProps = { s: Session; tab: Tab; picked: boolean; pick?: (on: boolean, range: boolean) => void };

function Row({ s, tab, picked, pick }: RowProps) {
  const a = useActions(s);
  const now = Date.now();
  const d = s.digest;
  const when = d?.lastTalked ?? s.lastSeen;
  const later = tab.view === SessionView.LATER ? s.state : undefined;
  const facts = [later ? `${ago(later.laterAt, now)}に「あとで」` : "", d ? `${d.turns} 往復` : "", placeOf(s.cwd), s.state?.task].filter(Boolean);
  return (
    <li className={picked ? "row picked" : "row"}>
      <div className="head">
        {pick && (
          <input
            type="checkbox"
            aria-label={`${nameOf(s)} を選ぶ`}
            checked={picked}
            // Shift を押しながらなら、前に押した所からここまで
            onChange={(e) => pick(e.target.checked, (e.nativeEvent as MouseEvent).shiftKey === true)}
          />
        )}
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
