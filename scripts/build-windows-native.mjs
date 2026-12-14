#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { importVerifierSource } from "./lib/verifier-source-loader.mjs";

const {
  WINDOWS_NATIVE_ARTIFACT,
  createWindowsNativeManifest,
  validateWindowsNativeDelayImports,
} = await importVerifierSource(
  new URL("../src/domain/windowsNativeArtifact.ts", import.meta.url).href,
  import.meta.url,
);

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeVersion = "22.19.0";
const compiler = "x86_64-w64-mingw32-g++";
const cache = join(homedir(), ".cache", "rea-windows-native");
const inspectionFixture = process.argv[2] === "--inspection-fixture";
if (process.argv.length > 3 || (process.argv.length > 2 && !inspectionFixture))
  throw new Error("Unknown Windows native build argument");
const output = inspectionFixture
  ? join(root, ".cache", "windows-native-inspection-fixture")
  : join(root, "native", "windows", "build");
const run = (command, args, cwd = root) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 4 * 1_024 * 1_024,
    timeout: 120_000,
  });
  if (result.error !== undefined)
    throw new Error(
      `Windows native build lane requires ${command}: ${result.error.message}`,
    );
  if (result.status !== 0)
    throw new Error(
      `Windows native build failed: ${result.stdout}${result.stderr}`,
    );
  return result.stdout;
};
if (process.platform !== "linux")
  throw new Error(
    "The Windows x64 artifact build lane currently requires Linux and MinGW-w64.",
  );
run(compiler, ["--version"]);
await mkdir(cache, { recursive: true });
await mkdir(output, { recursive: true });
const exists = async (path) =>
  access(path).then(
    () => true,
    () => false,
  );
const fetchBytes = async (name) => {
  const response = await fetch(
    `https://nodejs.org/dist/v${nodeVersion}/${name}`,
    {
      signal: AbortSignal.timeout(60_000),
    },
  );
  if (!response.ok)
    throw new Error(
      `Node build prerequisite download failed: ${name}: HTTP ${response.status}`,
    );
  return Buffer.from(await response.arrayBuffer());
};
const verifiedDownload = async (name, path) => {
  const checksums = (await fetchBytes("SHASUMS256.txt")).toString("utf8");
  const expected = checksums
    .split("\n")
    .find((line) => line.slice(66) === name)
    ?.slice(0, 64);
  const mismatch = () =>
    new Error(`Node build prerequisite SHA-256 mismatch: ${name}`);
  if (expected === undefined) throw mismatch();
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const cached = await readFile(path).catch((cause) => {
    if (cause?.code === "ENOENT") return undefined;
    throw cause;
  });
  if (cached !== undefined && digest(cached) === expected) return;

  const downloaded = await fetchBytes(name);
  if (digest(downloaded) !== expected) throw mismatch();
  // Publish verified bytes in one rename, so readers never see a partial write.
  const staging = await mkdtemp(join(dirname(path), ".node-headers-"));
  try {
    const stagedArchive = join(staging, name);
    await writeFile(stagedArchive, downloaded);
    await rename(stagedArchive, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};
const cachedHeaders = join(
  homedir(),
  ".cache",
  "node-gyp",
  nodeVersion,
  "include",
  "node",
);
let headers = cachedHeaders;
if (!(await exists(join(headers, "node_api.h")))) {
  const archive = join(cache, `node-v${nodeVersion}-headers.tar.gz`);
  await verifiedDownload(`node-v${nodeVersion}-headers.tar.gz`, archive);
  run("tar", ["xzf", archive, "-C", cache]);
  headers = join(cache, `node-v${nodeVersion}`, "include", "node");
}
const artifact = WINDOWS_NATIVE_ARTIFACT.artifact;
// MSVC short-import libraries do not produce a correct Node import table with
// GNU ld. Generate a GNU delay-import library for the exact stable Node-API
// symbols; addon.cc binds it to the host executable, whatever its file name.
const sources = [
  "addon.cc",
  "filesystem.cc",
  "process.cc",
  "process_sample.cc",
  "ui.cc",
];
const sourceText = (
  await Promise.all(
    sources.map((path) =>
      readFile(join(root, "native", "windows", "src", path), "utf8"),
    ),
  )
).join("\n");
const symbols = [
  ...new Set(
    [...sourceText.matchAll(/\b(napi_[a-z0-9_]+)\s*\(/gu)].map(
      (match) => match[1],
    ),
  ),
].sort();
const importDirectory = await mkdtemp(join(tmpdir(), "rea-windows-import-"));
try {
  const definition = join(importDirectory, "node-api.def");
  const library = join(importDirectory, "libnode-api.a");
  await writeFile(
    definition,
    `LIBRARY node.exe\nEXPORTS\n${symbols.join("\n")}\n`,
  );
  // dlltool derives PE symbols from the output operand, so pass its basename.
  run(
    "x86_64-w64-mingw32-dlltool",
    ["-d", "node-api.def", "-y", "libnode-api.a"],
    importDirectory,
  );
  run(compiler, [
    "-std=c++17",
    "-O2",
    `-DNAPI_VERSION=${WINDOWS_NATIVE_ARTIFACT.nodeApiVersion}`,
    "-D_WIN32_WINNT=0x0A00",
    "-shared",
    "-static",
    "-static-libgcc",
    "-static-libstdc++",
    "-Wl,--no-insert-timestamp",
    `-I${headers}`,
    "native/windows/src/addon.cc",
    inspectionFixture
      ? "tests/fixtures/windows-native-inspection-failure.cc"
      : "native/windows/src/filesystem.cc",
    "native/windows/src/process.cc",
    "native/windows/src/process_sample.cc",
    "native/windows/src/ui.cc",
    library,
    "-ladvapi32",
    "-lbcrypt",
    "-lgdi32",
    "-lntdll",
    "-lole32",
    "-loleaut32",
    "-luser32",
    "-lwindowscodecs",
    "-o",
    join(output, artifact),
  ]);
} finally {
  await rm(importDirectory, { recursive: true, force: true });
}
const packageJson = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
const bytes = await readFile(join(output, artifact));
const delayImports = validateWindowsNativeDelayImports(bytes);
if (!delayImports.ok) throw delayImports.error;
const created = createWindowsNativeManifest(packageJson.version, bytes);
if (!created.ok) throw created.error;
const metadata = created.value;
await writeFile(
  join(output, "manifest.json"),
  `${JSON.stringify(metadata, null, 2)}\n`,
);
process.stdout.write(
  `${JSON.stringify({ ...metadata, artifactBytes: bytes.length })}\n`,
);
