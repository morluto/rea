import { onTestFinished, vi } from "vitest";
import { OwnedFileHandle } from "../../src/filesystem/OwnedFileHandle.js";

const nativeClose = OwnedFileHandle.prototype.close;

export const interceptFileCloses = (
  onClose: (attempt: {
    readonly owner: OwnedFileHandle;
    readonly close: () => Promise<void>;
  }) => Promise<void>,
  { once = false }: { readonly once?: boolean } = {},
) => {
  const seen = new Set<OwnedFileHandle>();
  const spy = vi.spyOn(OwnedFileHandle.prototype, "close");
  const intercept = function (this: OwnedFileHandle) {
    seen.add(this);
    return onClose({ owner: this, close: () => nativeClose.call(this) });
  };
  if (once) spy.mockImplementationOnce(intercept);
  else spy.mockImplementation(intercept);
  onTestFinished(async () => {
    spy.mockRestore();
    const closed = await Promise.allSettled(
      [...seen]
        .filter(({ handle }) => handle.fd >= 0)
        .map((owner) => nativeClose.call(owner)),
    );
    const failures = closed.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length > 0)
      throw new AggregateError(failures, "Intercepted files stayed open");
  });
  return spy;
};
