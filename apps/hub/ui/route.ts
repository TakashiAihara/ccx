type Key = { machine: string; user: string; sessionId: string };

/** 画面の場所は # の後ろに持つ。center の path は object API のものなので、/ui の下に増やさない */
export type Route = { at: "list"; tab: string; query: string } | { at: "session"; key: Key };

export function readRoute(hash: string): Route {
  const [, path = "", search = ""] = /^#?\/?([^?]*)\??(.*)$/s.exec(hash) ?? [];
  const [head = "", ...rest] = path.split("/");
  if (head === "session" && rest.length === 3) {
    const [machine, user, sessionId] = rest.map(decode);
    if (machine && user && sessionId) return { at: "session", key: { machine, user, sessionId } };
  }
  return { at: "list", tab: head, query: new URLSearchParams(search).get("q") ?? "" };
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return "";
  }
}

export const listHref = (tab: string, query: string): string => `#/${tab}${query ? `?${new URLSearchParams({ q: query })}` : ""}`;

export const sessionHref = (k: Key | undefined): string => (k ? `#/session/${[k.machine, k.user, k.sessionId].map(encodeURIComponent).join("/")}` : "#/");
