import { expect, it } from "vitest";
import { bufferByteSource } from "../byteSource.js";
import {
  readBinaryContainer,
  readBinaryContainerFromReader,
} from "./readBinaryContainer.js";

const magic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

const identification = (elfClass: number) => {
  const bytes = Buffer.alloc(16);
  bytes.set(magic);
  bytes.set([elfClass, 1, 1], 4);
  return bytes;
};

it.each([
  { bytes: magic, field: "identification", requiredBytes: 16 },
  { bytes: identification(1), field: "header", requiredBytes: 52 },
  { bytes: identification(2), field: "header", requiredBytes: 64 },
])(
  "reports a cut ELF $field with its known extent",
  async ({ bytes, field, requiredBytes }) => {
    const failure = {
      kind: "truncated",
      format: "elf",
      field,
      offset: 0,
      extent: { availableBytes: bytes.length, requiredBytes },
    };
    expect(() => readBinaryContainer(bytes, "inspect_binary")).toThrow(
      expect.objectContaining({ failure: expect.objectContaining(failure) }),
    );
    await expect(
      readBinaryContainerFromReader(
        bufferByteSource(bytes),
        "inspect_binary",
        async () => {},
      ),
    ).rejects.toMatchObject({ failure });
  },
);

it("preserves an invalid class as malformed after reading the ELF identification", () => {
  expect(() =>
    readBinaryContainer(identification(3), "inspect_binary"),
  ).toThrow(
    expect.objectContaining({
      message: "unsupported ELF class",
      failure: expect.objectContaining({ kind: "malformed" }),
    }),
  );
});
