import { useQuery } from "@connectrpc/connect-query";
import { useState } from "react";

import { FleetService, Liveness, SessionView, type GetSessionResponse, type Session, type Turn } from "@ccx/proto/ccx/v1/fleet_pb.ts";

import { errorText, REFRESH_MS, useActions } from "./center.tsx";
import { agentOf, ago, clock, endingOf, idOf, nameOf } from "./format.ts";
import { TABS } from "./list.tsx";
import { LATER } from "./requests.ts";

/** 最初に読む往復の数。「前の往復も読む」で center が 1 度に返す上限まで読む */
const FIRST_LIMIT = 100;
const MAX_LIMIT = 1000;
/** 長い会話で、はじめから開いておく末尾の往復の数 */
const TAIL = 4;

export function Detail({ session, back }: { session: { machine: string; user: string; sessionId: string }; back: { href: string; name: string } }) {
  const [asked, setAsked] = useState(false);
  const tail = useQuery(FleetService.method.getSession, { key: session, limit: FIRST_LIMIT }, { refetchInterval: REFRESH_MS });
  const whole = useQuery(FleetService.method.getSession, { key: session, limit: MAX_LIMIT }, { refetchInterval: REFRESH_MS, enabled: asked });
  // 長いほうが読めるまでは、読めなかったときも、末尾を見せておく
  const data = whole.data ?? tail.data;
  const error = whole.error ?? tail.error;
  const more = () => (asked ? void whole.refetch() : setAsked(true));
  return (
    <section>
      <p>
        <a href={back.href}>‹ 「{back.name}」に戻る</a>
      </p>
      {error && <p className="bad">{errorText(error)}</p>}
      {tail.isPending && <p className="quiet">読み込んでいます…</p>}
      {data?.session && <Body data={data} more={whole.data ? undefined : more} reading={whole.isFetching} />}
    </section>
  );
}

function Body({ data, more, reading }: { data: GetSessionResponse; more?: () => void; reading: boolean }) {
  const s = data.session!;
  const a = useActions(s);
  const now = Date.now();
  const running = s.view === SessionView.RUNNING;
  const state = (TABS.find((t) => t.view === s.view)?.name ?? "") + (s.liveness === Liveness.UNSPECIFIED ? " (動いているかは不明)" : "");
  const facts: [string, string][] = [
    ["状態", state],
    ...(running ? [] : ([["止まり方", endingOf(data.ending)]] as [string, string][])),
    ["次にやる", s.view === SessionView.LATER ? s.state!.laterNote : ""],
    ["最後の会話", s.digest?.lastTalked ? `${ago(s.digest.lastTalked, now)} (${clock(s.digest.lastTalked)})` : "届いていない"],
    ["マシン", `${s.key!.machine} (${s.key!.user})`],
    ["エージェント", agentOf(s.key)],
    ["場所", s.cwd],
    ["タスク", s.state?.task ?? ""],
    ["id", s.key!.sessionId],
  ];
  return (
    <>
      <h1 className="title">{nameOf(s)}</h1>
      <div className="detail">
        <div className="talk">
          {data.earlierTurns > 0 && (
            <p className="quiet">
              この前に {data.earlierTurns} 往復あります。
              {more ? (
                <button type="button" disabled={reading} onClick={more}>
                  前の往復も読む
                </button>
              ) : (
                `この画面で読めるのは、新しいほうから ${MAX_LIMIT} 往復までです。`
              )}
            </p>
          )}
          <Turns turns={data.turns} />
        </div>
        <aside>
          <dl>
            {facts
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
          </dl>
          {!running && (
            <div className="acts">
              <button type="button" className="main" disabled={!a.canOpen} onClick={a.open}>
                続きを開く
              </button>
              {a.marks
                .filter((m) => m !== LATER)
                .map((m) => (
                  <button key={m.label} type="button" disabled={a.busy} onClick={() => a.mark(m)}>
                    {m.label}
                  </button>
                ))}
            </div>
          )}
          {(s.view === SessionView.UNSORTED || s.view === SessionView.LATER) && !a.waiting && (
            <LaterForm key={idOf(s.key) + s.view} s={s} busy={a.busy} save={(note) => a.mark({ ...LATER, note })} />
          )}
          {!running && (a.note || s.view === SessionView.DONE) && (
            <p className="note" role="status">
              {a.note || "開くには、未整理に戻してください"}
            </p>
          )}
        </aside>
      </div>
    </>
  );
}

/** 閉じるときに言えなかった「続きは何か」を、1 行だけ残す。省いてもよい */
function LaterForm({ s, busy, save }: { s: Session; busy: boolean; save: (note: string) => void }) {
  const said = s.view === SessionView.LATER ? s.state!.laterNote : "";
  const [note, setNote] = useState(said);
  return (
    <form
      className="later"
      onSubmit={(e) => {
        e.preventDefault();
        save(note.trim());
      }}
    >
      <label>
        次にやること (省いてよい)
        <input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <button type="submit" disabled={busy || (s.view === SessionView.LATER && note.trim() === said)}>
        {s.view === SessionView.LATER ? "書き直す" : "あとで"}
      </button>
    </form>
  );
}

function Turns({ turns }: { turns: Turn[] }) {
  const [all, setAll] = useState(false);
  if (turns.length === 0) return <p className="quiet">このセッションの会話は center に届いていません</p>;
  // 思い出す手がかりは、何を頼んで始めたかと、どこで止まったか。間は畳む
  const hidden = all ? 0 : turns.length - 1 - TAIL;
  const shown = hidden > 1 ? [turns[0]!, ...turns.slice(-TAIL)] : turns;
  return (
    <ol className="turns">
      {shown.map((t, i) => (
        <li key={hidden > 1 && i > 0 ? i + hidden : i}>
          {hidden > 1 && i === 1 && (
            <button type="button" className="fold" onClick={() => setAll(true)}>
              途中の {hidden} 往復を開く
            </button>
          )}
          <Say who="頼んだこと" text={t.asked} at={clock(t.askedAt)} missing="頼んだことは center に届いていません" />
          <Say who="返答" text={t.answer} at={clock(t.answeredAt)} missing="返答は届いていません (答える前に止まったか、続けて次を頼んだ)" />
        </li>
      ))}
    </ol>
  );
}

const LONG_CHARS = 900;
const LONG_LINES = 16;

function Say({ who, text, at, missing }: { who: string; text: string; at: string; missing: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG_CHARS || text.split("\n").length > LONG_LINES;
  return (
    <div className={who === "返答" ? "say answer" : "say"}>
      <div className="quiet">
        {who} {at && <time>{at}</time>}
      </div>
      {text ? <div className={long && !open ? "body cut" : "body"}>{text}</div> : <div className="quiet">{missing}</div>}
      {long && (
        <button type="button" className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "畳む" : "全部見る"}
        </button>
      )}
    </div>
  );
}
