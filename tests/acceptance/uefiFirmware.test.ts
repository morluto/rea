import { createHash } from "node:crypto";
import { sha256 } from "../support/sha256.js";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { uefiResultSchemas } from "../../src/domain/uefi/uefiFirmwareAnalysis.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  buildFfsFile,
  buildFv,
  buildImage,
  buildSection,
} from "../../tests/fixtures/uefiImage.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const fileMcp = lazyLocalToolsMcp();

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../../scripts/rea.mjs", import.meta.url));

const DRIVER_GUID = "9e21fd93-9c72-4c15-8c4b-e77f9db8d4d2";
const PAD_GUID = "fff12b8d-d7da-47f8-b4cf-1a0a2a1c1b1c";
const PAYLOAD = Buffer.from(
  "4d5a90000300000004000000ffff00020000000012345678hello-bios",
  "hex",
);

const PE_SECTION = buildSection(0x10, PAYLOAD);
const DRIVER_FILE = buildFfsFile({
  guid: DRIVER_GUID,
  typeCode: 0x07,
  payload: PE_SECTION,
});

const buildFlashImage = (): Buffer => {
  const padFile = buildFfsFile({
    guid: PAD_GUID,
    typeCode: 0xf0,
    payload: Buffer.alloc(0),
  });
  const trailingFile = buildFfsFile({
    guid: "0a8f1d2b-1111-2222-3333-445566778899",
    typeCode: 0x15,
    payload: Buffer.from("second volume module", "ascii"),
  });
  const body = buildImage({
    volumes: [
      buildFv({ files: [DRIVER_FILE, padFile] }).buffer,
      buildFv({ files: [trailingFile] }).buffer,
    ],
  });
  return Buffer.concat([Buffer.alloc(0x1000, 0xff), body]);
};

const extractFlashFileViaCli = async (
  root: string,
  imageName: string,
  offset: number,
) => {
  const cliExtraction = await execute(
    process.execPath,
    [
      cli,
      "extract-uefi-firmware",
      imageName,
      "cli-extracted",
      "--file-offset",
      String(offset),
      "--source-stream",
      "flash",
      "--json",
    ],
    { cwd: root },
  );
  return parseEvidence(JSON.parse(cliExtraction.stdout));
};

it("maps a flash image end to end through CLI inspection and MCP session inventory", async () => {
  const root = await createTestTempDirectory("rea-uefi-session-acceptance-");
  const image = buildFlashImage();
  const imagePath = join(root, "B550AORUSELITEV212.FIb");
  await writeFile(imagePath, image);

  const cliResult = await execute(process.execPath, [
    cli,
    "inspect-uefi-firmware",
    imagePath,
    "--json",
  ]);
  expect(cliResult.stderr, cliResult.stderr).toBe("");
  const cliEvidence = parseEvidence(JSON.parse(cliResult.stdout));
  const inspected = uefiResultSchemas.inspect_uefi_firmware.parse(
    cliEvidence.normalized_result,
  );
  expect(inspected.input_size).toBe(image.length);
  expect(inspected.flash_image.sha256).toBe(sha256(image));
  expect(inspected.flash_image.entry_basis).toBe("scanned");
  expect(inspected.firmware_volumes.map((volume) => volume.offset)).toEqual([
    0x1000, 0x2000,
  ]);
  expect(inspected.unknown_regions.length).toBeGreaterThan(0);

  const { call } = await fileMcp();
  const opened = await call("open_binary", { path: imagePath });
  expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);

  const inspectedSession = await call("inspect_artifact", {});
  expect(inspectedSession.isError, JSON.stringify(inspectedSession)).not.toBe(
    true,
  );
  const sessionEvidence = parseEvidence(inspectedSession.structuredContent);
  const sessionInspection = artifactInspectionResultSchema.parse(
    sessionEvidence.normalized_result,
  );
  const sessionInventoryEvidence = sessionInspection.substeps[0]?.evidence;
  if (sessionInventoryEvidence === undefined)
    throw new Error("MCP inspection did not retain inventory Evidence");
  const sessionInventory = artifactInventoryResultSchema.parse(
    sessionInventoryEvidence.normalized_result,
  );
  expect(sessionInventory.coverage).toMatchObject({
    scope: "container-entries",
    status: "complete",
  });
  const rootOccurrence = sessionInventory.occurrences.find(
    (occurrence) => occurrence.parent_occurrence_id === null,
  );
  expect(rootOccurrence).toMatchObject({
    logical_path: ".",
    artifact_format: "uefi",
    artifact_kind: "resource",
  });
  expect(
    sessionInventory.occurrences.map((occurrence) => occurrence.logical_path),
  ).toEqual(
    expect.arrayContaining([
      "firmware-volume-0x1000",
      `firmware-volume-0x1000/ffs-file-${DRIVER_GUID}.bin`,
      `firmware-volume-0x1000/ffs-file-${PAD_GUID}.bin`,
      "firmware-volume-0x2000",
      "firmware-volume-0x2000/ffs-file-0a8f1d2b-1111-2222-3333-445566778899.bin",
    ]),
  );
  const payloadFileOffset = 0x1000 + 72;
  const driverOccurrence = sessionInventory.occurrences.find(
    (occurrence) =>
      occurrence.logical_path ===
      `firmware-volume-0x1000/ffs-file-${DRIVER_GUID}.bin`,
  );
  if (driverOccurrence === undefined)
    throw new Error("FFS occurrence is missing from the inventory");
  if (driverOccurrence.source_location === null)
    throw new Error("FFS occurrence lost its byte range");
  expect(driverOccurrence).toMatchObject({
    hash_status: "verified",
    source_location: {
      offset: payloadFileOffset,
      length: 24 + PE_SECTION.length,
    },
  });
  const sourceLocation = driverOccurrence.source_location;
  const driverNode = sessionInventory.nodes.find(
    (node) =>
      node.sha256 ===
      sha256(
        image.subarray(
          sourceLocation.offset,
          sourceLocation.offset + sourceLocation.length,
        ),
      ),
  );
  expect(driverNode).toBeDefined();

  const extractedSession = await call("extract_uefi_firmware", {
    path: imagePath,
    output_directory: join(root, "extracted"),
    target: { kind: "ffs-file", offset: sourceLocation.offset },
    detail: "complete",
  });
  expect(extractedSession.isError, JSON.stringify(extractedSession)).not.toBe(
    true,
  );
  const extractEvidence = parseEvidence(extractedSession.structuredContent);
  const extractResult = uefiResultSchemas.extract_uefi_firmware.parse(
    extractEvidence.normalized_result,
  );
  expect(extractResult.selection).toMatchObject({
    offset: sourceLocation.offset,
    length: 24 + PE_SECTION.length,
    target_kind: "ffs-file",
  });
  expect(extractResult.files).toHaveLength(1);
  const publishedFile = extractResult.files[0];
  if (publishedFile === undefined) throw new Error("extraction lost its file");
  const publishedRange = publishedFile.original_file_range;
  if (publishedRange === null)
    throw new Error("flash payload lost its source range");
  expect(publishedFile.sha256).toBe(
    sha256(
      image.subarray(
        publishedRange.offset,
        publishedRange.offset + publishedRange.length,
      ),
    ),
  );
  const published = await readFile(publishedFile.path);
  expect(createHash("sha256").update(published).digest("hex")).toBe(
    publishedFile.sha256,
  );

  const cliExtractionEvidence = await extractFlashFileViaCli(
    root,
    basename(imagePath),
    sourceLocation.offset,
  );
  expect(cliExtractionEvidence).toMatchObject({
    caller_input_path: basename(imagePath),
    caller_input_paths: { output_directory: "cli-extracted" },
  });
  const cliExtracted = uefiResultSchemas.extract_uefi_firmware.parse(
    cliExtractionEvidence.normalized_result,
  );
  expect(cliExtracted.selection).toEqual(extractResult.selection);
  expect(cliExtracted.files.map((file) => file.sha256)).toEqual([
    publishedFile.sha256,
  ]);
});

it("keeps deep-provider analysis unavailable for the admitted uefi target", async () => {
  const root = await createTestTempDirectory("rea-uefi-deep-rejection-");
  const imagePath = join(root, "image.FIb");
  await writeFile(imagePath, buildFlashImage());
  const { call } = await fileMcp();
  const opened = await call("open_binary", { path: imagePath });
  expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
  const deep = await call("analyze_function", { procedure: "main" });
  expect(deep.isError).toBe(true);
  const rejection = parseMcpToolError(deep);
  expect(rejection.error).toMatchObject({
    code: "capability_unavailable",
    category: "unsupported_provider",
    details: {
      operation: "analyze_function",
      selection_reason: "target_unsupported",
      rejections: expect.arrayContaining([
        expect.objectContaining({
          code: expect.any(String),
          reason: expect.any(String),
        }),
      ]),
    },
  });
});

it("publishes distinct AMI NVAR link, attributes, GUID index and data digest", async () => {
  const root = await createTestTempDirectory("rea-nvar-record-");
  const path = join(root, "variables.fd");
  await writeFile(
    path,
    Buffer.from(
      "4e56415212001200008303536574757000424e5641520c00ffffff88aabb",
      "hex",
    ),
  );
  const { call } = await fileMcp();
  const response = await call("inspect_uefi_nvram", { path });
  const result = uefiResultSchemas.inspect_uefi_nvram.parse(
    parseEvidence(response.structuredContent).normalized_result,
  );
  expect(result.coverage).toBe("complete");
  expect(result.stores[0]?.variables).toMatchObject([
    {
      name: "Setup",
      offset: 0,
      next: 18,
      attributes: 0x83,
      guid_index: 3,
      data_offset: 17,
      data_length: 1,
      data_sha256: sha256(Buffer.from([0x42])),
    },
    {
      name: null,
      offset: 18,
      next: 0xffffff,
      attributes: 0x88,
      guid_index: null,
      data_offset: 28,
      data_length: 2,
      data_sha256: sha256(Buffer.from([0xaa, 0xbb])),
    },
  ]);
});

cliTest(
  "shares volume and file scan limits across MCP and CLI extraction",
  async ({ cli: command }) => {
    const root = await createTestTempDirectory("rea-uefi-scan-limit-");
    const path = join(root, "many-volumes.fd");
    const empty = buildFv({ files: [], blockSize: 128 }).buffer;
    const payload = Buffer.from("last firmware file");
    const last = buildFv({
      blockSize: 128,
      files: [
        buildFfsFile({
          guid: DRIVER_GUID,
          typeCode: 1,
          payload: Buffer.from("first firmware file"),
        }),
        buildFfsFile({
          guid: "12345678-1234-4321-aaaa-bbbbbbbbbbbb",
          typeCode: 1,
          payload,
        }),
      ],
    }).buffer;
    await writeFile(
      path,
      Buffer.concat([...Array<Buffer>(512).fill(empty), last]),
    );

    const { call } = await fileMcp();
    const observed = await call("inspect_uefi_firmware", {
      path,
      max_volumes: 513,
      max_files: 2,
      detail: "complete",
    });
    expect(observed.isError, JSON.stringify(observed.content)).not.toBe(true);
    const inspection = uefiResultSchemas.inspect_uefi_firmware.parse(
      parseEvidence(observed.structuredContent).normalized_result,
    );
    const volume = inspection.firmware_volumes.at(-1);
    expect(volume?.offset).toBe(empty.length * 512);
    const offset = volume?.ffs_files[1]?.offset;
    if (offset === undefined)
      throw new Error("Inspection omitted the second FFS file");
    const extractMcp = (maxFiles: number) =>
      call("extract_uefi_firmware", {
        path,
        output_directory: join(root, `mcp-out-${maxFiles}`),
        max_volumes: 513,
        max_files: maxFiles,
        target: { kind: "ffs-file", offset, source_stream: null },
        detail: "complete",
      });
    const extractCli = (maxFiles: number) =>
      command.run({
        arguments: [
          "extract-uefi-firmware",
          path,
          join(root, `cli-out-${maxFiles}`),
          "--file-offset",
          String(offset),
          "--source-stream",
          "flash",
          "--max-volumes",
          "513",
          "--max-files",
          String(maxFiles),
          "--json",
        ],
      });
    const refused = {
      code: "invalid_request",
      remediation: {
        action: expect.stringMatching(/inspect[-_]uefi[-_]firmware/u),
      },
      details: {
        issues: [
          {
            path: ["target"],
            reason: "invalid_value",
            message: `No mapped ffs-file at 0x${offset.toString(16)} in the selected stream.`,
          },
        ],
      },
    };
    expect(parseMcpToolError(await extractMcp(1)).error).toMatchObject(refused);
    const cliRefusal = await extractCli(1);
    expect(cliRefusal.exitCode).not.toBe(0);
    expect(cliRefusal.json).toMatchObject(refused);

    const extraction = await extractMcp(2);
    expect(extraction.isError, JSON.stringify(extraction.content)).not.toBe(
      true,
    );
    const cliExtraction = await extractCli(2);
    expect(cliExtraction.exitCode, cliExtraction.stderr).toBe(0);
    for (const evidence of [extraction.structuredContent, cliExtraction.json]) {
      const result = uefiResultSchemas.extract_uefi_firmware.parse(
        parseEvidence(evidence).normalized_result,
      );
      expect(result.selection).toMatchObject({
        offset,
        target_kind: "ffs-file",
      });
      expect(result.coverage).toBe("complete");
      expect(result.files).toMatchObject([{ sha256: sha256(payload) }]);
    }
  },
);

it("attributes an existing output directory to output_directory", async () => {
  const root = await createTestTempDirectory("rea-uefi-existing-output-");
  const imagePath = join(root, "flash.fd");
  await writeFile(imagePath, buildFlashImage());
  const existing = join(root, "existing");
  await mkdir(existing);
  const { call } = await fileMcp();

  const refused = await call("extract_uefi_firmware", {
    path: imagePath,
    output_directory: existing,
  });
  expect(parseMcpToolError(refused).error).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [
        {
          path: ["output_directory"],
          message: "Output root already exists",
        },
      ],
    },
  });
});
