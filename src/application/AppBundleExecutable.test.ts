import { mkdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  binaryPlistAscii,
  binaryPlistFromObjects,
} from "../../tests/fixtures/binaryPlistObjectTable.js";
import { resolveAppleBundleExecutable } from "./AppBundleExecutable.js";

const binaryPlistExecutableWithThreeByteUid = (): Buffer =>
  binaryPlistFromObjects([
    Buffer.from([0xd2, 1, 3, 2, 4]),
    binaryPlistAscii("CFBundleExecutable"),
    binaryPlistAscii("Fixture"),
    binaryPlistAscii("ignored"),
    Buffer.from([0x82, 1, 2, 3]),
  ]);

it.each([
  ["macOS", ["Contents"], ["Contents", "MacOS"]],
  ["iOS", [], []],
] as const)(
  "resolves the %s bundle layout when Info.plist contains processing instructions",
  async (_kind, plistDirectory, programDirectory) => {
    const root = await createTestTempDirectory("rea-app-plist-pi-");
    const bundle = join(root, "Fixture.app");
    const plistPath = join(bundle, ...plistDirectory, "Info.plist");
    const executable = join(bundle, ...programDirectory, "Fixture");
    await mkdir(join(bundle, ...plistDirectory), { recursive: true });
    await mkdir(join(bundle, ...programDirectory), { recursive: true });
    await writeFile(
      plistPath,
      '<plist version="1.0"><?rea ignored?><dict><?rea ignored?><key>CFBundleExecutable</key><?rea ignored?><string>Fixture</string><?rea ignored?></dict><?rea ignored?></plist>',
    );
    await writeFile(executable, "inert fixture; never executed");

    const result = await resolveAppleBundleExecutable(bundle);
    expect(result).toMatchObject({
      ok: true,
      value: {
        executable,
        infoPlist: plistPath,
        bundleExecutableSelection: {
          canonical_path: bundle,
          layout: plistDirectory.length === 0 ? "root" : "contents",
          declared_executable: "Fixture",
        },
      },
    });
  },
);

it("reports an oversized Info.plist as an input refusal before decoding", async () => {
  const root = await createTestTempDirectory("rea-app-plist-input-");
  const bundle = join(root, "Fixture.app");
  const plist = join(bundle, "Contents", "Info.plist");
  await mkdir(join(bundle, "Contents"), { recursive: true });
  await writeFile(plist, "");
  await truncate(plist, 64 * 1024 * 1024 + 1);

  expect(await resolveAppleBundleExecutable(bundle)).toMatchObject({
    ok: false,
    error: {
      path: plist,
      reason: expect.stringContaining("67108864-byte input allowance"),
      cause: {
        name: "ParseFailureError",
        kind: "limit",
        failure: {
          limit: { maximum: 64 * 1024 * 1024, required: 64 * 1024 * 1024 + 1 },
        },
      },
    },
  });
});

describe("app bundle Info.plist magic", () => {
  it("decodes an executable when an unrelated UID uses a three-byte width", async () => {
    const root = await createTestTempDirectory("rea-app-three-byte-uid-");
    const bundle = join(root, "Fixture.app");
    const plistPath = join(bundle, "Contents", "Info.plist");
    const executable = join(bundle, "Contents", "MacOS", "Fixture");
    await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true });
    await writeFile(plistPath, binaryPlistExecutableWithThreeByteUid());
    await writeFile(executable, "inert fixture; never executed");

    expect(await resolveAppleBundleExecutable(bundle)).toMatchObject({
      ok: true,
      value: { executable, infoPlist: plistPath },
    });
  });

  it("does not decode a high-bit fold of bplist as a binary Info.plist", async () => {
    const root = await createTestTempDirectory("rea-bplist-fold-");
    const bundle = join(root, "Fixture.app");
    const plistPath = join(bundle, "Contents", "Info.plist");
    await mkdir(join(bundle, "Contents"), { recursive: true });
    const plist = Buffer.from("bplist00");
    plist[0] = (plist[0] ?? 0) | 0x80;
    await writeFile(plistPath, plist);
    const result = await resolveAppleBundleExecutable(bundle);
    expect(result).toMatchObject({
      ok: false,
      error: {
        cause: { name: "XmlPlistTextDecodeError", reason: "invalid-bytes" },
      },
    });
  });
});

describe("app bundle Info.plist decode budget", () => {
  it("refuses an XML Info.plist whose decoded representation exceeds the budget", async () => {
    const root = await createTestTempDirectory("rea-app-plist-budget-");
    const bundle = join(root, "Fixture.app");
    const plistPath = join(bundle, "Contents", "Info.plist");
    const executable = join(bundle, "Contents", "MacOS", "Fixture");
    await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true });
    await writeFile(
      plistPath,
      `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string><key>Padding</key><string>${"a".repeat(5_000_000)}</string></dict></plist>`,
    );
    await writeFile(executable, "inert fixture; never executed");

    const result = await resolveAppleBundleExecutable(bundle);
    expect(result).toMatchObject({
      ok: false,
      error: {
        constraint: "bundle_info_plist_decode_budget_exceeded",
        reason: expect.stringContaining("16 MiB"),
      },
    });
  });
});

describe("app bundle program directory containment", () => {
  it("rejects an escaping programs directory before resolving its child", async () => {
    const root = await createTestTempDirectory("rea-app-programs-");
    const bundle = join(root, "Fixture.app");
    const programs = join(bundle, "Contents", "MacOS");
    const executable = join(programs, "Missing");
    const canonicalBundle = join(root, "Canonical.app");
    const outsidePrograms = join(root, "outside");
    const plist =
      "<plist><dict><key>CFBundleExecutable</key><string>Missing</string></dict></plist>";
    await mkdir(join(bundle, "Contents"), { recursive: true });
    await writeFile(join(bundle, "Contents", "Info.plist"), plist);
    let childResolved = false;

    const result = await resolveAppleBundleExecutable(bundle, {
      fileSystem: {
        readFile: async () => Buffer.from(plist),
        realpath: async (path) => {
          if (path === bundle) return canonicalBundle;
          if (path === programs) return outsidePrograms;
          if (path === executable) {
            childResolved = true;
            throw Object.assign(new Error("missing executable"), {
              code: "ENOENT",
            });
          }
          return path;
        },
      },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        reason: "app program directory leaves Contents/MacOS",
      },
    });
    expect(childResolved).toBe(false);
  });
});

describe("app bundle Info.plist repeated keys", () => {
  const bundleWith = async (dict: string) => {
    const root = await createTestTempDirectory("rea-app-plist-repeat-");
    const bundle = join(root, "Fixture.app");
    await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true });
    await writeFile(
      join(bundle, "Contents", "Info.plist"),
      `<plist version="1.0"><dict>${dict}</dict></plist>`,
    );
    for (const name of ["First", "Last"])
      await writeFile(
        join(bundle, "Contents", "MacOS", name),
        "inert fixture; never executed",
      );
    return bundle;
  };

  it("refuses an Info.plist that declares CFBundleExecutable twice", async () => {
    const bundle = await bundleWith(
      "<key>CFBundleExecutable</key><string>First</string><key>CFBundleExecutable</key><string>Last</string>",
    );
    const result = await resolveAppleBundleExecutable(bundle);
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? "" : result.error.message).toContain(
      "Info.plist may declare CFBundleExecutable more than once",
    );
  });

  const repeatedUsageDescriptions = Array.from(
    { length: 12 },
    (_, index) => `<key>Usage${String(index)}</key><string>text</string>`,
  )
    .join("")
    .repeat(2);

  it("names CFBundleExecutable when many other keys repeat before it", async () => {
    const bundle = await bundleWith(
      `${repeatedUsageDescriptions}<key>CFBundleExecutable</key><string>First</string><key>CFBundleExecutable</key><string>Last</string>`,
    );
    const result = await resolveAppleBundleExecutable(bundle);
    expect(result.ok ? "" : result.error.message).toContain(
      "Info.plist may declare CFBundleExecutable more than once",
    );
  });

  it.each([
    [
      "one unrelated key repeats",
      "<key>CFBundleName</key><string>A</string><key>CFBundleName</key><string>B</string>",
    ],
    ["many unrelated keys repeat", repeatedUsageDescriptions],
  ])("still opens a bundle when %s", async (_, repeats) => {
    const bundle = await bundleWith(
      `<key>CFBundleExecutable</key><string>First</string>${repeats}`,
    );
    const result = await resolveAppleBundleExecutable(bundle);
    expect(result).toMatchObject({
      ok: true,
      value: { executable: join(bundle, "Contents", "MacOS", "First") },
    });
  });
});
