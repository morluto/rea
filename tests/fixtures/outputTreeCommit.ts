import { expect, onTestFinished, vi } from "vitest";

import { SafeOutputTree } from "../../src/resources/SafeOutputTree.js";
import { waitFor } from "../support/testWait.js";

export const cancelDuringCommit = (cancel: () => void): void => {
  const commit = SafeOutputTree.prototype.commit;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "commit")
    .mockImplementation(async function (
      this: SafeOutputTree,
      signal?: AbortSignal,
    ) {
      await commit.call(this, signal);
      cancel();
      await waitFor(() => expect(signal?.aborted).toBe(true));
    });
  onTestFinished(() => {
    spy.mockRestore();
  });
};
