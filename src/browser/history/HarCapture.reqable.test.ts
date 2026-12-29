import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const TIMINGS = { send: -1, wait: -1, receive: -1 };
const OMISSION_LIMITATION = "leaves out response.content.mimeType, or reports";
const TIMING_LIMITATION =
  "reports -1 for one or more of timings.send, timings.wait or timings.receive";
const ADDRESS_LIMITATION = "reports an empty serverIPAddress";

const { log } = historicalHar();
const answered = { ...log.entries[0]!, timings: TIMINGS };
const { mimeType: _mimeType, ...untypedContent } = answered.response.content;
const { statusText: _statusText, ...untitledResponse } = answered.response;
const untyped = {
  ...answered,
  response: { ...answered.response, content: untypedContent },
};
const unanswered = {
  ...answered,
  time: -1,
  serverIPAddress: "",
  response: { ...untitledResponse, status: 0, content: { size: -1 } },
};

const decode = (entries: readonly object[], version = "3.2.23") =>
  decodeHarCapture(
    JSON.stringify({
      log: { ...log, creator: { name: "Reqable", version }, entries },
    }),
    [],
  );

it.each(["2.8.2", "2.33.12", "3.0.38", "3.2.23"])(
  "keeps what a Reqable %s export leaves out and says so",
  (version) => {
    const entries = [answered, untyped, unanswered];
    const { records } = decode(entries, version);
    expect(records.map(({ reported }) => reported)).toEqual(entries);
    expect(
      records.map(({ limitations }) =>
        [TIMING_LIMITATION, OMISSION_LIMITATION, ADDRESS_LIMITATION].map(
          (wanted) =>
            limitations.some(
              (text) =>
                text.includes(`declares Reqable ${version} `) &&
                text.includes(wanted),
            ),
        ),
      ),
    ).toEqual([
      [true, false, false],
      [true, true, false],
      [true, true, true],
    ]);
  },
);

it.each([
  {
    fact: "response without status text",
    entry: { ...answered, response: untitledResponse },
    pointer: "/log/entries/0/response",
  },
  {
    fact: "response with a negative time",
    entry: { ...answered, time: -1 },
    pointer: "/log/entries/0/time",
  },
  {
    fact: "unanswered request with a time of -2",
    entry: { ...unanswered, time: -2 },
    pointer: "/log/entries/0/time",
  },
  {
    fact: "null status text",
    entry: {
      ...unanswered,
      response: { ...unanswered.response, statusText: null },
    },
    pointer: "/log/entries/0/response/statusText",
  },
  {
    fact: "null media type",
    entry: {
      ...answered,
      response: { ...answered.response, content: { size: 0, mimeType: null } },
    },
    pointer: "/log/entries/0/response/content/mimeType",
  },
  {
    fact: "entry without response content",
    entry: {
      ...unanswered,
      response: { ...unanswered.response, content: null },
    },
    pointer: "/log/entries/0/response/content",
  },
  {
    fact: "entry without a response",
    entry: { ...answered, response: null },
    pointer: "/log/entries/0/response",
  },
])("refuses a Reqable $fact", ({ entry, pointer }) => {
  expect(() => decode([entry])).toThrow(expect.objectContaining({ pointer }));
});

it.each([
  {
    fact: "status text",
    entry: { ...answered, response: { ...untitledResponse, status: 0 } },
  },
  {
    fact: "time",
    entry: {
      ...answered,
      time: -1,
      response: { ...answered.response, status: 0 },
    },
  },
])("names a missing $fact on its own", ({ entry }) => {
  const [record] = decode([entry]).records;
  expect(record?.reported).toEqual(entry);
  expect(record?.limitations.join(" ")).toContain(OMISSION_LIMITATION);
});

it("refuses a missing media type from another producer", () => {
  const creator = { name: "Proxyman", version: "6.7.0" };
  const text = JSON.stringify({ log: { ...log, creator, entries: [untyped] } });
  expect(() => decodeHarCapture(text, [])).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/response/content" }),
  );
});
