import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { parseConfig } from "../config/parseConfig.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import { onTestFinished } from "vitest";
import { normalizeTestTemporaryPrefix } from "../../scripts/lib/test-temporary-ownership.mjs";
import { removeTestWorkspace } from "../../tests/support/workspace/workspaceFixture.js";
import { ok as javaProbeOk, err } from "../domain/result.js";
import type {
  GhidraJavaObservation,
  GhidraJavaProbeFailure,
} from "./GhidraJavaProbe.js";
import type { GhidraInstallationHost } from "./GhidraInstallation.js";
import {
  SUPPORTED_GHIDRA_JAVA_MAJOR,
  SUPPORTED_GHIDRA_VERSION,
} from "./GhidraReleasePolicy.js";

export const verifiedGhidraApplicationProperties = `application.version=${SUPPORTED_GHIDRA_VERSION}\napplication.java.min=${String(SUPPORTED_GHIDRA_JAVA_MAJOR)}\n`;

export const verifiedGhidraJavaObservation = (
  home = "/jdk-25",
): GhidraJavaObservation => ({
  version: `${String(SUPPORTED_GHIDRA_JAVA_MAJOR)}.0.1`,
  major: SUPPORTED_GHIDRA_JAVA_MAJOR,
  home,
  bits: 64,
  runtime: "jdk",
  osArch: "amd64",
  osName: "Linux",
});

export const ghidraProfileConfig = (environment: NodeJS.ProcessEnv) => {
  const parsed = parseConfig({ GHIDRA_INSTALL_DIR: "/ghidra", ...environment });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

export const ghidraProfileInstallationHost: GhidraInstallationHost = {
  platform: "linux",
  architecture: "x64",
  readText: () => verifiedGhidraApplicationProperties,
  executable: () => true,
  probeJava: () => javaProbeOk(verifiedGhidraJavaObservation()),
};

export const createSimulatedInstallDirectory = async (
  prefix: string,
): Promise<{
  readonly path: string;
  readonly dispose: () => Promise<void>;
}> => {
  const root =
    HOST_PLATFORM.platform === "win32"
      ? join(process.cwd(), "build")
      : await realpath(tmpdir());
  await mkdir(root, { recursive: true });
  const owned = await realpath(
    await mkdtemp(join(root, normalizeTestTemporaryPrefix(prefix))),
  );
  return {
    path:
      HOST_PLATFORM.platform === "win32"
        ? `/${relative(parse(owned).root, owned).replaceAll("\\", "/")}`
        : owned,
    dispose: () => removeTestWorkspace(owned),
  };
};

export const simulatedInstallDirectory = async (
  prefix: string,
): Promise<string> => {
  const directory = await createSimulatedInstallDirectory(prefix);
  onTestFinished(directory.dispose);
  return directory.path;
};

export const simulatedLanguageModule = async (
  installDir: string,
  module: string,
): Promise<string> => {
  const languages = join(installDir, module, "data", "languages");
  await mkdir(languages, { recursive: true });
  await writeFile(join(installDir, module, "Module.manifest"), "");
  return languages;
};

export const missingJavaProbe = err<GhidraJavaProbeFailure>({
  _tag: "GhidraJavaProbeFailure",
  code: "runtime_missing",
  detail: "Java command was not found",
});
