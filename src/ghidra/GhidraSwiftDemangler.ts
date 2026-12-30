import { basename } from "node:path";
import { darwinToolchainPath } from "../process/DarwinHelperCache.js";

export const xcodeSwiftDemangler = async (options: {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly signal?: AbortSignal;
  readonly xcrun?: string;
}): Promise<string | undefined> => {
  try {
    const path = await darwinToolchainPath(
      {
        xcrun: options.xcrun ?? "/usr/bin/xcrun",
        environment: options.environment,
      },
      ["--find", "swift-demangle"],
      options.signal,
    );
    return basename(path) === "swift-demangle" ? path : undefined;
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};
