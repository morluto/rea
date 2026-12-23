import { expect, it } from "vitest";
import { historicalHar } from "../../../tests/fixtures/historicalHar.js";
import { decodeHarCapture } from "./HarCapture.js";

const minimalCapture = () => {
  const fixture = historicalHar();
  const entry = fixture.log.entries[0]!;
  entry.timings = { send: -1, wait: -1, receive: 1.25 };
  entry.request.headersSize = -1;
  entry.request.bodySize = -1;
  entry.response.headersSize = -1;
  entry.response.bodySize = -1;
  entry.response.content.size = -1;
  return {
    log: {
      ...fixture.log,
      creator: { name: "Playwright", version: "1.65.2" },
      entries: [entry],
    },
  };
};

it("accepts a Playwright minimal-mode capture with unavailable timing fields", () => {
  const input = minimalCapture();
  const decoded = decodeHarCapture(JSON.stringify(input), []);
  expect(decoded.records[0]?.reported).toEqual(input.log.entries[0]);
  expect(decoded.records[0]?.limitations).toContainEqual(
    expect.stringContaining("minimal-mode"),
  );
});

it("keeps negative Playwright timings without the minimal-mode shape", () => {
  const input = minimalCapture();
  Object.assign(input.log.entries[0]!.response, { _transferSize: -1 });
  expect(() => decodeHarCapture(JSON.stringify(input), [])).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({ kind: "malformed" }),
      pointer: "/log/entries/0/timings/send",
    }),
  );
});
