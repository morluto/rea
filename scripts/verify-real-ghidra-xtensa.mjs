#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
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
import { ghidraFixtureHome } from "./lib/ghidra-fixture-home.mjs";
import { inspectVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import {
  assertXtensaCFixturePseudocode,
  assertXtensaCall0CFixturePseudocode,
  assertXtensaCall0FixtureInstructions,
  assertXtensaCall0FixturePseudocode,
  assertXtensaFixtureInstructions,
  assertXtensaFixturePseudocode,
  inspectXtensaReadelf,
  xtensaCall0KeptValue,
  xtensaCall0RomKeptValue,
  XTENSA_COMPILER_SPEC,
  XTENSA_LANGUAGE,
} from "../tests/conformance/ghidra/xtensa-checks.mjs";
import {
  buildXtensaCFixture,
  buildXtensaCall0CFixture,
  mutateXtensaFixture,
  writeXtensaCall0Fixture,
  writeXtensaConvertBigEndianFixture,
  writeXtensaConvertFixture,
  writeXtensaLoopFixture,
  writeXtensaFixture,
  XTENSA_C_FIXTURE_VALUES,
  XTENSA_CALL0_C_FIXTURE_VALUES,
  XTENSA_CALL0_FIXTURE_INSTRUCTIONS,
  XTENSA_CALL0_FIXTURE_SYMBOLS,
  XTENSA_CALL0_FIXTURE_VALUES,
  XTENSA_CONVERT_FIXTURE_SYMBOLS,
  XTENSA_FIXTURE_ADDEND,
  XTENSA_FIXTURE_INSTRUCTIONS,
  XTENSA_FIXTURE_LITERAL,
  XTENSA_FIXTURE_SYMBOLS,
  XTENSA_LOOP_FIXTURE_INSTRUCTIONS,
  XTENSA_LOOP_FIXTURE_LEFT_ALONE,
  XTENSA_LOOP_FIXTURE_SYMBOLS,
} from "../tests/conformance/ghidra/xtensa-fixture.mjs";
import {
  mcpTextValue,
  requireMcpLifecycleResult,
  requireMcpOutput,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import {
  completeVerifierCommandCleanup,
  createVerifierRun,
} from "./lib/verifier-run.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { requireLaneToolchain } from "../tests/conformance/ghidra/fixture-toolchain.mjs";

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
await requireLaneToolchain("xtensa");
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-xtensa-proof-",
  private: false,
});
const workspace = workspaceFixture.path;
const retainWorkspace = (message, options) => {
  workspaceFixture.retain(message);
  return new Error(message, options);
};
const runtime = join(workspace, "runtime");
await mkdir(runtime);
const checkpointDirectory = join(workspace, "ghidra-checkpoints");
await mkdir(checkpointDirectory);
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
const commands = await createVerifierCommands();
const commandInterruption = bindVerifierCommandInterruption(commands);
const owned = { exec: commandInterruption.exec };
const { untilInterrupted } = commandInterruption;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint, "mcp"],
  env: { ...env, REA_GHIDRA_CHECKPOINT_DIR: checkpointDirectory },
  stderr: "pipe",
});
const client = new Client({ name: "rea-real-xtensa-proof", version: "1" });
let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr = (stderr + chunk.toString()).slice(-65536);
});
const hex = (value) => `0x${value.toString(16)}`;
const XTENSA_CONVERSIONS = [
  ["rea_xtensa_trunc", "trunc.s", /\(int\)\(param_1 \* 1\.0\)/u],
  ["rea_xtensa_trunc_eighths", "trunc.s", /\(int\)\(param_1 \* 8\.0\)/u],
  ["rea_xtensa_round", "round.s", /\(int\)ROUND\(param_1 \* 1\.0\)/u],
  ["rea_xtensa_floor", "floor.s", /\(int\)FLOOR\(param_1 \* 1\.0\)/u],
  ["rea_xtensa_ceil", "ceil.s", /\(int\)CEIL\(param_1 \* 1\.0\)/u],
  [
    "rea_xtensa_utrunc",
    "utrunc.s",
    /return \(.*longlong\)\(param_1 \* 1\.0\)/u,
  ],
  [
    "rea_xtensa_utrunc_largest_scale",
    "utrunc.s",
    /longlong\)\(param_1 \* 32768\.0\)/u,
  ],
  [
    "rea_xtensa_sign_bits",
    "nsa",
    /LZCOUNT\(param_1 \^ \(int\)param_1 >> 0x1f\) \+ -1/u,
  ],
];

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
  const assertProfile = (profile, abi = "windowed") => {
    assert.equal(profile.provider.id, "ghidra");
    assert.equal(profile.provider.version, installation.providerVersion);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(profile.parameters).filter(
          ([key]) =>
            [
              "target_format",
              "architecture",
              "loader",
              "language_id",
              "compiler_spec_id",
            ].includes(key) || key.startsWith("xtensa"),
        ),
      ),
      {
        target_format: "elf",
        architecture: "xtensa",
        loader: "auto-from-header",
        language_id: "auto-from-header",
        compiler_spec_id: "auto-default",
        xtensa_hardware_loops: "loop-back-v1",
        xtensa_instruction_rules: "convert-v1",
        ...(abi === "call0"
          ? { xtensa_calling_convention: "call0-prototype-v1" }
          : {}),
      },
    );
  };
  const assertEvidence = (evidence, sha256, abi) => {
    assert.equal(evidence.provider.id, "ghidra");
    assert.equal(evidence.subject.identity.architecture, "xtensa");
    assert.equal(evidence.subject.identity.sha256, sha256);
    assertProfile(evidence.analysis_profile, abi);
  };
  let opened = { sha256: fixture.sha256, abi: "windowed" };
  const evidenceOf = async (name, args = {}) => {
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
    if (!lifecycle) assertEvidence(admitted, opened.sha256, opened.abi);
    return admitted;
  };
  const call = async (name, args = {}) => {
    const admitted = await evidenceOf(name, args);
    return ["open_binary", "close_binary", "binary_session"].includes(name)
      ? admitted
      : admitted.normalized_result;
  };
  const open = (path, sha256, abi = "windowed", extra = {}) => {
    opened = { sha256, abi };
    return call("open_binary", { path, provider_id: "ghidra", ...extra });
  };
  const SESSION_REFERENCE =
    /^\d+ session limitations also apply; they are stated once in linked Evidence (ev_[a-f0-9]{64})\./u;
  const deliveredLimitations = async (evidence) => {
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
    return limitations;
  };
  const call0Limitations = async (evidence) =>
    (await deliveredLimitations(evidence)).filter((item) =>
      /call0/iu.test(item),
    );

  const openedTarget = await open(fixture.path, fixture.sha256);
  assert.equal(openedTarget.architecture, "xtensa");
  assert.equal(openedTarget.sha256, fixture.sha256);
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
  const dossierEvidence = await evidenceOf("analyze_function", {
    procedure: symbol("rea_xtensa_entry"),
    detail: "complete",
  });
  assert.deepEqual(await call0Limitations(dossierEvidence), []);
  const dossier = functionDossierSchema.parse(
    dossierEvidence.normalized_result,
  );
  assert.equal(dossier.pseudocode, entryCode);

  await call("close_binary");
  const loops = await writeXtensaLoopFixture(workspace);
  await open(loops.path, loops.sha256);
  const cleared = await evidenceOf("analyze_function", {
    procedure: hex(XTENSA_LOOP_FIXTURE_SYMBOLS.rea_xtensa_clear.address),
    detail: "complete",
  });
  const clear = functionDossierSchema.parse(cleared.normalized_result);
  assert.match(clear.pseudocode, /\b(?:while|for)\b/u, clear.pseudocode);
  assert.doesNotMatch(clear.pseudocode, />> 4/u);
  assert.ok(
    (await deliveredLimitations(cleared)).some((item) =>
      item.includes("connected the end of 2 of 4 loops"),
    ),
  );
  for (const [procedure, loop] of Object.entries(
    XTENSA_LOOP_FIXTURE_LEFT_ALONE,
  )) {
    const untouched = await evidenceOf("analyze_function", {
      procedure,
      detail: "complete",
    });
    assert.doesNotMatch(
      functionDossierSchema.parse(untouched.normalized_result).pseudocode,
      /\b(?:while|for)\b/u,
    );
    assert.ok(
      untouched.limitations.some((item) =>
        item.startsWith(`The hardware loop at ${hex(loop)} can repeat`),
      ),
      JSON.stringify(untouched.limitations),
    );
  }
  const searched = functionDossierSchema.parse(
    (
      await evidenceOf("analyze_function", {
        procedure: hex(XTENSA_LOOP_FIXTURE_SYMBOLS.rea_xtensa_find_end.address),
        detail: "complete",
      })
    ).normalized_result,
  );
  assert.match(
    searched.pseudocode,
    /do \{[^]*== '\\0'\)[^]*return param_1;[^]*\} while \(param_2 != 0\);\s+return \(char \*\)0x0;/u,
  );
  const { searchBody, searchLast, searchExit } =
    XTENSA_LOOP_FIXTURE_INSTRUCTIONS;
  const branch = await call("inspect_native_instruction", {
    address: hex(searchLast),
  });
  assert.deepEqual(branch.flow.direct_destinations, [hex(searchExit)]);
  assert.ok(
    branch.references.some(
      ({ target_address }) => BigInt(target_address) === BigInt(searchBody),
    ),
    JSON.stringify(branch),
  );
  const last = await call("inspect_native_instruction", {
    address: hex(XTENSA_LOOP_FIXTURE_INSTRUCTIONS.last),
  });
  assert.equal(last.bytes, "1b22");
  assert.ok(
    last.references.some(
      ({ target_address }) =>
        BigInt(target_address) ===
        BigInt(XTENSA_LOOP_FIXTURE_INSTRUCTIONS.body),
    ),
    JSON.stringify(last),
  );
  await call("close_binary");
  const assertConversions = async (language, session, evidenceFrom) => {
    assert.equal(
      (await evidenceFrom("inspect_native_load_image")).normalized_result
        .observations.language_id,
      language,
    );
    for (const [name, mnemonic, expected] of XTENSA_CONVERSIONS) {
      const converted = await evidenceFrom("analyze_function", {
        procedure: hex(XTENSA_CONVERT_FIXTURE_SYMBOLS[name].address),
        detail: "complete",
      });
      const { pseudocode } = functionDossierSchema.parse(
        converted.normalized_result,
      );
      const shown = `${language} ${session} ${name}: ${pseudocode}`;
      assert.match(pseudocode, expected, shown);
      assert.doesNotMatch(pseudocode, /e-45|NAN\(/u, shown);
      const [note, ...others] = converted.limitations.filter((item) =>
        item.includes("own rule for"),
      );
      assert.deepEqual(others, []);
      assert.match(note, new RegExp(` ${mnemonic} gives a wrong value`, "u"));
      assert.equal(note.includes("NaN"), mnemonic !== "nsa");
      assert.equal(note.includes("even number"), mnemonic === "round.s");
    }
  };
  const importWithoutRea = async (path, project) => {
    const directory = join(workspace, project);
    await mkdir(directory);
    await owned.exec(
      installation.analyzeHeadlessPath,
      [directory, project, "-import", path],
      {
        env: { ...env, ...(await ghidraFixtureHome(join(directory, "home"))) },
        timeout: 240000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    return join(directory, `${project}.gpr`);
  };
  const withExistingProject = async (path, project, check) => {
    const projectTransport = new StdioClientTransport({
      command: process.execPath,
      args: [entrypoint, "mcp"],
      env: {
        ...env,
        REA_GHIDRA_PROJECT_PATH: project,
        REA_GHIDRA_PROGRAM_NAME: basename(path),
      },
      stderr: "ignore",
    });
    const projectClient = new Client({
      name: "rea-real-xtensa-project-proof",
      version: "1",
    });
    const request = async (name, args = {}) =>
      projectClient.callTool(
        { name, arguments: args },
        { timeout: 240000, signal: commandInterruption.signal },
      );
    await withVerifierCleanup(async () => {
      await untilInterrupted(
        projectClient.connect(projectTransport, {
          signal: commandInterruption.signal,
        }),
      );
      requireMcpLifecycleResult(
        await request("open_binary", { path, provider_id: "ghidra" }),
        "open_binary",
      );
      await check(async (name, args) =>
        parseEvidence(requireMcpOutput(await request(name, args), name)),
      );
      requireMcpLifecycleResult(await request("close_binary"), "close_binary");
    }, [() => projectClient.close(), () => projectTransport.close()]);
  };
  const conversionSessions = [];
  for (const [writeConvert, language] of [
    [writeXtensaConvertFixture, XTENSA_LANGUAGE],
    [writeXtensaConvertBigEndianFixture, "Xtensa:BE:32:default"],
  ]) {
    const convert = await writeConvert(workspace);
    for (const session of ["first-analysis", "restored-checkpoint"]) {
      await open(convert.path, convert.sha256);
      const limitations = await deliveredLimitations(
        await evidenceOf("list_procedures"),
      );
      assert.equal(
        limitations.some((item) => item.startsWith("Restored owned Program ")),
        session === "restored-checkpoint",
        JSON.stringify(limitations),
      );
      await assertConversions(language, session, evidenceOf);
      await call("close_binary");
      conversionSessions.push({ language, session });
    }
    await withExistingProject(
      convert.path,
      await importWithoutRea(
        convert.path,
        `convert-project-${conversionSessions.length}`,
      ),
      (evidenceFrom) =>
        assertConversions(language, "existing-project", evidenceFrom),
    );
    conversionSessions.push({ language, session: "existing-project" });
  }
  reports.push({
    fixture: "annotated-conversion-bytes",
    sessions: conversionSessions,
    checks: [
      "corrected conversions in pseudocode and their notes after a first analysis",
      "the same pseudocode and notes after a Program checkpoint is restored",
      "the same pseudocode and notes in a project that Ghidra analyzed without REA",
    ],
  });
  await open(fixture.path, fixture.sha256);

  const refusals = [];
  for (const [change, reason] of [
    [{ literals: "1" }, "USE_ABSOLUTE_LITERALS=1"],
    [{ literals: "2" }, "USE_ABSOLUTE_LITERALS=2"],
    [{ abi: "2" }, "ABI=2"],
    [{ renameInfoSection: true }, "has no .xtensa.info section"],
  ]) {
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
  await open(fixture.path, fixture.sha256, "windowed", {
    snapshot_path: snapshotPath,
  });
  assert.deepEqual(await call("list_procedures"), procedures);
  await call("close_binary");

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
      "windowed Evidence carries no call0 prototype or limitation",
    ],
    entry_pseudocode: entryCode,
    refusals,
    original_unchanged: true,
  });

  const call0Fixture = await writeXtensaCall0Fixture(workspace);
  const call0Names = Object.keys(XTENSA_CALL0_FIXTURE_SYMBOLS);
  const call0Readelf = await inspectXtensaReadelf(
    call0Fixture.path,
    call0Names,
    owned,
  );
  for (const name of call0Names)
    assert.equal(
      BigInt(call0Readelf.symbols[name]),
      BigInt(XTENSA_CALL0_FIXTURE_SYMBOLS[name].address),
      `${name}: readelf disagrees with the call0 fixture annotation`,
    );
  const call0Target = await parseBinaryTarget(call0Fixture.path);
  if (!call0Target.ok) throw call0Target.error;
  assert.deepEqual(call0Target.value.xtensa, call0Readelf.xtensa);
  assert.equal(call0Readelf.xtensa.abi.abi, "call0");
  const call0Symbol = (name) => hex(XTENSA_CALL0_FIXTURE_SYMBOLS[name].address);
  await open(call0Fixture.path, call0Fixture.sha256, "call0");
  const call0Inventory = await evidenceOf("list_procedures");
  for (const name of [
    "rea_xtensa_call0_entry",
    "rea_xtensa_call0_leaf",
    "rea_xtensa_call0_rom_caller",
  ])
    assert.ok(
      call0Inventory.normalized_result.some(
        (procedure) =>
          procedure.value === name &&
          BigInt(procedure.address) === BigInt(call0Symbol(name)),
      ),
      `${name} missing from Ghidra inventory`,
    );
  assert.ok(
    call0Inventory.normalized_result.every(
      (procedure) =>
        BigInt(procedure.address) !== BigInt(XTENSA_CALL0_FIXTURE_VALUES.rom),
    ),
    "Ghidra reported a function at the mask-ROM address",
  );
  const outcome =
    /^Call0 prototype outcome: REA assigned __call0 to (\d+) functions \(external functions included; thunks follow their targets\) and (\d+) function definitions\.$/u;
  const call0Delivered = await call0Limitations(call0Inventory);
  const reported = call0Delivered
    .map((limitation) => outcome.exec(limitation))
    .filter((match) => match !== null);
  assert.equal(reported.length, 1, JSON.stringify(call0Delivered));
  assert.ok(Number(reported[0][1]) >= 2, reported[0][0]);
  const call0Instructions = {};
  for (const [name, address] of Object.entries(
    XTENSA_CALL0_FIXTURE_INSTRUCTIONS,
  ))
    call0Instructions[name] = await call("inspect_native_instruction", {
      address: hex(address),
    });
  assertXtensaCall0FixtureInstructions(call0Instructions, {
    leaf: call0Symbol("rea_xtensa_call0_leaf"),
    literal: call0Symbol("rea_xtensa_call0_literal"),
  });
  assert.ok(
    (
      await call("procedure_callees", {
        procedure: call0Symbol("rea_xtensa_call0_entry"),
      })
    ).some(
      (address) =>
        BigInt(address) === BigInt(call0Symbol("rea_xtensa_call0_leaf")),
    ),
    "call0 target missing from the entry callees",
  );
  const call0Code = {};
  for (const name of ["rea_xtensa_call0_entry", "rea_xtensa_call0_leaf"])
    call0Code[name] = await call("procedure_pseudo_code", {
      procedure: call0Symbol(name),
    });
  assertXtensaCall0FixturePseudocode(
    call0Code.rea_xtensa_call0_entry,
    call0Code.rea_xtensa_call0_leaf,
    XTENSA_CALL0_FIXTURE_VALUES,
  );
  const call0DossierEvidence = await evidenceOf("analyze_function", {
    procedure: call0Symbol("rea_xtensa_call0_entry"),
    detail: "complete",
  });
  const call0Dossier = functionDossierSchema.parse(
    call0DossierEvidence.normalized_result,
  );
  const call0DossierLimitations = await call0Limitations(call0DossierEvidence);
  assert.equal(call0Dossier.pseudocode, call0Code.rea_xtensa_call0_entry);
  assert.equal(call0Dossier.native_api?.calling_convention, "__call0");
  const romCode = await call("procedure_pseudo_code", {
    procedure: call0Symbol("rea_xtensa_call0_rom_caller"),
  });
  assert.equal(
    xtensaCall0RomKeptValue(romCode, XTENSA_CALL0_FIXTURE_VALUES),
    "before-call",
    `the call with no function now keeps a12 under __call0: ${romCode}`,
  );
  const callbackDeclarations = await call("define_native_data_types", {
    declarations:
      "typedef int (*rea_xtensa_callback)(int value); typedef int __stdcall (*rea_xtensa_explicit_callback)(int value); struct rea_xtensa_callbacks { int (*invoke)(int value); };",
  });
  const callbackId = callbackDeclarations.types.find(
    (type) => type.name === "rea_xtensa_callback",
  )?.id;
  const callbacksId = callbackDeclarations.types.find(
    (type) => type.name === "rea_xtensa_callbacks",
  )?.id;
  const explicitId = callbackDeclarations.types.find(
    (type) => type.name === "rea_xtensa_explicit_callback",
  )?.id;
  assert.ok(explicitId);
  assert.ok(callbackId);
  assert.ok(callbacksId);
  const functionDefinition = async (initial) => {
    let type = initial;
    const seen = new Set();
    while (!seen.has(type)) {
      seen.add(type);
      const result = await call("inspect_native_data_type", { type });
      if (result.kind === "function") {
        assert.ok(result.function_definition);
        return result.function_definition;
      }
      assert.ok(result.referenced_type, JSON.stringify(result));
      type = result.referenced_type;
    }
    assert.fail("Callback type references formed a cycle");
  };
  const callbackBefore = await functionDefinition(callbackId);
  const explicitBefore = await functionDefinition(explicitId);
  assert.equal(explicitBefore.calling_convention, "__stdcall");
  const callbacks = await call("inspect_native_data_type", {
    type: callbacksId,
  });
  const memberId = callbacks.fields.find(
    (field) => field.name === "invoke",
  )?.type_id;
  assert.ok(memberId);
  const memberBefore = await functionDefinition(memberId);
  assert.equal(callbackBefore.calling_convention, "__call0");
  assert.equal(memberBefore.calling_convention, "__call0");
  const edited = await call("annotate_native_function", {
    procedure: call0Symbol("rea_xtensa_call0_leaf"),
    signature: "int __stdcall rea_xtensa_call0_leaf(int value);",
  });
  assert.equal(edited.annotations.calling_convention, "__stdcall");
  await call("close_binary");
  await open(call0Fixture.path, call0Fixture.sha256, "call0");
  assert.deepEqual(await functionDefinition(callbackId), callbackBefore);
  assert.deepEqual(await functionDefinition(explicitId), explicitBefore);
  assert.deepEqual(await functionDefinition(memberId), memberBefore);
  const restoredLeaf = await call("analyze_function", {
    procedure: call0Symbol("rea_xtensa_call0_leaf"),
    detail: "complete",
  });
  assert.equal(restoredLeaf.native_api?.calling_convention, "__stdcall");
  assert.deepEqual(
    await call("list_procedures"),
    call0Inventory.normalized_result,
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
            call0Fixture.path,
            "rea_xtensa_call0_entry",
            "--provider",
            "ghidra",
            "--json",
          ],
          { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
        )
      ).stdout,
    ),
  );
  assertEvidence(call0Cli, call0Fixture.sha256, "call0");
  assert.deepEqual(await call0Limitations(call0Cli), call0DossierLimitations);
  assert.equal(
    functionDossierSchema.parse(call0Cli.normalized_result).pseudocode,
    call0Dossier.pseudocode,
  );
  const declaredWindowed = join(workspace, "call0-declared-windowed.elf");
  const controlBytes = mutateXtensaFixture(call0Fixture.bytes, { abi: "0" });
  await writeFile(declaredWindowed, controlBytes);
  await open(
    declaredWindowed,
    createHash("sha256").update(controlBytes).digest("hex"),
  );
  const windowedTypes = await call("define_native_data_types", {
    declarations: "typedef int (*rea_xtensa_windowed_callback)(int value);",
  });
  assert.ok(windowedTypes.types[0]?.id);
  assert.notEqual(
    (await functionDefinition(windowedTypes.types[0].id)).calling_convention,
    "__call0",
  );
  const controlCode = await call("procedure_pseudo_code", {
    procedure: call0Symbol("rea_xtensa_call0_entry"),
  });
  assert.equal(
    xtensaCall0KeptValue(controlCode, XTENSA_CALL0_FIXTURE_VALUES),
    "before-call",
    `the windowed default prototype no longer differs: ${controlCode}`,
  );
  const controlRomCode = await call("procedure_pseudo_code", {
    procedure: call0Symbol("rea_xtensa_call0_rom_caller"),
  });
  assert.equal(
    xtensaCall0RomKeptValue(controlRomCode, XTENSA_CALL0_FIXTURE_VALUES),
    "before-call",
  );
  await call("close_binary");
  assert.equal(
    createHash("sha256")
      .update(await readFile(call0Fixture.path))
      .digest("hex"),
    call0Fixture.sha256,
  );
  reports.push({
    fixture: "annotated-call0-bytes",
    sha256: call0Fixture.sha256,
    language: XTENSA_LANGUAGE,
    prototype_outcome: reported[0][0],
    checks: [
      "readelf header, symbols and Xtensa_Info ABI=1",
      "call0 lane and committed call0 prototype in every result",
      "l32r, call0, callx0 and ret.n decoding and the call0 target",
      "decompiled caller keeps its a12 value across call0 and adds it to the callee result",
      "analyze_function reports the __call0 calling convention",
      "a callx0 to the mask-ROM address, where no function exists, still computes the a12 value before the call",
      "Program checkpoint restoration with the call0 profile",
      "new callback typedef and member inherit call0 before and after restoration",
      "caller-selected windowed convention survives restoration",
      "windowed callbacks do not inherit call0",
      "CLI/MCP parity",
      "the same bytes declared windowed compute the a12 value before the call",
    ],
    entry_pseudocode: call0Code.rea_xtensa_call0_entry,
    rom_caller_pseudocode: romCode,
    declared_windowed_pseudocode: controlCode,
    original_unchanged: true,
  });

  const call0Builds = [];
  if (process.env.REA_XTENSA_LX106_CC !== undefined)
    call0Builds.push({
      fixture: "c-compiled-call0-lx106",
      compiler: process.env.REA_XTENSA_LX106_CC,
      flags: [],
    });
  if (process.env.REA_XTENSA_CC !== undefined)
    call0Builds.push({
      fixture: "c-compiled-call0-mabi",
      compiler: process.env.REA_XTENSA_CC,
      flags: ["-mabi=call0"],
    });
  for (const { fixture: label, compiler: command, flags } of call0Builds) {
    const built = await buildXtensaCall0CFixture(
      workspace,
      command,
      owned,
      flags,
      `${label}.elf`,
    );
    const cNames = ["rea_xtensa_call0_c_entry", "rea_xtensa_call0_c_scale"];
    const readelf = await inspectXtensaReadelf(built.path, cNames, owned);
    assert.equal(readelf.xtensa.abi.abi, "call0", `${label} declares call0`);
    const cTarget = await parseBinaryTarget(built.path);
    if (!cTarget.ok) throw cTarget.error;
    assert.deepEqual(cTarget.value.xtensa, readelf.xtensa);
    await open(built.path, built.sha256, "call0");
    const cProcedures = await call("list_procedures");
    for (const name of cNames)
      assert.ok(
        cProcedures.some(
          (procedure) =>
            procedure.value === name &&
            BigInt(procedure.address) === BigInt(readelf.symbols[name]),
        ),
        `${name} missing from Ghidra inventory`,
      );
    const decompiled = {};
    for (const name of cNames)
      decompiled[name] = await call("procedure_pseudo_code", {
        procedure: readelf.symbols[name],
      });
    assertXtensaCall0CFixturePseudocode(
      decompiled.rea_xtensa_call0_c_entry,
      decompiled.rea_xtensa_call0_c_scale,
      XTENSA_CALL0_C_FIXTURE_VALUES,
    );
    const cDossier = functionDossierSchema.parse(
      await call("analyze_function", {
        procedure: readelf.symbols.rea_xtensa_call0_c_entry,
        detail: "complete",
      }),
    );
    assert.equal(cDossier.native_api?.calling_convention, "__call0");
    await call("close_binary");
    reports.push({
      fixture: label,
      sha256: built.sha256,
      toolchain: built.toolchain,
      flags: readelf.xtensa.flags,
      checks: [
        "readelf symbols and Xtensa_Info ABI=1",
        "call0 lane and committed call0 prototype",
        "decompiled caller passes value ^ 0x5a and 5, and adds value ^ 0x5a to the result without a pre-call copy",
        "analyze_function reports the __call0 calling convention",
      ],
      entry_pseudocode: decompiled.rea_xtensa_call0_c_entry,
      scale_pseudocode: decompiled.rea_xtensa_call0_c_scale,
    });
  }

  const compiler = process.env.REA_XTENSA_CC;
  if (compiler !== undefined) {
    const built = await buildXtensaCFixture(workspace, compiler, owned);
    const cNames = ["rea_xtensa_c_entry", "rea_xtensa_c_scale"];
    const readelf = await inspectXtensaReadelf(built.path, cNames, owned);
    const cTarget = await parseBinaryTarget(built.path);
    if (!cTarget.ok) throw cTarget.error;
    assert.deepEqual(cTarget.value.xtensa, readelf.xtensa);
    await open(built.path, built.sha256);
    const cProcedures = await call("list_procedures");
    for (const name of cNames)
      assert.ok(
        cProcedures.some(
          (procedure) =>
            procedure.value === name &&
            BigInt(procedure.address) === BigInt(readelf.symbols[name]),
        ),
        `${name} missing from Ghidra inventory`,
      );
    const cCallees = await call("procedure_callees", {
      procedure: readelf.symbols.rea_xtensa_c_entry,
    });
    assert.ok(
      cCallees.some(
        (address) =>
          BigInt(address) === BigInt(readelf.symbols.rea_xtensa_c_scale),
      ),
    );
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
      decompiled[name] = await call("procedure_pseudo_code", {
        procedure: readelf.symbols[name],
      });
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
const completed = await completeVerifierCommandCleanup(
  {
    run,
    workspaceFixture,
    closeCommands: () => commands.close(),
    primaryFailure: failure,
    label: "Xtensa",
    lineageWorkspace: "workspace",
  },
  async (completed) => {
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
    return completed;
  },
);
console.log(
  JSON.stringify(
    {
      verifier_run: completed,
      lane: "ghidra-xtensa",
      mocked: false,
      host: { platform: process.platform, architecture: process.arch },
      provider: { id: "ghidra", version: installation.providerVersion },
      c_fixture: process.env.REA_XTENSA_CC === undefined ? "skipped" : "built",
      lx106_fixture:
        process.env.REA_XTENSA_LX106_CC === undefined ? "skipped" : "built",
      fixtures: reports,
      cleanup: "complete",
    },
    null,
    2,
  ),
);
