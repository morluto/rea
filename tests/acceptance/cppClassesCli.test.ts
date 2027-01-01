import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { buildItaniumImage } from "../fixtures/itaniumImage.js";
import { buildMfcImage } from "../fixtures/mfcImage.js";
import { buildRttiImage } from "../fixtures/rttiImage.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const cppClassesOutput = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_cpp_classes",
).outputSchema;

cliTest("names both PE and ELF in the path help", async ({ cli }) => {
  const help = await cli.run({
    arguments: ["inspect-cpp-classes", "--help"],
  });
  expect(help.exitCode, help.stderr).toBe(0);
  expect(help.stdout.replace(/\s+/gu, " ")).toContain(
    "path Local Windows PE (x86, x64, ARM64) or ELF program or library",
  );
});
cliTest(
  "lists RTTI and MFC classes identically over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-mfc-cli-");
    const path = join(root, "app.exe");
    const { bytes } = buildMfcImage([
      { name: "CObject", size: 8 },
      { name: "CMainDoc", base: "CObject", vftables: [{}] },
      {
        name: "CShape",
        base: "CObject",
        schema: 2,
        create: true,
        vftables: [{ type: ".?AVCShape@@", serialize: 1 }],
      },
    ]);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-cpp-classes",
        path,
        "--kind",
        "mfc-serializable",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = cppClassesOutput.parse(result.json);
    expect(evidence.normalized_result).toMatchObject({
      coverage: { status: "complete", total_classes: 3 },
      classes: [{ name: "CShape", vftable_link: "exact" }],
    });

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_cpp_classes", {
      path,
      kind: "mfc-serializable",
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      cppClassesOutput.parse(response.structuredContent).normalized_result,
    ).toEqual(evidence.normalized_result);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const rttiPath = join(root, "rtti.exe");
    const rtti = buildRttiImage([
      { type: ".?AVShape@@", vftables: [{ slots: ["code"] }] },
      {
        type: ".?AVCircle@@",
        bases: [{ type: ".?AVShape@@" }],
        vftables: [{ slots: ["jump", "code"] }],
      },
    ]);
    await writeFile(rttiPath, rtti.bytes);
    const functionRva = `0x${rtti.vftables[1]!.slots[0]!.body.toString(16)}`;
    const owner = await cli.run({
      arguments: [
        "inspect-cpp-classes",
        rttiPath,
        "--function-address",
        functionRva,
        "--slots",
        "--json",
      ],
    });
    expect(owner.exitCode, owner.stderr).toBe(0);
    const ownerReport = cppClassesOutput.parse(owner.json).normalized_result;
    expect(ownerReport).toMatchObject({
      source: "msvc-rtti",
      coverage: { status: "complete", total_classes: 2, vftables: 2 },
      page: { total: 1 },
      classes: [
        {
          name: "Circle",
          bases: [{ name: "Shape", offset: 0 }],
          vftables: [
            { slot_count: 2, slots: [functionRva, expect.any(String)] },
          ],
        },
      ],
    });
    const ownerResponse = await call("inspect_cpp_classes", {
      path: rttiPath,
      function_address: functionRva,
      slots: true,
    });
    expect(
      cppClassesOutput.parse(ownerResponse.structuredContent).normalized_result,
    ).toEqual(ownerReport);

    const libraryPath = join(root, "libshape.so");
    const library = buildItaniumImage([
      { type: "5Shape", vftables: [{ slots: ["code"] }] },
      {
        type: "6Circle",
        bases: [{ type: "5Shape" }],
        vftables: [{ slots: ["code", { symbol: "draw" }] }],
      },
    ]);
    await writeFile(libraryPath, library.bytes);
    const elf = await cli.run({
      arguments: [
        "inspect-cpp-classes",
        libraryPath,
        "--name",
        "Circle",
        "--slots",
        "--json",
      ],
    });
    expect(elf.exitCode, elf.stderr).toBe(0);
    const elfEvidence = cppClassesOutput.parse(elf.json);
    expect(elfEvidence).toMatchObject({
      subject: { identity: { format: "elf", architecture: "x86_64" } },
      normalized_result: {
        source: "itanium-rtti",
        page: { total: 1 },
        classes: [
          {
            name: "Circle",
            bases: [{ index: 0, name: "Shape" }],
            vftables: [
              { slot_count: 2, imported_slots: [{ slot: 1, symbol: "draw" }] },
            ],
          },
        ],
      },
    });
    const elfResponse = await call("inspect_cpp_classes", {
      path: libraryPath,
      name: "Circle",
      slots: true,
    });
    expect(
      cppClassesOutput.parse(elfResponse.structuredContent).normalized_result,
    ).toEqual(elfEvidence.normalized_result);
    const truncated = join(root, "truncated.exe");
    await writeFile(truncated, bytes.subarray(0, 0x2000));
    const refused = await cli.run({
      arguments: ["inspect-cpp-classes", truncated, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    const mcpRefused = await call("inspect_cpp_classes", { path: truncated });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      "inspect_cpp_classes",
    );
  },
);

cliTest(
  "accepts an uppercase 0X prefix in --function-address over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-cpp-classes-prefix-");
    const rttiPath = join(root, "rtti.exe");
    const rtti = buildRttiImage([
      { type: ".?AVShape@@", vftables: [{ slots: ["code"] }] },
      {
        type: ".?AVCircle@@",
        bases: [{ type: ".?AVShape@@" }],
        vftables: [{ slots: ["jump", "code"] }],
      },
    ]);
    await writeFile(rttiPath, rtti.bytes);
    const lower = `0x${rtti.vftables[1]!.slots[0]!.body.toString(16)}`;
    const upper = `0X${lower.slice(2).toUpperCase()}`;
    const result = await cli.run({
      arguments: [
        "inspect-cpp-classes",
        rttiPath,
        "--function-address",
        upper,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = cppClassesOutput.parse(result.json).normalized_result;
    expect(report).toMatchObject({
      page: { total: 1 },
      classes: [{ name: "Circle" }],
    });
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_cpp_classes", {
      path: rttiPath,
      function_address: upper,
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      cppClassesOutput.parse(response.structuredContent).normalized_result,
    ).toEqual(report);
  },
);
