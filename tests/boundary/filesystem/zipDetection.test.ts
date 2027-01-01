import { createHash } from "node:crypto";
import { lstat, mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { minimalElfImage } from "../../fixtures/nativeHeaders.js";

import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import { describe, expect, it, vi } from "vitest";

import {
  classifyAndHashRoot,
  inventoryArtifact,
} from "../../fixtures/artifactInventory.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import {
  unicodePathExtra,
  zipArchive,
} from "../../../src/domain/desktop/zipArchive.fixture.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import * as androidPackageDirectory from "../../../src/domain/zip/androidPackageDirectory.js";
import { artifactOccurrenceAt } from "../../fixtures/artifactEvidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { asarHeaderBytes } from "../../fixtures/asarHeader.js";

const fixtureFileFormat = async (path: string) =>
  (await classifyAndHashRoot(path, false, await lstat(path))).format;

describe("ZIP signature detection", () => {
  it.each([
    { signature: [0x50, 0x4b, 0x05, 0x06], archive: true },
    { signature: [0x50, 0x4b, 0x03, 0x06], archive: false },
    { signature: [0x50, 0x4b, 0x03, 0x04], archive: true },
    { signature: [0x50, 0x4b, 0x07, 0x08], archive: true },
  ] as const)(
    "routes representative ZIP signature $signature through inventory and target parsing",
    async ({ signature, archive }) => {
      const root = await createTestTempDirectory("rea-zip-signature-");
      const path = join(root, "input");
      await writeFile(path, Buffer.from(signature));
      expect(await fixtureFileFormat(path)).toBe(archive ? "zip" : "file");
      const target = await parseBinaryTarget(path);
      if (archive)
        expect(target).toMatchObject({ ok: true, value: { format: "zip" } });
      else
        expect(target).toMatchObject({
          ok: false,
          error: { _tag: "BinaryTargetError" },
        });
    },
  );

  it.each([
    ["archive.JAR", "jar", "app/Main.class", undefined, "jar_class"],
    ["sources.jar", "jar", "app/Main.java", undefined, "occurrence_ids"],
    ["shown.jar", "jar", "app/A.CLASS", "app/A.class", "occurrence_ids"],
    ["stored.jar", "jar", "app/A.class", "resource.bin", "jar_class"],
    ["archive.war", "war", "WEB-INF/lib/a.jar", undefined, "occurrence_ids"],
    ["archive.ear", "ear", "server.war", undefined, "occurrence_ids"],
    ["archive.zip", "zip", "app/Main.class", undefined, undefined],
    ["library.aar", "zip", "classes.jar", undefined, undefined],
  ] as const)(
    "opens %s as %s and suggests how to extract its members",
    async (...[name, format, stored, displayed, selector]) => {
      const path = join(await createTestTempDirectory("rea-jvm-zip-"), name);
      const centralExtra =
        displayed === undefined
          ? Buffer.alloc(0)
          : unicodePathExtra(stored, displayed);
      await writeFile(
        path,
        zipArchive([{ name: stored, data: "bytes", centralExtra }]),
      );
      const session = closedAfterTest(
        createTestBinarySession(new ArtifactProvider({})),
      );
      const opened = await session.open(path);
      if (!opened.ok) throw opened.error;
      expect(opened.value.format).toBe(format);
      const inspected = await session.execute("inspect_artifact", {});
      if (!inspected.ok) throw inspected.error;
      const inspection = artifactInspectionResultSchema.parse(
        inspected.value.result,
      );
      const inventory = inspection.substeps[0]!.evidence.normalized_result;
      expect(inventory.manifest.root_format).toBe(format);
      expect(inventory.occurrences.map((row) => row.logical_path)).toEqual([
        ".",
        displayed ?? stored,
      ]);
      const rationale =
        inspection.next_probes.find(
          (probe) => probe.operation === "extract_artifact",
        )?.rationale ?? "";
      expect(rationale).toContain(selector ?? "");
      expect(rationale.includes("jar_class")).toBe(selector === "jar_class");
    },
  );

  it("uses ZIP magic before the filename suffix", async () => {
    const root = await createTestTempDirectory("rea-zip-suffix-");
    const apk = join(root, "renamed.apk");
    const program = join(root, "program.apk");
    await writeFile(apk, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    await writeFile(program, minimalElfImage());
    expect(await fixtureFileFormat(apk)).toBe("apk");
    expect(await fixtureFileFormat(program)).toBe("elf");
  });

  it("requires container magic for asar, pkg, and dmg suffixes", async () => {
    const root = await createTestTempDirectory("rea-container-magic-");
    const asar = join(root, "app.asar");
    const textAsar = join(root, "notes.asar");
    const pkg = join(root, "install.pkg");
    const textPkg = join(root, "notes.pkg");
    const dmg = join(root, "image.dmg");
    const textDmg = join(root, "notes.dmg");
    const asarBytes = asarHeaderBytes(JSON.stringify({ files: {} }));
    await writeFile(asar, asarBytes);
    await writeFile(textAsar, Buffer.from("not an asar"));
    await writeFile(pkg, Buffer.from("xar!"));
    await writeFile(textPkg, Buffer.from("not a pkg"));
    const image = Buffer.alloc(512);
    image.write("koly", 0, "ascii");
    await writeFile(dmg, image);
    await writeFile(textDmg, Buffer.from("not a dmg"));
    expect(await fixtureFileFormat(asar)).toBe("asar");
    expect(await fixtureFileFormat(textAsar)).toBe("file");
    await writeFile(asar, asarBytes.subarray(0, -1));
    expect(await fixtureFileFormat(asar)).toBe("asar");
    expect(await fixtureFileFormat(pkg)).toBe("pkg");
    expect(await fixtureFileFormat(textPkg)).toBe("file");
    expect(await fixtureFileFormat(dmg)).toBe("dmg");
    expect(await fixtureFileFormat(textDmg)).toBe("file");
  });

  it.each([
    { shape: "an empty file", bytes: [] },
    { shape: "a three-byte ZIP prefix", bytes: [0x50, 0x4b, 0x03] },
  ])(
    "reports $shape without a ZIP signature at either boundary",
    async ({ bytes }) => {
      const root = await createTestTempDirectory("rea-zip-short-");
      const path = join(root, "input");
      await writeFile(path, Buffer.from(bytes));
      expect(await fixtureFileFormat(path)).toBe("file");
      expect((await parseBinaryTarget(path)).ok).toBe(false);
    },
  );
});

describe("nested container family", () => {
  const plainZip = async (): Promise<Uint8Array> => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("readme.txt", new TextReader("hello\n"));
    return writer.close();
  };

  it("takes ZIP families from member bytes, not member suffixes", async () => {
    const root = await createTestTempDirectory("rea-nested-zip-family-");
    const path = join(root, "outer.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("inner-text.apk", new TextReader("just some text\n"));
    await writer.add("inner-real.apk", new Uint8ArrayReader(await plainZip()));
    await writer.add("renamed.bin", new Uint8ArrayReader(await plainZip()));
    await writer.add("locked.ipa", new TextReader("encrypted bytes"), {
      password: "fixture-only",
    });
    await writeFile(path, await writer.close());
    const observed = await inventoryArtifact(path);
    expect(artifactOccurrenceAt(observed, "inner-text.apk")).toMatchObject({
      artifact_kind: "resource",
      artifact_format: "file",
      limitations: [],
    });
    expect(artifactOccurrenceAt(observed, "inner-real.apk")).toMatchObject({
      artifact_kind: "container",
      artifact_format: "apk",
    });
    expect(artifactOccurrenceAt(observed, "renamed.bin")).toMatchObject({
      artifact_kind: "container",
      artifact_format: "zip",
    });
    expect(artifactOccurrenceAt(observed, "locked.ipa")).toMatchObject({
      artifact_kind: "unknown",
      artifact_format: "unknown",
      hash_status: "unavailable",
      limitations: [
        "The path suffix suggests IPA, but these bytes were not read, so the container family is unknown.",
      ],
    });
  });

  it.skipIf(process.platform === "win32")(
    "does not name a container family for a symlink it did not follow",
    async () => {
      const root = await createTestTempDirectory("rea-nested-symlink-family-");
      const directory = join(root, "application");
      await mkdir(directory);
      await writeFile(join(directory, "real.apk"), await plainZip());
      await symlink("real.apk", join(directory, "link.apk"));
      const observed = await inventoryArtifact(directory);
      expect(artifactOccurrenceAt(observed, "link.apk")).toMatchObject({
        entry_kind: "symlink",
        artifact_kind: "unknown",
        artifact_format: "unknown",
        hash_status: "not-hashed",
        limitations: [
          "Symlink target was recorded, not followed.",
          "The path suffix suggests APK, but these bytes were not read, so the container family is unknown.",
        ],
      });
      expect(artifactOccurrenceAt(observed, "real.apk")).toMatchObject({
        artifact_kind: "container",
        artifact_format: "apk",
      });
    },
  );
});

const SCRIPT_STUB = Buffer.from("#!/bin/sh\nexit 0\n");

const memberZip = async (): Promise<Buffer> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("hello world\n"));
  await writer.add("d/b.txt", new TextReader("x\n"));
  return Buffer.from(await writer.close());
};

const withLeadingBytes = (
  zip: Buffer,
  leading: Buffer,
  adjustOffsets: boolean,
): Buffer => {
  const bytes = Buffer.concat([leading, zip]);
  if (!adjustOffsets) return bytes;
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const directory = bytes.readUInt32LE(end + 16) + leading.length;
  bytes.writeUInt32LE(directory, end + 16);
  for (let at = directory; at < end;) {
    bytes.writeUInt32LE(bytes.readUInt32LE(at + 42) + leading.length, at + 42);
    at +=
      46 +
      bytes.readUInt16LE(at + 28) +
      bytes.readUInt16LE(at + 30) +
      bytes.readUInt16LE(at + 32);
  }
  return bytes;
};

const members = async (path: string) => {
  const inventory = await inventoryArtifact(path);
  return ["a.txt", "d/b.txt"].map((member) => {
    const occurrence = artifactOccurrenceAt(inventory, member);
    return [member, occurrence.hash_status, occurrence.artifact_id];
  });
};

describe("ZIP archives after leading bytes", () => {
  it.each([
    {
      style: "offsets that include the leading bytes",
      adjust: true,
      comment: false,
    },
    {
      style: "prepended leading bytes and an EOCD-like comment",
      adjust: false,
      comment: true,
    },
  ])(
    "admits a ZIP after an unclaimed script stub with $style",
    async ({ adjust, comment }) => {
      const root = await createTestTempDirectory("rea-zip-leading-");
      const plain = join(root, "plain.zip");
      const prefixed = join(root, "installer.bin");
      const zip = await memberZip();
      let prefixedBytes = withLeadingBytes(zip, SCRIPT_STUB, adjust);
      if (comment) {
        const payload = Buffer.alloc(22);
        payload.writeUInt32LE(0x06054b50, 0);
        prefixedBytes.writeUInt16LE(payload.length, prefixedBytes.length - 2);
        prefixedBytes = Buffer.concat([prefixedBytes, payload]);
      }
      await writeFile(plain, zip);
      await writeFile(prefixed, prefixedBytes);

      expect(await fixtureFileFormat(prefixed)).toBe("zip");
      expect(await parseBinaryTarget(prefixed)).toMatchObject({
        ok: true,
        value: { kind: "archive", format: "zip" },
      });
      const expected = await members(plain);
      expect(expected.map(([, status]) => status)).toEqual([
        "verified",
        "verified",
      ]);
      expect(await members(prefixed)).toEqual(expected);
    },
  );

  it("keeps the root App Pack family for a ZIP after a script stub", async () => {
    const root = await createTestTempDirectory("rea-zip-leading-app-pack-");
    const path = join(root, "Example.app");
    await writeFile(
      path,
      withLeadingBytes(await memberZip(), SCRIPT_STUB, false),
    );
    expect(await fixtureFileFormat(path)).toBe("app-pack");
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "app-pack" },
    });
  });

  it.each([
    {
      family: "ELF",
      leading: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]),
      target: {
        ok: false,
        error: {
          message: "Cannot open artifact: unsupported ELF header version",
        },
      },
    },
    {
      family: "MZ",
      leading: Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62)]),
      target: { ok: true, value: { kind: "executable", format: "dos-mz" } },
    },
    {
      family: "Mach-O",
      leading: Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]),
      target: {
        ok: false,
        error: {
          message: expect.stringContaining(
            "Cannot open artifact: truncated Mach-O load commands",
          ),
        },
      },
    },
  ])(
    "keeps a $family-led file with an appended ZIP out of the ZIP route",
    async ({ leading, target }) => {
      const root = await createTestTempDirectory("rea-zip-claimed-lead-");
      const path = join(root, "program");
      await writeFile(path, withLeadingBytes(await memberZip(), leading, true));
      expect(await fixtureFileFormat(path)).toBe("unknown");
      expect(await parseBinaryTarget(path)).toMatchObject(target);
    },
  );

  it.each([
    {
      shape: "bytes after the end record",
      mutate: (bytes: Buffer) => Buffer.concat([bytes, Buffer.from("junk")]),
    },
    {
      shape: "a corrupt central directory header",
      mutate: (bytes: Buffer) => {
        bytes.write("XXXX", bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2])));
        return bytes;
      },
    },
    {
      shape: "a Zip64 directory offset",
      mutate: (bytes: Buffer) => {
        const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
        bytes.writeUInt32LE(0xffffffff, end + 16);
        return bytes;
      },
    },
    {
      shape: "an empty archive record",
      mutate: (bytes: Buffer) => {
        const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
        bytes.writeUInt16LE(0, end + 8);
        bytes.writeUInt16LE(0, end + 10);
        return bytes;
      },
    },
  ])("does not locate a trailing ZIP with $shape", async ({ mutate }) => {
    const root = await createTestTempDirectory("rea-zip-leading-negative-");
    const path = join(root, "input.bin");
    await writeFile(
      path,
      mutate(withLeadingBytes(await memberZip(), SCRIPT_STUB, true)),
    );
    expect(await fixtureFileFormat(path)).toBe("file");
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: false,
      error: { _tag: "BinaryTargetError" },
    });
  });
});

describe("DEX-bearing ZIP package admission", () => {
  const dexZip = async (entries: readonly string[]): Promise<Uint8Array> => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    for (const name of entries)
      await writer.add(name, new TextReader("fixture\n"));
    return writer.close();
  };

  it.each([
    { name: "scrcpy-server", entries: ["classes.dex"], inventoryFormat: "zip" },
    {
      name: "dex.aar",
      entries: ["AndroidManifest.xml", "classes2.dex"],
      inventoryFormat: "zip",
    },
    {
      name: "server.zip",
      entries: ["classes2.dex", "readme.txt"],
      inventoryFormat: "zip",
    },
    {
      name: "runtime.jar",
      entries: ["AndroidManifest.xml"],
      inventoryFormat: "jar",
    },
    {
      name: "payload.apex",
      entries: ["classes.dex", "AndroidManifest.xml"],
      inventoryFormat: "zip",
    },
  ])(
    "admits $name as an APK from root central-directory entries",
    async ({ name, entries, inventoryFormat }) => {
      const root = await createTestTempDirectory("rea-dex-zip-admit-");
      const path = join(root, name);
      await writeFile(path, await dexZip(entries));
      expect(await parseBinaryTarget(path)).toMatchObject({
        ok: true,
        value: { kind: "archive", format: "apk" },
      });
      expect(await fixtureFileFormat(path)).toBe(inventoryFormat);
    },
  );

  it("admits an extensionless DEX ZIP after an unclaimed script stub", async () => {
    const root = await createTestTempDirectory("rea-dex-zip-stub-");
    const path = join(root, "scrcpy-server");
    await writeFile(
      path,
      withLeadingBytes(
        Buffer.from(await dexZip(["classes.dex"])),
        SCRIPT_STUB,
        false,
      ),
    );
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "apk" },
    });
    expect(await fixtureFileFormat(path)).toBe("zip");
  });

  it.each([false, true])(
    "keeps trailing ZIP classification and digest in one stable observation (rewrite=%s)",
    async (rewrite) => {
      const root = await createTestTempDirectory("rea-dex-zip-identity-");
      const path = join(root, "server");
      const original = withLeadingBytes(
        Buffer.from(await dexZip(["notcode.txt"])),
        SCRIPT_STUB,
        false,
      );
      const replacement = Buffer.from(original);
      const oldName = Buffer.from("notcode.txt");
      const newName = Buffer.from("classes.dex");
      for (
        let at = replacement.indexOf(oldName);
        at !== -1;
        at = replacement.indexOf(oldName, at + oldName.length)
      )
        newName.copy(replacement, at);
      await writeFile(path, original);
      const initial = await lstat(path);
      const inspect = androidPackageDirectory.zipDeclaresAndroidPackage;
      const probe = vi
        .spyOn(androidPackageDirectory, "zipDeclaresAndroidPackage")
        .mockImplementationOnce(async (size, read) => {
          if (rewrite) {
            await writeFile(path, replacement);
            await utimes(path, initial.atime, new Date(initial.mtimeMs + 2000));
          }
          return inspect(size, read);
        });
      try {
        const result = await parseBinaryTarget(path);
        expect(probe).toHaveBeenCalledOnce();
        if (rewrite)
          expect(result).toMatchObject({
            ok: false,
            error: {
              _tag: "BinaryTargetError",
              reason: "target changed while being read",
            },
          });
        else
          expect(result).toMatchObject({
            ok: true,
            value: {
              format: "zip",
              sha256: createHash("sha256").update(original).digest("hex"),
            },
          });
      } finally {
        probe.mockRestore();
      }
    },
  );

  it.each([
    { name: "notes", entries: ["readme.txt"] },
    {
      name: "sources.zip",
      entries: ["src/classes.dex", "lib/AndroidManifest.xml"],
    },
    { name: "bundle.aab", entries: ["classes.dex", "AndroidManifest.xml"] },
    { name: "library.aar", entries: ["AndroidManifest.xml", "classes.jar"] },
    { name: "resources.AAR", entries: ["AndroidManifest.xml"] },
    { name: "App.ipa", entries: ["classes.dex"] },
  ])("keeps $name out of the APK family", async ({ name, entries }) => {
    const root = await createTestTempDirectory("rea-dex-zip-reject-");
    const path = join(root, name);
    await writeFile(path, await dexZip(entries));
    const expected = name.toLowerCase().endsWith(".ipa") ? "ipa" : "zip";
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: expected },
    });
  });

  it("keeps a suffix-selected .apk when the archive has no Android entries", async () => {
    const root = await createTestTempDirectory("rea-apk-suffix-");
    const path = join(root, "empty.apk");
    await writeFile(path, await dexZip(["readme.txt"]));
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "apk" },
    });
  });
});

describe("package signature byte identity", () => {
  it.each([
    { extension: "pkg", signature: "xar!", offset: 0, size: 4 },
    { extension: "dmg", signature: "koly", offset: 0, size: 512 },
  ])(
    "rejects high-bit aliases of $extension magic at both admission boundaries",
    async ({ extension, signature, offset, size }) => {
      const root = await createTestTempDirectory("rea-package-magic-");
      const path = join(root, `input.${extension}`);
      const bytes = Buffer.alloc(size);
      bytes.write(signature, offset, "ascii");
      await writeFile(path, bytes);
      expect(await fixtureFileFormat(path)).toBe(extension);
      expect(await parseBinaryTarget(path)).toMatchObject({
        ok: true,
        value: { format: extension },
      });
      for (let index = 0; index < signature.length; index += 1) {
        const changed = Buffer.from(bytes);
        changed[offset + index] = changed[offset + index]! | 0x80;
        await writeFile(path, changed);
        expect(await fixtureFileFormat(path)).toBe("file");
        expect(await parseBinaryTarget(path)).toMatchObject({
          ok: false,
          error: { _tag: "BinaryTargetError" },
        });
      }
    },
  );
});

describe("raw disk image signatures", () => {
  const rawImage = (write: (bytes: Buffer) => void, size = 4096): Buffer => {
    const bytes = Buffer.alloc(size);
    write(bytes);
    return bytes;
  };
  const mbrEntry = (bytes: Buffer, status: number, type: number): void => {
    bytes[446] = status;
    bytes[450] = type;
    bytes.writeUInt32LE(1, 454);
    bytes.writeUInt32LE(2048, 458);
    bytes[510] = 0x55;
    bytes[511] = 0xaa;
  };
  const gptHeader = (bytes: Buffer, revision: number, size: number): void => {
    bytes.write("EFI PART", 512, "ascii");
    bytes.writeUInt32LE(revision, 520);
    bytes.writeUInt32LE(size, 524);
  };
  const volumeHeader = (bytes: Buffer, signature: string, version: number) => {
    bytes.write(signature, 1024, "ascii");
    bytes.writeUInt16BE(version, 1026);
  };

  const expectDmgAtBothBoundaries = async (
    path: string,
    admitted: boolean,
  ): Promise<void> => {
    expect(await fixtureFileFormat(path)).toBe(admitted ? "dmg" : "file");
    expect(await parseBinaryTarget(path)).toMatchObject(
      admitted
        ? { ok: true, value: { kind: "archive", format: "dmg" } }
        : { ok: false, error: { _tag: "BinaryTargetError" } },
    );
  };

  it("reports a GPT header cut after its signature as truncated", async () => {
    const root = await createTestTempDirectory("rea-raw-dmg-gpt-truncated-");
    const path = join(root, "cut.dmg");
    await writeFile(
      path,
      rawImage((bytes) => bytes.write("EFI PART", 512, "ascii"), 512 + 8),
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      message: expect.stringContaining("GPT header requires 92 bytes"),
      parseFailure: {
        kind: "truncated",
        format: "dmg",
        extent: { availableBytes: 8, requiredBytes: 92 },
      },
    });
    await expect(parseBinaryTarget(path)).resolves.toMatchObject({
      ok: false,
      error: {
        reason: "truncated GPT header: 8 bytes available, at least 92 required",
      },
    });
  });

  it.each([
    {
      layout: "a GUID partition table without a protective MBR",
      bytes: rawImage((bytes) => gptHeader(bytes, 0x0001_0000, 92)),
    },
    {
      layout: "a GPT header whose declared bytes end at EOF",
      bytes: rawImage((bytes) => gptHeader(bytes, 0x0001_0000, 92), 512 + 92),
    },
    {
      layout: "an Apple partition map",
      bytes: rawImage((bytes) => {
        bytes.write("ER", 0, "ascii");
        bytes.write("PM", 512, "ascii");
      }),
    },
    {
      layout: "an MBR partition table",
      bytes: rawImage((bytes) => mbrEntry(bytes, 0x80, 0x0b)),
    },
    {
      layout: "an unpartitioned HFS+ volume",
      bytes: rawImage((bytes) => volumeHeader(bytes, "H+", 4)),
    },
    {
      layout: "an unpartitioned HFSX volume",
      bytes: rawImage((bytes) => volumeHeader(bytes, "HX", 5)),
    },
  ])("admits $layout as a DMG at both boundaries", async ({ bytes }) => {
    const root = await createTestTempDirectory("rea-raw-dmg-");
    const path = join(root, "image.dmg");
    await writeFile(path, bytes);
    await expectDmgAtBothBoundaries(path, true);
    const renamed = join(root, "image.img");
    await writeFile(renamed, bytes);
    expect(await fixtureFileFormat(renamed)).toBe("file");
    expect(await parseBinaryTarget(renamed)).toMatchObject({
      ok: false,
      error: { message: "Cannot open artifact: unsupported binary format" },
    });
  });

  it.each([
    { blob: "zero-filled bytes", bytes: rawImage(() => {}, 1024 * 1024) },
    {
      blob: "a boot signature over an empty table",
      bytes: rawImage((bytes) => {
        bytes[510] = 0x55;
        bytes[511] = 0xaa;
      }),
    },
    {
      blob: "an MBR entry with an invalid status byte",
      bytes: rawImage((bytes) => mbrEntry(bytes, 0x01, 0x0b)),
    },
    {
      blob: "a GPT header with an unknown revision",
      bytes: rawImage((bytes) => gptHeader(bytes, 0x0002_0000, 92)),
    },
    {
      blob: "a GPT header shorter than its defined fields",
      bytes: rawImage((bytes) => gptHeader(bytes, 0x0001_0000, 91)),
    },
    {
      blob: "an extended GPT header missing its final declared byte",
      bytes: rawImage((bytes) => gptHeader(bytes, 0x0001_0000, 128), 512 + 127),
    },
    {
      blob: "a driver descriptor without a partition map entry",
      bytes: rawImage((bytes) => bytes.write("ER", 0, "ascii")),
    },
    {
      blob: "an HFS+ signature with the HFSX version",
      bytes: rawImage((bytes) => volumeHeader(bytes, "H+", 5)),
    },
    {
      blob: "only the first byte of an HFS signature",
      bytes: rawImage((bytes) => bytes.write("H", 1024, "ascii"), 1025),
    },
    {
      blob: "text",
      bytes: Buffer.from("This is not a disk image.\n".repeat(64)),
    },
  ])("refuses $blob named as a DMG at both boundaries", async ({ bytes }) => {
    const root = await createTestTempDirectory("rea-raw-dmg-negative-");
    const path = join(root, "image.dmg");
    await writeFile(path, bytes);
    await expectDmgAtBothBoundaries(path, false);
  });
});
