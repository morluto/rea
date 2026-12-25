import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const UNAVAILABLE = {
  blocked: -1,
  dns: -1,
  ssl: -1,
  connect: 12.5,
  send: -1,
  wait: -1,
  receive: -1,
};
const TIMING_LIMITATION =
  "reports -1 for one or more of timings.send, timings.wait or timings.receive";
const ADDRESS_LIMITATION = "reports an empty serverIPAddress";

const decode = (version: string, overrides: readonly object[]) => {
  const { log } = historicalHar();
  const entries = overrides.map((override) => ({
    ...log.entries[0]!,
    ...override,
  }));
  const creator = { name: "Proxyman", version };
  return {
    entries,
    ...decodeHarCapture(
      JSON.stringify({ log: { ...log, creator, entries } }),
      [],
    ),
  };
};

it.each(["2.5.3", "4.14.0", "6.7.0"])(
  "keeps the unavailable timings of a Proxyman %s export and says so",
  (version) => {
    const { entries, records } = decode(version, [
      {},
      { timings: UNAVAILABLE },
      { timings: UNAVAILABLE, serverIPAddress: "" },
      { timings: { send: 0, wait: 3, receive: -1 } },
    ]);
    expect(records.map(({ reported }) => reported)).toEqual(entries);
    expect(
      records.map(({ limitations }) =>
        [TIMING_LIMITATION, ADDRESS_LIMITATION].map((wanted) =>
          limitations.some(
            (text) =>
              text.includes(`declares Proxyman ${version} `) &&
              text.includes(wanted),
          ),
        ),
      ),
    ).toEqual([
      [false, false],
      [true, false],
      [true, true],
      [true, false],
    ]);
  },
);

it.each([
  { field: "send", value: -2 },
  { field: "wait", value: -0.5 },
  { field: "receive", value: "-1" },
  { field: "dns", value: -2 },
])("refuses a Proxyman $field time of $value", ({ field, value }) => {
  expect(() =>
    decode("6.7.0", [{ timings: { ...UNAVAILABLE, [field]: value } }]),
  ).toThrow(
    expect.objectContaining({ pointer: `/log/entries/0/timings/${field}` }),
  );
});

it("refuses unavailable timings from a Proxyman version that was not observed", () => {
  expect(() => decode("6.7.1", [{ timings: UNAVAILABLE }])).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/timings/send" }),
  );
});

it("refuses a Proxyman entry without a timings object", () => {
  expect(() => decode("6.7.0", [{ timings: null }])).toThrow(
    expect.objectContaining({ pointer: "/log/entries/0/timings" }),
  );
});
