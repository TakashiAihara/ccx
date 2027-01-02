import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { expect, test } from "bun:test";

import { MarkOutcome, MarkRequestSchema, SessionMark } from "@ccx/proto/ccx/v1/mark_pb.ts";

import { latestById, recentOf } from "./requests.ts";

const NOW = 1_800_000_000_000;
let n = 0;
/** 付いた印を外そうとして、断られた session */
const notBack = (mark: SessionMark) => {
  const key = { machine: "m1", user: "dev", sessionId: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` };
  const at = (ago: number) => ({ requestedAt: timestampFromMs(NOW - ago), finishedAt: timestampFromMs(NOW - ago) });
  return [
    create(MarkRequestSchema, { id: `set${n}`, key, mark, outcome: MarkOutcome.DONE, ...at(2_000) }),
    create(MarkRequestSchema, { id: `off${n}`, key, mark, off: true, outcome: MarkOutcome.FAILED, detail: "no home", ...at(1_000 - n) }),
  ];
};

test("two marks that could not be taken back for the same reason keep their own way back", () => {
  const marks = [SessionMark.LATER, SessionMark.ARCHIVED].flatMap((m) => Array.from({ length: 4 }, () => notBack(m)).flat());
  const recent = recentOf(latestById([], marks), NOW);
  expect(recent.map((r) => [r.undo?.mark, r.keys.length])).toEqual([
    [SessionMark.ARCHIVED, 4],
    [SessionMark.LATER, 4],
  ]);
  const later = new Set(marks.filter((m) => m.mark === SessionMark.LATER).map((m) => m.key!.sessionId));
  expect(recent.map((r) => r.keys.every((k) => later.has(k.sessionId)))).toEqual([false, true]);
});
