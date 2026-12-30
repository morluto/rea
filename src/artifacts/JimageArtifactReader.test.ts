import { text } from "node:stream/consumers";

import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  artifactPreparationRecoveryCases,
  artifactSourcePreparationBoundaryCases,
  boundedArchiveStreamCases,
} from "../../tests/fixtures/artifactReaderLifecycle.js";
import { buildJimage, type JimageMember } from "../../tests/fixtures/jimage.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { DEFAULT_JIMAGE_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import type { ArtifactReaderTraversal } from "../resources/index.js";
import { bufferByteSource } from "../domain/byteSource.js";
import { readJimageHeader, readJimageIndex } from "./JimageStructures.js";
import { JimageArtifactReader } from "./JimageArtifactReader.js";

const withReader = async <T>(
  bytes: Buffer,
  use: (reader: JimageArtifactReader) => Promise<T>,
  limits = DEFAULT_JIMAGE_READER_LIMITS,
): Promise<T> => {
  const reader = closedAfterTest(
    new JimageArtifactReader(
      await createTestTempFile("rea-jimage-", "modules", bytes),
      undefined,
      limits,
    ),
  );
  return await use(reader);
};

const inventory = (bytes: Buffer) =>
  withReader(bytes, async (reader) => {
    let coverage: ArtifactReaderTraversal | undefined;
    const contents: Record<string, string> = {};
    for await (const entry of reader.entries(undefined, {
      onCoverage: (observed) => {
        coverage = observed;
      },
    }))
      contents[entry.path] = await text(await reader.open(entry));
    return { contents, coverage, metadata: reader.formatMetadata() };
  });

const refusal = (bytes: Buffer, limits = DEFAULT_JIMAGE_READER_LIMITS) =>
  withReader(
    bytes,
    async (reader) => {
      for (const entry of await collectEntries(reader))
        await text(await reader.open(entry));
      return undefined;
    },
    limits,
  ).catch((cause: unknown) => cause);

const members: readonly JimageMember[] = [
  { module: "java.base", path: "java/lang/Object.class", data: "object" },
  { module: "java.base", path: "module-info.class", data: "info" },
  { module: "java.sql", path: "META-INF/services", data: "" },
];
const contents = {
  "java.base/java/lang/Object.class": "object",
  "java.base/module-info.class": "info",
  "java.sql/META-INF/services": "",
};
const complete = { status: "complete", limitations: [] };

describe("JimageArtifactReader", () => {
  it("distinguishes a truncated index from a short read inside the measured image", async () => {
    const bytes = buildJimage(members);
    const source = bufferByteSource(bytes);
    const header = await readJimageHeader(source);
    const short = bufferByteSource(bytes.subarray(0, header.indexBytes - 1), 0);
    await expect(readJimageHeader(short)).rejects.toMatchObject({
      parseFailure: { kind: "truncated", field: "index" },
    });
    await expect(
      readJimageIndex({ ...short, size: source.size }, header, {
        limits: DEFAULT_JIMAGE_READER_LIMITS,
        signal: undefined,
      }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  });

  it.each([true, false])(
    "lists module resources and counts lookup records (little endian: %s)",
    async (little) => {
      const observed = await inventory(
        buildJimage(members, { little, tree: true, unusedSlots: 1 }),
      );
      expect(observed).toMatchObject({
        contents,
        coverage: complete,
        metadata: {
          kind: "jimage",
          major_version: 1,
          minor_version: 0,
          byte_order: little ? "little" : "big",
          declared_resource_count: 6,
          payload_entry_count: 3,
          tree_record_count: 3,
          modules: ["java.base", "java.sql"],
        },
      });
    },
  );

  it.each([true, false])(
    "inflates zip resources (little endian: %s)",
    async (little) => {
      const data = "public class ".repeat(20_000);
      const image = buildJimage(
        [{ module: "app", path: "Main.class", data, decompressor: "zip" }],
        { little },
      );
      await withReader(image, async (reader) => {
        const [entry] = await collectEntries(reader);
        expect(entry).toMatchObject({
          declaredSize: data.length,
          byteLength: entry!.compressedSize,
        });
        expect(entry!.compressedSize).toBeLessThan(data.length);
        expect(await text(await reader.open(entry!))).toBe(data);
      });
    },
  );

  it.each([
    { decompressor: "compact-cp", named: '"compact-cp" decompressor were' },
    {
      decompressor: "zip",
      intermediateSize: 3,
      named: "declared output size differs from the resource size",
    },
    {
      decompressor: "zip",
      terminal: false,
      named: "not marked as the final stage",
    },
  ])(
    "lists a resource it cannot decode: $named",
    async ({ named, ...stored }) => {
      await withReader(
        buildJimage(
          [{ module: "app", path: "A.class", data: "x", ...stored }],
          { little: false },
        ),
        async (reader) => {
          const [entry] = await collectEntries(reader);
          expect(entry?.path).toBe("app/A.class");
          await expect(reader.open(entry!)).rejects.toMatchObject({
            reason: "unavailable",
            limitation: expect.stringContaining(named),
            traversal: { status: "unknown" },
          });
        },
      );
    },
  );

  it("reads version 1.1 preview flags and reports attributes it does not know", async () => {
    const image = (attributes: Record<number, number>) =>
      buildJimage([{ ...members[0]!, attributes }], { version: [1, 1] });
    expect(await inventory(image({ 8: 1 }))).toMatchObject({
      coverage: complete,
      metadata: { minor_version: 1 },
    });
    expect((await inventory(image({ 9: 1 }))).coverage).toEqual({
      status: "unknown",
      limitations: [expect.stringContaining("1 resource(s) carry location")],
    });
  });

  it("leaves coverage unknown for bytes and counts nothing accounts for", async () => {
    const image = buildJimage(members, { resourceCount: 5 });
    const observed = await inventory(
      Buffer.concat([image, Buffer.from("hidden")]),
    );
    expect(observed).toMatchObject({
      contents,
      coverage: {
        status: "unknown",
        limitations: [
          "The header declares 5 resource(s), but its table describes 3.",
          expect.stringContaining(
            `6 byte(s) in 1 range(s), the first at offset ${String(image.length)},`,
          ),
        ],
      },
    });
    expect(
      (await inventory(buildJimage(members, { tree: true, treeRoot: [1, 2] })))
        .coverage?.limitations,
    ).toEqual([expect.stringContaining("8 byte(s) in 1 range(s)")]);
  });

  it("needs both lookup roots before it accounts for the trailing record", async () => {
    const image = buildJimage(members, { tree: true });
    const renamed = Buffer.from(image);
    renamed.write("x", image.indexOf("/modules\0") + 1);
    expect((await inventory(renamed)).coverage).toEqual({
      status: "unknown",
      limitations: [expect.stringContaining("8 byte(s) in 1 range(s)")],
    });
  });

  it("charges every decoded name, including decompressor names, to the directory budget", async () => {
    const name = "d".repeat(3000);
    const image = buildJimage([
      { module: "app", path: "A.class", data: "x", decompressor: name },
    ]);
    const directory_bytes = image.length + 4000;
    await withReader(
      image,
      async (reader) => {
        const [entry] = await collectEntries(reader);
        await expect(reader.open(entry!)).rejects.toMatchObject({
          readerLimit: { parameter: "artifact_limits.jimage.directory_bytes" },
        });
      },
      { ...DEFAULT_JIMAGE_READER_LIMITS, directory_bytes },
    );
    await withReader(image, async (reader) => {
      const [entry] = await collectEntries(reader);
      await expect(reader.open(entry!)).rejects.toMatchObject({
        reason: "unavailable",
        limitation: expect.stringContaining(`"${"d".repeat(64)}…"`),
      });
    });
  });

  it("reads names of any length its table holds", async () => {
    const path = "p".repeat(70_000);
    expect(
      (await inventory(buildJimage([{ module: "app", path, data: "x" }])))
        .contents,
    ).toEqual({ [`app/${path}`]: "x" });
  });

  it("keeps a failed read of compressed content when cancellation overlaps it", async () => {
    const path = await createTestTempFile(
      "rea-jimage-",
      "modules",
      buildJimage([{ path: "a", data: "bytes", decompressor: "zip" }]),
    );
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new JimageArtifactReader(path, admitted);
    const controller = new AbortController();
    const failure = new Error("member read failed");
    try {
      const [entry] = await collectEntries(reader);
      const stream = await reader.open(entry!, controller.signal);
      vi.spyOn(admitted.handle, "read").mockImplementation((async () => {
        controller.abort(new Error("caller cancelled"));
        throw failure;
      }) as typeof admitted.handle.read);
      await expect(text(stream)).rejects.toBe(failure);
    } finally {
      vi.restoreAllMocks();
      await reader.close();
      await admitted.handle.close();
    }
  });

  it("names the damaged part of a cut or inconsistent image", async () => {
    const image = buildJimage(members);
    expect(await refusal(image.subarray(0, 27))).toMatchObject({
      parseFailure: {
        kind: "truncated",
        field: "header",
        extent: { availableBytes: 27, requiredBytes: 28 },
      },
    });
    expect(await refusal(image.subarray(0, 60))).toMatchObject({
      parseFailure: { kind: "truncated", field: "index" },
    });
    expect(await refusal(image.subarray(0, -1))).toMatchObject({
      parseFailure: { kind: "truncated", field: "resource" },
    });
    expect(
      await refusal(buildJimage(members, { version: [2, 0] })),
    ).toMatchObject({ parseFailure: { kind: "unsupported" } });
    const outside = Buffer.from(image);
    outside.writeUInt32LE(0xffff, 28 + members.length * 4);
    expect(await refusal(outside)).toMatchObject({
      parseFailure: { kind: "malformed" },
    });
    expect(
      await refusal(
        buildJimage([{ ...members[0]!, attributes: { 3: 0xffff } }]),
      ),
    ).toMatchObject({ parseFailure: { kind: "malformed" } });
  });

  it("refuses zip content that does not match its declared size", async () => {
    const stored: JimageMember = {
      module: "app",
      path: "A.class",
      data: "contents",
      decompressor: "zip",
    };
    const image = buildJimage([stored]);
    const corrupt = Buffer.from(image);
    corrupt.fill(0xff, corrupt.length - 4);
    expect(await refusal(corrupt)).toMatchObject({
      parseFailure: { kind: "malformed" },
    });
    for (const size of [7, 9])
      expect(
        await refusal(
          buildJimage([
            { ...stored, intermediateSize: size, attributes: { 7: size } },
          ]),
        ),
      ).toMatchObject({ parseFailure: { kind: "malformed" } });
    const header = image.indexOf(Buffer.from([0xfa, 0xfa, 0xfe, 0xca]));
    image.writeUInt32LE(0, header);
    expect(await refusal(image)).toMatchObject({
      parseFailure: { kind: "malformed" },
    });
  });

  it("refuses an index or directory above its admission", async () => {
    const image = buildJimage(members);
    const limits = DEFAULT_JIMAGE_READER_LIMITS;
    expect(await refusal(image, { ...limits, index_bytes: 1 })).toMatchObject({
      readerLimit: { parameter: "artifact_limits.jimage.index_bytes" },
    });
    expect(
      await refusal(image, { ...limits, directory_bytes: 1024 }),
    ).toMatchObject({
      readerLimit: { parameter: "artifact_limits.jimage.directory_bytes" },
    });
  });
});

artifactSourcePreparationBoundaryCases({
  label: "jimage",
  image: () => buildJimage([{ path: "a", data: "x" }]),
  createReader: (path, admitted) => new JimageArtifactReader(path, admitted),
});

artifactPreparationRecoveryCases({
  image: () => buildJimage([{ path: "a", data: "x" }]),
  createReader: (path, admitted) => new JimageArtifactReader(path, admitted),
});

boundedArchiveStreamCases(
  buildJimage,
  (path, admitted) => new JimageArtifactReader(path, admitted),
);
