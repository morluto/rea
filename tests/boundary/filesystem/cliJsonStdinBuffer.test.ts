import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { parseCliJsonInput } from "../../../src/cli/cliJsonInput.js";

it("preserves bytes when stdin refills the same buffer between reads", async () => {
  async function* chunks() {
    const buffer = Buffer.from("12");
    yield buffer;
    await setImmediate();
    buffer.write("34");
    yield buffer;
  }
  expect(
    await parseCliJsonInput("-", "test-input", undefined, {
      stdin: Readable.from(chunks()),
    }),
  ).toEqual({ ok: true, value: 1234 });
});
