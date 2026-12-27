import { expect, it } from "vitest";

import { inspectKeyedArchiveBytes } from "../../fixtures/keyedArchiveInspection.js";

const tableWidths = {
  supported:
    "YnBsaXN0MDDUAQIDBAUGBwpZJGFyY2hpdmVyWCR2ZXJzaW9uWCRvYmplY3RzVCR0b3BfEA9OU0tleWVkQXJjaGl2ZXISAAGGoKIICVUkbnVsbFV2YWx1ZdELDFRyb290gAEIERskLTJESUxSWFtgAAAAAAAAAQEAAAAAAAAADQAAAAAAAAAAAAAAAAAAAGI=",
  offsetWidth3:
    "YnBsaXN0MDDUAQIDBAUGBwpZJGFyY2hpdmVyWCR2ZXJzaW9uWCRvYmplY3RzVCR0b3BfEA9OU0tleWVkQXJjaGl2ZXISAAGGoKIICVUkbnVsbFV2YWx1ZdELDFRyb290gAEAAAgAABEAABsAACQAAC0AADIAAEQAAEkAAEwAAFIAAFgAAFsAAGAAAAAAAAADAQAAAAAAAAANAAAAAAAAAAAAAAAAAAAAYg==",
  referenceWidth3:
    "YnBsaXN0MDDUAAABAAACAAADAAAEAAAFAAAGAAAHAAAKWSRhcmNoaXZlclgkdmVyc2lvblgkb2JqZWN0c1QkdG9wXxAPTlNLZXllZEFyY2hpdmVyEgABhqCiAAAIAAAJVSRudWxsVXZhbHVl0QAACwAADFRyb290gAEIISs0PUJUWWBmbHN4AAAAAAAAAQMAAAAAAAAADQAAAAAAAAAAAAAAAAAAAHo=",
} as const;

it.each(Object.entries(tableWidths))(
  "decodes a binary plist with %s table widths",
  async (_name, encoded) => {
    const archive = await inspectKeyedArchiveBytes(
      Buffer.from(encoded, "base64"),
    );
    expect(archive.references).toContainEqual(
      expect.objectContaining({
        source: null,
        path: ["root"],
        target: 1,
        status: "resolved",
      }),
    );
    expect(archive.objects.find(({ id }) => id === 1)).toMatchObject({
      kind: "scalar",
      status: "observed",
      value: "value",
    });
  },
);

const source = Buffer.from(
  "YnBsaXN0MDBVJG51bGzUAwUGBwQICQtZJGFyY2hpdmVyXxAPTlNLZXllZEFyY2hpdmVyWCRvYmplY3RzVCR0b3BYJHZlcnNpb26iAAHRCgxUcm9vdBIAAYaggAEAAAgAAIMAAA4AABcAACEAADMAADwAAEEAAEoAAE0AAFAAAFUAAFpVaGVsbG8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAQAAAAAAAAANAAAAAAAAAAIAAAAAAAAAXA==",
  "base64",
);

const fixture = (width: number, postTable: boolean): Buffer => {
  const oldTable = 92;
  const count = 13;
  const oldEnd = oldTable + count * 3;
  const trailer = source.length - 32;
  const content = source.subarray(oldEnd, trailer);
  const table = postTable ? oldTable : oldTable + content.length;
  const result = Buffer.alloc(trailer - count * 3 + count * width + 32);
  source.copy(result, 0, 0, oldTable);
  content.copy(result, postTable ? table + count * width : oldTable);
  for (let i = 0; i < count; i += 1) {
    const value = source.readUIntBE(oldTable + i * 3, 3);
    const relocated =
      value === oldEnd ? (postTable ? table + count * width : oldTable) : value;
    result.writeUIntBE(relocated, table + i * width, width);
  }
  const newTrailer = result.length - 32;
  source.copy(result, newTrailer, trailer);
  result[newTrailer + 6] = width;
  result.writeBigUInt64BE(BigInt(table), newTrailer + 24);
  return result;
};

it.each([
  [1, true],
  [3, true],
  [4, true],
  [3, false],
] as const)(
  "preserves strings with %i-byte offsets and objects after the table: %s",
  async (width, postTable) => {
    const archive = await inspectKeyedArchiveBytes(fixture(width, postTable));
    expect(archive.objects[1]).toMatchObject({
      status: "observed",
      value: "hello",
    });
  },
);
