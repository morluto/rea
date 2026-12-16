import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { arch, platform } from "node:os";
import { join, resolve } from "node:path";

import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";
import {
  generateLargeFixture,
  HOPPER_C_ORACLE,
  LARGE_FIXTURE_COUNT,
  parseConformanceFixtureManifest,
  sha256,
  sourceDigest,
} from "./lib/conformance-fixtures.mjs";

const root = process.cwd();
const sourceRoot = join(root, "tests/conformance");
const destination =
  process.env.REA_CONFORMANCE_BUILD ?? join(root, "build/conformance");
if (destination.length === 0)
  throw new Error("REA_CONFORMANCE_BUILD must name a fixture output directory");
const outputRoot = resolve(destination);
const hostPlatform = platform();
if (hostPlatform !== "darwin" && hostPlatform !== "linux")
  throw new Error("Conformance fixtures support macOS and Linux hosts");

const manifestPath = join(outputRoot, "manifest.json");
await prepareOutputDirectory();

const architecture = arch();
const symbolPrefix = hostPlatform === "darwin" ? "_" : "";
const fixtures = [];
const run = createVerifierRun({ inheritProcessRunId: true });
const commands = await createVerifierCommands();
await withVerifierCleanup(async () => {
  const toolchain =
    hostPlatform === "darwin"
      ? await macToolchain(architecture)
      : await linuxToolchain();
  await buildPortableFixtures(toolchain);
  if (hostPlatform === "darwin") await buildDarwinFixtures(toolchain);
}, [
  () => commands.close(),
  async () =>
    assertVerifierCleanupComplete(
      (await completeVerifierRun(run)).process_lineage,
    ),
]);

const manifest = {
  schemaVersion: 2,
  platform: hostPlatform,
  architecture,
  generatedAt: new Date(0).toISOString(),
  fixtures,
};
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
  flag: "wx",
});
process.stdout.write(
  `${JSON.stringify({ outputRoot, fixtureCount: fixtures.length, platform: hostPlatform, architecture })}\n`,
);

// Only a new directory, an interrupted build or a previous fixture build
// may supply replaceable output names. Preserve every other directory entry.
async function prepareOutputDirectory() {
  await mkdir(outputRoot, { recursive: true });
  if (!(await lstat(outputRoot)).isDirectory())
    throw new Error("The fixture output directory must not be a symbolic link");
  const entries = await readdir(outputRoot, { withFileTypes: true });
  const marker = ".rea-conformance-build";
  const markerPath = join(outputRoot, marker);
  const owner = entries.find((entry) => entry.name === marker);
  const identity = "REA conformance fixtures\n";
  const unowned = () =>
    new Error(
      `Cannot identify an existing REA fixture build in ${outputRoot}. Set REA_CONFORMANCE_BUILD to an empty directory.`,
    );
  if (owner) {
    if (!owner.isFile() || (await readFile(markerPath, "utf8")) !== identity)
      throw unowned();
  } else {
    // Builds predating the marker have a versioned manifest and the standard C fixture.
    if (entries.length) {
      if (
        !entries.some(
          (entry) => entry.name === "manifest.json" && entry.isFile(),
        )
      )
        throw unowned();
      const previous = parseConformanceFixtureManifest(
        JSON.parse(await readFile(manifestPath, "utf8")),
      );
      if (
        !previous.fixtures.some(
          ({ name, artifact }) => name === "c" && artifact === "c",
        )
      )
        throw unowned();
    }
    // Leave ownership in place if the compiler fails before writing a manifest.
    await writeFile(markerPath, identity, { flag: "wx" });
  }
  await rm(manifestPath, { force: true });
}

async function buildPortableFixtures(toolchain) {
  await build(toolchain, {
    name: "c",
    sources: ["c/fixture.c"],
    arguments: [...toolchain.common, join(sourceRoot, "c/fixture.c")],
    expectations: {
      symbols: ["rea_entry", "rea_branch", "rea_leaf", "rea_c_global"].map(
        (name) => `${symbolPrefix}${name}`,
      ),
      stringMarkers: ["REA_C_ENTRY", "REA_C_LEAF"],
      hopperOracle: HOPPER_C_ORACLE,
    },
  });
  for (const version of ["v1", "v2"]) {
    const second = version === "v2";
    await build(toolchain, {
      name: `version-${version}`,
      sources: [`versions/${version}.c`],
      arguments: [
        ...toolchain.common,
        join(sourceRoot, `versions/${version}.c`),
      ],
      expectations: {
        symbols: [
          `${symbolPrefix}rea_version_entry`,
          `${symbolPrefix}rea_version_leaf`,
          ...(second ? [`${symbolPrefix}rea_added`] : []),
        ],
        stringMarkers: [second ? "REA_VERSION_TWO" : "REA_VERSION_ONE"],
      },
    });
  }
  const largeSource = generateLargeFixture();
  const largePath = join(outputRoot, "large.c");
  await rm(largePath, { force: true });
  await writeFile(largePath, largeSource, { flag: "wx" });
  await build(toolchain, {
    name: "large",
    sources: [{ path: "generated/large.c", content: largeSource }],
    arguments: [...toolchain.common, largePath],
    expectations: {
      symbolPrefix: `${symbolPrefix}rea_inventory_`,
      symbolCount: LARGE_FIXTURE_COUNT,
      stringPrefix: "REA_INVENTORY_",
      stringCount: LARGE_FIXTURE_COUNT,
    },
  });
}

async function buildDarwinFixtures(toolchain) {
  const sdkPath = toolchain.sdkPath;
  if (sdkPath === undefined) throw new Error("macOS SDK path is unavailable");
  await build(toolchain, {
    name: "objc",
    sources: ["objc/fixture.m"],
    arguments: [
      ...toolchain.common,
      "-fobjc-arc",
      join(sourceRoot, "objc/fixture.m"),
      "-framework",
      "Foundation",
    ],
    expectations: {
      symbols: ["_OBJC_CLASS_$_REAWidget"],
      stringFragments: [
        "REAWidget",
        "REAWidgetDelegate",
        "performAction:error:",
      ],
    },
  });
  await build(toolchain, {
    name: "napi",
    artifact: "fixture.node",
    sources: ["napi/fixture.c"],
    arguments: [
      ...toolchain.common,
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      join(sourceRoot, "napi/fixture.c"),
    ],
    expectations: {
      symbols: ["_napi_register_module_v1"],
      stringMarkers: ["reaProbeOne", "reaProbeTwo", "reaProbeThree"],
    },
  });
  try {
    const swiftc = (
      await commands.exec("xcrun", ["--find", "swiftc"])
    ).stdout.trim();
    const swiftVersion = firstLine(
      (await commands.exec(swiftc, ["--version"])).stdout,
    );
    await build(toolchain, {
      name: "swift",
      sources: ["swift/fixture.swift"],
      arguments: [
        "-sdk",
        sdkPath,
        "-Onone",
        "-g",
        join(sourceRoot, "swift/fixture.swift"),
      ],
      expectations: {
        stringMarkers: ["REA_SWIFT_EXECUTE"],
        stringFragments: ["REAService", "REARecord", "REAState", "REAProtocol"],
      },
      compiler: swiftc,
      compilerVersion: swiftVersion,
    });
  } catch (cause) {
    process.stderr.write(
      `Skipping optional Swift fixture: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
  }
}

async function build(toolchain, input) {
  const compiler = input.compiler ?? toolchain.compiler;
  const compilerVersion = input.compilerVersion ?? toolchain.version;
  const normalized = await Promise.all(
    input.sources.map(async (source) => {
      if (typeof source !== "string") return source;
      return {
        path: source,
        content: await readFile(join(sourceRoot, source), "utf8"),
      };
    }),
  );
  const artifactName = input.artifact ?? input.name;
  const artifactPath = join(outputRoot, artifactName);
  const args = [...input.arguments, "-o", artifactPath];
  // Remove the old directory entry so the compiler never follows an output symlink.
  await rm(artifactPath, { force: true });
  await commands.exec(compiler, args, { maxBuffer: 20 * 1024 * 1024 });
  const artifact = await readFile(artifactPath);
  fixtures.push({
    name: input.name,
    artifact: artifactName,
    artifactSha256: sha256(artifact),
    sourceSha256: sourceDigest(normalized),
    sources: normalized.map(({ path, content }) => ({
      path,
      sha256: sha256(content),
    })),
    compiler: {
      path: compiler,
      version: compilerVersion,
      arguments: args,
    },
    expectations: input.expectations,
  });
}

async function macToolchain(architecture) {
  const compiler = (
    await commands.exec("xcrun", ["--find", "clang"])
  ).stdout.trim();
  const sdkPath = (
    await commands.exec("xcrun", ["--show-sdk-path"])
  ).stdout.trim();
  const clangArchitecture = architecture === "x64" ? "x86_64" : architecture;
  return {
    compiler,
    version: firstLine((await commands.exec(compiler, ["--version"])).stdout),
    sdkPath,
    common: [
      "-arch",
      clangArchitecture,
      "-isysroot",
      sdkPath,
      "-O0",
      "-g",
      "-fno-inline",
    ],
  };
}

async function linuxToolchain() {
  const requested = process.env.CC ?? "cc";
  const compiler = requested.includes("/")
    ? resolve(requested)
    : (await commands.exec("which", [requested])).stdout.trim();
  if (compiler.length === 0)
    throw new Error(`C compiler not found: ${requested}`);
  return {
    compiler,
    version: firstLine((await commands.exec(compiler, ["--version"])).stdout),
    common: [
      "-O0",
      "-g",
      "-fno-inline",
      "-fno-omit-frame-pointer",
      "-fno-pie",
      "-no-pie",
    ],
  };
}

function firstLine(value) {
  return value.split("\n")[0] ?? "unknown";
}
