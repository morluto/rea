import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const SAFARI = { name: "WebKit Web Inspector", version: "1.0" };
const TIMINGS = {
  blocked: 17.199632829942857,
  dns: 0.0001380012690788135,
  connect: 1.0003479401348159,
  ssl: -1,
  send: 0.37532542410190217,
  wait: 67.28496746291057,
  receive: 15.82748424516467,
};
const LIMITATION = "and reports a negative time in timings";

const decode = (
  timings: readonly object[],
  creator: object = SAFARI,
  sensitiveValues: readonly string[] = [],
) => {
  const { log } = historicalHar();
  const entries = timings.map((override) => ({
    ...log.entries[0]!,
    timings: { ...TIMINGS, ...override },
  }));
  const text = JSON.stringify({ log: { ...log, creator, entries } });
  return { entries, ...decodeHarCapture(text, sensitiveValues) };
};

it.each([
  { send: -0.41090562990575563 },
  { send: -1 },
  { wait: -0.25 },
  { receive: -3.5 },
  { blocked: -0.75 },
  { dns: -0.125 },
  { connect: -2 },
  { ssl: -0.5 },
  { send: -0.41, wait: -0.25, connect: -2 },
])("retains the Safari timings %o and says so once", (negative) => {
  const { entries, records } = decode([{}, negative]);
  expect(records.map(({ reported }) => reported)).toEqual(entries);
  expect(
    records.map(
      ({ limitations }) =>
        limitations.filter((text) => text.includes(LIMITATION)).length,
    ),
  ).toEqual([0, 1]);
});

it.each(["605.1.15", "1.0"])(
  "names the declared Safari version %s in the limitation",
  (version) => {
    const { records } = decode([{ send: -0.41 }], { ...SAFARI, version });
    expect(records[0]?.limitations.join(" ")).toContain(
      `declares WebKit Web Inspector ${version} ${LIMITATION}`,
    );
  },
);

it("keeps the -1 that HAR allows for optional timings without a limitation", () => {
  const { records } = decode([{ blocked: -1, dns: -1, connect: -1, ssl: -1 }]);
  expect(records[0]?.limitations.join(" ")).not.toContain(LIMITATION);
});

it.each([
  { creator: { ...SAFARI, version: "2.0" } },
  { creator: { name: "WebInspector", version: "537.36" } },
  { creator: { name: "Firefox", version: "146.0" } },
  { creator: { name: "fixture", version: "1.0" } },
])("refuses a negative send from $creator.name", ({ creator }) => {
  expect(() => decode([{ send: -0.41 }], creator)).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/timings/send" }),
  );
});

it.each([{ literal: '"-0.41"' }, { literal: "null" }, { literal: "-1e309" }])(
  "refuses the Safari send time $literal",
  ({ literal }) => {
    const { log } = historicalHar();
    const entry = { ...log.entries[0]!, timings: { ...TIMINGS, send: "SEND" } };
    const text = JSON.stringify({
      log: { ...log, creator: SAFARI, entries: [entry] },
    }).replace('"SEND"', literal);
    expect(() => decodeHarCapture(text, [])).toThrow(
      expect.objectContaining({ pointer: "/log/entries/0/timings/send" }),
    );
  },
);

it("still refuses a negative total time from Safari", () => {
  const { log } = historicalHar();
  const entries = [{ ...log.entries[0]!, time: -0.41 }];
  expect(() =>
    decodeHarCapture(
      JSON.stringify({ log: { ...log, creator: SAFARI, entries } }),
      [],
    ),
  ).toThrow(expect.objectContaining({ pointer: "/log/entries/0/time" }));
});

it("keeps an explicitly sensitive negative time out of the report", () => {
  const { records } = decode([{ send: -2.75 }], SAFARI, ["-2.75"]);
  expect(records[0]?.limitations.join(" ")).toContain(LIMITATION);
  expect(JSON.stringify(records)).not.toContain("2.75");
});
