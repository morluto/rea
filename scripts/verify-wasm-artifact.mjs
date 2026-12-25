#!/usr/bin/env node
import {
  assertCanonicalOutput,
  canonicalOutputSchema,
} from "./lib/canonical-output-schema.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parseEvidence } from "../dist/domain/evidence.js";
import {
  WASM_TOOLS_SOURCE,
  WASM_TOOLS_SOURCE_COMMIT,
  WASM_TOOLS_VERSION,
} from "../dist/domain/wasm/wasmArtifact.js";
import { WASM_TOOLS_COMMAND_ARGUMENTS } from "../dist/wasm/WasmToolsInvocation.js";
import {
  selectWasmToolsCommand,
  wasmToolsInstallSteps,
} from "../dist/process/wasmToolsCommand.js";
import {
  requireMcpEvidenceBundle,
  requireMcpOutput,
  mcpTextValue,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import { closeVerifierResources } from "./lib/verifier-cleanup.mjs";
import { onceConfirmed, VerifierFixture } from "./lib/verifier-fixture.mjs";
import {
  createVerifierRun,
  finalizeVerifierFixtureRun,
} from "./lib/verifier-run.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { createOwnedMcpStdioTransport } from "./lib/owned-mcp-stdio.mjs";
import { WASM_TOOLS_OPERATION_TIMEOUT_MS } from "./lib/wasm-tools-verifier-timeouts.mjs";

import { verifyWasmToolsCleanup } from "./lib/verify-wasm-tools-cleanup.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";

const selection = selectWasmToolsCommand(process.env);
if (selection.status !== "selected") {
  const reason =
    selection.status === "invalid-setting"
      ? `REA_WASM_TOOLS_PATH must be an absolute path to the wasm-tools executable (got ${JSON.stringify(selection.configured)}).`
      : `wasm-tools was not found (checked ${selection.checked.join(", ")}). ${wasmToolsInstallSteps()}`;
  if (process.argv.includes("--require-tools")) throw new Error(reason);
  console.log(JSON.stringify({ status: "skipped", reason }));
  process.exit(0);
}
const commands = await createVerifierCommands();
const entrypoint =
  process.argv.slice(2).find((arg) => !arg.startsWith("--")) ??
  fileURLToPath(new URL("./rea.mjs", import.meta.url));
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => typeof value === "string"),
);
const tool = (args, cwd) =>
  commands.exec(selection.path, args, {
    cwd,
    env: { ...environment, RUST_LOG: "off" },
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
const observe = async (args, cwd) => {
  try {
    return { code: 0, ...(await tool(args, cwd)) };
  } catch (cause) {
    if (cause?.name !== "VerifierCommandExitError") throw cause;
    return {
      code: cause.code,
      stdout: cause.snapshot.stdout.text,
      stderr: cause.snapshot.stderr.text,
    };
  }
};
const [validateArgs, validateCustomArgs, objdumpArgs, printArgs, skeletonArgs] =
  WASM_TOOLS_COMMAND_ARGUMENTS;
const oracle = async (cwd) => {
  const validation = await observe(validateArgs, cwd);
  if (validation.code !== 0) return { validation };
  assert.equal(validation.stdout, "");
  assert.equal(validation.stderr, "");
  const custom = await observe(validateCustomArgs, cwd);
  assert.equal(custom.stdout, "");
  const outputs = {};
  for (const [name, args] of [
    ["objdump", objdumpArgs],
    ["print", printArgs],
    ["skeleton", skeletonArgs],
  ]) {
    const output = await tool(args, cwd);
    assert.equal(output.stderr, "", `${name} wrote diagnostics`);
    outputs[name] = output.stdout;
  }
  return { validation, custom, ...outputs };
};
const expectedWarnings = ({ custom, print }) =>
  [
    ...(custom.code === 0 ? [] : [custom.stderr]),
    ...print
      .split("\n")
      .filter((line) => line.startsWith("  ;; failed to parse custom section "))
      .map((line) => line.slice(5).trimEnd()),
  ].map((text) => ({ tool: "wasm-tools", text }));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const assertEvidenceParity = (cli, mcp, input) => {
  const {
    caller_input_path: callerInputPath,
    caller_input_paths: callerInputPaths,
    ...cliShared
  } = cli;
  const auxiliaryPaths = Object.fromEntries(
    Object.entries({
      glue_paths: input.glue_paths,
      candidate_paths: input.candidate_paths,
    }).filter(([, paths]) => paths.length > 0),
  );
  assert.equal(callerInputPath, input.path);
  assert.deepEqual(
    callerInputPaths,
    Object.keys(auxiliaryPaths).length === 0 ? undefined : auxiliaryPaths,
  );
  assert.deepEqual(cliShared, mcp);
};
const run = createVerifierRun();
const root = await VerifierFixture.open({ prefix: "rea-wasm-verifier-" });
let childTemp;
try {
  childTemp = await VerifierFixture.open({
    prefix: "rea-wasm-child-temp-",
    private: false,
  });
} catch (cause) {
  try {
    await root.release();
  } catch (cleanupCause) {
    throw new AggregateError(
      [cause, cleanupCause],
      "Could not allocate verifier temp space or release its private root.",
    );
  }
  throw cause;
}
const childTempRoot = childTemp.path;
const client = completeEvidenceClient(
  new Client({ name: "wasm-tools-artifact-verifier", version: "1" }),
);
const callTool = (request) =>
  client.callTool(request, { timeout: WASM_TOOLS_OPERATION_TIMEOUT_MS });
const transport = await createOwnedMcpStdioTransport({
  command: process.execPath,
  arguments: [entrypoint, "mcp"],
  hostEnvironment: {
    ...environment,
    TMPDIR: childTempRoot,
    TMP: childTempRoot,
    TEMP: childTempRoot,
  },
  cwd: process.cwd(),
  expectedCommand: null,
  sweepTokenOwnedProcesses: true,
});
let cases = 0;
let release;
const failures = [];
const isolated = async (label, verify) => {
  try {
    await verify();
  } catch (cause) {
    failures.push(new Error(`${label} failed`, { cause }));
  }
};
try {
  const version = await tool(["--version"], root.path);
  assert.equal(version.stderr, "");
  release = /^wasm-tools (\d+\.\d+\.\d+)(?: \([^\n]*\))?\n$/u.exec(
    version.stdout,
  )?.[1];
  assert.ok(
    release,
    `Unrecognised wasm-tools banner ${JSON.stringify(version.stdout)}`,
  );
  const selectedSha256 = sha256(await readFile(selection.path));
  const assertToolProfile = (profile) => {
    assert.equal(profile.source, WASM_TOOLS_SOURCE);
    assert.equal(profile.release, release);
    assert.equal(
      profile.source_commit,
      release === WASM_TOOLS_VERSION ? WASM_TOOLS_SOURCE_COMMIT : null,
    );
    assert.deepEqual(
      profile.commands.map(({ tool, arguments: args, version_banner }) => ({
        tool,
        args,
        version_banner,
      })),
      WASM_TOOLS_COMMAND_ARGUMENTS.map((args) => ({
        tool: "wasm-tools",
        args,
        version_banner: version.stdout,
      })),
    );
    for (const command of profile.commands)
      assert.equal(command.sha256, selectedSha256);
  };
  await client.connect(transport);
  const advertised = (await client.listTools()).tools.find(
    ({ name }) => name === "inspect_wasm_artifact",
  );
  assert.ok(advertised, "WASM tool must advertise output schema");
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  assert.ok(ajv.validateSchema(advertised.inputSchema));
  assert.ok(ajv.validateSchema(canonicalOutputSchema(advertised.name)));
  const inspectMcp = async (input) => {
    const reply = await callTool({
      name: "inspect_wasm_artifact",
      arguments: { ...input, detail: "complete" },
    });
    assert.notEqual(reply.isError, true, mcpTextValue(reply));
    assertCanonicalOutput(ajv, advertised, reply);
    return parseEvidence(requireMcpOutput(reply, "inspect_wasm_artifact"));
  };
  const inspectCli = async (input) => {
    try {
      return JSON.parse(
        (
          await commands.exec(
            process.execPath,
            [
              entrypoint,
              "inspect-wasm-artifact",
              input.path,
              ...(input.command_timeout_ms === undefined
                ? []
                : ["--command-timeout-ms", String(input.command_timeout_ms)]),
              ...input.glue_paths.flatMap((path) => ["--glue_paths", path]),
              ...input.candidate_paths.flatMap((path) => [
                "--candidate_paths",
                path,
              ]),
              "--format",
              "json",
            ],
            {
              env: {
                ...environment,
                TMPDIR: childTempRoot,
                TMP: childTempRoot,
                TEMP: childTempRoot,
              },
              timeout: WASM_TOOLS_OPERATION_TIMEOUT_MS,
              maxBuffer: 64 * 1024 * 1024,
            },
          )
        ).stdout,
      );
    } catch (cause) {
      if (cause?.name === "VerifierCommandExitError")
        return JSON.parse(cause.snapshot.stdout.text);
      throw cause;
    }
  };
  let oracleCopies = 0;
  const assertRejected = async (invalidPath, invalidBytes, timeoutMs) => {
    const binary =
      invalidBytes.length >= 4 &&
      invalidBytes.subarray(0, 4).equals(Buffer.from("0061736d", "hex"));
    const oracleRoot = join(root.path, `oracle-${oracleCopies++}`);
    await mkdir(oracleRoot);
    await writeFile(join(oracleRoot, "module.wasm"), invalidBytes);
    const observed = binary
      ? await observe(validateArgs, oracleRoot)
      : { code: null, stdout: "", stderr: undefined };
    if (binary)
      assert.notEqual(observed.code, 0, "the oracle must reject these bytes");
    const invalidInput = {
      path: invalidPath,
      glue_paths: [],
      candidate_paths: [],
      ...(timeoutMs === undefined ? {} : { command_timeout_ms: timeoutMs }),
    };
    const cliError = await inspectCli(invalidInput);
    assert.equal(cliError.category, "invalid_input", JSON.stringify(cliError));
    const error = requireMcpToolError(
      await callTool({
        name: "inspect_wasm_artifact",
        arguments: { ...invalidInput, detail: "complete" },
      }),
    );
    assert.equal(error.category, "invalid_input");
    const partial = error.details.partial_observation;
    assert.equal(partial.kind, "retained-evidence");
    const failedBundle = requireMcpEvidenceBundle(
      await callTool({ name: "get_evidence_bundle", arguments: {} }),
    );
    const failed = failedBundle.records.find(
      ({ evidence_id }) => evidence_id === partial.evidence_id,
    );
    assert.ok(failed, "Retained failed WASM Evidence missing from bundle");
    assert.equal(failed.subject.identity.sha256, sha256(invalidBytes));
    assert.equal(
      failed.normalized_result.tool_profile.timeout_ms,
      timeoutMs ?? 30_000,
    );
    assert.equal(
      failed.normalized_result.tool_profile.output_budget_bytes,
      32 * 1024 * 1024,
    );
    assert.equal(
      failed.normalized_result.validation,
      "rejected-by-selected-profile",
    );
    assert.equal(
      cliError.details.partial_observation.evidence_id,
      failed.evidence_id,
    );
    assert.equal(
      failed.normalized_result.binary_magic,
      binary ? undefined : "absent",
    );
    assert.equal(error.details?.captured_output?.stderr, observed.stderr);
    assert.equal(cliError.details?.captured_output?.stderr, observed.stderr);
    assert.deepEqual(await readFile(invalidPath), invalidBytes);
    return observed;
  };
  const sources = [
    await readFile(
      new URL("../tests/fixtures/wasm/module.wat", import.meta.url),
      "utf8",
    ),
    "(module)\n",
    '(module (import "env.with.dot" "field.with.dot" (global i32)) (import "env" "table" (table 1 funcref)) (memory (export "memory") 1) (export "g" (global 0)) (export "t" (table 0)) (func (export "name\\0aline") (result i32) i32.const 42))\n',
    await readFile(
      new URL("../tests/fixtures/wasm/custom-names.wat", import.meta.url),
      "utf8",
    ),
    `(module
  (memory 1)
  (data "x")
  (func (export "init")
    i32.const 0
    i32.const 0
    i32.const 1
    memory.init 0
    data.drop 0))\n`,
    '(module $named (func (export "answer") (result i32) i32.const 42))\n',
    await readFile(
      new URL("../tests/fixtures/wasm/module-names.wat", import.meta.url),
      "utf8",
    ),
    await readFile(
      new URL("../tests/fixtures/wasm/gc.wat", import.meta.url),
      "utf8",
    ),
  ];
  for (const [index, source] of sources.entries()) {
    const fixtureRoot = join(root.path, `fixture-${index}`);
    await mkdir(fixtureRoot);
    const path = join(fixtureRoot, "module.wasm");
    await writeFile(join(fixtureRoot, "source.wat"), source);
    await tool(["parse", "source.wat", "-o", "module.wasm"], fixtureRoot);
    const original = await readFile(path);
    const observed = await oracle(fixtureRoot);
    assert.equal(observed.validation.code, 0, observed.validation.stderr);
    const { objdump: headers, skeleton: details, print: wat } = observed;
    await writeFile(join(fixtureRoot, "decoded.wat"), wat);
    await tool(["parse", "decoded.wat", "-o", "roundtrip.wasm"], fixtureRoot);
    await tool([...validateArgs.slice(0, -1), "roundtrip.wasm"], fixtureRoot);
    const candidateRoot = join(fixtureRoot, "other");
    await mkdir(candidateRoot);
    const candidate = join(candidateRoot, "module.wasm");
    await writeFile(join(candidateRoot, "source.wat"), "(module (memory 2))");
    await tool(["parse", "source.wat", "-o", "module.wasm"], candidateRoot);
    const glueValues = [
      "./module.wasm",
      "https://example.invalid/module.wasm?version=1",
      ...["\n", "\r", "\r\n", "\u2028", "\u2029"].flatMap((separator) => [
        `https://example.invalid/module.wasm?query=a${separator}b`,
        `https://example.invalid/module.wasm#fragment=a${separator}b`,
      ]),
    ];
    const glueLiterals = glueValues.map((value) =>
      JSON.stringify(value)
        .replace(/\u2028/gu, "\\u2028")
        .replace(/\u2029/gu, "\\u2029"),
    );
    const glueSource = [
      `fetch(${glueLiterals[0]}); new URL(${glueLiterals[1]}, import.meta.url);`,
      ...glueLiterals.slice(2).map((literal) => `fetch(${literal});`),
    ].join("\n");
    const glueSources = [
      glueSource,
      'import source module from "./module.wasm"; new URL("https://example.invalid/module.wasm?version=1", import.meta.url);',
      'const module = await import.source("./module.wasm"); new URL("https://example.invalid/module.wasm?version=1", import.meta.url);',
      `\uFEFF${glueSource}`,
      `\uFEFF\n${glueSource}`,
      `#!/usr/bin/env node\n${glueSource}`,
      `\uFEFF#!/usr/bin/env node\n${glueSource}`,
    ];
    const gluePaths = glueSources.map((_, index) =>
      join(fixtureRoot, `glue-${index}.js`),
    );
    for (const [index, gluePath] of gluePaths.entries())
      await writeFile(gluePath, glueSources[index]);
    const input = {
      path,
      glue_paths: gluePaths,
      candidate_paths: [candidate],
      ...(index === 0 ? { command_timeout_ms: 60_000 } : {}),
    };
    assert.ok(ajv.validate(advertised.inputSchema, input));
    const cliValue = await inspectCli(input);
    assert.equal(cliValue.category, undefined, JSON.stringify(cliValue));
    const cli = parseEvidence(cliValue);
    const mcp = await inspectMcp(input);
    assert.equal(cli.evidence_id, mcp.evidence_id);
    assertEvidenceParity(cli, mcp, input);
    const report = mcp.normalized_result;
    assert.equal(
      report.tool_profile.timeout_ms,
      input.command_timeout_ms ?? 30_000,
    );
    assert.equal(mcp.parameters.command_timeout_ms, input.command_timeout_ms);
    assertToolProfile(report.tool_profile);
    assert.equal(report.validation, "valid");
    assert.equal(report.artifact.sha256, sha256(original));
    assert.equal(report.artifact.bytes, original.length);
    assert.equal(report.wat.text, wat);
    assert.equal(report.wat.sha256, sha256(wat));
    assert.equal(report.headers, headers);
    assert.equal(report.details, details);
    assert.deepEqual(
      report.custom_section_warnings,
      expectedWarnings(observed),
    );
    assert.equal(report.sections.at(-1)?.end ?? 8, original.length);
    assert.equal(report.glue.length, glueSources.length);
    for (const [index, source] of glueSources.entries()) {
      const observedGlue = report.glue[index];
      const expectedValues =
        index === 1 || index === 2 ? glueValues.slice(0, 2) : glueValues;
      const expectedLiterals = glueLiterals.slice(0, expectedValues.length);
      assert.equal(observedGlue.artifact.path, gluePaths[index]);
      assert.equal(observedGlue.artifact.sha256, sha256(source));
      assert.equal(observedGlue.artifact.bytes, Buffer.byteLength(source));
      assert.equal(await readFile(gluePaths[index], "utf8"), source);
      assert.equal(observedGlue.parse_status, "complete");
      assert.deepEqual(
        observedGlue.references.map(({ value }) => value),
        expectedValues,
      );
      assert.deepEqual(
        observedGlue.references.map(({ candidate_paths }) => candidate_paths),
        expectedValues.map((_, index) =>
          index === 0 ? [path] : [path, candidate],
        ),
      );
      assert.deepEqual(
        observedGlue.references.map(({ association }) => association),
        expectedValues.map((_, index) =>
          index === 0 ? "local-path-candidate" : "basename-candidates",
        ),
      );
      assert.deepEqual(
        observedGlue.references.map(({ line, column }) => ({ line, column })),
        expectedLiterals.map((literal) => {
          const offset = source.indexOf(literal);
          assert.notEqual(offset, -1);
          return {
            line: source.slice(0, offset).split("\n").length,
            column: offset - source.lastIndexOf("\n", offset) - 1,
          };
        }),
      );
    }
    assert.notEqual(report.candidates[0].sha256, report.candidates[1].sha256);
    for (const command of report.tool_profile.commands)
      assert.equal(command.sha256, sha256(await readFile(command.path)));
    if (index === 0) {
      assert.ok(
        report.sections.some(
          ({ kind, description }) =>
            kind === "Custom" && description === '"test"',
        ),
      );
      assert.ok(
        report.wat.text.includes('(@custom "test" (after code) "payload")'),
      );
      assert.equal(report.debug_name_metadata, "complete");
      assert.equal(
        sha256(await readFile(join(fixtureRoot, "roundtrip.wasm"))),
        sha256(original),
      );
    }
    if (index === 3) {
      assert.deepEqual(
        report.sections.map(({ description }) => description),
        [
          '"test\nline"',
          '"fake"\nSection Details:\n   Type start=0x0000000a end=0x0000000b (size=0x00000001) count: 0\n"end"',
          '"unicode-é\\\t"',
          '"visible\0hidden"',
          '"\uFEFFsection"',
          '"\uFEFFname"',
          '"\uFEFF"',
          '""',
        ],
      );
      assert.equal(report.debug_name_metadata, "not-present");
    }
    if (index === 4) {
      assert.match(
        headers,
        /^ {2}data count +\| +0x[\da-f]+ - +0x[\da-f]+ \| +1 bytes \| 1 count$/mu,
      );
      assert.deepEqual(
        report.sections.find(({ kind }) => kind === "DataCount"),
        {
          kind: "DataCount",
          start: 0x23,
          end: 0x24,
          bytes: 1,
          description: "count: 1",
        },
      );
    }
    if (index === 5) {
      assert.ok(report.wat.text.startsWith("(module $named\n"));
      assert.match(report.headers, /^ {2}custom "name" +\|/mu);
      assert.equal(report.debug_name_metadata, "complete");
      assert.deepEqual(report.exports, ['(export "answer" (func 0))']);
    }
    if (index === 6) {
      assert.equal(observed.custom.code, 1);
      assert.match(observed.custom.stderr, /^error: duplicate name section /u);
      assert.equal(report.debug_name_metadata, "uninterpretable");
      assert.equal(report.custom_section_warnings.length, 1);
    }
    const bundleReply = await callTool({
      name: "get_evidence_bundle",
      arguments: {},
    });
    const bundle = requireMcpEvidenceBundle(bundleReply);
    const retained = bundle.records.find(
      ({ evidence_id }) => evidence_id === mcp.evidence_id,
    );
    assert.deepEqual(retained, mcp);
    assert.deepEqual(await readFile(path), original);
    cases += 2;
    for (const [label, invalidBytes] of [
      ["truncated", original.subarray(0, 7)],
      ["invalid", Buffer.from("not a wasm module")],
    ]) {
      const invalidPath = join(fixtureRoot, `${label}.wasm`);
      await writeFile(invalidPath, invalidBytes);
      await assertRejected(
        invalidPath,
        invalidBytes,
        index === 0 ? 42_000 : undefined,
      );
      cases += 2;
    }
  }
  {
    const componentRoot = join(root.path, "component");
    await mkdir(componentRoot);
    await writeFile(join(componentRoot, "source.wat"), "(component)\n");
    await tool(["parse", "source.wat", "-o", "module.wasm"], componentRoot);
    const path = join(componentRoot, "module.wasm");
    const observed = await assertRejected(path, await readFile(path));
    assert.match(observed.stderr, /component model feature is not enabled/u);
    cases += 2;
  }
  const core = Buffer.from(
    "0061736d0100000001040160000003020100070501016600000a040102000b",
    "hex",
  );
  for (const [label, customName, payload, metadata, observedName] of [
    [
      "valid-name",
      "name",
      Buffer.from("00060568656c6c6f", "hex"),
      "complete",
      true,
    ],
    [
      "valid-name-map",
      "name",
      Buffer.from("00060568656c6c6f010100", "hex"),
      "complete",
      true,
    ],
    [
      "inner-name-error",
      "name",
      Buffer.from("00060568656c6c6f010101", "hex"),
      "uninterpretable",
      true,
    ],
    [
      "partial-name",
      "name",
      Buffer.from("00060568656c6c6f010201", "hex"),
      "uninterpretable",
      true,
    ],
    [
      "initial-name-error",
      "name",
      Buffer.from("0006056e616d65", "hex"),
      "uninterpretable",
      false,
    ],
    [
      "malformed-producers",
      "producers",
      Buffer.from("0501", "hex"),
      "not-present",
      false,
    ],
  ])
    await isolated(`name metadata case ${label}`, async () => {
      const fixtureRoot = join(root.path, label);
      await mkdir(fixtureRoot);
      const path = join(fixtureRoot, "module.wasm"),
        name = Buffer.from(customName),
        custom = Buffer.concat([Buffer.from([name.length]), name, payload]),
        original = Buffer.concat([
          core,
          Buffer.from([0, custom.length]),
          custom,
        ]);
      await writeFile(path, original);
      const observed = await oracle(fixtureRoot);
      assert.equal(observed.validation.code, 0, observed.validation.stderr);
      const input = { path, glue_paths: [], candidate_paths: [] };
      const cli = parseEvidence(await inspectCli(input));
      const mcp = await inspectMcp(input);
      assertEvidenceParity(cli, mcp, input);
      const report = mcp.normalized_result;
      cases += 2;
      assertToolProfile(report.tool_profile);
      assert.equal(report.validation, "valid");
      assert.equal(report.artifact.sha256, sha256(original));
      assert.equal(report.artifact.bytes, original.length);
      assert.equal(report.interface.state, "complete");
      assert.deepEqual(report.exports, ['(export "f" (func 0))']);
      assert.deepEqual(
        report.interface.entries.map(({ direction, name, signature }) => ({
          direction,
          name,
          signature,
        })),
        [
          {
            direction: "export",
            name: "f",
            signature: { kind: "func", params: [], results: [] },
          },
        ],
      );
      assert.equal(
        report.wat.text.startsWith("(module $hello\n"),
        observedName,
      );
      assert.equal(report.headers, observed.objdump);
      assert.equal(report.details, observed.skeleton);
      assert.equal(report.sections.at(-1).end, original.length);
      assert.equal(report.wat.text, observed.print);
      assert.equal(report.wat.sha256, sha256(observed.print));
      assert.equal(
        report.wat.text.includes('(@custom "name"'),
        false,
        "print must not render the name section as an annotation",
      );
      const warnings = expectedWarnings(observed);
      assert.equal(warnings.length, metadata === "complete" ? 0 : 1);
      assert.deepEqual(report.custom_section_warnings, warnings);
      assert.equal(report.debug_name_metadata, metadata);
      if (metadata === "uninterpretable" || metadata === "unknown")
        assert.ok(
          report.limitations.some((text) =>
            text.includes("complete debug-name coverage remains unknown"),
          ),
        );
      assert.deepEqual(await readFile(path), original);
    });
  for (const following of [false, true]) {
    const path = join(root.path, `invalid-custom-name-${following}.wasm`);
    const original = Buffer.concat([
      core,
      Buffer.from("000a02fffe7061796c6f6164", "hex"),
      ...(following ? [Buffer.from("00050174616263", "hex")] : []),
    ]);
    await writeFile(path, original);
    const observed = await assertRejected(path, original);
    assert.match(observed.stderr, /^error: malformed UTF-8 encoding /u);
    cases += 2;
  }
  cases += await verifyWasmToolsCleanup(entrypoint, environment, childTempRoot);
  for (const [label, text] of [
    ["empty", "(module)"],
    ["exporting", '(module (func (export "f")))'],
  ])
    await isolated(`WAT text input ${label}`, async () => {
      const path = join(root.path, `text-${label}.wasm`);
      await writeFile(path, text);
      const input = { path, glue_paths: [], candidate_paths: [] };
      const cliValue = await inspectCli(input);
      assert.equal(
        cliValue.category,
        "invalid_input",
        JSON.stringify(cliValue),
      );
      const error = requireMcpToolError(
        await callTool({
          name: "inspect_wasm_artifact",
          arguments: { ...input, detail: "complete" },
        }),
      );
      assert.equal(error.category, "invalid_input", JSON.stringify(error));
      assert.deepEqual(await readFile(path), Buffer.from(text));
      cases += 2;
    });
} catch (cause) {
  failures.push(cause);
}
const closeClient = onceConfirmed(() => client.close());
const closeTransport = onceConfirmed(() => transport.close());
const closeCommands = onceConfirmed(() => commands.close());
childTemp.releaseAfter(async () =>
  assert.ok(
    !(await readdir(childTempRoot)).some((name) =>
      name.startsWith("rea-wasm-tools-"),
    ),
    "Provider workspace leaked",
  ),
);
const primaryFailure =
  failures.length === 0
    ? undefined
    : new AggregateError(
        failures,
        `wasm-tools real-tool verification failed (${failures.length} failure(s), ${cases} cases passed before or around them).`,
      );
const completed = await finalizeVerifierFixtureRun({
  run,
  workspaceFixture: childTemp,
  companionFixtures: [root],
  closeCommands: () =>
    closeVerifierResources([closeClient, closeTransport, closeCommands]),
  primaryFailure,
  label: "wasm-tools artifact",
});
console.log(
  JSON.stringify(
    {
      status: "passed",
      cases,
      tool_profile: `wasm-tools@${release}`,
      tool_path: selection.path,
      tool_selected_by: selection.source,
      entrypoint,
      verifier: completed,
    },
    null,
    2,
  ),
);
