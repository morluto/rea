import { vi } from "vitest";
import { acquireOwnedLease } from "../../src/process/OwnedLease.js";

/** Fail the next acquired lease's first release, then release normally. */
export const failNextLeaseRelease = async () => {
  const leases = await vi.importActual<
    typeof import("../../src/process/OwnedLease.js")
  >("../../src/process/OwnedLease.js");
  vi.mocked(acquireOwnedLease).mockImplementationOnce(async (input) => {
    const result = await leases.acquireOwnedLease(input);
    if (!result.acquired) return result;
    let failed = false;
    return {
      acquired: true,
      lease: {
        ...result.lease,
        release: async () => {
          if (!failed) {
            failed = true;
            throw new Error("controlled lease release failure");
          }
          await result.lease.release();
        },
      },
    };
  });
};
