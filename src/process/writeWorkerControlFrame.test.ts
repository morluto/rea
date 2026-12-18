import { expect, it } from "vitest";
import { writeWorkerControlFrame } from "./writeWorkerControlFrame.js";
it("distinguishes absent JSON from oversized serialized frames", () => {
  for (const value of [undefined, { toJSON: () => undefined }]) {
    expect(() => writeWorkerControlFrame(value, 1, "too large")).toThrow(
      TypeError,
    );
  }
  expect(() => writeWorkerControlFrame(null, 1, "too large")).toThrow(
    RangeError,
  );
});
