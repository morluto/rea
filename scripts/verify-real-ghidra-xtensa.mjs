#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parseBinaryTarget } from "../dist/application/BinaryTargetResolver.js";
import { SUPPORTED_GHIDRA_VERSION } from "../dist/ghidra/GhidraReleasePolicy.js";
import { parseAnalysisSnapshot } from "../dist/domain/analysisSnapshot.js";
import { parseEvidence } from "../dist/domain/evidence.js";
import { functionDossierSchema } from "../dist/domain/native/functionDossier.js";
import { canonicalOutputSchema } from "./lib/canonical-output-schema.mjs";
import { inspectVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import {
  assertXtensaCFixturePseudocode,
  assertXtensaFixtureInstructions,
  assertXtensaFixturePseudocode,
  inspectXtensaReadelf,
  XTENSA_COMPILER_SPEC,
  XTENSA_LANGUAGE,
} from "../tests/conformance/ghidra/xtensa-checks.mjs";
import {
  buildXtensaCFixture,
  mutateXtensaFixture,
  writeXtensaFixture,
  XTENSA_C_FIXTURE_VALUES,
  XTENSA_FIXTURE_ADDEND,
  XTENSA_FIXTURE_INSTRUCTIONS,
  XTENSA_FIXTURE_LITERAL,
  XTENSA_FIXTURE_SYMBOLS,
} from "../tests/conformance/ghidra/xtensa-fixture.mjs";
import {
  mcpTextValue,
  requireMcpLifecycleResult,
  requireMcpOutput,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { requireLaneToolchain } from "../tests/conformance/ghidra/fixture-toolchain.mjs";

// Optional cross-target lane. No tool acquisition and no target execution.
if (process.argv.length !== 2)
  throw new Error("Usage: node scripts/verify-real-ghidra-xtensa.mjs");
if (!["linux", "darwin"].includes(process.platform))
  throw new Error("This optional lane requires a Linux/macOS Ghidra host.");
if (process.env.GHIDRA_INSTALL_DIR === undefined)
  throw new Error("Missing prerequisite: caller-supplied GHIDRA_INSTALL_DIR");
for (const key of ["REA_GHIDRA_LANGUAGE_ID", "REA_GHIDRA_COMPILER_SPEC_ID"])
  if (process.env[key] !== undefined)
    throw new Error(
      `Unset ${key}: this lane verifies the header-selected language.`,
    );
const installation = await inspectVerifierGhidraInstallation({
  environment: process.env,
  installDir: process.env.GHIDRA_INSTALL_DIR,
  ...(process.env.JAVA_HOME === undefined
    ? {}
    : { javaHome: process.env.JAVA_HOME }),
});
assert.equal(installation.status, "available", JSON.stringify(installation));
assert.equal(installation.providerVersion, SUPPORTED_GHIDRA_VERSION);

const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const run = createVerifierRun();
// Refuse a host without the independent reader before allocating anything.
await requireLaneToolchain("xtensa");
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-xtensa-proof-",
  // Ghidra children use the workspace as TMPDIR; a plain root admits them on every host.
  private: false,
});
const workspace = workspaceFixture.path;
// A failed run keeps its workspace for diagnosis; the fixture records why.
const retainWorkspace = (message, options) => {
  workspaceFixture.retain(message);
  return new Error(message, options);
};
const runtime = join(workspace, "runtime");
await mkdir(runtime);
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  TMPDIR: runtime,
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "ghidra",
  REA_PROCESS_RUN_ID: run.run_id,
  GHIDRA_INSTALL_DIR: installation.installDir,
  JAVA_HOME: installation.javaHome,
};
for (const key of ["GHIDRA_HEADLESS_MAXMEM", "GHIDRA_MAXMEM"])
  if (process.env[key] !== undefined) env[key] = process.env[key];
// Every compiler, readelf and CLI command runs as an owned process tree with a
// deadline; a terminal signal stops that tree.
const commands = await createVerifierCommands();
const commandInterruption = bindVerifierCommandInterruption(commands);
const owned = { exec: commandInterruption.exec };
const { untilInterrupted } = commandInterruption;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint, "mcp"],
  env,
  stderr: "pipe",
});
const client = new Client({ name: "rea-real-xtensa-proof", version: "1" });
let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr = (stderr + chunk.toString()).slice(-65536);
});
const hex = (value) => `0x${value.toString(16)}`;

const reports = [];
let failure;
try {
  await untilInterrupted(
    client.connect(transport, { signal: commandInterruption.signal }),
  );
  const catalog = await untilInterrupted(
    client.listTools(undefined, { signal: commandInterruption.signal }),
  );
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  const validators = new Map();
  for (const tool of catalog.tools) {
    const schema = canonicalOutputSchema(tool.name);
    assert.ok(
      ajv.validateSchema(schema),
      `${tool.name}: invalid output schema`,
    );
    const existing =
      typeof schema.$id === "string" ? ajv.getSchema(schema.$id) : undefined;
    validators.set(tool.name, existing ?? ajv.compile(schema));
  }

  const fixture = await writeXtensaFixture(workspace);
  const names = Object.keys(XTENSA_FIXTURE_SYMBOLS);
  const independent = await inspectXtensaReadelf(fixture.path, names, owned);
  for (const name of names)
    assert.equal(
      BigInt(independent.symbols[name]),
      BigInt(XTENSA_FIXTURE_SYMBOLS[name].address),
      `${name}: readelf disagrees with the fixture annotation`,
    );
  const resolved = await parseBinaryTarget(fixture.path);
  if (!resolved.ok) throw resolved.error;
  assert.equal(resolved.value.architecture, "xtensa");
  assert.equal(resolved.value.sha256, fixture.sha256);
  assert.deepEqual(
    resolved.value.xtensa,
    independent.xtensa,
    "REA ELF interpretation disagrees with readelf",
  );
  const symbol = (name) => hex(XTENSA_FIXTURE_SYMBOLS[name].address);
  const assertProfile = (profile) => {
    assert.equal(profile.provider.id, "ghidra");
    assert.equal(profile.provider.version, installation.providerVersion);
    // Admission leaves the profile as #11178 resolves it: Ghidra's ELF loader
    // selects the language from the header.
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(profile.parameters).filter(([key]) =>
          [
            "target_format",
            "architecture",
            "loader",
            "language_id",
            "compiler_spec_id",
          ].includes(key),
        ),
      ),
      {
        target_format: "elf",
        architecture: "xtensa",
        loader: "auto-from-header",
        language_id: "auto-from-header",
        compiler_spec_id: "auto-default",
      },
    );
    assert.ok(
      Object.keys(profile.parameters).every((key) => !key.startsWith("xtensa")),
      "Xtensa admission must not add profile parameters",
    );
  };
  const assertEvidence = (evidence, sha256) => {
    assert.equal(evidence.provider.id, "ghidra");
    assert.equal(evidence.subject.identity.architecture, "xtensa");
    assert.equal(evidence.subject.identity.sha256, sha256);
    assertProfile(evidence.analysis_profile);
  };
  const call = async (
    name,
    args = {},
    sha256 = fixture.sha256,
    { evidence = false } = {},
  ) => {
    const reply = await client.callTool(
      { name, arguments: args },
      { timeout: 240000, signal: commandInterruption.signal },
    );
    const lifecycle = [
      "open_binary",
      "close_binary",
      "binary_session",
    ].includes(name);
    const admitted = lifecycle
      ? requireMcpLifecycleResult(reply, name)
      : parseEvidence(requireMcpOutput(reply, name));
    const textual = JSON.parse(mcpTextValue(reply));
    assert.ok(reply.structuredContent, `${name} omitted structured result`);
    const validate = validators.get(name);
    assert.ok(validate, `${name} missing from advertised catalog`);
    assert.ok(validate(textual), `${name}: ${JSON.stringify(validate.errors)}`);
    if (!lifecycle) assertEvidence(admitted, sha256);
    return lifecycle || evidence ? admitted : admitted.normalized_result;
  };
  const CALL0_LIMITATION = "Call0 ABI (ABI=1 in .xtensa.info):";
  // An MCP session states its shared limitations once in a retained record
  // that each result links; follow the link as an agent would. The CLI keeps
  // them inline.
  const SESSION_REFERENCE =
    /^\d+ session limitations also apply; they are stated once in linked Evidence (ev_[a-f0-9]{64})\./u;
  const call0Limitations = async (evidence) => {
    const limitations = [];
    for (const item of evidence.limitations) {
      const reference = SESSION_REFERENCE.exec(item);
      if (reference === null) {
        limitations.push(item);
        continue;
      }
      const selection = requireMcpOutput(
        await client.callTool(
          {
            name: "get_evidence_bundle",
            arguments: {
              detail: "records",
              filters: { evidence_id: reference[1] },
            },
          },
          { timeout: 240000, signal: commandInterruption.signal },
        ),
        "get_evidence_bundle",
      ).result;
      assert.equal(selection.kind, "evidence-record-selection");
      assert.equal(selection.records.length, 1);
      limitations.push(...parseEvidence(selection.records[0]).limitations);
    }
    return limitations.filter((item) => item.startsWith(CALL0_LIMITATION));
  };

  const opened = await call("open_binary", {
    path: fixture.path,
    provider_id: "ghidra",
  });
  assert.equal(opened.architecture, "xtensa");
  assert.equal(opened.sha256, fixture.sha256);
  const image = await call("inspect_native_load_image");
  assert.equal(image.observations.language_id, XTENSA_LANGUAGE);
  assert.equal(image.observations.compiler_spec_id, XTENSA_COMPILER_SPEC);
  for (const source of image.observations.source_files) {
    assert.equal(source.original_sha256, fixture.sha256);
    assert.equal(source.modified_sha256, fixture.sha256);
  }
  const procedures = await call("list_procedures");
  for (const name of ["rea_xtensa_entry", "rea_xtensa_leaf"]) {
    const procedure = procedures.find((value) => value.value === name);
    assert.ok(procedure, `${name} missing from Ghidra inventory`);
    assert.equal(BigInt(procedure.address), BigInt(symbol(name)));
  }
  const instructions = {};
  for (const [name, address] of Object.entries(XTENSA_FIXTURE_INSTRUCTIONS))
    instructions[name] = await call("inspect_native_instruction", {
      address: hex(address),
    });
  assertXtensaFixtureInstructions(instructions, {
    leaf: symbol("rea_xtensa_leaf"),
    literal: symbol("rea_xtensa_literal"),
  });
  const mapping = await call("address_to_file_offset", {
    address: symbol("rea_xtensa_entry"),
  });
  const sourceBytes = await readFile(fixture.path);
  assert.equal(
    sourceBytes
      .subarray(mapping.file_offset, mapping.file_offset + 3)
      .toString("hex"),
    instructions.entry.bytes,
  );
  const literal = await call("read_bytes", {
    address: symbol("rea_xtensa_literal"),
    length: 4,
  });
  assert.equal(literal.bytes_hex, "78563412");
  const callees = await call("procedure_callees", {
    procedure: symbol("rea_xtensa_entry"),
  });
  assert.ok(
    callees.some(
      (address) => BigInt(address) === BigInt(symbol("rea_xtensa_leaf")),
    ),
    "call8 target missing from the entry callees",
  );
  const entryCode = await call("procedure_pseudo_code", {
    procedure: symbol("rea_xtensa_entry"),
  });
  const leafCode = await call("procedure_pseudo_code", {
    procedure: symbol("rea_xtensa_leaf"),
  });
  assertXtensaFixturePseudocode(entryCode, leafCode, {
    literal: XTENSA_FIXTURE_LITERAL,
    addend: XTENSA_FIXTURE_ADDEND,
  });
  const dossierEvidence = await call(
    "analyze_function",
    { procedure: symbol("rea_xtensa_entry"), detail: "complete" },
    fixture.sha256,
    { evidence: true },
  );
  assert.deepEqual(await call0Limitations(dossierEvidence), []);
  const dossier = functionDossierSchema.parse(
    dossierEvidence.normalized_result,
  );
  assert.equal(dossier.pseudocode, entryCode);

  const refusals = [];
  for (const [change, reason] of [
    [{ literals: "1" }, "USE_ABSOLUTE_LITERALS=1"],
    [{ literals: "2" }, "USE_ABSOLUTE_LITERALS=2"],
    [{ abi: "2" }, "ABI=2"],
    [{ renameInfoSection: true }, "has no .xtensa.info section"],
  ]) {
    // Declaration-mutated copies test admission; they are not new producer claims.
    const rejectedPath = join(workspace, `refused-${refusals.length}.elf`);
    await writeFile(rejectedPath, mutateXtensaFixture(sourceBytes, change));
    const reply = await client.callTool(
      {
        name: "open_binary",
        arguments: { path: rejectedPath, provider_id: "ghidra" },
      },
      { timeout: 60000, signal: commandInterruption.signal },
    );
    const error = requireMcpToolError(reply);
    assert.ok(JSON.stringify(error).includes(reason), JSON.stringify(error));
    await assert.rejects(
      owned.exec(
        process.execPath,
        [
          entrypoint,
          "function",
          rejectedPath,
          "rea_xtensa_entry",
          "--provider",
          "ghidra",
          "--json",
        ],
        { env, timeout: 60000, maxBuffer: 1024 * 1024 },
      ),
      (cause) =>
        cause.name === "VerifierCommandExitError" &&
        cause.code !== 0 &&
        `${cause.snapshot.stdout.text}\n${cause.snapshot.stderr.text}`.includes(
          reason,
        ),
    );
    refusals.push({ change, reason });
  }

  const snapshotPath = join(workspace, "xtensa.snapshot.json");
  const saved = await call("close_binary", { snapshot_path: snapshotPath });
  assert.ok(saved.evidence_records > 0);
  const snapshot = parseAnalysisSnapshot(
    JSON.parse(await readFile(snapshotPath, "utf8")),
  );
  assert.equal(snapshot.target.identity.architecture, "xtensa");
  assert.equal(snapshot.target.identity.sha256, fixture.sha256);
  assertProfile(snapshot.binding.analysis_profile);
  for (const record of snapshot.evidence_bundle.records)
    assertEvidence(parseEvidence(record), fixture.sha256);
  await call("open_binary", {
    path: fixture.path,
    provider_id: "ghidra",
    snapshot_path: snapshotPath,
  });
  assert.deepEqual(await call("list_procedures"), procedures);
  await call("close_binary");

  // A call0 declaration opens with its limitation; the instructions are the
  // windowed fixture's, so this checks admission, not call0 code generation.
  const call0Bytes = mutateXtensaFixture(sourceBytes, { abi: "1" });
  const call0Path = join(workspace, "call0.elf");
  await writeFile(call0Path, call0Bytes);
  const call0Sha256 = createHash("sha256").update(call0Bytes).digest("hex");
  await call("open_binary", { path: call0Path, provider_id: "ghidra" });
  const call0Evidence = await call(
    "analyze_function",
    { procedure: symbol("rea_xtensa_entry"), detail: "complete" },
    call0Sha256,
    { evidence: true },
  );
  const call0Mcp = await call0Limitations(call0Evidence);
  assert.equal(call0Mcp.length, 1);
  assert.equal(
    functionDossierSchema.parse(call0Evidence.normalized_result).procedure
      .address,
    dossier.procedure.address,
  );
  await call("close_binary");
  const call0Cli = parseEvidence(
    JSON.parse(
      (
        await owned.exec(
          process.execPath,
          [
            entrypoint,
            "function",
            call0Path,
            "rea_xtensa_entry",
            "--provider",
            "ghidra",
            "--json",
          ],
          { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
        )
      ).stdout,
    ),
  );
  assertEvidence(call0Cli, call0Sha256);
  assert.deepEqual(await call0Limitations(call0Cli), call0Mcp);

  for (const { command, operands } of [
    { command: "search", operands: ["rea_xtensa_", "--kind", "procedures"] },
    { command: "function", operands: ["rea_xtensa_entry"] },
  ]) {
    const cli = await owned.exec(
      process.execPath,
      [
        entrypoint,
        command,
        fixture.path,
        ...operands,
        "--provider",
        "ghidra",
        "--json",
      ],
      { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
    );
    const evidence = parseEvidence(JSON.parse(cli.stdout));
    assertEvidence(evidence, fixture.sha256);
    assert.deepEqual(await call0Limitations(evidence), []);
    if (command === "search")
      for (const name of ["rea_xtensa_entry", "rea_xtensa_leaf"])
        assert.ok(
          evidence.normalized_result.some((value) => value.value === name),
        );
    else {
      const cliDossier = functionDossierSchema.parse(
        evidence.normalized_result,
      );
      assert.equal(cliDossier.procedure.address, dossier.procedure.address);
      assert.equal(cliDossier.pseudocode, dossier.pseudocode);
    }
  }
  assert.equal(
    createHash("sha256")
      .update(await readFile(fixture.path))
      .digest("hex"),
    fixture.sha256,
  );
  reports.push({
    fixture: "annotated-instruction-bytes",
    sha256: fixture.sha256,
    independent_reader: {
      command: independent.command,
      version: independent.version,
    },
    language: XTENSA_LANGUAGE,
    procedures: procedures.length,
    checks: [
      "readelf header, symbols and Xtensa_Info declarations",
      "header-selected language and compiler identity",
      "entry, l32r, call8 and retw.n decoding",
      "decompiled call8 argument is the l32r literal; caller returns the callee result",
      "decompiled leaf returns its argument plus the addend",
      "CLI/MCP parity with output-schema validation",
      "snapshot save and reopen",
      "declaration-mutated refusals through CLI and MCP",
      "call0 declaration admitted with its limitation through CLI and MCP; windowed has none",
    ],
    entry_pseudocode: entryCode,
    refusals,
    call0: {
      sha256: call0Sha256,
      limitation: call0Mcp[0],
    },
    original_unchanged: true,
  });

  const compiler = process.env.REA_XTENSA_CC;
  if (compiler !== undefined) {
    const built = await buildXtensaCFixture(workspace, compiler, owned);
    const cNames = ["rea_xtensa_c_entry", "rea_xtensa_c_scale"];
    const readelf = await inspectXtensaReadelf(built.path, cNames, owned);
    const cTarget = await parseBinaryTarget(built.path);
    if (!cTarget.ok) throw cTarget.error;
    assert.deepEqual(cTarget.value.xtensa, readelf.xtensa);
    await call("open_binary", { path: built.path, provider_id: "ghidra" });
    const cProcedures = await call("list_procedures", {}, built.sha256);
    for (const name of cNames)
      assert.ok(
        cProcedures.some(
          (procedure) =>
            procedure.value === name &&
            BigInt(procedure.address) === BigInt(readelf.symbols[name]),
        ),
        `${name} missing from Ghidra inventory`,
      );
    const cCallees = await call(
      "procedure_callees",
      { procedure: readelf.symbols.rea_xtensa_c_entry },
      built.sha256,
    );
    assert.ok(
      cCallees.some(
        (address) =>
          BigInt(address) === BigInt(readelf.symbols.rea_xtensa_c_scale),
      ),
    );
    /** Walks a procedure as Ghidra decodes it until `found` or a return. */
    const findDecoded = async (start, found) => {
      let at = BigInt(start);
      for (let step = 0; step < 64; step += 1) {
        const decoded = await call(
          "inspect_native_instruction",
          { address: hex(at) },
          built.sha256,
        );
        assert.equal(decoded.status, "decoded", `${hex(at)} was not decoded`);
        if (found(decoded)) return decoded;
        if (decoded.flow?.kind === "return") return undefined;
        at += BigInt(decoded.bytes.length / 2);
      }
      return undefined;
    };
    // The compiler chooses the windowed call instruction; the report claims
    // call8, so the caller's decoded call to the callee must be call8.
    const scaleCall = await findDecoded(
      readelf.symbols.rea_xtensa_c_entry,
      (decoded) =>
        decoded.flow?.kind === "call" &&
        decoded.flow.direct_destinations.some(
          (value) =>
            BigInt(value) === BigInt(readelf.symbols.rea_xtensa_c_scale),
        ),
    );
    assert.ok(
      scaleCall !== undefined,
      "rea_xtensa_c_entry has no decoded call to rea_xtensa_c_scale before it returns",
    );
    assert.equal(
      scaleCall.mnemonic?.toLowerCase(),
      "call8",
      `rea_xtensa_c_entry calls rea_xtensa_c_scale with ${scaleCall.mnemonic}`,
    );
    // The compiler's own literal load: walk the callee until its l32r, then
    // read the word that load references.
    const literalLoad = await findDecoded(
      readelf.symbols.rea_xtensa_c_scale,
      (decoded) => decoded.mnemonic?.toLowerCase() === "l32r",
    );
    assert.ok(
      literalLoad !== undefined,
      "rea_xtensa_c_scale loads no literal with l32r before it returns",
    );
    const literalWords = [];
    for (const reference of literalLoad.references)
      literalWords.push(
        (
          await call(
            "read_bytes",
            { address: reference.target_address, length: 4 },
            built.sha256,
          )
        ).bytes_hex,
      );
    const constant = Buffer.alloc(4);
    constant.writeUInt32LE(XTENSA_C_FIXTURE_VALUES.constant);
    assert.ok(
      literalWords.includes(constant.toString("hex")),
      `l32r references no literal holding the constant: ${JSON.stringify(literalWords)}`,
    );
    const decompiled = {};
    for (const name of cNames)
      decompiled[name] = await call(
        "procedure_pseudo_code",
        { procedure: readelf.symbols[name] },
        built.sha256,
      );
    assertXtensaCFixturePseudocode(
      decompiled.rea_xtensa_c_entry,
      decompiled.rea_xtensa_c_scale,
      XTENSA_C_FIXTURE_VALUES,
    );
    await call("close_binary");
    reports.push({
      fixture: "c-compiled",
      sha256: built.sha256,
      toolchain: built.toolchain,
      checks: [
        "readelf symbols",
        "the caller's decoded call to the callee is call8",
        "the callee's compiled l32r loads the constant from its literal",
        "decompiled call8 arguments are the global and the factor; caller returns the callee result",
        "decompiled callee returns value * factor plus the constant",
      ],
      callee_call: { address: scaleCall.address, bytes: scaleCall.bytes },
      literal_load: { address: literalLoad.address, bytes: literalLoad.bytes },
      entry_pseudocode: decompiled.rea_xtensa_c_entry,
      scale_pseudocode: decompiled.rea_xtensa_c_scale,
    });
  }
} catch (cause) {
  failure = cause;
}
for (const close of [() => client.close(), () => transport.close()]) {
  try {
    await close();
  } catch (cause) {
    failure = new AggregateError(
      failure === undefined ? [cause] : [failure, cause],
      "Verification or cleanup failed",
    );
  }
}
// Close the command owner before the parent-tree check. A failed close stays
// registered for retry and the diagnostic workspace is retained.
let cleanupFailure;
try {
  await workspaceFixture.closeEarly([() => commands.close()]);
} catch (cause) {
  cleanupFailure = cause;
}
if (cleanupFailure !== undefined)
  throw retainWorkspace(
    `Xtensa command cleanup failed; retained diagnostic workspace: ${workspace}`,
    {
      cause:
        failure === undefined
          ? cleanupFailure
          : new AggregateError(
              [failure, cleanupFailure],
              "Xtensa verification and command cleanup both failed",
            ),
    },
  );
const completed = await completeVerifierRun(run);
let lineageFailure;
try {
  assertVerifierCleanupComplete(completed.process_lineage);
} catch (cause) {
  lineageFailure = cause;
}
if (lineageFailure !== undefined)
  throw retainWorkspace(
    `Cleanup unverified; retained workspace: ${workspace}`,
    {
      cause:
        failure === undefined
          ? lineageFailure
          : new AggregateError(
              [failure, lineageFailure],
              "Xtensa verification failed and cleanup was unverified",
            ),
    },
  );
if (failure !== undefined)
  throw retainWorkspace(
    `Xtensa verification failed; retained workspace: ${workspace}; MCP stderr: ${stderr}`,
    { cause: failure },
  );
const survivors = await readdir(runtime);
if (survivors.length > 0)
  throw retainWorkspace(
    `Runtime resources survived server shutdown (${survivors.join(", ")}); retained workspace: ${workspace}`,
  );
const interrupted = commandInterruption.reason();
if (interrupted !== undefined)
  throw retainWorkspace(
    `Xtensa verification interrupted; retained diagnostic workspace: ${workspace}`,
    { cause: interrupted },
  );
commandInterruption.retainWorkspaceIfInterrupted(workspaceFixture);
await workspaceFixture.release();
const releaseInterrupted = commandInterruption.finish();
if (releaseInterrupted !== undefined) throw releaseInterrupted;
console.log(
  JSON.stringify(
    {
      verifier_run: completed,
      lane: "ghidra-xtensa",
      mocked: false,
      host: { platform: process.platform, architecture: process.arch },
      provider: { id: "ghidra", version: installation.providerVersion },
      c_fixture: process.env.REA_XTENSA_CC === undefined ? "skipped" : "built",
      fixtures: reports,
      cleanup: "complete",
    },
    null,
    2,
  ),
);
