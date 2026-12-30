import { sha256 as digest } from "../support/sha256.js";
import { constants as bufferConstants } from "node:buffer";
import { lstat, readFile, writeFile } from "node:fs/promises";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import {
  bunModuleGraphPayload,
  elfAppendedBunPayload,
} from "../../src/artifacts/bun/BunStandalone.fixture.js";
import {
  buildDenoSection,
  denoElf,
} from "../../src/artifacts/deno/DenoStandalone.fixture.js";
import { buildZigbeeOtaFile } from "../../src/domain/firmware/otaImage.fixture.js";
import { dotnetBundleFixture } from "../../src/artifacts/dotnet/DotnetBundle.fixture.js";
import {
  dotnetResourcesFile,
  NET_FRAMEWORK_RESOURCE_READER,
} from "../fixtures/dotnetResources.js";
import { tarFixture } from "../fixtures/tar.js";
import { twoVolumeUbiImage } from "../../src/domain/firmware/ubiImage.fixture.js";
import { nodeSeaElf } from "../../src/artifacts/nodeSea/NodeSea.fixture.js";
import type { ArtifactReaderLimitsInput } from "../../src/domain/artifactReaderLimits.js";
import { buildAndroidSparseImage } from "../../src/domain/firmware/androidSparseImage.fixture.js";
import { buildSyntheticAndroidDtbo } from "../fixtures/androidDtbo.js";
import { buildRomfsImage } from "../../src/domain/firmware/romfs.fixture.js";
import { buildIso9660Image } from "../../src/domain/iso9660/iso9660.fixture.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { buildErofsImage } from "../fixtures/erofsImage.js";
import { buildExt4Image } from "../fixtures/ext4Image.js";
import { buildGodotPck } from "../fixtures/godotPck.js";
import { buildRcc } from "../fixtures/qtResources.js";
import { buildJimage } from "../fixtures/jimage.js";
import { buildWxapkg } from "../fixtures/wxapkg.js";
import { workspaceCliTest as test } from "../support/cli/workspaceCliFixture.js";

const readInspection = (value: unknown) => {
  const evidence = parseEvidence(value);
  const result = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  const source = result.substeps.find(
    (step) => step.operation === "inventory_artifact",
  )?.evidence;
  if (source === undefined) throw new Error("Missing inventory Evidence");
  return {
    evidence,
    source,
    inventory: artifactInventoryResultSchema.parse(source.normalized_result),
  };
};

interface ReaderCase {
  readonly format: string;
  readonly create: () => Buffer | Promise<Buffer>;
  readonly lower: ArtifactReaderLimitsInput;
  readonly raised: ArtifactReaderLimitsInput;
  readonly parameter: string;
  readonly value: number;
  readonly expansionBytes?: number;
}

const readers: readonly ReaderCase[] = [
  {
    format: "ar",
    create: () => {
      const member = (name: string) =>
        Buffer.from(
          `${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${"0".padEnd(10)}\u0060\n`,
        );
      return Buffer.concat([
        Buffer.from("!<arch>\n"),
        member("one.o/"),
        member("two.o/"),
      ]);
    },
    lower: { ar: { header_count: 1 } },
    raised: { ar: { header_count: 2 } },
    parameter: "artifact_limits.ar.header_count",
    value: 1,
  },

  {
    format: "bun-standalone",
    expansionBytes: 43,
    create: () =>
      elfAppendedBunPayload(
        bunModuleGraphPayload({
          modules: [
            {
              name: "/first.js",
              contents: Buffer.from("export const first=1;"),
            },
            {
              name: "/second.js",
              contents: Buffer.from("export const second=2;"),
            },
          ],
        }),
      ),
    lower: { bun: { module_count: 1 } },
    raised: { bun: { module_count: 2 } },
    parameter: "artifact_limits.bun.module_count",
    value: 1,
  },
  {
    format: "dotnet-bundle",
    expansionBytes: 11,
    create: () =>
      dotnetBundleFixture([
        { path: "first.txt", bytes: Buffer.from("first") },
        { path: "second.txt", bytes: Buffer.from("second") },
      ]).bytes,
    lower: { dotnet_bundle: { entry_count: 1 } },
    raised: { dotnet_bundle: { entry_count: 2 } },
    parameter: "artifact_limits.dotnet_bundle.entry_count",
    value: 1,
  },
  {
    format: "node-sea",
    expansionBytes: 11,
    create: () =>
      nodeSeaElf({
        main: "first",
        assets: [{ name: "data", body: "second" }],
        execArgv: ["", ""],
      }),
    lower: { node_sea: { argument_count: 1 } },
    raised: { node_sea: { argument_count: 2 } },
    parameter: "artifact_limits.node_sea.argument_count",
    value: 1,
  },
  {
    format: "godot-pck",
    expansionBytes: 13,
    create: () =>
      buildGodotPck(2, [{ path: "res://main.gd", data: "extends Node\n" }]),
    lower: { godot: { directory_bytes: 1 } },
    raised: { godot: { directory_bytes: 4096 } },
    parameter: "artifact_limits.godot.directory_bytes",
    value: 1,
  },
  {
    format: "qt-rcc",
    expansionBytes: 12,
    create: () =>
      buildRcc([
        { path: "app/Main.qml", data: "Item {}", compression: "zstd" },
        { path: "app/note", data: "hello" },
      ]),
    lower: { qt_rcc: { directory_bytes: 1 } },
    raised: { qt_rcc: { directory_bytes: 4096 } },
    parameter: "artifact_limits.qt_rcc.directory_bytes",
    value: 1,
  },
  {
    format: "deno-standalone",
    expansionBytes: 8,
    create: () =>
      denoElf(
        buildDenoSection({
          vfs: [
            { File: { n: "main.ts", o: [0, 4], u: true } },
            { File: { n: "other.ts", o: [0, 4], u: true } },
          ],
          vfsFileData: Buffer.from("main"),
        }),
      ),
    lower: { deno: { vfs_entries: 1 } },
    raised: { deno: { vfs_entries: 2 } },
    parameter: "artifact_limits.deno.vfs_entries",
    value: 1,
  },
  {
    format: "wxapkg",
    expansionBytes: 7,
    create: () =>
      buildWxapkg([
        { path: "/app.js", data: "app" },
        { path: "/page.wxml", data: "page" },
      ]),
    lower: { wxapkg: { table_bytes: 1 } },
    raised: { wxapkg: { table_bytes: 4096 } },
    parameter: "artifact_limits.wxapkg.table_bytes",
    value: 1,
  },
  {
    format: "jimage",
    expansionBytes: 9,
    create: () =>
      buildJimage(
        [
          { module: "java.base", path: "A.class", data: "class" },
          {
            module: "java.base",
            path: "B.class",
            data: "more",
            decompressor: "zip",
          },
        ],
        { tree: true },
      ),
    lower: { jimage: { index_bytes: 1 } },
    raised: { jimage: { index_bytes: 4096 } },
    parameter: "artifact_limits.jimage.index_bytes",
    value: 1,
  },
  {
    format: "iso9660",
    expansionBytes: 25,
    create: () =>
      buildIso9660Image({
        files: [
          { path: "first.bin", bytes: Buffer.alloc(5) },
          { path: "second.bin", bytes: Buffer.alloc(7) },
          { path: "dir/last.bin", bytes: Buffer.alloc(13) },
        ],
      }).bytes,
    lower: { iso9660: { directory_bytes: 1 } },
    raised: { iso9660: { directory_bytes: 4096 } },
    parameter: "artifact_limits.iso9660.directory_bytes",
    value: 1,
  },
  {
    format: "ext4",
    expansionBytes: 25,
    create: () =>
      buildExt4Image([
        { path: "first.bin", data: Buffer.alloc(5) },
        { path: "second.bin", data: Buffer.alloc(7) },
        { path: "dir", directory: true },
        { path: "dir/last.bin", data: Buffer.alloc(13) },
      ]).bytes,
    lower: { ext4: { directory_bytes: 1 } },
    raised: { ext4: { directory_bytes: 4096 } },
    parameter: "artifact_limits.ext4.directory_bytes",
    value: 1,
  },
  {
    format: "erofs",
    expansionBytes: 25,
    create: () =>
      buildErofsImage([
        { path: "first.bin", data: Buffer.alloc(5) },
        { path: "second.bin", data: Buffer.alloc(7) },
        { path: "dir", directory: true },
        { path: "dir/last.bin", data: Buffer.alloc(13) },
      ]).bytes,
    lower: { erofs: { directory_bytes: 1 } },
    raised: { erofs: { directory_bytes: 4096 } },
    parameter: "artifact_limits.erofs.directory_bytes",
    value: 1,
  },
  {
    format: "tar",
    create: () =>
      tarFixture([
        { name: "first.txt", data: "first" },
        { name: "second.txt", data: "second" },
      ]),
    lower: { tar: { metadata_bytes: 1 } },
    raised: { tar: { metadata_bytes: 4096 } },
    parameter: "artifact_limits.tar.metadata_bytes",
    value: 1,
  },
  {
    format: "ubi-image",
    create: () => twoVolumeUbiImage(),
    lower: { ubi_image: { eraseblock_count: 1 } },
    raised: { ubi_image: { eraseblock_count: 16 } },
    parameter: "artifact_limits.ubi_image.eraseblock_count",
    value: 1,
  },
  {
    format: "zip",
    expansionBytes: 11,
    create: async () => {
      const writer = new ZipWriter(new Uint8ArrayWriter());
      await writer.add("first.txt", new TextReader("first"));
      await writer.add("second.txt", new TextReader("second"));
      return Buffer.from(await writer.close());
    },
    lower: { expanded_bytes: 1 },
    raised: { expanded_bytes: 11 },
    parameter: "artifact_limits.expanded_bytes",
    value: 1,
  },
];

const expansionCases = [
  ...readers,
  {
    format: "android-dtbo",
    create: () =>
      buildSyntheticAndroidDtbo({ entries: [{ payload: Buffer.alloc(72) }] }),
    expansionBytes: 72,
  },
  {
    format: "android-sparse-image",
    create: () =>
      buildAndroidSparseImage({
        blockSize: 4,
        chunks: [{ type: "raw", data: Buffer.alloc(72) }],
      }),
    expansionBytes: 72,
  },
];

for (const { format, create, expansionBytes } of expansionCases) {
  if (expansionBytes === undefined) continue;
  test(`reports an exact ${format} expansion budget for a single retry`, async ({
    cli,
    workspace,
  }) => {
    const path = workspace.path("carrier.bin");
    await writeFile(path, await create());
    const bundle = format === "dotnet-bundle";
    const parameter = bundle
      ? "artifact_limits.dotnet_bundle.expanded_bytes"
      : "artifact_limits.expanded_bytes";
    const inspect = (expanded_bytes: number) =>
      cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--json",
          "--artifact-limits",
          JSON.stringify(
            bundle
              ? { expanded_bytes: 1, dotnet_bundle: { expanded_bytes } }
              : { expanded_bytes },
          ),
        ],
      });
    if (bundle) {
      const partial = await inspect(1);
      expect(partial.exitCode).toBe(1);
      expect(partial.json).toMatchObject({
        code: "resource_constraint",
        details: {
          boundary: "capacity",
          reader_limit: { parameter, effective_value: 1, lower_bound: 5 },
        },
      });
      expect(partial.json).not.toHaveProperty(
        "details.reader_limit.required_value",
      );
    }
    const refused = await inspect(expansionBytes - 1);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      remediation: {
        action: expect.stringContaining(`${parameter} (in --artifact-limits)`),
      },
      details: {
        boundary: "capacity",
        reader_limit: {
          parameter,
          effective_value: expansionBytes - 1,
          required_value: expansionBytes,
          can_increase: true,
        },
      },
    });
    expect(refused.json).not.toHaveProperty("details.reader_limit.lower_bound");
    const recovered = await inspect(expansionBytes);
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(readInspection(recovered.json).inventory.manifest.root_format).toBe(
      format,
    );
  });
}

test("distinguishes a partial romfs walk from a complete expansion total", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("image.romfs");
  const { bytes, headerOffsets } = buildRomfsImage({
    includeRootDotEntries: false,
    entries: [
      { kind: "file", name: "first", content: Buffer.alloc(5) },
      { kind: "symlink", name: "alias", target: "first" },
      { kind: "file", name: "second", content: Buffer.alloc(7) },
      { kind: "file", name: "third", content: Buffer.alloc(13) },
    ],
  });
  const inspect = (expanded_bytes: number) =>
    cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--json",
        "--artifact-limits",
        JSON.stringify({ expanded_bytes }),
      ],
    });
  await writeFile(path, bytes);
  const complete = await inspect(1);
  expect(complete.exitCode).toBe(1);
  expect(complete.json).toHaveProperty(
    "details.reader_limit.required_value",
    25,
  );
  expect(complete.json).not.toHaveProperty("details.reader_limit.lower_bound");

  const second = headerOffsets.get("second")!;
  bytes.writeUInt32BE(second | 2, second);
  await writeFile(path, bytes);
  const partial = await inspect(1);
  expect(partial.exitCode).toBe(1);
  expect(partial.json).toMatchObject({
    code: "resource_constraint",
    details: {
      boundary: "capacity",
      reader_limit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 1,
        lower_bound: 12,
        can_increase: true,
      },
    },
  });
  expect(partial.json).not.toHaveProperty(
    "details.reader_limit.required_value",
  );

  const retried = await inspect(12);
  expect(retried.exitCode, retried.stderr).toBe(0);
  const { inventory } = readInspection(retried.json);
  expect(inventory.coverage.status).toBe("unknown");
  expect(inventory.manifest.root_sha256).toBe(digest(bytes));
});

test("rejects malformed directory dimensions before suggesting a budget increase", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("unrepresentable-directory.pck");
  const bytes = buildGodotPck(2, [{ path: "main.gd", data: "extends Node\n" }]);
  bytes.writeUInt32LE(0xffffffff, 100);
  await writeFile(path, bytes);
  const result = await cli.run({
    arguments: [
      "inspect-artifact",
      path,
      "--json",
      "--artifact-limits",
      JSON.stringify({
        godot: { directory_bytes: bufferConstants.MAX_STRING_LENGTH },
      }),
    ],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "unsupported_target",
    retryable: false,
    details: {
      path,
      failure_kind: "truncated",
    },
  });
  const failure = result.json as {
    remediation: { action: string };
    message: string;
  };
  expect(failure.remediation.action).not.toContain("Select a larger");
  expect(failure.message).not.toContain("Select a larger");
  expect((await readFile(path)).equals(bytes)).toBe(true);
});

for (const reader of readers)
  test(`recovers the same ${reader.format} through selected CLI admission`, async ({
    cli,
    workspace,
  }) => {
    const path = workspace.path("carrier.bin");
    const bytes = await reader.create();
    await writeFile(path, bytes);
    const command = ["inspect-artifact", path, "--json"];
    const baseline = await cli.run({ arguments: command });
    expect(baseline.exitCode, baseline.stderr).toBe(0);
    const original = readInspection(baseline.json);
    expect(original.source.parameters).toEqual({ integrity_policy: "fail" });
    expect(original.inventory.effective_limits).toBeUndefined();

    const refused = await cli.run({
      arguments: [
        ...command,
        "--artifact-limits",
        JSON.stringify(reader.lower),
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: {
          parameter: reader.parameter,
          effective_value: reader.value,
          applies_at: "next_operation",
          agent_editable: true,
          update_mode: "parameter",
          pending_restart: false,
        },
      },
    });
    if (reader.format === "zip") {
      expect(refused.json).toHaveProperty(
        "details.reader_limit.lower_bound",
        5,
      );
      expect(refused.json).not.toHaveProperty(
        "details.reader_limit.required_value",
      );
    }
    const recovered = await cli.run({
      arguments: [
        ...command,
        "--artifact-limits",
        JSON.stringify(reader.raised),
      ],
    });
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    const inspected = readInspection(recovered.json);
    expect(inspected.source.parameters).toEqual({
      integrity_policy: "fail",
      artifact_limits: reader.raised,
    });
    expect(inspected.inventory.effective_limits).toMatchObject(reader.raised);
    expect(inspected.inventory.manifest).toMatchObject({
      root_format: reader.format,
      root_sha256: digest(bytes),
      root_artifact_id: original.inventory.manifest.root_artifact_id,
    });
    expect(inspected.inventory.occurrences).toEqual(
      original.inventory.occurrences,
    );
    expect(digest(await readFile(path))).toBe(digest(bytes));
  });

test("admits the same SEA carrier above the legacy 4096-argument ceiling", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("many-arguments.bin");
  const bytes = nodeSeaElf({
    execArgv: Array.from({ length: 4097 }, () => ""),
  });
  await writeFile(path, bytes);
  const command = ["inspect-artifact", path, "--json"];
  const refused = await cli.run({ arguments: command });
  expect(refused.exitCode).toBe(1);
  expect(refused.json).toMatchObject({
    code: "resource_constraint",
    details: {
      reader_limit: {
        parameter: "artifact_limits.node_sea.argument_count",
        effective_value: 4096,
        required_value: 4097,
      },
    },
  });
  const recovered = await cli.run({
    arguments: [
      ...command,
      "--artifact-limits",
      '{"node_sea":{"argument_count":4097}}',
    ],
  });
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  expect(readInspection(recovered.json).inventory.manifest).toMatchObject({
    root_format: "node-sea",
    root_sha256: digest(bytes),
  });
});

test("applies the selected reader budget before extraction and preserves its output", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("host.bin");
  const output = workspace.path("selected-output");
  const bytes = dotnetBundleFixture([
    { path: "first.txt", bytes: Buffer.from("first") },
    { path: "second.txt", bytes: Buffer.from("second") },
  ]).bytes;
  await writeFile(path, bytes);
  const command = ["extract-artifact", path, "--output-root", output, "--json"];
  const refused = await cli.run({
    arguments: [
      ...command,
      "--artifact-limits",
      '{"dotnet_bundle":{"entry_count":1}}',
    ],
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.json).toMatchObject({
    code: "resource_constraint",
    details: {
      reader_limit: { parameter: "artifact_limits.dotnet_bundle.entry_count" },
    },
  });
  await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
  const recovered = await cli.run({
    arguments: [
      ...command,
      "--artifact-limits",
      '{"dotnet_bundle":{"entry_count":2}}',
    ],
  });
  expect(recovered.exitCode, recovered.stderr).toBe(0);
  const evidence = parseEvidence(recovered.json);
  const extracted = artifactExtractionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(evidence.parameters).toMatchObject({
    artifact_limits: { dotnet_bundle: { entry_count: 2 } },
  });
  expect(extracted.effective_limits).toMatchObject({
    dotnet_bundle: { entry_count: 2 },
  });
  expect(extracted.manifest.root_sha256).toBe(digest(bytes));
  expect(
    await readFile(workspace.path("selected-output/first.txt"), "utf8"),
  ).toBe("first");
  expect(
    await readFile(workspace.path("selected-output/second.txt"), "utf8"),
  ).toBe("second");
});

test("names artifact.member_count and both routes when the launch seed refuses a bundle", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("seeded.bin");
  const bytes = dotnetBundleFixture([
    { path: "first.txt", bytes: Buffer.from("first") },
    { path: "second.txt", bytes: Buffer.from("second") },
  ]).bytes;
  await writeFile(path, bytes);
  const command = ["inspect-artifact", path, "--json"];
  const refused = await cli.run({
    arguments: command,
    environment: { REA_ARTIFACT_MEMBER_COUNT: "1" },
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.json).toMatchObject({
    details: {
      limit: {
        setting: "artifact.member_count",
        parameter: "artifact_limits.dotnet_bundle.entry_count",
        effective_value: 1,
        source: "setting",
      },
      reader_limit: {
        parameter: "artifact_limits.dotnet_bundle.entry_count",
        effective_value: 1,
      },
    },
  });
  const action = (refused.json as { remediation: { action: string } })
    .remediation.action;
  expect(action).toContain("artifact_limits.dotnet_bundle.entry_count");
  expect(action).toContain("REA_ARTIFACT_MEMBER_COUNT");
  const selected = await cli.run({
    arguments: [
      ...command,
      "--artifact-limits",
      '{"dotnet_bundle":{"entry_count":2}}',
    ],
    environment: { REA_ARTIFACT_MEMBER_COUNT: "1" },
  });
  expect(selected.exitCode, selected.stderr).toBe(0);
  const raised = await cli.run({
    arguments: command,
    environment: { REA_ARTIFACT_MEMBER_COUNT: "2" },
  });
  expect(raised.exitCode, raised.stderr).toBe(0);
  const inspected = readInspection(raised.json);
  expect(inspected.source.parameters).toEqual({ integrity_policy: "fail" });
  expect(inspected.inventory.effective_limits).toMatchObject({
    dotnet_bundle: { entry_count: 2 },
    bun: { module_count: 2 },
  });
});

test("applies the artifact.member_count launch seed to Zigbee OTA sub-elements", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("seeded.ota");
  await writeFile(
    path,
    buildZigbeeOtaFile({
      subElements: [
        { tag: 0, value: Buffer.from("first") },
        { tag: 0, value: Buffer.from("second") },
      ],
    }),
  );
  const command = ["inspect-artifact", path, "--json"];
  const environment = { REA_ARTIFACT_MEMBER_COUNT: "1" };
  const refused = await cli.run({ arguments: command, environment });
  expect(refused.exitCode).toBe(1);
  expect(refused.json).toMatchObject({
    details: {
      limit: {
        setting: "artifact.member_count",
        parameter: "artifact_limits.zigbee_ota.sub_element_count",
        effective_value: 1,
        source: "setting",
      },
    },
  });
  const selected = await cli.run({
    arguments: [
      ...command,
      "--artifact-limits",
      '{"zigbee_ota":{"sub_element_count":2}}',
    ],
    environment,
  });
  expect(selected.exitCode, selected.stderr).toBe(0);
});

test("reports the same truncated .resources extent with a smaller header read", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("Strings.resources");
  const bytes = dotnetResourcesFile({}).subarray(0, 100);
  await writeFile(path, bytes);
  for (const options of [
    [],
    ["--artifact-limits", '{"dotnet_resources":{"header_bytes":32}}'],
  ]) {
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--json", ...options],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        format: "dotnet-resources",
        failure_kind: "truncated",
        field: "Resource reader type",
        offset: 13,
        available_bytes: bytes.length,
        required_bytes: 13 + Buffer.byteLength(NET_FRAMEWORK_RESOURCE_READER),
      },
    });
  }
});

test("admits explicit member counts without reading an invalid artifact.member_count seed", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("explicit.bin");
  const bytes = dotnetBundleFixture([
    { path: "first.txt", bytes: Buffer.from("first") },
    { path: "second.txt", bytes: Buffer.from("second") },
  ]).bytes;
  await writeFile(path, bytes);
  const command = ["inspect-artifact", path, "--json"];
  const environment = { REA_ARTIFACT_MEMBER_COUNT: "invalid" };
  const explicit = await cli.run({
    arguments: [
      ...command,
      "--artifact-limits",
      JSON.stringify({
        bun: { module_count: 2 },
        dotnet_bundle: { entry_count: 2 },
        node_sea: { asset_count: 2 },
        deno: { vfs_entries: 2 },
        zip: { member_count: 2 },
        ar: { header_count: 2 },
        dotnet_resources: { resource_count: 2 },
        dotnet_assembly: { resource_count: 2 },
        zigbee_ota: { sub_element_count: 2 },
      }),
    ],
    environment,
  });
  expect(explicit.exitCode, explicit.stderr).toBe(0);
  const fallback = await cli.run({ arguments: command, environment });
  expect(fallback.exitCode).toBe(1);
  expect(fallback.json).toMatchObject({ code: "configuration_invalid" });
});

test("rejects unknown reader-policy fields before opening the selected artifact", async ({
  cli,
  workspace,
}) => {
  for (const policy of [
    { unknown: 1 },
    { node_sea: { argument_count: 1, unknown: 1 } },
    { deno: { path_parts: 1 } },
  ]) {
    const invalid = await cli.run({
      arguments: [
        "inspect-artifact",
        workspace.path("does-not-exist"),
        "--artifact-limits",
        JSON.stringify(policy),
        "--json",
      ],
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.json).toMatchObject({ code: "VALIDATION_ERROR" });
  }
});
