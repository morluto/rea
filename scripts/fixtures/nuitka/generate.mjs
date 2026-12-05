#!/usr/bin/env node
/**
 * Generates real Nuitka artifacts for one-off local verification.
 *
 * Runs `python -m nuitka` in a caller-provided isolated environment and
 * builds a fixed set of variants for format verification. Artifacts and
 * logs are written only to REA_NUITKA_ARTIFACT_DIR or the system temp
 * directory, never into the repository, and never enter CI.
 *
 * The script never pip-installs anything and never runs what it builds;
 * a missing dependency prints the required command and exits non-zero.
 * Nuitka is bring-your-own: nuitka==4.3.5 + zstandard + CPython 3.13;
 * Linux builds pin the toolchain through a Docker image digest. Lanes,
 * requirements and the variant matrix are documented in
 * docs/testing-lanes.md#nuitka-compiled-artifacts.
 *
 * Every command runs through the verifier command owner, so an elapsed
 * deadline kills the whole process family; the run is bracketed by
 * `createVerifierRun`, and cleanup is asserted on the completed lineage after
 * the owner closes.
 *
 * Usage: node scripts/fixtures/nuitka/generate.mjs [--help] [--dry-run]
 *   [--only <variant>] [--host] [--linux-arch arm64|amd64|both]
 */
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "../../lib/verifier-run.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The command owner exists before the first tool starts, and the run identity
// lets the completed lineage show that no owned process survived.
const commands = await createVerifierCommands();
const verifierRun = createVerifierRun();

const NUITKA_VERSION = "4.3.5";
const PYTHON_VERSION = "3.13";
const DEFAULT_DOCKER_IMAGE = "python:3.13-slim";
// python:3.13-slim multi-arch index digest, recorded from a local
// `docker images --digests` in 2026-11. When REA_NUITKA_DOCKER_IMAGE
// overrides the image, the inspected digest wins and a mismatch warns.
const PINNED_DOCKER_IMAGE_DIGEST =
  "sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90";
const BUILD_TIMEOUT_MS = Number(
  process.env.REA_NUITKA_BUILD_TIMEOUT_MS ?? 20 * 60 * 1000,
);
if (!Number.isSafeInteger(BUILD_TIMEOUT_MS) || BUILD_TIMEOUT_MS <= 0)
  throw new Error("REA_NUITKA_BUILD_TIMEOUT_MS must be a positive integer");
const BUILD_TIMEOUT_LABEL =
  BUILD_TIMEOUT_MS >= 60_000 && BUILD_TIMEOUT_MS % 60_000 === 0
    ? `${BUILD_TIMEOUT_MS / 60_000} minutes`
    : `${BUILD_TIMEOUT_MS / 1000} seconds`;

const HELLO_SOURCE = `\
import sys


def main() -> int:
    print("rea nuitka fixture", sys.version.split()[0])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
// A plain English data-file name exercises the include-data-file carrier.
const DATA_FILE_NAME = "data-file.txt";
const DATA_FILE_BODY = "rea nuitka data fixture\n";
const DATA_DIR_NAME = "datadir";

const VARIANTS = [
  { name: "onefile", args: ["--onefile"] },
  {
    name: "onefile-caching",
    args: ["--onefile", `--onefile-tempdir-spec={CACHE_DIR}/rea`],
  },
  { name: "onefile-archive", args: ["--onefile", "--onefile-as-archive"] },
  {
    name: "onefile-archive-caching",
    args: [
      "--onefile",
      "--onefile-as-archive",
      `--onefile-tempdir-spec={CACHE_DIR}/rea`,
    ],
  },
  {
    name: "onefile-datafile",
    args: [
      "--onefile",
      `--include-data-file=sources/${DATA_FILE_NAME}=./${DATA_FILE_NAME}`,
    ],
  },
  {
    name: "onefile-datadir-symlink",
    args: [
      "--onefile",
      `--include-data-dir=sources/${DATA_DIR_NAME}=./${DATA_DIR_NAME}`,
    ],
  },
  { name: "standalone", args: ["--standalone"] },
  { name: "module", args: ["--module"] },
];

const USAGE = `\
Usage: node scripts/fixtures/nuitka/generate.mjs [options]

Options:
  --dry-run              Print the resolved plan without building.
  --only <variant>       Build a single variant (${VARIANTS.map((v) => v.name).join(", ")}).
  --host                 Force the local host lane instead of Docker.
  --docker-only          Skip the host lane and build only in Docker.
  --linux-arch <arch>    Docker architectures: arm64 (native), amd64 (emulated), both (default).
  --help                 Show this help.

Environment:
  REA_NUITKA_ARTIFACT_DIR  Output directory (must be outside this repository).
  REA_NUITKA_PYTHON        Host lane: python 3.13 interpreter with nuitka==4.3.5 + zstandard.
  REA_NUITKA_X86_64_PYTHON Host lane: optional x86_64 python for a fat Mach-O slice.
  REA_NUITKA_DOCKER_IMAGE  Docker lane image (default ${DEFAULT_DOCKER_IMAGE}, digest-pinned).
  REA_NUITKA_BUILD_TIMEOUT_MS  Per-command deadline in milliseconds (default 1200000).

Nuitka, zstandard and CPython are bring-your-own; this script never installs
them. Artifacts are written outside the repository and never executed.
`;

function parseArgs(argv) {
  const options = {
    dryRun: false,
    host: false,
    dockerOnly: false,
    only: undefined,
    linuxArch: "both",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help") options.help = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--host") options.host = true;
    else if (arg === "--docker-only") options.dockerOnly = true;
    else if (arg === "--only") options.only = argv[(i += 1)];
    else if (arg === "--linux-arch") options.linuxArch = argv[(i += 1)];
    else throw new Error(`unknown option: ${arg}`);
  }
  if (options.help) return options;
  if (options.only && !VARIANTS.some((v) => v.name === options.only))
    throw new Error(
      `unknown variant: ${options.only} (expected one of ${VARIANTS.map((v) => v.name).join(", ")})`,
    );
  if (!["arm64", "amd64", "both"].includes(options.linuxArch))
    throw new Error(`unknown --linux-arch: ${options.linuxArch}`);
  return options;
}

/** A setup problem only the caller can fix; main reports it and exits 1. */
class SetupError extends Error {}

function fail(message) {
  throw new SetupError(message);
}

/** One owned command in the exit shape the lanes read. A nonzero exit keeps
 * its code and output; an elapsed deadline or a start failure reads as the
 * `error` field with a null status. */
async function run(command, args, options = {}) {
  try {
    const { stdout, stderr } = await commands.exec(command, args, {
      cwd: options.cwd,
      maxBuffer: options.maxBuffer,
      timeout: options.timeout ?? BUILD_TIMEOUT_MS,
    });
    return { status: 0, stdout, stderr };
  } catch (cause) {
    const output = {
      stdout: cause.snapshot?.stdout?.text ?? "",
      stderr: cause.snapshot?.stderr?.text ?? "",
    };
    if (cause.reason === "timeout")
      return { ...output, status: null, error: { code: "ETIMEDOUT" } };
    if (cause.reason === "process")
      return { ...output, status: null, error: cause };
    if (cause.reason !== undefined) throw cause;
    return {
      ...output,
      status: typeof cause.code === "number" ? cause.code : 1,
    };
  }
}

async function resolveOutputDir() {
  const dir = resolve(
    process.env.REA_NUITKA_ARTIFACT_DIR ??
      (await mkdtemp(join(tmpdir(), "rea-nuitka-artifacts-"))),
  );
  // The destination itself is resolved when it exists, so a symlinked output
  // directory cannot redirect the write; a missing one resolves through its
  // existing parent. The containment test runs before anything is written.
  const resolved = await realpath(dir).catch(() =>
    realpath(dirname(dir))
      .then((parent) => join(parent, basename(dir)))
      .catch(() => dir),
  );
  const rel = relative(root, resolved);
  const inside =
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (inside)
    fail(
      `output directory ${dir} resolves inside the repository (${root}); ` +
        "set REA_NUITKA_ARTIFACT_DIR to a path outside the repo.",
    );
  return resolved;
}

async function writeSources(dir) {
  const sources = join(dir, "sources");
  await mkdir(sources, { recursive: true });
  await writeFile(join(sources, "hello.py"), HELLO_SOURCE);
  await writeFile(join(sources, DATA_FILE_NAME), DATA_FILE_BODY);
  const dataDir = join(sources, DATA_DIR_NAME);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "real.txt"), DATA_FILE_BODY);
  await rm(join(dataDir, "link.txt"), { force: true });
  await symlink("real.txt", join(dataDir, "link.txt"));
  return sources;
}

async function requireCommand(command, hint) {
  const probe = await run(command, ["--version"], { timeout: 10_000 });
  if (probe.error || probe.status !== 0)
    fail(`${command} is required. ${hint}`);
}

function machineLabel(bytes) {
  if (
    bytes.length >= 18 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    const eMachine = bytes[18] | (bytes[19] << 8);
    return {
      kind: "elf",
      machine:
        { 0x3e: "x86-64", 0xb7: "aarch64", 0x14: "i386", 0xf3: "riscv64" }[
          eMachine
        ] ?? `e_machine=0x${eMachine.toString(16)}`,
    };
  }
  const magicLE =
    bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24);
  if (magicLE === 0xfeedfacf) {
    const cputype =
      bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24);
    return {
      kind: "macho",
      machine:
        { 0x0100000c: "arm64", 0x01000007: "x86-64" }[cputype] ??
        `cputype=0x${cputype.toString(16)}`,
    };
  }
  if (magicLE === 0xcafebabe || magicLE === 0xbebafeca)
    return { kind: "macho", machine: "fat" };
  if (bytes[0] === 0x4d && bytes[1] === 0x5a)
    return { kind: "pe", machine: "pe" };
  return { kind: "unknown", machine: "unknown" };
}

function summarizeArtifact(path) {
  if (!existsSync(path)) return undefined;
  const bytes = readFileSync(path);
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    ...machineLabel(bytes),
  };
}

function expectedArtifactName(variant) {
  if (variant.name === "module")
    return process.platform === "win32" ? "hello.pyd" : "hello.so";
  if (process.platform === "win32") return "hello.exe";
  return "hello.bin";
}

/** A built module carries the PEP 3149 interpreter suffix
 * (`hello.cpython-313-darwin.so`), not the bare `hello.so`, and a
 * standalone build keeps its executable inside `hello.dist/`. */
function findArtifact(variant, outputDir) {
  const preferred = join(outputDir, expectedArtifactName(variant));
  if (existsSync(preferred)) return preferred;
  if (variant.name === "standalone") {
    const inDist = join(outputDir, "hello.dist", "hello.bin");
    if (existsSync(inDist)) return inDist;
  }
  if (variant.name !== "module") return preferred;
  const suffixed = readdirSync(outputDir)
    .filter((name) => name.startsWith("hello.") && name.endsWith(".so"))
    .sort();
  return suffixed.length === 0 ? preferred : join(outputDir, suffixed[0]);
}

async function checkHostPython() {
  const python = process.env.REA_NUITKA_PYTHON;
  if (!python)
    fail(
      "REA_NUITKA_PYTHON is not set; point it at a CPython 3.13 interpreter " +
        "with nuitka==4.3.5 and zstandard installed (e.g. a dedicated venv).",
    );
  const version = await run(python, [
    "-c",
    "import sys;print('%d.%d' % sys.version_info[:2])",
  ]);
  if (version.status !== 0 || version.stdout.trim() !== PYTHON_VERSION)
    fail(
      `REA_NUITKA_PYTHON must be CPython ${PYTHON_VERSION} (got ${
        version.status === 0 ? version.stdout.trim() : "unversioned"
      }). Required setup: create a venv with CPython ${PYTHON_VERSION}, then ` +
        `"<venv python> -m pip install nuitka==${NUITKA_VERSION} zstandard".`,
    );
  const nuitka = await run(python, ["-m", "nuitka", "--version"]);
  const reported = nuitka.stdout.trim().split("\n")[0] ?? "";
  if (nuitka.status !== 0 || !reported.includes(NUITKA_VERSION))
    fail(
      `nuitka ${NUITKA_VERSION} is required (got "${reported || "not installed"}"). ` +
        `Required command: "${python} -m pip install nuitka==${NUITKA_VERSION} zstandard".`,
    );
  const zstd = await run(python, [
    "-c",
    "import zstandard;print(zstandard.__version__)",
  ]);
  if (zstd.status !== 0)
    fail(
      `zstandard is missing for ${python}. Required command: ` +
        `"${python} -m pip install nuitka==${NUITKA_VERSION} zstandard".`,
    );
  return {
    python,
    pythonVersion: version.stdout.trim(),
    nuitkaVersion: reported,
    zstandardVersion: zstd.stdout.trim(),
  };
}

function compileArgs(variant, sources, outputDir, platformArgs = []) {
  return [
    "-m",
    "nuitka",
    ...platformArgs,
    `--output-dir=${outputDir}`,
    ...variant.args,
    join(sources, "hello.py"),
  ];
}

async function buildHost(variant, env) {
  const { python } = env;
  const outputDir = join(env.outDir, variant.name);
  await mkdir(outputDir, { recursive: true });
  const args = compileArgs(variant, env.sources, outputDir);
  const result = await run(python, args, {
    cwd: env.outDir,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error?.code === "ETIMEDOUT") {
    return {
      variant: variant.name,
      skipped: `build exceeded ${BUILD_TIMEOUT_MS / 60000} minutes and was skipped`,
    };
  }
  if (result.status !== 0)
    return {
      variant: variant.name,
      skipped: `nuitka exited ${result.status}: ${(result.stderr ?? "").trim().slice(-400)}`,
    };
  return {
    variant: variant.name,
    artifact: summarizeArtifact(findArtifact(variant, outputDir)),
  };
}

async function checkDockerLane() {
  await requireCommand(
    "docker",
    "Install Docker or run the host lane on a native Linux machine via --host.",
  );
  const image = process.env.REA_NUITKA_DOCKER_IMAGE ?? DEFAULT_DOCKER_IMAGE;
  const inspected = await run("docker", [
    "image",
    "inspect",
    "--format",
    "{{index .RepoDigests 0}}",
    image,
  ]);
  const digest = inspected.stdout.trim().split("\n")[0] ?? "";
  let identity = digest;
  if (inspected.status === 0 && digest.includes("sha256:")) {
    if (image === DEFAULT_DOCKER_IMAGE && digest !== PINNED_DOCKER_IMAGE_DIGEST)
      console.warn(
        `warning: local ${image} digest ${digest} != pinned ${PINNED_DOCKER_IMAGE_DIGEST}; ` +
          "re-pull or update the pinned constant.",
      );
  } else if (image === DEFAULT_DOCKER_IMAGE) {
    fail(
      `docker image ${image} is not available locally. Required command: ` +
        `"docker pull ${image}" (expected digest ${PINNED_DOCKER_IMAGE_DIGEST}).`,
    );
  } else {
    // A caller-built image has no registry RepoDigest; identify it by ID.
    const local = await run("docker", [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      image,
    ]);
    identity = local.stdout.trim();
    if (local.status !== 0 || !identity.startsWith("sha256:"))
      fail(
        `docker image ${image} is not available locally; build or pull it first.`,
      );
    console.info(
      `using locally built image ${image} (${identity.slice(0, 19)})`,
    );
  }
  // python:3.13-slim ships no gcc/patchelf, so it cannot compile; a missing
  // toolchain prints the command and this script installs nothing. The
  // versions printed here are the ones the manifest records, not constants.
  const deps = await run(
    "docker",
    [
      "run",
      "--rm",
      image,
      "python",
      "-c",
      "import shutil,sys,importlib.metadata as m,zstandard;print('gcc',bool(shutil.which('gcc')));print('patchelf',bool(shutil.which('patchelf')));print('nuitka',m.version('nuitka'));print('python',sys.version.split()[0]);print('zstandard',zstandard.__version__)",
    ],
    { timeout: 60_000 },
  );
  const out = deps.stdout ?? "";
  const has = (name) => new RegExp(`${name} True`).test(out);
  const version = (name) =>
    out.match(new RegExp(`^${name} (\\S+)$`, "m"))?.[1] ?? null;
  const toolchain = {
    nuitka: version("nuitka"),
    python: version("python"),
    zstandard: version("zstandard"),
  };
  if (
    deps.status !== 0 ||
    !has("gcc") ||
    !has("patchelf") ||
    toolchain.nuitka === null ||
    toolchain.python === null ||
    toolchain.zstandard === null
  )
    fail(
      `container image ${image} lacks the toolchain (gcc=${has("gcc")} patchelf=${has("patchelf")} nuitka=${toolchain.nuitka ?? "missing"} python=${toolchain.python ?? "missing"} zstandard=${toolchain.zstandard ?? "missing"}). ` +
        `This script does not install anything; prepare an image first, e.g.:\n` +
        `  docker build -t rea-nuitka-builder --build-arg BASE=${image} - <<'EOF'\n` +
        `ARG BASE\nFROM \${BASE}\nRUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev patchelf && rm -rf /var/lib/apt/lists/*\nRUN pip install nuitka==${NUITKA_VERSION} zstandard\nEOF\n` +
        `then set REA_NUITKA_DOCKER_IMAGE=rea-nuitka-builder.`,
    );
  if (toolchain.nuitka !== NUITKA_VERSION)
    fail(
      `container image ${image} has nuitka ${toolchain.nuitka}, not ${NUITKA_VERSION}.`,
    );
  if (!toolchain.python.startsWith(PYTHON_VERSION))
    fail(
      `container image ${image} has Python ${toolchain.python}, not ${PYTHON_VERSION}.`,
    );
  return { image, identity, toolchain };
}

async function buildDocker(variant, platform, env) {
  const outputDir = join(env.outDir, `linux-${platform.arch}`, variant.name);
  await mkdir(outputDir, { recursive: true });
  const containerName = `rea-nuitka-${process.pid}-${platform.arch}-${variant.name}`;
  // The daemon owns the build once `docker run` starts it. Record its ID in
  // a file so cleanup survives the client's process group being killed.
  const containerIdFile = join(env.outDir, `.${containerName}.cid`);
  await rm(containerIdFile, { force: true });
  const args = [
    "run",
    "--name",
    containerName,
    "--cidfile",
    containerIdFile,
    "--platform",
    platform.docker,
    "-v",
    `${env.outDir}:/out`,
    "-w",
    "/out",
    env.image,
    "python",
    ...compileArgs(
      variant,
      "/out/sources",
      `/out/linux-${platform.arch}/${variant.name}`,
    ),
  ];
  let result;
  try {
    result = await run("docker", args, {
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    // `--rm` only removes a container after it exits; the timeout kills the
    // docker client, not this daemon-owned build. Remove the same container
    // on every exit path: the recorded ID wins, the name is the fallback.
    const recorded = existsSync(containerIdFile)
      ? readFileSync(containerIdFile, "utf8").trim()
      : "";
    const owned = recorded === "" ? containerName : recorded;
    await run("docker", ["stop", owned], { timeout: 30_000 });
    await run("docker", ["rm", "-f", owned], { timeout: 30_000 });
    await rm(containerIdFile, { force: true });
  }
  if (result.error?.code === "ETIMEDOUT")
    return {
      variant: variant.name,
      platform: platform.label,
      skipped: `linux/${platform.arch} build exceeded ${BUILD_TIMEOUT_LABEL} and was skipped`,
    };
  if (result.status !== 0)
    return {
      variant: variant.name,
      platform: platform.label,
      skipped:
        platform.emulated &&
        result.status !== 0 &&
        (result.stderr ?? "").includes("exec format")
          ? `emulation for linux/${platform.arch} unavailable; recorded as unverified`
          : `docker build failed (exit ${result.status}): ${(result.stderr ?? "").trim().slice(-400)}`,
    };
  return {
    variant: variant.name,
    platform: platform.label,
    artifact: summarizeArtifact(findArtifact(variant, outputDir)),
  };
}

async function buildFatMachO(env) {
  const x86Python = process.env.REA_NUITKA_X86_64_PYTHON;
  if (!x86Python)
    return {
      variant: "fat-macho",
      skipped:
        "REA_NUITKA_X86_64_PYTHON not set; fat Mach-O recorded as unverified",
    };
  const armSlice = join(env.outDir, "onefile", "hello.bin");
  if (!existsSync(armSlice))
    return {
      variant: "fat-macho",
      skipped: "arm64 onefile slice missing; cannot build fat Mach-O",
    };
  const x86Dir = join(env.outDir, "onefile-x86_64");
  await mkdir(x86Dir, { recursive: true });
  const result = await run(
    x86Python,
    compileArgs(VARIANTS[0], env.sources, x86Dir),
    {
      cwd: env.outDir,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.status !== 0)
    return {
      variant: "fat-macho",
      skipped: `x86_64 build failed: ${(result.stderr ?? "").trim().slice(-400)}`,
    };
  const x86Slice = join(x86Dir, "hello.bin");
  const fatDir = join(env.outDir, "onefile-fat");
  await mkdir(fatDir, { recursive: true });
  const lipo = await run("lipo", [
    "-create",
    armSlice,
    x86Slice,
    "-output",
    join(fatDir, "hello.bin"),
  ]);
  if (lipo.status !== 0)
    return {
      variant: "fat-macho",
      skipped: `lipo failed: ${(lipo.stderr ?? "").trim()}`,
    };
  return {
    variant: "fat-macho",
    artifact: summarizeArtifact(join(fatDir, "hello.bin")),
    slices: [summarizeArtifact(armSlice), summarizeArtifact(x86Slice)],
  };
}

function plan(options) {
  const hostLane =
    !options.dockerOnly && (options.host || process.platform === "darwin");
  const dockerLanes =
    hostLane && !process.env.REA_NUITKA_DOCKER_IMAGE
      ? []
      : options.linuxArch === "both"
        ? [
            {
              arch: "arm64",
              docker: "linux/arm64",
              emulated: false,
              label: "linux/arm64 (native)",
            },
            {
              arch: "amd64",
              docker: "linux/amd64",
              emulated: true,
              label: "linux/amd64 (emulated)",
            },
          ]
        : [
            {
              arch: options.linuxArch,
              docker: `linux/${options.linuxArch}`,
              emulated: options.linuxArch === "amd64" && process.arch !== "x64",
              label: `linux/${options.linuxArch}${options.linuxArch === "amd64" && process.arch !== "x64" ? " (emulated)" : " (native)"}`,
            },
          ];
  return {
    variants: options.only
      ? VARIANTS.filter((v) => v.name === options.only)
      : VARIANTS,
    hostLane,
    dockerLanes,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const planInfo = plan(options);
  const outDir = await resolveOutputDir();
  await mkdir(outDir, { recursive: true });
  const sources = await writeSources(outDir);
  console.log(`output directory: ${outDir}`);
  console.log(`variants: ${planInfo.variants.map((v) => v.name).join(", ")}`);
  console.log(
    `lanes: ${[
      planInfo.hostLane && process.platform === "darwin"
        ? `macos/${process.arch} (host)`
        : null,
      planInfo.hostLane && process.platform !== "darwin"
        ? `${process.platform}/${process.arch} (host)`
        : null,
      ...planInfo.dockerLanes.map((l) => l.label),
    ]
      .filter(Boolean)
      .join(", ")}`,
  );
  console.log(
    `versions: nuitka==${NUITKA_VERSION}, zstandard, CPython ${PYTHON_VERSION}; docker image ${process.env.REA_NUITKA_DOCKER_IMAGE ?? DEFAULT_DOCKER_IMAGE} (pinned ${PINNED_DOCKER_IMAGE_DIGEST})`,
  );
  if (options.dryRun) {
    console.log("dry run: nothing built");
    return;
  }

  const records = [];
  let hostToolchain = null;
  if (planInfo.hostLane) {
    const host = await checkHostPython();
    hostToolchain = {
      nuitka: host.nuitkaVersion,
      python: host.pythonVersion,
      zstandard: host.zstandardVersion,
    };
    console.log(
      `host python: ${host.python} (nuitka ${host.nuitkaVersion}, zstandard ${host.zstandardVersion})`,
    );
    for (const variant of planInfo.variants)
      records.push(await buildHost(variant, { ...host, outDir, sources }));
    if (!options.only || options.only === "onefile")
      records.push(await buildFatMachO({ outDir, sources }));
  }
  let dockerLane = null;
  if (planInfo.dockerLanes.length > 0) {
    dockerLane = await checkDockerLane();
    for (const lane of planInfo.dockerLanes)
      for (const variant of planInfo.variants)
        records.push(
          await buildDocker(variant, lane, {
            outDir,
            image: dockerLane.image,
          }),
        );
  }

  const manifest = {
    nuitka:
      dockerLane?.toolchain.nuitka ?? hostToolchain?.nuitka ?? NUITKA_VERSION,
    python:
      dockerLane?.toolchain.python ?? hostToolchain?.python ?? PYTHON_VERSION,
    dockerImage: dockerLane?.image ?? null,
    dockerImageDigest: dockerLane?.identity ?? null,
    dockerToolchain: dockerLane?.toolchain ?? null,
    hostToolchain,
    dockerImageDigestPinned: PINNED_DOCKER_IMAGE_DIGEST,
    generatedAt: new Date().toISOString(),
    note: "One-off local evidence; byte digests are not reproducible across hosts, structural facts are the assertion target.",
    records,
  };
  const manifestPath = join(outDir, "manifest.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const record of records) {
    if (record.skipped)
      console.log(
        `skip  ${record.variant} [${record.platform ?? "host"}]: ${record.skipped}`,
      );
    else
      console.log(
        `built ${record.variant} [${record.platform ?? process.platform}] ${record.artifact.path} ` +
          `${record.artifact.bytes} bytes sha256=${record.artifact.sha256} arch=${record.artifact.machine}`,
      );
  }
  console.log(`manifest: ${manifestPath}`);
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  console.error(`error: ${error.message}`);
  exitCode = 1;
}
// The owner closes before the lineage is observed; an incomplete close or a
// surviving descendant fails the run instead of passing silently.
await commands.close();
const verifier = await completeVerifierRun(verifierRun);
assertVerifierCleanupComplete(verifier.process_lineage);
process.exitCode = exitCode;
