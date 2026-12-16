import { expect, it } from "vitest";
import { BinaryResourceFailure } from "../domain/binaryContainer.js";
import { decodeLz4Block } from "./Lz4Block.js";
it("decodes overlapping matches by repeating the newly produced pattern", async () => {
  // The initial match is the same overlap shape observed in nvcc 12.9 speed-mode PTX.
  const input = Buffer.from("3c0a2f2f0300504142434445", "hex");
  expect((await decodeLz4Block(input, 24, 24)).toString()).toBe(
    "\n//".repeat(6) + "\nABCDE",
  );
});
it.each(["10000000", "f001", "00"])(
  "rejects malformed or mismatched block %s",
  async (hex) => {
    await expect(
      decodeLz4Block(Buffer.from(hex, "hex"), 8, 8),
    ).rejects.toMatchObject({ failure: { kind: "malformed" } });
  },
);
it("preserves an already-aborted caller's cancellation", async () => {
  const signal = AbortSignal.abort("caller stopped");
  await expect(
    decodeLz4Block(Buffer.from("10aa", "hex"), 1, 1, signal),
  ).rejects.toMatchObject({ reason: "cancelled" });
});
it("refuses a declared length above the caller's output budget", async () => {
  const refusal = decodeLz4Block(Buffer.from("10aa", "hex"), 9, 8);
  await expect(refusal).rejects.toBeInstanceOf(BinaryResourceFailure);
  await expect(refusal).rejects.toMatchObject({ maximum_bytes: 8 });
});

it("observes cancellation before decoding an empty block while retaining budget precedence", async () => {
  const signal = AbortSignal.abort(new Error("stopped"));
  await expect(
    decodeLz4Block(Buffer.alloc(0), 8, 8, signal),
  ).rejects.toMatchObject({ reason: "cancelled", cause: signal.reason });
  await expect(
    decodeLz4Block(Buffer.alloc(0), 9, 8, signal),
  ).rejects.toBeInstanceOf(BinaryResourceFailure);
});
