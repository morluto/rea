import { abortXzDecodeOnPull } from "../../../src/deb/xzDecoder.fixture.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { afterEach, expect, it } from "vitest";

import { createDebPackageService } from "../../../src/composition/debPackage.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { debPackageSchema } from "../../../src/domain/deb/debPackage.js";
import {
  DEFAULT_CONTROL_TEXT,
  debPackageFixture,
  notArBytes,
  paxRecord,
} from "../../../src/deb/DebPackage.fixture.js";
import {
  compressXz,
  replaceXzBindingForTests,
} from "../../../src/deb/xzDecoder.js";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

afterEach(() => {
  replaceXzBindingForTests(undefined);
});

it("reports malformed Debian package bytes as a target failure", async () => {
  const root = await createTestTempDirectory("rea-deb-malformed-");
  const path = join(root, "malformed.deb");
  await writeFile(path, notArBytes());
  const result = await createDebPackageService().inspect({ path });
  if (result.ok) throw new Error("Expected malformed target failure");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    operation: "inspect_deb_package",
    path,
    failure: { kind: "malformed", format: "deb" },
  });
});

it("retains the inventory when the first control paragraph lacks package identity", async () => {
  const root = await createTestTempDirectory("rea-deb-identity-");
  const path = join(root, "hello.deb");
  const controlText =
    "Package: hello\nVersion: \t\nDepends: libc6\n\nVersion: 1\nArchitecture: all\n";
  await writeFile(path, debPackageFixture({ controlText }));
  const service = closedAfterTest(createDebPackageService());
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  const report = debPackageSchema.parse(result.value.normalized_result);
  expect(report.coverage.status).toBe("partial");
  expect(report.control).toMatchObject({
    package: "hello",
    version: null,
    architecture: null,
    relationships: { depends: [[{ name: "libc6" }]] },
  });
  expect(report.issues).toMatchObject([
    { kind: "malformed", member: "control.tar", field: "Version" },
    { kind: "malformed", member: "control.tar", field: "Architecture" },
  ]);
  expect(report.data_entries.length).toBeGreaterThan(0);
});

it.each(["not-a-field", "# comment"])(
  "does not fill package identity from a paragraph after a fieldless stanza (%s)",
  async (firstStanza) => {
    const root = await createTestTempDirectory("rea-deb-identity-");
    const path = join(root, "hello.deb");
    const controlText = `${firstStanza}\n\nPackage: hello\nVersion: 1\nArchitecture: all\n`;
    await writeFile(path, debPackageFixture({ controlText }));
    const service = closedAfterTest(createDebPackageService());
    const result = await service.inspect({ path });
    if (!result.ok) throw result.error;
    const report = debPackageSchema.parse(result.value.normalized_result);
    expect(report.coverage.status).toBe("partial");
    expect(report.control).toMatchObject({
      package: null,
      version: null,
      architecture: null,
    });
    expect(report.issues).toMatchObject(
      ["Package", "Version", "Architecture"].map((field) => ({
        kind: "malformed",
        member: "control.tar",
        field,
      })),
    );
    expect(report.data_entries.length).toBeGreaterThan(0);
  },
);

it.each(["", "abc", "-1", "2147483648", "9007199254740993"])(
  "keeps the package report when the version epoch is invalid (%j)",
  async (epoch) => {
    const root = await createTestTempDirectory("rea-deb-epoch-");
    const path = join(root, "hello.deb");
    const raw = `${epoch}:2.03-1`;
    const controlText = DEFAULT_CONTROL_TEXT.replace("1:2.03-1", raw);
    await writeFile(path, debPackageFixture({ controlText }));
    const service = createDebPackageService();
    try {
      const result = await service.inspect({ path });
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject({
        control: {
          package: "hello",
          version: { raw, epoch: null, upstream: "2.03", revision: "1" },
        },
        issues: [{ kind: "malformed", field: "Version" }],
        coverage: { status: "partial" },
      });
    } finally {
      await service.close();
    }
  },
);

it("returns typed resource failures", async () => {
  const root = await createTestTempDirectory("rea-deb-budget-");
  const path = join(root, "hello.deb");
  const bytes = debPackageFixture();
  await writeFile(path, bytes);
  const service = closedAfterTest(createDebPackageService());
  const tooSmall = await service.inspect({ path, max_file_bytes: 16 });
  if (tooSmall.ok) throw new Error("Expected resource budget failure");
  expect(tooSmall.error._tag).toBe("AnalysisResourceConstraintError");
  const fileSizeError = projectAnalysisError(tooSmall.error);
  expect(fileSizeError).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "max_file_bytes",
        effective_value: 16,
        required_value: bytes.length,
        minimum: 16,
        maximum: 536870912,
        default_value: 67108864,
        unit: "bytes",
      },
      refusal: { kind: "adjustable_budget" },
    },
    remediation: { action: expect.stringContaining("max_file_bytes") },
  });
  expect(fileSizeError.remediation?.action).not.toContain("--max-file-bytes");
  const retry = await service.inspect({ path, max_file_bytes: bytes.length });
  expect(retry.ok).toBe(true);
  const oversize = await service.inspect({ path, max_data_entries: 1 });
  if (oversize.ok) throw new Error("Expected data-entry budget failure");
  expect(oversize.error._tag).toBe("AnalysisResourceConstraintError");
  const entryError = projectAnalysisError(oversize.error);
  expect(entryError).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "max_data_entries",
        effective_value: 1,
        minimum: 1,
        maximum: 65536,
        default_value: 4096,
        unit: "count",
      },
      refusal: { kind: "adjustable_budget" },
    },
    remediation: { action: expect.stringContaining("max_data_entries") },
  });
  expect(entryError.remediation?.action).not.toContain("--max-data-entries");
});

it("reports the Debian package file ceiling without recommending an impossible retry", async () => {
  const root = await createTestTempDirectory("rea-deb-ceiling-");
  const path = join(root, "oversized.deb");
  await writeFile(path, "");
  await truncate(path, 536870913);
  const service = closedAfterTest(createDebPackageService());
  const result = await service.inspect({ path, max_file_bytes: 16 });
  if (result.ok) throw new Error("Expected a file-size refusal");
  const projected = projectAnalysisError(result.error);
  expect(projected.details).not.toHaveProperty("limit");
  expect(projected.details).toMatchObject({
    resource: "file-size",
    reported_limits: {
      boundary: "max_file_bytes",
      maximum: 16,
      required: "536870913",
    },
    refusal: { kind: "fixed_ceiling", limit: 536870912, unit: "bytes" },
  });
});

it("reports a fixed reader allowance as a limit with the partial report", async () => {
  const root = await createTestTempDirectory("rea-deb-allowance-");
  const path = join(root, "wide.deb");
  await writeFile(
    path,
    debPackageFixture({
      controlText: DEFAULT_CONTROL_TEXT.replace(
        /^Depends: .*$/mu,
        `Depends: ${Array(65_537).fill("a").join("|")}`,
      ),
    }),
  );
  const result = await createDebPackageService().inspect({ path });
  if (result.ok) throw new Error("Expected relationship allowance failure");
  expect(result.error._tag).toBe("AnalysisResourceConstraintError");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
  });
  expect(result.error).toMatchObject({
    reportedLimits: { boundary: "relationship_alternatives", maximum: 65_536 },
    recovery: {
      fixedAllowance: {
        name: "The control relationship alternatives allowance",
        kind: "parser",
        limit: 65_536,
      },
    },
    diagnostics: { partial: { ar: { format_version: "2.0" } } },
  });
});

it("reports typed cancellation and preserves partial control facts during XZ data decoding", async () => {
  const root = await createTestTempDirectory("rea-deb-xz-cancel-");
  const path = join(root, "hello-xz.deb");
  await writeFile(
    path,
    debPackageFixture({
      controlCompression: "gzip",
      dataCompression: "xz",
    }),
  );
  const controller = new AbortController();
  const reason = new Error("caller cancelled during xz data decoding");
  abortXzDecodeOnPull(controller, reason);

  const result = await createDebPackageService().inspect(
    { path },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected cancellation during XZ decoding");
  expect(result.error._tag).toBe("AnalysisCancelledError");
  expect(result.error.cause).toBe(reason);
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "cancelled",
  });
  expect(result.error.diagnostics).toMatchObject({
    partial: {
      ar: { format_version: "2.0" },
      control: {
        package: "hello",
        version: { raw: "1:2.03-1" },
      },
      coverage: { status: "partial" },
    },
  });
});

it("waits for an in-flight async XZ parse before close resolves", async () => {
  const root = await createTestTempDirectory("rea-deb-xz-close-");
  const path = join(root, "hello-xz.deb");
  const fixture = debPackageFixture({
    controlCompression: "gzip",
    dataCompression: "xz",
  });
  await writeFile(path, fixture);

  let enteredXzDecode!: () => void;
  const xzStarted = new Promise<void>((resolve) => {
    enteredXzDecode = resolve;
  });
  let finishXzDecode!: () => void;
  const xzGate = new Promise<void>((resolve) => {
    finishXzDecode = resolve;
  });

  replaceXzBindingForTests({
    status: "ready",
    api: {
      compressSync: (input) =>
        compressXz(typeof input === "string" ? Buffer.from(input) : input),
      decompressStream: () =>
        new ReadableStream<Buffer>({
          async pull(controller) {
            enteredXzDecode();
            await xzGate;
            controller.enqueue(Buffer.alloc(1024));
            controller.close();
          },
        }),
    },
  });

  const service = createDebPackageService();
  const inspectPromise = service.inspect({ path });
  let closePromise: Promise<void> | undefined;
  try {
    await awaitAcknowledgement(
      xzStarted,
      inspectPromise,
      "XZ data decode entry",
    );

    let closeResolved = false;
    closePromise = service.close().then(() => {
      closeResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(closeResolved).toBe(false);

    finishXzDecode();
    const [inspectResult] = await Promise.all([inspectPromise, closePromise]);
    expect(closeResolved).toBe(true);
    expect(inspectResult.ok).toBe(true);
  } finally {
    finishXzDecode();
    await Promise.allSettled([inspectPromise, closePromise ?? service.close()]);
  }
});

for (const type of ["x", "g"] as const) {
  it(`refuses a NUL-suffixed ${type} PAX size without losing file identity`, async () => {
    const root = await createTestTempDirectory("rea-deb-pax-size-");
    const path = join(root, "size.deb");
    const bytes = debPackageFixture({
      dataEntries: [
        { name: "pax", type, content: paxRecord("size", "3\0junk") },
        { name: "./actual", content: "abc" },
      ],
    });
    await writeFile(path, bytes);
    const service = createDebPackageService();
    try {
      const result = await service.inspect({ path });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected malformed PAX size");
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        failure: { kind: "malformed", format: "deb" },
      });
      expect(result.error.partialObservation).toEqual({
        kind: "file-snapshot-hash",
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      });
    } finally {
      await service.close();
    }
  });
}

it("restores fixed tar fields for a PAX deletion without changing later members", async () => {
  const root = await createTestTempDirectory("rea-deb-pax-local-delete-");
  const path = join(root, "local-delete.deb");
  const bytes = debPackageFixture({
    dataEntries: [
      {
        name: "global",
        type: "g",
        content: Buffer.concat([
          paxRecord("path", "./global"),
          paxRecord("linkpath", "global-target"),
          paxRecord("uname", "global-user"),
          paxRecord("gname", "global-group"),
        ]),
      },
      {
        name: "local",
        type: "x",
        content: Buffer.concat([
          paxRecord("path", "./discarded"),
          paxRecord("path", ""),
          paxRecord("uname", ""),
          paxRecord("gname", ""),
          paxRecord("linkpath", ""),
        ]),
      },
      {
        name: "./first",
        linkname: "first-target",
        uname: "first-user",
        gname: "first-group",
      },
      {
        name: "./second",
        linkname: "second-target",
        uname: "second-user",
        gname: "second-group",
      },
    ],
  });
  await writeFile(path, bytes);
  const service = createDebPackageService();
  try {
    const result = await service.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      data_entries: [
        {
          path: "first",
          link_target: "first-target",
          user: "first-user",
          group: "first-group",
        },
        {
          path: "global",
          link_target: "global-target",
          user: "global-user",
          group: "global-group",
        },
      ],
    });
  } finally {
    await service.close();
  }
});

it("frames regular-file payloads after a local PAX path deletion", async () => {
  const root = await createTestTempDirectory("rea-deb-pax-file-delete-");
  const path = join(root, "pax-files.deb");
  const files = [
    { name: "first", content: "a".repeat(513) },
    { name: "second", content: "next" },
  ];
  const md5sums = files
    .map(
      ({ name, content }) =>
        `${createHash("md5").update(content).digest("hex")}  ${name}\n`,
    )
    .join("");
  await writeFile(
    path,
    debPackageFixture({
      md5sums,
      dataEntries: [
        {
          name: "local",
          type: "x",
          content: Buffer.concat([
            paxRecord("path", "./discarded"),
            paxRecord("path", ""),
          ]),
        },
        ...files,
      ],
    }),
  );
  const service = createDebPackageService();
  try {
    const result = await service.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      data_entries: files.map(({ name, content }) => ({
        path: name,
        type: "file",
        size: content.length,
      })),
      md5sums_cross_check: {
        listed: 2,
        present: 2,
        missing_from_inventory: 0,
        missing_from_md5sums: 0,
      },
    });
  } finally {
    await service.close();
  }
});
