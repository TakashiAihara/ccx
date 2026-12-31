import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { expect, test } from "bun:test";

import { EndingSchema } from "@ccx/proto/ccx/v1/fleet_pb.ts";

import { endingOf } from "./format.ts";

test("an ending that came without a reason is told from one that never came", () => {
  expect(endingOf(create(EndingSchema, { at: timestampFromMs(1) }))).toBe("閉じた (理由の記録なし)");
  expect(endingOf(undefined)).toBe("終わりの知らせが届いていない");
});
