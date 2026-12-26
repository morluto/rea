#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEvidence } from "../dist/domain/evidence.js";
import { parseAnalysisSnapshot } from "../dist/domain/analysisSnapshot.js";
import { functionDossierSchema } from "../dist/domain/native/functionDossier.js";
import { requireVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import {
  createGhidraVerifierMcpOperations,
  createGhidraVerifierMcpSession,
} from "./lib/ghidra-verifier-mcp.mjs";
import { openGhidraVerifierWorkspace } from "./lib/ghidra-verifier-workspace.mjs";
import { requireMcpOperationResult } from "./lib/mcp-verifier-results.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import {
  assertVerifierCleanupComplete,
  createVerifierRun,
  completeVerifierRun,
} from "./lib/verifier-run.mjs";

if (process.argv.length !== 2)
  throw new Error("Usage: node scripts/verify-real-ghidra-psx.mjs");
if (!["linux", "darwin"].includes(process.platform))
  throw new Error(
    "PS-X EXE verification requires a Linux or macOS Ghidra host",
  );

const installation = await requireVerifierGhidraInstallation(process.env);
const run = createVerifierRun();
const { workspaceFixture, workspace, env } = await openGhidraVerifierWorkspace(
  "rea-psx-proof-",
  installation,
  run.run_id,
);
const commands = await createVerifierCommands();
const path = join(workspace, "source-owned.psx");
const snapshotPath = join(workspace, "snapshot.json");
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const bytes = Buffer.alloc(4096);
bytes.write("PS-X EXE");
for (const [offset, value] of [
  [0x10, 0x80010010],
  [0x14, 0x80010100],
  [0x18, 0x80010000],
  [0x1c, 2048],
  [0x28, 0x80010800],
  [0x2c, 64],
  [0x30, 0x801fff00],
  [0x34, 0xf0],
])
  bytes.writeUInt32LE(value, offset);
[0x24820001, 0x03e00008, 0].forEach((word, i) =>
  bytes.writeUInt32LE(word, 0x810 + i * 4),
);
const sha256 = createHash("sha256").update(bytes).digest("hex");

let completed;
let evidenceId;
try {
  await withVerifierCleanup(async () => {
    await writeFile(path, bytes);
    const { client, transport } = createGhidraVerifierMcpSession(
      entrypoint,
      env,
      "rea-psx-proof",
    );
    const { connect, decodedCall } = createGhidraVerifierMcpOperations(client, {
      timeout: 180000,
    });
    const call = decodedCall(requireMcpOperationResult);
    const entry = await withVerifierCleanup(async () => {
      await connect(transport);
      const target = await call("open_binary", { path, provider_id: "ghidra" });
      assert.equal(target.sha256, sha256);
      assert.equal(target.format, "psx-exe");
      assert.equal(target.architecture, "mips");
      assert.equal(target.entry_point, "0x80010010");
      const memory = await call("read_bytes", {
        address: "0x80010010",
        length: 12,
      });
      const captured = bytes.subarray(0x810, 0x81c).toString("hex");
      assert.equal(memory.bytes_hex, captured);
      const mapping = await call("address_to_file_offset", {
        address: "0x80010010",
      });
      assert.equal(mapping.file_offset, 0x810);
      const instruction = await call("inspect_native_instruction", {
        address: "0x80010010",
      });
      assert.equal(instruction.status, "decoded");
      assert.equal(instruction.mnemonic?.toLowerCase(), "addiu");
      assert.equal(instruction.bytes, "01008224");
      assert.equal(instruction.length, 4);
      const image = (
        await call("inspect_native_load_image", { detail: "complete" })
      ).observations;
      assert.equal(image.language_id, "MIPS:LE:32:default");
      assert.equal(image.compiler_spec_id, "default");
      assert.equal(image.source_files.length, 1);
      assert.equal(image.source_files[0]?.original_sha256, sha256);
      assert.equal(image.source_files[0]?.size, bytes.length);
      const payload = image.mappings.find((row) => row.block === "psx_payload");
      assert.ok(payload);
      assert.equal(BigInt(payload.start), 0x80010000n);
      assert.equal(payload.length, 0x800);
      assert.equal(payload.file_offset, 0x800);
      assert.equal(
        payload.sha256,
        createHash("sha256").update(bytes.subarray(0x800)).digest("hex"),
      );
      const bss = image.mappings.find((row) => row.block === "psx_bss");
      assert.ok(bss);
      assert.equal(BigInt(bss.start), 0x80010800n);
      assert.equal(BigInt(bss.end), 0x8001083fn);
      assert.equal(bss.length, 64);
      assert.equal(bss.initialized, false);
      assert.equal(bss.file_offset, null);
      const context = image.entry_context.find(
        (row) => BigInt(row.address) === 0x80010010n,
      );
      assert.ok(context);
      assert.equal(
        context.registers.find((row) => row.name === "gp")?.value_hex,
        "0x80010100",
      );
      assert.equal(
        context.registers.find((row) => row.name === "sp")?.value_hex,
        "0x801ffff0",
      );
      assert.equal(
        context.registers.find((row) => row.name === "fp")?.value_hex,
        "0x801ffff0",
      );
      const dossier = functionDossierSchema.parse(
        await call("analyze_function", {
          procedure: "0x80010010",
          detail: "complete",
        }),
      );
      assert.ok(dossier.pseudocode.trim().length);
      await call("close_binary", { snapshot_path: snapshotPath });
      const snapshot = parseAnalysisSnapshot(
        JSON.parse(await readFile(snapshotPath, "utf8")),
      );
      assert.equal(snapshot.target.identity.format, "psx-exe");
      assert.equal(snapshot.target.identity.sha256, sha256);
      const committed = snapshot.binding?.analysis_profile?.parameters;
      assert.ok(committed);
      assert.equal(committed.language_id, "MIPS:LE:32:default");
      assert.deepEqual(committed.psx_exe, {
        fileBytes: bytes.length,
        text: { address: 0x80010000, offset: 0x800, size: 0x800 },
        bss: { address: 0x80010800, size: 64 },
        entryPoint: 0x80010010,
        globalPointer: 0x80010100,
        stackPointer: 0x801ffff0,
      });
      await call("open_binary", {
        path,
        provider_id: "ghidra",
        snapshot_path: snapshotPath,
      });
      assert.equal(
        (await call("read_bytes", { address: "0x80010010", length: 12 }))
          .bytes_hex,
        captured,
      );
      await call("close_binary");
      return dossier.procedure.address;
    }, [() => client.close(), () => transport.close()]);
    const cli = await commands.exec(
      process.execPath,
      [
        entrypoint,
        "function",
        path,
        "0x80010010",
        "--provider",
        "ghidra",
        "--detail",
        "complete",
        "--json",
      ],
      { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
    );
    const evidence = parseEvidence(JSON.parse(cli.stdout));
    assert.equal(evidence.subject?.identity.sha256, sha256);
    assert.equal(evidence.subject?.identity.format, "psx-exe");
    assert.equal(
      functionDossierSchema.parse(evidence.normalized_result).procedure.address,
      entry,
    );
    evidenceId = evidence.evidence_id;
    assert.deepEqual(await readFile(path), bytes);
  }, [
    async () => {
      await workspaceFixture.closeEarly([() => commands.close()]);
      completed = await completeVerifierRun(run);
      assertVerifierCleanupComplete(completed.process_lineage);
    },
  ]);
} catch (cause) {
  throw workspaceFixture.retainedError(
    `PS-X EXE verification failed; retained workspace: ${workspace}`,
    { cause },
  );
}
assert.ok(completed, "Verifier completion was not observed");
await workspaceFixture.release();
console.log(
  JSON.stringify(
    {
      ...completed,
      lane: "psx-exe-r3000a-static-v1",
      provider_version: installation.providerVersion,
      sha256,
      evidence_id: evidenceId,
      entry: "0x80010010",
      source_file_offset: 0x810,
      snapshot_replay: true,
    },
    null,
    2,
  ),
);
