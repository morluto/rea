import { expect, it } from "vitest";
import { readZipMemberBytes } from "../../../src/application/desktop/DesktopZipView.js";
import {
  withZip64End,
  zipArchive,
} from "../../../src/domain/desktop/zipArchive.fixture.js";
import { expectSameFileViews } from "../../support/desktopExportPython.js";

const withComment = (archive: Buffer, comment: Buffer) => {
  const bytes = Buffer.concat([archive, comment]);
  bytes.writeUInt16LE(comment.length, archive.length - 2);
  return bytes;
};

const sample = zipArchive([
  { name: "a.txt", data: "alpha" },
  { name: "b.txt", data: "bravo" },
]);

const missing = zipArchive([]);
missing.writeUInt16LE(1, 8);
missing.writeUInt16LE(1, 10);
missing.writeUInt32LE(46, 12);

it("keeps the desktop directory when an exact-ending record lies inside its comment", async () => {
  const empty = zipArchive([]);
  const split = Buffer.from(empty);
  split.writeUInt16LE(1, 4);
  const incomplete = Buffer.alloc(46);
  incomplete.writeUInt32LE(0x02014b50);
  incomplete.writeUInt16LE(1, 28);
  const files = [
    sample,
    withComment(sample, empty),
    withComment(withZip64End(sample), split),
    withComment(withZip64End(sample, false), missing),
    withComment(sample, withComment(empty, split)),
    withComment(sample, Buffer.concat([incomplete, missing])),
    withComment(
      withZip64End(sample, false),
      Buffer.concat([Buffer.alloc(0xffff - empty.length), empty]),
    ),
  ];
  const [control, ...views] = await expectSameFileViews(
    files.map((bytes) => ({ name: "sample.FCStd", bytes })),
  );
  expect(control?.view).toMatchObject({
    entry_count: 2,
    entries: [{ name: "a.txt" }, { name: "b.txt" }],
  });
  for (const view of views) expect.soft(view).toEqual(control);
});

it("checks the directory signature extent in desktop and exported views", async () => {
  const signature = Buffer.from([0x50, 0x4b, 0x05, 0x05, 0, 0]);
  const members = [{ name: "a.txt", data: "alpha" }];
  const signed = zipArchive(members, signature);
  const [plain, classic, wide, commented, empty, ...invalid] =
    await expectSameFileViews(
      [
        zipArchive(members),
        signed,
        withZip64End(signed),
        withComment(signed, zipArchive([])),
        zipArchive([{ name: "folder/", method: 0 }], signature),
        zipArchive(members, signature.subarray(0, 5)),
        zipArchive(members, Buffer.concat([signature, Buffer.alloc(1)])),
        zipArchive(members, Buffer.from([0x50, 0x4b, 0x05, 0x05, 1, 0])),
        zipArchive(members, Buffer.alloc(6)),
        withZip64End(
          zipArchive(members, Buffer.concat([signature, signature])),
        ),
        zipArchive([{ name: "folder/", method: 0 }], Buffer.alloc(6)),
      ].map((bytes) => ({ name: "sample.FCStd", bytes })),
    );
  expect(plain?.view).toMatchObject({
    entry_count: 1,
    entries: [{ name: "a.txt" }],
  });
  for (const result of [classic, wide, commented])
    expect(result).toEqual(plain);
  expect(empty?.view).toMatchObject({ entry_count: 0 });
  for (const result of invalid) expect(result.view).toBeNull();
});

it("keeps a real empty ZIP and rejects a missing directory", async () => {
  const empty = zipArchive([]);
  const [control, commented, invalid] = await expectSameFileViews(
    [empty, withComment(empty, missing), missing].map((bytes) => ({
      name: "sample.FCStd",
      bytes,
    })),
  );
  expect(control?.view).toMatchObject({ entry_count: 0 });
  expect(commented).toEqual(control);
  expect(invalid?.view).toBeNull();
});

it("retains the original member payloads behind an empty-looking comment", async () => {
  const result = await readZipMemberBytes(withComment(sample, zipArchive([])));
  expect(result.ok).toBe(true);
  if (result.ok)
    expect(
      result.value.map(({ name, bytes }) => [
        name,
        Buffer.from(bytes).toString(),
      ]),
    ).toEqual([
      ["a.txt", "alpha"],
      ["b.txt", "bravo"],
    ]);
});
