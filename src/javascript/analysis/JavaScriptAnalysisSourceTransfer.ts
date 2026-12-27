import { writeFile } from "node:fs/promises";
import { win32 } from "node:path";

import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { windowsPrivateRuntime } from "../../windows/WindowsPrivateRuntime.js";

export const writeJavaScriptAnalysisSourceTransfer = async (
  path: string,
  source: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> => {
  const platform = options.platform ?? HOST_PLATFORM.platform;
  options.signal?.throwIfAborted();
  if (platform === "win32") {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    options.signal?.throwIfAborted();
    windowsPrivateRuntime(win32.dirname(path)).writeTransientFile(
      win32.basename(path),
      source,
    );
    options.signal?.throwIfAborted();
    return;
  }
  await writeFile(path, source, {
    flag: "wx",
    mode: 0o600,
    signal: options.signal,
  });
};
