import { expect, it } from "vitest";

import {
  parseSquirrelReleases,
  squirrelBundleMemberRole,
  squirrelPackageLayout,
} from "./squirrelPackage.js";

const sha1 = "0123456789ABCDEF0123456789abcdef01234567";

it("reads RELEASES lines the way Squirrel's ReleaseEntry does", () => {
  const parsed = parseSquirrelReleases(
    [
      `﻿${sha1} App-1.0.0-full.nupkg 1024\r`,
      "",
      "   # a whole-line comment",
      `${sha1}\tApp-1.0.1-delta.nupkg\t77 # 5%`,
      `${sha1} App-1.0.1-full.nupkg 2048 # rollout note`,
      `${sha1} App-1.0.2-full.nupkg`,
      `${sha1.slice(1)} App-1.0.3-full.nupkg 1`,
    ].join("\n"),
  );
  expect(parsed.entries).toEqual([
    {
      line: 1,
      sha1: sha1.toLowerCase(),
      filename: "App-1.0.0-full.nupkg",
      size: 1024,
      kind: "full",
      staging_percentage: null,
    },
    {
      line: 4,
      sha1: sha1.toLowerCase(),
      filename: "App-1.0.1-delta.nupkg",
      size: 77,
      kind: "delta",
      staging_percentage: 5,
    },
    {
      line: 5,
      sha1: sha1.toLowerCase(),
      filename: "App-1.0.1-full.nupkg",
      size: 2048,
      kind: "full",
      staging_percentage: null,
    },
  ]);
  expect(parsed.malformedLines).toEqual([6, 7]);
});

it("reads long lines without a comment in linear time", () => {
  // Each line fails late: a whitespace run with no #, and a CR run that does
  // not end the line. Retrying the run at every position is quadratic.
  const lines = [`${" ".repeat(32768)}x`, `${"\r".repeat(32768)}x`];
  const started = performance.now();
  expect(parseSquirrelReleases(lines.join("\n")).malformedLines).toEqual([
    1, 2,
  ]);
  expect(performance.now() - started).toBeLessThan(100);
});

it("names bundle member roles from their file names", () => {
  expect(
    [
      "Update.exe",
      "RELEASES",
      "App-1.0.0-full.nupkg",
      "App-1.0.0-delta.nupkg",
      "background.gif",
    ].map(squirrelBundleMemberRole),
  ).toEqual([
    "update-exe",
    "releases",
    "full-package",
    "delta-package",
    "other",
  ]);
});

it("reports delta parts only for a delta package", () => {
  const contents = [
    { path: "lib/net45/App.exe", uncompressed_size: 10 },
    { path: "lib/net45/notes.diff", uncompressed_size: 3 },
  ];
  expect(squirrelPackageLayout(contents, "full").delta_parts).toEqual([]);
  expect(squirrelPackageLayout(contents, "delta").delta_parts).toEqual([
    {
      path: "lib/net45/notes.diff",
      kind: "diff",
      target: "lib/net45/notes",
      uncompressed_size: 3,
    },
  ]);
});

it("leaves a package without a known app folder unknown", () => {
  expect(
    squirrelPackageLayout(
      [{ path: "tools/install.ps1", uncompressed_size: 1 }],
      "full",
    ),
  ).toEqual({
    flavor: "unknown",
    app_root: null,
    app_files: [],
    electron: null,
    delta_parts: [],
  });
});

it("selects the first app root convention and the first Electron members", () => {
  expect(
    squirrelPackageLayout(
      [
        { path: "lib/app/Other.exe", uncompressed_size: 1 },
        { path: "Lib/Net45/Resources/App/main.js", uncompressed_size: 2 },
        { path: "lib/net45/resources/APP.asar", uncompressed_size: 3 },
        { path: "lib/net45/resources/app.asar", uncompressed_size: 4 },
        { path: "lib/net45/resources/app/package.json", uncompressed_size: 5 },
      ],
      "full",
    ),
  ).toEqual({
    flavor: "squirrel",
    app_root: "lib/net45/",
    app_files: [
      { path: "Lib/Net45/Resources/App/main.js", uncompressed_size: 2 },
      { path: "lib/net45/resources/APP.asar", uncompressed_size: 3 },
      { path: "lib/net45/resources/app.asar", uncompressed_size: 4 },
      { path: "lib/net45/resources/app/package.json", uncompressed_size: 5 },
    ],
    electron: {
      asar: "lib/net45/resources/APP.asar",
      app_directory: "Lib/Net45/Resources/App/",
      package_json: "lib/net45/resources/app/package.json",
    },
    delta_parts: [],
  });
});
