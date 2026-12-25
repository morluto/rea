import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../tests/fixtures/universalMacho.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { ghidraCompanionDsymDigest } from "./GhidraCompanionDsym.js";
import { createGhidraTargetSnapshot } from "./GhidraTargetSnapshot.js";

const image = (cpuType: number, cpuSubtype: number, label: string) => {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpuType, 4);
  bytes.writeUInt32LE(cpuSubtype, 8);
  bytes.write(label, 32, "ascii");
  return { bytes, cpuType, cpuSubtype };
};

const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const stage = async (
  target: { readonly cpuType: number; readonly cpuSubtype: number },
  companion: Buffer,
) => {
  const root = await createTestTempDirectory("rea-companion-dsym-");
  const runtime = join(root, "runtime");
  await mkdir(runtime);
  const targetPath = join(root, "universal");
  const { bytes, slices } = universalMacho([
    image(target.cpuType, target.cpuSubtype, "target"),
  ]);
  await writeFile(targetPath, bytes);
  const dwarfPath = join(
    `${targetPath}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    "universal",
  );
  await mkdir(dirname(dwarfPath), { recursive: true });
  await writeFile(dwarfPath, companion);
  const slice = slices[0]!;
  const resources = new ArtifactResourceScope();
  const digest = await ghidraCompanionDsymDigest(
    targetPath,
    resources,
    undefined,
    slice,
  );
  const snapshot = await createGhidraTargetSnapshot(
    targetPath,
    runtime,
    sha256(bytes),
    { platform: "linux", slice, resourceScope: resources },
  );
  const staged = await readFile(
    join(
      `${snapshot.path}.dSYM`,
      "Contents",
      "Resources",
      "DWARF",
      basename(snapshot.path),
    ),
  ).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return null;
    throw cause;
  });
  return { digest, committed: snapshot.companionDsymSha256, staged };
};

const LIB64_X86_64 = { cpuType: CPU_X86_64, cpuSubtype: 0x80000003 };
const plain = image(CPU_X86_64, 3, "x86_64 dwarf");
const lib64 = image(CPU_X86_64, 0x80000003, "lib64 dwarf");
const arm64 = image(CPU_ARM64, 0, "arm64 dwarf");
const x86_64h = image(CPU_X86_64, 8, "x86_64h dwarf");

it.each([
  ["universal", universalMacho([arm64, plain]).bytes, plain.bytes],
  ["thin", plain.bytes, plain.bytes],
  [
    "universal with an exact match",
    universalMacho([plain, lib64]).bytes,
    lib64.bytes,
  ],
])(
  "stages the x86_64 DWARF for a LIB64 slice from a %s dSYM",
  async (_, companion, expected) => {
    expect(await stage(LIB64_X86_64, companion)).toEqual({
      digest: sha256(expected),
      committed: sha256(expected),
      staged: expected,
    });
  },
);

it.each([
  ["LIB64 x86_64", "x86_64h", LIB64_X86_64, x86_64h],
  [
    "arm64",
    "arm64e",
    { cpuType: CPU_ARM64, cpuSubtype: 0 },
    image(CPU_ARM64, 0x80000002, "arm64e dwarf"),
  ],
  ["arm64e", "arm64", { cpuType: CPU_ARM64, cpuSubtype: 0x80000002 }, arm64],
])("does not stage %s with %s DWARF", async (_target, _dsym, target, dwarf) => {
  for (const companion of [universalMacho([dwarf]).bytes, dwarf.bytes])
    expect(await stage(target, companion)).toEqual({
      digest: null,
      committed: null,
      staged: null,
    });
});

it("does not choose between several slices that differ only in capability bits", async () => {
  const companion = universalMacho([
    image(CPU_ARM64, 0x81000002, "arm64e v1 dwarf"),
    image(CPU_ARM64, 0x82000002, "arm64e v2 dwarf"),
  ]).bytes;
  expect(
    await stage({ cpuType: CPU_ARM64, cpuSubtype: 0x80000002 }, companion),
  ).toEqual({ digest: null, committed: null, staged: null });
});
