import { isAbsolute } from "node:path";

import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../process/executableSearch.js";

export const WASM_TOOLS_PATH_SETTING = "REA_WASM_TOOLS_PATH";
export const RETIRED_WABT_DIRECTORY_SETTING = "REA_WABT_BIN_DIRECTORY";

export const WASM_TOOLS_WELL_KNOWN_PATHS: Readonly<
  Partial<Record<NodeJS.Platform, readonly string[]>>
> = {
  darwin: ["/opt/homebrew/bin/wasm-tools", "/usr/local/bin/wasm-tools"],
  linux: [
    "/home/linuxbrew/.linuxbrew/bin/wasm-tools",
    "/usr/local/bin/wasm-tools",
  ],
};

export type WasmToolsSelection =
  | {
      readonly status: "selected";
      readonly path: string;
      readonly source: "setting" | "PATH" | "well-known";
    }
  | { readonly status: "invalid-setting"; readonly configured: string }
  | { readonly status: "missing"; readonly checked: readonly string[] };

export const selectWasmToolsCommand = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  isExecutable: (path: string) => boolean = isExecutableFileSync,
): WasmToolsSelection => {
  const configured = environment[WASM_TOOLS_PATH_SETTING];
  if (configured !== undefined)
    return isAbsolute(configured)
      ? { status: "selected", path: configured, source: "setting" }
      : { status: "invalid-setting", configured };
  const checked: string[] = [];
  const candidates: Iterable<{ readonly path: string }> =
    platform === "win32"
      ? (() => {
          const found = windowsPathCandidates("wasm-tools", environment, {
            relativeEntries: "skip",
          });
          return found.ok ? found.value : [];
        })()
      : posixPathCandidates("wasm-tools", environment.PATH ?? "/usr/bin:/bin", {
          relativeEntries: "skip",
        });
  for (const { path } of candidates) {
    checked.push(path);
    if (isExecutable(path)) return { status: "selected", path, source: "PATH" };
  }
  for (const path of WASM_TOOLS_WELL_KNOWN_PATHS[platform] ?? []) {
    if (checked.includes(path)) continue;
    checked.push(path);
    if (isExecutable(path))
      return { status: "selected", path, source: "well-known" };
  }
  return { status: "missing", checked };
};
