import { expect, it } from "vitest";
import { BinaryFormatFailure } from "../binaryContainer.js";
import { readBinaryContainer } from "./readBinaryContainer.js";

const failureFor = (bytes: Buffer): BinaryFormatFailure => {
  try {
    readBinaryContainer(bytes, "inspect_binary");
    throw new Error("Expected an ELF container failure");
  } catch (cause) {
    expect(cause).toBeInstanceOf(BinaryFormatFailure);
    return cause as BinaryFormatFailure;
  }
};

it("reports a file holding only the ELF magic as truncated", () => {
  const failure = failureFor(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  expect(failure.kind).toBe("truncated");
  expect(failure.message).toBe(
    "Native directory range is truncated or outside the file",
  );
  expect(failure.failure).toMatchObject({
    kind: "truncated",
    offset: 0,
    extent: { availableBytes: 4, requiredBytes: 64 },
  });
});

it("reports an ELF identification cut before the fixed header as truncated", () => {
  const identification = Buffer.alloc(16);
  identification.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  const failure = failureFor(identification);
  expect(failure.kind).toBe("truncated");
  expect(failure.failure).toMatchObject({
    kind: "truncated",
    offset: 0,
    extent: { availableBytes: 16, requiredBytes: 64 },
  });
});

it("reports an ELF section table past the file end as truncated", () => {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(0x3e, 18);
  header.writeUInt32LE(1, 20);
  header.writeBigUInt64LE(64n, 40);
  header.writeUInt16LE(64, 52);
  header.writeUInt16LE(64, 58);
  header.writeUInt16LE(1, 60);
  const failure = failureFor(header);
  expect(failure.kind).toBe("truncated");
  expect(failure.message).toContain("truncated ELF section header table");
});
