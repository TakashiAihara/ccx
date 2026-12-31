import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";
import { callUnaryMethod, createConnectQueryKey, useMutation, useQuery, useTransport } from "@connectrpc/connect-query";
import { createConnectTransport } from "@connectrpc/connect-web";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { useMutation as useMutationOf, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { FleetService, type Session, type SessionKey } from "@ccx/proto/ccx/v1/fleet_pb.ts";
import { MarkService, type RequestMarkRequest } from "@ccx/proto/ccx/v1/mark_pb.ts";
import { ResumeService } from "@ccx/proto/ccx/v1/resume_pb.ts";

import { idOf, nameOf } from "./format.ts";
import { latestById, openPending, standingOf, type Latest, type MarkAction, type Standing } from "./requests.ts";

const TOKEN_KEY = "ccx-center-token";
/** 待っている依頼があるあいだと、それ以外の、読み直す間隔。前者はテストが縮める */
export const pace = { pendingMs: 2_000 };
export const REFRESH_MS = 30_000;
/** 印の依頼はマシンが戻るまで何日でも待つので、こまめに見るのは置いてすぐの間だけ */
const MARK_WATCH_MS = 60_000;
const WAIT_SECONDS = 40;

export const token = {
  get: () => localStorage.getItem(TOKEN_KEY) ?? "",
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

const withToken: Interceptor = (next) => (req) => {
  const t = token.get();
  if (t) req.header.set("authorization", `Bearer ${t}`);
  return next(req);
};
export const transport = () => createConnectTransport({ baseUrl: location.origin, interceptors: [withToken] });

export const isUnauthorized = (e: unknown): boolean => ConnectError.from(e).code === Code.Unauthenticated;
/** もう一度聞けば通るかもしれない失敗。center がはっきり断ったものは、聞き直さずすぐ見せる */
export const isTransient = (e: unknown): boolean => [Code.Unavailable, Code.Unknown, Code.Internal, Code.DeadlineExceeded].includes(ConnectError.from(e).code);
export const errorText = (e: unknown): string => ConnectError.from(e).message;

type Requests = { latest: Map<string, Latest>; error: string; setName: (id: string, name: string) => void };
const RequestsContext = createContext<Requests>({ latest: new Map(), error: "", setName: () => {} });
/** 画面に出た session の呼び名。一覧から消えた後も「さっきの操作」がその名で呼ぶ。行は読まないので、増えても描き直さない */
const NamesContext = createContext<ReadonlyMap<string, string>>(new Map());
export const useNames = () => useContext(NamesContext);
export const useRequests = (): Requests => useContext(RequestsContext);

const MARK_LIST = createConnectQueryKey({ schema: MarkService.method.listMarkRequests, cardinality: "finite" });
const OPEN_LIST = createConnectQueryKey({ schema: ResumeService.method.listResumeRequests, cardinality: "finite" });

/** session への依頼を読み続ける。依頼が終わったら、session の一覧と詳細も読み直す */
export function RequestsProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const opens = useQuery(ResumeService.method.listResumeRequests, { limit: 200 }, { refetchInterval: (q) => (q.state.data?.requests.some(openPending) ? pace.pendingMs : REFRESH_MS) });
  const marks = useQuery(
    MarkService.method.listMarkRequests,
    { limit: 1000 },
    {
      refetchInterval: (q) =>
        q.state.data?.requests.some((m) => !m.finishedAt && m.requestedAt && Date.now() - timestampMs(m.requestedAt) < MARK_WATCH_MS) ? pace.pendingMs : REFRESH_MS,
    },
  );
  const latest = useMemo(() => latestById(opens.data?.requests ?? [], marks.data?.requests ?? []), [opens.data, marks.data]);

  // 前に読んだときに終わっていなかったものを見る。待っている姿を一度も読まないうちに片付くこともある
  const over = useRef<Set<string>>(undefined);
  useEffect(() => {
    if (!opens.data || !marks.data) return;
    const before = over.current;
    over.current = new Set([...opens.data.requests, ...marks.data.requests].filter((r) => r.finishedAt).map((r) => r.id));
    if (before && !over.current.isSubsetOf(before)) void client.invalidateQueries({ queryKey: createConnectQueryKey({ schema: FleetService, cardinality: undefined }) });
  }, [client, opens.data, marks.data]);

  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const setName = useCallback((id: string, name: string) => setNames((old) => (old.get(id) === name ? old : new Map(old).set(id, name))), []);
  const failed = opens.error ?? marks.error;
  const value = useMemo(() => ({ latest, error: failed ? errorText(failed) : "", setName }), [latest, failed, setName]);
  return (
    <RequestsContext value={value}>
      <NamesContext value={names}>{children}</NamesContext>
    </RequestsContext>
  );
}

/** 印を頼む。依頼の一覧を読み直すまでを 1 つの操作にするので、その間にもう一度は押せない */
export function useMark() {
  const client = useQueryClient();
  const m = useMutation(MarkService.method.requestMark, { onSuccess: () => client.invalidateQueries({ queryKey: MARK_LIST }) });
  return {
    busy: m.isPending,
    reset: m.reset,
    error: m.error ? errorText(m.error) : "",
    mark: (key: RequestMarkRequest["key"], { mark, off, note }: MarkAction) => m.mutate({ key, mark, off, note }),
  };
}

const AT_ONCE = 6;

/** 同じ印をまとめて頼む。頼めなかったものがあっても残りは頼み、その分を返す */
export function useMarkMany() {
  const client = useQueryClient();
  const to = useTransport();
  return useMutationOf({
    mutationFn: async ({ keys, action: { mark, off } }: { keys: SessionKey[]; action: MarkAction }) => {
      const queue = [...keys];
      const failed: { key: SessionKey; why: string }[] = [];
      const work = async () => {
        for (let key = queue.shift(); key; key = queue.shift()) {
          try {
            if (off) {
              // 印を外す依頼は、別の印を付ける依頼には取って代わらない。未整理に戻すなら、終わっていないそれも外す。
              // 画面が持っている依頼の一覧は、別のタブや CLI が置いたものをまだ知らないことがあるので、いま読む
              const { machine, user, sessionId } = key;
              const { requests } = await callUnaryMethod(to, MarkService.method.listMarkRequests, { machine, user, sessionId });
              const set = requests.filter((m) => !m.finishedAt && !m.off && m.mark !== mark).map((m) => m.mark);
              for (const other of new Set(set)) await callUnaryMethod(to, MarkService.method.requestMark, { key, mark: other, off });
            }
            await callUnaryMethod(to, MarkService.method.requestMark, { key, mark, off });
          } catch (e) {
            // token が断られたなら残りも同じ。失敗として投げれば、token を聞く画面に替わる
            if (isUnauthorized(e)) {
              queue.length = 0;
              throw e;
            }
            failed.push({ key, why: errorText(e) });
          }
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
      await client.invalidateQueries({ queryKey: MARK_LIST });
      return failed;
    },
  });
}

export type Actions = Standing & { busy: boolean; open: () => void; mark: (a: MarkAction) => void };

export function useActions(s: Session): Actions {
  const client = useQueryClient();
  const { latest, setName } = useRequests();
  const id = idOf(s.key);
  const name = nameOf(s);
  useEffect(() => setName(id, name), [setName, id, name]);
  const standing = standingOf(s, latest.get(id));
  const marking = useMark();
  const opening = useMutation(ResumeService.method.requestResume, { onSuccess: () => client.invalidateQueries({ queryKey: OPEN_LIST }) });
  const busy = marking.busy || opening.isPending;
  const error = opening.error ? errorText(opening.error) : marking.error;
  return {
    ...standing,
    note: error || standing.note,
    canOpen: standing.canOpen && !busy,
    busy,
    // 行に出すのは最後に押したものの失敗だけ。前の失敗を残すと、いま頼んだことの具合を隠す
    open: () => {
      marking.reset();
      opening.mutate({ key: s.key, waitSeconds: WAIT_SECONDS });
    },
    mark: (a) => {
      opening.reset();
      marking.mark(s.key, a);
    },
  };
}
