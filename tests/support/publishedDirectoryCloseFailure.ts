import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { vi } from "vitest";

import { SafeOutputTree } from "../../src/resources/SafeOutputTree.js";
import { OwnedFileHandle } from "../../src/filesystem/OwnedFileHandle.js";
import { interceptFileCloses } from "./interceptFileCloses.js";

export const injectPublishedDirectoryCloseFailure = async (
  output: string,
  persistent = false,
) => {
  const parent = await stat(dirname(output));
  const owners: OwnedFileHandle[] = [];
  let committing = false;
  let injected = false;
  let denied = true;
  const close = interceptFileCloses(async ({ owner, close }) => {
    if (committing && owner.handle.fd >= 0) {
      const identity = await owner.handle.stat();
      if (identity.dev === parent.dev && identity.ino === parent.ino) {
        owners.push(owner);
        if (owners.length === 1) {
          const handle = owner.handle;
          const closeHandle = handle.close.bind(handle);
          handle.close = async () => {
            if (denied) {
              injected = true;
              if (!persistent) denied = false;
              throw new Error("injected published directory close failure");
            }
            handle.close = closeHandle;
            await closeHandle();
          };
        }
      }
    }
    await close();
  });
  const originalCommit = SafeOutputTree.prototype.commit;
  const commit = vi
    .spyOn(SafeOutputTree.prototype, "commit")
    .mockImplementation(function (this: SafeOutputTree, signal) {
      committing = true;
      return originalCommit.call(this, signal);
    });
  return {
    owners,
    wasInjected: () => injected,
    allowCleanup: () => {
      denied = false;
    },
    restore: () => {
      commit.mockRestore();
      close.mockRestore();
    },
  };
};
