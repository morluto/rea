import { projectCliAnalysisResult } from "../../../src/cli/projectCliAnalysisResult.js";
import { mkdir, open, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPackage } from "@electron/asar";
import { afterEach, expect, it, vi } from "vitest";

import {
  translateArtifactFailure,
  admitAsarHeader,
  asarHeaderAdmissionRecovery,
} from "../../../src/resources/index.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { parseEnvironment } from "../../../src/config/environment.js";
import { createDirectAnalysis } from "../../../src/composition/directAnalysis.js";
import {
  DEFAULT_ASAR_HEADER_ADMISSION,
  parseAsarHeaderAdmission,
  type AsarHeaderAdmission,
} from "../../../src/config/asarHeaderAdmission.js";
import {
  MAXIMUM_ASAR_MAX_HEADER_BYTES,
  DEFAULT_ASAR_MAX_HEADER_BYTES,
} from "../../../src/domain/analysisResourceLimits.js";
import { ArtifactOperationError } from "../../../src/domain/artifactOperationError.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptApplication } from "../../support/javascriptApplicationScope.js";

const createFixture = async () => {
  const root = await createTestTempDirectory("rea-asar-header-admission-");
  const source = join(root, "source");
  const archive = join(root, "fixture.asar");
  await mkdir(source);
  await writeFile(join(source, "main.js"), "export const answer = 42;\n");
  await createPackage(source, archive);
  return { archive, original: await readFile(archive) };
};

const admit = async (path: string, admission?: AsarHeaderAdmission) => {
  const handle = await open(path, "r");
  const read = vi.spyOn(handle, "read");
  try {
    return await admitAsarHeader(handle, undefined, admission);
  } finally {
    const calls = [...read.mock.calls];
    read.mockRestore();
    await handle.close();
    for (const call of calls) {
      const [, , length, position] = call as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      expect(position + length).toBeLessThanOrEqual(16);
    }
  }
};

it("admits a real serialized header only when its complete extent exists", async () => {
  const { archive, original } = await createFixture();
  const headerBytes = original.readUInt32LE(4);
  const jsonBytes = original.readUInt32LE(12);
  const headerEnd = 8 + headerBytes;
  await expect(admit(archive)).resolves.toEqual({
    archiveBytes: original.length,
    headerBytes,
    jsonBytes,
  });
  expect((await readFile(archive)).equals(original)).toBe(true);
  for (const length of [0, 15, 16, headerEnd - 1]) {
    await writeFile(archive, original.subarray(0, length));
    await expect(
      admit(archive),
      `truncated at byte ${length}`,
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "asar",
        offset: length < 16 ? 0 : 8,
        extent:
          length < 16
            ? { availableBytes: length, requiredBytes: 16 }
            : { availableBytes: length - 8, requiredBytes: headerBytes },
      },
    });
  }
  await writeFile(archive, original.subarray(0, headerEnd));
  await expect(admit(archive)).resolves.toEqual({
    archiveBytes: headerEnd,
    headerBytes,
    jsonBytes,
  });
});

it("rejects contradictory and unsigned-boundary extents before decoding", async () => {
  const { archive, original } = await createFixture();
  const mutations = [
    { offset: 0, values: [0, 1, 3, 5, 0xffffffff] },
    { offset: 4, values: [0, 4, 7, original.length, 0x80000000, 0xffffffff] },
    { offset: 8, values: [0, 1, original.readUInt32LE(8) + 4, 0xffffffff] },
    { offset: 12, values: [original.readUInt32LE(8), 0x80000000, 0xffffffff] },
  ];
  for (const { offset, values } of mutations) {
    for (const value of values) {
      const bytes = Buffer.from(original);
      bytes.writeUInt32LE(value, offset);
      await writeFile(archive, bytes);
      await expect(
        admit(archive),
        `uint32 at ${offset} = ${value}`,
      ).rejects.toMatchObject({
        reason: "malformed",
      });
    }
  }
});

const writeSparseHeaderArchive = async (
  archive: string,
  headerBytes: number,
): Promise<void> => {
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBytes, 4);
  prefix.writeUInt32LE(headerBytes - 4, 8);
  prefix.writeUInt32LE(2, 12);
  await writeFile(archive, Buffer.concat([prefix, Buffer.from("{}")]));
  await truncate(archive, headerBytes + 8);
};

it("checks the exact default and selected header limits before reading JSON", async () => {
  const root = await createTestTempDirectory("rea-asar-header-budget-");
  const archive = join(root, "budget.asar");
  const raised = DEFAULT_ASAR_MAX_HEADER_BYTES + 4;
  const expected = (headerBytes: number) => ({
    archiveBytes: headerBytes + 8,
    headerBytes,
    jsonBytes: 2,
  });
  await writeSparseHeaderArchive(archive, DEFAULT_ASAR_MAX_HEADER_BYTES);
  await expect(admit(archive)).resolves.toEqual(
    expected(DEFAULT_ASAR_MAX_HEADER_BYTES),
  );
  await writeSparseHeaderArchive(archive, raised);
  await expect(admit(archive)).rejects.toMatchObject({
    reason: "limit",
    admission: {
      kind: "asar-header",
      maximumBytes: DEFAULT_ASAR_MAX_HEADER_BYTES,
      requiredBytes: raised,
      source: "default",
    },
  });
  await expect(
    admit(archive, { maximumBytes: raised - 1, source: "setting" }),
  ).rejects.toMatchObject({
    reason: "limit",
    admission: {
      maximumBytes: raised - 1,
      requiredBytes: raised,
      source: "setting",
    },
  });
  await expect(
    admit(archive, { maximumBytes: raised, source: "setting" }),
  ).resolves.toEqual(expected(raised));
});

it("reports an ASAR header cut inside its declared extent as truncated through inventory", async () => {
  const { archive, original } = await createFixture();
  const headerEnd = 8 + original.readUInt32LE(4);
  for (const length of [headerEnd - 1, headerEnd - 8]) {
    await writeFile(archive, original.subarray(0, length));
    await expect(
      inventoryArtifact(archive),
      `header cut at byte ${length}`,
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "asar" },
    });
  }
  await writeSparseHeaderArchive(archive, DEFAULT_ASAR_MAX_HEADER_BYTES + 4);
  await truncate(archive, 18);
  await expect(inventoryArtifact(archive)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: { kind: "truncated", format: "asar" },
  });
});

it("names the default header admission budget and its setting when source selection cannot bypass it", async () => {
  const recovery = asarHeaderAdmissionRecovery(DEFAULT_ASAR_HEADER_ADMISSION);
  const requiredHeaderBytes = DEFAULT_ASAR_MAX_HEADER_BYTES + 4;
  const root = await createTestTempDirectory("rea-asar-header-recovery-");
  const archive = join(root, "app.asar");
  await writeSparseHeaderArchive(archive, requiredHeaderBytes);
  let inventoryFailure: unknown;
  try {
    await inventoryArtifact(archive);
  } catch (cause: unknown) {
    inventoryFailure = cause;
  }
  expect(inventoryFailure).toBeInstanceOf(ArtifactReaderFailure);
  if (!(inventoryFailure instanceof ArtifactReaderFailure))
    throw new Error("inventory failure was not an artifact reader failure");
  expect(inventoryFailure.cleanup).toBeUndefined();
  const wrapped = ArtifactReaderFailure.withCleanup(inventoryFailure, {
    reason: "close failed",
    resources: ["header"],
  });
  expect(wrapped.message).toBe(recovery);
  expect(wrapped.admission).toEqual(inventoryFailure.admission);
  const inventory = projectAnalysisError(
    translateArtifactFailure(
      "inventory_artifact",
      "/selected/artifact",
      inventoryFailure,
    ),
  );
  expect(inventory).toMatchObject({
    code: "partial",
    message: recovery,
    remediation: {
      action: expect.stringContaining(
        "Raise asar.max_header_bytes with update_analysis_settings",
      ),
    },
    details: {
      reason: "limit",
      truncated: true,
      detail: recovery,
      admission: "asar-header",
      maximum_header_bytes: DEFAULT_ASAR_MAX_HEADER_BYTES,
      maximum_header_bytes_source: "default",
      setting: "REA_ASAR_MAX_HEADER_BYTES",
      limit: {
        setting: "asar.max_header_bytes",
        effective_value: DEFAULT_ASAR_MAX_HEADER_BYTES,
        required_value: requiredHeaderBytes,
        unit: "bytes",
        minimum: 1,
        maximum: MAXIMUM_ASAR_MAX_HEADER_BYTES,
        source: "default",
        applies_at: "next_operation",
        agent_editable: true,
        scope: "rea-runtime",
        update_mode: "runtime",
        pending_restart: false,
      },
    },
  });
  expect(
    projectAnalysisError(
      translateArtifactFailure(
        "inspect_artifact",
        "/selected/artifact",
        wrapped,
      ),
    ).message,
  ).toBe(recovery);

  const selected = await analyzeJavaScriptApplication({
    input_path: archive,
    source_paths: ["package.json"],
    max_heap_mb: 2048,
  });
  const unselected = await analyzeJavaScriptApplication({
    input_path: archive,
  });
  if (selected.ok || unselected.ok)
    throw new Error("ASAR header admission succeeded");
  expect(projectAnalysisError(selected.error).message).toBe(recovery);
  expect(projectAnalysisError(unselected.error).message).toBe(recovery);
  expect(inventory.remediation.action).toContain(
    `at least ${requiredHeaderBytes} bytes; range 1..${MAXIMUM_ASAR_MAX_HEADER_BYTES} bytes`,
  );
  for (const failure of [selected.error, unselected.error]) {
    const projected = projectAnalysisError(failure);
    expect(projected.details?.limit).toEqual(inventory.details?.limit);
    expect(projected.remediation.action).toContain(
      "Raise asar.max_header_bytes with update_analysis_settings",
    );
    expect(projected.remediation.action).toContain(
      `at least ${requiredHeaderBytes} bytes; range 1..${MAXIMUM_ASAR_MAX_HEADER_BYTES} bytes`,
    );
  }
});

it("keeps unrelated artifact limit recovery distinct from header admission", () => {
  expect(
    projectAnalysisError(
      new ArtifactOperationError(
        "inventory_artifact",
        "limit",
        undefined,
        "Directory traversal reached its examined-entry budget",
      ),
    ).message,
  ).toBe("Directory traversal reached its examined-entry budget");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it("applies the caller-selected environment, not the ambient one, to inventory and JavaScript analysis", async () => {
  const { archive, original } = await createFixture();
  const headerBytes = original.readUInt32LE(4);
  const lowered = { REA_ASAR_MAX_HEADER_BYTES: String(headerBytes - 1) };
  const recovery = asarHeaderAdmissionRecovery({
    maximumBytes: headerBytes - 1,
    source: "setting",
  });
  vi.stubEnv("REA_ASAR_MAX_HEADER_BYTES", "1");
  for (const operation of ["inventory_artifact", "inspect_artifact"] as const) {
    await expect(
      createDirectAnalysis(lowered)
        .runProviderAnalysis(archive, operation, {})
        .then(projectCliAnalysisResult),
    ).resolves.toMatchObject({
      code: "partial",
      message: recovery,
      details: {
        maximum_header_bytes: headerBytes - 1,
        maximum_header_bytes_source: "setting",
        setting: "REA_ASAR_MAX_HEADER_BYTES",
      },
    });
    await expect(
      createDirectAnalysis({})
        .runProviderAnalysis(archive, operation, {})
        .then(projectCliAnalysisResult),
    ).resolves.toMatchObject({ operation });
  }
  const refused = await analyzeJavaScriptApplication(
    { input_path: archive },
    { environment: lowered },
  );
  if (refused.ok) throw new Error("Lowered ASAR header admission succeeded");
  expect(projectAnalysisError(refused.error).message).toBe(recovery);
  const admitted = await analyzeJavaScriptApplication(
    { input_path: archive },
    { environment: { REA_ASAR_MAX_HEADER_BYTES: String(headerBytes) } },
  );
  expect(admitted.ok).toBe(true);
  expect((await analyzeJavaScriptApplication({ input_path: archive })).ok).toBe(
    true,
  );
});

it("refuses invalid settings at startup validation and at each owner", async () => {
  expect(parseAsarHeaderAdmission(undefined)).toEqual({
    ok: true,
    value: DEFAULT_ASAR_HEADER_ADMISSION,
  });
  expect(
    parseAsarHeaderAdmission(String(MAXIMUM_ASAR_MAX_HEADER_BYTES)),
  ).toEqual({
    ok: true,
    value: { maximumBytes: MAXIMUM_ASAR_MAX_HEADER_BYTES, source: "setting" },
  });
  for (const value of [
    "",
    "0",
    "-1",
    "016777216",
    "16MiB",
    "1e6",
    " 16777216",
    String(MAXIMUM_ASAR_MAX_HEADER_BYTES + 1),
  ]) {
    const parsed = parseAsarHeaderAdmission(value);
    if (parsed.ok) throw new Error(`Accepted ${JSON.stringify(value)}`);
    expect(parsed.error.message).toContain("REA_ASAR_MAX_HEADER_BYTES");
    expect(parsed.error.message).toMatch(/positive decimal integer/i);
    expect(parsed.error.message).toContain("268435456 bytes");
    expect(parsed.error.message).toContain("16777216 bytes");
    expect(parsed.error.settings).toEqual([
      {
        setting: "REA_ASAR_MAX_HEADER_BYTES",
        constraint: parsed.error.message,
      },
    ]);
    const startup = parseEnvironment({ REA_ASAR_MAX_HEADER_BYTES: value });
    if (!startup.ok)
      throw new Error(
        `Startup rejected a runtime seed ${JSON.stringify(value)}`,
      );
  }

  const { archive } = await createFixture();
  const invalid = { REA_ASAR_MAX_HEADER_BYTES: "0" };
  await expect(
    createDirectAnalysis(invalid)
      .runProviderAnalysis(archive, "inventory_artifact", {})
      .then(projectCliAnalysisResult),
  ).resolves.toMatchObject({ code: "configuration_invalid" });
  const analyzed = await analyzeJavaScriptApplication(
    { input_path: archive },
    { environment: invalid },
  );
  if (analyzed.ok) throw new Error("Invalid setting was ignored");
  expect(projectAnalysisError(analyzed.error)).toMatchObject({
    code: "configuration_invalid",
  });
});
