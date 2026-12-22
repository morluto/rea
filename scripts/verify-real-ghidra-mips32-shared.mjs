#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "./lib/verifier-file-sha256.mjs";
import { parseBinaryTarget } from "../dist/application/BinaryTargetResolver.js";
import { parseEvidence } from "../dist/domain/evidence.js";
import { parseAnalysisSnapshot } from "../dist/domain/analysisSnapshot.js";
import { functionDossierSchema } from "../dist/domain/native/functionDossier.js";
import { requireVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import { buildMipsSharedFixture } from "../tests/conformance/ghidra/mips-fixture.mjs";
import {
  assertMipsSharedLoad,
  inspectMipsSharedReadelf,
  mipsSharedPlacementDelta,
} from "../tests/conformance/ghidra/mips-shared-checks.mjs";
import {
  assertReplay,
  createGhidraVerifierMcpOperations,
  createGhidraVerifierMcpSession,
} from "./lib/ghidra-verifier-mcp.mjs";
import { requireMcpOperationResult } from "./lib/mcp-verifier-results.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import {
  createVerifierRun,
  finalizeVerifierFixtureRun,
} from "./lib/verifier-run.mjs";
import { openGhidraVerifierWorkspace } from "./lib/ghidra-verifier-workspace.mjs";
import { requireLaneToolchain } from "../tests/conformance/ghidra/fixture-toolchain.mjs";
import { completeEvidenceCliArguments } from "./lib/complete-evidence.mjs";

if (process.argv.length > 2)
  throw new Error("Usage: node scripts/verify-real-ghidra-mips32-shared.mjs");
if (!["linux", "darwin"].includes(process.platform))
  throw new Error(
    "MIPS verification requires a supported Linux/macOS Ghidra host",
  );
const installation = await requireVerifierGhidraInstallation(process.env);
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const run = createVerifierRun();
await requireLaneToolchain("mips");
const { workspaceFixture, workspace, env } = await openGhidraVerifierWorkspace(
  "rea-mips32-shared-proof-",
  installation,
  run.run_id,
);
const commands = await createVerifierCommands();
const commandInterruption = bindVerifierCommandInterruption(commands);
const execOwned = commandInterruption.exec;
const { untilInterrupted, throwIfInterrupted } = commandInterruption;

async function loadedWords(call, independent, delta, byteOrder) {
  const addresses = new Set();
  for (const relocation of independent.relocations)
    if (relocation.type !== 0) addresses.add(relocation.address);
  const got = independent.dynamic.get("PLTGOT");
  const entries =
    independent.dynamic.get("MIPS_LOCAL_GOTNO") +
    independent.dynamic.get("MIPS_SYMTABNO") -
    independent.dynamic.get("MIPS_GOTSYM");
  for (let index = 0; index < entries; index += 1)
    addresses.add(got + index * 4);
  const words = new Map();
  for (const address of addresses) {
    const place = BigInt(address) + delta;
    const read = await call("read_bytes", {
      address: `0x${place.toString(16)}`,
      length: 4,
    });
    assert.equal(read.returned_bytes, 4, `read_bytes at ${place}`);
    const bytes = Buffer.from(read.bytes_hex, "hex");
    words.set(
      place,
      byteOrder === "little" ? bytes.readUInt32LE(0) : bytes.readUInt32BE(0),
    );
  }
  return words;
}

const EXPECTED_LOAD = {
  shared: {
    rel32_local: 1,
    rel32_defined: 1,
    rel32_external: 1,
    got_local: 2,
    got_defined: 2,
    got_external: 3,
    tls: [38, 39, 47],
  },
  pie: {
    rel32_local: 2,
    rel32_defined: 0,
    rel32_external: 1,
    got_local: 3,
    got_defined: 0,
    got_external: 2,
    tls: [47],
  },
};

async function verifyFixture(byteOrder, softFloat, kind) {
  const pie = kind === "pie";
  const expectedLoad = EXPECTED_LOAD[kind];
  const fixture = await buildMipsSharedFixture(
    workspace,
    byteOrder,
    softFloat,
    execOwned,
    pie,
  );
  const independent = await inspectMipsSharedReadelf(
    fixture.path,
    byteOrder,
    fixture.float_abi,
    execOwned,
  );
  const resolved = await parseBinaryTarget(fixture.path);
  if (!resolved.ok) throw resolved.error;
  const { sharedLoad, ...declared } = resolved.value.mips;
  assert.equal(independent.declaresPie, pie, "readelf DF_1_PIE");
  assert.equal(independent.declaresInterpreter, pie, "readelf PT_INTERP");
  assert.deepEqual(
    declared,
    { ...independent.mips, ...(pie ? { hasInterpreter: true } : {}) },
    "REA ELF/ABI interpretation disagrees with GNU readelf",
  );
  const { loadAddresses, ...relocationFacts } = sharedLoad;
  assert.deepEqual(relocationFacts, {
    status: "complete",
    ...(pie ? { declaresPie: true } : {}),
    relocationCount: independent.relocations.length,
    relocationTypes: [
      ...new Set(independent.relocations.map((item) => item.type)),
    ].sort((left, right) => left - right),
    symbolRelativeCount: independent.relocations.filter(
      (item) => item.type === 3 && item.symbolIndex !== 0,
    ).length,
    prelinkBase: null,
  });
  assert.deepEqual(
    loadAddresses.map((load) => load.virtualAddress),
    independent.loads.map((load) => load.address),
    "REA PT_LOAD facts disagree with GNU readelf",
  );
  assert.ok(loadAddresses.every((load) => load.headerIndex < 20));
  assert.equal(resolved.value.sha256, fixture.sha256);
  const label = `${byteOrder}${softFloat ? "-soft-float" : ""}-${kind}`;
  const snapshotPath = join(workspace, `${label}.snapshot.json`);
  const { client, transport, readStderr } = createGhidraVerifierMcpSession(
    entrypoint,
    env,
    "rea-real-mips32-shared-proof",
  );
  const call = createGhidraVerifierMcpOperations(client, {
    timeout: 180000,
    signal: commandInterruption.signal,
  }).decodedCall(requireMcpOperationResult, throwIfInterrupted);
  try {
    await untilInterrupted(
      client.connect(transport, { signal: commandInterruption.signal }),
    );
    const target = await call("open_binary", {
      path: fixture.path,
      provider_id: "ghidra",
    });
    assert.equal(target.architecture, "mips");
    assert.equal(target.sha256, fixture.sha256);
    const image = (await call("inspect_native_load_image")).observations;
    assert.equal(
      image.language_id,
      `MIPS:${byteOrder === "little" ? "LE" : "BE"}:32:default`,
    );
    assert.equal(image.source_files.length, 1);
    assert.equal(image.source_files[0].original_sha256, fixture.sha256);
    const names = await call("list_names");
    const fileBytes = await readFile(fixture.path);
    const delta = mipsSharedPlacementDelta(independent, image.mappings);
    assert.equal(delta, 0n, "Placement at the ELF link addresses");
    const coverage = assertMipsSharedLoad({
      facts: independent,
      fileBytes,
      mappings: image.mappings,
      ghidraRelocations: image.relocations,
      words: await loadedWords(call, independent, delta, byteOrder),
      names,
      byteOrder,
    });
    assert.equal(coverage.rel32_local, expectedLoad.rel32_local, "Local REL32");
    assert.equal(
      coverage.rel32_defined,
      expectedLoad.rel32_defined,
      "REL32 to an exported function",
    );
    assert.equal(
      coverage.rel32_external,
      expectedLoad.rel32_external,
      "REL32 to an import",
    );
    assert.equal(coverage.tls, expectedLoad.tls.length, "TLS slots");
    assert.deepEqual(
      [
        ...new Set(
          independent.relocations
            .map((item) => item.type)
            .filter((type) => type >= 38),
        ),
      ].sort((left, right) => left - right),
      expectedLoad.tls,
      "Fixture declares its TLS relocation types",
    );
    assert.equal(
      coverage.got_defined,
      expectedLoad.got_defined,
      "Global GOT entries for definitions",
    );
    assert.equal(
      coverage.got_external,
      expectedLoad.got_external,
      "Global GOT entries for imports",
    );
    assert.equal(
      coverage.got_local,
      expectedLoad.got_local,
      "Local GOT page entries",
    );
    assert.ok(
      coverage.got_local_zero > 0,
      "Zero-valued non-reserved GOT page entry",
    );
    const procedures = await call("list_procedures");
    const named = (name) => {
      const found = procedures.filter((item) => item.value === name);
      assert.equal(found.length, 1, `Procedure ${name}`);
      return found[0].address;
    };
    const entry = named("rea_mips_so_entry");
    const dossier = functionDossierSchema.parse(
      await call("analyze_function", { procedure: entry, detail: "complete" }),
    );
    assert.equal(
      dossier.pseudocode.match(/\brea_mips_so_external\(/gu)?.length,
      2,
      "Calls to the import through the GOT and through its REL32 pointer",
    );
    assert.match(dossier.pseudocode, /\brea_mips_so_local\(/u);
    assert.match(dossier.pseudocode, /\b_?rea_mips_so_external_data\b/u);
    if (!pie) assert.match(dossier.pseudocode, /\b__tls_get_addr\(/u);
    assert.doesNotMatch(dossier.pseudocode, /\(\*\(code \*\)PTR_/u);
    assert.doesNotMatch(dossier.pseudocode, /\(\*\(code \*\)0x/u);
    assert.doesNotMatch(dossier.pseudocode, /\bin_f\d+\b/u);
    await call("close_binary", { snapshot_path: snapshotPath });
    const snapshot = parseAnalysisSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    );
    const parameters = snapshot.binding.analysis_profile.parameters;
    assert.equal(parameters.mips_elf.type, 3);
    assert.equal(
      parameters.mips_support_lane,
      "elf32-dyn-o32-arch32r2-standard",
    );
    assert.equal(parameters.mips_elf.shared_load.status, "complete");
    assert.deepEqual(parameters.elf_image_base, {
      offset: "0x0",
      selection: "elf-link-base",
    });
    assert.equal(
      parameters.mips_soft_float_storage,
      softFloat ? "o32-soft-float-prototype-v1" : undefined,
    );
    await assertReplay(call, fixture.path, snapshotPath, procedures);
    const cli = await execOwned(
      process.execPath,
      [
        entrypoint,
        ...(await completeEvidenceCliArguments([
          "function",
          fixture.path,
          "rea_mips_so_entry",
          "--provider",
          "ghidra",
          "--json",
        ])),
      ],
      { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
    );
    const evidence = parseEvidence(JSON.parse(cli.stdout));
    assert.equal(evidence.subject?.identity.architecture, "mips");
    assert.equal(evidence.subject?.identity.sha256, fixture.sha256);
    for (const caveat of [
      pie ? "MIPS32 position-independent executable:" : "MIPS32 shared ELF:",
      "External GOT bindings remain unverified",
      "TLS relocations",
    ])
      assert.ok(
        evidence.limitations.some((item) => item.includes(caveat)),
        `Evidence limitation: ${caveat}`,
      );
    assert.equal(
      parameters.mips_elf.shared_load.declares_pie,
      pie ? true : undefined,
    );
    assert.equal(
      functionDossierSchema.parse(evidence.normalized_result).procedure.address,
      dossier.procedure.address,
    );
    assert.equal(
      await sha256File(fixture.path),
      fixture.sha256,
      "Analysis modified the source library",
    );
    return {
      ...fixture,
      independent_reader: {
        command: independent.command,
        version: independent.version,
      },
      effective_language: image.language_id,
      load_coverage: coverage,
      procedures: procedures.length,
      status: "passed",
    };
  } catch (cause) {
    throw new Error(
      `MIPS ${label} image verification failed; MCP stderr: ${readStderr()}`,
      { cause },
    );
  } finally {
    try {
      await client.close();
    } finally {
      await transport.close();
    }
  }
}

const reports = [];
let primaryFailure;
try {
  for (const [byteOrder, softFloat, kind] of [
    ["little", false, "shared"],
    ["big", false, "shared"],
    ["little", true, "shared"],
    ["little", false, "pie"],
    ["big", false, "pie"],
  ])
    reports.push(await verifyFixture(byteOrder, softFloat, kind));
} catch (cause) {
  primaryFailure = cause;
}
const completed = await finalizeVerifierFixtureRun({
  run,
  workspaceFixture,
  closeCommands: () => commands.close(),
  commandInterruption,
  primaryFailure,
  label: "MIPS32 shared-library",
  commandLabel: "MIPS32 shared",
});
console.log(JSON.stringify({ ...completed, fixtures: reports }, null, 2));
