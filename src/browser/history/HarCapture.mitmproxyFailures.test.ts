import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const FAILURE_LIMITATION =
  "reports response.status 0 with an empty response.content";

const { log } = historicalHar();
const answered = log.entries[0]!;
const failed = {
  ...answered,
  time: 0.4,
  timings: { connect: -1, ssl: -1, send: 0.4, receive: 0, wait: 0 },
  response: {
    status: 0,
    statusText: "",
    httpVersion: "",
    headers: [],
    cookies: [],
    content: {},
    redirectURL: "",
    headersSize: -1,
    bodySize: -1,
    _transferSize: 0,
    _error: "[Errno 111] Connection refused",
  },
};

const unfinished = {
  ...failed,
  response: { ...failed.response, _error: null },
};

const decode = (
  entries: readonly object[],
  creator = { name: "mitmproxy", version: "12.3.1" },
) =>
  decodeHarCapture(JSON.stringify({ log: { ...log, creator, entries } }), []);

it.each(["12.2.3", "12.3.1", "12.3.2"])(
  "keeps the other entries of a mitmproxy %s capture with a failed request",
  (version) => {
    const entries = [answered, failed, unfinished, answered];
    const { records } = decode(entries, { name: "mitmproxy", version });
    expect(records.map(({ reported }) => reported)).toEqual(entries);
    expect(
      records.map(({ limitations }) =>
        limitations.some(
          (text) =>
            text.includes(`declares mitmproxy ${version} `) &&
            text.includes(FAILURE_LIMITATION),
        ),
      ),
    ).toEqual([false, true, true, false]);
  },
);

it.each([
  {
    fact: "an answered request with empty content",
    entry: { ...failed, response: { ...failed.response, status: 200 } },
    pointer: "/log/entries/0/response/content",
  },
  {
    fact: "a failed request whose content has a media type only",
    entry: {
      ...failed,
      response: { ...failed.response, content: { mimeType: "text/plain" } },
    },
    pointer: "/log/entries/0/response/content",
  },
  {
    fact: "a failed request without content",
    entry: { ...failed, response: { ...failed.response, content: null } },
    pointer: "/log/entries/0/response/content",
  },
  {
    fact: "a failed request without a response",
    entry: { ...failed, response: null },
    pointer: "/log/entries/0/response",
  },
])("refuses $fact", ({ entry, pointer }) => {
  expect(() => decode([entry])).toThrow(expect.objectContaining({ pointer }));
});

it.each([
  { name: "mitmproxy", version: "12.0.0" },
  { name: "Playwright", version: "1.65.1" },
])("refuses the same entry from $name $version", (creator) => {
  expect(() => decode([failed], creator)).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/response/content" }),
  );
});
