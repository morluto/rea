import { replaceXzBindingForTests } from "../compression/xzDecoder.js";

export const abortXzDecodeOnPull = (
  controller: AbortController,
  reason: Error,
): void => {
  replaceXzBindingForTests({
    status: "ready",
    api: {
      compressSync: () => {
        throw new Error("The abort fixture only supports decoding.");
      },
      decompressStream: () =>
        new ReadableStream<Buffer>({
          pull() {
            controller.abort(reason);
            throw reason;
          },
        }),
    },
  });
};
