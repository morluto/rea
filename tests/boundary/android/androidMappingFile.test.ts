import { sha256 as digest } from "../../support/sha256.js";
import {
  open,
  stat,
  truncate,
  unlink,
  utimes,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { readAndroidMapping } from "../../../src/android/AndroidMappingFile.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../../../src/domain/providerAdapterError.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { resolveAndroidMappingLimits } from "../../../src/domain/android/androidMapping.js";
import { resolveProguardClass } from "../../../src/domain/android/proguardMapping.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const SOURCE = "# compiler: R8\nexample.Old -> a:\n    int value -> b\n";
const OPERATION = "inspect_android_class";
const FILE_BYTES = 67_108_864;
const INDEX_BYTES = 134_217_728;
const PROJECTION_BYTES = 8_388_608;
const mappingLimit = (
  field: string,
  effective_value: number,
  default_value: number,
  maximum: number,
) => ({
  control_kind: "parameter",
  parameter: `mapping_limits.${field}`,
  effective_value,
  unit: "bytes",
  minimum: 1,
  maximum,
  default_value,
  applies_at: "next_call",
});
const fixture = async (text = SOURCE) => {
  const root = await createTestTempDirectory("rea-android-mapping-file-");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const path = join(root, "mapping.txt");
  await writeFile(path, text);
  return { root, path, resources };
};

it("reuses parsed facts for re-read identical bytes while preserving each selected path", async () => {
  const { root, path, resources } = await fixture();
  const signal = new AbortController().signal;
  const first = await readAndroidMapping(path, OPERATION, resources, signal);
  if (!first.ok) throw first.error;
  expect(first.value.file).toEqual({
    path,
    sha256: digest(SOURCE),
    bytes: Buffer.byteLength(SOURCE),
  });

  const selected = join(root, "selected-相同 mapping.txt");
  await writeFile(selected, SOURCE);
  const moved = await readAndroidMapping(
    selected,
    OPERATION,
    resources,
    signal,
    { cached: first.value },
  );
  if (!moved.ok) throw moved.error;
  expect(moved.value.mapping).toBe(first.value.mapping);
  expect(moved.value.file).toEqual({ ...first.value.file, path: selected });
  expect(first.value.file.path).toBe(path);
  expect(resources.hasPending).toBe(false);
});

it("invalidates cached facts after a same-length rewrite with restored modification time", async () => {
  const { path, resources } = await fixture();
  const fixed = new Date("2024-01-01T00:00:00Z");
  await utimes(path, fixed, fixed);
  const before = await stat(path);
  const signal = new AbortController().signal;
  const first = await readAndroidMapping(path, OPERATION, resources, signal);
  if (!first.ok) throw first.error;
  const changed = SOURCE.replace("example.Old", "example.New");
  await writeFile(path, changed);
  await utimes(path, before.atime, before.mtime);
  const after = await stat(path);
  expect({
    dev: after.dev,
    ino: after.ino,
    size: after.size,
    mtime: after.mtimeMs,
  }).toEqual({
    dev: before.dev,
    ino: before.ino,
    size: before.size,
    mtime: before.mtimeMs,
  });
  const refreshed = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    signal,
    { cached: first.value },
  );
  if (!refreshed.ok) throw refreshed.error;
  expect(refreshed.value.mapping).not.toBe(first.value.mapping);
  expect(refreshed.value.file.sha256).toBe(digest(changed));
  expect(refreshed.value.file.sha256).not.toBe(first.value.file.sha256);
  expect(resolveProguardClass(refreshed.value.mapping, "a")).toMatchObject({
    status: "mapped",
    mapped: { name: "example.New" },
  });
  expect(resolveProguardClass(first.value.mapping, "a")).toMatchObject({
    status: "mapped",
    mapped: { name: "example.Old" },
  });
  expect(resources.hasPending).toBe(false);
});

it("rejects a deleted selected file even when parsed mapping facts are cached", async () => {
  const { path, resources } = await fixture();
  const signal = new AbortController().signal;
  const first = await readAndroidMapping(path, OPERATION, resources, signal);
  if (!first.ok) throw first.error;
  await unlink(path);
  const deleted = await readAndroidMapping(path, OPERATION, resources, signal, {
    cached: first.value,
  });
  if (deleted.ok)
    throw new Error("A deleted mapping must not be served from cache");
  expect(deleted.error).toBeInstanceOf(AnalysisInputError);
  expect(deleted.error).toMatchObject({
    issues: [{ path: ["mapping_path"], reason: "invalid_value" }],
    cleanupIncomplete: false,
  });
  expect(projectAnalysisError(deleted.error).code).toBe("invalid_request");
  expect(resources.hasPending).toBe(false);
});

it("preserves the caller cancellation cause instead of returning a cached mapping", async () => {
  const { path, resources } = await fixture();
  const first = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
  );
  if (!first.ok) throw first.error;
  const controller = new AbortController();
  const reason = {
    caller: "mapping-read-cancellation",
    publicDetail: "keep this exact cause",
  };
  controller.abort(reason);
  const cancelled = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    controller.signal,
    { cached: first.value },
  );
  if (cancelled.ok)
    throw new Error("Cancellation must win over parsed-cache reuse");
  expect(cancelled.error).toBeInstanceOf(AnalysisCancelledError);
  expect(cancelled.error.cause).toBe(reason);
  expect(cancelled.error.cleanupIncomplete).toBe(false);
  const retried = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
    { cached: first.value },
  );
  if (!retried.ok) throw retried.error;
  expect(retried.value.mapping).toBe(first.value.mapping);
  expect(resources.hasPending).toBe(false);
});

it.each([false, true])(
  "preserves physical mapping read failure and late cancellation (close fails: %s)",
  async (closeFails) => {
    const { path, resources } = await fixture();
    const controller = new AbortController();
    const reason = { caller: "saved late cancellation" };
    const physical = Object.assign(new Error("mapping read failed"), {
      code: "EIO",
    });
    const closeFailure = new Error("mapping descriptor close failed");
    let allowClose = !closeFails;
    let file: FileHandle | undefined;
    const actual =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await actual.open(...args);
      file = handle;
      vi.spyOn(handle, "read").mockRejectedValue(physical);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        controller.abort(reason);
        if (!allowClose) throw closeFailure;
        await close();
      });
      return handle;
    });
    try {
      const result = await readAndroidMapping(
        path,
        OPERATION,
        resources,
        controller.signal,
      );
      if (result.ok) throw new Error("Expected the physical mapping failure");
      const primary = result.error.cleanupPrimary ?? result.error;
      expect(primary).toBeInstanceOf(ProviderAdapterError);
      expect(primary.cause).toBe(physical);
      expect(primary.secondaryFailures).toHaveLength(1);
      expect(primary.secondaryFailures[0]).toBeInstanceOf(
        AnalysisCancelledError,
      );
      expect(primary.secondaryFailures[0]?.cause).toBe(reason);
      expect(result.error.cleanupIncomplete).toBe(closeFails);
      expect(resources.cleanupResources).toEqual(closeFails ? [path] : []);
      if (closeFails) expect(file?.fd).toBeGreaterThanOrEqual(0);
      allowClose = true;
      await resources.retryCleanup();
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(file?.fd).toBe(-1);
    } finally {
      allowClose = true;
      await resources.close();
    }
  },
);

it("refuses an oversized mapping file and names the file limit with the measured size", async () => {
  const { path, resources } = await fixture();
  await truncate(path, FILE_BYTES + 1);
  const result = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
  );
  if (result.ok) throw new Error("Oversized mapping file must be refused");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "file-size",
    retryable: false,
    reportedLimits: { maximum_bytes: FILE_BYTES },
    limit: {
      ...mappingLimit("file_bytes", FILE_BYTES, FILE_BYTES, 268_435_456),
      required_value: FILE_BYTES + 1,
    },
    cleanupIncomplete: false,
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "file-size",
      reported_limits: { maximum_bytes: FILE_BYTES },
      limit: {
        ...mappingLimit("file_bytes", FILE_BYTES, FILE_BYTES, 268_435_456),
        required_value: FILE_BYTES + 1,
      },
    },
  });
  expect(resources.hasPending).toBe(false);
});

it("refuses mapping index expansion and names the index limit", async () => {
  const text = `${SOURCE}# {"id":"pad","value":"${"x".repeat(5 * 1024 * 1024)}"}\n`;
  const { path, resources } = await fixture(text);
  const result = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
  );
  if (result.ok) throw new Error("Mapping index expansion must be refused");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "memory",
    retryable: false,
    reportedLimits: {
      limit_bytes: INDEX_BYTES,
      line: 4,
    },
    limit: mappingLimit("index_bytes", INDEX_BYTES, INDEX_BYTES, 1_073_741_824),
    cause: {
      failure: {
        kind: "limit",
        format: "proguard-mapping",
        limit: {
          name: "index",
          maximum: INDEX_BYTES,
        },
      },
    },
    diagnostics: { mapping_path: path, mapping_sha256: digest(text) },
    cleanupIncomplete: false,
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "memory",
      reported_limits: {
        limit_bytes: INDEX_BYTES,
        line: 4,
      },
      limit: mappingLimit(
        "index_bytes",
        INDEX_BYTES,
        INDEX_BYTES,
        1_073_741_824,
      ),
    },
  });
  expect(resources.hasPending).toBe(false);
});

it("refuses expanded shared-name claims from a small mapping with auditable nonretryable capacity facts", async () => {
  const owner = `example.${"X".repeat(1024 * 1024)}`;
  const text = [
    `${owner} -> a:`,
    ...Array.from(
      { length: 8 },
      (_, index) => `    int field${index} -> f${index}`,
    ),
  ].join("\n");
  expect(Buffer.byteLength(text)).toBeLessThan(1100 * 1024);
  const { path, resources } = await fixture(text);
  const result = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
  );
  if (result.ok)
    throw new Error("Shared-name projection expansion must be refused");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error).toMatchObject({
    resource: "transport",
    retryable: false,
    reportedLimits: {
      limit_bytes: PROJECTION_BYTES,
      line: 8,
    },
    limit: mappingLimit(
      "projection_bytes",
      PROJECTION_BYTES,
      PROJECTION_BYTES,
      67_108_864,
    ),
    cause: {
      failure: {
        kind: "limit",
        format: "proguard-mapping",
        limit: {
          name: "projection",
          maximum: PROJECTION_BYTES,
        },
      },
    },
    diagnostics: { mapping_path: path, mapping_sha256: digest(text) },
    cleanupIncomplete: false,
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "transport",
      reported_limits: {
        limit_bytes: PROJECTION_BYTES,
        line: 8,
      },
      limit: mappingLimit(
        "projection_bytes",
        PROJECTION_BYTES,
        PROJECTION_BYTES,
        67_108_864,
      ),
      diagnostics: { mapping_path: path, mapping_sha256: digest(text) },
    },
  });
  expect(resources.hasPending).toBe(false);
});

it("keeps the measured mapping size without a retry at the file maximum", async () => {
  const { path, resources } = await fixture();
  const maximum = 256 * 1024 * 1024;
  await truncate(path, maximum + 1);
  const result = await readAndroidMapping(
    path,
    OPERATION,
    resources,
    new AbortController().signal,
    {
      limits: resolveAndroidMappingLimits({ file_bytes: maximum }),
    },
  );
  if (result.ok)
    throw new Error("Expected the file ceiling to reject the mapping");
  const projected = projectAnalysisError(result.error);
  expect(projected.details).not.toHaveProperty("limit");
  expect(projected.details).toMatchObject({
    reported_limits: {
      maximum_bytes: maximum,
      observed_file_bytes: maximum + 1,
    },
    refusal: { kind: "fixed_ceiling", limit: maximum, unit: "bytes" },
  });
  expect(resources.hasPending).toBe(false);
});

it("admits a mapping refused by a smaller selection and rebuilds cached facts when parse limits change", async () => {
  const { path, resources } = await fixture();
  const read = (
    selected: Parameters<typeof resolveAndroidMappingLimits>[0],
    cached?: Parameters<typeof readAndroidMapping>[4],
  ) =>
    readAndroidMapping(
      path,
      OPERATION,
      resources,
      new AbortController().signal,
      {
        ...cached,
        limits: resolveAndroidMappingLimits(selected),
      },
    );
  const size = Buffer.byteLength(SOURCE);
  expect(await read({ file_bytes: size - 1 })).toMatchObject({
    ok: false,
    error: {
      limit: {
        parameter: "mapping_limits.file_bytes",
        effective_value: size - 1,
        required_value: size,
      },
    },
  });
  for (const field of ["index_bytes", "projection_bytes"] as const)
    expect(await read({ [field]: 64 })).toMatchObject({
      ok: false,
      error: {
        limit: {
          parameter: `mapping_limits.${field}`,
          effective_value: 64,
        },
      },
    });

  const first = await read({ file_bytes: size });
  if (!first.ok) throw first.error;
  const cached = { cached: first.value };
  const sameParse = await read({ file_bytes: size + 1 }, cached);
  if (!sameParse.ok) throw sameParse.error;
  expect(sameParse.value.mapping).toBe(first.value.mapping);
  for (const field of ["index_bytes", "projection_bytes"] as const) {
    const reparsed = await read({ [field]: 1024 * 1024 }, cached);
    if (!reparsed.ok) throw reparsed.error;
    expect(reparsed.value.mapping).not.toBe(first.value.mapping);
    expect(reparsed.value.mapping.records).toEqual(first.value.mapping.records);
    expect(await read({ [field]: 64 }, cached)).toMatchObject({
      ok: false,
      error: { limit: { parameter: `mapping_limits.${field}` } },
    });
  }
  expect(resources.hasPending).toBe(false);
});
