import { expect, it } from "vitest";

import { DESKTOP_VIEW_DEFAULTS } from "../../domain/desktop/desktopViewPolicy.js";
import { zipArchive } from "../../domain/desktop/zipArchive.fixture.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { scanZipDirectory } from "../../domain/desktop/zipDirectory.js";
import { readZipMemberBytes, readZipView } from "./DesktopZipView.js";

it("returns the inflated bytes of a deflate member", async () => {
  const text = "kept-value";
  const read = await readZipMemberBytes(
    zipArchive([{ name: "profile.txt", data: text }]),
  );
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  expect(read.value.map((member) => member.name)).toEqual(["profile.txt"]);
  expect(Buffer.from(read.value[0]?.bytes ?? []).toString()).toBe(text);
});

const signature = Buffer.from([0x50, 0x4b, 0x05, 0x05, 2, 0, 0x11, 0x22]);
const members = [
  { name: "folder/", method: 0 },
  { name: "folder/profile.txt", data: "hello" },
];

it("requires an exact suffix for a directory with no records", () => {
  expect(scanZipDirectory(zipArchive([], signature), 0)).toMatchObject({
    count: 0,
    centralRecordCount: 0,
  });
  expect(
    scanZipDirectory(zipArchive([], signature.subarray(0, -1)), 0),
  ).toBeUndefined();
});

it("keeps the member bytes and excludes the directory signature from both counts", async () => {
  const signed = zipArchive(members, signature);
  expect(scanZipDirectory(signed, 1)).toMatchObject({
    count: 1,
    centralRecordCount: 2,
  });
  const read = await readZipMemberBytes(signed);
  expect(
    read.ok &&
      read.value.map(({ name, bytes }) => [
        name,
        Buffer.from(bytes).toString(),
      ]),
  ).toEqual([["folder/profile.txt", "hello"]]);
});

it.each([
  ["short header", signature.subarray(0, 5)],
  ["different record", Buffer.alloc(6)],
  ["short payload", signature.subarray(0, -1)],
  ["extra byte", Buffer.concat([signature, Buffer.alloc(1)])],
  ["second signature", Buffer.concat([signature, signature])],
] as const)("refuses a directory suffix with a %s", async (_, suffix) => {
  const bytes = zipArchive(members, suffix);
  expect(scanZipDirectory(bytes, 0)).toBeUndefined();
  expect(await readZipMemberBytes(bytes)).toEqual({
    ok: false,
    error: "not a readable zip archive",
  });
});

it("returns a deflate member marked with the MS-DOS directory bit", async () => {
  const text = "kept-value";
  const read = await readZipMemberBytes(
    zipArchive([{ name: "profile.txt", data: text, external: 0x10 }]),
  );
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  expect(read.value.map((member) => member.name)).toEqual(["profile.txt"]);
  expect(Buffer.from(read.value[0]?.bytes ?? []).toString()).toBe(text);
});

it("reads a member whose local header omits its CRC32", async () => {
  const archive = zipArchive([{ name: "profile.txt", data: "kept-value" }]);
  archive.writeUInt32LE(0, 14);
  const read = await readZipMemberBytes(archive);
  expect(read.ok && read.value.map(({ name }) => name)).toEqual([
    "profile.txt",
  ]);
  expect(JSON.stringify(await readZipView(archive))).toContain("kept-value");
});

it("refuses a local member the central directory does not list", async () => {
  const read = await readZipMemberBytes(
    zipArchive([
      { name: "hidden.txt", data: "secret", listed: false },
      { name: "profile.txt", data: "hello" },
    ]),
  );
  expect(read).toEqual({
    ok: false,
    error: "not a readable zip archive",
  });
});

it("refuses a listing past the file budget instead of skipping the rest", async () => {
  const read = await readZipMemberBytes(
    zipArchive([
      { name: "a.txt", data: "one" },
      { name: "b.txt", data: "two" },
    ]),
    { policy: { ...DESKTOP_VIEW_DEFAULTS, zip_entries: 1 } },
  );
  expect(read).toEqual({
    ok: false,
    error: "lists 2 files, and the scan reads 1",
  });
});

it("bounds complete member accounting without collecting claims for an ordinary listing", async () => {
  const archive = zipArchive([
    { name: "folder/", method: 0 },
    { name: "folder/a.txt", data: "value" },
  ]);
  const listing = scanZipDirectory(archive, 1);
  expect(listing).toMatchObject({ count: 1, centralRecordCount: 2 });
  expect(listing).not.toHaveProperty("memberCoverage");

  const policy = { ...DESKTOP_VIEW_DEFAULTS, zip_entries: 1 };
  expect(await readZipMemberBytes(archive, { policy })).toEqual({
    ok: false,
    error: "lists 2 central directory records, and the scan reads 1",
  });
  const complete = await readZipMemberBytes(archive, {
    policy: { ...policy, zip_entries: 2 },
  });
  expect(complete).toMatchObject({
    ok: true,
    value: [{ name: "folder/a.txt" }],
  });
});

it("reports a cancelled member read", async () => {
  const controller = new AbortController();
  const reason = { code: "EACCES", source: "caller" };
  controller.abort(reason);
  const failure: unknown = await readZipMemberBytes(
    zipArchive([{ name: "a.txt", data: "one" }]),
    { signal: controller.signal },
  ).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  if (!(failure instanceof ArtifactReaderFailure)) return;
  expect(failure.reason).toBe("cancelled");
  expect(failure.cause).toBe(reason);
});
