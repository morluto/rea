import {
  artifactPreparationRecoveryCases,
  expectPreAdmissionCancellation,
} from "../../tests/fixtures/artifactReaderLifecycle.js";
import { getEventListeners, once } from "node:events";
import { mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { FitArtifactReader } from "./FitArtifactReader.js";
import {
  collectEntries,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import * as fitStructure from "./fit/FitStructure.js";
import * as fileChunks from "../filesystem/readFileHandleChunks.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import {
  FIT_DEVICETREE,
  FIT_EMBEDDED,
  FIT_EXTERNAL,
  FIT_KERNEL,
  fitFixture,
} from "./fit/FitImage.fixture.js";
import {
  cells,
  devicetreeFixture,
  type FixtureNode,
  dtString,
} from "../domain/firmware/devicetree.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { renameOpenParent } from "../../tests/fixtures/renameOpenParent.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { ArtifactFileSource } from "../resources/index.js";

const MIB = 1024 * 1024;

const writeFit = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-fit-", name, bytes);

const withTotalsize = (bytes: Buffer, totalsize: number): Buffer => {
  const copy = Buffer.from(bytes);
  copy.writeUInt32BE(totalsize, 4);
  return copy;
};

const LARGE_FIT = fitFixture({
  images: [{ name: "kernel", data: Buffer.alloc(MIB, 7), hashes: ["sha256"] }],
  mode: "offset",
});

const firstEntry = async (reader: FitArtifactReader) => {
  const { value: entry } = await reader
    .entries()
    [Symbol.asyncIterator]()
    .next();
  if (entry === undefined) throw new Error("Missing FIT image");
  return entry;
};

it.each(["close", "cancel"] as const)(
  "refuses to finish a paused FIT inventory after %s",
  async (action) => {
    const reader = closedAfterTest(
      new FitArtifactReader(
        await writeFit("paused-inventory.itb", FIT_EXTERNAL),
      ),
    );
    const controller = new AbortController();
    const reason = { stage: "after final entry" };
    const iterator = reader.entries(controller.signal)[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    expect((await iterator.next()).done).toBe(false);
    if (action === "close") await reader.close();
    else controller.abort(reason);
    const failure: unknown = await iterator.next().then(
      () => {
        throw new Error("Expected the paused inventory to fail");
      },
      (cause: unknown) => cause,
    );
    expect(failure).toMatchObject(
      action === "close" ? { reason: "unavailable" } : { reason: "cancelled" },
    );
    if (action === "cancel") {
      if (!(failure instanceof ArtifactReaderFailure)) throw failure;
      expect(failure.cause).toBe(reason);
    }
  },
);

it.each([
  ["embedded", FIT_EMBEDDED, "embedded"],
  ["external", FIT_EXTERNAL, "data-offset"],
] as const)(
  "inventories %s FIT images with root and image facts",
  async (_mode, bytes, dataSource) => {
    const snapshot = await scanCanonicalArtifactInventory(
      await writeFit("boot.itb", bytes),
    );
    expect(snapshot.manifest.root_format).toBe("fit");
    expect(snapshot.coverage).toMatchObject({
      scope: "container-entries",
      status: "complete",
    });
    expect(
      snapshot.limitations.some((limitation) =>
        limitation.startsWith("FIT inventory"),
      ),
    ).toBe(true);
    const root = snapshot.occurrences.find((row) => row.logical_path === ".");
    expect(root).toMatchObject({
      artifact_kind: "container",
      format_metadata: {
        kind: "fit",
        fdt_version: 17,
        description: "Test FIT",
        timestamp: 1_700_000_000,
        address_cells: 1,
        default_configuration: "conf-1",
        configurations: [
          {
            name: "conf-1",
            description: "Boot Linux",
            kernel: ["kernel"],
            fdt: ["fdt-1"],
            signature_algorithms: ["sha256,rsa2048"],
          },
        ],
      },
    });
    const kernel = snapshot.occurrences.find(
      (row) => row.logical_path === "images/kernel.bin",
    );
    const devicetree = snapshot.occurrences.find(
      (row) => row.logical_path === "images/fdt-1.bin",
    );
    expect(snapshot.occurrences).toHaveLength(3);
    for (const [row, data] of [
      [kernel, FIT_KERNEL],
      [devicetree, FIT_DEVICETREE],
    ] as const) {
      const offset = row?.source_location?.offset ?? -1;
      expect(row?.declared_size).toBe(data.length);
      expect(bytes.subarray(offset, offset + data.length).equals(data)).toBe(
        true,
      );
    }
    expect(kernel?.format_metadata).toMatchObject({
      kind: "fit-image",
      name: "kernel",
      type: "kernel",
      arch: "arm64",
      load: "0x40200000",
      entry: "0x40200000",
      data_source: dataSource,
      hashes_verified: 6,
      hashes_unverified: 0,
    });
    expect(devicetree?.format_metadata).toMatchObject({
      kind: "fit-image",
      type: "flat_dt",
      hashes_verified: 1,
    });
  },
);

it("gives equal embedded image-data one artifact at two locations", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit(
      "shared.itb",
      fitFixture({
        images: [
          { name: "target", data: Buffer.from("AAAA") },
          {
            name: "linked",
            data: Buffer.from("AAAA"),
            properties: { "image-data": dtString("target") },
          },
        ],
      }),
    ),
  );
  const [target, linked] = ["target", "linked"].map((name) =>
    snapshot.occurrences.find(
      (row) => row.logical_path === `images/${name}.bin`,
    ),
  );
  expect(linked?.format_metadata).toMatchObject({ image_data: "target" });
  expect(target?.artifact_id).toEqual(expect.any(String));
  expect(linked?.artifact_id).toBe(target?.artifact_id);
  expect(linked?.source_location?.offset).toEqual(expect.any(Number));
  expect(target?.source_location?.offset).toEqual(expect.any(Number));
  expect(linked?.source_location?.offset).not.toBe(
    target?.source_location?.offset,
  );
});

it.each(["crc32", "md5", "sha1", "sha256", "sha384", "sha512"])(
  "fails a %s hash mismatch naming the image, node and algorithm",
  async (algo) => {
    const bytes = fitFixture({
      images: [{ name: "kernel", data: FIT_KERNEL, hashes: [algo] }],
      mode: "offset",
    });
    const kernel = bytes.indexOf(FIT_KERNEL);
    bytes[kernel + 10] = (bytes[kernel + 10] ?? 0) ^ 1;
    await expect(
      scanCanonicalArtifactInventory(await writeFit("bad.itb", bytes)),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "declared-digest",
      message: expect.stringMatching(
        new RegExp(
          `^FIT image kernel hash-1 ${algo} does not match: declared [0-9a-f]+, computed [0-9a-f]+$`,
          "u",
        ),
      ),
    });
  },
);

it.each(["crc32", "md5", "sha1", "sha256", "sha384", "sha512"])(
  "emits FIT images and records %s hash mismatch under record-and-continue",
  async (algo) => {
    const bytes = fitFixture({
      images: [
        { name: "kernel", data: FIT_KERNEL, hashes: [algo] },
        { name: "fdt-1", data: FIT_DEVICETREE, hashes: ["sha256"] },
      ],
      mode: "offset",
    });
    const kernelOffset = bytes.indexOf(FIT_KERNEL);
    bytes[kernelOffset + 10] = (bytes[kernelOffset + 10] ?? 0) ^ 1;
    const snapshot = await scanCanonicalArtifactInventory(
      await writeFit(`bad-${algo}.itb`, bytes),
      { integrity: "record-and-continue" },
    );
    expect(snapshot.manifest.root_format).toBe("fit");
    expect(
      snapshot.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => row.logical_path)
        .sort(),
    ).toEqual(["images/fdt-1.bin", "images/kernel.bin"]);
    const kernel = snapshot.occurrences.find(
      (row) => row.logical_path === "images/kernel.bin",
    );
    expect(kernel?.format_metadata).toMatchObject({
      kind: "fit-image",
      name: "kernel",
      hashes_verified: 0,
    });
    expect(kernel?.limitations.join(" ")).toMatch(
      new RegExp(`FIT image kernel hash-1 ${algo} does not match`, "u"),
    );
    expect(snapshot.limitations.join(" ")).toMatch(
      new RegExp(`FIT image kernel hash-1 ${algo} does not match`, "u"),
    );
    if (algo === "sha256" || algo === "md5") {
      expect(kernel?.hash_status).toBe("mismatched");
      expect(snapshot.integrity_contradictions).toEqual([
        expect.objectContaining({ logical_path: "images/kernel.bin" }),
      ]);
    }
  },
);

it.each([
  ["embedded", FIT_EMBEDDED],
  ["external", FIT_EXTERNAL],
] as const)(
  "extracts byte-exact %s images that re-inventory as raw files",
  async (_mode, bytes) => {
    const path = await writeFit("boot.itb", bytes);
    const resourceScope = closedAfterTest(new ArtifactResourceScope());
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "fit",
      outputRoot: join(path, "..", "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(extracted.containment_verified).toBe(true);
    for (const [name, data] of [
      ["kernel.bin", FIT_KERNEL],
      ["fdt-1.bin", FIT_DEVICETREE],
    ] as const)
      expect(
        Buffer.compare(
          await readFile(join(extracted.output_root, "images", name)),
          data,
        ),
      ).toBe(0);
    const reinventoried = await scanCanonicalArtifactInventory(
      extracted.output_root,
    );
    expect(
      reinventoried.occurrences
        .filter((row) => row.entry_kind === "file")
        .map((row) => [row.logical_path, row.artifact_format])
        .sort(),
    ).toEqual([
      ["images/fdt-1.bin", "devicetree"],
      ["images/kernel.bin", "file"],
    ]);
  },
);

it("inventories an external-data FIT larger than 16 MiB", async () => {
  const bytes = fitFixture({
    images: [
      {
        name: "rootfs",
        data: Buffer.alloc(0),
        properties: { "data-offset": cells(17 * MIB), "data-size": cells(4) },
      },
    ],
    mode: "offset",
  });
  const path = await writeFit("large.itb", bytes);
  const base = Math.ceil(bytes.readUInt32BE(4) / 4) * 4;
  await truncate(path, base + 17 * MIB + 4);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "images/rootfs.bin",
    ),
  ).toMatchObject({
    declared_size: 4,
    source_location: { offset: base + 17 * MIB, length: 4 },
  });
});

it("fails an embedded devicetree above 16 MiB with a fixed limit", async () => {
  const path = await writeFit(
    "huge.itb",
    withTotalsize(FIT_EMBEDDED, 16 * MIB + 4),
  );
  await truncate(path, 16 * MIB + 8);
  await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
    reason: "limit",
    boundary: "memory",
  });
});

it("reports a FIT devicetree header cut short after its magic as truncated", async () => {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(0xd00dfeed, 0);
  bytes.writeUInt32BE(64, 4);
  bytes.writeUInt32BE(40, 8);
  bytes.writeUInt32BE(40, 12);
  bytes.writeUInt32BE(40, 16);
  bytes.writeUInt32BE(17, 20);
  bytes.writeUInt32BE(16, 24);
  bytes.writeUInt32BE(0, 28);
  const reader = closedAfterTest(
    new FitArtifactReader(await writeFit("short-header.itb", bytes)),
  );
  await expect(collectEntries(reader)).rejects.toMatchObject({
    reason: "truncated",
    message:
      "FIT devicetree is truncated: FDT header is truncated: 32 bytes, expected 40",
    parseFailure: {
      kind: "truncated",
      format: "fit",
      offset: 0,
      field: "devicetree-header",
      extent: {
        availableBytes: 32,
        requiredBytes: 40,
      },
    },
  });
});

it("fails a devicetree totalsize past the end of the file", async () => {
  await expect(
    scanCanonicalArtifactInventory(
      await writeFit(
        "short.itb",
        withTotalsize(FIT_EMBEDDED, FIT_EMBEDDED.length + 4),
      ),
    ),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "fit",
      field: "totalsize",
      extent: {
        availableBytes: FIT_EMBEDDED.length,
        requiredBytes: FIT_EMBEDDED.length + 4,
      },
    },
  });
});

it("fails /images followed by a malformed structure, and reads a plain DTB as a devicetree", async () => {
  const bytes = Buffer.from(FIT_EMBEDDED);
  const end = bytes.readUInt32BE(8) + bytes.readUInt32BE(36) - 4;
  expect(bytes.readUInt32BE(end)).toBe(9);
  bytes.writeUInt32BE(10, end);
  await expect(
    scanCanonicalArtifactInventory(await writeFit("broken.itb", bytes)),
  ).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringMatching(/FDT.*token 10/iu),
  });
  const plain = await scanCanonicalArtifactInventory(
    await writeFit("board.dtb", devicetreeFixture()),
  );
  expect(plain.manifest.root_format).toBe("devicetree");
});

it("points memory reservations to the devicetree inspector", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit(
      "reservations.itb",
      fitFixture({
        images: [{ name: "kernel", data: FIT_KERNEL }],
        memoryReservations: [
          { address: 0x8000_0000n, size: 0x1000n },
          { address: 0xa000_0000n, size: 0x2000n },
        ],
      }),
    ),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContainEqual(
    expect.stringMatching(
      /2 memory reservations.*offset 40.*inspect_devicetree/u,
    ),
  );
});

it("reads a FIT devicetree 64 nodes deep and refuses 65", async () => {
  const nested = (depth: number) => {
    let node: FixtureNode = { name: "leaf" };
    for (let level = 2; level < depth; level += 1)
      node = { name: "nested", children: [node] };
    return writeFit(
      "nested.itb",
      devicetreeFixture({
        name: "",
        children: [
          {
            name: "images",
            children: [{ name: "kernel", properties: { data: FIT_KERNEL } }],
          },
          node,
        ],
      }),
    );
  };
  const admitted = await scanCanonicalArtifactInventory(await nested(64));
  expect(admitted.manifest.root_format).toBe("fit");
  await expect(
    scanCanonicalArtifactInventory(await nested(65)),
  ).rejects.toMatchObject({
    reason: "limit",
    message: expect.stringContaining("fixed max_depth"),
  });
});

it("rejects a changed carrier during extraction preparation", async () => {
  const reader = closedAfterTest(
    new FitArtifactReader(await writeFit("changed.itb", FIT_EMBEDDED)),
  );
  await expect(reader.prepareContainer("0".repeat(64))).rejects.toMatchObject({
    reason: "integrity",
  });
});

it("isolates returned declaration arrays from saved FIT facts", async () => {
  const reader = closedAfterTest(
    new FitArtifactReader(await writeFit("metadata-copy.itb", FIT_EXTERNAL)),
  );
  const entry = await firstEntry(reader);
  if (entry.formatMetadata?.kind !== "fit-image")
    throw new Error("Missing FIT image metadata");
  const original = structuredClone(entry.formatMetadata);
  entry.formatMetadata.unreadable_fields.push("load");
  entry.formatMetadata.hash_algorithms[0] = "changed";
  entry.formatMetadata.signature_algorithms.push("changed");
  const fresh = await firstEntry(reader);
  expect(fresh.formatMetadata).toEqual(original);
  await expect(reader.open(entry)).rejects.toMatchObject({
    reason: "integrity",
  });
  const stream = await reader.open(fresh);
  expect((await buffer(stream)).equals(FIT_KERNEL)).toBe(true);
});

it("rejects forged entries and changed carrier identity, then closes idempotently", async () => {
  const path = await writeFit("identity.itb", FIT_EXTERNAL);
  const reader = closedAfterTest(new FitArtifactReader(path));
  const entry = await firstEntry(reader);
  if (entry.formatMetadata?.kind !== "fit-image")
    throw new Error("Missing FIT image metadata");
  await expect(
    reader.open({
      ...entry,
      formatMetadata: {
        ...entry.formatMetadata,
        unreadable_fields: ["load"],
      },
    }),
  ).rejects.toMatchObject({ reason: "integrity" });
  await expect(reader.open({ ...entry, byteOffset: 0 })).rejects.toMatchObject({
    reason: "integrity",
  });
  await expect(
    reader.open({ ...entry, adapterKey: "fit:9" }),
  ).rejects.toMatchObject({ reason: "integrity" });
  await writeFile(path, FIT_EMBEDDED);
  await expect(reader.open(entry)).rejects.toMatchObject({
    reason: "integrity",
  });
  await reader.close();
  await reader.close();
});

it("settles an active image stream when closed", async () => {
  const reader = closedAfterTest(
    new FitArtifactReader(await writeFit("close.itb", LARGE_FIT)),
  );
  const stream = await reader.open(await firstEntry(reader));
  await reader.close();
  expect(stream.destroyed).toBe(true);
  await expect(
    reader.entries()[Symbol.asyncIterator]().next(),
  ).rejects.toMatchObject({ reason: "unavailable" });
});

it("keeps the cancellation reason before admission", async () => {
  const reader = new FitArtifactReader(
    await writeFit("cancel.itb", FIT_EMBEDDED),
  );
  await expectPreAdmissionCancellation(reader);
});

it("does not publish FIT entries when final source verification fails", async () => {
  const path = await writeFit("partial-publication.itb", FIT_EMBEDDED);
  const control = new FitArtifactReader(path);
  const reader = new FitArtifactReader(path);
  const expected = await firstEntry(control);
  const nativeRead = ArtifactFileSource.prototype.read;
  const physical = Object.assign(
    new Error("final source verification failed"),
    { code: "EIO" },
  );
  let calls = 0;
  const read = vi
    .spyOn(ArtifactFileSource.prototype, "read")
    .mockImplementation(function (this: ArtifactFileSource, ...args) {
      calls += 1;
      if (calls === 4) return Promise.reject(physical);
      return nativeRead.apply(this, args);
    });
  try {
    await expect(firstEntry(reader)).rejects.toBe(physical);
    await expect(reader.open(expected)).rejects.toMatchObject({
      reason: "integrity",
    });
    read.mockRestore();
    expect((await firstEntry(reader)).path).toBe(expected.path);
  } finally {
    read.mockRestore();
    await reader.close();
    await control.close();
  }
});

it("keeps the cancellation reason during hash verification", async () => {
  const reader = new FitArtifactReader(
    await writeFit("hashing.itb", LARGE_FIT),
  );
  const controller = new AbortController();
  const reason = { stage: "hashing" };
  const create = fitStructure.createFitDigest;
  const observer = vi
    .spyOn(fitStructure, "createFitDigest")
    .mockImplementation((algo) => {
      const digest = create(algo);
      return (
        digest && {
          update: (chunk) => {
            controller.abort(reason);
            digest.update(chunk);
          },
          digest: () => digest.digest(),
        }
      );
    });
  try {
    await expect(
      reader.entries(controller.signal)[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(observer).toHaveBeenCalledWith("sha256");
    observer.mockRestore();
    expect((await firstEntry(reader)).kind).toBe("file");
  } finally {
    observer.mockRestore();
    await reader.close();
  }
});

it.each([false, true])(
  "joins an admitted FIT preparation digest read when closing (I/O fault: %s)",
  async (fail) => {
    const data = Buffer.from("external payload checked by the FIT digest");
    const bytes = fitFixture({
      images: [{ name: "kernel", data, hashes: ["sha256"] }],
      mode: "offset",
    });
    const imageOffset = bytes.indexOf(data);
    expect(imageOffset).toBeGreaterThanOrEqual(bytes.readUInt32BE(4));
    const path = await writeFit("held-hash.itb", bytes);
    const descriptor = await openRegularFile(path, { symlinks: "reject" });
    const reader = new FitArtifactReader(path, descriptor);
    const gate = phaseGate();
    const read = descriptor.handle.read.bind(descriptor.handle);
    const physical = Object.assign(new Error("FIT digest read failed"), {
      code: "EIO",
    });
    vi.spyOn(descriptor.handle, "read").mockImplementation(
      async (...args: unknown[]) => {
        const result = await Reflect.apply(read, descriptor.handle, args);
        if (args[3] === BigInt(imageOffset)) await gate.hold();
        return result;
      },
    );
    try {
      const inventory = firstEntry(reader).catch((cause: unknown) => cause);
      await gate.reached(inventory, "external FIT image digest read");
      let closed = false;
      const closing = reader.close().then(() => {
        closed = true;
      });
      await setImmediate();
      const closeWaited = !closed;
      if (fail) gate.reject(physical);
      else gate.release();
      const outcome = await inventory;
      await closing;
      if (fail) expect(outcome).toBe(physical);
      else expect(outcome).toMatchObject({ reason: "unavailable" });
      expect(closeWaited).toBe(true);
      expect(reader.formatMetadata()).toBeUndefined();
    } finally {
      gate.release();
      await reader.close();
      await descriptor.handle.close();
    }
  },
);

it("keeps FIT extraction bound to the admitted descriptor", async (context) => {
  const root = await createTestTempDirectory("rea-fit-admitted-source-");
  const selected = join(root, "selected");
  await mkdir(selected);
  const path = join(selected, "kernel.itb");
  const data = Buffer.from("original FIT image");
  const fixture = (image: Buffer) =>
    fitFixture({
      mode: "offset",
      images: [{ name: "kernel", data: image, hashes: ["sha256"] }],
    });
  await writeFile(path, fixture(data));
  const descriptor = await openRegularFile(path, { symlinks: "reject" });
  const reader = new FitArtifactReader(path, descriptor);
  try {
    const entry = await firstEntry(reader);
    const swapped = await renameOpenParent(selected, join(root, "original"));
    if (swapped.kind === "blocked") context.skip();
    await mkdir(selected);
    await writeFile(path, fixture(Buffer.from("replaced FIT image")));
    expect(entry).toMatchObject({
      path: "images/kernel.bin",
      sourcePath: "/images/kernel",
      formatMetadata: { hashes_verified: 1 },
    });
    expect((await buffer(await reader.open(entry))).equals(data)).toBe(true);
  } finally {
    await reader.close();
    await descriptor.handle.close();
  }
});

it("keeps the cancellation reason after an image stream was opened", async () => {
  const reader = closedAfterTest(
    new FitArtifactReader(await writeFit("stream.itb", LARGE_FIT)),
  );
  const controller = new AbortController();
  const reason = { stage: "image consumption" };
  const stream = await reader.open(await firstEntry(reader), controller.signal);
  controller.abort(reason);
  await expect(
    (async () => {
      for await (const _chunk of stream) {
        /* drain */
      }
    })(),
  ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
  await reader.close();
  expect(stream.closed).toBe(true);
});

it.each([null, { stage: "buffered image" }])(
  "keeps cancellation attached to buffered image bytes (reason %j)",
  async (reason) => {
    const reader = new FitArtifactReader(
      await writeFit("buffered.itb", FIT_EXTERNAL),
    );
    const controller = new AbortController();
    const readChunks = fileChunks.readFileHandleChunks;
    let sourceClosed: Promise<unknown> | undefined;
    let observer: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const entry = await firstEntry(reader);
      observer = vi
        .spyOn(fileChunks, "readFileHandleChunks")
        .mockImplementation((...args) => {
          const source = readChunks(...args);
          sourceClosed = once(source, "close");
          return source;
        });
      const stream = await reader.open(entry, controller.signal);
      await once(stream, "finish");
      expect(sourceClosed).toBeDefined();
      await sourceClosed;
      expect(stream.readableLength).toBe(FIT_KERNEL.length);
      expect(stream.closed).toBe(false);
      controller.abort(reason);
      await expect(
        (async () => {
          for await (const _chunk of stream) {
            /* drain */
          }
        })(),
      ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
      await reader.close();
      expect(stream.closed).toBe(true);
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    } finally {
      observer?.mockRestore();
      await reader.close();
    }
  },
);

it("preserves a final validation failure when cancellation overlaps it", async () => {
  const path = await writeFit("final-validation.itb", FIT_EXTERNAL);
  const descriptor = await openRegularFile(path, { symlinks: "reject" });
  const reader = new FitArtifactReader(path, descriptor);
  const controller = new AbortController();
  const finalValidation = phaseGate();
  let consumed: Promise<Buffer> | undefined;
  try {
    const entry = await firstEntry(reader);
    const stream = await reader.open(entry, controller.signal);
    const stat = descriptor.handle.stat.bind(descriptor.handle);
    vi.spyOn(descriptor.handle, "stat").mockImplementationOnce(
      async (...args) => {
        await finalValidation.hold();
        return await stat(...args);
      },
    );
    consumed = buffer(stream);
    await finalValidation.reached(consumed, "FIT final validation");
    await truncate(path, FIT_EXTERNAL.length - 1);
    controller.abort({ stage: "final validation" });
    finalValidation.release();
    await expect(consumed).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "container-identity",
    });
    await reader.close();
    expect(stream.closed).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  } finally {
    finalValidation.release();
    await consumed?.catch(() => undefined);
    await reader.close();
    await descriptor.handle.close();
  }
});

artifactPreparationRecoveryCases({
  image: () => FIT_EMBEDDED,
  createReader: (path, admitted) => new FitArtifactReader(path, admitted),
});

it("reports unknown coverage when an image field could not be decoded", async () => {
  const file = fitFixture({
    images: [
      {
        name: "kernel",
        data: FIT_KERNEL,
        properties: {
          description: dtString("Linux kernel"),
          type: dtString("kernel"),
          load: cells(0, 1, 2),
        },
      },
    ],
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit("undecodable.itb", file),
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  const image = snapshot.occurrences.find((row) =>
    row.logical_path.startsWith("images/kernel"),
  );
  expect(
    (image?.format_metadata as { unreadable_fields?: string[] })
      ?.unreadable_fields,
  ).toContain("load");
  expect(root).toBeDefined();
  expect(snapshot.coverage).toMatchObject({ status: "unknown" });
  expect(
    snapshot.limitations.some(
      (line) => line.includes("kernel") && line.includes("load"),
    ),
  ).toBe(true);
});

it("charges every image linked to one range against expanded_bytes", async () => {
  const linked = (name: string) => ({
    name,
    data: Buffer.alloc(0),
    properties: {
      "image-data": dtString("kernel"),
      "data-offset": cells(0),
      "data-size": cells(FIT_KERNEL.length),
    },
  });
  const path = await writeFit(
    "linked.itb",
    fitFixture({
      images: [
        { name: "kernel", data: FIT_KERNEL },
        linked("first"),
        linked("second"),
      ],
      mode: "offset",
    }),
  );
  const declared = FIT_KERNEL.length * 3;

  const admitted = new FitArtifactReader(path, undefined, "fail", declared);
  try {
    expect(await collectEntries(admitted)).toHaveLength(3);
  } finally {
    await admitted.close();
  }
  const refused = closedAfterTest(
    new FitArtifactReader(path, undefined, "fail", declared - 1),
  );
  await expect(collectEntries(refused)).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: declared - 1,
      required_value: declared,
    },
  });
});

const alignedExternalKernel = fitFixture({
  images: [{ name: "kernel", data: FIT_KERNEL }],
  mode: "offset",
});
const unalignedExternalKernel = fitFixture({
  images: [{ name: "kernel", data: FIT_KERNEL.subarray(0, 997) }],
  mode: "position",
});
const legacyExternalDevicetree = fitFixture({
  images: [
    {
      name: "fdt",
      data: devicetreeFixture({
        name: "",
        properties: { abcdefgh: cells(0) },
      }),
      properties: { type: dtString("flat_dt") },
    },
  ],
  mode: "offset",
});
const devicetreeForAlignment = devicetreeFixture({
  name: "",
  properties: { xyz: cells(0) },
});
const linkedExternalDevicetree = fitFixture({
  images: [
    {
      name: "link",
      data: Buffer.alloc(0),
      properties: {
        "image-data": dtString("fdt"),
        "data-offset": cells(0),
        "data-size": cells(devicetreeForAlignment.length),
        type: dtString("firmware"),
      },
    },
    {
      name: "fdt",
      data: devicetreeForAlignment,
      properties: { type: dtString("flat_dt") },
    },
  ],
  mode: "offset",
});

const unaccountedZeroPadding = (name: string, fit: Buffer, length: number) => ({
  name,
  fit,
  trailing: Buffer.alloc(length),
  complete: false,
});

it.each([
  unaccountedZeroPadding("embedded with trailing bytes", FIT_EMBEDDED, 16),
  unaccountedZeroPadding("embedded with short zero bytes", FIT_EMBEDDED, 4),
  {
    name: "external with trailing bytes",
    fit: FIT_EXTERNAL,
    trailing: Buffer.from("# fake certificate\n"),
    complete: false,
  },
  {
    name: "external with short non-zero bytes",
    fit: FIT_EXTERNAL,
    trailing: Buffer.from([0, 0, 0, 0xff]),
    complete: false,
  },
  unaccountedZeroPadding("external with 8 zero bytes", FIT_EXTERNAL, 8),
  {
    name: "linked external devicetree with mkimage padding",
    fit: linkedExternalDevicetree,
    trailing: Buffer.alloc(4),
    complete: true,
  },
  {
    name: "external devicetree with legacy mkimage padding",
    fit: legacyExternalDevicetree,
    trailing: Buffer.alloc(3),
    complete: true,
  },
  unaccountedZeroPadding(
    "external devicetree between two valid padding lengths",
    legacyExternalDevicetree,
    4,
  ),
  unaccountedZeroPadding(
    "external devicetree with too many zero bytes",
    FIT_EXTERNAL,
    7,
  ),
  unaccountedZeroPadding(
    "aligned external image with an extra zero byte",
    alignedExternalKernel,
    1,
  ),
  {
    name: "positioned external image with exact mkimage padding",
    fit: unalignedExternalKernel,
    trailing: Buffer.alloc(3),
    complete: true,
  },
  unaccountedZeroPadding(
    "positioned external image with short padding",
    unalignedExternalKernel,
    2,
  ),
  {
    name: "position with trailing bytes",
    fit: fitFixture({
      images: [{ name: "kernel", data: FIT_KERNEL }],
      mode: "position",
    }),
    trailing: Buffer.alloc(64, 0xff),
    complete: false,
  },
  {
    name: "exact external",
    fit: FIT_EXTERNAL,
    trailing: Buffer.alloc(0),
    complete: true,
  },
  {
    name: "exact embedded",
    fit: FIT_EMBEDDED,
    trailing: Buffer.alloc(0),
    complete: true,
  },
])(
  "accounts for bytes after the FIT: $name",
  async ({ fit, trailing, complete }) => {
    const snapshot = await scanCanonicalArtifactInventory(
      await writeFit("trailing.itb", Buffer.concat([fit, trailing])),
    );
    const message = `${String(trailing.length)} byte(s) after the FIT devicetree and its external image data, starting at offset ${String(fit.length)}, were not exposed as entries.`;
    expect(snapshot.coverage).toMatchObject({
      status: complete ? "complete" : "unknown",
    });
    if (complete) expect(snapshot.limitations).not.toContain(message);
    else expect(snapshot.limitations).toContain(message);
    expect(
      snapshot.occurrences.some((row) =>
        row.logical_path.startsWith("images/"),
      ),
    ).toBe(true);
  },
);

it.each([
  ["zero", Buffer.alloc(64), null],
  [
    "nonzero",
    Buffer.concat([Buffer.alloc(8), Buffer.from("HIDDEN"), Buffer.alloc(50)]),
    { count: 6, first: 8 },
  ],
  [
    "uncleared mkimage alignment",
    Buffer.from([0x61, 0x74, 0]),
    { count: 2, first: 0 },
  ],
] as const)(
  "accounts for %s free space inside the FIT devicetree",
  async (_name, slack, expected) => {
    const start = FIT_EMBEDDED.length;
    const fit = withTotalsize(
      Buffer.concat([FIT_EMBEDDED, slack]),
      start + slack.length,
    );
    const snapshot = await scanCanonicalArtifactInventory(
      await writeFit("slack.itb", fit),
    );
    expect(snapshot.coverage).toMatchObject({
      status: expected === null ? "complete" : "unknown",
    });
    const reported = snapshot.limitations.filter((text) =>
      text.includes("no FDT block"),
    );
    expect(reported).toEqual(
      expected === null
        ? []
        : [
            `${String(expected.count)} nonzero bytes inside the FDT totalsize belong to no FDT block and were not decoded. The first is at file offset ${String(start + expected.first)}.`,
          ],
    );
    expect(
      snapshot.occurrences.some((row) =>
        row.logical_path.startsWith("images/"),
      ),
    ).toBe(true);
  },
);

const GAP_DATA = Buffer.from("FIT-INTERIOR-GAP-PROBE", "latin1");

const positionedKernel = (
  gap: number,
  fill = 0,
): { file: Buffer; store: number } => {
  const build = (position: number) =>
    fitFixture({
      images: [
        {
          name: "kernel",
          data: GAP_DATA,
          properties: {
            "data-position": cells(position),
            "data-size": cells(GAP_DATA.length),
          },
        },
      ],
      mode: "position",
    });
  const store = Math.ceil(build(0).readUInt32BE(4) / 4) * 4;
  const position = store + gap;
  const placed = build(position);
  const file = Buffer.alloc(position + GAP_DATA.length, fill);
  placed.copy(file, 0, 0, store);
  GAP_DATA.copy(file, position);
  return { file, store };
};

it("reports a non-zero interior gap before the image data as unknown coverage", async () => {
  const gap = 4096;
  const { file, store } = positionedKernel(gap, 0x5a);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit("interior-gap.itb", file),
  );
  const start = file.readUInt32BE(4);
  const message = `${String(store + gap - start)} byte(s) between the FIT devicetree and its external image data, starting at offset ${String(start)}, were not exposed as entries.`;
  expect(snapshot.coverage).toMatchObject({ status: "unknown" });
  expect(snapshot.limitations).toContain(message);
  const kernel = snapshot.occurrences.find(
    (row) => row.logical_path === "images/kernel.bin",
  );
  const offset = kernel?.source_location?.offset ?? -1;
  expect(kernel).toMatchObject({
    declared_size: GAP_DATA.length,
    source_location: { offset: store + gap },
  });
  expect(file.subarray(offset, offset + GAP_DATA.length).equals(GAP_DATA)).toBe(
    true,
  );
});

it.each([
  ["flush image data", 0],
  ["the zero fill mkimage -p leaves before the image data", 4096],
])("keeps a position-mode FIT with %s complete", async (_name, gap) => {
  const { file } = positionedKernel(gap);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit("position.itb", file),
  );
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
  expect(
    snapshot.limitations.some((line) =>
      line.includes("between the FIT devicetree and its external image data"),
    ),
  ).toBe(false);
});

it.each([0, 1])(
  "checks devicetree alignment bytes before the first external image (value %s)",
  async (value) => {
    const { file, store } = positionedKernel(16);
    const start = store + 1;
    const bytes = withTotalsize(file, start);
    bytes[start] = value;
    const snapshot = await scanCanonicalArtifactInventory(
      await writeFit("devicetree-alignment.itb", bytes),
    );
    expect(snapshot.coverage).toMatchObject({
      status: value === 0 ? "complete" : "unknown",
    });
    if (value !== 0)
      expect(snapshot.limitations).toContain(
        `15 byte(s) between the FIT devicetree and its external image data, starting at offset ${String(start)}, were not exposed as entries.`,
      );
  },
);

it("keeps FIT coverage unknown when a zero-fill check stops at early EOF", async () => {
  const { file } = positionedKernel(16);
  const start = file.readUInt32BE(4);
  const path = await writeFit("short-gap-read.itb", file);
  const descriptor = await openRegularFile(path, { symlinks: "reject" });
  const reader = new FitArtifactReader(path, descriptor);
  const read = descriptor.handle.read.bind(descriptor.handle);
  let observedGapRead = false;
  vi.spyOn(descriptor.handle, "read").mockImplementation(
    async (...args: unknown[]) => {
      if (args[3] === BigInt(start)) {
        observedGapRead = true;
        return { bytesRead: 0, buffer: Buffer.alloc(0) };
      }
      return Reflect.apply(read, descriptor.handle, args);
    },
  );
  try {
    const result = await collectEntriesWithCoverage(reader);
    expect(observedGapRead).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.coverage).toContainEqual(
      expect.objectContaining({
        status: "unknown",
        limitations: expect.arrayContaining([
          expect.stringContaining(`starting at offset ${String(start)}`),
        ]),
      }),
    );
  } finally {
    await reader.close();
    await descriptor.handle.close();
  }
});

it("reports a gap between two external images as unknown coverage", async () => {
  const first = Buffer.from("first image payload", "latin1");
  const second = Buffer.from("second image payload", "latin1");
  const build = (positions: [number, number]) =>
    fitFixture({
      images: [
        {
          name: "first",
          data: first,
          properties: {
            "data-position": cells(positions[0] ?? 0),
            "data-size": cells(first.length),
          },
        },
        {
          name: "second",
          data: second,
          properties: {
            "data-position": cells(positions[1] ?? 0),
            "data-size": cells(second.length),
          },
        },
      ],
      mode: "position",
    });
  const store = Math.ceil(build([0, 0]).readUInt32BE(4) / 4) * 4;
  const positions: [number, number] = [store, store + first.length + 64];
  const placed = build(positions);
  const file = Buffer.alloc((positions[1] ?? 0) + second.length);
  placed.copy(file, 0, 0, store);
  first.copy(file, positions[0] ?? 0);
  second.copy(file, positions[1] ?? 0);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit("between-images-gap.itb", file),
  );
  const message = `64 byte(s) between the FIT devicetree and its external image data, starting at offset ${String(store + first.length)}, were not exposed as entries.`;
  expect(snapshot.coverage).toMatchObject({ status: "unknown" });
  expect(snapshot.limitations).toContain(message);
  const paths = snapshot.occurrences.map((row) => row.logical_path);
  expect(paths).toContain("images/first.bin");
  expect(paths).toContain("images/second.bin");
});

const alignedImagePair = (padding: number) => {
  const first = Buffer.from("first image payload", "latin1");
  const second = Buffer.from("second image payload", "latin1");
  const build = (positions: [number, number]) =>
    fitFixture({
      images: [
        {
          name: "first",
          data: first,
          properties: {
            "data-position": cells(positions[0]),
            "data-size": cells(first.length),
          },
        },
        {
          name: "second",
          data: second,
          properties: {
            "data-position": cells(positions[1]),
            "data-size": cells(second.length),
          },
        },
      ],
      mode: "position",
    });
  const store = Math.ceil(build([0, 0]).readUInt32BE(4) / 4) * 4;
  const aligned = Math.ceil((store + first.length) / 4) * 4;
  const placed = build([store, aligned]);
  const file = Buffer.alloc(aligned + second.length, padding);
  placed.copy(file, 0, 0, store);
  first.copy(file, store);
  second.copy(file, aligned);
  return {
    file,
    padStart: store + first.length,
    padBytes: aligned - store - first.length,
  };
};

it("keeps mkimage's zero alignment padding between external images complete", async () => {
  const { file, padBytes } = alignedImagePair(0);
  expect(padBytes).toBe(1);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit("aligned-pair.itb", file),
  );
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
});

const blockAlignedFit = (
  block: number,
  {
    images = 2,
    totalsizeSlack = 0,
    storeOffset = 0,
    secondOffset = 0,
    position,
  }: {
    images?: number;
    totalsizeSlack?: number;
    storeOffset?: number;
    secondOffset?: number;
    position?: number;
  } = {},
) => {
  const upTo = (value: number) => Math.ceil(value / block) * block;
  const names = ["first", "second"].slice(0, images);
  const data = Buffer.from("ok", "latin1");
  const offset = (index: number) =>
    index * upTo(data.length) + (index === 1 ? secondOffset : 0);
  const fdt = fitFixture({
    images: names.map((name, index) => ({
      name,
      data: Buffer.alloc(0),
      properties: {
        ...(position === undefined
          ? { "data-offset": cells(storeOffset + offset(index)) }
          : { "data-position": cells(position + offset(index)) }),
        "data-size": cells(data.length),
      },
    })),
    mode: position === undefined ? "offset" : "position",
  });
  const totalsize = upTo(fdt.readUInt32BE(4)) + totalsizeSlack;
  const store = position ?? totalsize + storeOffset;
  const file = Buffer.alloc(store + offset(images - 1) + upTo(data.length));
  fdt.copy(file);
  names.forEach((_, index) => data.copy(file, store + offset(index)));
  return {
    file: withTotalsize(file, totalsize),
    totalsize,
    firstEnd: store + data.length,
    lastEnd: store + offset(images - 1) + data.length,
  };
};

it.each([
  { block: 8 },
  { block: 512 },
  { block: 4096 },
  { block: 512, position: 0x1100 },
])(
  "keeps zero padding from mkimage -B complete: %o",
  async ({ block, ...options }) => {
    const { file } = blockAlignedFit(block, options);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeFit("block-aligned.itb", file),
    );
    expect(snapshot.coverage).toMatchObject({ status: "complete" });
    expect(snapshot.limitations.join("\n")).not.toContain("not exposed");
  },
);

const unexposedStarts = async (file: Buffer) => {
  const { coverage, limitations } = await scanCanonicalArtifactInventory(
    await writeFit("block-unaligned.itb", file),
  );
  expect(coverage).toMatchObject({ status: "unknown" });
  return limitations
    .flatMap((text) => {
      const start = /starting at offset (\d+), were not exposed/u.exec(
        text,
      )?.[1];
      return start === undefined ? [] : [Number(start)];
    })
    .sort((left, right) => left - right);
};

it.each([
  ["a devicetree size off the block", { totalsizeSlack: 4 }],
  ["a skipped block between images", { secondOffset: 512 }],
  ["an image off the block", { secondOffset: 4 }],
])("reports zero gaps of a FIT with %s", async (_, options) => {
  const { file, firstEnd, lastEnd } = blockAlignedFit(512, options);
  expect(await unexposedStarts(file)).toEqual([firstEnd, lastEnd]);
});

it("reports an empty block before the first image of a block-aligned FIT", async () => {
  const { file, totalsize } = blockAlignedFit(512, { storeOffset: 512 });
  expect(await unexposedStarts(file)).toEqual([totalsize]);
});

it("reports a block-sized zero tail after a single external image", async () => {
  const { file, lastEnd } = blockAlignedFit(512, { images: 1 });
  expect(await unexposedStarts(file)).toEqual([lastEnd]);
});

it("reports a changed or resized gap in a block-aligned FIT", async () => {
  const { file, firstEnd, lastEnd } = blockAlignedFit(512);
  const changed = Buffer.from(file);
  changed[firstEnd + 100] = 1;
  expect(await unexposedStarts(changed)).toEqual([firstEnd]);
  for (const resized of [
    file.subarray(0, -1),
    Buffer.concat([file, Buffer.alloc(1)]),
    Buffer.concat([file, Buffer.alloc(512)]),
  ])
    expect(await unexposedStarts(resized)).toEqual([lastEnd]);
});

it("reports non-zero bytes in the alignment padding between external images", async () => {
  const { file, padStart, padBytes } = alignedImagePair(0x5a);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFit("dirty-pair.itb", file),
  );
  expect(snapshot.coverage).toMatchObject({ status: "unknown" });
  expect(snapshot.limitations).toContain(
    `${String(padBytes)} byte(s) between the FIT devicetree and its external image data, starting at offset ${String(padStart)}, were not exposed as entries.`,
  );
});
