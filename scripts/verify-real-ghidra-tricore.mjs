import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseEvidence } from "../dist/domain/evidence.js";
import {
  completeEvidenceCliArguments,
  completeEvidenceClient,
} from "./lib/complete-evidence.mjs";
import { requireVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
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
  throw new Error("Usage: node scripts/verify-real-ghidra-tricore.mjs");
// Windows Ghidra P0 admits PE and raw 6502 only; TriCore ELF runs on Linux/macOS hosts.
if (!["linux", "darwin"].includes(process.platform))
  throw new Error(
    "TriCore ELF verification requires a Linux or macOS Ghidra host.",
  );
const installation = await requireVerifierGhidraInstallation(process.env);

/**
 * Build a deterministic 0x110-byte little-endian TriCore ELF32 executable:
 *   e_type = ET_EXEC (2), e_machine = EM_TRICORE (44),
 *   e_flags = EF_TRICORE_V1_6 (0x00400000 -> tricore:LE:32:tc29x, cspec default),
 *   e_entry = 0x80000000, PT_LOAD offset 0x100 -> vaddr 0x80000000 (14 bytes RX):
 *     0x80000000: 82 74       mov  d4, #0x7
 *     0x80000002: 5c 03       call 0x80000008
 *     0x80000004: 00 90       ret
 *     0x80000006: 00 00       nop
 *     0x80000008: 8b 34 00 20 add  d2, d4, #0x3
 *     0x8000000c: 00 90       ret
 */
function buildTriCoreElf(opts = {}) {
  const byteOrder = opts.byteOrder ?? "little";
  const elfType = opts.type ?? 2;
  const flags = opts.flags ?? 0x0040_0000;
  const buf = Buffer.alloc(0x110, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 1; // ELFCLASS32
  buf[5] = byteOrder === "big" ? 2 : 1;
  buf[6] = 1; // EV_CURRENT
  if (byteOrder === "big") {
    buf.writeUInt16BE(elfType, 16);
    buf.writeUInt16BE(44, 18);
    buf.writeUInt32BE(1, 20);
    buf.writeUInt32BE(0x8000_0000, 24);
    buf.writeUInt32BE(52, 28);
    buf.writeUInt32BE(flags >>> 0, 36);
    buf.writeUInt16BE(52, 40);
    buf.writeUInt16BE(32, 42);
    buf.writeUInt16BE(1, 44);
    return buf;
  }
  buf.writeUInt16LE(elfType, 16);
  buf.writeUInt16LE(44, 18);
  buf.writeUInt32LE(1, 20);
  buf.writeUInt32LE(0x8000_0000, 24);
  buf.writeUInt32LE(52, 28);
  buf.writeUInt32LE(0, 32);
  buf.writeUInt32LE(flags >>> 0, 36);
  buf.writeUInt16LE(52, 40);
  buf.writeUInt16LE(32, 42);
  buf.writeUInt16LE(1, 44);
  buf.writeUInt32LE(1, 52); // PT_LOAD
  buf.writeUInt32LE(0x100, 56);
  buf.writeUInt32LE(0x8000_0000, 60);
  buf.writeUInt32LE(0x8000_0000, 64);
  buf.writeUInt32LE(14, 68);
  buf.writeUInt32LE(14, 72);
  buf.writeUInt32LE(5, 76); // PF_R | PF_X
  buf.writeUInt32LE(0x100, 80);
  Buffer.from("82745c03009000008b3400200090", "hex").copy(buf, 0x100);
  return buf;
}

const run = createVerifierRun();
const root = fileURLToPath(new URL("..", import.meta.url));
const bytes = buildTriCoreElf();
const sha256 = createHash("sha256").update(bytes).digest("hex");
assert.equal(
  sha256,
  "892c0e0fa6ada87af976442d4de68c7844c4fec14b2978a654b6600ddc1ab524",
);
const codeHex = "82745c03009000008b3400200090";

await mkdir(join(root, "build"), { recursive: true });
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-tricore-proof-",
  private: false,
  parent: join(root, "build"),
});
const workspace = workspaceFixture.path;
const runtime = join(workspace, "runtime");
await mkdir(runtime);
const path = join(workspace, "aurix_tc29x.elf");
const relPath = join(workspace, "relocatable.o");
await writeFile(path, bytes);
await writeFile(relPath, buildTriCoreElf({ type: 1 }));
const entrypoint = join(root, "scripts", "rea.mjs");
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  TMPDIR: runtime,
  TMP: runtime,
  TEMP: runtime,
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "ghidra",
  REA_PROCESS_RUN_ID: run.run_id,
  GHIDRA_INSTALL_DIR: installation.installDir,
  JAVA_HOME: installation.javaHome,
  HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
};
for (const setting of ["GHIDRA_HEADLESS_MAXMEM", "GHIDRA_MAXMEM"]) {
  if (process.env[setting] !== undefined) env[setting] = process.env[setting];
}
const commands = await createVerifierCommands();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint, "mcp"],
  env,
  stderr: "pipe",
});
const client = completeEvidenceClient(
  new Client({ name: "rea-real-tricore-proof", version: "1" }),
);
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
    provider_id: "ghidra",
  });
  assert.equal(opened.architecture, "tricore");
  const status = await call("binary_session");
  const image = evidence(await call("inspect_native_load_image"));
  assert.equal(image.subject.identity.architecture, "tricore");
  assert.equal(
    image.normalized_result.observations.language_id,
    "tricore:LE:32:tc29x",
  );
  assert.equal(
    image.normalized_result.observations.compiler_spec_id,
    "default",
  );
  assert.equal(
    image.analysis_profile.parameters.language_id,
    "tricore:LE:32:tc29x",
  );
  assert.equal(image.analysis_profile.parameters.compiler_spec_id, "default");
  assert.equal(
    image.analysis_profile.parameters.tricore_support_lane,
    "elf32-le-exec-v1.6-tc29x",
  );

  const memory = evidence(
    await call("read_bytes", { address: "0x80000000", length: 14 }),
  );
  assert.equal(memory.normalized_result.bytes_hex, codeHex);

  const procedures = evidence(await call("list_procedures"));
  assert.deepEqual(procedures.normalized_result.map((p) => p.address).sort(), [
    "0x80000000",
    "0x80000008",
  ]);

  const callIns = evidence(
    await call("inspect_native_instruction", { address: "0x80000002" }),
  );
  assert.equal(callIns.normalized_result.mnemonic, "call");
  assert.equal(callIns.normalized_result.flow.kind, "call");
  assert.deepEqual(callIns.normalized_result.flow.direct_destinations, [
    "0x80000008",
  ]);

  const addIns = evidence(
    await call("inspect_native_instruction", { address: "0x80000008" }),
  );
  assert.equal(addIns.normalized_result.mnemonic, "add");

  const pseudo = evidence(
    await call("procedure_pseudo_code", { procedure: "0x80000008" }),
  );
  assert.match(pseudo.normalized_result, /\+\s*(?:3|0x3)\b/u);

  const rejected = await client.callTool({
    name: "open_binary",
    arguments: { path: relPath, provider_id: "ghidra" },
  });
  const rejectedError = requireMcpToolError(rejected);
  assert.equal(rejectedError.code, "architecture_unsupported");
  const preserved = await call("binary_session");
  assert.equal(preserved.analysis_run.run_id, status.analysis_run.run_id);

  await call("close_binary");
  await client.ping();

  const { stdout } = await commands.exec(
    process.execPath,
    [
      entrypoint,
      ...(await completeEvidenceCliArguments([
        "inspect-native-load-image",
        path,
        "--provider",
        "ghidra",
        "--json",
      ])),
    ],
    { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  const cli = evidence(JSON.parse(stdout));
  assert.deepEqual(cli.normalized_result, image.normalized_result);
  assert.equal(cli.analysis_profile.digest, image.analysis_profile.digest);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(
    (await readdir(runtime)).filter((name) => name.startsWith("rea-ghidra-")),
    [],
    "Owned Ghidra runtime survived close",
  );
  report = {
    ok: true,
    mocked: false,
    lane: "ghidra-tricore",
    host: process.platform,
    provider: image.provider,
    target: {
      sha256,
      bytes: bytes.length,
      architecture: "tricore",
      entry: "0x80000000",
    },
    cli_mcp_load_image_parity: true,
    instructions_and_call_reference: true,
    decompilation: true,
    relocatable_rejected_preserves_session: true,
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
        : new AggregateError(shutdownFailures, "TriCore shutdown failed");
    primaryFailure =
      primaryFailure === undefined
        ? shutdown
        : new AggregateError(
            [primaryFailure, shutdown],
            "TriCore verification and shutdown both failed",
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
    `TriCore verification failed; retained workspace: ${workspace}`,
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
  assert.equal(result.subject.identity.architecture, "tricore");
  assert.equal(result.subject.identity.format, "elf");
  return result;
}
