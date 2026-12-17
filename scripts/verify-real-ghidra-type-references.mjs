#!/usr/bin/env node
import assert from "node:assert/strict";
import { writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { createVerifierMcpOwner } from "./lib/verifier-mcp-owner.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import { ghidraCheckpointEnvironment } from "./lib/ghidra-checkpoint-environment.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import {
  requireMcpOperationResult,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import {
  createVerifierRun,
  completeVerifierRun,
  assertVerifierCleanupComplete,
} from "./lib/verifier-run.mjs";
import { sha256File } from "./lib/verifier-file-sha256.mjs";
import { parseEvidence } from "../dist/domain/evidence.js";
import { requireVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import { ghidraFixtureHome } from "./lib/ghidra-fixture-home.mjs";

const run = createVerifierRun();
const workspace = await VerifierFixture.open({
  prefix: "rea-ghidra-type-references-",
  private: false,
});
const root = workspace.path;
const commands = await createVerifierCommands();
const owner = createVerifierMcpOwner();
commands.adopt(owner, "type-reference MCP connection");
const env = ghidraCheckpointEnvironment(process.env, root);
const report = { verifier: "ghidra-type-references", status: "failed" };
try {
  await mkdir(env.TMPDIR);
  const source = join(root, "members.c"),
    target = join(root, "members");
  await writeFile(
    source,
    `enum Mode { IDLE=0, BUSY=5 };
volatile enum Mode busy = BUSY, idle = IDLE;
struct Bits { unsigned low:3; unsigned high:5; signed signed_value:4; };
struct Bits bits = { 2, 3, -1 };
typedef struct Bits BitsAlias;
BitsAlias alias_bits = { 2, 3, -1 };
BitsAlias *alias_pointer = &alias_bits;
BitsAlias alias_array[2] = { { 2, 3, -1 }, { 1, 4, -2 } };
struct AliasHolder { unsigned prefix; BitsAlias inner; };
struct AliasHolder nested_alias = { 7, { 2, 3, -1 } };
struct AliasHolder holders[2] = { { 4, { 2, 3, -1 } }, { 5, { 1, 4, -2 } } };
struct AliasHolder holder_matrix[2][2] = {
  { { 6, { 2, 3, -1 } }, { 7, { 1, 4, -2 } } },
  { { 8, { 2, 3, -1 } }, { 9, { 1, 4, -2 } } }
};
__attribute__((noinline)) unsigned read_holder_low(void) { return holders[0].inner.low; }
struct DiscoveryLeaf { unsigned value; };
struct DiscoveryHolder { unsigned prefix; struct DiscoveryLeaf inner; };
struct DiscoveryLeaf discovery_leaf = { 17 };
struct DiscoveryHolder discovery_holders[2] = { { 3, { 19 } }, { 4, { 23 } } };
__attribute__((noinline)) unsigned read_nested_discovery(void) { return discovery_holders[0].inner.value; }
__attribute__((noinline)) unsigned read_alias_global(void) { return alias_bits.low; }
typedef enum Mode ModeAlias;
volatile ModeAlias alias_busy = BUSY, alias_idle = IDLE;
union Word { unsigned word; unsigned char bytes[4]; };
union Word word = { .word = 23 };
typedef union Word WordAlias;
WordAlias alias_word = { .word = 23 };
unsigned nested_union_storage = 29;
struct Pair { int first; int second; };
struct Pair pair = { 3, 9 };
typedef struct Pair PairAlias;
PairAlias alias_pair = { 3, 9 };
__attribute__((noinline)) int read_alias_second(void) { return alias_pair.second; }
struct Named { unsigned id; char name[32]; };
struct Named named = { 1, "abcdefghij" };
__attribute__((noinline)) char read_named_interior(void) { return named.name[5]; }
__attribute__((noinline)) unsigned read_low(struct Bits *s) { return s->low; }
__attribute__((noinline)) void write_low(struct Bits *s, unsigned v) { s->low=v; }
__attribute__((noinline)) unsigned read_high(struct Bits *s) { return s->high; }
__attribute__((noinline)) int read_signed(struct Bits *s) { return s->signed_value; }
__attribute__((noinline)) struct Bits write_local(struct Bits s, unsigned v) { s.low=v; return s; }
int main(void) { write_low(&bits, 4); bits=write_local(bits, 2); return read_low(&bits)+read_high(&bits)+read_signed(&bits)+busy+idle; }
`,
  );
  await commands.exec(
    "cc",
    ["-O1", "-g", "-fno-inline", source, "-o", target],
    { timeout: 120000, maxBuffer: 16777216 },
  );
  const digest = await sha256File(target);
  const client = completeEvidenceClient(
    new Client({ name: "rea-type-reference-verifier", version: "1" }),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./rea.mjs", import.meta.url)), "mcp"],
    env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  await owner.open(client, transport);
  const call = async (name, args = {}) =>
    requireMcpOperationResult(
      await client.callTool({ name, arguments: args }, { timeout: 240000 }),
      name,
    );
  await call("open_binary", { path: target, provider_id: "ghidra" });
  const names = await call("list_names");
  const address = (name) => {
    const found = names.find(
      (row) => row.value === name || row.value === "_" + name,
    );
    assert.ok(found, "Missing fixture symbol " + name);
    return found.address;
  };
  const enumType = await call("inspect_native_data_type", {
    address: address("busy"),
  });
  const bitType = await call("inspect_native_data_type", {
    address: address("bits"),
  });
  assert.equal(enumType.kind, "enum");
  assert.ok(
    enumType.members.some((row) => row.name === "BUSY" && row.value === "5"),
  );
  assert.equal(bitType.kind, "struct");
  assert.ok(
    bitType.fields.some((row) => row.name === "low" && row.bit_size === 3),
  );
  const typed = await call("find_native_type_references", { type: bitType.id });
  assert.ok(
    typed.references.some(
      (row) =>
        row.address === address("bits") &&
        row.source === "listing-typed-data" &&
        row.access === "declaration",
    ),
  );
  const enums = await call("find_native_type_references", {
    type: enumType.id,
    field: "BUSY",
  });
  const lows = await call("find_native_type_references", {
    type: bitType.id,
    field: "low",
  });
  assert.ok(
    lows.references.every((row) => /^0x[0-9a-f]+$/u.test(row.address)),
    JSON.stringify(lows.references),
  );
  const listingCodeUses = lows.references.filter(
    (row) => row.source === "listing-typed-data" && row.procedure !== null,
  );
  assert.ok(listingCodeUses.length > 0);
  assert.ok(listingCodeUses.every((row) => row.access !== "declaration"));
  assert.ok(
    lows.coverage.candidate_functions >= 3,
    "DWARF function types were not recovered",
  );
  const hasListingDeclaration = (value, name) =>
    value.references.some(
      (row) =>
        row.address === address(name) &&
        row.source === "listing-typed-data" &&
        row.access === "declaration",
    );
  assert.ok(
    hasListingDeclaration(lows, "bits"),
    "ordinary struct field declaration",
  );
  assert.ok(
    hasListingDeclaration(enums, "busy"),
    "ordinary enum member declaration",
  );
  for (const [name, field, ordinary] of [
    ["alias_bits", "low", "bits"],
    ["alias_busy", "BUSY", "busy"],
    ["alias_word", "word", "word"],
  ]) {
    const alias = await call("inspect_native_data_type", {
      address: address(name),
    });
    assert.equal(
      alias.kind,
      "typedef",
      name + " must retain the typedef in the analysis",
    );
    const references = await call("find_native_type_references", {
      type: alias.id,
      field,
    });
    assert.ok(
      hasListingDeclaration(references, ordinary),
      "underlying member control for " + name,
    );
    assert.ok(
      hasListingDeclaration(references, name),
      "typedef member declaration for " + name,
    );
    if (name === "alias_busy")
      assert.equal(hasListingDeclaration(references, "alias_idle"), false);
    const wholeAlias = await call("find_native_type_references", {
      type: alias.id,
    });
    assert.ok(
      hasListingDeclaration(wholeAlias, name),
      "whole typedef declaration for " + name,
    );
    assert.equal(
      hasListingDeclaration(wholeAlias, ordinary),
      false,
      "whole typedef query must retain its identity for " + name,
    );
  }
  const aliasBits = await call("inspect_native_data_type", {
    address: address("alias_bits"),
  });
  const aliasFields = await call("find_native_type_references", {
    type: aliasBits.id,
    field: "low",
  });
  assert.equal(
    hasListingDeclaration(aliasFields, "alias_pointer"),
    false,
    "pointer storage is not a direct field use",
  );
  assert.ok(
    hasListingDeclaration(aliasFields, "alias_array"),
    "an array retains its representative first field",
  );
  assert.ok(bitType.size_bytes > 0);
  const secondElement =
    "0x" +
    (BigInt(address("alias_array")) + BigInt(bitType.size_bytes)).toString(16);
  assert.equal(
    aliasFields.references.some(
      (row) =>
        row.address === secondElement &&
        row.source === "listing-typed-data" &&
        row.access === "declaration",
    ),
    false,
    "array search reports only its first representative element",
  );
  const pairType = await call("inspect_native_data_type", {
    address: address("pair"),
  });
  const secondField = pairType.fields.find((field) => field.name === "second");
  assert.ok(secondField && secondField.offset_bytes > 0);
  const pairAlias = await call("inspect_native_data_type", {
    address: address("alias_pair"),
  });
  assert.equal(pairAlias.kind, "typedef");
  const secondReferences = await call("find_native_type_references", {
    type: pairAlias.id,
    field: "second",
    discover_types: true,
  });
  for (const name of ["pair", "alias_pair"]) {
    const expected =
      "0x" +
      (BigInt(address(name)) + BigInt(secondField.offset_bytes)).toString(16);
    assert.ok(
      secondReferences.references.some(
        (row) =>
          row.address === expected &&
          row.source === "listing-typed-data" &&
          row.access === "declaration",
      ),
      "nonzero field address for " + name,
    );
  }
  assert.ok(
    secondReferences.references.some(
      (row) =>
        row.procedure?.name.endsWith("read_alias_second") &&
        row.source === "listing-typed-data",
    ),
    "incoming nonzero field reference survives",
  );
  const namedType = await call("inspect_native_data_type", {
    address: address("named"),
  });
  const interior = await call("find_native_type_references", {
    type: namedType.id,
    field: "name",
  });
  assert.ok(
    interior.references.some(
      (row) =>
        row.procedure?.name.endsWith("read_named_interior") &&
        row.source === "listing-typed-data",
    ),
    "incoming field interior reference survives",
  );
  const nested = await call("inspect_native_data_type", {
    address: address("nested_alias"),
  });
  const inner = nested.fields.find((field) => field.name === "inner");
  assert.ok(inner, "nested alias field exists");
  const nestedAddress =
    "0x" +
    (BigInt(address("nested_alias")) + BigInt(inner.offset_bytes)).toString(16);
  assert.ok(
    aliasFields.references.some(
      (row) =>
        row.address === nestedAddress &&
        row.source === "listing-typed-data" &&
        row.access === "declaration",
    ),
    "nested typedef fields retain their actual address",
  );
  assert.ok(nested.size_bytes > 0);
  for (const name of ["holders", "holder_matrix"]) {
    const base = BigInt(address(name));
    const first = "0x" + (base + BigInt(inner.offset_bytes)).toString(16);
    assert.ok(
      aliasFields.references.some(
        (row) =>
          row.address === first &&
          row.source === "listing-typed-data" &&
          row.access === "declaration",
      ),
      "nested first array element field for " + name,
    );
    for (const skipped of [1, ...(name === "holder_matrix" ? [2] : [])]) {
      const later =
        "0x" +
        (
          base +
          BigInt(skipped * nested.size_bytes) +
          BigInt(inner.offset_bytes)
        ).toString(16);
      assert.equal(
        aliasFields.references.some(
          (row) =>
            row.address === later &&
            row.source === "listing-typed-data" &&
            row.access === "declaration",
        ),
        false,
        "later array element stays outside representative coverage for " + name,
      );
    }
  }
  assert.ok(
    aliasFields.references.some(
      (row) =>
        row.procedure?.name.endsWith("read_holder_low") &&
        row.source === "listing-typed-data",
    ),
    "incoming nested array field reference survives",
  );
  assert.ok(
    aliasFields.references.some(
      (row) =>
        row.procedure?.name.endsWith("read_alias_global") &&
        row.source === "listing-typed-data",
    ),
    "incoming typedef field references survive",
  );
  const discoveredAlias = await call("find_native_type_references", {
    type: aliasBits.id,
    field: "low",
    discover_types: true,
  });
  assert.ok(
    discoveredAlias.references.some(
      (row) =>
        row.procedure?.name.endsWith("read_alias_global") &&
        row.source === "decompiler-discovered",
    ),
    "listing references seed type discovery",
  );
  assert.equal(discoveredAlias.coverage.functions_skipped_budget, 0);
  assert.equal(discoveredAlias.coverage.functions_failed, 0);
  assert.equal(
    discoveredAlias.coverage.functions_examined,
    discoveredAlias.coverage.candidate_functions,
  );
  const discoveryType = await call("inspect_native_data_type", {
    address: address("discovery_leaf"),
  });
  const withoutDiscovery = await call("find_native_type_references", {
    type: discoveryType.id,
    field: "value",
  });
  assert.equal(withoutDiscovery.coverage.candidate_functions, 0);
  const withDiscovery = await call("find_native_type_references", {
    type: discoveryType.id,
    field: "value",
    discover_types: true,
  });
  assert.equal(withDiscovery.coverage.candidate_functions, 1);
  assert.equal(withDiscovery.coverage.functions_examined, 1);
  assert.equal(withDiscovery.coverage.functions_failed, 0);
  assert.equal(withDiscovery.coverage.functions_skipped_budget, 0);
  report.typedefDeclarations = {
    struct: true,
    enum: true,
    union: true,
    pointerExcluded: true,
    arrayRepresentative: true,
    nonzeroFieldOffset: true,
    fieldInteriorReference: true,
    nestedAddress: true,
    nestedArrayRepresentative: true,
    multidimensionalArrayRepresentative: true,
    incomingAndDiscovery: true,
  };
  const signed = await call("find_native_type_references", {
    type: bitType.id,
    field: "signed_value",
  });
  const signedRead = signed.references.some(
    (row) =>
      row.procedure?.name.endsWith("read_signed") && row.access === "read",
  );
  const localWrite = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("write_local") && row.access === "write",
  );
  const enumMatch = enums.references.some(
    (row) =>
      row.address === address("busy") && row.source === "listing-typed-data",
  );
  const enumFalsePositive = enums.references.some(
    (row) => row.address === address("idle"),
  );
  const fieldRead = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("read_low") &&
      ["read", "read-write"].includes(row.access),
  );
  const fieldWrite = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("write_low") &&
      ["write", "read-write"].includes(row.access),
  );
  const fieldFalsePositive = lows.references.some(
    (row) =>
      row.procedure?.name.endsWith("read_high") && row.access !== "declaration",
  );
  Object.assign(report, {
    enumMatch,
    listingCodeUses: listingCodeUses.length,
    enumFalsePositive,
    fieldRead,
    fieldWrite,
    fieldFalsePositive,
    signedRead,
    localWrite,
    signedResult: signed,
    enumResult: enums,
    bitResult: lows,
  });
  assert.equal(enumFalsePositive, false);
  assert.equal(fieldFalsePositive, false);
  {
    assert.equal(enumMatch, true);
    assert.equal(fieldRead, true);
    assert.equal(fieldWrite, true);
    assert.equal(signedRead, true);
    assert.ok(
      typed.references.some((row) =>
        row.procedure?.name.endsWith("write_local"),
      ),
    );
    if (!localWrite) {
      assert.ok(
        lows.limitations.some((text) => text.includes("untyped arithmetic")),
      );
      report.unrecoveredFieldUses = [
        "write_local: Ghidra emitted no named field token",
      ];
    }
    const bounded = await call("find_native_type_references", {
      type: bitType.id,
      field: "low",
      max_functions: 1,
    });
    assert.equal(bounded.coverage.complete, false);
    assert.ok(bounded.coverage.functions_skipped_budget > 0);
    const retained = await call("find_native_type_references", {
      type: bitType.id,
      field: "low",
      max_references: 1,
    });
    assert.equal(retained.total_references, 1);
    assert.equal(retained.coverage.max_references, 1);
    assert.equal(retained.coverage.references_budget_reached, true);
    assert.equal(retained.coverage.complete, false);
    assert.ok(
      retained.limitations.some((text) => text.includes("max_references")),
    );
    const page = await call("find_native_type_references", {
      type: bitType.id,
      field: "low",
      limit: 1,
    });
    assert.equal(page.references.length, 1);
    assert.ok(page.next_cursor !== null);
    assert.match(page.next_cursor, /^tr1:[0-9a-f]{64}:[0-9a-f]{64}:1$/u);
    const combined = [...page.references];
    let cursor = page.next_cursor;
    while (cursor !== null) {
      const next = await call("find_native_type_references", {
        type: bitType.id,
        field: "low",
        limit: 2,
        cursor,
      });
      combined.push(...next.references);
      cursor = next.next_cursor;
    }
    assert.deepEqual(combined, lows.references);
    const rejectCursor = async (args) => {
      const error = requireMcpToolError(
        await client.callTool({
          name: "find_native_type_references",
          arguments: args,
        }),
      );
      assert.equal(error.code, "invalid_request");
      assert.deepEqual(
        error.details.issues.map((issue) => issue.path),
        [["cursor"]],
      );
      assert.match(error.remediation.action, /without.*cursor/u);
    };
    await rejectCursor({
      type: bitType.id,
      field: "high",
      cursor: page.next_cursor,
    });
    await rejectCursor({
      type: bitType.id,
      field: "low",
      max_functions: 1,
      cursor: page.next_cursor,
    });
    const readLowName = names.find(
      (row) => row.address === address("read_low"),
    ).value;
    const changedName = readLowName + "_cursor_probe";
    await call("annotate_native_function", {
      procedure: address("read_low"),
      name: changedName,
    });
    try {
      await rejectCursor({
        type: bitType.id,
        field: "low",
        cursor: page.next_cursor,
      });
      const restarted = await call("find_native_type_references", {
        type: bitType.id,
        field: "low",
      });
      assert.ok(
        restarted.references.some((row) => row.procedure?.name === changedName),
      );
      assert.ok(
        restarted.references.every(
          (row) => row.procedure?.name !== readLowName,
        ),
      );
    } finally {
      await call("annotate_native_function", {
        procedure: address("read_low"),
        name: readLowName,
      });
    }
    report.pagination = {
      pages: "complete",
      changedQueryRejected: true,
      annotationInvalidated: true,
    };
  }
  await call("close_binary");
  assert.equal(await sha256File(target), digest);
  if (process.platform === "linux") {
    const thunkSource = join(root, "thunk-members.c"),
      thunkTarget = join(root, "libthunk-members.so");
    await writeFile(
      thunkSource,
      `struct ThunkTyped { unsigned value; };
struct ThunkTyped rea_thunk_typed = { 5 };
__attribute__((noinline, visibility("default"))) unsigned rea_thunk_typed_leaf(struct ThunkTyped *p) { return p->value + 1; }
__attribute__((noinline, visibility("default"))) unsigned rea_thunk_untyped_caller(void *p) { return rea_thunk_typed_leaf(p) + 2; }
`,
    );
    await commands.exec(
      "cc",
      [
        "-shared",
        "-fPIC",
        "-O0",
        "-g",
        "-fno-inline",
        thunkSource,
        "-o",
        thunkTarget,
      ],
      { timeout: 120000, maxBuffer: 16777216 },
    );
    const thunkDigest = await sha256File(thunkTarget);
    await call("open_binary", { path: thunkTarget, provider_id: "ghidra" });
    const thunkProcedures = await call("list_procedures");
    const thunkNamed = (name) =>
      thunkProcedures.filter(({ value }) => value === name);
    const typedLeaf = thunkNamed("rea_thunk_typed_leaf").find(
      ({ procedure }) => !procedure.thunk && !procedure.external,
    );
    const typedLeafThunk = thunkNamed("rea_thunk_typed_leaf").find(
      ({ procedure }) =>
        procedure.thunk && procedure.thunk_target === typedLeaf?.address,
    );
    assert.ok(
      typedLeaf && typedLeafThunk,
      `The fixture has no PLT thunk for its typed leaf; the compiler may have bound the call directly: ${JSON.stringify(thunkNamed("rea_thunk_typed_leaf"))}`,
    );
    const thunkNames = await call("list_names");
    const thunkTyped = thunkNames.find(
      (row) => row.value === "rea_thunk_typed",
    );
    assert.ok(thunkTyped, "Missing fixture symbol rea_thunk_typed");
    const thunkType = await call("inspect_native_data_type", {
      address: thunkTyped.address,
    });
    const thunkWithoutDiscovery = await call("find_native_type_references", {
      type: thunkType.id,
      field: "value",
    });
    assert.equal(
      thunkWithoutDiscovery.coverage.candidate_functions,
      1,
      "only the typed leaf's signature uses the type",
    );
    const thunkWithDiscovery = await call("find_native_type_references", {
      type: thunkType.id,
      field: "value",
      discover_types: true,
    });
    assert.equal(
      thunkWithDiscovery.coverage.candidate_functions,
      2,
      "discovery examines the caller that reaches the typed leaf through its PLT thunk",
    );
    assert.equal(thunkWithDiscovery.coverage.functions_examined, 2);
    assert.equal(thunkWithDiscovery.coverage.functions_failed, 0);
    assert.equal(thunkWithDiscovery.coverage.functions_skipped_budget, 0);
    await call("close_binary");
    assert.equal(await sha256File(thunkTarget), thunkDigest);
    report.thunkCallerDiscovery = true;
  } else {
    report.thunkCallerDiscovery =
      "skipped: Mach-O and PE libraries bind the call directly without a PLT thunk";
  }
  await owner.close();
  assert.deepEqual(await readdir(env.TMPDIR), []);
  const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
  const cliPage = async (cursor) => {
    const { stdout } = await commands
      .exec(
        process.execPath,
        [
          entrypoint,
          "find-native-type-references",
          target,
          bitType.id,
          "--field",
          "low",
          "--limit",
          "1",
          "--provider",
          "ghidra",
          "--json",
          ...(cursor === undefined ? [] : ["--cursor", cursor]),
        ],
        { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
      )
      .catch((cause) => {
        const detail = cause?.snapshot?.stdout?.text ?? String(cause);
        throw new Error(
          `CLI ${cursor === undefined ? "initial page" : "continuation"} failed: ${detail.slice(-16384)}`,
          { cause },
        );
      });
    return parseEvidence(JSON.parse(stdout)).normalized_result;
  };
  const firstCliPage = await cliPage();
  assert.equal(firstCliPage.references.length, 1);
  assert.ok(firstCliPage.next_cursor);
  const secondCliPage = await cliPage(firstCliPage.next_cursor);
  assert.equal(secondCliPage.references.length, 1);
  assert.equal(secondCliPage.total_references, firstCliPage.total_references);
  assert.deepEqual(secondCliPage.coverage, firstCliPage.coverage);
  assert.deepEqual(
    [...firstCliPage.references, ...secondCliPage.references],
    lows.references.slice(0, 2),
  );
  report.cliPagination = { invocations: 2, exactOrderedRows: true };
  assert.deepEqual(await readdir(env.TMPDIR), []);
  const installation = await requireVerifierGhidraInstallation(process.env);
  const project = join(root, "cancel-project");
  const fixtures = fileURLToPath(
    new URL("../tests/conformance/ghidra", import.meta.url),
  );
  const bridge = fileURLToPath(new URL("../bridge/ghidra", import.meta.url));
  const bridgePath = join(bridge, "ReaGhidraBridge.java");
  const bridgeDigest = await sha256File(bridgePath);
  await mkdir(project);
  const probeOutput = await commands.exec(
    installation.analyzeHeadlessPath,
    [
      project,
      "TypeReferenceCancellation",
      "-import",
      target,
      "-readOnly",
      "-deleteProject",
      "-scriptPath",
      `${fixtures};${bridge}`,
      "-postScript",
      join(fixtures, "ReaTypeReferenceCancellationProbe.java"),
      bridge,
      digest,
    ],
    {
      env: {
        ...process.env,
        ...(await ghidraFixtureHome(join(root, "cancel-home"))),
      },
      timeout: 180000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const matches = [
    ...`${probeOutput.stdout}\n${probeOutput.stderr}`.matchAll(
      /REA_TYPE_REFERENCE_CANCEL_PROBE_JSON (\{[^\r\n]*\})/gu,
    ),
  ];
  assert.equal(matches.length, 1, probeOutput.stdout + probeOutput.stderr);
  const cancellation = JSON.parse(matches[0][1]);
  assert.equal(cancellation.status, "passed");
  assert.equal(cancellation.ghidra_version, installation.providerVersion);
  assert.equal(cancellation.target_sha256, digest);
  assert.equal(cancellation.bridge_sha256, bridgeDigest);
  for (const check of [
    "native_request_cancelled",
    "listing_retained",
    "completed_function_rows_retained",
    "remaining_are_unexamined",
    "no_false_budget_or_failure",
    "all_observed_rows_delivered",
    "wire_partial_retained",
    "same_session_recovers",
    "overlapping_nested_unions_searched_once",
  ])
    assert.ok(cancellation.checks.includes(check), check);
  assert.equal(await sha256File(target), digest);
  assert.equal(await sha256File(bridgePath), bridgeDigest);
  report.cancellation = cancellation;
} catch (cause) {
  report.error = cause instanceof Error ? cause.stack : String(cause);
  process.exitCode = 1;
} finally {
  try {
    await workspace.closeEarly([() => commands.close()]);
    report.run = await completeVerifierRun(run);
    assertVerifierCleanupComplete(report.run.process_lineage);
    if (process.exitCode !== 1) await workspace.release();
  } catch (cause) {
    report.cleanup_error = String(cause);
    process.exitCode = 1;
  }
  report.status = process.exitCode === 1 ? "failed" : "verified";
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
