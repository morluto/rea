import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { sha256 } from "../../support/sha256.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect } from "vitest";
import { z } from "zod";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { goBinarySchema } from "../../../src/domain/go/goBinary.js";
import { rustBinarySchema } from "../../../src/domain/rust/rustBinary.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createGoBinaryFixture } from "../../fixtures/go/image.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createRustImage } from "../../fixtures/rust/image.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../fixtures/universalMacho.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const sliceTest = mcpTest.extend<{
  slices: {
    client: Client;
    session: ReturnType<typeof createTestBinarySession>;
    write: (name: string, bytes: Buffer) => Promise<string>;
  };
}>({
  slices: async ({ mcp }, use) => {
    const session = createTestBinarySession(() => {
      throw new Error("Static metadata must not start a deep provider");
    });
    const root = await createTestTempDirectory("rea-universal-slice-");
    try {
      const client = await mcp.connect(
        createServer({ kind: "session", session }),
      );
      await use({
        client,
        session,
        write: async (name, bytes) => {
          const path = join(root, name);
          await writeFile(path, bytes);
          return path;
        },
      });
    } finally {
      await session.close();
    }
  },
});

const goSlices = () => {
  const intel = createGoBinaryFixture({
    format: "macho",
    goVersion: "go1.25.0",
  });
  const arm = createGoBinaryFixture({ format: "macho", goVersion: "go1.26.1" });
  return {
    arm,
    universal: universalMacho([
      { bytes: intel.bytes, cpuType: CPU_X86_64, cpuSubtype: 3 },
      { bytes: arm.bytes, cpuType: CPU_ARM64, cpuSubtype: 0 },
    ]),
  };
};

const issues = (response: unknown) =>
  z
    .object({
      error: z.object({
        code: z.string(),
        details: z.object({
          issues: z.array(
            z.object({ path: z.array(z.string()), message: z.string() }),
          ),
        }),
      }),
    })
    .parse(parseMcpToolError(response as never)).error;

/** A universal file's own format refusal: a target fault, no field to correct. */
const containerRefusal = (response: unknown) => {
  const { error } = parseMcpToolError(response as never);
  expect(error).not.toHaveProperty("details.issues");
  expect(error).not.toHaveProperty("recovery");
  return error;
};

sliceTest(
  "reads the selected Go slice of a universal Mach-O with file-relative provenance",
  async ({ slices: { client, session, write } }) => {
    const { arm, universal } = goSlices();
    const path = await write("universal-go", universal.bytes);
    const advertised = (await client.listTools()).tools.find(
      ({ name }) => name === "inspect_go_binary",
    );
    if (advertised === undefined)
      throw new Error("Missing advertised Go output schema");
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    expect(
      ajv.compile(advertised.inputSchema)({ path, architecture: "arm64" }),
    ).toBe(true);
    const validateOutput = ajv.compile(canonicalOutputSchema(advertised.name));

    const response = await client.callTool({
      name: "inspect_go_binary",
      arguments: { path, architecture: "arm64" },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      validateOutput(response.structuredContent),
      JSON.stringify(validateOutput.errors),
    ).toBe(true);
    const evidence = toolContract("inspect_go_binary").outputSchema.parse(
      response.structuredContent,
    );
    const report = goBinarySchema.parse(evidence.normalized_result);
    const [, armSlice] = universal.slices;
    if (armSlice === undefined) throw new Error("Fixture lacks a slice");
    expect(report.artifact).toEqual({
      path,
      file_name: "universal-go",
      sha256: sha256(universal.bytes),
      bytes: universal.bytes.length,
    });
    expect(report.selected_slice).toEqual({
      kind: "macho-selected-image-v1",
      container: "fat",
      offset: armSlice.offset,
      byte_length: armSlice.size,
      cpu_type: CPU_ARM64,
      cpu_subtype: 0,
      container_table_sha256: sha256(
        universal.bytes.subarray(0, universal.tableBytes),
      ),
    });
    expect(report.build_info).toMatchObject({
      go_version: "go1.26.1",
      header_offset: armSlice.offset + arm.headerOffset,
      version_location: { offset: armSlice.offset + arm.versionOffset },
      module_location: { offset: armSlice.offset + arm.moduleOffset },
    });
    // File-relative ranges address the selected slice's bytes in the universal file.
    const version = report.build_info?.version_location;
    expect(
      universal.bytes
        .subarray(
          version?.offset,
          (version?.offset ?? 0) + (version?.bytes ?? 0),
        )
        .toString(),
    ).toBe("go1.26.1");
    expect(evidence.subject).toMatchObject({
      identity: {
        format: "mach-o-universal",
        architecture: "arm64",
        sha256: sha256(universal.bytes),
      },
    });
    expect(evidence.parameters).toEqual({ path, architecture: "arm64" });
    // A retained report cannot claim a slice its own container or CPU contradicts.
    for (const contradiction of [
      { architecture: "amd64" },
      { format: "elf" as const },
    ])
      expect(
        goBinarySchema.safeParse({ ...report, ...contradiction }).success,
      ).toBe(false);
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);

    const summary = await client.callTool({
      name: "inspect_go_binary",
      arguments: { path, architecture: "x86_64", detail: "summary" },
    });
    expect(summary.isError, JSON.stringify(summary.content)).not.toBe(true);
    expect(summary.structuredContent).toMatchObject({
      normalized_result: {
        kind: "summary",
        summary: {
          selected_slice: { cpu_type: CPU_X86_64, cpu_subtype: 3 },
          build_info: { go_version: "go1.25.0" },
        },
      },
    });
  },
);

sliceTest(
  "names the slices present when a universal selection is missing or does not match",
  async ({ slices: { client, write } }) => {
    const { universal } = goSlices();
    const path = await write("universal-go", universal.bytes);
    const available = "x86_64 (subtype 0x3), arm64 (subtype 0x0)";
    const select = "Select architecture x86_64 or arm64.";
    for (const [architecture, message] of [
      [
        undefined,
        `Universal Mach-O holds ${available}; select one architecture. ${select}`,
      ],
      ["x86", `Universal Mach-O holds ${available}, not x86. ${select}`],
    ] as const) {
      const response = await client.callTool({
        name: "inspect_go_binary",
        arguments: {
          path,
          ...(architecture === undefined ? {} : { architecture }),
        },
      });
      expect(issues(response)).toMatchObject({
        code: "invalid_request",
        details: { issues: [{ path: ["architecture"], message }] },
      });
    }

    const thin = await write(
      "thin-go",
      createGoBinaryFixture({ format: "macho" }).bytes,
    );
    expect(
      issues(
        await client.callTool({
          name: "inspect_go_binary",
          arguments: { path: thin, architecture: "arm64" },
        }),
      ),
    ).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["architecture"],
            message: expect.stringMatching(
              /architecture arm64.*not a universal Mach-O.*omit architecture/i,
            ),
          },
        ],
      },
    });

    // A slice that runs past the file is damaged, not a selection to correct.
    const truncated = universalMacho([
      {
        bytes: createGoBinaryFixture({ format: "macho" }).bytes,
        cpuType: CPU_ARM64,
        cpuSubtype: 0,
      },
    ]).bytes;
    truncated.writeUInt32BE(truncated.length, 8 + 12);
    const damaged = await write("damaged", truncated);
    for (const architecture of [undefined, "arm64"] as const)
      expect(
        containerRefusal(
          await client.callTool({
            name: "inspect_go_binary",
            arguments: {
              path: damaged,
              ...(architecture === undefined ? {} : { architecture }),
            },
          }),
        ),
      ).toMatchObject({
        code: "unsupported_target",
        details: {
          path: damaged,
          failure_kind: "truncated",
          format: "macho",
          reason: "FAT architecture 0 slice range extends beyond the file",
        },
      });

    // A FAT table cut off by the file's end is truncated, not corrupt: the
    // container reader measured both the file and the table it declares.
    const cutOff = await write("cut-off", truncated.subarray(0, 20));
    expect(
      containerRefusal(
        await client.callTool({
          name: "inspect_go_binary",
          arguments: { path: cutOff, architecture: "arm64" },
        }),
      ),
    ).toMatchObject({
      code: "unsupported_target",
      details: {
        path: cutOff,
        failure_kind: "truncated",
        format: "macho",
        available_bytes: 20,
        required_bytes: 28,
      },
    });

    // The FAT table and the slice header must agree before the slice is read.
    const disagreeing = await write(
      "disagreeing",
      universalMacho([
        {
          bytes: createGoBinaryFixture({ format: "macho" }).bytes,
          cpuType: CPU_X86_64,
          cpuSubtype: 3,
          tableCpuType: CPU_ARM64,
        },
      ]).bytes,
    );
    expect(
      containerRefusal(
        await client.callTool({
          name: "inspect_go_binary",
          arguments: { path: disagreeing, architecture: "arm64" },
        }),
      ),
    ).toMatchObject({
      code: "unsupported_target",
      details: {
        path: disagreeing,
        failure_kind: "malformed",
        format: "macho",
        reason:
          "FAT architecture 0 CPU type/subtype disagrees with its Mach-O header",
      },
    });
  },
);

const arm64AndArm64e = () =>
  universalMacho([
    {
      bytes: createGoBinaryFixture({
        format: "macho",
        goVersion: "go1.25.0",
      }).bytes,
      cpuType: CPU_ARM64,
      cpuSubtype: 0x80000002,
    },
    {
      bytes: createGoBinaryFixture({
        format: "macho",
        goVersion: "go1.26.1",
      }).bytes,
      cpuType: CPU_ARM64,
      cpuSubtype: 0,
    },
  ]);

sliceTest(
  "selects the slice whose subtype the architecture names when several share a CPU family",
  async ({ slices: { client, write } }) => {
    // Stock macOS tools ship arm64 and arm64e together. Each value names one
    // subtype, as lipo -thin does, wherever it sits in the FAT table.
    const universal = arm64AndArm64e();
    const path = await write("arm64-and-arm64e", universal.bytes);
    const read = async (architecture: string) => {
      const response = await client.callTool({
        name: "inspect_go_binary",
        arguments: { path, architecture },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return goBinarySchema.parse(
        toolContract("inspect_go_binary").outputSchema.parse(
          response.structuredContent,
        ).normalized_result,
      );
    };
    const arm64 = await read("arm64");
    expect(arm64).toMatchObject({
      selected_slice: { offset: universal.slices[1]?.offset, cpu_subtype: 0 },
      build_info: { go_version: "go1.26.1" },
    });
    // The other slice is not read, and the result names the value that reads it.
    expect(arm64.limitations).toContain(
      `Only the selected arm64 slice (arm64 (subtype 0x0) at file offset ${String(universal.slices[1]?.offset)}) was read; this universal Mach-O also holds arm64 (subtype 0x80000002) at file offset ${String(universal.slices[0]?.offset)} (architecture arm64e selects it).`,
    );
    expect(await read("arm64e")).toMatchObject({
      selected_slice: {
        offset: universal.slices[0]?.offset,
        cpu_subtype: 0x80000002,
      },
      build_info: { go_version: "go1.25.0" },
    });
  },
);

sliceTest(
  "selects arm64e and arm64e.x1 slices of one file by their exact subtype names",
  async ({ slices: { client, write } }) => {
    // macOS 27 /bin/ls ships x86_64, arm64e and arm64e.x1 slices.
    // lipo -thin and otool -arch name each arm64e subtype exactly.
    const go = (goVersion: string) =>
      createGoBinaryFixture({ format: "macho", goVersion }).bytes;
    const universal = universalMacho([
      { bytes: go("go1.25.0"), cpuType: CPU_ARM64, cpuSubtype: 0x80000002 },
      { bytes: go("go1.26.1"), cpuType: CPU_ARM64, cpuSubtype: 0x8000000c },
    ]);
    const [arm64e, x1] = universal.slices;
    if (arm64e === undefined || x1 === undefined)
      throw new Error("expected two slices");
    const path = await write("arm64e-and-arm64e-x1", universal.bytes);
    const advertised = (await client.listTools()).tools.find(
      ({ name }) => name === "inspect_go_binary",
    );
    if (advertised === undefined)
      throw new Error("Missing advertised Go input schema");
    const validateInput = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(advertised.inputSchema);
    const read = async (architecture: string) => {
      expect(validateInput({ path, architecture })).toBe(true);
      const response = await client.callTool({
        name: "inspect_go_binary",
        arguments: { path, architecture },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return goBinarySchema.parse(
        toolContract("inspect_go_binary").outputSchema.parse(
          response.structuredContent,
        ).normalized_result,
      );
    };
    const plain = await read("arm64e");
    expect(plain).toMatchObject({
      selected_slice: { offset: arm64e.offset, cpu_subtype: 0x80000002 },
      build_info: { go_version: "go1.25.0" },
    });
    expect(plain.limitations).toContain(
      `Only the selected arm64e slice (arm64 (subtype 0x80000002) at file offset ${String(arm64e.offset)}) was read; this universal Mach-O also holds arm64 (subtype 0x8000000c) at file offset ${String(x1.offset)} (architecture arm64e.x1 selects it).`,
    );
    const variant = await read("arm64e.x1");
    expect(variant).toMatchObject({
      selected_slice: { offset: x1.offset, cpu_subtype: 0x8000000c },
      build_info: { go_version: "go1.26.1" },
    });
    expect(variant.limitations).toContain(
      `Only the selected arm64e.x1 slice (arm64 (subtype 0x8000000c) at file offset ${String(x1.offset)}) was read; this universal Mach-O also holds arm64 (subtype 0x80000002) at file offset ${String(arm64e.offset)} (architecture arm64e selects it).`,
    );
  },
);

sliceTest(
  "offers values that select arm64e and arm64e.x1 slices when the request names no slice",
  async ({ slices: { client, write } }) => {
    // macOS 27 /usr/bin/ssh ships only arm64e and arm64e.x1 slices. Both
    // print as arm64, but the arm64 value selects neither.
    const universal = universalMacho([
      {
        bytes: createGoBinaryFixture({ format: "macho" }).bytes,
        cpuType: CPU_ARM64,
        cpuSubtype: 0x80000002,
      },
      {
        bytes: createGoBinaryFixture({ format: "macho" }).bytes,
        cpuType: CPU_ARM64,
        cpuSubtype: 0x8000000c,
      },
    ]);
    const path = await write("arm64e-pair", universal.bytes);
    const call = (architecture?: string) =>
      client.callTool({
        name: "inspect_go_binary",
        arguments: {
          path,
          ...(architecture === undefined ? {} : { architecture }),
        },
      });
    const offered = /Select architecture arm64e or arm64e\.x1\.$/u;
    for (const architecture of [undefined, "x86_64"]) {
      const refused = issues(await call(architecture)).details.issues[0];
      expect(refused).toMatchObject({ path: ["architecture"] });
      expect(refused?.message).toMatch(offered);
    }
    for (const architecture of ["arm64e", "arm64e.x1"]) {
      const response = await call(architecture);
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    }
  },
);

sliceTest(
  "refuses a subtype that is missing or shared instead of choosing by preference",
  async ({ slices: { client, write } }) => {
    const slice = (cpuSubtype: number) => ({
      bytes: createGoBinaryFixture({ format: "macho" }).bytes,
      cpuType: CPU_ARM64,
      cpuSubtype,
    });
    const refusal = async (
      name: string,
      subtypes: readonly number[],
      architecture: string,
    ) =>
      issues(
        await client.callTool({
          name: "inspect_go_binary",
          arguments: {
            path: await write(name, universalMacho(subtypes.map(slice)).bytes),
            architecture,
          },
        }),
      ).details.issues[0];
    // The refusal is an input issue on architecture; only its offered
    // selector, when there is one, is asserted from the message.
    const duplicate = await refusal("duplicate-arm64", [0, 0], "arm64");
    expect(duplicate).toMatchObject({ path: ["architecture"] });
    expect(duplicate?.message).not.toMatch(/Select architecture/u);
    // The refusal names the value that does select one slice.
    const offered = await refusal(
      "duplicate-arm64-and-arm64e",
      [0, 0, 2],
      "arm64",
    );
    expect(offered).toMatchObject({ path: ["architecture"] });
    expect(offered?.message).toMatch(/Select architecture arm64e\.$/u);
    const missing = await refusal("arm64-only", [0, 1], "arm64e");
    expect(missing).toMatchObject({ path: ["architecture"] });
    expect(missing?.message).not.toMatch(/Select architecture/u);
    // arm64e does not read an arm64e.x1 slice, as lipo -thin arm64e does not.
    const variantOnly = await refusal("arm64e-x1-only", [0x8000000c], "arm64e");
    expect(variantOnly).toMatchObject({ path: ["architecture"] });
    expect(variantOnly?.message).toMatch(
      /no slice has the arm64e subtype\. Select architecture arm64 or arm64e\.x1\.$/u,
    );
  },
);

sliceTest(
  "rejects overlapping same-family slices as a malformed container",
  async ({ slices: { client, write } }) => {
    // Each entry is in bounds and its header agrees, but the arm64e entry's
    // range runs into the arm64 slice, so no subtype is a valid choice.
    const universal = arm64AndArm64e();
    const [first, second] = universal.slices;
    if (first === undefined || second === undefined)
      throw new Error("expected two slices");
    universal.bytes.writeUInt32BE(second.offset - first.offset + 16, 8 + 12);
    const path = await write("overlapping", universal.bytes);
    for (const architecture of ["arm64", "arm64e"])
      expect(
        containerRefusal(
          await client.callTool({
            name: "inspect_go_binary",
            arguments: { path, architecture },
          }),
        ),
      ).toMatchObject({
        code: "unsupported_target",
        details: {
          path,
          failure_kind: "malformed",
          format: "macho",
          reason: "Mach-O slices 0 and 1 overlap.",
        },
      });
  },
);

sliceTest(
  "reads the selected Rust slice and keeps section and rustc offsets in the universal file",
  async ({ slices: { client, write } }) => {
    const thin = createRustImage({ format: "macho", includeRustc: true });
    const universal = universalMacho([
      { bytes: thin, cpuType: CPU_X86_64, cpuSubtype: 3 },
      { bytes: thin, cpuType: CPU_ARM64, cpuSubtype: 0 },
    ]);
    const thinPath = await write("thin-rust", thin);
    const path = await write("universal-rust", universal.bytes);
    const thinResponse = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path: thinPath },
    });
    const response = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path, architecture: "arm64" },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const contract = toolContract("inspect_rust_binary");
    const thinReport = rustBinarySchema.parse(
      contract.outputSchema.parse(thinResponse.structuredContent)
        .normalized_result,
    );
    const report = rustBinarySchema.parse(
      contract.outputSchema.parse(response.structuredContent).normalized_result,
    );
    const offset = universal.slices[1]?.offset ?? 0;
    expect(report.selected_slice).toMatchObject({
      offset,
      cpu_type: CPU_ARM64,
    });
    expect(report.auditable_metadata).toEqual({
      ...thinReport.auditable_metadata,
      file_offset: (thinReport.auditable_metadata?.file_offset ?? 0) + offset,
    });
    expect(thinReport.rustc_commit?.hashes.length).toBeGreaterThan(0);
    expect(report.rustc_commit?.hashes).toEqual(
      thinReport.rustc_commit?.hashes.map((entry) => ({
        ...entry,
        file_offset: entry.file_offset + offset,
      })),
    );
    expect(
      issues(
        await client.callTool({
          name: "inspect_rust_binary",
          arguments: { path },
        }),
      ).details.issues[0]?.path,
    ).toEqual(["architecture"]);
  },
);
