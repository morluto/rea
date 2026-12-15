import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it, onTestFinished } from "vitest";

import {
  parseConformanceFixtureManifest,
  resolveConformanceFixturePath,
  splitNmSymbolRecords,
} from "../../../scripts/lib/conformance-fixtures.mjs";
import { createVerifierCommands } from "../../../scripts/lib/verify-commands.mjs";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";
import { sha256 } from "../../support/sha256.js";
import { waitFor } from "../../support/testWait.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const verifier = fileURLToPath(
  new URL("../../../scripts/verify-conformance-fixtures.mjs", import.meta.url),
);

const ownedFixture = async (prefix: string) => {
  const root = await createTestTempDirectory(prefix);
  const commands = await createVerifierCommands();
  // Registered after the directory helper so stack order closes commands first.
  onTestFinished(() => commands.close());
  return { commands, root };
};

const builder = fileURLToPath(
  new URL("../../../scripts/build-conformance-fixtures.mjs", import.meta.url),
);

it.skipIf(process.platform !== "darwin" && process.platform !== "linux").each([
  ["empty setting", "REA_CONFORMANCE_BUILD must name"],
  ["unrelated directory", "Cannot identify an existing REA fixture build"],
  ["directory symlink", "must not be a symbolic link"],
] as const)(
  "preserves caller files for a fixture build with %s",
  async (choice, reason) => {
    const { commands, root } = await ownedFixture("rea-fixture-destination-");
    const cwd = join(root, "checkout");
    await mkdir(cwd);
    const destination =
      choice === "empty setting" ? cwd : join(root, "destination");
    if (destination !== cwd) await mkdir(destination);
    const keep = join(destination, "user-file");
    await writeFile(keep, "unrelated");
    let configured = choice === "empty setting" ? "" : destination;
    if (choice === "directory symlink") {
      configured = join(cwd, "output");
      await symlink(destination, configured);
    }
    await expect(
      commands.exec(process.execPath, [builder], {
        cwd,
        env: { ...process.env, REA_CONFORMANCE_BUILD: configured },
        timeout: runningTestDeadline(),
      }),
    ).rejects.toMatchObject({
      code: 1,
      snapshot: { stderr: { text: expect.stringContaining(reason) } },
    });
    expect(await readFile(keep, "utf8")).toBe("unrelated");
    if (choice === "directory symlink")
      expect(await realpath(configured)).toBe(destination);
  },
);

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "removes the stale manifest on a failed rebuild and permits a retry",
  async () => {
    const { commands, root } = await ownedFixture("rea-fixture-rebuild-");
    const output = join(root, "fixtures");
    await mkdir(output);
    const manifest = join(output, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        schemaVersion: 2,
        platform: process.platform,
        fixtures: [{ name: "c", artifact: "c" }],
      }),
    );
    const keep = join(output, "notes.txt");
    await writeFile(keep, "retained");
    // The source tree is absent. A retry should reach the same missing input.
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        commands.exec(process.execPath, [builder], {
          cwd: root,
          env: { ...process.env, REA_CONFORMANCE_BUILD: output },
          timeout: runningTestDeadline(),
        }),
      ).rejects.toMatchObject({
        code: 1,
        snapshot: {
          stderr: { text: expect.stringContaining(join("c", "fixture.c")) },
        },
      });
      await expect(readFile(manifest)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(keep, "utf8")).toBe("retained");
    }
  },
);

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "replaces generated files without changing their former symlink targets",
  async () => {
    const { commands, root } = await ownedFixture("rea-fixture-replacement-");
    for (const source of [
      "c/fixture.c",
      "versions/v1.c",
      "versions/v2.c",
      "objc/fixture.m",
      "napi/fixture.c",
      "swift/fixture.swift",
    ]) {
      const path = join(root, "tests", "conformance", source);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "fixture source\n");
    }

    const compiler = join(root, "fixture-compiler");
    await writeFile(
      compiler,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then',
        "  printf 'fixture compiler\\n'",
        "  exit 0",
        "fi",
        'while [ "$#" -gt 1 ]; do shift; done',
        'printf "%s\\n" "$REA_FIXTURE_PAYLOAD" > "$1"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    await writeFile(
      join(root, "xcrun"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--find" ]; then',
        '  printf "%s\\n" "$REA_FIXTURE_COMPILER"',
        "else",
        "  printf '/fixture-sdk\\n'",
        "fi",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );

    const output = join(root, "fixtures");
    const build = (payload: string) =>
      commands.exec(process.execPath, [builder], {
        cwd: root,
        env: {
          ...process.env,
          PATH: [root, process.env.PATH].filter(Boolean).join(delimiter),
          CC: compiler,
          REA_FIXTURE_COMPILER: compiler,
          REA_FIXTURE_PAYLOAD: payload,
          REA_CONFORMANCE_BUILD: output,
        },
        timeout: runningTestDeadline(),
      });
    await build("first build");
    const artifact = join(output, "c");
    const generatedSource = join(output, "large.c");
    expect(await readFile(artifact, "utf8")).toBe("first build\n");
    const kept = join(output, "notes.txt");
    const target = join(root, "caller-file.txt");
    await writeFile(kept, "unrelated file in output");
    await writeFile(target, "unchanged symlink target");
    for (const path of [artifact, generatedSource]) {
      await unlink(path);
      await symlink(target, path);
    }

    await build("second build");

    expect(await readFile(kept, "utf8")).toBe("unrelated file in output");
    expect(await readFile(target, "utf8")).toBe("unchanged symlink target");
    expect((await lstat(artifact)).isFile()).toBe(true);
    expect((await lstat(generatedSource)).isFile()).toBe(true);
    expect(await readFile(artifact, "utf8")).toBe("second build\n");
    const manifest = parseConformanceFixtureManifest(
      JSON.parse(await readFile(join(output, "manifest.json"), "utf8")),
    );
    expect(manifest.fixtures.map((fixture) => fixture.name)).toContain("c");
    for (const fixture of manifest.fixtures) {
      const artifactPath = await resolveConformanceFixturePath(
        output,
        fixture.artifact,
      );
      expect(fixture.artifactSha256).toBe(sha256(await readFile(artifactPath)));
    }
  },
);

for (const [prefix, count] of [
  ["symbolPrefix", "symbolCount"],
  ["stringPrefix", "stringCount"],
] as const) {
  const unpaired = `must carry ${prefix} and ${count} together`;
  const invalid = `Invalid conformance fixture ${prefix}/${count} expectation`;
  const invalidPair = (
    name: string,
    prefixValue: unknown,
    countValue: unknown,
  ) => ({
    name,
    expectation: { [prefix]: prefixValue, [count]: countValue },
    failure: invalid,
  });
  it.each<{
    name: string;
    expectation: Record<string, unknown>;
    failure?: string;
  }>([
    { name: "omitted", expectation: {} },
    {
      name: "zero",
      expectation: { [prefix]: "fixture_", [count]: 0 },
    },
    {
      name: "positive",
      expectation: { [prefix]: "fixture_", [count]: 3 },
    },
    {
      name: "empty prefix",
      expectation: { [prefix]: "", [count]: 0 },
    },
    {
      name: "prefix only",
      expectation: { [prefix]: "fixture_" },
      failure: unpaired,
    },
    { name: "count only", expectation: { [count]: 0 }, failure: unpaired },
    invalidPair("null prefix", null, 0),
    invalidPair("numeric prefix", 1, 0),
    invalidPair("array prefix", [], 0),
    invalidPair("null count", "fixture_", null),
    invalidPair("negative count", "fixture_", -1),
    invalidPair("fractional count", "fixture_", 0.5),
    invalidPair("string count", "fixture_", "0"),
    invalidPair("nonfinite count", "fixture_", Infinity),
    invalidPair("unsafe count", "fixture_", Number.MAX_SAFE_INTEGER + 1),
  ])(`validates ${prefix}/${count}: $name`, ({ expectation, failure }) => {
    const manifest = {
      schemaVersion: 2,
      platform: "linux",
      fixtures: [{ expectations: expectation }],
    };
    if (failure === undefined)
      expect(parseConformanceFixtureManifest(manifest)).toBe(manifest);
    else
      expect(() => parseConformanceFixtureManifest(manifest)).toThrow(failure);
  });
}

it.skipIf(process.platform !== "darwin" && process.platform !== "linux").each([
  { mode: "complete", marker: "REA_C_ENTRY" },
  { mode: "cancelled", marker: "REA_C_ENTRY" },
  { mode: "renamed", marker: "REA_C_ENTRY" },
  { mode: "wrong-prefix", marker: "REA_C_ENTRY" },
  { mode: "prefix-complete", marker: "REA_C_ENTRY" },
  { mode: "half-count", marker: "REA_C_ENTRY" },
  { mode: "marker", marker: "REA_C_ENTRY" },
  { mode: "fragment", marker: "performAction:error:" },
])(
  "verifies compiler-produced fixture records: $mode / $marker",
  { tags: ["long-running"] },
  async ({ mode, marker }) => {
    const { commands, root } = await ownedFixture("rea-fixture-symbols-");
    const sources = join(root, "sources");
    const output = join(root, "output");
    await mkdir(sources);
    await mkdir(output);
    const fixtures = [];
    const prefix = process.platform === "darwin" ? "_" : "";
    for (const version of [1, 2]) {
      const name = `version-v${version}`;
      const path = `${name}.c`;
      const artifact = `${name}.o`;
      const suffix = mode === "renamed" ? "_renamed" : "";
      const literal =
        mode === "marker"
          ? `${marker}_renamed`
          : mode === "fragment"
            ? `embedded_${marker}_suffix`
            : marker;
      const counted = mode === "prefix-complete" ? "" : "unrelated_";
      const content = `int rea_version_entry${suffix}(void) { return ${version}; }\nint ${counted}rea_inventory_0000(void) { return 0; }\nconst char *marker = "${literal}";\n`;
      await writeFile(join(sources, path), content);
      await commands.exec(
        "cc",
        ["-c", join(sources, path), "-o", join(output, artifact)],
        { timeout: runningTestDeadline() },
      );
      const bytes = await readFile(join(output, artifact));
      fixtures.push({
        name,
        artifact,
        artifactSha256: sha256(bytes),
        sources: [{ path, sha256: sha256(content) }],
        sourceSha256: sha256(`${path}\0${sha256(content)}\n`),
        expectations: {
          symbols: [`${prefix}rea_version_entry`],
          ...(mode === "fragment"
            ? { stringFragments: [marker] }
            : { stringMarkers: [marker] }),
          ...(mode === "wrong-prefix" ||
          mode === "prefix-complete" ||
          mode === "half-count"
            ? {
                symbolPrefix: `${prefix}rea_inventory_`,
                // A half-declared pair must be refused before verification.
                ...(mode === "half-count" ? {} : { symbolCount: 1 }),
              }
            : {}),
        },
      });
    }
    const manifest = join(output, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        schemaVersion: 2,
        platform: process.platform,
        fixtures,
      }),
    );
    if (mode === "cancelled") {
      const helper = join(root, "file");
      const ready = join(root, "file-started");
      await writeFile(
        helper,
        `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.CONFORMANCE_FILE_STARTED, String(process.pid));
setTimeout(() => {}, 15_000);
`,
      );
      await chmod(helper, 0o755);
      const controller = new AbortController();
      const pending = commands.exec(
        process.execPath,
        [verifier, manifest, sources],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: [root, process.env.PATH ?? ""].join(delimiter),
            CONFORMANCE_FILE_STARTED: ready,
          },
          signal: controller.signal,
          timeout: runningTestDeadline(),
        },
      );
      await awaitAcknowledgement(
        waitFor(() => readFile(ready)),
        pending,
        "conformance file probe",
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        reason: "cancelled",
        cleanupFailure: null,
      });
      return;
    }
    const result = commands.exec(
      process.execPath,
      [verifier, manifest, sources],
      {
        cwd: root,
        timeout: runningTestDeadline(),
      },
    );
    if (!["complete", "fragment", "prefix-complete"].includes(mode))
      await expect(result).rejects.toMatchObject({
        code: 1,
        snapshot: {
          stderr: {
            text: expect.stringContaining(
              mode === "renamed"
                ? `missing symbol ${prefix}rea_version_entry`
                : mode === "wrong-prefix"
                  ? `expected 1 ${prefix}rea_inventory_ records, received 0`
                  : mode === "half-count"
                    ? "must carry symbolPrefix and symbolCount together"
                    : `missing string marker ${marker}`,
            ),
          },
        },
      });
    else {
      const completed = await result;
      expect(completed.stderr).toBe("");
      expect(JSON.parse(completed.stdout)).toMatchObject({ verified: 2 });
    }
  },
);

it.each([
  { schemaVersion: undefined, expectations: {} },
  { schemaVersion: 1, expectations: {} },
  { schemaVersion: 2, expectations: { strings: ["ambiguous"] } },
])("refuses retired manifest semantics: %j", async (legacy) => {
  const { commands, root } = await ownedFixture(
    "rea-fixture-manifest-version-",
  );
  const manifest = join(root, "manifest.json");
  await writeFile(
    manifest,
    JSON.stringify({
      schemaVersion: legacy.schemaVersion,
      platform: "linux",
      fixtures: [{ expectations: legacy.expectations }],
    }),
  );
  await expect(
    commands.exec(process.execPath, [verifier, manifest, root], {
      cwd: root,
      timeout: runningTestDeadline(),
    }),
  ).rejects.toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining(
          legacy.schemaVersion === 2
            ? "Invalid conformance fixture string expectations"
            : "Unsupported conformance manifest",
        ),
      },
    },
  });
});

it("preserves a carriage return that belongs to an nm symbol name", () => {
  expect(splitNmSymbolRecords("rea_entry\r\nrea_inventory_0000\r\n")).toEqual([
    "rea_entry\r",
    "rea_inventory_0000\r",
  ]);
});

it("refuses a missing explicit source root even when a default exists", async () => {
  const { commands, root } = await ownedFixture("rea-fixture-source-root-");
  await mkdir(join(root, "tests", "conformance"), { recursive: true });
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, "{}");
  const selected = join(root, "selected-sources");
  await expect(
    commands.exec(process.execPath, [verifier, manifest, selected], {
      cwd: root,
      timeout: 10_000,
    }),
  ).rejects.toMatchObject({
    code: 1,
    snapshot: {
      stderr: { text: expect.stringContaining(selected) },
    },
  });
});
