import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { build, buildBinary } from "plist";
import { expect, it } from "vitest";

import { analyzeInterfaceBuilderBundle } from "../../../src/artifacts/apple/InterfaceBuilderAnalysis.js";
import { writeInterfaceBuilderBundle } from "../../fixtures/interfaceBuilderBundle.js";
import { inspectKeyedArchiveBytes } from "../../fixtures/keyedArchiveInspection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const archiveWithDate = (change: (bytes: Buffer, date: number) => void) => {
  const bytes = Buffer.from(
    buildBinary({
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $top: { root: { UID: 1 } },
      $objects: [
        "$null",
        {
          $class: { UID: 2 },
          exact: new Date("2001-01-01T00:00:00.100Z"),
          changed: new Date("2001-01-01T00:00:00.200Z"),
        },
        { $classname: "UIView", $classes: ["UIView", "NSObject"] },
      ],
    }),
  );
  const date = Buffer.alloc(9);
  date[0] = 0x33;
  date.writeDoubleBE(0.2, 1);
  const offset = bytes.indexOf(date);
  expect(offset).toBeGreaterThan(0);
  change(bytes, offset);
  return bytes;
};

it("reports a binary date finer than a millisecond as null in archives and nibs", async () => {
  const precise = archiveWithDate((bytes, date) =>
    bytes.writeDoubleBE(0.1005, date + 1),
  );
  const malformed = archiveWithDate((bytes, date) => {
    bytes[date] = 0x30;
  });
  const dates = {
    exact: { $plist_type: "date", iso8601: "2001-01-01T00:00:00.100Z" },
    changed: { $plist_type: "date", iso8601: null },
  };
  const unrepresented =
    /\b1 date value.*iso8601.*null.*decoder could not represent.*timestamps/iu;

  const archive = await inspectKeyedArchiveBytes(precise);
  expect(archive.objects[1]?.value).toMatchObject(dates);
  expect(archive.limitations).toContainEqual(
    expect.stringMatching(unrepresented),
  );
  await expect(inspectKeyedArchiveBytes(malformed)).rejects.toThrow(
    "binary plist date marker 0x30 is invalid",
  );

  const app = join(await createTestTempDirectory("rea-plist-dates-"), "A.app");
  const resources = await writeInterfaceBuilderBundle(
    app,
    "Fixture",
    build({ CFBundleExecutable: "Fixture" }),
  );
  await writeFile(join(resources, "Main.nib"), precise);
  await writeFile(join(resources, "Broken.nib"), malformed);
  const nibs = await analyzeInterfaceBuilderBundle({
    bundlePath: app,
    targetSha256: "a".repeat(64),
  });
  expect(
    nibs.graph.nodes.find(
      ({ attributes }) => attributes.interface_builder_object_id === "1",
    )?.attributes,
  ).toMatchObject(dates);
  expect(nibs.documents.map(({ relative_path }) => relative_path)).toEqual([
    "Contents/Resources/Main.nib",
  ]);
  expect(nibs.graph.coverage).toContainEqual(
    expect.objectContaining({
      facet: "archive_decode",
      status: "partial",
      reason: "one_or_more_archives_invalid",
    }),
  );
  for (const limitation of [
    /Main\.nib.*\b1 date value.*iso8601.*null/iu,
    /Broken\.nib: binary plist date marker 0x30 is invalid/u,
  ])
    expect(nibs.limitations).toContainEqual(expect.stringMatching(limitation));
});
