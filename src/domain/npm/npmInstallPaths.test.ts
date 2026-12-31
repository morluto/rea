import { expect, it } from "vitest";

import {
  npmBundledPackageLocation,
  npmInstalledPath,
  npmInstallInput,
} from "./npmInstallPaths.js";

it.each([
  ["package/lib/index.js", "lib/index.js"],
  ["any-root/package.json", "package.json"],
  ["./package/package.json", "package/package.json"],
  ["/package/package.json", "package/package.json"],
  ["package//package.json", "package.json"],
  ["package/./package.json", "package.json"],
  ["package/c:package.json", "package.json"],
  ["package/C:\\package.json", "package.json"],
  ["package/\\\\server\\share\\package.json", "package.json"],
  ["package//?/C:/x", "?/C:/x"],
  ["package/ab:x", "ab:x"],
  ["package/a\\b", "a\\b"],
  ["package/a..", "a.."],
  ["package.json", null],
  ["package/", null],
  ["package/../package.json", null],
  ["package/lib\\..\\package.json", null],
  ["package/c:../package.json", null],
])("installs %j the way npm 11.21.3 extracts it", (stored, installed) => {
  expect(npmInstalledPath(stored)).toBe(installed);
});

it.each([
  ["package/package.json", "", "package.json"],
  ["package/PACKAGE.JSON", "", "package.json"],
  ["package/package.j\u017fon", "", "package.json"],
  ["package/package.json.", "", "package.json"],
  ["package\\package.json", "", "package.json"],
  ["package/Binding.gyp", "", "binding.gyp"],
  [
    "package/Node_Modules/JSONStream/package.json",
    "node_modules/jsonstream",
    "package.json",
  ],
  [
    "package/node_modules\\@s/A/BINDING.GYP",
    "node_modules/@s/a",
    "binding.gyp",
  ],
])("reads %j as an install input of %j", (name, packageKey, file) => {
  expect(npmInstallInput(name)).toEqual({ packageKey, file });
});

it.each([
  "package/lib/PACKAGE.JSON",
  "package/my-PACKAGE.JSON",
  "PACKAGE.JSON",
])("does not read %j as an install input", (name) => {
  expect(npmInstallInput(name)).toBeUndefined();
});

it.each([
  ["node_modules/a/package.json", "node_modules/a"],
  ["node_modules/@s/a/package.json", "node_modules/@s/a"],
  [
    "node_modules/@s/a/node_modules/b/package.json",
    "node_modules/@s/a/node_modules/b",
  ],
  ["package.json", undefined],
  ["node_modules/package.json", undefined],
  ["node_modules/@s/package.json", undefined],
  ["node_modules/.bin/package.json", undefined],
  ["node_modules/a/lib/package.json", undefined],
  ["test/node_modules/a/package.json", undefined],
])("locates the bundled package of %j", (path, location) => {
  expect(npmBundledPackageLocation(path)).toBe(location);
});
