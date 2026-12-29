#!/usr/bin/env node

import { access, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { "reference-manifest": { type: "string", multiple: true } },
});
const references = values["reference-manifest"] ?? [];
const [reference] = references;
if (references.length > 1 || reference === "")
  throw new Error(
    "Pass --reference-manifest once with a path to the release manifest.",
  );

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

const parseManifest = (text) => {
  const parsed = parseWindowsNativeManifest(
    JSON.parse(text),
    packageJson.version,
  );
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

const manifest = parseManifest(
  await readBuildOutput("native/windows/build/manifest.json", "utf8"),
);
const bytes = await readBuildOutput(
  `native/windows/build/${WINDOWS_NATIVE_ARTIFACT.artifact}`,
);
const valid = validateWindowsNativeArtifact(manifest, bytes);
if (!valid.ok) throw valid.error;
const delayImports = validateWindowsNativeDelayImports(bytes);
if (!delayImports.ok) throw delayImports.error;
if (reference !== undefined) {
  const expected = parseManifest(await readFile(reference, "utf8"));
  if (expected.artifactSha256 !== manifest.artifactSha256)
    throw new Error(
      `Rebuilt Windows addon SHA-256 ${manifest.artifactSha256} differs from the reference SHA-256 ${expected.artifactSha256}. Check the source revision and MinGW toolchain.`,
    );
}
process.stdout.write(
  `${JSON.stringify({
    ok: true,
    ...manifest,
    artifactBytes: bytes.length,
    ...(reference === undefined ? {} : { referenceManifestMatches: true }),
  })}\n`,
);
