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

it.each(["status text", "media type"])(
  "refuses a missing %s from another producer",
  (field) => {
    const entry = field === "status text" ? unanswered : untyped;
    const text = JSON.stringify({
      log: {
        ...log,
        entries: [
          {
            ...entry,
            time: 0,
            timings: log.entries[0]!.timings,
            serverIPAddress: "192.0.2.1",
          },
        ],
      },
    });
    expect(() => decodeHarCapture(text, [])).toThrow(/required/u);
  },
);
