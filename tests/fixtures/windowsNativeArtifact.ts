import { createHash } from "node:crypto";

export const windowsNativeArtifactFixture = () => {
  const peOffset = 64;
  const optionalHeaderOffset = peOffset + 4 + 20;
  const optionalHeaderSize = 64;
  const bytes = Buffer.alloc(optionalHeaderOffset + optionalHeaderSize);
  bytes.write("MZ");
  bytes.writeUInt32LE(peOffset, 0x3c);
  bytes.write("PE\0\0", peOffset, "ascii");
  bytes.writeUInt16LE(0x8664, peOffset + 4);
  bytes.writeUInt16LE(optionalHeaderSize, peOffset + 4 + 16);
  bytes.writeUInt16LE(0x20b, optionalHeaderOffset);
  const manifest = {
    packageVersion: "1.0.0",
    platform: "win32",
    architecture: "x64",
    abiVersion: 1,
    nodeApiVersion: 8,
    artifact: "rea-windows-x64.node",
    artifactSha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return { bytes, manifest };
};

export const windowsDelayImportFixture = () => {
  const { bytes: identity, manifest } = windowsNativeArtifactFixture();
  const optional = 88;
  const directory = optional + 112 + 13 * 8;
  const section = optional + 240;
  const descriptors = 512;
  const delaySection = section + 40;
  const delaySlots = descriptors + 192;
  const bytes = Buffer.alloc(delaySlots + 32);
  identity.copy(bytes);
  bytes.writeUInt16LE(2, 70);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt32LE(16, optional + 108);
  bytes.writeUInt32LE(0x1000, directory);
  bytes.writeUInt32LE(64, directory + 4);
  bytes.writeUInt32LE(192, section + 8);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(192, section + 16);
  bytes.writeUInt32LE(descriptors, section + 20);
  bytes.writeUInt32LE(0xc000_0040, section + 36);
  bytes.writeUInt32LE(1, descriptors);
  bytes.writeUInt32LE(0x10b0, descriptors + 4);
  bytes.writeUInt32LE(0x10a0, descriptors + 8);
  bytes.write("fixture.dll\0", descriptors + 176, "ascii");
  bytes.write(".didat", delaySection, "ascii");
  bytes.writeUInt32LE(32, delaySection + 8);
  bytes.writeUInt32LE(0x2000, delaySection + 12);
  bytes.writeUInt32LE(32, delaySection + 16);
  bytes.writeUInt32LE(delaySlots, delaySection + 20);
  bytes.writeUInt32LE(0xc000_0040, delaySection + 36);
  bytes.writeUInt32LE(0x2000, descriptors + 12);
  bytes.writeUInt32LE(0x1040, descriptors + 16);
  bytes.write("One\0", descriptors + 106, "ascii");
  bytes.writeBigUInt64LE(0x1068n, descriptors + 64);
  bytes.writeBigUInt64LE((1n << 63n) | 2n, descriptors + 72);
  bytes.writeBigUInt64LE(1n, delaySlots);
  bytes.writeBigUInt64LE(2n, delaySlots + 8);
  return {
    bytes,
    manifest,
    directory,
    section,
    descriptors,
    delaySection,
    delaySlots,
  };
};
