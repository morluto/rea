import { isAbsolute } from "node:path";

import { WASM_TOOLS_VERSION } from "../domain/wasm/wasmArtifact.js";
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

export const WASM_TOOLS_RELEASE_URL = `https://github.com/bytecodealliance/wasm-tools/releases/tag/v${WASM_TOOLS_VERSION}`;

const WASM_TOOLS_CARGO_INSTALL = `cargo install --locked wasm-tools@${WASM_TOOLS_VERSION}`;

const WASM_TOOLS_INSTALL_STEP: Readonly<
  Partial<Record<NodeJS.Platform, string>>
> = {
  darwin: `Install it with \`brew install wasm-tools\`, or with \`${WASM_TOOLS_CARGO_INSTALL}\` if Homebrew has a newer release than REA accepts.`,
  linux: `Download the Linux archive for this machine from ${WASM_TOOLS_RELEASE_URL} and copy its wasm-tools into /usr/local/bin, or run \`${WASM_TOOLS_CARGO_INSTALL}\`; distribution packages can be older than REA accepts.`,
  win32: `Download the Windows zip for this machine from ${WASM_TOOLS_RELEASE_URL} and extract wasm-tools.exe, or run \`${WASM_TOOLS_CARGO_INSTALL}\`.`,
};

export const wasmToolsInstallSteps = (
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string => {
  const install =
    WASM_TOOLS_INSTALL_STEP[platform] ??
    `Install it with \`${WASM_TOOLS_CARGO_INSTALL}\`.`;
  const wellKnown = WASM_TOOLS_WELL_KNOWN_PATHS[platform] ?? [];
  const lookup =
    wellKnown.length === 0
      ? "REA looks for wasm-tools only on PATH"
      : `REA looks for wasm-tools on PATH, then at ${wellKnown.join(" or ")}`;
  const executable =
    platform === "win32"
      ? "C:\\path\\to\\wasm-tools.exe"
      : "/path/to/wasm-tools";
  return `${install} ${lookup}; for a copy elsewhere, run rea config --set ${WASM_TOOLS_PATH_SETTING}=${executable} with its absolute path.`;
};

export const retiredWabtDirectoryGuidance = (
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string =>
  `is retired: WebAssembly inspection now runs wasm-tools. ${wasmToolsInstallSteps(platform)} Remove this setting with rea config --unset ${RETIRED_WABT_DIRECTORY_SETTING}`;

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
