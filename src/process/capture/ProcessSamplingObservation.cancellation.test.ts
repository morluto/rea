import { expect, it } from "vitest";
import {
  ProcessOwnershipInspectionCancelled,
} from "../ProcessInspectionCancellation.js";
import { readSamplingSource } from "./ProcessSamplingObservation.js";

it("recognizes the caller's NaN inspection cancellation", async () => {
  const caller = new AbortController();
  const result = await readSamplingSource("sample", caller.signal, async () => {
    caller.abort(NaN);
    throw new ProcessOwnershipInspectionCancelled(NaN);
  });
  expect(result).toEqual({
    ok: false,
    error: { kind: "cancelled", reason: NaN },
  });
});

it("retains an independent inspection interruption", async () => {
  const caller = new AbortController();
  const failure = new ProcessOwnershipInspectionCancelled(-0);
  const pending = readSamplingSource("sample", caller.signal, async () => {
    caller.abort(0);
    throw failure;
  });
  await expect(pending).rejects.toThrow(failure);
});
