import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { parseAnalysisSnapshot } from "../dist/domain/analysisSnapshot.js";
import { parseEvidence } from "../dist/domain/evidence.js";
import { GHIDRA_VARIANT_LANGUAGES } from "../dist/ghidra/GhidraRawBinaryLanguage.js";
import {
  CORTEX_M0_SOURCE,
  CORTEX_M55_SOURCE,
  THUMB2_SOURCE,
  V8M_BASELINE_SOURCE,
  V8M_MSPLIM_SOURCE,
  cortexM0Fixture,
  cortexM55Fixture,
  thumb2Fixture,
  v8mBaselineFixture,
  v8mMsplimFixture,
} from "../tests/conformance/ghidra/cortexM.fixture.mjs";
import { inspectVerifierGhidraFromEnvironment } from "./lib/ghidra-installation-inspection.mjs";
import { llvmThumbMnemonics } from "./lib/llvm-thumb-oracle.mjs";
import {
  requireMcpLifecycleResult,
  requireMcpOutput,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";
import {
  completeEvidenceClient,
  completeEvidenceCliArguments,
} from "./lib/complete-evidence.mjs";
import { linkedSessionLimitationReader } from "./lib/linked-session-limitations.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";

if (process.argv.length !== 2)
  throw new Error("Usage: node scripts/verify-real-ghidra-cortex-m.mjs");
if (!["linux", "darwin"].includes(process.platform))
  throw new Error(
    "Cortex-M verification requires a Linux or macOS Ghidra host.",
  );
if (process.env.GHIDRA_INSTALL_DIR === undefined)
  throw new Error(
    "Set GHIDRA_INSTALL_DIR to a bring-your-own Ghidra installation.",
  );
const installation = await inspectVerifierGhidraFromEnvironment(process.env);
assert.equal(installation.status, "available", JSON.stringify(installation));
const run = createVerifierRun();
const commands = await createVerifierCommands();
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-cortex-m-proof-",
});
const workspace = workspaceFixture.path;
const llvm = {
  clang: process.env.REA_CLANG ?? "clang",
  objdump: process.env.REA_LLVM_OBJDUMP ?? "llvm-objdump",
  commands,
  workspace,
};
const oracle = new Map();
const runtime = join(workspace, "runtime");
await mkdir(runtime);
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  TMPDIR: runtime,
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "ghidra",
  REA_PROCESS_RUN_ID: run.run_id,
  GHIDRA_INSTALL_DIR: process.env.GHIDRA_INSTALL_DIR,
  ...(process.env.JAVA_HOME === undefined
    ? {}
    : { JAVA_HOME: process.env.JAVA_HOME }),
  ...(process.env.GHIDRA_HEADLESS_MAXMEM === undefined
    ? {}
    : { GHIDRA_HEADLESS_MAXMEM: process.env.GHIDRA_HEADLESS_MAXMEM }),
};
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint, "mcp"],
  env,
  stderr: "pipe",
});
const client = completeEvidenceClient(
  new Client({ name: "rea-real-cortex-m-proof", version: "1" }),
);
let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr = (stderr + chunk.toString()).slice(-65536);
});
const hex = (value) => `0x${value.toString(16)}`;
const word = (value) => `0x${value.toString(16).padStart(8, "0")}`;
let report;
try {
  for (const source of [
    CORTEX_M0_SOURCE,
    THUMB2_SOURCE,
    V8M_BASELINE_SOURCE,
    V8M_MSPLIM_SOURCE,
    CORTEX_M55_SOURCE,
  ])
    oracle.set(source, await llvmThumbMnemonics(source, llvm));
  await client.connect(transport);
  const cases = [];
  for (const base of [0, 0x08000000])
    cases.push(
      await verifyCase({
        name: `armv6-m-${hex(base)}`,
        variant: "armv6-m",
        base,
        bytes: cortexM0Fixture(base),
        source: CORTEX_M0_SOURCE,
        stackPointer: 0x20001000,
      }),
    );
  cases.push(
    await verifyCase({
      name: "armv6-m-prefixed",
      variant: "armv6-m",
      base: 0x10000000,
      prefix: 0x100,
      bytes: cortexM0Fixture(0x10000000, 0x100),
      source: CORTEX_M0_SOURCE,
      stackPointer: 0x20001000,
    }),
  );
  for (const [variant, base] of [
    ["armv7-m", 0],
    ["armv7e-m", 0x08000000],
  ])
    cases.push(
      await verifyCase({
        name: `${variant}-thumb2-${hex(base)}`,
        variant,
        base,
        bytes: thumb2Fixture(base),
        source: THUMB2_SOURCE,
        stackPointer: 0x20003000,
      }),
    );
  cases.push(
    await verifyCase({
      name: "armv8-m.base",
      variant: "armv8-m.base",
      base: 0x08000000,
      bytes: v8mBaselineFixture(0x08000000),
      source: V8M_BASELINE_SOURCE,
      stackPointer: 0x20004000,
    }),
  );
  cases.push(
    await verifyCase({
      name: "armv8-m.main-msplim",
      variant: "armv8-m.main",
      base: 0x08000000,
      bytes: v8mMsplimFixture(0x08000000),
      source: V8M_MSPLIM_SOURCE,
      stackPointer: 0x20002000,
    }),
  );
  cases.push(
    await verifyCase({
      name: "armv8.1-m.main-m55",
      variant: "armv8.1-m.main",
      base: 0,
      bytes: cortexM55Fixture(0),
      source: CORTEX_M55_SOURCE,
      stackPointer: 0x20005000,
      notDisassembled: [0x5c],
      loopBranches: [0x46, 0x58],
    }),
  );
  const identity = await verifyIdentityAndSnapshots();
  const intelHex =
    process.platform === "linux" ? await verifyIntelHexProgram() : undefined;
  assert.deepEqual(
    (await readdir(runtime)).filter((name) => name.startsWith("rea-ghidra-")),
    [],
    "Owned Ghidra runtime survived close",
  );
  report = {
    ok: true,
    mocked: false,
    lane: "ghidra-cortex-m",
    host: process.platform,
    provider: { id: "ghidra", version: installation.providerVersion },
    oracle: "llvm",
    cases,
    identity,
    ...(intelHex === undefined ? {} : { intel_hex_program: intelHex }),
    transport: { cli: true, stdio_mcp: true },
    original_unchanged: true,
  };
} catch (error) {
  if (stderr.trim()) process.stderr.write(stderr);
  throw error;
} finally {
  await client.close();
  await transport.close();
  await workspaceFixture.closeEarly([() => commands.close()]);
}
const verifierRun = await completeVerifierRun(run);
assertVerifierCleanupComplete(verifierRun.process_lineage);
await workspaceFixture.release();
process.stdout.write(
  JSON.stringify({
    verifier_run: verifierRun,
    ...report,
    cleanup: "complete",
  }) + "\n",
);

async function verifyCase(fixture) {
  const prefix = fixture.prefix ?? 0;
  const address = (offset) => hex(fixture.base + prefix + offset);
  const entry = address(0x40);
  const digest = createHash("sha256").update(fixture.bytes).digest("hex");
  const path = join(workspace, `${fixture.name}.bin`);
  await writeFile(path, fixture.bytes);
  const selection = {
    path,
    format: "raw-binary",
    architecture: "arm",
    architecture_variant: fixture.variant,
    base_address: hex(fixture.base),
    ...(prefix === 0 ? {} : { vector_table_address: address(0) }),
  };
  const opened = await call("open_binary", selection);
  assert.deepEqual(
    {
      entry_point: opened.entry_point,
      base_address: opened.base_address,
      architecture_variant: opened.architecture_variant,
      vector_table_address: opened.vector_table_address,
    },
    {
      entry_point: entry,
      base_address: hex(fixture.base),
      architecture_variant: fixture.variant,
      vector_table_address: address(0),
    },
  );
  const image = await call("inspect_native_load_image", {}, digest);
  const loaded = image.normalized_result;
  assert.equal(loaded.status, "verified", JSON.stringify(image));
  assert.equal(loaded.layout, "segments");
  assert.equal(loaded.version, 1);
  assert.equal(loaded.language_id, GHIDRA_VARIANT_LANGUAGES[fixture.variant]);
  assert.deepEqual(loaded.segments, [
    {
      name: "image",
      address: hex(fixture.base),
      size: fixture.bytes.length,
      backing: { kind: "source-range", source: 0, offset: 0 },
    },
  ]);
  assert.deepEqual(loaded.entries, [
    {
      address: entry,
      isa_mode: "thumb",
      role: "reset",
      basis: "vector-table",
    },
  ]);
  assert.equal(
    image.analysis_profile.parameters.processor_labels,
    "not-applied",
  );
  assert.deepEqual(
    loaded.observations.entry_points,
    [entry],
    "Processor-defined vector labels became entries",
  );
  assert.deepEqual(loaded.vector_table, {
    address: address(0),
    initial_stack_pointer: word(fixture.stackPointer),
    reset_vector: word(fixture.base + prefix + 0x41),
  });
  assert.ok(
    loaded.checks.some(
      (check) =>
        check.name === "entry_context.TMode" &&
        check.matched &&
        check.observed === "0x1",
    ),
  );
  const memory = await call(
    "read_bytes",
    { address: hex(fixture.base), length: fixture.bytes.length },
    digest,
  );
  assert.equal(
    memory.normalized_result.bytes_hex,
    fixture.bytes.toString("hex"),
  );
  const { loopBranches } = await verifyDecoding(fixture, address, digest);
  await verifyOddEntryAndCli(fixture, selection, image, path);
  const notDisassembled = (fixture.notDisassembled ?? []).map(address);
  return {
    name: fixture.name,
    variant: fixture.variant,
    base: hex(fixture.base),
    entry,
    sha256: digest,
    language_id: loaded.language_id,
    thumb_entry_context: true,
    only_entry: entry,
    llvm_mnemonics_matched:
      oracle.get(fixture.source).size - notDisassembled.length,
    ...(notDisassembled.length === 0
      ? {}
      : { not_disassembled: notDisassembled }),
    ...(loopBranches.length === 0 ? {} : { loop_branches: loopBranches }),
    odd_entry_refused: true,
    cli_mcp_parity: true,
  };
}

function canonicalMnemonic(name) {
  return name
    ?.toLowerCase()
    .replace(/\.[nw]$/u, "")
    .replace(/\.(eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al)$/u, "$1");
}

function sameMnemonic(ghidra, llvm) {
  const left = canonicalMnemonic(ghidra) ?? "";
  const right = canonicalMnemonic(llvm) ?? "";
  if (left === right) return true;
  const typed = /^(.+)\.([su]?)(8|16|32|64)$/u;
  const a = typed.exec(left);
  const b = typed.exec(right);
  return (
    a !== null &&
    b !== null &&
    a[1] === b[1] &&
    a[3] === b[3] &&
    (a[2] === "" || b[2] === "")
  );
}

async function verifyDecoding(fixture, address, digest) {
  const prefix = fixture.prefix ?? 0;
  const entry = address(0x40);
  const unreached = new Set(fixture.notDisassembled ?? []);
  const disagreements = [];
  for (const [offset, mnemonic] of oracle.get(fixture.source)) {
    const decoded = (
      await call(
        "inspect_native_instruction",
        { address: address(offset) },
        digest,
      )
    ).normalized_result;
    if (unreached.has(offset)) {
      if (decoded.status !== "not-in-listing")
        disagreements.push({
          address: address(offset),
          llvm: mnemonic,
          ghidra: decoded.raw_disassembly ?? decoded.status,
          expected: "not disassembled",
        });
      continue;
    }
    const tmode = decoded.decoder_context?.find(
      (context) => context.register === "TMode",
    )?.value;
    if (
      decoded.status !== "decoded" ||
      !sameMnemonic(decoded.mnemonic, mnemonic) ||
      tmode !== "1"
    )
      disagreements.push({
        address: address(offset),
        llvm: mnemonic,
        ghidra: decoded.raw_disassembly ?? decoded.status,
        tmode,
      });
  }
  assert.deepEqual(
    disagreements,
    [],
    `${fixture.name}: ${JSON.stringify(disagreements)}`,
  );
  const procedures = await call("list_procedures", {}, digest);
  assert.ok(
    procedures.normalized_result.some((item) => item.address === entry),
  );
  assert.ok(
    !procedures.normalized_result.some((item) => item.address === address(0)),
    "Vector table became a function",
  );
  if (fixture.source === V8M_MSPLIM_SOURCE) {
    const msplim = await call(
      "inspect_native_instruction",
      { address: address(0x48) },
      digest,
    );
    assert.match(msplim.normalized_result.raw_disassembly ?? "", /msplim/iu);
  } else if (fixture.source === CORTEX_M0_SOURCE) {
    const helper = await call(
      "procedure_pseudo_code",
      { procedure: address(0x56) },
      digest,
    );
    assert.match(helper.normalized_result, /\+\s*(?:3|0x3)\b/u);
    const caller = await call(
      "procedure_pseudo_code",
      { procedure: entry },
      digest,
    );
    assert.match(caller.normalized_result, /==\s*(?:10|0xa)\b/iu);
    const byOffset = await call(
      "procedure_pseudo_code",
      { procedure: `file-offset:${hex(prefix + 0x56)}` },
      digest,
    );
    assert.equal(byOffset.normalized_result, helper.normalized_result);
  }
  const loopBranches = [];
  const delivered = linkedSessionLimitationReader((name, args) =>
    client.callTool({ name, arguments: args }, { timeout: 240000 }),
  );
  for (const offset of fixture.loopBranches ?? []) {
    const evidence = await call(
      "inspect_native_instruction",
      { address: address(offset) },
      digest,
    );
    assert.ok(
      (await delivered(evidence)).some((text) =>
        text.includes("low-overhead-loop"),
      ),
      `${fixture.name}: results omit the low-overhead-loop limitation`,
    );
    const { raw_disassembly: disassembly, flow } = evidence.normalized_result;
    loopBranches.push({
      address: address(offset),
      disassembly,
      conditional: flow.conditional,
      destinations: flow.direct_destinations,
    });
  }
  return { loopBranches };
}

async function verifyOddEntryAndCli(fixture, selection, image, path) {
  const prefix = fixture.prefix ?? 0;
  const address = (offset) => hex(fixture.base + prefix + offset);
  const entry = address(0x40);
  const before = (await call("binary_session")).analysis_run.run_id;
  const { vector_table_address: _table, ...explicit } = selection;
  const odd = requireMcpToolError(
    await client.callTool({
      name: "open_binary",
      arguments: { ...explicit, entry_point: address(0x41) },
    }),
  );
  assert.equal(odd.details?.diagnostics?.code_address, entry);
  assert.match(
    String(odd.details?.diagnostics?.suggestion),
    /Omit entry_point/u,
  );
  assert.equal((await call("binary_session")).analysis_run.run_id, before);
  await call("close_binary");
  await verifyCliImage(image, path, [
    "--target-format",
    "raw-binary",
    "--architecture",
    "arm",
    "--architecture-variant",
    fixture.variant,
    "--base-address",
    hex(fixture.base),
    ...(prefix === 0 ? [] : ["--vector-table-address", address(0)]),
  ]);
  assert.deepEqual(await readFile(path), fixture.bytes);
}

async function verifyCliImage(image, path, flags) {
  const cli = parseEvidence(
    JSON.parse(
      (
        await commands.exec(
          process.execPath,
          [
            entrypoint,
            ...(await completeEvidenceCliArguments([
              "inspect-native-load-image",
              path,
              ...flags,
              "--provider",
              "ghidra",
              "--json",
            ])),
          ],
          { env, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 },
        )
      ).stdout,
    ),
  );
  assert.equal(cli.analysis_profile.digest, image.analysis_profile.digest);
  assert.deepEqual(cli.normalized_result, image.normalized_result);
  assert.deepEqual(cli.subject.identity, image.subject.identity);
  return cli;
}

async function verifyIntelHexProgram() {
  const path = join(workspace, "two-tables.hex");
  const snapshotPath = join(workspace, "two-tables.snapshot.json");
  const bytes = Buffer.from(`:020000040800F2
:10D000000054002001500108000000000000000052
:10D010000000000000000000000000000000000010
:10D020000000000000000000000000000000000000
:10D0300000000000000000000000000000000000F0
:04D040000D50010886
:020000040801F1
:1050000010B508F0FDFF10BD2520704752207047F5
:020000040800F2
:1030000000540020015001080000000000000000F2
:1030100000000000000000000000000000000000B0
:1030200000000000000000000000000000000000A0
:103030000000000000000000000000000000000090
:04304000095001082A
:020000040801F1
:08E0000000487047012B0B00E2
:00000001FF
`);
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path, bytes, { flag: "wx" });
  const first = "0x8003000";
  const second = "0x800d000";
  const reset = "0x8015000";
  const helper = "0x801e000";
  const selection = {
    path,
    provider_id: "ghidra",
    format: "intel-hex-program",
    architecture: "arm",
    architecture_variant: "armv7-m",
    vector_table_address: first,
  };
  const observe = (operation, parameters = {}) =>
    call(operation, parameters, digest, selection.format);
  const opened = await call("open_binary", selection);
  assert.equal(opened.entry_point, reset);
  assert.equal(opened.vector_table_address, first);
  const image = await observe("inspect_native_load_image");
  const load = image.normalized_result;
  assert.equal(load.status, "verified");
  assert.equal(load.decoded_bytes, 160);
  assert.deepEqual(load.entry, {
    address: reset,
    isa_mode: "thumb",
    role: "reset",
    basis: "vector-table",
  });
  const checkInterrupt = async (evidence, table, handler, instructionBytes) => {
    const selectedLoad = evidence.normalized_result;
    assert.equal(selectedLoad.vector_table.address, table);
    const slotAddress = hex(Number(table) + 0x40);
    const slot = await observe("read_bytes", {
      address: slotAddress,
      length: 4,
    });
    assert.deepEqual(slot.subject.identity, evidence.subject.identity);
    const vectorWord = Buffer.from(
      slot.normalized_result.bytes_hex,
      "hex",
    ).readUInt32LE();
    assert.equal(vectorWord, Number(handler) + 1);
    const code = await observe("read_bytes", { address: handler, length: 4 });
    assert.deepEqual(code.subject.identity, evidence.subject.identity);
    assert.equal(code.normalized_result.bytes_hex, instructionBytes);
    const irq0 = selectedLoad.limitations.filter((line) =>
      /\bIRQ 0\b/u.test(line),
    );
    assert.equal(
      irq0.length,
      1,
      `${table} IRQ 0: ${JSON.stringify(selectedLoad.limitations)}`,
    );
    const [limitation] = irq0;
    assert.match(limitation, /read_bytes.*\blength 2\b/u);
    const values = limitation.match(/\b0x[0-9a-f]+\b/giu) ?? [];
    for (const value of [slotAddress, word(vectorWord), handler])
      assert.ok(
        values.includes(value),
        `${table} IRQ 0 omitted ${value}: ${limitation}`,
      );
    return { handler, limitation };
  };
  const firstInterrupt = await checkInterrupt(
    image,
    first,
    "0x8015008",
    "25207047",
  );
  assert.deepEqual(
    load.regions.map(({ address, size, backing }) => [
      address,
      size,
      backing.first_line,
      backing.last_line,
    ]),
    [
      [first, 68, 10, 14],
      [second, 68, 2, 6],
      [reset, 16, 8, 8],
      [helper, 8, 16, 16],
    ],
  );
  assert.ok(
    load.observations.mappings.every((block) => block.file_offset === null),
  );
  const dossier = await observe("analyze_function", {
    procedure: reset,
    detail: "complete",
  });
  assert.ok(
    dossier.normalized_result.callees.some(({ address }) => address === helper),
  );
  const bad = requireMcpToolError(
    await client.callTool({
      name: "open_binary",
      arguments: { ...selection, vector_table_address: "0x8003400" },
    }),
  );
  assert.equal(bad.code, "invalid_request");
  for (const [address, expected] of [
    [helper, "00487047012b0b00"],
    ["0x801e004", "012b0b00"],
    ["0x8003400", ""],
  ]) {
    const read = await observe("read_bytes", { address, length: 8 });
    assert.deepEqual(read.subject.identity, image.subject.identity);
    assert.deepEqual(read.normalized_result, {
      address,
      requested_bytes: 8,
      returned_bytes: expected.length / 2,
      bytes_hex: expected,
      complete: expected.length === 16,
    });
  }
  await call("close_binary", { snapshot_path: snapshotPath });
  const saved = await readFile(snapshotPath);
  const crossed = requireMcpToolError(
    await client.callTool({
      name: "open_binary",
      arguments: {
        ...selection,
        vector_table_address: second,
        snapshot_path: snapshotPath,
      },
    }),
  );
  assert.equal(crossed.code, "evidence_integrity_mismatch");
  assert.equal((await call("binary_session")).open, false);
  assert.deepEqual(await readFile(snapshotPath), saved);
  await call("open_binary", { ...selection, snapshot_path: snapshotPath });
  const replay = await observe("inspect_native_load_image");
  assert.deepEqual(replay.normalized_result, load);
  assert.ok(replay.evidence_links.includes(image.evidence_id));
  await call("close_binary");
  const other = await call("open_binary", {
    ...selection,
    vector_table_address: second,
  });
  assert.equal(other.entry_point, reset);
  const alternative = await observe("inspect_native_load_image");
  assert.deepEqual(alternative.normalized_result.entry, load.entry);
  const secondInterrupt = await checkInterrupt(
    alternative,
    second,
    "0x801500c",
    "52207047",
  );
  assert.notEqual(
    alternative.analysis_profile.digest,
    image.analysis_profile.digest,
  );
  assert.notDeepEqual(
    alternative.subject.identity.selection,
    image.subject.identity.selection,
  );
  const secondSnapshot = join(workspace, "second-table.snapshot.json");
  await call("close_binary", { snapshot_path: secondSnapshot });
  const flags = [
    "--target-format",
    selection.format,
    "--architecture",
    selection.architecture,
    "--architecture-variant",
    selection.architecture_variant,
    "--vector-table-address",
  ];
  await verifyCliImage(image, path, [...flags, first]);
  const savedSecond = await readFile(secondSnapshot);
  const cliReplay = await verifyCliImage(alternative, path, [
    ...flags,
    second,
    "--snapshot",
    secondSnapshot,
  ]);
  assert.equal(cliReplay.evidence_id, alternative.evidence_id);
  assert.deepEqual(await readFile(secondSnapshot), savedSecond);
  assert.deepEqual(await readFile(path), bytes);
  return {
    sha256: digest,
    tables: [first, second],
    irq0_handlers: [firstInterrupt.handler, secondInterrupt.handler],
    irq0_limitations: [firstInterrupt.limitation, secondInterrupt.limitation],
    reset,
    helper,
    crossed_snapshot_refused: true,
    second_table_cli_replay: cliReplay.evidence_id,
  };
}

async function verifyIdentityAndSnapshots() {
  const base = 0x08000000;
  const bytes = cortexM0Fixture(base);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = join(workspace, "identity.bin");
  const snapshotPath = join(workspace, "identity.snapshot.json");
  await writeFile(path, bytes);
  const mProfile = {
    path,
    format: "raw-binary",
    architecture: "arm",
    architecture_variant: "armv7-m",
    base_address: "0x08000000",
  };
  const legacy = {
    path,
    format: "raw-binary",
    architecture: "arm",
    entry_point: "0x8000000",
  };
  await call("open_binary", legacy);
  const legacyImage = await call("inspect_native_load_image", {}, digest);
  assert.equal(legacyImage.normalized_result.layout, undefined);
  assert.equal(legacyImage.normalized_result.base_address, "0x8000000");
  assert.equal(
    legacyImage.analysis_profile.parameters.language_id,
    "ARM:LE:32:v7",
  );
  await call("close_binary");
  const baseOnly = await client.callTool({
    name: "open_binary",
    arguments: { ...legacy, base_address: "0x08000000" },
  });
  assert.equal(baseOnly.isError, true);
  await call("open_binary", mProfile);
  const image = await call("inspect_native_load_image", {}, digest);
  assert.notEqual(
    image.analysis_profile.digest,
    legacyImage.analysis_profile.digest,
  );
  const procedures = await call("list_procedures", {}, digest);
  await call("close_binary", { snapshot_path: snapshotPath });
  const snapshot = parseAnalysisSnapshot(
    JSON.parse(await readFile(snapshotPath, "utf8")),
  );
  assert.equal(snapshot.target.identity.selection?.raw_load?.version, 1);
  await call("open_binary", {
    ...mProfile,
    base_address: "0x8000000",
    snapshot_path: snapshotPath,
  });
  const replayed = await call("list_procedures", {}, digest);
  assert.deepEqual(replayed.normalized_result, procedures.normalized_result);
  assert.ok(
    replayed.evidence_links.includes(procedures.evidence_id),
    JSON.stringify(replayed.evidence_links),
  );
  await call("close_binary");
  const refused = await client.callTool({
    name: "open_binary",
    arguments: {
      ...mProfile,
      architecture_variant: "armv8-m.main",
      snapshot_path: snapshotPath,
    },
  });
  assert.equal(refused.isError, true);
  assert.deepEqual(await readFile(path), bytes);
  return {
    legacy_identity_unchanged: true,
    base_without_variant_refused: true,
    base_spelling_reuses_snapshot: true,
    variant_partitions_snapshot: true,
  };
}

async function call(name, args = {}, targetSha256, format = "raw-binary") {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 240000 },
  );
  if (["open_binary", "close_binary", "binary_session"].includes(name))
    return requireMcpLifecycleResult(result, name);
  const evidence = parseEvidence(requireMcpOutput(result, name));
  if (targetSha256 !== undefined)
    assert.equal(evidence.subject.identity.sha256, targetSha256);
  assert.equal(evidence.subject.identity.format, format);
  return evidence;
}
