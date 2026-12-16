#!/usr/bin/env node

import { access, readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const source = new URL("src/domain/windowsNativeArtifact.ts", root);
let sourceExists = true;
try {
  await access(source);
} catch (cause) {
  if (cause?.code !== "ENOENT") throw cause;
  sourceExists = false;
}
const owner = sourceExists
  ? await (
      await import("./lib/verifier-source-loader.mjs")
    ).importVerifierSource(source.href, import.meta.url)
  : await import(new URL("dist/domain/windowsNativeArtifact.js", root).href);
const {
  WINDOWS_NATIVE_ARTIFACT,
  parseWindowsNativeManifest,
  validateWindowsNativeArtifact,
  validateWindowsNativeDelayImports,
} = owner;
const packageJson = JSON.parse(
  await readFile(new URL("package.json", root), "utf8"),
);

const BUILD_COMMAND = "npm run build:windows-native";

/**
 * Read one generated Win32 deliverable. A fresh clone has never run the build,
 * so the absent file is the expected first failure and names the command that
 * produces it instead of surfacing a bare ENOENT.
 */
const readBuildOutput = async (relativePath, encoding) => {
  try {
    return await readFile(new URL(relativePath, root), encoding);
  } catch (cause) {
    if (cause?.code !== "ENOENT") throw cause;
    throw new Error(
      `native/windows/build is incomplete: ${relativePath} is missing. Run \`${BUILD_COMMAND}\` first.`,
      { cause },
    );
  }
};

const parsed = parseWindowsNativeManifest(
  JSON.parse(
    await readBuildOutput("native/windows/build/manifest.json", "utf8"),
  ),
  packageJson.version,
);
if (!parsed.ok) throw parsed.error;
const manifest = parsed.value;
const bytes = await readBuildOutput(
  `native/windows/build/${WINDOWS_NATIVE_ARTIFACT.artifact}`,
);
const valid = validateWindowsNativeArtifact(manifest, bytes);
if (!valid.ok) throw valid.error;
const delayImports = validateWindowsNativeDelayImports(bytes);
if (!delayImports.ok) throw delayImports.error;
process.stdout.write(
  `${JSON.stringify({ ok: true, ...manifest, artifactBytes: bytes.length })}\n`,
);
