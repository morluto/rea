import { createDeferred } from "../../tests/fixtures/deferred.js";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { appendFile, truncate } from "node:fs/promises";

import { prefetchMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import { WindowsPrefetchArtifactReader } from "./WindowsPrefetchArtifactReader.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { translateArtifactFailure } from "../resources/ArtifactOperationFailure.js";
import { ArtifactFileSource } from "../resources/ArtifactFileSource.js";
import { assertArtifactReadActive } from "../resources/ArtifactFileOperation.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { PREFETCH_HEADER_READ_BYTES } from "../domain/windows/prefetchFormat.js";
import { prefetchFixture, writePrefetch } from "./windows/Prefetch.fixture.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { recognizeFullBuffer } from "../../tests/fixtures/artifactFormatRecognition.js";

const PARSED_VERSIONS = ["17", "23", "26"] as const;

const readerFor = async (
  bytes: Buffer,
): Promise<WindowsPrefetchArtifactReader> =>
  new WindowsPrefetchArtifactReader(
    await writePrefetch("GOOGLE.EXE-1.pf", bytes),
  );

const inventory = async (
  reader: WindowsPrefetchArtifactReader,
): Promise<string[]> => {
  const limitations: string[] = [];
  for await (const _entry of reader.entries(undefined, {
    onCoverage: (coverage) => {
      limitations.push(...coverage.limitations);
    },
  }))
    continue;
  return limitations;
};

it.each(PARSED_VERSIONS)(
  "reports the v%s header without enumerating members",
  async (version) => {
    const reader = closedAfterTest(
      await readerFor(prefetchFixture({ version })),
    );
    expect((await inventory(reader)).length).toBeGreaterThan(0);
    expect(reader.formatMetadata()).toMatchObject({
      kind: "windows-prefetch",
      version,
      file_bytes: prefetchFixture({ version }).length,
      executable_name: "GOOGLE.EXE",
      executable_path_hash: "1a2b3c4d",
    });
  },
);

it("reports the v23 run count and last-run presence as declared", async () => {
  const reader = closedAfterTest(
    await readerFor(prefetchFixture({ version: "23", runCount: 12 })),
  );
  await inventory(reader);
  expect(reader.formatMetadata()).toMatchObject({
    run_count: 12,
    run_time_slots: 1,
  });
});

it("reports the v17 run count from its own offset", async () => {
  const bytes = prefetchFixture({ version: "17", runCount: 7 });
  bytes.writeUInt32LE(99, 0x98);
  const reader = closedAfterTest(await readerFor(bytes));
  await inventory(reader);
  expect(reader.formatMetadata()).toMatchObject({
    run_count: 7,
    run_time_slots: 1,
  });
});

it("reports the v26 run count after its eight last-run slots", async () => {
  const bytes = prefetchFixture({ version: "26", runCount: 12 });
  bytes.writeUInt32LE(99, 0x90);
  bytes.writeUInt32LE(99, 0x98);
  const reader = closedAfterTest(await readerFor(bytes));
  await inventory(reader);
  expect(reader.formatMetadata()).toMatchObject({
    version: "26",
    run_count: 12,
    run_time_slots: 8,
  });
});

it.each([
  [0x87, null],
  [0x88, 1],
  [0x9c, 3],
  [0xbf, 7],
  [0xc0, 8],
  [0xd3, 8],
] as const)(
  "counts only the whole last-run slots in a v26 capture of %i bytes",
  async (length, slots) => {
    const reader = closedAfterTest(
      await readerFor(prefetchFixture({ version: "26" }).subarray(0, length)),
    );
    const limitations = await inventory(reader);
    expect(reader.formatMetadata()).toMatchObject({
      run_count: null,
      run_time_slots: slots,
    });
    expect(
      limitations.filter((limitation) =>
        limitation.includes(`${String(slots)} of 8 slots`),
      ),
    ).toHaveLength(slots === null || slots === 8 ? 0 : 1);
  },
);

it("names the undecoded fields in its one limitation", async () => {
  const reader = closedAfterTest(
    await readerFor(prefetchFixture({ version: "23" })),
  );
  expect((await inventory(reader)).join(" ")).toContain("not decoded");
});

it.each([
  ["v30", prefetchFixture({ version: "30" }), "version"],
  [
    "MAM",
    prefetchFixture({ version: "23", compressed: true }).subarray(0, 8),
    "mam_header",
  ],
] as const)(
  "preserves the unsupported %s target in the public refusal",
  async (detail, bytes, field) => {
    const path = await writePrefetch("program.pf", bytes);
    const result = scanCanonicalArtifactInventory(path).catch(
      (cause: unknown) => {
        expect(cause).toMatchObject({
          message: expect.stringContaining(detail),
        });
        throw projectAnalysisError(
          translateArtifactFailure("inspect_artifact", path, cause),
        );
      },
    );
    await expect(result).rejects.toMatchObject({
      code: "unsupported_target",
      details: {
        path,
        failure_kind: "unsupported",
        field,
        offset: 0,
        format: "windows-prefetch",
      },
    });
  },
);

it("reads only the header and retains the size of a padded capture", async () => {
  const fixture = prefetchFixture({ version: "23" });
  const path = await writePrefetch("large.pf", fixture);
  const fileBytes = 64 * 1024 * 1024 + 1;
  await truncate(path, fileBytes);
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new WindowsPrefetchArtifactReader(path, admitted);
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    await expect(inventory(reader)).resolves.toContain(
      `The header declares ${String(fixture.length)} bytes but the file holds ${String(fileBytes)}.`,
    );
    expect(prefetchMetadataSchema.parse(reader.formatMetadata())).toMatchObject(
      {
        file_bytes: fileBytes,
        declared_file_bytes: fixture.length,
        run_count: 7,
      },
    );
    expect(reads).toHaveBeenCalledWith(
      expect.any(Buffer),
      0,
      PREFETCH_HEADER_READ_BYTES,
      0,
    );
    for (const call of reads.mock.calls) {
      const [, , length, position] = call as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      expect(position + length).toBeLessThanOrEqual(PREFETCH_HEADER_READ_BYTES);
    }
  } finally {
    try {
      await reader.close();
    } finally {
      reads.mockRestore();
      await admitted.handle.close();
    }
  }
});

it("calls a truncated newer-generation capture truncated, not unsupported", async () => {
  const reader = closedAfterTest(
    await readerFor(prefetchFixture({ version: "30" }).subarray(0, 60)),
  );
  await expect(inventory(reader)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: { field: "common_header", offset: 0 },
    message: expect.stringContaining(
      "ends inside the Prefetch header",
    ) as unknown,
  });
});

it("rejects an executable name that is not well-formed UTF-16", async () => {
  const reader = closedAfterTest(
    await readerFor(
      prefetchFixture({ version: "23", name: "\uDC00GOOGLE.EXE" }),
    ),
  );
  await expect(inventory(reader)).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { field: "executable_name", offset: 16 },
    message: expect.stringContaining("ill-formed UTF-16") as unknown,
  });
  expect(reader.formatMetadata()).toBeUndefined();
});

it("keeps a leading U+FEFF in a recorded executable name", async () => {
  const reader = closedAfterTest(
    await readerFor(prefetchFixture({ version: "23", name: "﻿GOOGLE.EXE" })),
  );
  await inventory(reader);
  expect(reader.formatMetadata()).toMatchObject({
    executable_name: "﻿GOOGLE.EXE",
  });
});

it("recognizes a checksum-bearing MAM header as the same container", async () => {
  const reader = closedAfterTest(
    await readerFor(
      prefetchFixture({
        version: "23",
        compressed: true,
        checksum: true,
      }).subarray(0, 12),
    ),
  );
  await expect(inventory(reader)).rejects.toMatchObject({
    reason: "unsupported",
    parseFailure: { field: "mam_header", offset: 0 },
    message: expect.stringContaining("MAM") as unknown,
  });
});

it("calls a file that ends inside the MAM header truncated, not unsupported", async () => {
  const reader = closedAfterTest(
    await readerFor(
      prefetchFixture({ version: "23", compressed: true }).subarray(0, 5),
    ),
  );
  await expect(inventory(reader)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: { field: "mam_header", offset: 0 },
    message: expect.stringContaining("MAM container header") as unknown,
  });
  expect(reader.formatMetadata()).toBeUndefined();
});

it("claims a MAM magic-only capture as Prefetch and resolves the file as Prefetch", async () => {
  const bytes = Buffer.from("MAM", "latin1");
  expect(recognizeFullBuffer(bytes)).toMatchObject({
    state: "recognized",
    format: "windows-prefetch",
  });
  const path = await writePrefetch("MAM-magic-only.pf", bytes);
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "windows-prefetch" },
  });
});

it("keeps a MAM prefix with another version byte outside Prefetch", () => {
  const bytes = Buffer.from([0x4d, 0x41, 0x4d, 0x00]);
  expect(recognizeFullBuffer(bytes)).not.toMatchObject({
    state: "recognized",
    format: "windows-prefetch",
  });
});

it("does not read a MAM prefix without the container version byte as Prefetch", async () => {
  const bytes = prefetchFixture({ version: "23", compressed: true });
  bytes[3] = 0;
  const snapshot = await scanCanonicalArtifactInventory(
    await writePrefetch("MAM-prefixed.bin", bytes),
  );
  expect(snapshot.manifest.root_format).not.toBe("windows-prefetch");
});

it("calls a checksum-bearing capture ending inside the MAM header truncated", async () => {
  const reader = closedAfterTest(
    await readerFor(
      prefetchFixture({
        version: "23",
        compressed: true,
        checksum: true,
      }).subarray(0, 10),
    ),
  );
  await expect(inventory(reader)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: { field: "mam_header", offset: 0 },
    message: expect.stringContaining("MAM container header") as unknown,
  });
});

it.each([
  ["before the version byte", 3],
  ["inside the version byte", 4],
  ["inside the uncompressed-size field", 5],
  ["after the compression byte but inside the size field", 6],
  ["inside the last size byte", 7],
] as const)(
  "routes a MAM capture truncated %s to the Prefetch reader",
  async (_label, length) => {
    const bytes = prefetchFixture({ version: "23", compressed: true }).subarray(
      0,
      length,
    );
    await expect(
      scanCanonicalArtifactInventory(
        await writePrefetch("MAM-truncated.bin", bytes),
      ),
    ).rejects.toMatchObject({
      reason: "truncated",
      message: expect.stringContaining(
        "ends inside the MAM container header",
      ) as unknown,
    });
  },
);

it.each([
  ["17", 0x78],
  ["23", 0x80],
  ["26", 0x80],
] as const)(
  "keeps the last-run timestamp unknown when a v%s capture ends before 0x%i",
  async (version, offset) => {
    const reader = closedAfterTest(
      await readerFor(prefetchFixture({ version }).subarray(0, offset + 4)),
    );
    await inventory(reader);
    expect(reader.formatMetadata()).toMatchObject({ run_time_slots: null });
  },
);

it("reports a truncated header as a format failure", async () => {
  const reader = closedAfterTest(
    await readerFor(prefetchFixture({ version: "23" }).subarray(0, 40)),
  );
  await expect(inventory(reader)).rejects.toBeInstanceOf(ArtifactReaderFailure);
});

it("does not claim bytes that lack a Prefetch signature", async () => {
  const bytes = Buffer.alloc(128, 0x41);
  bytes.write("MZ", 0);
  const reader = closedAfterTest(await readerFor(bytes));
  await expect(inventory(reader)).rejects.toMatchObject({
    parseFailure: { field: "version", offset: 0 },
    message: expect.stringContaining("No Prefetch generation") as unknown,
  });
});

it("locates a malformed signature after a valid generation", async () => {
  const bytes = prefetchFixture({ version: "23" });
  bytes.write("BAD!", 4);
  const reader = closedAfterTest(await readerFor(bytes));
  await expect(inventory(reader)).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { field: "signature", offset: 4 },
  });
});

it("inventories a .pf file as windows-prefetch end to end", async () => {
  const path = await writePrefetch(
    "GOOGLE.EXE-1A2B3C4D.pf",
    prefetchFixture({ version: "23" }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("windows-prefetch");
  expect(snapshot.coverage).toMatchObject({
    scope: "container-entries",
    status: "complete",
  });
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({
    artifact_kind: "container",
    artifact_format: "windows-prefetch",
    format_metadata: {
      kind: "windows-prefetch",
      executable_name: "GOOGLE.EXE",
      run_count: 7,
    },
  });
  expect(
    snapshot.limitations.some((limitation) =>
      limitation.startsWith("Windows Prefetch inventory"),
    ),
  ).toBe(true);
});

it("rejects Prefetch sizes the parser cannot report", async () => {
  const facts = {
    kind: "windows-prefetch",
    version: "23",
    file_bytes: 84,
    declared_file_bytes: 0,
    executable_name: null,
    executable_path_hash: "1a2b3c4d",
    run_count: null,
    run_time_slots: null,
  } as const;
  expect(prefetchMetadataSchema.parse(facts)).toMatchObject({ file_bytes: 84 });
  for (const invalid of [0, 83, Number.MAX_SAFE_INTEGER + 1, -1, 1.5])
    expect(() =>
      prefetchMetadataSchema.parse({ ...facts, file_bytes: invalid }),
    ).toThrow(expect.objectContaining({ issues: expect.any(Array) }));
});

it("rejects run facts a capture this small could not report", async () => {
  const facts = {
    kind: "windows-prefetch",
    version: "23",
    file_bytes: 84,
    declared_file_bytes: 0,
    executable_name: null,
    executable_path_hash: "1a2b3c4d",
    run_count: null,
    run_time_slots: null,
  } as const;
  expect(prefetchMetadataSchema.parse(facts)).toMatchObject(facts);
  for (const impossible of [
    { run_count: 7 },
    { run_time_slots: 1 },
    { run_count: 7, run_time_slots: 1 },
  ])
    expect(() =>
      prefetchMetadataSchema.parse({ ...facts, ...impossible }),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: [Object.keys(impossible)[0]],
          }),
        ]),
      }),
    );
  for (const [version, fullFileBytes] of [
    ["17", 128],
    ["23", 136],
    ["26", 136],
  ] as const) {
    expect(() =>
      prefetchMetadataSchema.parse({
        ...facts,
        version,
        file_bytes: fullFileBytes - 1,
        run_time_slots: 1,
      }),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ["run_time_slots"] }),
        ]),
      }),
    );
    expect(
      prefetchMetadataSchema.parse({
        ...facts,
        version,
        file_bytes: fullFileBytes,
        run_time_slots: 1,
      }),
    ).toMatchObject({ run_time_slots: 1 });
  }
  for (const [version, runCountBytes] of [
    ["17", 148],
    ["23", 156],
    ["26", 212],
  ] as const) {
    expect(() =>
      prefetchMetadataSchema.parse({
        ...facts,
        version,
        file_bytes: runCountBytes - 1,
        run_count: 7,
      }),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ["run_count"] }),
        ]),
      }),
    );
    expect(
      prefetchMetadataSchema.parse({
        ...facts,
        version,
        file_bytes: runCountBytes,
        run_count: 7,
        run_time_slots: 1,
      }),
    ).toMatchObject({ run_count: 7, run_time_slots: 1 });
  }
});

it.each([
  ["17", 512, 1],
  ["23", 512, 1],
  ["26", 191, 7],
  ["26", 512, 8],
] as const)(
  "bounds v%s last-run slots in a %i-byte capture to %i",
  (version, fileBytes, slots) => {
    const facts = {
      kind: "windows-prefetch",
      version,
      file_bytes: fileBytes,
      declared_file_bytes: 0,
      executable_name: null,
      executable_path_hash: "1a2b3c4d",
      run_count: null,
      run_time_slots: slots,
    } as const;
    expect(prefetchMetadataSchema.parse(facts)).toMatchObject({
      run_time_slots: slots,
    });
    for (const invalid of [0, slots + 1, 1.5])
      expect(() =>
        prefetchMetadataSchema.parse({ ...facts, run_time_slots: invalid }),
      ).toThrow(
        expect.objectContaining({
          issues: expect.arrayContaining([
            expect.objectContaining({ path: ["run_time_slots"] }),
          ]),
        }),
      );
  },
);

it("rejects a name hash that is not eight lowercase hex digits", async () => {
  const facts = {
    kind: "windows-prefetch",
    version: "23",
    file_bytes: 84,
    declared_file_bytes: 0,
    executable_name: null,
    run_count: null,
    run_time_slots: null,
  } as const;
  expect(
    prefetchMetadataSchema.parse({
      ...facts,
      executable_path_hash: "1a2b3c4d",
    }),
  ).toMatchObject({ executable_path_hash: "1a2b3c4d" });
  expect(() =>
    prefetchMetadataSchema.parse({ ...facts, executable_path_hash: null }),
  ).toThrow(
    expect.objectContaining({
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ["executable_path_hash"] }),
      ]),
    }),
  );
  for (const invalid of ["not-a-hash", "1A2B3C4D", "1a2b3c4", "1a2b3c4d5"])
    expect(() =>
      prefetchMetadataSchema.parse({ ...facts, executable_path_hash: invalid }),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ["executable_path_hash"] }),
        ]),
      }),
    );
});

it("bounds the executable name to what the header field holds", async () => {
  const facts = {
    kind: "windows-prefetch",
    version: "23",
    file_bytes: 84,
    declared_file_bytes: 0,
    executable_name: "GOOGLE.EXE",
    executable_path_hash: "1a2b3c4d",
    run_count: null,
    run_time_slots: null,
  } as const;
  expect(prefetchMetadataSchema.parse(facts)).toMatchObject({
    executable_name: "GOOGLE.EXE",
  });
  expect(
    prefetchMetadataSchema.parse({ ...facts, executable_name: null }),
  ).toMatchObject({ executable_name: null });
  expect(
    prefetchMetadataSchema.parse({ ...facts, executable_name: "A".repeat(30) }),
  ).toMatchObject({ executable_name: "A".repeat(30) });
  for (const invalid of ["", "GOOGLE\u0000.EXE", "A".repeat(31)])
    expect(() =>
      prefetchMetadataSchema.parse({ ...facts, executable_name: invalid }),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ["executable_name"] }),
        ]),
      }),
    );
});

it("clears published metadata when closed", async () => {
  const reader = await readerFor(prefetchFixture({ version: "23" }));
  await inventory(reader);
  expect(reader.formatMetadata()).toMatchObject({
    kind: "windows-prefetch",
  });
  await reader.close();
  expect(reader.formatMetadata()).toBeUndefined();
});

it("retries a shared preparation cancelled by another traversal", async () => {
  const reader = await readerFor(prefetchFixture({ version: "23" }));
  const controller = new AbortController();
  const started = createDeferred<void>();
  const held = createDeferred<void>();
  const read = ArtifactFileSource.prototype.read;
  const spy = vi
    .spyOn(ArtifactFileSource.prototype, "read")
    .mockImplementationOnce(async function (this: ArtifactFileSource, signal) {
      assertArtifactReadActive(signal);
      started.resolve();
      await held.promise;
      assertArtifactReadActive(signal);
      return read.call(this, signal);
    });
  const cancelled = reader
    .entries(controller.signal)
    [Symbol.asyncIterator]()
    .next();
  let other: typeof cancelled | undefined;
  try {
    await awaitAcknowledgement(
      started.promise,
      cancelled,
      "Prefetch preparation source read",
    );
    other = reader.entries()[Symbol.asyncIterator]().next();
    controller.abort("cancelled first traversal");
    held.resolve();
    await Promise.all([
      expect(cancelled).rejects.toMatchObject({ reason: "cancelled" }),
      expect(other).resolves.toMatchObject({ done: true }),
    ]);
    expect(reader.formatMetadata()).toMatchObject({
      executable_name: "GOOGLE.EXE",
    });
  } finally {
    controller.abort();
    held.resolve();
    await Promise.allSettled([cancelled, other]);
    spy.mockRestore();
    await reader.close();
  }
});

it.each(["valid", "truncated"] as const)(
  "verifies the source after reading a %s header before publishing its outcome",
  async (header) => {
    const fixture = prefetchFixture({ version: "23" });
    const bytes = header === "valid" ? fixture : fixture.subarray(0, 60);
    const headerLength = Math.min(bytes.length, PREFETCH_HEADER_READ_BYTES);
    const path = await writePrefetch("program.pf", bytes);
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const { handle } = admitted;
    const reader = new WindowsPrefetchArtifactReader(path, admitted);
    const nativeRead = handle.read.bind(handle);
    const nativeStat = handle.stat.bind(handle);
    const failure = new Error("final source verification failed");
    let captured = 0;
    let verifiedAfterRead = false;
    const reads = vi.spyOn(handle, "read").mockImplementation((async (
      ...args: unknown[]
    ) => {
      const result = (await Reflect.apply(nativeRead, handle, args)) as {
        bytesRead: number;
      };
      captured += result.bytesRead;
      if (header === "truncated" && captured === headerLength)
        await appendFile(path, "changed");
      return result;
    }) as typeof handle.read);
    const stats = vi.spyOn(handle, "stat").mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (captured === headerLength) {
        verifiedAfterRead = true;
        if (header === "valid") throw failure;
      }
      return Reflect.apply(nativeStat, handle, args);
    }) as typeof handle.stat);
    try {
      if (header === "valid")
        await expect(inventory(reader)).rejects.toBe(failure);
      else
        await expect(inventory(reader)).rejects.toMatchObject({
          reason: "integrity",
          integrityCheck: "container-identity",
        });
      expect(verifiedAfterRead).toBe(true);
      expect(reader.formatMetadata()).toBeUndefined();
      if (header === "valid") {
        reads.mockRestore();
        stats.mockRestore();
        await inventory(reader);
        expect(reader.formatMetadata()).toMatchObject({
          kind: "windows-prefetch",
          executable_name: "GOOGLE.EXE",
        });
      }
    } finally {
      try {
        await reader.close();
      } finally {
        reads.mockRestore();
        stats.mockRestore();
        await handle.close();
      }
    }
  },
);
