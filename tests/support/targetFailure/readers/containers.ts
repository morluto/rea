import { truncatedAfterDebianBinaryBytes } from "../../../../src/deb/DebPackage.fixture.js";
import { buildAndroidSparseImage } from "../../../../src/domain/firmware/androidSparseImage.fixture.js";
import { zipArchive } from "../../../../src/domain/desktop/zipArchive.fixture.js";
import { buildIso9660Image } from "../../../../src/domain/iso9660/iso9660.fixture.js";
import { INTEL_HEX_I32_GAP } from "../../../../src/domain/firmware/hexRecords.fixture.js";
import { androidVbmetaHeader } from "../../../../src/domain/firmware/androidVbmeta.fixture.js";
import {
  RP2040_FAMILY,
  uf2Block,
  uf2File,
  uf2Image,
} from "../../../../src/domain/firmware/uf2.fixture.js";
import { buildUnityFs } from "../../../fixtures/unityfs.js";
import { buildGodotPck } from "../../../fixtures/godotPck.js";
import { buildBootImage } from "../../../fixtures/androidBootImage.js";
import { im4p } from "../../../../src/domain/apple/image4.fixture.js";
import { targetFailureReaders, type TargetFailureCase } from "../registry.js";

const zipMemberPastEof = (): Buffer => {
  const bytes = zipArchive([
    { name: "member.bin", data: "valid member bytes" },
  ]);
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  if (central < 0) throw new Error("Expected a ZIP central directory");
  bytes.writeUInt32LE(bytes.length + 1024, central + 42);
  return bytes;
};

const conflictingUf2 = (): Buffer =>
  Buffer.from(
    uf2File([
      ...uf2Image(RP2040_FAMILY, 0x1000_0000, Buffer.from([0x01, 0x02])),
      uf2Block({
        address: 0x1000_0000,
        payload: [0xff],
        blockNo: 0,
        numBlocks: 1,
        familyId: RP2040_FAMILY,
      }),
    ]),
  );

/** An ISO 9660 image whose subdirectory record points back at the root. */
const iso9660DirectoryCycle = (): Buffer => {
  const { bytes, layout } = buildIso9660Image({
    files: [{ path: "dir/a.txt", bytes: Buffer.from("a") }],
  });
  const record = layout.primaryRecords.get("dir");
  const root = layout.directoryBlocks.get("");
  if (record === undefined || root === undefined)
    throw new Error("Expected the ISO 9660 fixture's directory layout");
  bytes.writeUInt32LE(root, record + 2);
  bytes.writeUInt32BE(root, record + 6);
  return bytes;
};

/** An ISO 9660 image cut one byte into its only file's extent. */
const iso9660ExtentCutOff = (): Buffer => {
  const { bytes, layout } = buildIso9660Image({
    files: [{ path: "top.txt", bytes: Buffer.from("cut-off download\n") }],
  });
  const record = layout.primaryRecords.get("top.txt");
  if (record === undefined)
    throw new Error("Expected the ISO 9660 fixture's file record");
  return bytes.subarray(0, bytes.readUInt32LE(record + 2) * 2048 + 1);
};

const containerCases: readonly TargetFailureCase[] = [
  {
    name: "android-ota-payload-header-cut-short",
    kind: "truncated",
    bytes: () =>
      Buffer.concat([
        Buffer.from("CrAU", "latin1"),
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 2]),
      ]),
    facts: {
      format: "android-ota-payload",
      offset: 0,
      field: "header",
      available_bytes: 12,
      required_bytes: 24,
    },
    identity: false,
  },
  {
    name: "android-sparse-header-cut-short",
    kind: "truncated",
    bytes: () => buildAndroidSparseImage({ blockSize: 4 }).subarray(0, 20),
    facts: {
      format: "android-sparse-image",
      offset: 0,
      field: "sparse_header",
      available_bytes: 20,
      required_bytes: 28,
    },
    identity: false,
  },
  {
    name: "iso9660-directory-cycle",
    kind: "malformed",
    bytes: iso9660DirectoryCycle,
    facts: { format: "iso9660", field: "extent_location" },
    identity: false,
  },
  {
    name: "iso9660-extent-cut-off",
    kind: "truncated",
    bytes: iso9660ExtentCutOff,
    facts: { format: "iso9660", field: "data_length" },
    identity: false,
  },
  {
    name: "zip-member-past-eof",
    kind: "malformed",
    bytes: zipMemberPastEof,
    facts: {
      format: "zip",
      reason:
        "ZIP archive is malformed: read at 1162 extends beyond the 138-byte archive",
    },
    identity: false,
  },
  {
    name: "intel-hex-record-checksum",
    kind: "malformed",
    bytes: () => Buffer.from(INTEL_HEX_I32_GAP.replace("BEEFC3", "BEEFC4")),
    facts: {
      format: "intel-hex",
      reason:
        "Intel HEX is malformed: line 4: record type 00 checksum 0xc4 does not match computed 0xc3",
    },
    identity: false,
  },
  {
    name: "unityfs-header-cut-short",
    kind: "truncated",
    bytes: () => buildUnityFs([{ path: "data", data: "x" }]).subarray(0, 20),
    facts: {
      format: "unityfs",
      offset: 0,
      field: "header",
      available_bytes: 20,
      required_bytes: 41,
    },
    identity: false,
  },
  {
    name: "godot-pck-header-cut-short",
    kind: "truncated",
    bytes: () =>
      buildGodotPck(4, [{ path: "res://data.txt", data: "x" }]).subarray(0, 88),
    facts: {
      format: "godot-pck",
      offset: 0,
      field: "header",
      available_bytes: 88,
      required_bytes: 104,
    },
    identity: false,
  },
  {
    name: "android-vbmeta-header-cut-short",
    kind: "truncated",
    bytes: () => androidVbmetaHeader().subarray(0, 4),
    facts: {
      format: "android-vbmeta",
      offset: 0,
      field: "header",
      available_bytes: 4,
      required_bytes: 256,
    },
    identity: false,
  },
  {
    name: "systemd-journal-header-cut-short",
    kind: "truncated",
    bytes: () =>
      Buffer.concat([Buffer.from("LPKSHHRH", "latin1"), Buffer.alloc(32)]),
    facts: {
      format: "systemd-journal",
      offset: 0,
      field: "header",
      available_bytes: 40,
      required_bytes: 208,
    },
    identity: false,
  },
  {
    name: "android-boot-image-header-cut-short",
    kind: "truncated",
    bytes: () => buildBootImage({ version: 0 }).subarray(0, 100),
    facts: {
      format: "android-boot-image",
      offset: 0,
      field: "header",
      available_bytes: 100,
      required_bytes: 1632,
    },
    identity: false,
  },
  {
    name: "image4-container-cut-short",
    kind: "truncated",
    bytes: () => im4p().subarray(0, 12),
    facts: {
      format: "apple-img4",
      offset: 0,
      field: "value",
      available_bytes: 12,
      required_bytes: im4p().length,
    },
    identity: false,
  },
  {
    name: "uf2-conflicting-rewrite",
    kind: "malformed",
    bytes: conflictingUf2,
    facts: {
      format: "uf2",
      reason:
        "UF2 is malformed: family 0xe48bff56 (RP2040) address 0x10000000 is written with different values by block 0 (0x01) and block 1 (0xff)",
    },
    identity: false,
  },
];

export default targetFailureReaders([
  {
    operation: "inspect_deb_package",
    cases: [
      {
        name: "deb-ar-magic-cut-short",
        kind: "truncated",
        bytes: () => Buffer.from("!<arch>"),
        facts: {
          format: "deb",
          field: "magic",
          offset: 0,
          available_bytes: 7,
          required_bytes: 8,
        },
        identity: true,
      },
      {
        name: "deb-control-member-cut-short",
        kind: "truncated",
        bytes: truncatedAfterDebianBinaryBytes,
        facts: {
          format: "deb",
          field: "member_data",
          offset: 132,
          available_bytes: 5,
          required_bytes: 64,
        },
        identity: true,
      },
    ],
  },
  { operation: "inspect_artifact", session: true, cases: containerCases },
]);
