import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const capture = (version = "1.64.1") => {
  const fixture = historicalHar();
  const entry = fixture.log.entries[0]!;
  return {
    log: {
      ...fixture.log,
      creator: { name: "Playwright", version },
      entries: [
        entry,
        {
          ...entry,
          response: {
            ...entry.response,
            status: -1,
            statusText: "",
            content: { size: -1, mimeType: "x-unknown" },
            bodySize: -1,
            _failureText: "net::ERR_EMPTY_RESPONSE",
          },
          timings: { send: -1, wait: -1, receive: -1 },
        },
      ],
    },
  };
};

it.each(["1.64.1", "1.65.1", "1.65.2", "1.66.0", "1.66.1"])(
  "retains failed Playwright %s requests before and after headers without inventing timings",
  (version) => {
    const fixture = capture(version);
    const failedBeforeHeaders = fixture.log.entries[1]!;
    const entries = [
      ...fixture.log.entries,
      {
        ...failedBeforeHeaders,
        response: {
          ...failedBeforeHeaders.response,
          status: 200,
          _failureText: "net::ERR_CONTENT_LENGTH_MISMATCH",
        },
        timings: { send: 0, wait: 1.25, receive: -1 },
      },
    ];
    const decoded = decodeHarCapture(
      JSON.stringify({ log: { ...fixture.log, entries } }),
      [],
    );
    expect(decoded.records.map(({ reported }) => reported)).toEqual(entries);
    expect(
      decoded.records.map(({ limitations }) =>
        limitations.some((line) => line.includes("unavailable timings")),
      ),
    ).toEqual([false, true, true]);
  },
);

it.each([
  { name: "a request that never answered", status: -1, time: -1, timings: {} },
  { name: "an open WebSocket", status: 101, time: 0.087, timings: {} },
  { name: "a closed WebSocket", status: 101, time: 0, timings: {} },
  {
    name: "an open event stream",
    status: 200,
    time: 3.334,
    timings: { send: 0, wait: 0.675 },
  },
  {
    name: "an entry without a total",
    status: 200,
    time: -1,
    timings: { send: 0, wait: 1, receive: 1 },
  },
  {
    name: "a minimal-mode response",
    status: 200,
    time: 0.957,
    timings: { receive: 0.957 },
  },
])("keeps the unmeasured Playwright times of $name", (observed) => {
  const { log } = capture("1.65.2");
  const entry = log.entries[0]!;
  const entries = [
    entry,
    {
      ...entry,
      time: observed.time,
      response: { ...entry.response, status: observed.status },
      timings: { send: -1, wait: -1, receive: -1, ...observed.timings },
    },
  ];
  const { records } = decodeHarCapture(
    JSON.stringify({ log: { ...log, entries } }),
    [],
  );
  expect(records.map(({ reported }) => reported)).toEqual(entries);
  expect(
    records.map(({ limitations }) =>
      limitations.some((line) => line.includes("unavailable timings")),
    ),
  ).toEqual([false, true]);
});

it.each([
  { name: "another producer", creator: { name: "unknown" } },
  { name: "an older version", creator: { version: "1.65.0" } },
  { name: "version 1.58.2", creator: { version: "1.58.2" } },
  { name: "a newer version", creator: { version: "1.65.99" } },
  { name: "a send time below -1", timings: { send: -2 } },
  { name: "a fractional send time", timings: { send: -0.5 } },
  { name: "a send time written as text", timings: { send: "-1" } },
])("refuses $name", ({ creator = {}, timings = {} }) => {
  const { log } = capture("1.65.1");
  const entries = log.entries.map((entry, index) =>
    index === 0
      ? entry
      : { ...entry, timings: { ...entry.timings, ...timings } },
  );
  const text = JSON.stringify({
    log: { ...log, creator: { ...log.creator, ...creator }, entries },
  });
  expect(() => decodeHarCapture(text, [])).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({ kind: "malformed" }),
      pointer: "/log/entries/1/timings/send",
    }),
  );
});

it.each([-2, -0.5, "-1"])("refuses a Playwright entry time of %j", (time) => {
  const { log } = capture("1.65.2");
  const entries = [{ ...log.entries[0]!, time }];
  expect(() =>
    decodeHarCapture(JSON.stringify({ log: { ...log, entries } }), []),
  ).toThrow(expect.objectContaining({ pointer: "/log/entries/0/time" }));
});
