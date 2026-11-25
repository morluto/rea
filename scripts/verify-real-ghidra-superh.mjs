import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseEvidence } from "../dist/domain/evidence.js";
import {
  requireMcpOperationResult,
  requireMcpOutput,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import {
  assertVerifierCleanupComplete,
  createVerifierRun,
  completeVerifierRun,
} from "./lib/verifier-run.mjs";
import { closeVerifierResources } from "./lib/verifier-cleanup.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";

if (process.argv.length !== 2)
  throw new Error("Usage: node scripts/verify-real-ghidra-superh.mjs");
if (!["linux", "darwin"].includes(process.platform))
  throw new Error(
    "superh raw-binary verification requires a Linux or macOS Ghidra host.",
  );
if (process.env.GHIDRA_INSTALL_DIR === undefined)
  throw new Error(
    "Set GHIDRA_INSTALL_DIR to a bring-your-own Ghidra installation.",
  );
const run = createVerifierRun();
const root = fileURLToPath(new URL("..", import.meta.url));
const bytes = Buffer.from(
  "000000100000100000000100000000004f22b005e0074f26000b000900090009000b7003" +
    "0009".repeat(110) +
    "4f22f010e02a4f26000b0009",
  "hex",
);
const sha256 = createHash("sha256").update(bytes).digest("hex");
assert.equal(
  sha256,
  "cae0523160aa3b5e4b2c2b30a9327ffaa3ea320c1d7e4a518f481bcf723d48e3",
);
const selection = {
  format: "raw-binary",
  architecture: "superh",
  architecture_variant: "sh-2e",
  base_address: "0x0",
};
const LANGUAGE = "SuperH:BE:32:SH-2A";
await mkdir(join(root, "build"), { recursive: true });
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-superh-proof-",
  private: false,
  parent: join(root, "build"),
});
const workspace = workspaceFixture.path;
const runtime = join(workspace, "runtime");
await mkdir(runtime);
const path = join(workspace, "image.bin");
await writeFile(path, bytes);
const entrypoint = join(root, "scripts", "rea.mjs");
const env = {
  ...process.env,
  TMPDIR: runtime,
  TMP: runtime,
  TEMP: runtime,
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "ghidra",
  REA_PROCESS_RUN_ID: run.run_id,
};
const commands = await createVerifierCommands();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint, "mcp"],
  env,
  stderr: "pipe",
});
const client = new Client({ name: "rea-real-superh-proof", version: "1" });
let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr = (stderr + chunk.toString()).slice(-65536);
});
let report;
let primaryFailure;
try {
  await client.connect(transport);
  const opened = await call("open_binary", {
    path,
    ...selection,
    provider_id: "ghidra",
  });
  assert.deepEqual(
    {
      architecture: opened.architecture,
      entry_point: opened.entry_point,
      base_address: opened.base_address,
      architecture_variant: opened.architecture_variant,
      vector_table_address: opened.vector_table_address,
    },
    {
      architecture: "superh",
      entry_point: "0x10",
      base_address: "0x0",
      architecture_variant: "sh-2e",
      vector_table_address: "0x0",
    },
  );
  const status = await call("binary_session");
  const image = evidence(await call("inspect_native_load_image"));
  const loaded = image.normalized_result;
  assert.equal(loaded.status, "verified", JSON.stringify(loaded));
  assert.equal(loaded.layout, "segments");
  assert.equal(loaded.version, 1);
  assert.equal(loaded.architecture_variant, "sh-2e");
  assert.equal(loaded.language_id, LANGUAGE);
  assert.equal(loaded.file_bytes, bytes.length);
  assert.deepEqual(loaded.segments, [
    {
      name: "image",
      address: "0x0",
      size: bytes.length,
      backing: { kind: "source-range", source: 0, offset: 0 },
    },
  ]);
  assert.deepEqual(loaded.entries, [
    { address: "0x10", role: "reset", basis: "vector-table" },
  ]);
  assert.deepEqual(loaded.vector_table, {
    address: "0x0",
    initial_stack_pointer: "0x00001000",
    reset_vector: "0x00000010",
  });
  assert.deepEqual(loaded.observations.entry_points, ["0x10"]);
  const parameters = image.analysis_profile.parameters;
  assert.equal(parameters.loader, "BinaryLoader");
  assert.equal(parameters.language_id, LANGUAGE);
  assert.equal(parameters.processor_labels, "not-applied");
  assert.equal(parameters.code_pointer_seeding, "sh-prologue-pointers-v1");
  assert.equal(parameters.entry_context, undefined);
  assert.deepEqual(parameters.raw_load, {
    version: 1,
    base_address: "0x0",
    architecture_variant: "sh-2e",
    vector_table_address: "0x0",
    entries: [{ address: "0x10", role: "reset", basis: "vector-table" }],
  });
  const memory = evidence(
    await call("read_bytes", { address: "0x0", length: bytes.length }),
  );
  assert.equal(memory.normalized_result.bytes_hex, bytes.toString("hex"));
  const procedures = evidence(await call("list_procedures"));

  assert.deepEqual(
    procedures.normalized_result.map((procedure) => procedure.address).sort(),
    ["0x10", "0x100", "0x20"],
  );
  const instruction = evidence(
    await call("inspect_native_instruction", { address: "0x12" }),
  );
  assert.equal(instruction.normalized_result.mnemonic, "bsr");
  assert.equal(instruction.normalized_result.flow.kind, "call");
  assert.deepEqual(instruction.normalized_result.flow.direct_destinations, [
    "0x20",
  ]);
  assert.ok(
    instruction.normalized_result.references.some(
      (reference) =>
        reference.call &&
        reference.type === "UNCONDITIONAL_CALL" &&
        reference.target_address === "0x20",
    ),
  );
  const fpu = evidence(
    await call("inspect_native_instruction", { address: "0x102" }),
  );
  assert.equal(fpu.normalized_result.mnemonic, "fadd");
  const pseudo = evidence(
    await call("procedure_pseudo_code", { procedure: "0x20" }),
  );
  assert.match(pseudo.normalized_result, /\+\s*(?:3|0x3)\b/u);
  const task = evidence(
    await call("procedure_pseudo_code", { procedure: "0x100" }),
  );
  assert.match(task.normalized_result, /return\s+(?:42|0x2a)\s*;/iu);
  const filePseudo = evidence(
    await call("procedure_pseudo_code", { procedure: "file-offset:0x20" }),
  );
  assert.equal(filePseudo.normalized_result, pseudo.normalized_result);
  assert.ok(
    filePseudo.locations.some(
      (location) => location.kind === "file-offset" && location.offset === 32,
    ),
  );
  for (const [overrides, reason, field] of [
    [
      { entry_point: "0x1001" },
      "raw-binary sh-2e entry_point 0x1001 must be 2-byte aligned",
      "entry_point",
    ],
    [
      { base_address: "0xfffffff0" },
      "raw-binary mapping from 0xfffffff0 must fit in the superh address width",
      "base_address",
    ],
    [
      { vector_table_address: "0x2" },
      "raw-binary vector table at 0x2 must be 4-byte aligned, as longword vector reads require",
      "vector_table_address",
    ],
  ]) {
    const rejected = await client.callTool({
      name: "open_binary",
      arguments: { path, ...selection, ...overrides },
    });
    const rejectedError = requireMcpToolError(rejected);
    assert.partialDeepStrictEqual(rejectedError, {
      code: "invalid_request",
      details: {
        path,
        reason,
        constraint: "load_selection_rejected",
        field,
      },
    });
    const preserved = await call("binary_session");
    assert.equal(preserved.analysis_run.run_id, status.analysis_run.run_id);
    assert.equal(preserved.entry_point, "0x10");
  }
  await call("close_binary");
  await client.ping();
  const { stdout } = await commands.exec(
    process.execPath,
    [
      entrypoint,
      "inspect-native-load-image",
      path,
      "--target-format",
      "raw-binary",
      "--architecture",
      "superh",
      "--architecture-variant",
      "sh-2e",
      "--base-address",
      "0x0",
      "--provider",
      "ghidra",
      "--json",
    ],
    { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  const cli = evidence(JSON.parse(stdout));
  assert.ok(
    cli.limitations.some((text) => text.includes("code pointers")),
    JSON.stringify(cli.limitations),
  );
  assert.deepEqual(cli.normalized_result, image.normalized_result);
  assert.equal(cli.analysis_profile.digest, image.analysis_profile.digest);
  const fileCli = await commands.exec(
    process.execPath,
    [
      entrypoint,
      "decompile",
      path,
      "--file-offset=0x20",
      "--target-format",
      "raw-binary",
      "--architecture",
      "superh",
      "--architecture-variant",
      "sh-2e",
      "--base-address",
      "0x0",
      "--provider",
      "ghidra",
      "--json",
    ],
    { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  const fileCliEvidence = evidence(JSON.parse(fileCli.stdout));
  assert.equal(fileCliEvidence.normalized_result, filePseudo.normalized_result);
  assert.deepEqual(fileCliEvidence.locations, filePseudo.locations);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(
    (await readdir(runtime)).filter((name) => name.startsWith("rea-ghidra-")),
    [],
    "Owned Ghidra runtime survived close",
  );
  report = {
    ok: true,
    mocked: false,
    lane: "ghidra-superh",
    host: process.platform,
    provider: image.provider,
    target: {
      sha256,
      bytes: bytes.length,
      architecture: "superh",
      architecture_variant: "sh-2e",
      base: "0x0",
      reset_entry: "0x10",
    },
    cli_mcp_load_image_parity: true,
    instructions_and_call_reference: true,
    reset_vector_entry: true,
    pointer_table_procedure: true,
    sh2e_fpu_decoding: true,
    decompilation: true,
    file_offset_decompilation_cli_mcp: true,
    misaligned_entry_preserves_session: true,
    invalid_mapping_preserves_session: true,
    source_unchanged: true,
    runtime_cleanup: "complete",
  };
} catch (cause) {
  if (stderr) process.stderr.write(stderr);
  primaryFailure = cause;
} finally {
  const shutdownFailures = [];
  try {
    await closeVerifierResources([
      () => client.close(),
      () => transport.close(),
    ]);
  } catch (cause) {
    shutdownFailures.push(
      ...(cause instanceof AggregateError ? cause.errors : [cause]),
    );
  }
  try {
    await workspaceFixture.closeEarly([() => commands.close()]);
  } catch (cause) {
    shutdownFailures.push(
      ...(cause instanceof AggregateError ? cause.errors : [cause]),
    );
  }
  if (shutdownFailures.length > 0) {
    const shutdown =
      shutdownFailures.length === 1
        ? shutdownFailures[0]
        : new AggregateError(shutdownFailures, "superh shutdown failed");
    primaryFailure =
      primaryFailure === undefined
        ? shutdown
        : new AggregateError(
            [primaryFailure, shutdown],
            "superh verification and shutdown both failed",
          );
  }
}
if (primaryFailure === undefined) {
  try {
    const survivors = await readdir(runtime);
    if (survivors.length > 0)
      primaryFailure = workspaceFixture.retainedError(
        `Runtime resources survived server shutdown (${survivors.join(", ")}); retained workspace: ${workspace}`,
      );
  } catch (cause) {
    primaryFailure = cause;
  }
}
const verifierRun = await completeVerifierRun(run);
try {
  assertVerifierCleanupComplete(verifierRun.process_lineage);
} catch (cause) {
  throw workspaceFixture.retainedError(
    `Cleanup unverified; retained diagnostic workspace: ${workspace}`,
    { cause: primaryFailure ?? cause },
  );
}
if (primaryFailure !== undefined)
  throw workspaceFixture.retainedError(
    `superh verification failed; retained workspace: ${workspace}`,
    { cause: primaryFailure },
  );
await workspaceFixture.release();
process.stdout.write(
  JSON.stringify({ verifier_run: verifierRun, ...report }) + "\n",
);

async function call(name, args = {}) {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 240000 },
  );
  if (["open_binary", "binary_session", "close_binary"].includes(name))
    return requireMcpOperationResult(result, name);
  return requireMcpOutput(result, name);
}

function evidence(value) {
  const result = parseEvidence(value);
  assert.equal(result.subject.identity.sha256, sha256);
  assert.equal(result.subject.identity.architecture, "superh");
  assert.equal(result.subject.identity.format, "raw-binary");
  return result;
}
