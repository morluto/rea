import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";

import { optionalZip64Archive } from "../../tests/fixtures/optionalZip64.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { expectZipPackageShortfall } from "../../tests/support/expectZipPackageShortfall.js";
import { bufferByteSource } from "../domain/byteSource.js";
import {
  inspectSquirrelPackageInputSchema,
  squirrelPackageSchema,
  type SquirrelPackage,
} from "../domain/squirrel/squirrelPackage.js";
import { SQUIRREL_SETUP_LIMITATIONS } from "../domain/squirrel/squirrelSetupPayload.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { peOverlayImage } from "../native/pe/PeOverlay.fixture.js";
import {
  appendedPackageImage,
  releasesText,
  setupImagesWithUnreadPayload,
  setupImageWithUnreadResources,
  sha1Hex,
  squirrelBundle,
  squirrelDeltaPackage,
  squirrelFullPackage,
  squirrelSetupImage,
  zipOf,
} from "./SquirrelPackage.fixture.js";
import {
  parseSquirrelPackage,
  SQUIRREL_LIMITATIONS,
} from "./SquirrelPackageParser.js";
import { SquirrelPackageProvider } from "./SquirrelPackageProvider.js";

const inspectFile = async (
  name: string,
  bytes: Uint8Array | string,
  options: Record<string, unknown> = {},
  directory?: string,
) => {
  const root = directory ?? (await createTestTempDirectory("rea-squirrel-"));
  const path = join(root, name);
  await writeFile(path, bytes);
  const provider = new SquirrelPackageProvider();
  try {
    return await provider.inspect(
      inspectSquirrelPackageInputSchema.parse({ path, ...options }),
    );
  } finally {
    await provider.close();
  }
};

const reportOf = (
  result: Awaited<ReturnType<typeof inspectFile>>,
): SquirrelPackage => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return squirrelPackageSchema.parse(result.value);
};

it("locates the DATA/131 bundle and reports the packaged Electron app", async () => {
  const { bundle, fullPackage } = await squirrelBundle();
  const image = squirrelSetupImage(bundle);
  const report = reportOf(await inspectFile("DemoSetup.exe", image));
  expect(report).toMatchObject({
    kind: "setup",
    flavor: "squirrel",
    coverage: { status: "complete", entries: 3 },
  });
  const payloadOffset = image.indexOf(bundle);
  expect(report.setup).toMatchObject({
    image_format: "pe32",
    payload: {
      location: "resource",
      offset: payloadOffset,
      bytes: bundle.length,
      content: "bundle",
    },
  });
  expect(report.setup?.payload?.found_by).toContain('"DATA" ID 131');
  expect(report.setup?.members.map(({ path, role }) => [path, role])).toEqual([
    ["Update.exe", "update-exe"],
    ["RELEASES", "releases"],
    ["DemoApp-1.2.3-full.nupkg", "full-package"],
  ]);
  expect(report.packages).toHaveLength(1);
  expect(report.packages[0]).toMatchObject({
    name: "DemoApp-1.2.3-full.nupkg",
    source: "setup-bundle",
    sha1: sha1Hex(fullPackage),
    bytes: fullPackage.length,
    kind: "full",
    flavor: "squirrel",
    identity: { id: "DemoApp", version: "1.2.3" },
    app_root: "lib/net45/",
    electron: {
      asar: {
        name: "lib/net45/resources/app.asar",
        path: "lib/net45/resources/app.asar",
      },
      app_directory: null,
      package_json: null,
    },
    delta_parts: [],
  });
  expect(report.packages[0]?.app_files.map(({ path }) => path)).toEqual([
    "lib/net45/DemoApp.exe",
    "lib/net45/ffmpeg.dll",
    "lib/net45/resources/app.asar",
  ]);
  expect(report.releases).toMatchObject({
    source: "RELEASES",
    malformed_lines: [],
    entries: [
      {
        line: 1,
        sha1: sha1Hex(fullPackage),
        filename: "DemoApp-1.2.3-full.nupkg",
        size: fullPackage.length,
        kind: "full",
        check: { status: "match", compared: "DemoApp-1.2.3-full.nupkg" },
      },
    ],
  });
});

it("reports an unpacked resources/app directory and a PE32+ stub", async () => {
  const fullPackage = await squirrelFullPackage({ electron: "directory" });
  const { bundle } = await squirrelBundle({ fullPackage });
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bundle, true)),
  );
  expect(report.setup?.image_format).toBe("pe32-plus");
  expect(report.packages[0]?.electron).toEqual({
    asar: null,
    app_directory: {
      name: "lib/net45/resources/app/",
      path: "lib/net45/resources/app/",
    },
    package_json: {
      name: "lib/net45/resources/app/package.json",
      path: "lib/net45/resources/app/package.json",
    },
  });
});

it("names an Electron archive as the package stores it", async () => {
  const report = reportOf(
    await inspectFile(
      "DemoApp-1.2.3-full.nupkg",
      await squirrelFullPackage({ appRoot: String.raw`lib\net45` + "\\" }),
    ),
  );
  expect(report.packages[0]?.electron?.asar).toEqual({
    name: String.raw`lib\net45` + "\\resources/app.asar",
    path: "lib/net45/resources/app.asar",
  });
});

it("flags a bundled RELEASES hash that disagrees with the bundled package", async () => {
  const { bundle } = await squirrelBundle({
    releases: (pkg) =>
      releasesText([
        {
          sha1: "a".repeat(40),
          filename: "DemoApp-1.2.3-full.nupkg",
          size: pkg.length,
        },
        {
          sha1: "b".repeat(40),
          filename: "DemoApp-1.2.2-delta.nupkg",
          size: 10,
        },
      ]),
  });
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bundle)),
  );
  expect(report.releases?.entries.map(({ check }) => check.status)).toEqual([
    "sha1-mismatch",
    "missing",
  ]);
  expect(report.releases?.entries[0]?.check.observed_sha1).toBe(
    report.packages[0]?.sha1,
  );
});

it("succeeds with unknown coverage when a PE carries no Squirrel payload", async () => {
  const report = reportOf(await inspectFile("plain.exe", peOverlayImage()));
  expect(report).toMatchObject({
    kind: "setup",
    flavor: "unknown",
    setup: { image_format: "pe32", payload: null, members: [] },
    packages: [],
    releases: null,
    coverage: { status: "unknown", entries: 0 },
  });
  expect(report.limitations).toContain(SQUIRREL_SETUP_LIMITATIONS.noPayload);
});

it("does not read a DATA/131 resource that is not a ZIP as a bundle", async () => {
  const report = reportOf(
    await inspectFile(
      "Setup.exe",
      squirrelSetupImage(Buffer.from("not a zip archive at all")),
    ),
  );
  expect(report.setup?.payload).toBeNull();
  expect(report.limitations.join(" ")).toContain(
    "does not start with a ZIP signature",
  );
});

it("fails a Setup.exe truncated inside its bundle instead of reporting a partial app", async () => {
  const { bundle } = await squirrelBundle();
  const image = squirrelSetupImage(bundle);
  const cut = image.indexOf(bundle) + Math.floor(bundle.length / 2);
  const result = await inspectFile("Setup.exe", image.subarray(0, cut));
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.message).toContain("the Setup.exe is truncated");
});

it.each([
  ["resource", squirrelSetupImage],
  ["overlay", appendedPackageImage],
] as const)(
  "distinguishes a cut %s payload from a missing ZIP directory",
  async (_location, image) => {
    await expectZipPackageShortfall("squirrel-package", (payload) => {
      const bytes = image(Buffer.from(payload));
      return parseSquirrelPackage(bufferByteSource(bytes), {
        artifact: {
          path: "/Setup.exe",
          sha256: "0".repeat(64),
          bytes: bytes.length,
        },
        input: inspectSquirrelPackageInputSchema.parse({ path: "/Setup.exe" }),
        observeSibling: () =>
          Promise.reject(new Error("A Setup payload has no sibling files")),
      });
    });
  },
);

it.each([
  ["languages", "partial", "has 2 language entries; the first was read"],
  ["overlay", "partial", "also carries a ZIP at the start of its overlay"],
  ["unlocatedOverlay", "unknown", "an appended payload was not looked for"],
] as const)(
  "does not call a bundle report complete beside an unread payload (%s)",
  async (image, status, limitation) => {
    const { bundle } = await squirrelBundle();
    const report = reportOf(
      await inspectFile(
        "Setup.exe",
        setupImagesWithUnreadPayload(bundle)[image],
      ),
    );
    expect(report.setup?.payload?.location).toBe("resource");
    expect(report.packages).toHaveLength(1);
    expect(report.coverage.status).toBe(status);
    expect(report.limitations.join(" ")).toContain(limitation);
  },
);

it.each(["root address", "root rows", "DATA branch"] as const)(
  "reports an appended package with unknown coverage beside an unreadable resource %s",
  async (damage) => {
    const { bundle, fullPackage } = await squirrelBundle();
    const report = reportOf(
      await inspectFile(
        "Setup.exe",
        setupImageWithUnreadResources(bundle, fullPackage, damage),
      ),
    );
    expect(report.setup?.payload?.location).toBe("overlay");
    expect(report.packages).toHaveLength(1);
    expect(report.coverage.status).toBe("unknown");
    expect(report.limitations.join(" ")).toContain(
      "a DATA/131 bundle was not looked for",
    );
  },
);

it("reports bytes after the bundle's ZIP directory as unaccounted", async () => {
  const { bundle } = await squirrelBundle();
  const report = reportOf(
    await inspectFile(
      "Setup.exe",
      squirrelSetupImage(Buffer.concat([bundle, Buffer.alloc(64, 0xaa)])),
    ),
  );
  expect(report.packages).toHaveLength(1);
  expect(report.coverage.status).toBe("unknown");
  expect(report.limitations.join(" ")).toContain(
    `does not account for 64 byte(s) in 1 range(s) after the central directory records, first at offset ${String(bundle.length)}`,
  );
});

it("identifies an appended package as a Velopack Setup payload", async () => {
  const pkg = await squirrelFullPackage({
    id: "VeloApp",
    appRoot: "lib/app/",
    electron: "none",
  });
  const image = appendedPackageImage(pkg);
  const report = reportOf(await inspectFile("VeloSetup.exe", image));
  expect(report).toMatchObject({
    kind: "setup",
    flavor: "velopack",
    setup: {
      payload: {
        location: "overlay",
        offset: image.length - pkg.length,
        bytes: pkg.length,
        content: "package",
      },
      members: [],
    },
  });
  expect(report.packages[0]).toMatchObject({
    sha1: sha1Hex(pkg),
    identity: { id: "VeloApp", version: "1.2.3" },
    app_root: "lib/app/",
    flavor: "velopack",
    electron: null,
  });
});

it("inventories delta parts with the app file each patches, without applying them", async () => {
  const report = reportOf(
    await inspectFile(
      "DemoApp-1.2.4-delta.nupkg",
      await squirrelDeltaPackage(),
    ),
  );
  expect(report).toMatchObject({ kind: "package", flavor: "squirrel" });
  expect(
    report.packages[0]?.delta_parts.map(({ path, kind, target }) => [
      path,
      kind,
      target,
    ]),
  ).toEqual([
    ["lib/net45/DemoApp.exe.bsdiff", "bsdiff", "lib/net45/DemoApp.exe"],
    ["lib/net45/DemoApp.exe.shasum", "shasum", "lib/net45/DemoApp.exe"],
    ["lib/net45/ffmpeg.dll.diff", "diff", "lib/net45/ffmpeg.dll"],
    ["lib/net45/ffmpeg.dll.shasum", "shasum", "lib/net45/ffmpeg.dll"],
  ]);
  expect(report.limitations.join(" ")).toContain("they are not applied");
});

it("checks RELEASES entries against the package files beside it", async () => {
  const root = await createTestTempDirectory("rea-squirrel-releases-");
  const full = await squirrelFullPackage();
  const delta = await squirrelDeltaPackage();
  await writeFile(join(root, "DemoApp-1.2.3-full.nupkg"), full);
  await writeFile(join(root, "DemoApp-1.2.4-delta.nupkg"), delta);
  await writeFile(join(root, "DemoApp-1.2.4-full.nupkg"), full);
  const text = [
    "﻿# a comment line",
    releasesText([
      {
        sha1: sha1Hex(full),
        filename: "DemoApp-1.2.3-full.nupkg",
        size: full.length,
      },
      {
        sha1: sha1Hex(full),
        filename: "DemoApp-1.2.4-delta.nupkg",
        size: delta.length,
      },
      {
        sha1: sha1Hex(full),
        filename: "DemoApp-1.2.4-full.nupkg",
        size: full.length + 1,
        suffix: " # 25%",
      },
      { sha1: "c".repeat(40), filename: "DemoApp-1.2.5-full.nupkg", size: 9 },
      {
        sha1: "d".repeat(40),
        filename: "https://updates.invalid/DemoApp-1.2.6-full.nupkg",
        size: 9,
      },
    ]),
    "not a release line",
    "",
  ].join("\n");
  const report = reportOf(await inspectFile("RELEASES", text, {}, root));
  expect(report).toMatchObject({
    kind: "releases",
    setup: null,
    packages: [],
    coverage: { status: "partial", entries: 5 },
  });
  expect(report.releases?.malformed_lines).toEqual([7]);
  expect(
    report.releases?.entries.map((entry) => [
      entry.line,
      entry.kind,
      entry.staging_percentage,
      entry.check.status,
    ]),
  ).toEqual([
    [2, "full", null, "match"],
    [3, "delta", null, "sha1-mismatch"],
    [4, "full", 25, "size-mismatch"],
    [5, "full", null, "missing"],
    [6, "full", null, "not-checked"],
  ]);
  expect(report.releases?.entries[1]?.check).toMatchObject({
    observed_sha1: sha1Hex(delta),
    observed_bytes: delta.length,
  });
});

const elementsSearchedDuring = async <T>(run: () => Promise<T>) => {
  let searched = 0;
  const counted = (original: (...args: never[]) => unknown) =>
    function (this: readonly unknown[], ...args: never[]) {
      searched += this.length;
      return original.apply(this, args);
    } as never;
  const { includes, indexOf, some, find, findIndex } = Array.prototype;
  const spies = [
    vi.spyOn(Array.prototype, "includes").mockImplementation(counted(includes)),
    vi.spyOn(Array.prototype, "indexOf").mockImplementation(counted(indexOf)),
    vi.spyOn(Array.prototype, "some").mockImplementation(counted(some)),
    vi.spyOn(Array.prototype, "find").mockImplementation(counted(find)),
    vi
      .spyOn(Array.prototype, "findIndex")
      .mockImplementation(counted(findIndex)),
  ];
  try {
    return { result: await run(), searched };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};

it("merges thousands of distinct package warnings in linear time", async () => {
  const prefix = `lib/net45/${"p".repeat(240)}`;
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useUnicodeFileNames: false,
    encodeText: (text) => Uint8Array.from(text, (char) => char.charCodeAt(0)),
  });
  const members = 14_000;
  for (let index = 0; index < members; index += 1)
    await writer.add(
      `${prefix}${String(index).padStart(5, "0")}\u00e9.dll`,
      new Uint8ArrayReader(new Uint8Array(0)),
      { level: 0 },
    );
  const pkg = await writer.close();
  const { result: report, searched } = await elementsSearchedDuring(async () =>
    reportOf(await inspectFile("DemoApp-1.0.0-full.nupkg", pkg)),
  );
  expect(
    report.limitations.filter((limitation) =>
      limitation.includes("CP437 fallback"),
    ),
  ).toHaveLength(members);
  expect(searched).toBeLessThan(members * 20);
});

it("keeps the raw name and encoding caveat of a CP437-named bundle member", async () => {
  const fullPackage = await squirrelFullPackage();
  const legacyName = "Update\u00e9.dat";
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useUnicodeFileNames: false,
    encodeText: (text) => Uint8Array.from(text, (char) => char.charCodeAt(0)),
  });
  const members: [string, Uint8Array][] = [
    ["Update.exe", new TextEncoder().encode("MZ synthetic Update.exe")],
    [legacyName, new Uint8Array(1)],
    [
      "RELEASES",
      new TextEncoder().encode(
        releasesText([
          {
            sha1: sha1Hex(fullPackage),
            filename: "DemoApp-1.2.3-full.nupkg",
            size: fullPackage.length,
          },
        ]),
      ),
    ],
    ["DemoApp-1.2.3-full.nupkg", fullPackage],
  ];
  for (const [name, data] of members)
    await writer.add(name, new Uint8ArrayReader(data), { level: 0 });
  const bundle = Buffer.from(await writer.close());
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bundle)),
  );
  expect(report.setup?.members.map(({ path }) => path)).toContain(
    "Update\u0398.dat",
  );
  const rawHex = Buffer.from(legacyName, "latin1").toString("hex");
  expect(
    report.limitations.filter((limitation) =>
      limitation.includes("CP437 fallback"),
    ),
  ).toEqual([
    `ZIP member "Update\u0398.dat": ZIP name uses CP437 fallback; source encoding unverified; raw hex: ${rawHex}.`,
  ]);
});

it("reports the exact file size a larger max_file_bytes must cover", async () => {
  const pkg = await squirrelFullPackage();
  const result = await inspectFile("DemoApp-1.2.3-full.nupkg", pkg, {
    max_file_bytes: 64,
  });
  if (result.ok) throw new Error("Expected a file-size refusal");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "file-size",
    limit: { parameter: "max_file_bytes", required_value: pkg.length },
    reportedLimits: {
      boundary: "max_file_bytes",
      maximum: 64,
      required: String(pkg.length),
    },
  });
});

it("charges every package check to one shared max_file_bytes allowance", async () => {
  const root = await createTestTempDirectory("rea-squirrel-shared-allowance-");
  const first = new Uint8Array(600).fill(1);
  const second = new Uint8Array(600).fill(2);
  await writeFile(join(root, "DemoApp-1.0.0-full.nupkg"), first);
  await writeFile(join(root, "DemoApp-1.0.1-full.nupkg"), second);
  const text = releasesText([
    {
      sha1: sha1Hex(first),
      filename: "DemoApp-1.0.0-full.nupkg",
      size: first.length,
    },
    {
      sha1: sha1Hex(first),
      filename: "DemoApp-1.0.0-full.nupkg",
      size: first.length,
    },
    {
      sha1: sha1Hex(second),
      filename: "DemoApp-1.0.1-full.nupkg",
      size: second.length,
    },
  ]);
  const report = reportOf(
    await inspectFile("RELEASES", text, { max_file_bytes: 1000 }, root),
  );
  expect(report.releases?.entries.map((entry) => entry.check.status)).toEqual([
    "match",
    "match",
    "not-checked",
  ]);
  expect(report.releases?.entries[2]?.check.reason).toContain(
    "which the selected file and all package checks share",
  );
  expect(report.coverage.status).toBe("partial");
});

it("counts the selected RELEASES file in the same max_file_bytes total", async () => {
  const root = await createTestTempDirectory("rea-squirrel-total-allowance-");
  const pkg = new Uint8Array(600).fill(3);
  await writeFile(join(root, "DemoApp-1.0.0-full.nupkg"), pkg);
  const text = releasesText([
    {
      sha1: sha1Hex(pkg),
      filename: "DemoApp-1.0.0-full.nupkg",
      size: pkg.length,
    },
  ]);
  const report = reportOf(
    await inspectFile(
      "RELEASES",
      text,
      { max_file_bytes: Buffer.byteLength(text) + pkg.length - 1 },
      root,
    ),
  );
  expect(report.releases?.entries[0]?.check.status).toBe("not-checked");
  expect(report.coverage.status).toBe("partial");
});

it("keeps a package file whose close failed as cleanup, not as an unchecked line", async () => {
  const root = await createTestTempDirectory("rea-squirrel-sibling-close-");
  const full = await squirrelFullPackage();
  const sibling = join(root, "DemoApp-1.2.3-full.nupkg");
  await writeFile(sibling, full);
  const siblingInode = (await stat(sibling)).ino;
  const path = join(root, "RELEASES");
  await writeFile(
    path,
    releasesText([
      {
        sha1: sha1Hex(full),
        filename: "DemoApp-1.2.3-full.nupkg",
        size: full.length,
      },
    ]),
  );
  const originalClose = OwnedFileHandle.prototype.close;
  let failClose = true;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (failClose && (await this.handle.stat()).ino === siblingInode)
        throw new Error("Fixture descriptor close unavailable");
      return originalClose.call(this);
    });
  const provider = new SquirrelPackageProvider();
  try {
    const result = await provider.inspect(
      inspectSquirrelPackageInputSchema.parse({ path }),
    );
    if (result.ok) throw new Error("Expected the failed close to be reported");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual([sibling]);
  } finally {
    failClose = false;
    await provider.close();
    close.mockRestore();
  }
});

it("keeps the verified report when closing the selected file fails", async () => {
  const root = await createTestTempDirectory("rea-squirrel-selected-close-");
  const path = join(root, "RELEASES");
  await writeFile(
    path,
    releasesText([
      {
        sha1: "a".repeat(40),
        filename: "DemoApp-1.2.3-full.nupkg",
        size: 10,
      },
    ]),
  );
  const selectedInode = (await stat(path)).ino;
  const originalClose = OwnedFileHandle.prototype.close;
  let failClose = true;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (failClose && (await this.handle.stat()).ino === selectedInode)
        throw new Error("Fixture descriptor close unavailable");
      return originalClose.call(this);
    });
  const provider = new SquirrelPackageProvider();
  try {
    const result = await provider.inspect(
      inspectSquirrelPackageInputSchema.parse({ path }),
    );
    if (result.ok) throw new Error("Expected the failed close to be reported");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.partialObservation).toMatchObject({
      artifact: { path },
      kind: "releases",
      releases: { entries: [{ filename: "DemoApp-1.2.3-full.nupkg" }] },
    });
  } finally {
    failClose = false;
    await provider.close();
    close.mockRestore();
  }
});

it.each([
  ["an encrypted RELEASES member", "releases"],
  ["an encrypted package beside a readable one", "package"],
  ["a second RELEASES member that is not read", "second-releases"],
] as const)(
  "reports partial coverage for a bundle with %s",
  async (_label, unread) => {
    const pkg = await squirrelFullPackage();
    const releases = releasesText([
      {
        sha1: sha1Hex(pkg),
        filename: "DemoApp-1.2.3-full.nupkg",
        size: pkg.length,
      },
    ]);
    const bundle = await zipOf([
      { name: "Update.exe", data: "MZ synthetic Update.exe" },
      {
        name: "RELEASES",
        data: releases,
        ...(unread === "releases" ? { password: "fixture" } : {}),
      },
      { name: "DemoApp-1.2.3-full.nupkg", data: pkg, stored: true },
      ...(unread === "package"
        ? [
            {
              name: "DemoApp-1.2.4-full.nupkg",
              data: pkg,
              stored: true,
              password: "fixture",
            },
          ]
        : []),
      ...(unread === "second-releases"
        ? [{ name: "old/RELEASES", data: releases }]
        : []),
    ]);
    const report = reportOf(
      await inspectFile("Setup.exe", squirrelSetupImage(bundle)),
    );
    expect(report.packages).toHaveLength(1);
    expect(report.coverage.status).toBe("partial");
  },
);

it("reads a bundle that ends in an optional ZIP64 tail", async () => {
  const { bundle } = await squirrelBundle();
  const { bytes } = optionalZip64Archive(bundle, { firstRecordBytes: 76 });
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bytes)),
  );
  expect(report.packages).toHaveLength(1);
  expect(report.releases?.entries).toHaveLength(1);
  expect(report.coverage.status).toBe("complete");
});

it("keeps the packages it read when a bundled RELEASES is not UTF-8", async () => {
  const pkg = await squirrelFullPackage();
  const bundle = await zipOf([
    { name: "Update.exe", data: "MZ synthetic Update.exe" },
    { name: "RELEASES", data: Buffer.from([0xff, 0xfe, 0x41, 0x00]) },
    { name: "DemoApp-1.2.3-full.nupkg", data: pkg, stored: true },
  ]);
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bundle)),
  );
  expect(report.packages).toHaveLength(1);
  expect(report.packages[0]).toMatchObject({ sha1: sha1Hex(pkg) });
  expect(report.releases).toBe(null);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    SQUIRREL_LIMITATIONS.undecodableReleasesMember("RELEASES"),
  );
});

it("refuses a selected RELEASES file that is not UTF-8", async () => {
  const result = await inspectFile(
    "RELEASES",
    Buffer.from([0xff, 0xfe, 0x41, 0x00]),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(JSON.stringify(result.error)).toContain("not UTF-8 text");
});

it("refuses a file that is neither a Setup.exe, a package nor RELEASES", async () => {
  const result = await inspectFile("notes.txt", "just some notes\n");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(JSON.stringify(result.error)).toContain("SHA1 filename size");
});

it("refuses a bundle over the entry budget with that budget's recovery", async () => {
  const { bundle } = await squirrelBundle();
  const result = await inspectFile("Setup.exe", squirrelSetupImage(bundle), {
    max_entries: 2,
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    limit: { parameter: "max_entries", effective_value: 2 },
  });
});

it("refuses a bundled package that expands past max_package_bytes", async () => {
  const { bundle, fullPackage } = await squirrelBundle();
  const result = await inspectFile("Setup.exe", squirrelSetupImage(bundle), {
    max_package_bytes: fullPackage.length - 1,
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    limit: { parameter: "max_package_bytes" },
  });
});

it("charges max_entries once across the bundle and every package in it", async () => {
  const first = await squirrelFullPackage();
  const second = await squirrelFullPackage({ version: "1.2.4" });
  const bundle = await zipOf([
    { name: "Update.exe", data: "MZ synthetic Update.exe" },
    { name: "DemoApp-1.2.3-full.nupkg", data: first, stored: true },
    { name: "DemoApp-1.2.4-full.nupkg", data: second, stored: true },
  ]);
  const result = await inspectFile("Setup.exe", squirrelSetupImage(bundle), {
    max_entries: 9,
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    limit: { parameter: "max_entries", effective_value: 9 },
  });
});

it("checks a bundled RELEASES entry against the member beside it, not a same-named one elsewhere", async () => {
  const pkg = await squirrelFullPackage();
  const other = await squirrelFullPackage({ version: "9.9.9" });
  const text = releasesText([
    {
      sha1: sha1Hex(pkg),
      filename: "DemoApp-1.2.3-full.nupkg",
      size: pkg.length,
    },
    {
      sha1: sha1Hex(pkg),
      filename: "https://updates.invalid/DemoApp-1.2.3-full.nupkg",
      size: pkg.length,
    },
  ]);
  const bundle = await zipOf([
    { name: "RELEASES", data: `${text}\r\nnot a release line` },
    { name: "DemoApp-1.2.3-full.nupkg", data: pkg, stored: true },
    { name: "backup/DemoApp-1.2.3-full.nupkg", data: other, stored: true },
  ]);
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bundle)),
  );
  expect(
    report.releases?.entries.map(({ check }) => [check.status, check.compared]),
  ).toEqual([
    ["match", "DemoApp-1.2.3-full.nupkg"],
    ["not-checked", "https://updates.invalid/DemoApp-1.2.3-full.nupkg"],
  ]);
  expect(report.releases?.malformed_lines).toEqual([3]);
  expect(report.coverage.status).toBe("partial");
});

it("reads a package named on several RELEASES lines once", async () => {
  const root = await createTestTempDirectory("rea-squirrel-repeat-");
  const full = await squirrelFullPackage();
  await writeFile(join(root, "DemoApp-1.2.3-full.nupkg"), full);
  const line = {
    sha1: sha1Hex(full),
    filename: "DemoApp-1.2.3-full.nupkg",
    size: full.length,
  };
  const text = Buffer.from(releasesText([line, line, line]));
  const observed: string[] = [];
  const report = await parseSquirrelPackage(
    {
      prefix: text.subarray(0, 4),
      size: text.length,
      readRange: async (at, length) => text.subarray(at, at + length),
    },
    {
      artifact: {
        path: join(root, "RELEASES"),
        sha256: "0".repeat(64),
        bytes: text.length,
      },
      input: inspectSquirrelPackageInputSchema.parse({
        path: join(root, "RELEASES"),
      }),
      observeSibling: async (filename) => {
        observed.push(filename);
        return {
          status: "found",
          path: filename,
          sha1: sha1Hex(full),
          bytes: full.length,
        };
      },
    },
  );
  expect(observed).toEqual(["DemoApp-1.2.3-full.nupkg"]);
  expect(report.releases?.entries.map(({ check }) => check.status)).toEqual([
    "match",
    "match",
    "match",
  ]);
});

it("keeps cancellation during a bundled package read as cancellation", async () => {
  const { bundle, fullPackage } = await squirrelBundle();
  const image = squirrelSetupImage(bundle);
  const dataStart = image.indexOf(fullPackage);
  const controller = new AbortController();
  const source = {
    prefix: image.subarray(0, 4096),
    size: image.length,
    readRange: async (at: number, length: number) => {
      if (
        length < bundle.length &&
        at < dataStart + fullPackage.length &&
        at + length > dataStart
      )
        controller.abort(new Error("caller stopped"));
      return image.subarray(at, at + length);
    },
  };
  await expect(
    parseSquirrelPackage(source, {
      artifact: {
        path: "/artifacts/Setup.exe",
        sha256: "0".repeat(64),
        bytes: image.length,
      },
      input: inspectSquirrelPackageInputSchema.parse({
        path: "/artifacts/Setup.exe",
      }),
      signal: controller.signal,
      observeSibling: () => Promise.reject(new Error("not used")),
    }),
  ).rejects.toMatchObject({ reason: "cancelled" });
});

it("counts an appended package's entries once", async () => {
  const pkg = await squirrelFullPackage({
    appRoot: "lib/app/",
    electron: "none",
  });
  const report = reportOf(
    await inspectFile("VeloSetup.exe", appendedPackageImage(pkg), {
      max_entries: 3,
    }),
  );
  expect(report.packages[0]?.entries).toBe(3);
});

it("keeps bundle packages whose names normalize alike and leaves their RELEASES line unchecked", async () => {
  const pkg = await squirrelFullPackage();
  const other = await squirrelFullPackage({ version: "9.9.9" });
  const bundle = await zipOf([
    {
      name: "RELEASES",
      data: releasesText([
        {
          sha1: sha1Hex(pkg),
          filename: "DemoApp-1.2.3-full.nupkg",
          size: pkg.length,
        },
      ]),
    },
    { name: "DemoApp-1.2.3-full.nupkg", data: pkg, stored: true },
    { name: "./DemoApp-1.2.3-full.nupkg", data: other, stored: true },
  ]);
  const report = reportOf(
    await inspectFile("Setup.exe", squirrelSetupImage(bundle)),
  );
  expect(report.packages.map(({ identity }) => identity?.version)).toEqual([
    "1.2.3",
    "9.9.9",
  ]);
  expect(report.releases?.entries[0]?.check).toMatchObject({
    status: "not-checked",
    reason: "2 bundle members share this name.",
  });
});
