import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const DEVTOOLS = { name: "WebInspector", version: "537.36" };
const LIMITATION =
  "declares Chromium DevTools (WebInspector 537.36) and reports null for onContentLoad or onLoad";

const capture = (
  pageTimings: readonly unknown[],
  creator: object = DEVTOOLS,
) => {
  const { log } = historicalHar();
  const pages = pageTimings.map((timings, index) => ({
    startedDateTime: log.entries[0]!.startedDateTime,
    id: `page_${String(index + 1)}`,
    title: "https://example.test/",
    pageTimings: timings,
  }));
  return { pages, text: JSON.stringify({ log: { ...log, creator, pages } }) };
};

it.each([
  { onContentLoad: 16.78, onLoad: null },
  { onContentLoad: null, onLoad: null },
  { onContentLoad: null, onLoad: 12.5 },
])("keeps the DevTools page timings %o and says so", (unfinished) => {
  const { pages, text } = capture([
    { onContentLoad: 12.1, onLoad: 12.3 },
    unfinished,
  ]);
  const decoded = decodeHarCapture(text, []);
  expect(decoded.container.reported).toHaveProperty("log.pages", pages);
  expect(decoded.total_records).toBe(1);
  expect(decoded.limitations).toEqual([expect.stringContaining(LIMITATION)]);
});

it("adds no page limitation when both events were recorded or are -1", () => {
  const { text } = capture([
    { onContentLoad: 12.1, onLoad: 12.3 },
    { onContentLoad: 1, onLoad: -1 },
    {},
  ]);
  expect(decodeHarCapture(text, []).limitations).toBeUndefined();
});

it.each([
  {
    name: "null from another producer",
    pageTimings: { onLoad: null },
    creator: { name: "WebInspector", version: "605.1.15" },
    pointer: "/log/pages/0/pageTimings/onLoad",
  },
  {
    name: "a negative time",
    pageTimings: { onContentLoad: -0.5, onLoad: null },
    creator: DEVTOOLS,
    pointer: "/log/pages/0/pageTimings/onContentLoad",
  },
  {
    name: "a time written as text",
    pageTimings: { onLoad: "null" },
    creator: DEVTOOLS,
    pointer: "/log/pages/0/pageTimings/onLoad",
  },
  {
    name: "null page timings",
    pageTimings: null,
    creator: DEVTOOLS,
    pointer: "/log/pages/0/pageTimings",
  },
])("refuses $name", ({ pageTimings, creator, pointer }) => {
  const { text } = capture([pageTimings], creator);
  expect(() => decodeHarCapture(text, [])).toThrow(
    expect.objectContaining({ pointer }),
  );
});
