import type * as ProcessIdentityObservation from "../../src/process/ProcessOwnershipObservation.js";

export const rejectIdentityReads = (
  original: typeof ProcessIdentityObservation,
  rejections: { startIdentity: unknown; exitIdentity: unknown },
): typeof ProcessIdentityObservation => ({
  ...original,
  observeProcessStartIdentity: async (...args) => {
    if (rejections.startIdentity !== undefined) throw rejections.startIdentity;
    return original.observeProcessStartIdentity(...args);
  },
  observeProcessStartIdentityExit: async (...args) => {
    if (rejections.exitIdentity !== undefined) throw rejections.exitIdentity;
    return original.observeProcessStartIdentityExit(...args);
  },
});
