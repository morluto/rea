#!/usr/bin/env node
/**
 * Verifies real Nuitka artifacts read-only through the built REA CLI.
 *
 * For each local artifact it runs `rea inspect-artifact --detail summary`
 * and `extract-artifact` (one member, extracted to a temporary directory
 * and deleted afterwards), then asserts the carrier, dialect, CRC presence,
 * archive mode, TOC variant, fat slices and signature boundary expected for
 * its category, and that a constants blob decodes completely and soundly.
 * The summary report goes to stdout (optionally --report <path>).
 *
 * Samples come from `scripts/fixtures/nuitka/generate.mjs`, `--samples`, the
 * known /tmp locations or a Windows harness directory. Harness zips are not
 * unpacked here: extract them outside the repository first.
 *
 * This script is not a CI gate; `npm run verify:nuitka:artifacts` builds and
 * runs it on demand. Artifacts are never executed, loaded or modified, and
 * samples are never committed. Categories without a sample are reported as
 * unverified, and conclusions cover only the samples found.
 *
 * The REA CLI runs through the verifier command owner, the run is bracketed by
 * `createVerifierRun`, and cleanup is asserted on the completed lineage after
 * the owner closes. A failed close keeps the scratch root for retry.
 *
 * Exit codes: 0 all passed; 1 at least one failure, including cleanup;
 * 2 nothing verified.
 */
import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "../../lib/verifier-run.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";
import { VerifierFixture } from "../../lib/verifier-fixture.mjs";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const reaCli = join(repoRoot, "scripts", "rea.mjs");

let commands;
/** Scratch root handed to CLI children as their temporary directory. */
let cliScratchRoot;

/** PE/ELF machine value to platform label. */
const MACHINE_LABELS = new Map([
  [0x8664, "windows-x64"],
  [0x014c, "windows-x86"],
  [0x0b7, "linux-arm64"],
  [0x03e, "linux-amd64"],
]);

/** Sample categories the report can name; a missing sample is reported as
 * unverified. */
const CATEGORIES = [
  "onefile",
  "onefile-caching",
  "onefile-archive",
  "onefile-archive-caching",
  "onefile-datafile",
  "onefile-kax",
  "signed-onefile",
  "module",
  "standalone",
  "toc",
  "fat",
];

/** Default candidate roots: generate.mjs output and known harness extraction
 * locations (scanned read-only). */
const DEFAULT_SCAN_ROOTS = [
  process.env.REA_NUITKA_ARTIFACT_DIR,
  "/tmp/nuitka-verify",
  "/private/tmp/nuitka-verify",
  "/tmp/nuitka-verify-linux",
  "/private/tmp/nuitka-verify-linux",
  "/tmp/nuitka-verify-windows",
  "/private/tmp/nuitka-verify-windows",
].filter((root) => typeof root === "string" && root.length > 0);

const USAGE = `\
Usage: node scripts/verify/nuitka/artifacts.mjs [options]

Options:
  --samples <dir>     Add a sample directory (repeatable). Scanned in addition
                      to REA_NUITKA_ARTIFACT_DIR and known /tmp locations.
  --only <category>   Verify a single category (${CATEGORIES.join(", ")}).
  --report <path>     Also write the report to a file (outside the repo).
  --keep-evidence     Keep per-artifact Evidence bundles instead of deleting
                      the temporary evidence directory.
  --help              Show this help.

The script runs \`rea inspect-artifact\` (summary + Evidence bundle) and
\`rea extract-artifact\` (one member, extracted to a temporary directory)
read-only against real Nuitka artifacts. Artifacts are never executed.
Exit codes: 0 all assertions passed, 1 at least one failed or cleanup is
unconfirmed, 2 nothing verified (no samples or all artifacts not applicable).

This is a local evidence script, not a CI gate; samples are never committed.
`;

function makeScratchRoot() {
  return VerifierFixture.open({ prefix: "nuitka-verify-run-", private: false });
}

let scratchSequence = 0;

/** A fresh subdirectory under the fixture root so every inspect/extract
 * writes its own output. */
function scratchSubdirectory(scratchRoot, kind) {
  scratchSequence += 1;
  const path = join(scratchRoot, `${kind}-${scratchSequence}`);
  mkdirSync(path, { recursive: true });
  return path;
}

function parseArgs(argv) {
  const options = {
    sampleDirs: [],
    only: undefined,
    reportPath: undefined,
    keepEvidence: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help") options.help = true;
    else if (arg === "--keep-evidence") options.keepEvidence = true;
    else if (arg === "--samples")
      options.sampleDirs.push(resolve(argv[(i += 1)]));
    else if (arg === "--only") options.only = argv[(i += 1)];
    else if (arg === "--report") options.reportPath = resolve(argv[(i += 1)]);
    else throw new Error(`unknown option: ${arg}`);
  }
  if (options.help) return options;
  if (options.only && !CATEGORIES.includes(options.only))
    throw new Error(
      `unknown category: ${options.only} (expected one of ${CATEGORIES.join(", ")})`,
    );
  for (const dir of options.sampleDirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory())
      throw new Error(
        `sample directory does not exist or is not a directory: ${dir}`,
      );
  }
  if (options.reportPath && options.reportPath.startsWith(repoRoot + sep))
    throw new Error(
      `--report must be outside the repository: ${options.reportPath}`,
    );
  return options;
}

/**
 * Classifies by path heuristics. Precedence: module > standalone > toc > fat >
 * signed > kax > archive+caching > caching > archive > datafile > onefile.
 */
function classifyArtifact(path) {
  const lower = path.toLowerCase();
  const isDistDirectory = basename(path).endsWith(".dist");
  if (!/\.(exe|dll|bin|so|pyd)$/.test(lower) && !isDistDirectory)
    return undefined;
  if (
    lower.endsWith(".pyi") ||
    lower.endsWith(".xml") ||
    lower.endsWith(".json") ||
    lower.endsWith(".zip")
  )
    return undefined;
  if (
    /(^|[\\/])(module|observations)([\\/]|$)/.test(lower) ||
    lower.includes("_mod") ||
    lower.includes("mod.cp")
  )
    return "module";
  if (isDistDirectory || lower.includes(".dist")) return "standalone";
  if (lower.includes("toc")) return "toc";
  if (lower.includes("fat")) return "fat";
  if (/(^|[\\/.\-_ ])signed([\\/.\-_ ]|$)/.test(lower)) return "signed-onefile";
  if (lower.includes("kax")) return "onefile-kax";
  if (lower.includes("archive") && lower.includes("caching"))
    return "onefile-archive-caching";
  if (lower.includes("archive")) return "onefile-archive";
  if (lower.includes("caching")) return "onefile-caching";
  if (lower.includes("datafile") || lower.includes("nonascii"))
    return "onefile-datafile";
  return "onefile";
}

/** The accelerated executable Nuitka writes at the top of a dist directory
 * (`hello.dist/hello.bin`, `hello.dist/hello.exe`); undefined when the dist
 * holds no such file. The directory itself is not a Nuitka root. */
function standaloneExecutable(distPath) {
  const stem = basename(distPath, ".dist");
  for (const extension of ["bin", "exe"]) {
    const candidate = join(distPath, `${stem}.${extension}`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Collects candidate artifact paths recursively without a manifest: files,
 * plus the accelerated executable of each `*.dist` directory. */
function collectArtifactPaths(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // `hello.build` / `hello.onefile-build` / `blobs` are Nuitka build
      // intermediates, never final artifacts.
      if (
        entry.name.endsWith(".build") ||
        entry.name.endsWith(".onefile-build")
      )
        continue;
      if (entry.name === "blobs") continue;
      if (entry.name.endsWith(".dist")) {
        const executable = standaloneExecutable(path);
        if (executable !== undefined) out.push(executable);
      } else collectArtifactPaths(path, out);
    } else if (entry.isFile() && classifyArtifact(path) !== undefined) {
      out.push(path);
    }
  }
  return out;
}

/** The generate script records every final artifact in a manifest; when one
 * is present it is the authoritative candidate list, so build intermediates
 * (onefile's leftover `hello.dist`, `*.build/blobs`) never enter it. */
function collectFromManifest(root) {
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const paths = (manifest.records ?? [])
      .map((record) => record.artifact?.path)
      .filter((path) => typeof path === "string" && existsSync(path));
    return paths.length > 0 ? paths : undefined;
  } catch {
    return undefined;
  }
}

/** Checks that the built CLI runs; a missing build points at npm run
 * build:cached and the caller exits non-zero. */
async function assertBuildAvailable() {
  const probe = await runCli(["--llms"]);
  if (probe.status === 0) return;
  const detail = probe.stderr.trim().split("\n").slice(0, 3).join(" | ");
  throw new Error(
    `rea CLI is not runnable (build output missing or runtime unsupported): ${detail || `exit ${probe.status}`}. Run \`npm run build:cached\` first.`,
  );
}

/** One owned CLI run: exit codes stay the caller's decision (refusals are
 * expected results), timeouts and process-family cleanup belong to the
 * command owner. */
async function runCli(args) {
  try {
    const result = await commands.exec(process.execPath, [reaCli, ...args], {
      cwd: repoRoot,
      timeout: 10 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        ...(cliScratchRoot === undefined
          ? {}
          : {
              TMPDIR: cliScratchRoot,
              TMP: cliScratchRoot,
              TEMP: cliScratchRoot,
            }),
      },
    });
    return {
      status: 0,
      stderr: (result.stderr ?? "").trim(),
      stdout: result.stdout ?? "",
    };
  } catch (error) {
    const status =
      typeof error?.code === "number"
        ? error.code
        : typeof error?.exitCode === "number"
          ? error.exitCode
          : 1;
    const stderrText =
      typeof error?.snapshot?.stderr?.text === "string"
        ? error.snapshot.stderr.text
        : (error?.message ?? "");
    const stdoutText =
      typeof error?.snapshot?.stdout?.text === "string"
        ? error.snapshot.stdout.text
        : "";
    return { status, stderr: stderrText.trim(), stdout: stdoutText };
  }
}

/**
 * Read-only inspect: --detail summary requires --evidence_output pointing at
 * a path that does not exist yet, so every call gets its own scratch
 * subdirectory.
 */
async function inspectArtifact(artifactPath, scratchRoot) {
  const evidenceDir = scratchSubdirectory(scratchRoot, "evidence");
  const evidencePath = join(evidenceDir, "bundle.json");
  const run = await runCli([
    "inspect-artifact",
    artifactPath,
    "--detail",
    "summary",
    "--json",
    "--evidence_output",
    evidencePath,
  ]);
  if (run.status !== 0)
    return { ok: false, error: run.stderr || `exit ${run.status}` };
  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch (error) {
    return { ok: false, error: `summary output is not JSON: ${error.message}` };
  }
  const summary = parsed.summary;
  const normalized = summary?.normalized_result?.summary;
  if (!summary?.subject?.identity || !normalized) {
    return {
      ok: false,
      error: "summary output missing subject identity or normalized summary",
    };
  }
  const inventoryEvidenceId = normalized.inventory_evidence_ids?.[0];
  let occurrences = [];
  let inventoryNuitka = null;
  if (inventoryEvidenceId) {
    const record = parseEvidenceBundle(evidencePath)?.records?.find(
      (r) => r.evidence_id === inventoryEvidenceId,
    );
    occurrences = record?.normalized_result?.occurrences ?? [];
    inventoryNuitka = record?.normalized_result?.nuitka ?? null;
  }
  return {
    ok: true,
    evidencePath,
    identity: summary.subject.identity,
    rootFormatMetadata: normalized.root_format_metadata ?? null,
    nuitka: normalized.nuitka ?? null,
    inventoryNuitka,
    observedEntryKindCounts: normalized.observed_entry_kind_counts ?? null,
    limitations: summary.limitations ?? [],
    occurrences,
  };
}

function parseEvidenceBundle(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Extracts one member (the first non-container regular-file occurrence) into
 * a fresh scratch directory. */
async function extractOneMember(artifactPath, scratchRoot, occurrences) {
  const member = occurrences.find(
    (o) => o.entry_kind === "file" && o.parent_occurrence_id,
  );
  if (member === undefined)
    return {
      skipped: true,
      error: "no regular member occurrence available for extraction",
    };
  const outputRoot = scratchSubdirectory(scratchRoot, "extract");
  const destination = join(outputRoot, "out");
  const run = await runCli([
    "extract-artifact",
    artifactPath,
    "--occurrence-id",
    member.occurrence_id,
    "--output-root",
    destination,
    "--json",
  ]);
  if (run.status !== 0)
    return { refused: true, error: run.stderr || `extract exit ${run.status}` };
  return { ok: true, member: member.logical_path ?? member.occurrence_id };
}

/**
 * Calls extraction without a member selection for a metadata-only target and
 * verifies the typed refusal. A refusal counts only when the CLI itself
 * refuses with the Nuitka unsupported-target error and writes nothing.
 */
async function extractRefused(artifactPath, scratchRoot) {
  const outputRoot = scratchSubdirectory(scratchRoot, "extract-refused");
  const destination = join(outputRoot, "out");
  const run = await runCli([
    "extract-artifact",
    artifactPath,
    "--output-root",
    destination,
    "--json",
  ]);
  if (run.status === 0)
    return { ok: false, error: "extraction unexpectedly succeeded" };
  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch (error) {
    return { ok: false, error: `refusal output is not JSON: ${error.message}` };
  }
  const problems = [];
  if (parsed.code !== "unsupported_target")
    problems.push(`code=${parsed.code}`);
  if (parsed.details?.failure_kind !== "unsupported")
    problems.push(`failure_kind=${parsed.details?.failure_kind}`);
  if (parsed.details?.format !== "nuitka")
    problems.push(`format=${parsed.details?.format}`);
  if (existsSync(destination)) problems.push("an output directory was created");
  return problems.length === 0
    ? {
        ok: true,
        error: truncate(String(parsed.details?.reason ?? ""), 120),
      }
    : { ok: false, error: problems.join("; ") };
}

function inferPlatform(rootFormatMetadata) {
  const machine = rootFormatMetadata?.machine;
  if (MACHINE_LABELS.has(machine)) return MACHINE_LABELS.get(machine);
  const carrier = String(rootFormatMetadata?.carrier ?? "");
  if (carrier.startsWith("pe")) return "windows";
  if (carrier.startsWith("macho")) return "macos";
  if (carrier.startsWith("elf")) return "linux";
  return "unknown";
}

/**
 * Constants-blob assertions shared by every category that carries a
 * constants blob (metadata-only module/standalone files). They pin the two
 * real 4.3.5 defects: the `.bytecode` part opens with a u16 value count, not
 * a code-object count, and an empty chunk name is the `__constants` chunk,
 * not a stream terminator that would make a zero-module listing "complete".
 */
function assertConstantsBlobFacts(assert, inspect) {
  const inventory = inspect.inventoryNuitka;
  const blob = inventory?.constants_blob;
  if (blob === null || blob === undefined) return;
  if (blob.bytecode_chunk !== null && blob.bytecode_chunk !== undefined)
    assert(
      "code-object-count-not-inferred",
      blob.bytecode_chunk.code_object_count === null,
      `code_object_count=${blob.bytecode_chunk.code_object_count}`,
    );
  const listing = inventory.module_listing;
  assert(
    "module-listing-not-falsely-complete",
    !(
      blob.chunk_count === 1 &&
      listing.status === "complete" &&
      listing.examined_count === 0
    ),
    `chunk_count=${blob.chunk_count} status=${listing.status} examined=${listing.examined_count}`,
  );
}

/** The bytes of a published hex field, or null when it is not hex. */
function publishedBytes(hex) {
  return hex.length % 2 === 0 && /^[0-9a-f]*$/u.test(hex)
    ? Buffer.from(hex, "hex")
    : null;
}

function textProblem(value) {
  const bytes = publishedBytes(value.text_hex);
  if (bytes === null) return "text_hex is not hex";
  if (bytes.length !== value.text_byte_length)
    return "text_byte_length disagrees with text_hex";
  if (
    value.text !== null &&
    Buffer.from(value.text, "utf8").toString("hex") !== value.text_hex
  )
    return "text disagrees with text_hex";
  return null;
}

function payloadProblem(hex, length) {
  const bytes = publishedBytes(hex);
  return bytes === null
    ? "the hex field is not hex"
    : bytes.length === length
      ? null
      : "the length disagrees with the hex field";
}

/** A published float part agrees with its bits: a NaN or an infinity has no
 * JSON number, and a negative zero may arrive as a plain zero. */
function floatProblem(part) {
  const bits = publishedBytes(part.float_bits_hex);
  if (bits === null || bits.length !== 8) return "float_bits_hex";
  const number = bits.readDoubleLE(0);
  if (Number.isNaN(number) || !Number.isFinite(number))
    return part.float_value === null ? null : "a non-finite value has a number";
  if (Object.is(number, -0))
    return part.float_value === 0 || Object.is(part.float_value, -0)
      ? null
      : "a negative zero changed value";
  return part.float_value === number ? null : "float_value disagrees";
}

/** Why a value published as counts and names contradicts itself, or null. */
function countedProblem(value) {
  switch (value.value_kind) {
    case "container":
      return Number.isInteger(value.element_count) && value.element_count >= 0
        ? null
        : "element_count";
    case "code-object":
      return Array.isArray(value.flags) && value.line_number >= 1
        ? null
        : "the code object fields";
    default:
      return value.name === null || typeof value.name === "string"
        ? null
        : "the builtin name";
  }
}

/** Why a published constant contradicts itself, or null when it is sound. */
function constantProblem(value) {
  switch (value.value_kind) {
    case "text":
      return textProblem(value);
    case "bytes":
    case "bytearray":
      return payloadProblem(value.bytes_hex, value.bytes_length);
    case "blob-data":
      return payloadProblem(value.data_hex, value.data_length);
    case "int":
      return /^-?(0|[1-9][0-9]*)$/u.test(value.integer_decimal)
        ? null
        : "the integer is not a decimal string";
    case "float":
      return floatProblem(value);
    case "complex":
      return floatProblem(value.real) ?? floatProblem(value.imag);
    case "container":
    case "code-object":
    case "builtin":
      return countedProblem(value);
    case "none":
    case "bool":
      return null;
    default:
      return `${value.value_kind} is not a published kind`;
  }
}

/** `rea nuitka fixture` as the one fixture source stores it. */
const FIXTURE_TEXT_HEX = "726561206e7569746b612066697874757265";

/** The container family of a file, from its leading magic. A bare module or
 * standalone product carries no platform fact in its inventory, so the
 * sample's own bytes decide which fixture program built it. */
function containerOf(path) {
  const handle = openSync(path, "r");
  const magic = Buffer.alloc(4);
  readSync(handle, magic, 0, 4, 0);
  closeSync(handle);
  const u32be = magic.readUInt32BE(0);
  const u32le = magic.readUInt32LE(0);
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(u32le))
    return "macho";
  // A fat container opens with its magic in big-endian order.
  if (u32be === 0xcafebabe || u32be === 0xcafebabf) return "macho";
  if (magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return "elf";
  return magic[0] === 0x4d && magic[1] === 0x5a ? "pe" : "unknown";
}

/**
 * Constants of a real blob, read through the public CLI. A blob whose module
 * listing is complete must have every module chunk decoded to its end tag
 * (`constants_blob_spec.h`), and every published value must be sound: the
 * published text and its exact bytes agree, lengths match their hex, and an
 * integer is a decimal string. The macOS and Linux samples come from the one
 * `hello.py` fixture, so its string and its `main` function must come back
 * out of the bytes.
 */
function assertDecodedConstants(assert, inspect, container) {
  const inventory = inspect.inventoryNuitka;
  if (!inventory?.constants_blob) return;
  // A listing that could not be read makes no claim about the values.
  if (inventory.module_listing?.status !== "complete") return;
  const decoding = inventory.constant_decoding ?? {};
  const constants = inventory.constants ?? [];
  assert(
    "constants-decode-completely",
    decoding.status === "complete" &&
      decoding.partial_count === 0 &&
      decoding.undecoded_count === 0 &&
      decoding.decoded_count === constants.length,
    `status=${decoding.status} decoded=${decoding.decoded_count} partial=${decoding.partial_count} undecoded=${decoding.undecoded_count} published=${constants.length}`,
  );
  const names = (inventory.modules ?? []).map((module) => module.module_name);
  assert(
    "name-based-chunks-are-not-modules",
    names.every((name) => name !== "" && !name.startsWith(".")),
    names.join(","),
  );
  const unsound = constants
    .filter(
      (constant) =>
        constant.decoded !== "complete" ||
        constantProblem(constant.value) !== null,
    )
    .slice(0, 3)
    .map(
      (constant) =>
        `${constant.module_ref}#${constant.index}: ${constantProblem(constant.value) ?? constant.decoded}`,
    );
  assert(
    "published-constants-are-sound",
    unsound.length === 0,
    unsound.join("; ") || `${constants.length} values`,
  );
  if (container !== "macho" && container !== "elf") return;
  const values = constants.map((constant) => constant.value);
  assert(
    "fixture-string-recovered",
    values.some(
      (value) =>
        value.value_kind === "text" && value.text_hex === FIXTURE_TEXT_HEX,
    ),
    `${values.length} values in ${names.join(",")}`,
  );
  assert(
    "fixture-main-function-recovered",
    values.some(
      (value) =>
        value.value_kind === "code-object" &&
        value.code_kind === "function" &&
        value.name === "main" &&
        value.line_number === 4 &&
        value.argument_count === 0,
    ),
    `${values.length} values in ${names.join(",")}`,
  );
}

/**
 * Assertion table: the facts expected for each category. Every assertion
 * returns {name, pass, detail}; values come from the inspect summary's
 * root_format_metadata and nuitka counts.
 */
function assertArtifact(category, artifactPath, inspect) {
  const checks = [];
  const assert = (name, pass, detail) =>
    checks.push({ name, pass: Boolean(pass), detail });
  const rfm = inspect.rootFormatMetadata ?? {};
  const nuitka = inspect.nuitka ?? {};
  const platform = inferPlatform(rfm);
  const lowerPath = artifactPath.toLowerCase();
  assertConstantsBlobFacts(assert, inspect);
  assertDecodedConstants(assert, inspect, containerOf(artifactPath));

  if (category === "module") {
    // A module is metadata-only: module-metadata admission recognizes it as
    // module-mode Nuitka with no payload members, so extract_artifact must
    // refuse it.
    assert(
      "format-nuitka-module",
      inspect.identity.format === "nuitka",
      `identity.format=${inspect.identity.format}`,
    );
    assert(
      "compile-mode-module",
      nuitka.compile_mode === "module",
      `compile_mode=${nuitka.compile_mode}`,
    );
    assert(
      "metadata-only-no-members",
      nuitka.member_count === 0,
      `member_count=${nuitka.member_count}`,
    );
    return { platform, checks, extractExpectation: "refused" };
  }

  if (category === "standalone") {
    // The final standalone artifact is the dist's accelerated executable: a
    // metadata-only Nuitka file. (A bare `*.dist` directory is the onefile
    // build's intermediate and is not itself inspectable as Nuitka.)
    assert(
      "format-nuitka-standalone",
      inspect.identity.format === "nuitka",
      `identity.format=${inspect.identity.format}`,
    );
    assert(
      "compile-mode-accelerated",
      nuitka.compile_mode === "accelerated",
      `compile_mode=${nuitka.compile_mode}`,
    );
    assert(
      "metadata-only-no-members",
      nuitka.member_count === 0,
      `member_count=${nuitka.member_count}`,
    );
    return { platform, checks, extractExpectation: "refused" };
  }

  if (category === "fat") {
    // Fat slices are independent carriers; every slice appears as its own
    // directory occurrence with its members under that slice.
    const sliceRows = (inspect.occurrences ?? []).filter(
      (occurrence) =>
        occurrence.entry_kind === "directory" &&
        occurrence.logical_path.startsWith("slices/") &&
        occurrence.logical_path !== "slices",
    );
    assert(
      "fat-slices>=2",
      sliceRows.length >= 2,
      `slice occurrences=${sliceRows.length}`,
    );
    for (const slice of sliceRows) {
      const underSlice = (inspect.occurrences ?? []).filter(
        (occurrence) =>
          occurrence.parent_occurrence_id === slice.occurrence_id &&
          occurrence.entry_kind === "file",
      );
      assert(
        `fat-slice-members:${slice.logical_path}`,
        underSlice.length > 0,
        `members=${underSlice.length}`,
      );
    }
    assert(
      "fat-members>0",
      (nuitka.member_count ?? 0) > 0,
      `member_count=${nuitka.member_count}`,
    );
    return { platform, checks, extractExpectation: "succeeds" };
  }

  // Every remaining category is a onefile payload.
  assert(
    "format-nuitka",
    inspect.identity.format === "nuitka",
    `identity.format=${inspect.identity.format}`,
  );
  assert(
    "compile-mode-onefile",
    nuitka.compile_mode === "onefile",
    `compile_mode=${nuitka.compile_mode}`,
  );
  assert(
    "members>0",
    (nuitka.member_count ?? 0) > 0,
    `member_count=${nuitka.member_count}`,
  );

  // Carrier: POSIX builds carry the payload inside a section; Windows 4.3.5
  // reports pe-section (pe-certificate-overlay when signed) and ≤4.0.8 builds
  // report pe-resource 27.
  const carrier = rfm.carrier;
  const carrierByPlatform = {
    windows: ["pe-section", "pe-certificate-overlay", "pe-resource"],
    macos: ["macho-section"],
    linux: ["elf-section"],
  };
  // MACHINE_LABELS yields linux-arm64/windows-x64; the carrier table is
  // keyed by platform family.
  const platformFamily = platform.split("-")[0];
  const allowedCarriers =
    carrierByPlatform[platformFamily] ?? carrierByPlatform.windows;
  assert(
    "carrier-matches-platform",
    allowedCarriers.includes(carrier),
    `carrier=${carrier} platform=${platform}`,
  );

  // CRC presence: caching builds carry the CRC field, the default build does
  // not; compression does not decide it, so the uncompressed KAX caching build
  // carries the field too. Presence is determined uniquely; the summary
  // reports the reader's graded verdict after loading.
  const expectsCrc =
    category === "onefile-caching" ||
    category === "onefile-archive-caching" ||
    (category === "onefile-kax" && /caching/.test(lowerPath));
  const expectedLayout = expectsCrc ? "with-crc32" : "without-crc32";
  assert(
    `checksum-layout-${expectedLayout}`,
    nuitka.checksum_layout === expectedLayout,
    `checksum_layout=${nuitka.checksum_layout}`,
  );

  // Archive mode: per-file members carry independent zstd frames with no
  // outer frame. The global mode follows the compression shape: a single KAY
  // frame is single-stream, plaintext KAX is none.
  if (
    category === "onefile-archive" ||
    category === "onefile-archive-caching"
  ) {
    assert(
      "archive-mode-per-file",
      String(nuitka.archive_mode ?? "").startsWith("per-file"),
      `archive_mode=${nuitka.archive_mode}`,
    );
  } else {
    assert(
      "archive-mode-global",
      nuitka.archive_mode === "single-stream" || nuitka.archive_mode === "none",
      `archive_mode=${nuitka.archive_mode}`,
    );
  }

  // Plaintext KAX stream; the categories without a TOC layout must not
  // report one. The TOC category is checked by its own block below.
  if (category === "onefile-kax") {
    assert(
      "payload-compression-none",
      rfm.payload_compression === "none",
      `payload_compression=${rfm.payload_compression}`,
    );
  } else if (category !== "toc") {
    assert(
      "toc-absent",
      rfm.toc_offset === null || rfm.toc_offset === undefined,
      `toc_offset=${rfm.toc_offset}`,
    );
  }

  // TOC variant: only develop 4.4rc12 has a TOC, and body accounting must be
  // present.
  if (category === "toc") {
    assert(
      "toc-present",
      typeof rfm.toc_offset === "number",
      `toc_offset=${rfm.toc_offset}`,
    );
    assert(
      "toc-body-present",
      typeof rfm.body_offset === "number" && typeof rfm.body_size === "number",
      `body_offset=${rfm.body_offset} body_size=${rfm.body_size}`,
    );
  }

  // Signature boundary: the payload ends before the certificate table; the
  // unsigned control has no table.
  if (category === "signed-onefile" && platform.startsWith("windows")) {
    assert(
      "certificate-table-present",
      typeof rfm.certificate_table_offset === "number",
      `certificate_table_offset=${rfm.certificate_table_offset}`,
    );
    assert(
      "payload-end-before-certificate-table",
      typeof rfm.payload_end === "number" &&
        typeof rfm.certificate_table_offset === "number" &&
        rfm.payload_end < rfm.certificate_table_offset,
      `payload_end=${rfm.payload_end} certificate_table_offset=${rfm.certificate_table_offset}`,
    );
  }
  if (
    category !== "signed-onefile" &&
    /unsigned/.test(lowerPath) &&
    platform.startsWith("windows")
  ) {
    assert(
      "certificate-table-absent",
      rfm.certificate_table_offset === null ||
        rfm.certificate_table_offset === undefined,
      `certificate_table_offset=${rfm.certificate_table_offset}`,
    );
  }

  return { platform, checks, extractExpectation: "succeeds" };
}

function formatResultLine(result) {
  const status =
    result.status === "pass"
      ? "PASS"
      : result.status === "fail"
        ? "FAIL"
        : result.status === "unverified"
          ? "UNVERIFIED"
          : "ERROR";
  const keyValues = result.keyValues
    .map((kv) => `${kv.name}=${kv.value}`)
    .join(" ");
  const failed = result.checks
    .filter((c) => !c.pass)
    .map((c) => `${c.name} (${c.detail})`);
  const lines = [
    `${status}  ${result.path}`,
    `      category=${result.category ?? "n/a"} platform=${result.platform ?? "n/a"} ${keyValues}`,
  ];
  if (failed.length > 0) lines.push(`      failed: ${failed.join("; ")}`);
  // A passing result names every check it ran, so the report shows what was
  // verified rather than only what failed.
  else if (result.checks.length > 0)
    lines.push(`      checks: ${result.checks.map((c) => c.name).join(", ")}`);
  if (result.error !== undefined) lines.push(`      error: ${result.error}`);
  return lines.join("\n");
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    process.exit(2);
    return;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  // The command owner exists before the first CLI run, and the run identity
  // lets the completed lineage show that no owned process survived.
  commands = await createVerifierCommands();
  const run = createVerifierRun();
  const scratchFixture = await makeScratchRoot();
  cliScratchRoot = scratchFixture.path;
  const scratchRoot = scratchFixture.path;
  const results = [];
  const seenCategories = new Set();
  const failures = [];
  const scanRoots = [...options.sampleDirs];
  try {
    await assertBuildAvailable();
    for (const root of DEFAULT_SCAN_ROOTS) {
      if (existsSync(root) && statSync(root).isDirectory())
        scanRoots.push(resolve(root));
    }
    const candidates = new Map();
    for (const root of scanRoots) {
      for (const path of collectFromManifest(root) ??
        collectArtifactPaths(root)) {
        if (!candidates.has(path)) candidates.set(path, classifyArtifact(path));
      }
    }
    for (const [path, category] of [...candidates].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (options.only && category !== options.only) continue;
      seenCategories.add(category);
      const result = {
        path,
        category,
        status: "error",
        platform: undefined,
        checks: [],
        keyValues: [],
        error: undefined,
      };

      const inspect = await inspectArtifact(path, scratchRoot);
      if (!inspect.ok) {
        result.error = inspect.error;
        results.push(result);
        continue;
      }

      const assertion = assertArtifact(category, path, inspect);
      result.platform = assertion.platform;
      result.checks = assertion.checks;
      const rfm = inspect.rootFormatMetadata ?? {};
      const nuitka = inspect.nuitka ?? {};
      result.keyValues = [
        { name: "carrier", value: String(rfm.carrier ?? "null") },
        { name: "machine", value: String(rfm.machine ?? "null") },
        { name: "mode", value: String(nuitka.compile_mode ?? "null") },
        { name: "crc", value: String(nuitka.checksum_layout ?? "null") },
        { name: "archive", value: String(nuitka.archive_mode ?? "null") },
        { name: "members", value: String(nuitka.member_count ?? "null") },
      ];

      const expectRefusal = assertion.extractExpectation === "refused";
      const extract = expectRefusal
        ? await extractRefused(path, scratchRoot)
        : await extractOneMember(path, scratchRoot, inspect.occurrences);
      if (expectRefusal) {
        // The refusal is verified by calling extraction: the CLI must answer
        // with the typed unsupported-target error and create no output.
        result.checks.push({
          name: "extract-refused",
          pass: extract.ok === true,
          detail: extract.error,
        });
      } else if (extract.skipped) {
        result.checks.push({
          name: "extract-member-available",
          pass: false,
          detail: extract.error,
        });
      } else if (extract.refused) {
        result.checks.push({
          name: "extract-succeeds",
          pass: false,
          detail: truncate(extract.error, 160),
        });
      } else {
        result.checks.push({
          name: "extract-succeeds",
          pass: true,
          detail: `member=${extract.member}`,
        });
      }

      result.status = result.checks.every((c) => c.pass) ? "pass" : "fail";
      results.push(result);
    }
  } catch (cause) {
    failures.push(cause);
  }
  // The owner closes before the lineage is observed; a failed close stays
  // registered and keeps the scratch root for retry.
  try {
    await scratchFixture.closeEarly([() => commands.close()]);
  } catch (cause) {
    failures.push(cause);
  }
  try {
    if (options.keepEvidence)
      await scratchFixture.keep("evidence kept for caller inspection");
    else await scratchFixture.release();
  } catch (cause) {
    failures.push(cause);
  }
  const verifier = await completeVerifierRun(run);
  try {
    assertVerifierCleanupComplete(verifier.process_lineage);
    if (scratchFixture.released)
      await assert.rejects(lstat(scratchFixture.path), { code: "ENOENT" });
  } catch (cause) {
    failures.push(cause);
  }

  const unverified = CATEGORIES.filter(
    (c) => !seenCategories.has(c) && (!options.only || c === options.only),
  );
  const failed = results.filter((r) => r.status !== "pass");
  const exitCode =
    failed.length + failures.length > 0 ? 1 : results.length === 0 ? 2 : 0;

  const header = [
    "# Nuitka real-artifact verification report (read-only; samples are never committed)",
    `Generated: ${new Date().toISOString()}`,
    `Environment: node ${process.version}, ${process.platform} ${process.arch}`,
    `Arguments: ${process.argv.slice(2).join(" ") || "(defaults)"}`,
    `Scan roots: ${scanRoots.join(", ") || "(none)"}`,
    `Artifacts: ${results.length}, failed/errored: ${failed.length}`,
    `Verifier lineage: ${verifier.process_lineage.status}`,
    `Scratch root: ${
      scratchFixture.released ? "released" : `kept at ${scratchRoot}`
    }`,
    "",
    "## Per-artifact results",
    "",
  ].join("\n");
  const body =
    results.length > 0
      ? results.map(formatResultLine).join("\n") + "\n"
      : "(no artifacts found)\n";
  const footer = [
    "",
    "## Unverified categories",
    "",
    unverified.length > 0
      ? unverified
          .map((c) => `- ${c}: unverified (no sample found on this machine)`)
          .join("\n")
      : "(none — all categories had samples)",
    "",
    ...(failures.length > 0
      ? [
          "## Run and cleanup failures",
          "",
          ...failures.map(
            (cause) => `- ${truncate(cause?.message ?? cause, 300)}`,
          ),
          "",
        ]
      : []),
    "These conclusions cover only the samples actually found on this machine;",
    "they are one-off local evidence, not a general support claim, and never enter CI.",
    "",
  ].join("\n");
  const report = header + body + footer;
  process.stdout.write(report);
  if (options.reportPath) {
    mkdirSync(resolve(options.reportPath, ".."), { recursive: true });
    writeFileSync(options.reportPath, report);
  }
  process.exitCode = exitCode;
}

function truncate(text, maxLength) {
  const line = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > maxLength ? `${line.slice(0, maxLength)}…` : line;
}

main().catch(async (error) => {
  process.stderr.write(`${error.message}\n`);
  // A failure before the scratch root existed leaves no cleanup to confirm;
  // an owner created by then is still closed.
  if (commands !== undefined) await commands.close().catch(() => {});
  process.exitCode = 2;
});
