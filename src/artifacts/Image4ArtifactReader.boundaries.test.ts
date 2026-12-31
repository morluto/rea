import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { openRegularFile } from "../filesystem/RegularFile.js";
import {
  IMAGE4_MAX_DEPTH,
  IMAGE4_MAX_ELEMENTS,
  IMAGE4_MAX_NESTED_BYTES,
  IMAGE4_MAX_PROPERTIES,
  IMAGE4_MAX_STRING_BYTES,
} from "../domain/apple/image4.js";
import {
  ia5,
  im4m,
  im4p,
  integer,
  property,
  sequence,
} from "../domain/apple/image4.fixture.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { Image4ArtifactReader } from "./Image4ArtifactReader.js";

const read = async (bytes: Buffer) => {
  const reader = closedAfterTest(
    new Image4ArtifactReader(
      await createTestTempFile("rea-img4-boundary-", "image.img4", bytes),
    ),
  );
  const { entries, coverage } = await collectEntriesWithCoverage(reader);
  return {
    entries,
    coverage: coverage[0],
    metadata: reader.formatMetadata(),
  };
};

it("refuses a container cut short as truncated", async () => {
  await expect(read(im4p().subarray(0, 12))).rejects.toMatchObject({
    parseFailure: { kind: "truncated", format: "apple-img4" },
  });
});

it("refuses a high-tag-number form for a low tag number as malformed", async () => {
  await expect(
    read(sequence(ia5("IM4P"), Buffer.from([0x1f, 0x01, 0x00]))),
  ).rejects.toMatchObject({
    parseFailure: { kind: "malformed", format: "apple-img4" },
  });
});

it("refuses the DER depth allowance", async () => {
  let inner = sequence();
  for (let count = 0; count < IMAGE4_MAX_DEPTH + 1; count += 1)
    inner = sequence(inner);
  await expect(read(sequence(ia5("IM4P"), inner))).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    fixedAllowance: {
      name: "The Image4 DER depth allowance",
      limit: IMAGE4_MAX_DEPTH,
      unit: "levels",
    },
  });
});

it("refuses the DER element allowance", async () => {
  const empties = Buffer.alloc(IMAGE4_MAX_ELEMENTS * 2);
  for (let index = 0; index < IMAGE4_MAX_ELEMENTS; index += 1) {
    empties[index * 2] = 0x30;
    empties[index * 2 + 1] = 0;
  }
  await expect(read(sequence(ia5("IM4P"), empties))).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    fixedAllowance: {
      name: "The Image4 DER element allowance",
      limit: IMAGE4_MAX_ELEMENTS,
      unit: "elements",
    },
  });
});

it("refuses the property allowance", async () => {
  const properties = Array.from(
    { length: IMAGE4_MAX_PROPERTIES + 1 },
    (_, index) => property(`P${String(index).padStart(3, "0")}`, integer(1)),
  );
  await expect(read(im4m({ properties }))).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    fixedAllowance: {
      name: "The Image4 property allowance",
      limit: IMAGE4_MAX_PROPERTIES,
      unit: "properties",
    },
  });
});

it("refuses the string allowance", async () => {
  await expect(
    read(im4p({ description: "A".repeat(IMAGE4_MAX_STRING_BYTES + 1) })),
  ).rejects.toMatchObject({
    reason: "limit",
    boundary: "memory",
    fixedAllowance: {
      name: "The Image4 string allowance",
      limit: IMAGE4_MAX_STRING_BYTES,
      unit: "bytes",
    },
  });
});

it("keeps indefinite length and trailing bytes as coverage limitations", async () => {
  const indefinite = await read(im4p({ indefinite: true }));
  expect(indefinite.entries.map((entry) => entry.path)).toContain("payload");
  expect(indefinite.coverage).toMatchObject({
    status: "unknown",
    limitations: [expect.stringContaining("indefinite length")],
  });

  const trailing = await read(Buffer.concat([im4p(), Buffer.from([1, 2, 3])]));
  expect(trailing.coverage).toMatchObject({
    status: "unknown",
    limitations: [expect.stringContaining("trailing bytes")],
  });
});

it("stops an indefinite value that is not bounded by the nested parse", async () => {
  const body = Buffer.concat([
    ia5("IM4P"),
    Buffer.alloc(IMAGE4_MAX_NESTED_BYTES),
  ]);
  const bytes = Buffer.concat([Buffer.from([0x30, 0x80]), body]);
  const result = await read(bytes);
  expect(result.entries).toEqual([]);
  expect(result.coverage).toMatchObject({
    status: "unknown",
    limitations: [expect.stringContaining("indefinite length")],
  });
  expect(result.metadata).toMatchObject({
    trailing_bytes: null,
    payload: null,
    manifest: null,
  });
});

it.each([
  {
    label: "prefix read",
    bytes: () => im4p(),
    failOnCall: 1,
    partialBytes: 4,
    expectNonZeroOffset: false,
  },
  {
    label: "follow-up header read",
    bytes: () => im4p(),
    failOnCall: 2,
    partialBytes: 1,
    expectNonZeroOffset: false,
  },
  {
    label: "non-zero offset child read",
    bytes: () => im4p({ payload: Buffer.alloc(IMAGE4_MAX_NESTED_BYTES + 16) }),
    failOnCall: 3,
    partialBytes: 1,
    expectNonZeroOffset: true,
  },
])(
  "classifies a short $label inside the admitted size as read-coverage integrity",
  async ({ bytes, failOnCall, partialBytes, expectNonZeroOffset }) => {
    const path = await createTestTempFile(
      "rea-img4-short-read-",
      "image.im4p",
      bytes(),
    );
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new Image4ArtifactReader(path, admitted);
    const originalRead = admitted.handle.read.bind(admitted.handle);
    let calls = 0;
    let injectedOffset: number | null | undefined;
    let injectedLength: number | undefined;
    const readSpy = vi
      .spyOn(admitted.handle, "read")
      .mockImplementation((async (
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        calls += 1;
        if (calls === failOnCall) {
          injectedOffset = position;
          injectedLength = length;
          return originalRead(
            buffer,
            offset,
            Math.min(partialBytes, length),
            position,
          );
        }
        if (calls > failOnCall) {
          return { bytesRead: 0, buffer };
        }
        return originalRead(buffer, offset, length, position);
      }) as typeof admitted.handle.read);
    let failure: unknown;
    try {
      failure = await collectEntriesWithCoverage(reader).then(
        () => undefined,
        (cause: unknown) => cause,
      );
    } finally {
      readSpy.mockRestore();
      await reader.close();
      await admitted.handle.close();
    }
    expect(admitted.handle.fd).toBe(-1);
    expect(typeof injectedOffset).toBe("number");
    if (expectNonZeroOffset) {
      expect(injectedOffset).toBeGreaterThan(0);
    } else {
      expect(injectedOffset).toBe(0);
    }
    expect(injectedLength).toBeGreaterThan(partialBytes);
    expect(failure).toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
      message: expect.stringContaining(
        `byte offset ${String(injectedOffset)} returned ${String(partialBytes)} ${partialBytes === 1 ? "byte" : "bytes"} instead of ${String(injectedLength)}`,
      ),
    });
  },
);
