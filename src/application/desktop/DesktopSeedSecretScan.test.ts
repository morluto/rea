import { gzipSync } from "node:zlib";

import { expect, it } from "vitest";

import { secretsIn } from "../../domain/desktop/buildSecrets.js";
import { zipArchive } from "../../domain/desktop/zipArchive.fixture.js";
import {
  scanSeedFile,
  uncheckedSeedText,
  type SeedScan,
} from "./DesktopSeedSecretScan.js";

const VALUE = "e-Plum7-Kite-Throwaway-42";
const SECRETS = [{ handle: "master", value: VALUE }] as const;

const hiddenZip = (name = "profile.txt", external?: number): Buffer => {
  // 200 repeats deflate without leaving the secret in the stored bytes, and
  // stay under the zip ratio of 100. 400 repeats expand past that ratio.
  const filler = "0123456789".repeat(200);
  return zipArchive([
    {
      name,
      data: `${filler}${VALUE}${filler}`,
      ...(external === undefined ? {} : { external }),
    },
  ]);
};

/** A valid zip shifted by a stub, with directory and local offsets moved with it. */
const prefixedZip = (zip: Buffer): Buffer => {
  const stub = Buffer.from("MZ self-extracting stub\n");
  const shifted = Buffer.concat([stub, zip]);
  const eocd = shifted.length - 22;
  const directory = shifted.readUInt32LE(eocd + 16) + stub.length;
  shifted.writeUInt32LE(directory, eocd + 16);
  shifted.writeUInt32LE(
    shifted.readUInt32LE(directory + 42) + stub.length,
    directory + 42,
  );
  return shifted;
};

const closedReason = (scan: SeedScan): string => {
  expect(scan.unchecked?.kind).toBe("closed");
  return scan.unchecked?.kind === "closed" ? scan.unchecked.reason : "";
};

it("finds a declared secret in a plain file and in its path", async () => {
  expect(
    await scanSeedFile({ path: "notes/plain.txt", bytes: Buffer.from(VALUE) }, [
      ...SECRETS,
    ]),
  ).toEqual({ handles: ["master"] });
  expect(
    await scanSeedFile(
      { path: `notes/${VALUE}.txt`, bytes: Buffer.from("hello") },
      [...SECRETS],
    ),
  ).toEqual({ handles: ["master"] });
});

it("finds a deflated zip member the raw archive does not show", async () => {
  const zip = hiddenZip();
  expect(zip.includes(VALUE)).toBe(false);
  expect(secretsIn(zip, [...SECRETS])).toEqual([]);
  expect(
    await scanSeedFile({ path: "seed/profile.zip", bytes: zip }, [...SECRETS]),
  ).toEqual({ handles: ["master"] });
});

it("finds a deflate member marked with the MS-DOS directory bit", async () => {
  const zip = hiddenZip("profile.txt", 0x10);
  expect(secretsIn(zip, [...SECRETS])).toEqual([]);
  expect(
    await scanSeedFile({ path: "seed/profile.zip", bytes: zip }, [...SECRETS]),
  ).toEqual({ handles: ["master"] });
});

it("refuses a zip after a prepended stub when coverage is incomplete", async () => {
  const zip = prefixedZip(hiddenZip());
  expect(zip[0]).not.toBe(0x50);
  expect(secretsIn(zip, [...SECRETS])).toEqual([]);
  const scan = await scanSeedFile({ path: "seed/profile.exe", bytes: zip }, [
    ...SECRETS,
  ]);
  expect(closedReason(scan)).toBe("not a readable zip archive");
  expect(JSON.stringify(scan)).not.toContain(VALUE);
});

it("refuses a deflated member the central directory does not list", async () => {
  const filler = "0123456789".repeat(200);
  const zip = zipArchive([
    {
      name: "hidden.txt",
      data: `${filler}${VALUE}${filler}`,
      listed: false,
    },
    { name: "profile.txt", data: "hello" },
  ]);
  expect(zip.includes(VALUE)).toBe(false);
  expect(secretsIn(zip, [...SECRETS])).toEqual([]);
  const scan = await scanSeedFile({ path: "seed/profile.zip", bytes: zip }, [
    ...SECRETS,
  ]);
  expect(closedReason(scan)).toBe("not a readable zip archive");
  expect(JSON.stringify(scan)).not.toContain(VALUE);
});

it("publishes a zip that does not hold the secret", async () => {
  const zip = zipArchive([{ name: "profile.txt", data: "hello" }]);
  expect(
    await scanSeedFile({ path: "seed/profile.zip", bytes: zip }, [...SECRETS]),
  ).toEqual({ handles: [] });
});

it("skips the archive read when no secret was declared", async () => {
  const broken = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  expect(
    await scanSeedFile({ path: "seed/profile.zip", bytes: broken }, []),
  ).toEqual({ handles: [] });
});

it("finds a secret in a gzip file that contains a zip", async () => {
  const zip = hiddenZip();
  const gzip = gzipSync(zip);
  expect(secretsIn(gzip, [...SECRETS])).toEqual([]);
  expect(
    await scanSeedFile({ path: "seed/profile.zip.gz", bytes: gzip }, [
      ...SECRETS,
    ]),
  ).toEqual({ handles: ["master"] });
});

it("finds a secret in a gzip member of a zip", async () => {
  const zip = zipArchive([
    { name: "secret.txt.gz", data: gzipSync(Buffer.from(VALUE)) },
  ]);
  expect(
    await scanSeedFile({ path: "seed/profile.zip", bytes: zip }, [...SECRETS]),
  ).toEqual({ handles: ["master"] });
});

it("refuses a zip member whose gzip stream cannot be read", async () => {
  const zip = zipArchive([
    {
      name: "profile.txt.gz",
      data: Uint8Array.from([
        0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0xff, 1, 2, 3,
      ]),
    },
  ]);
  const scan = await scanSeedFile({ path: "seed/profile.zip", bytes: zip }, [
    ...SECRETS,
  ]);
  expect(closedReason(scan)).toContain("not a readable gzip stream");
});

it("refuses an encrypted member, a method it cannot read, and a damaged member", async () => {
  const data = "plain note";
  const encrypted = await scanSeedFile(
    {
      path: "seed/profile.zip",
      bytes: zipArchive([{ name: "profile.txt", data, flags: 1 }]),
    },
    [...SECRETS],
  );
  expect(closedReason(encrypted)).toContain("encrypted");
  expect(JSON.stringify(encrypted)).not.toContain(VALUE);

  const method = await scanSeedFile(
    {
      path: "seed/profile.zip",
      bytes: zipArchive([{ name: "profile.txt", data, method: 12 }]),
    },
    [...SECRETS],
  );
  expect(closedReason(method)).toContain("method 12");

  const damaged = await scanSeedFile(
    {
      path: "seed/profile.zip",
      bytes: zipArchive([{ name: "profile.txt", data, crc: 1 }]),
    },
    [...SECRETS],
  );
  expect(closedReason(damaged)).toContain("damaged");
});

it("refuses a nested zip and an unreadable zip", async () => {
  const nested = zipArchive([{ name: "inner.zip", data: hiddenZip() }]);
  const scan = await scanSeedFile({ path: "seed/profile.zip", bytes: nested }, [
    ...SECRETS,
  ]);
  expect(closedReason(scan)).toContain("archive inside an archive");
  expect(JSON.stringify(scan)).not.toContain(VALUE);

  const broken = await scanSeedFile(
    {
      path: "seed/profile.zip",
      bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]),
    },
    [...SECRETS],
  );
  expect(closedReason(broken)).toBe("not a readable zip archive");
});

it.each([
  ["xz", [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]],
  ["zstd", [0x28, 0xb5, 0x2f, 0xfd]],
  ["zstd", [0x51, 0x2a, 0x4d, 0x18]],
  ["bzip2", [0x42, 0x5a, 0x68]],
  ["7z", [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
] as const)("refuses a %s seed file", async (name, header) => {
  const scan = await scanSeedFile(
    {
      path: `seed/profile.${name}`,
      bytes: Uint8Array.from([...header, 0, 0, 0, 0]),
    },
    [...SECRETS],
  );
  expect(closedReason(scan)).toContain(name);
  expect(scan.handles).toEqual([]);
});

it("refuses xz bytes carried inside gzip", async () => {
  const gzip = gzipSync(
    Uint8Array.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0, 0]),
  );
  const scan = await scanSeedFile({ path: "seed/profile.gz", bytes: gzip }, [
    ...SECRETS,
  ]);
  expect(closedReason(scan)).toContain("xz");
});

it("reads a short skippable prefix as file bytes", async () => {
  const scan = await scanSeedFile(
    {
      path: "seed/profile.txt",
      bytes: Buffer.concat([
        Uint8Array.from([0x51, 0x2a, 0x4d]),
        Buffer.from(VALUE),
      ]),
    },
    [...SECRETS],
  );
  expect(scan).toEqual({ handles: ["master"] });
});

it("refuses a gzip stream that cannot be read", async () => {
  const scan = await scanSeedFile(
    {
      path: "seed/profile.gz",
      bytes: Uint8Array.from([
        0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0xff, 1, 2, 3,
      ]),
    },
    [...SECRETS],
  );
  expect(closedReason(scan)).toContain("not a readable gzip stream");
});

it("keeps the oversized-gzip sentence and names a closed container beside it", () => {
  const directory = "/tmp/bundle";
  expect(
    uncheckedSeedText(
      [{ path: "large.txt.gz", unchecked: { kind: "gzip-too-large" } }],
      directory,
      [],
    ),
  ).toBe(
    "REA could not check inside large.txt.gz: each is a gzip file that expands past 64 MiB, the most REA decompresses to look for known secrets, so REA wrote none of the bundle to /tmp/bundle.",
  );
  expect(
    uncheckedSeedText(
      [
        {
          path: "profile.xz",
          unchecked: {
            kind: "closed",
            reason:
              "the file is an xz file, which the secret scan does not open",
          },
        },
      ],
      directory,
      [],
    ),
  ).toBe(
    "REA could not check inside profile.xz (the file is an xz file, which the secret scan does not open). REA wrote none of the bundle to /tmp/bundle.",
  );
});

it("redacts a declared secret quoted by an unchecked refusal", () => {
  const text = uncheckedSeedText(
    [
      {
        path: "profile.zip",
        unchecked: {
          kind: "closed",
          reason: `the member name is ${VALUE}`,
        },
      },
    ],
    "/tmp/bundle",
    [...SECRETS],
  );
  expect(text).not.toContain(VALUE);
  expect(text).toContain("<secret:master>");
});
