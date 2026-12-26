import { gzipTarFixture, type TarFixtureMember } from "./tar.js";

export const NPM_PACKAGE_FIXTURE_MANIFEST = JSON.stringify({
  name: "@demo/native",
  version: "1.2.3",
  scripts: { postinstall: "node install.js", test: "node test.js" },
  dependencies: {
    "left-pad": "^1.3.0",
    helper: "git+https://user:token@example.com/helper.git#v2",
    bundled: "1.0.0",
  },
  optionalDependencies: { prebuilt: "https://example.com/prebuilt.tgz" },
  bundleDependencies: ["bundled"],
});

export const NPM_PACKAGE_FIXTURE_MEMBERS = [
  { name: "package/package.json", data: NPM_PACKAGE_FIXTURE_MANIFEST },
  { name: "package/binding.gyp", data: "{}" },
  { name: "package/install.js", data: "process.exitCode = 1;" },
  {
    name: "package/node_modules/bundled/package.json",
    data: JSON.stringify({
      name: "bundled",
      version: "1.0.0",
      scripts: { preinstall: "node fetch.js" },
    }),
  },
] as const satisfies readonly TarFixtureMember[];

export const npmPackageFixture = (
  extraMembers: readonly TarFixtureMember[] = [],
): Buffer => gzipTarFixture([...NPM_PACKAGE_FIXTURE_MEMBERS, ...extraMembers]);
