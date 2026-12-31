import { expect, it } from "vitest";

import {
  decodeNpmManifest,
  MAX_NPM_MANIFEST_JSON_VALUES,
  npmDependencySource,
  npmInstallScripts,
  readNpmManifestFacts,
} from "./npmManifest.js";

it.each([
  ["registry", ["", "*", "1.2.3", "^1.0.0", ">=1 <2 || 3", "latest", " 1.0 "]],
  ["alias", ["npm:other@1", "NPM:@s/other@^2"]],
  [
    "git",
    [
      "user/repo",
      "user/repo#semver:^1",
      "github:user/repo",
      "gist:abc123",
      "git://example.com/u/r.git",
      "git+ssh://git@example.com:u/r.git",
      "git@github.com:u/r.git",
      "user:token@github.com:u/r",
      "alice@github.com:u/r",
      "git@github.com/u/r",
      "git@www.github.com:u/r/tree/main",
      "git@gitlab.com:group/team/r",
      "git@bitbucket.org:u/r",
      "git@gist.github.com:abc123",
      "git@git.sr.ht:u/r",
      "https://github.com/u/r",
      "https://user@GitLab.com/group/team/r.git#v1",
    ],
  ],
  [
    "url",
    [
      "https://example.com/x.tgz",
      "HTTP://example.com/x",
      "https://github.com/u/r/archive/v1.tar.gz",
      "https://gitlab.com/u/r/-/archive/v1/r.tar.gz",
      "http://gitlab.com/u/r",
    ],
  ],
  [
    "path",
    [
      "file:../x",
      "../x",
      "~/x",
      "/x",
      "C:\\x",
      "x.tgz",
      "a/b/c",
      "@s/x",
      "alice@git.example.com:org/repo",
      "alice@git.example.com:org/sub/repo",
      "git@github.com:org/sub/repo",
      "git@gitlab.com:/org/repo",
    ],
  ],
  [
    "other",
    [
      "workspace:*",
      "link:../x",
      "catalog:",
      "ftp://example.com/x",
      "git@host:x",
    ],
  ],
] as const)("classifies %s specs by their spelling", (source, specs) => {
  expect(specs.map(npmDependencySource)).toEqual(specs.map(() => source));
});

const scripts = (record: Record<string, unknown>, hasBindingGyp = false) =>
  npmInstallScripts(record, ".", hasBindingGyp).map(
    ({ phase, command, source }) => [phase, command, source],
  );

it("lists only the commands npm runs when it installs a package", () => {
  expect(
    scripts({
      scripts: {
        postinstall: "node post.js",
        prepare: "node prepare.js",
        install: "",
        PreInstall: "node case.js",
        preinstall: ["node", "array.js"],
      },
    }),
  ).toEqual([["postinstall", "node post.js", "package.json"]]);
});

it("adds the node-gyp build only while npm would start it", () => {
  const build = ["install", "node-gyp rebuild", "binding.gyp"];
  expect(scripts({}, true)).toEqual([build]);
  expect(
    scripts({ scripts: { install: "", postinstall: "node post.js" } }, true),
  ).toEqual([build, ["postinstall", "node post.js", "package.json"]]);
  expect(scripts({ gypfile: false }, true)).toEqual([]);
  expect(scripts({ scripts: { preinstall: "node pre.js" } }, true)).toEqual([
    ["preinstall", "node pre.js", "package.json"],
  ]);
});

it("reads every bundleDependencies form npm accepts", () => {
  const dependencies = { a: "1", b: "2" };
  const bundled = (record: Record<string, unknown>) =>
    readNpmManifestFacts({ dependencies, ...record }).bundleDependencies;
  expect(bundled({ bundleDependencies: ["a", 1] })).toEqual(["a"]);
  expect(bundled({ bundleDependencies: { b: "2" } })).toEqual(["b"]);
  expect(bundled({ bundleDependencies: true })).toEqual(["a", "b"]);
  expect(bundled({ bundledDependencies: ["b"] })).toEqual(["b"]);
  expect(
    bundled({ bundleDependencies: false, bundledDependencies: ["b"] }),
  ).toEqual([]);
});

it("removes credentials from addresses and keeps malformed siblings apart", () => {
  const facts = readNpmManifestFacts({
    name: "demo",
    version: 1,
    dependencies: {
      leaked: "git+https://user:token@example.com/r.git#v1",
      plain: "https://example.com/x.tgz",
      broken: { version: "1" },
    },
    optionalDependencies: ["left-pad"],
    peerDependencies: null,
    devDependencies: { mocha: "1", chai: "2" },
  });
  expect(facts).toMatchObject({
    name: "demo",
    version: null,
    devDependencies: 2,
    unreadFields: ["version", "optionalDependencies"],
    unreadSpecs: 1,
  });
  expect(facts.dependencies).toEqual([
    {
      group: "dependencies",
      name: "leaked",
      spec: "git+https://example.com/r.git#v1",
      credentials_redacted: true,
      source: "git",
    },
    {
      group: "dependencies",
      name: "plain",
      spec: "https://example.com/x.tgz",
      source: "url",
    },
  ]);
});

it.each([
  ["alice@github.com:o/r.git", "github.com:o/r.git"],
  ["user:t@k:en@github.com:o/r#v1", "github.com:o/r#v1"],
  ["github:user:token@o/r", "github:o/r"],
  ["gist:user:token@abc123", "gist:abc123"],
  ["git+ssh:user:token@example.com:o/r", "git+ssh:example.com:o/r"],
  ["git+ssh://git@example.com:o/r", "git+ssh://example.com:o/r"],
])("removes the user from the Git address %s", (declared, spec) => {
  const { dependencies } = readNpmManifestFacts({ dependencies: { declared } });
  expect(dependencies).toMatchObject([
    { spec, credentials_redacted: true, source: "git" },
  ]);
});

it.each([
  "//vendor@cache/pkg",
  " //vendor@cache/pkg",
  "\\\\vendor@cache\\share\\pkg.tgz",
  "\\\\vendor@cache\\share",
  "\\/vendor@cache/pkg",
  "alice@git.example.com:org/sub/repo",
  "/srv/vendor:x@cache",
  "file://vendor@cache/pkg",
  "file:git@old:pkg",
  "npm:@s/other@^2",
  "workspace:other@^1",
  "patch:left-pad@npm:1.3.0#fix.patch",
  "@s/x",
  "github:o/r#fix@home",
])("keeps %s as declared", (declared) => {
  const { dependencies } = readNpmManifestFacts({ dependencies: { declared } });
  expect(dependencies[0]).toMatchObject({ spec: declared });
  expect(dependencies[0]).not.toHaveProperty("credentials_redacted");
});

it("removes a password from an address whose scheme npm reads as a folder", () => {
  const { dependencies } = readNpmManifestFacts({
    dependencies: { declared: "s3://user:token@host/x.tgz" },
  });
  expect(dependencies).toMatchObject([
    { spec: "s3://host/x.tgz", credentials_redacted: true, source: "path" },
  ]);
});

it("decodes package.json as npm does and refuses what it cannot hold", () => {
  const decode = (text: string, encoding: BufferEncoding = "utf8") =>
    decodeNpmManifest(Buffer.from(text, encoding));
  expect(decode('\ufeff{"name":"first","name":"last"}')).toEqual({
    state: "decoded",
    record: { name: "last" },
    replacedBytes: false,
  });
  expect(decode('{"name":"caf\u00e9"}', "latin1")).toEqual({
    state: "decoded",
    record: { name: "caf\ufffd" },
    replacedBytes: true,
  });
  for (const text of ["", "[]", "null", "{,}"])
    expect(decode(text)).toEqual({
      state: "unreadable",
      reason: "not-a-json-object",
    });
  const values = (count: number) => `{"a":[${"0,".repeat(count - 1)}0]}`;
  expect(decode(values(MAX_NPM_MANIFEST_JSON_VALUES - 3)).state).toBe(
    "decoded",
  );
  expect(decode(values(MAX_NPM_MANIFEST_JSON_VALUES))).toEqual({
    state: "unreadable",
    reason: "too-many-values",
  });
});

it.each<readonly [string, (length: number) => string]>([
  ["user marks", (length) => `https://${"@".repeat(length)}`],
  ["a GitLab path", (length) => `git@gitlab.com:${"a".repeat(length)}`],
  ["a password host", (length) => `a:@${".a".repeat(length / 2)}`],
])("reads a long dependency value of %s in linear time", (_, spec) => {
  const started = performance.now();
  readNpmManifestFacts({ dependencies: { declared: spec(1_000_000) } });
  expect(performance.now() - started).toBeLessThan(5_000);
});
