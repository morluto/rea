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
