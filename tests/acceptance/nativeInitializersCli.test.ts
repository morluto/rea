import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { DEFAULT_NATIVE_STRUCTURE_BYTES } from "../../src/domain/binaryContainer.js";
import {
  elf64PieInitializers,
  elfRelocatableCtors,
  elfUnmappedInitializerTargets,
  machoArm64Initializers,
} from "../../src/native/initializers/NativeInitializers.fixture.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks Mach-O entries and decimal page options. MCP checks discovery, universal slice selection and initializer pages.

const contract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_native_initializers",
);

cliTest(
  "reports and applies the native initializer structure budget through the CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-native-init-structure-cli-",
    );
    const path = join(root, "library.so");
    const bytes = elf64PieInitializers();
    const size = DEFAULT_NATIVE_STRUCTURE_BYTES + 16;
    bytes.writeBigUInt64LE(BigInt(size), 120 + 32);
    bytes.writeBigUInt64LE(BigInt(size), 120 + 40);
    await writeFile(path, bytes);
    await truncate(path, 0x300 + size);
    const refused = await cli.run({
      arguments: ["inspect-native-initializers", path, "--json"],
    });
    expect(refused.exitCode, refused.stderr).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        operation: "inspect_native_initializers",
        reported_limits: {
          boundary: "max_structure_bytes",
          maximum: DEFAULT_NATIVE_STRUCTURE_BYTES,
        },
        limit: {
          control_kind: "parameter",
          parameter: "max_structure_bytes",
          effective_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
          default_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
          applies_at: "next_call",
        },
      },
    });
    const retried = await cli.run({
      arguments: [
        "inspect-native-initializers",
        path,
        "--max-structure-bytes",
        String(DEFAULT_NATIVE_STRUCTURE_BYTES * 2),
        "--json",
      ],
    });
    expect(retried.exitCode, retried.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(retried.json);
    expect(evidence.normalized_result.entries.length).toBeGreaterThan(0);
  },
);

cliTest(
  "keeps unmapped ELF initializer file offsets null across CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-native-init-unmapped-cli-");
    const path = join(root, "program");
    await writeFile(path, elfUnmappedInitializerTargets());
    const result = await cli.run({
      arguments: ["inspect-native-initializers", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    expect(
      evidence.normalized_result.entries.map(
        ({ value_va, value_file_offset }) => [value_va, value_file_offset],
      ),
    ).toEqual([
      ["0x0", null],
      ["0x10", null],
      ["0x401000", 0x100],
    ]);
    expect(evidence.normalized_result.coverage).toMatchObject({
      examined_entries: 3,
      total_entries: 3,
    });
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_native_initializers", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    contract.outputSchema.parse(response.structuredContent);
    expectCliMcpEvidenceParity(result.json, response.structuredContent, path);
  },
);

cliTest(
  "lists Mach-O initializers and finalizers through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-native-init-cli-");
    const path = join(root, "program");
    await writeFile(path, machoArm64Initializers());
    const result = await cli.run({
      arguments: ["inspect-native-initializers", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    expect(
      evidence.normalized_result.entries.map((entry) => [
        entry.kind,
        entry.value_va,
        entry.symbol?.name,
      ]),
    ).toEqual([
      ["mod_init", "0x100001000", "_init"],
      ["init_offsets", "0x100001000", "_init"],
      ["mod_term", "0x100001100", "_term"],
    ]);
  },
);

cliTest(
  "pages relocatable-object constructors with decimal options",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-native-init-cli-page-");
    const path = join(root, "object.o");
    await writeFile(path, elfRelocatableCtors());
    const result = await cli.run({
      arguments: [
        "inspect-native-initializers",
        path,
        "--offset",
        "1",
        "--limit",
        "1",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    expect(evidence.normalized_result.coverage).toMatchObject({
      examined_entries: 4,
      total_entries: 2,
      returned_entries: 1,
      offset: 1,
    });
    expect(evidence.normalized_result.entries[0]).toMatchObject({
      index: 1,
      kind: "ctors",
      symbol: { name: "ctor" },
      resolution: "symbol_addend",
    });
  },
);
