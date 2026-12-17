import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  elfHardeningFixture,
  machoHardeningFixture,
  peHardeningImage,
} from "../../../src/native/hardening/BinaryHardening.fixture.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";

mcpTest(
  "validates Windows and POSIX hardening result paths against the canonical MCP schema",
  async ({ mcp }) => {
    const validate = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(canonicalOutputSchema("inspect_binary_hardening") as AnySchema);
    const session = createTestBinarySession(() => {
      throw new Error("Hardening inspection must not acquire a provider");
    });
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    try {
      const root = await createTestTempDirectory(
        "rea-portable-hardening-schema-",
      );
      const path = join(root, "app.exe");
      const bytes = peHardeningImage();
      await writeFile(path, bytes);
      const response = await client.callTool({
        name: "inspect_binary_hardening",
        arguments: { path },
      });
      expect(response.isError).not.toBe(true);
      const evidence = toolContract(
        "inspect_binary_hardening",
      ).outputSchema.parse(response.structuredContent);
      expect(validate(evidence), JSON.stringify(validate.errors)).toBe(true);
      for (const foreignPath of [
        "C:\\Windows\\System32\\cmd.exe",
        "c:/tools/app.exe",
        "\\\\server\\share\\app.exe",
        "/opt/tools/app",
      ]) {
        const projected = structuredClone(evidence);
        projected.normalized_result.artifact.path = foreignPath;
        expect(
          validate(projected),
          `${foreignPath}: ${JSON.stringify(validate.errors)}`,
        ).toBe(true);
      }
      for (const invalid of ["", "relative/app.exe", "C:app.exe", "/tmp/\0"]) {
        const projected = structuredClone(evidence);
        projected.normalized_result.artifact.path = invalid;
        expect(validate(projected), invalid).toBe(false);
      }
      expect((await readFile(path)).equals(bytes)).toBe(true);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "advertises and reads binary hardening without executing or changing the image",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    try {
      const definition = (await client.listTools()).tools.find(
        (tool) => tool.name === "inspect_binary_hardening",
      );
      if (definition === undefined)
        throw new Error("Missing advertised contract");
      expect(definition.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
      const root = await createTestTempDirectory("rea-binary-hardening-mcp-");
      const path = join(root, "app");
      const bytes = elfHardeningFixture({
        pieFlag: true,
        gnuStack: { flags: 7 },
      });
      await writeFile(path, bytes);
      const response = await client.callTool(
        { name: "inspect_binary_hardening", arguments: { path } },
        { toolDefinition: withCanonicalOutputSchema(definition) },
      );
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = toolContract(
        "inspect_binary_hardening",
      ).outputSchema.parse(response.structuredContent);
      const rows = evidence.normalized_result.images[0]?.rows ?? [];
      expect(rows.find((row) => row.property === "pie")).toMatchObject({
        state: "enabled",
        confidence: "derived",
      });
      expect(rows.find((row) => row.property === "nx")?.state).toBe("disabled");
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
      const bad = await client.callTool(
        {
          name: "inspect_binary_hardening",
          arguments: { path: "relative" },
        },
        { toolDefinition: withCanonicalOutputSchema(definition) },
      );
      expect(bad.isError).toBe(true);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "reports an unknown ARM64 subtype without treating its display fallback as arm64e proof",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    try {
      const root = await createTestTempDirectory("rea-arm64-subtype-");
      const path = join(root, "image");
      for (const [subtype, state] of [
        [0, "disabled"],
        [1, "disabled"],
        [2, "enabled"],
        [0x8000000c, "enabled"],
        [3, "unknown"],
      ] as const) {
        const bytes = machoHardeningFixture({ cpuSubtype: subtype });
        await writeFile(path, bytes);
        const response = await client.callTool({
          name: "inspect_binary_hardening",
          arguments: { path },
        });
        expect(response.isError, JSON.stringify(response.content)).not.toBe(
          true,
        );
        const evidence = toolContract(
          "inspect_binary_hardening",
        ).outputSchema.parse(response.structuredContent);
        const image = evidence.normalized_result.images[0];
        expect(image?.status).toBe("parsed");
        expect(
          image?.rows.find((row) => row.property === "arm64e")?.state,
        ).toBe(state);
      }
    } finally {
      await session.close();
    }
  },
);

const states = (
  rows: readonly { property: string; state: string }[],
): Record<string, string> =>
  Object.fromEntries(rows.map((row) => [row.property, row.state]));

cliTest(
  "reads ELF and PE hardening through the CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-binary-hardening-cli-");
    const call = await cli.sharedMcpCall!();
    const elfPath = join(root, "app");
    const elfBytes = elfHardeningFixture({
      interp: true,
      gnuRelro: true,
      compressedPropertyNote: true,
      property: { arch: "x86", value: 3 },
    });
    await writeFile(elfPath, elfBytes);
    const elfResult = await cli.run({
      arguments: ["inspect-binary-hardening", "app", "--json"],
      cwd: root,
    });
    expect(elfResult.exitCode, elfResult.stderr).toBe(0);
    const elfResponse = await call("inspect_binary_hardening", {
      path: elfPath,
    });
    expect(elfResponse.isError).not.toBe(true);
    for (const value of [elfResult.json, elfResponse.structuredContent]) {
      const report = toolContract(
        "inspect_binary_hardening",
      ).outputSchema.parse(value).normalized_result;
      expect(report.format).toBe("elf");
      expect(states(report.images[0]?.rows ?? [])).toMatchObject({
        pie: "enabled",
        nx: "enabled",
        relro: "partial",
        stack_protector: "unknown",
        cet_ibt_shstk: "unknown",
      });
    }
    expect(
      toolContract("inspect_binary_hardening").outputSchema.parse(
        elfResult.json,
      ).subject,
    ).toMatchObject({ local_path: elfPath });
    expect((await readFile(elfPath)).equals(elfBytes)).toBe(true);

    const pePath = join(root, "app.exe");
    const peBytes = peHardeningImage();
    await writeFile(pePath, peBytes);
    const peResult = await cli.run({
      arguments: ["inspect-binary-hardening", pePath, "--json"],
    });
    expect(peResult.exitCode, peResult.stderr).toBe(0);
    const peReport = toolContract(
      "inspect_binary_hardening",
    ).outputSchema.parse(peResult.json).normalized_result;
    expect(states(peReport.images[0]?.rows ?? [])).toMatchObject({
      dynamic_base: "enabled",
      nx_compat: "enabled",
      guard_cf: "enabled",
      cfg_instrumented: "enabled",
      authenticode_present: "disabled",
    });
    expect((await readFile(pePath)).equals(peBytes)).toBe(true);

    const foreign = join(root, "notes.txt");
    await writeFile(foreign, Buffer.from("not a binary"));
    const rejected = await cli.run({
      arguments: ["inspect-binary-hardening", foreign, "--json"],
    });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.json).toMatchObject({
      details: { operation: "inspect_binary_hardening" },
    });
    const response = await call("inspect_binary_hardening", { path: foreign });
    expect(response.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(response).error,
      rejected.json,
      "inspect_binary_hardening",
    );
  },
);

cliTest(
  "reports structured max_table_entries details.limit through CLI and MCP and accepts raised budget",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-hardening-table-limit-");
    const path = join(root, "wide-dynamic");
    const fixture = elfHardeningFixture();
    const bytes = Buffer.concat([fixture, Buffer.alloc(65_537 * 16)]);
    const programs = Number(bytes.readBigUInt64LE(32));
    const dynamic = Array.from(
      { length: bytes.readUInt16LE(56) },
      (_, index) => programs + index * bytes.readUInt16LE(54),
    ).find((at) => bytes.readUInt32LE(at) === 2);
    if (dynamic === undefined) throw new Error("Fixture has no PT_DYNAMIC");
    bytes.writeBigUInt64LE(BigInt(fixture.length), dynamic + 8);
    bytes.writeBigUInt64LE(65_537n * 16n, dynamic + 32);
    await writeFile(path, bytes);

    const call = await cli.sharedMcpCall!();
    const expected = {
      code: "resource_constraint",
      details: {
        operation: "inspect_binary_hardening",
        resource: "capacity",
        limit: {
          control_kind: "parameter",
          parameter: "max_table_entries",
          effective_value: 65_536,
          required_value: 65_537,
          minimum: 1,
          maximum: 1_048_576,
          default_value: 65_536,
          unit: "count",
          applies_at: "next_call",
        },
      },
    };
    const rejectedCli = await cli.run({
      arguments: ["inspect-binary-hardening", path, "--json"],
    });
    expect(rejectedCli.exitCode, rejectedCli.stderr).toBe(1);
    expect(rejectedCli.json).toMatchObject({
      ...expected,
      details: {
        ...expected.details,
        limit: {
          ...expected.details.limit,
          cli_flag: "--max-table-entries",
        },
      },
    });
    const rejectedMcp = await call("inspect_binary_hardening", { path });
    expect(rejectedMcp.isError).toBe(true);
    const mcpError = parseMcpToolError(rejectedMcp).error;
    expect(mcpError).toMatchObject({
      ...expected,
      details: {
        ...expected.details,
        refusal: {
          kind: "adjustable_budget",
          control: "max_table_entries",
        },
      },
    });
    expect(mcpError.details?.limit).not.toHaveProperty("cli_flag");

    const raisedCli = await cli.run({
      arguments: [
        "inspect-binary-hardening",
        path,
        "--max-table-entries",
        "65537",
        "--json",
      ],
    });
    expect(raisedCli.exitCode, raisedCli.stderr).toBe(0);
    const raisedMcp = await call("inspect_binary_hardening", {
      path,
      max_table_entries: 65_537,
    });
    expect(raisedMcp.isError).not.toBe(true);
  },
);

cliTest(
  "matches ELF hardening results across the CLI and the packaged stdio MCP entry point",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-hardening-parity-stdio-");
    const path = join(root, "app");
    const bytes = elfHardeningFixture({
      interp: true,
      gnuRelro: true,
      compressedPropertyNote: true,
      property: { arch: "x86", value: 3 },
    });
    await writeFile(path, bytes);
    const cliResult = await cli.run({
      arguments: ["inspect-binary-hardening", path, "--json"],
    });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    const cliEvidence = toolContract(
      "inspect_binary_hardening",
    ).outputSchema.parse(cliResult.json);
    const { call } = await connectLocalToolsMcp();
    const response = await call("inspect_binary_hardening", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const mcpEvidence = toolContract(
      "inspect_binary_hardening",
    ).outputSchema.parse(response.structuredContent);
    expect(mcpEvidence.normalized_result).toEqual(
      cliEvidence.normalized_result,
    );
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);
