import { expect, it } from "vitest";
import { bridgeFrameSchema } from "./BinaryNinjaHeadlessProtocolValues.js";

it("validates the bridge's owned JSON without duplicating result or diagnostic trees", () => {
  const result = [{ address: "0x401000", extra: { labels: ["main"] } }];
  const details = { procedure: "duplicate", candidates: ["0x1000", "0x2000"] };
  const success = bridgeFrameSchema.parse({ id: 1, ok: true, result });
  const failure = bridgeFrameSchema.parse({
    id: 2,
    ok: false,
    error: {
      code: "function_ambiguous",
      message: "Choose an address",
      details,
    },
  });
  if (!("ok" in success && success.ok && "ok" in failure && !failure.ok))
    throw new Error("Expected bridge reply frames");
  expect(success.result).toBe(result);
  expect(failure.error.details).toBe(details);
});

it("rejects non-JSON values and non-object error details", () => {
  expect(
    bridgeFrameSchema.safeParse({
      id: 1,
      ok: true,
      result: [{ size: Number.POSITIVE_INFINITY }],
    }).success,
  ).toBe(false);
  for (const details of [[], { size: Number.NaN }])
    expect(
      bridgeFrameSchema.safeParse({
        id: 2,
        ok: false,
        error: { code: "lookup", message: "No match", details },
      }).success,
    ).toBe(false);
});
