import { expect, test } from "bun:test";

import { listHref, readRoute } from "./route.ts";

test("a search is read back whole, also with a question mark in it", () => {
  for (const query of ["foo?bar", "a&b=c", "100% #1", "再開 しない?"]) expect(readRoute(listHref("unsorted", query))).toEqual({ at: "list", tab: "unsorted", query });
  // typed by hand, so not escaped
  expect(readRoute("#/unsorted?q=foo?bar")).toEqual({ at: "list", tab: "unsorted", query: "foo?bar" });
  expect(readRoute("#/done")).toEqual({ at: "list", tab: "done", query: "" });
});
