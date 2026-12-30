import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const DEVTOOLS = { name: "WebInspector", version: "537.36" };
const TIMINGS = { blocked: -1, dns: -1, ssl: -1, connect: -1, send: 0 };

const decode = (
  timings: readonly (object | null)[],
  creator: object = DEVTOOLS,
  sensitiveValues: readonly string[] = [],
) => {
  const { log } = historicalHar();
  const entries = timings.map((override) => ({
    ...log.entries[0]!,
    timings: override && { ...TIMINGS, wait: 1, receive: 1, ...override },
  }));
  const text = JSON.stringify({ log: { ...log, creator, entries } });
  return { entries, ...decodeHarCapture(text, sensitiveValues) };
};
const LIMITATION =
  "declares Chromium DevTools (WebInspector 537.36) and reports a negative timings.wait, or a negative timings.blocked other than -1";

it.each([
  { wait: -9.302049873427531e-9 },
  { wait: -2.7 },
  { wait: -1 },
  { blocked: -0.865 },
  { blocked: -1350.25 },
  { wait: -2.7, blocked: -0.865 },
])("retains the DevTools timings %o and says so", (negative) => {
  const { entries, records } = decode([{}, { blocked: 1.5 }, negative]);
  expect(records.map(({ reported }) => reported)).toEqual(entries);
  expect(
    records.map(
      ({ limitations }) =>
        limitations.filter((text) => text.includes(LIMITATION)).length,
    ),
  ).toEqual([0, 0, 1]);
});

it.each([
  { field: "send", creator: DEVTOOLS },
  { field: "receive", creator: DEVTOOLS },
  { field: "dns", creator: DEVTOOLS },
  { field: "wait", creator: { name: "WebInspector", version: "605.1.15" } },
  { field: "blocked", creator: { name: "Firefox", version: "146.0" } },
])("refuses a negative $field from $creator.name", ({ field, creator }) => {
  expect(() => decode([{ [field]: -0.5 }], creator)).toThrow(
    expect.objectContaining({ pointer: `/log/entries/0/timings/${field}` }),
  );
});

it.each([
  { timings: { wait: "-1" }, pointer: "/log/entries/0/timings/wait" },
  { timings: null, pointer: "/log/entries/0/timings" },
])("refuses the malformed timings $timings", ({ timings, pointer }) => {
  expect(() => decode([timings])).toThrow(expect.objectContaining({ pointer }));
});

const timingCapture = (field: string, literal: string) => {
  const { log } = historicalHar();
  const entry = log.entries[0]!;
  const timings = { ...entry.timings, [field]: "timing-literal" };
  return JSON.stringify({
    log: { ...log, creator: DEVTOOLS, entries: [{ ...entry, timings }] },
  }).replace('"timing-literal"', literal);
};

it.each([
  { field: "wait", literal: "-1e309" },
  { field: "blocked", literal: "-1e309" },
  { field: "wait", literal: `-1${"0".repeat(309)}.5` },
  { field: "blocked", literal: `-1.${"0".repeat(309)}5e309` },
])(
  "refuses an overflowing negative $field timing (case %#)",
  ({ field, literal }) => {
    expect(() => decodeHarCapture(timingCapture(field, literal), [])).toThrow(
      expect.objectContaining({ pointer: `/log/entries/0/timings/${field}` }),
    );
  },
);

it.each([
  { literal: "-1e-400", adapted: true },
  { literal: "1e309", adapted: false },
])("retains the original wait time $literal", ({ literal, adapted }) => {
  const { records } = decodeHarCapture(timingCapture("wait", literal), []);
  expect(records[0]?.numeric_literals).toContainEqual({
    pointer: "/timings/wait",
    producer_type: "json-number",
    literal,
  });
  expect(
    records[0]?.limitations.some((text) => text.includes(LIMITATION)),
  ).toBe(adapted);
});

it("keeps an explicitly sensitive negative time out of the report", () => {
  const { records } = decode([{ wait: -2.75 }], DEVTOOLS, ["-2.75"]);
  expect(records[0]?.limitations.join(" ")).toContain(LIMITATION);
  expect(JSON.stringify(records)).not.toContain("2.75");
});

it("keeps an explicitly sensitive producer out of the limitation", () => {
  const { records } = decode([{ wait: -2.75 }], DEVTOOLS, ["537.36"]);
  expect(records[0]?.limitations.join(" ")).toContain(
    "declares a redacted producer and reports a negative timings.wait",
  );
  expect(JSON.stringify(records)).not.toContain("537.36");
});
