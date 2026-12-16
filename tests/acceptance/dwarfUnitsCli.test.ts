import { dirname } from "node:path";
import { afterAll, expect, it } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  elfDebugImage,
  elfImage,
  macho64,
  namedUnit,
  peImage,
} from "../../src/native/dwarf/DwarfUnits.fixture.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../fixtures/universalMacho.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_dwarf_units";
const schema = toolContract(operation).outputSchema;
const cli = createCliCommandSession();
afterAll(() => cli.close());
const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
const runCli = (path: string, flags: string[] = [], cwd = process.cwd()) =>
  cli.run({
    arguments: ["inspect-dwarf-units", path, "--json", ...flags],
    cwd,
    environment,
  });

fileInspectionTest(
  "preserves explicit DWARF defaults in Evidence across CLI and MCP",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const unit = namedUnit({ name: "main.c" });
    const path = await createTestTempFile(
      "rea-dwarf-units-",
      "program",
      elfDebugImage(unit),
    );
    const inspect = async (options: Record<string, number>) => {
      const flags = Object.entries(options).flatMap(([key, value]) => [
        `--${key.replaceAll("_", "-")}`,
        String(value),
      ]);
      const result = await runCli(path, flags);
      expect(result.exitCode, result.stderr).toBe(0);
      const parameters = { path, ...options };
      const reply = await callStructured(client, operation, parameters);
      expectCliMcpEvidenceParity(result.json, reply, path);
      const evidence = schema.parse(reply);
      expect(evidence.parameters).toEqual(parameters);
      return evidence;
    };

    const omitted = await inspect({});
    expect(omitted.normalized_result.units[0]?.name).toEqual({
      state: "present",
      value: "main.c",
    });
    expect(omitted.normalized_result.coverage.status).toBe("complete");
    expect(omitted.subject?.identity).toMatchObject({ format: "elf" });
    // The ELF64 fixture places section data after its header and four section headers.
    const infoStart = 64 + 4 * 64;
    const abbrevStart = infoStart + unit.info.length;
    expect(omitted.locations).toEqual([
      { kind: "artifact-path", path },
      { kind: "file-offset-range", start: infoStart, end: abbrevStart },
      {
        kind: "file-offset-range",
        start: abbrevStart,
        end: abbrevStart + unit.abbrev.length,
      },
      { kind: "file-offset-range", start: infoStart, end: abbrevStart },
    ]);

    const ids = new Set([omitted.evidence_id]);
    for (const options of [
      { offset: 0 },
      { limit: 32 },
      { max_file_bytes: 67_108_864 },
      { offset: 0, limit: 32, max_file_bytes: 67_108_864 },
    ] as const) {
      const explicit = await inspect(options);
      expect(explicit.normalized_result).toEqual(omitted.normalized_result);
      expect(ids.has(explicit.evidence_id)).toBe(false);
      ids.add(explicit.evidence_id);
    }
  },
);

it("resolves a relative path against the working directory", async () => {
  const path = await createTestTempFile(
    "rea-dwarf-units-cli-rel-",
    "plain",
    elfImage(),
  );
  const result = await runCli("plain", [], dirname(path));
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = schema.parse(result.json);
  expect(evidence.normalized_result.debug_info).toBe("absent");
  expect(evidence.subject?.local_path).toBe(path);
  expect(evidence.caller_input_path).toBe("plain");
});

it("requires an architecture for a universal Mach-O", async () => {
  const path = await createTestTempFile(
    "rea-dwarf-units-cli-fat-",
    "universal",
    universalMacho([
      {
        bytes: macho64({ cpuType: CPU_X86_64 }),
        cpuType: CPU_X86_64,
        cpuSubtype: 0,
      },
      {
        bytes: macho64({ cpuType: CPU_ARM64 }),
        cpuType: CPU_ARM64,
        cpuSubtype: 0,
      },
    ]).bytes,
  );
  const result = await runCli(path);
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "invalid_request",
    details: { operation },
  });
});

it("rejects a PE long section name when PointerToSymbolTable is zero", async () => {
  const named = namedUnit({ name: "spoof.c" });
  const base = peImage([
    { name: "/32", body: named.info },
    { name: ".debug_abbrev", body: named.abbrev },
  ]);
  const image = Buffer.alloc(Math.max(base.length, 0x5a4d + 4));
  base.copy(image);
  image.write(".debug_info\0", 32, "latin1");
  const pe = image.readUInt32LE(0x3c);
  image.writeUInt32LE(0, pe + 12);
  image.writeUInt32LE(0, pe + 16);
  const path = await createTestTempFile(
    "rea-dwarf-units-cli-pe-",
    "zero-symtab.exe",
    image,
  );
  const result = await runCli(path);
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "unsupported_target",
    details: {
      operation,
      failure_kind: "malformed",
      reason: expect.stringContaining(
        "PE long section name string table is unavailable",
      ),
    },
  });
});
