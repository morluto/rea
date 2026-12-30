import { expect, it } from "vitest";

import {
  DESKTOP_VIEW_DEFAULTS,
  type DesktopViewPolicy,
} from "../../domain/desktop/desktopViewPolicy.js";
import { zipArchive } from "../../domain/desktop/zipArchive.fixture.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { scanZipDirectory } from "../../domain/desktop/zipDirectory.js";
import { readZipMemberBytes, readZipView } from "./DesktopZipView.js";

const member = (name: string, text: string) => ({
  name,
  bytes: new TextEncoder().encode(text),
});
const files = zipArchive([
  { name: "a.txt", data: "one" },
  { name: "b.txt", data: "two", external: 0x10 },
]);
const readFiles = (limits: Partial<DesktopViewPolicy>) =>
  readZipMemberBytes(files, {
    policy: { ...DESKTOP_VIEW_DEFAULTS, ...limits },
  });

it("inflates both files at the byte limit, including a file with the MS-DOS directory bit", async () => {
  expect(await readFiles({ zip_bytes: 6 })).toEqual({
    ok: true,
    value: [member("a.txt", "one"), member("b.txt", "two")],
  });
  expect(await readFiles({ zip_bytes: 5 })).toEqual({
    ok: false,
    error: "b.txt: past the 5 bytes read from one archive",
  });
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
  expect(await readZipMemberBytes(signed)).toEqual({
    ok: true,
    value: [member("folder/profile.txt", "hello")],
  });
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

it("reads a member whose local header omits its CRC32", async () => {
  const archive = zipArchive([{ name: "profile.txt", data: "kept-value" }]);
  archive.writeUInt32LE(0, 14);
  expect(await readZipMemberBytes(archive)).toEqual({
    ok: true,
    value: [member("profile.txt", "kept-value")],
  });
  const view = await readZipView(archive);
  if (!view.ok) throw new Error(view.error);
  expect(view.value).toMatchObject({
    entries: [
      {
        name: "profile.txt",
        view: { lines: ["kept-value"] },
        view_error: null,
      },
    ],
  });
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
  expect(await readFiles({ zip_entries: 1 })).toEqual({
    ok: false,
    error: "lists 2 files, and the scan reads 1",
  });
});

it("bounds complete member accounting without collecting claims for an ordinary listing", async () => {
  const archive = zipArchive(members);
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
    value: [{ name: "folder/profile.txt" }],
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
