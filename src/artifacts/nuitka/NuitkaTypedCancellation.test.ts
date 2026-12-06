/** Domain tests for the Nuitka recognition cancellation boundary: a raw
 * abort reason becomes the typed reader cancellation, and any other failure
 * reaches the caller unchanged. */
import { expect, it } from "vitest";

import { withTypedCancellation } from "./NuitkaTypedCancellation.js";

it("turns a caller's raw abort reason into the typed reader cancellation", async () => {
  const controller = new AbortController();
  controller.abort(new Error("caller stopped"));

  await expect(
    withTypedCancellation(controller.signal, () =>
      Promise.reject(controller.signal.reason),
    ),
  ).rejects.toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "cancelled",
  });
});

it("passes a failure through unchanged when the caller did not cancel", async () => {
  const failure = new Error("not a cancellation");

  await expect(
    withTypedCancellation(undefined, () => Promise.reject(failure)),
  ).rejects.toBe(failure);
  await expect(
    withTypedCancellation(new AbortController().signal, () =>
      Promise.reject(failure),
    ),
  ).rejects.toBe(failure);
});

it("returns the wrapped result untouched", async () => {
  await expect(
    withTypedCancellation(undefined, async () => "recognized"),
  ).resolves.toBe("recognized");
});
