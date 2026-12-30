import { MAX_JSON_DEPTH } from "./jsonValue.js";
import { u32 } from "../../tests/fixtures/netTrace.js";
import { expect, it } from "vitest";
import { tarHeader } from "../../tests/fixtures/tar.js";

import { im4p } from "./apple/image4.fixture.js";
import { applePefContainer } from "./apple/pef.fixture.js";
import { mqlProgram } from "./mqlProgram.fixture.js";

import {
  ESP32C3_APP_SEGMENTS,
  esp8266Image,
  espImage,
} from "../../tests/fixtures/espImage.js";
import { androidSuperFixture } from "../../tests/fixtures/androidSuperImage.js";
import { buildFv } from "../../tests/fixtures/uefiImage.js";
import { buildUnityFs } from "../../tests/fixtures/unityfs.js";
import { buildExt4Image } from "../../tests/fixtures/ext4Image.js";
import { buildErofsImage } from "../../tests/fixtures/erofsImage.js";
import { buildGodotPck } from "../../tests/fixtures/godotPck.js";
import { hermesBytecodeFixture } from "../../tests/fixtures/hermesBytecode.js";
import { arArchive } from "./arFormat.fixture.js";
import { buildNro, buildNso } from "./switchExecutable.fixture.js";
import {
  dotnetResourcesFile,
  resourceString,
} from "../../tests/fixtures/dotnetResources.js";
import {
  recognizeArtifactFormat,
  recognizeBoundedArtifactFormat,
  recognizesArtifactPrefix,
  type RecognizedArtifactFormat,
} from "./artifactFormatRecognition.js";
import { MAX_KUBERNETES_AUDIT_LINE_BYTES } from "./artifactReaderLimits.js";
import { KubernetesAuditEventProbe } from "./linux/kubernetesAuditEventProbe.js";
import { KUBERNETES_AUDIT_JSON_DEPTH } from "./linux/kubernetesAuditRecord.js";
import {
  fullAndroidOtaPayload,
  v1AndroidOtaPayload,
} from "./firmware/androidOtaPayload.fixture.js";
import { sampleAndroidVbmeta } from "./firmware/androidVbmeta.fixture.js";
import {
  buildAndroidSparseImage,
  mixedAndroidSparseImage,
} from "./firmware/androidSparseImage.fixture.js";
import { androidSparseUnsupportedMajor } from "./firmware/androidSparseImage.js";
import { devicetreeFixture } from "./firmware/devicetree.fixture.js";
import { dfuseFile } from "./firmware/dfuse.fixture.js";
import { DFUSE_SUFFIX_BYTES } from "./firmware/dfuse.js";
import { ESP8266_REFUSAL } from "./firmware/espImage.js";
import { espIdfCrc32 } from "./firmware/espNvsItemDecoder.js";
import {
  MCUBOOT_LEGACY_V1_MAGIC,
  MCUBOOT_V1_REFUSAL,
} from "./firmware/mcuboot.js";
import { buildMcubootImage } from "./firmware/mcuboot.fixture.js";
import {
  buildMatterOtaImage,
  buildZigbeeOtaFile,
} from "./firmware/otaImage.fixture.js";
import { buildRomfsImage } from "./firmware/romfs.fixture.js";
import { inventoryRomfsImage } from "./firmware/romfs.js";
import { twoVolumeUbiImage } from "./firmware/ubiImage.fixture.js";
import { buildIso9660Image } from "./iso9660/iso9660.fixture.js";
import { ISO9660_DESCRIPTOR_OFFSET } from "./iso9660/iso9660Structures.js";
import { amigaLoadFile, amigaObjectFile } from "./amigaHunk.fixture.js";
import {
  interleaveMegaDriveSmd,
  megaDriveRom,
} from "./megaDriveRom.fixture.js";
import { hasQualcommMbnHeader } from "./qualcommMbnImage.js";
import { mbnLegacyImage } from "./qualcommMbnImage.fixture.js";
import { N64_MAX_ROM_BYTES } from "./n64Rom.js";
import { n64RomImage } from "./n64Rom.fixture.js";
import {
  luaBytecodeChunk,
  luajitBytecodeChunk,
} from "./luaBytecode.fixture.js";
import { LUA_BYTECODE_RECOGNITION_BYTES } from "./luaBytecode.js";

const AMIGA_CODE = Buffer.from([0x4e, 0x75, 0x00, 0x00]);

const prefetchRecognitionBytes = (mam = false): Buffer => {
  const bytes = Buffer.alloc(512);
  if (mam) {
    Buffer.from("MAM", "ascii").copy(bytes, 0);
    bytes[3] = 4;
    return bytes;
  }
  bytes.writeUInt32LE(23, 0);
  Buffer.from("SCCA", "ascii").copy(bytes, 4);
  return bytes;
};

const headerOnlyInes = (): Buffer => {
  const bytes = Buffer.alloc(16);
  bytes.set([0x4e, 0x45, 0x53, 0x1a, 1, 0]);
  return bytes;
};

const recognize = (bytes: Buffer, extra: { suffix?: Uint8Array } = {}) =>
  recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
    espFlashLayout: false,
    ...extra,
  });

const recognizedFormat = (format: RecognizedArtifactFormat) => ({
  state: "recognized",
  format,
});

it.each([
  {
    label: "a header-only iNES region",
    bytes: headerOnlyInes(),
    format: "ines",
    reason: expect.stringContaining("iNES"),
  },
  {
    label: "an ESP8266 image",
    bytes: esp8266Image(),
    format: "esp-image",
    reason: ESP8266_REFUSAL,
  },
  {
    label: "an Android OTA payload v1 header",
    bytes: v1AndroidOtaPayload(),
    format: "android-ota-payload",
    reason: expect.stringContaining("major version 1"),
  },
  {
    label: "an Android sparse image major version 2 header",
    bytes: buildAndroidSparseImage({ majorVersion: 2 }),
    format: "android-sparse-image",
    reason: androidSparseUnsupportedMajor(2),
  },
  {
    label: "a UBI image with a bad erase-counter header CRC",
    bytes: (() => {
      const bytes = twoVolumeUbiImage();
      bytes.writeUInt32BE(0, 60);
      return bytes;
    })(),
    format: "ubi-image",
    reason: expect.stringContaining("erase-counter header CRC mismatch"),
  },
  {
    label: "a UBI# file shorter than its erase-counter header",
    bytes: twoVolumeUbiImage().subarray(0, 32),
    format: "ubi-image",
    reason: expect.stringContaining("erase-counter header is truncated"),
  },
  {
    label: "a legacy MCUboot v1 image",
    bytes: buildMcubootImage({ magic: MCUBOOT_LEGACY_V1_MAGIC }),
    format: "mcuboot",
    reason: MCUBOOT_V1_REFUSAL,
  },
])("refuses $label in one place", (row) => {
  expect(recognize(row.bytes)).toEqual({
    state: "refused",
    format: row.format,
    reason: row.reason,
    index: expect.any(Number),
  });
});

it.each([4, 8, 15])(
  "recognizes a magic-bearing iNES header cut at %i bytes",
  (length) => {
    const bytes = Buffer.alloc(length);
    bytes.set([0x4e, 0x45, 0x53, 0x1a]);
    expect(recognize(bytes)).toMatchObject(recognizedFormat("ines"));
  },
);

it("recognizes a Lua precompiled chunk from its signature", () => {
  for (const version of ["5.1", "5.2", "5.3", "5.4"] as const)
    expect(recognize(luaBytecodeChunk({ version }))).toMatchObject(
      recognizedFormat("lua-bytecode"),
    );
  const chunk = luaBytecodeChunk({ version: "5.4" });
  expect(
    recognize(chunk.subarray(0, LUA_BYTECODE_RECOGNITION_BYTES)),
  ).toMatchObject(recognizedFormat("lua-bytecode"));
  expect(
    recognize(chunk.subarray(0, LUA_BYTECODE_RECOGNITION_BYTES - 1)),
  ).not.toMatchObject(recognizedFormat("lua-bytecode"));
  for (const version of ["2.0", "2.1"] as const)
    expect(recognize(luajitBytecodeChunk({ version }))).toMatchObject(
      recognizedFormat("lua-bytecode"),
    );
  expect(recognize(Buffer.from([0x1b, 0x4c, 0x4a]))).toMatchObject(
    recognizedFormat("lua-bytecode"),
  );
  expect(recognize(Buffer.from([0x1b, 0x4c]))).not.toMatchObject(
    recognizedFormat("lua-bytecode"),
  );
});

it("recognizes a Nintendo 64 ROM in every byte order", () => {
  for (const order of ["z64", "v64", "n64"] as const) {
    const encoded = n64RomImage({ order }).encoded;
    expect(recognize(encoded)).toMatchObject(recognizedFormat("n64-rom"));
  }
});

it("recognizes a Prefetch header and its MAM container by signature", () => {
  for (const bytes of [
    prefetchRecognitionBytes(),
    prefetchRecognitionBytes(true),
  ])
    expect(recognize(bytes)).toMatchObject(
      recognizedFormat("windows-prefetch"),
    );
});

it("refuses an odd or implausible Nintendo 64 image and still names an oversized one", () => {
  const encoded = n64RomImage().encoded;
  expect(recognize(Buffer.concat([encoded, Buffer.from([0])]))).toMatchObject(
    recognizedFormat("n64-rom"),
  );
  for (const [order, extra] of [
    ["v64", 1],
    ["n64", 2],
  ] as const) {
    const odd = Buffer.concat([
      n64RomImage({ order }).encoded,
      Buffer.alloc(extra),
    ]);
    expect(recognize(odd)).toMatchObject({
      state: "refused",
      format: "n64-rom",
      reason: expect.stringMatching(
        new RegExp(`${order} ROM length .* multiple of .*normalized$`, "u"),
      ),
    });
  }
  const badBoot = n64RomImage({ bootAddress: 0 }).encoded;
  expect(recognize(badBoot)).toMatchObject({
    state: "refused",
    format: "n64-rom",
    reason: expect.stringContaining("Boot address"),
  });
  expect(recognize(encoded.subarray(0, 32))).toMatchObject(
    recognizedFormat("n64-rom"),
  );
  expect(
    recognizeArtifactFormat({
      prefix: encoded,
      fileSize: N64_MAX_ROM_BYTES + 4,
      espFlashLayout: false,
    }),
  ).toMatchObject(recognizedFormat("n64-rom"));
});

it("asks for the DFU trailer only when the prefix claims DfuSe", () => {
  const bytes = dfuseFile({
    targets: [{ alternateSetting: 0, elements: [{ address: 0, data: [1] }] }],
  });
  const claim = recognize(bytes);
  expect(claim).toMatchObject({ state: "needs-input", format: "dfuse" });
  expect(
    recognize(bytes, { suffix: bytes.subarray(-DFUSE_SUFFIX_BYTES) }),
  ).toEqual({ state: "recognized", format: "dfuse", index: claim?.index });
});

it("decides an ESP flash layout before the bootloader image it begins with", () => {
  const bytes = espImage({ segments: ESP32C3_APP_SEGMENTS });
  const pending = recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
  });
  expect(pending).toMatchObject({
    state: "needs-input",
    format: "esp-flash-image",
  });
  const input = { prefix: bytes, fileSize: bytes.length };
  expect(
    recognizeArtifactFormat({ ...input, espFlashLayout: true }, pending),
  ).toMatchObject(recognizedFormat("esp-flash-image"));
  expect(
    recognizeArtifactFormat({ ...input, espFlashLayout: false }, pending),
  ).toMatchObject(recognizedFormat("esp-image"));
});

it("leaves bytes no recognizer claims to the native and named-format routes", () => {
  expect(recognize(Buffer.from("plain text content\n"))).toBeUndefined();
});

it("yields the no-magic Qualcomm MBN check to native DOS MZ executables", () => {
  const mbn = mbnLegacyImage({
    code: Buffer.alloc(256),
    signature: Buffer.alloc(0),
    certificateChain: Buffer.alloc(0),
  });
  expect(recognize(mbn)).toMatchObject(recognizedFormat("qualcomm-mbn"));
  const dosMz = Buffer.from(mbn);
  dosMz.set([0x4d, 0x5a], 0);
  expect(hasQualcommMbnHeader(dosMz)).toBe(true);
  expect(recognize(dosMz)).toBeUndefined();
});

it("recognizes Android boot and vendor boot image prefixes", () => {
  for (const magic of ["ANDROID!", "VNDRBOOT"])
    expect(recognize(Buffer.from(magic))).toMatchObject(
      recognizedFormat("android-boot-image"),
    );
});

it.each(["ANDROID", "VNDRBOO"])(
  "recognizes a %s signature prefix cut before its last byte",
  (magic) => {
    expect(recognize(Buffer.from(magic))).toMatchObject(
      recognizedFormat("android-boot-image"),
    );
  },
);

it.each(["ANDROID", "VNDRBOO"])(
  "requires the complete %s signature when the file extends beyond the observed prefix",
  (magic) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from(magic),
        fileSize: 8,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
    expect(recognize(Buffer.from(magic + "?"))).toBeUndefined();
  },
);

it.each(["", "ANDROI", "VNDRBO", "android!", " ANDROID!", " VNDRBOOT"])(
  "does not recognize non-matching Android boot image prefix %j",
  (prefix) => {
    expect(recognize(Buffer.from(prefix))).toBeUndefined();
  },
);

it("recognizes Android DTBO partition table magic prefixes", () => {
  expect(recognize(Buffer.from([0xd7, 0xb7, 0xab, 0x1e]))).toMatchObject(
    recognizedFormat("android-dtbo"),
  );
  expect(recognize(Buffer.from([0xd7, 0xb7, 0xab]))).toMatchObject(
    recognizedFormat("android-dtbo"),
  );
});

it.each([
  ["two magic bytes", [0xd7, 0xb7]],
  ["a mismatched third byte", [0xd7, 0xb7, 0x00]],
  ["a mismatched fourth byte", [0xd7, 0xb7, 0xab, 0x00]],
])("does not claim a DTBO file with %s", (_label, bytes) => {
  expect(recognize(Buffer.from(bytes))).toBeUndefined();
});

it("requires the observed DTBO prefix to be the physical end of file", () => {
  expect(
    recognizeArtifactFormat({
      prefix: Buffer.from([0xd7, 0xb7, 0xab]),
      fileSize: 4,
      espFlashLayout: false,
    }),
  ).toBeUndefined();
});

it("recognizes a standalone AVB0 vbmeta image and leaves an AVBf footer", () => {
  expect(recognize(sampleAndroidVbmeta())).toMatchObject(
    recognizedFormat("android-vbmeta"),
  );
  expect(recognize(Buffer.from("AVB0"))).toMatchObject(
    recognizedFormat("android-vbmeta"),
  );
  expect(recognize(Buffer.from("AVBf"))).toBeUndefined();
});

it("recognizes a CrAU v2 payload after the uImage magic check", () => {
  expect(recognize(fullAndroidOtaPayload())).toMatchObject(
    recognizedFormat("android-ota-payload"),
  );
});

it("recognizes an auditd log by its first record and leaves plain text alone", () => {
  const record = Buffer.from(
    "type=SYSCALL msg=audit(1700000000.123:1000): arch=c000003e syscall=59 success=yes\n",
  );
  expect(recognize(record)).toMatchObject(recognizedFormat("auditd-log"));
  expect(recognize(Buffer.from("just some text\nand more\n"))).toBeUndefined();
});

it("decides an auditd claim on a multi-megabyte prefix without overflowing the stack", () => {
  const binary = Buffer.alloc(4 * 1024 * 1024, 0xff);
  expect(() => recognize(binary)).not.toThrow();
  expect(recognize(binary)).toBeUndefined();
  const record = Buffer.concat([
    Buffer.from("type=SYSCALL msg=audit(1700000000.123:1000): body\n"),
    Buffer.alloc(4 * 1024 * 1024, 0x41),
  ]);
  expect(recognize(record)).toMatchObject(recognizedFormat("auditd-log"));
});

it("uses the Maven project identity and declared text encoding", () => {
  expect(
    recognize(
      Buffer.from(
        "\uFEFF<project><artifactId>例</artifactId></project>",
        "utf16le",
      ),
    ),
  ).toMatchObject(recognizedFormat("maven-pom"));
  expect(
    recognize(
      Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><project><artifactId>café</artifactId></project>',
        "latin1",
      ),
    ),
  ).toMatchObject(recognizedFormat("maven-pom"));
  expect(
    recognize(
      Buffer.from('<m:project xmlns:m="http://maven.apache.org/POM/4.1.0"/>'),
    ),
  ).toMatchObject(recognizedFormat("maven-pom"));
});

it("checks the depth of the final value and the complete JSON number", () => {
  const nested = (depth: number) =>
    Buffer.from(
      `{"openapi":"3.1.0","x":${"[".repeat(depth)}true${"]".repeat(depth)}}`,
    );
  expect(recognize(nested(MAX_JSON_DEPTH - 1))).toMatchObject(
    recognizedFormat("openapi-json"),
  );
  expect(recognize(nested(MAX_JSON_DEPTH))).toBeUndefined();
  expect(
    recognize(Buffer.from('{"openapi":"3.1.0","x":1e9999}')),
  ).toBeUndefined();
  expect(
    recognize(Buffer.from('{"openapi":"3.1.0","x":-1e9999}')),
  ).toBeUndefined();
});

it.each([
  '"x":1e9999,"x":0',
  '"meta":{"a":-1e9999,"\\u0061":true}',
  '"meta":[{"y":1e9999}],"meta":{}',
  '"openapi":1e9999,"openapi":"3.1.0"',
])("uses only the final values in an OpenAPI object with %s", (members) => {
  expect(
    recognize(Buffer.from(`{"openapi":"3.1.0",${members}}`)),
  ).toMatchObject(recognizedFormat("openapi-json"));
});

it("uses the decoded last root OpenAPI version", () => {
  expect(
    recognize(Buffer.from('{"openapi":null,"open\\u0061pi":"3.0.12"}')),
  ).toMatchObject(recognizedFormat("openapi-json"));
});

it.each([
  "<project/>",
  "<project><nested><modelVersion>4.0.0</modelVersion></nested></project>",
  '<project xmlns="urn:other"><artifactId>a</artifactId></project>',
  "<project><artifactId>x</artifactId>",
  "<!DOCTYPE project><project><artifactId>x</artifactId></project>",
  '{"info":{"openapi":"3.1.0"}}',
  '{"openapi":"3.3.0"}',
  '{"openapi":"3.0.0","openapi":false}',
  '{"openapi":"3.0.0","x":0,"x":1e9999}',
  '{"openapi":"3.0.0","a":{"x":1e9999},"x":0}',
  '{"openapi":"3.0.0","a":[1e9999,0]}',
  '{"openapi":"3.0.0","x":1e9999,"y":-1e9999,"x":0}',
  '{"openapi":"3.1.0"}{}',
  '\uFEFF{"openapi":"3.1.0"}',
])("does not offer a dedicated document reader for %s", (source) => {
  expect(recognize(Buffer.from(source))).toBeUndefined();
});

it("recognizes a Kubernetes audit log by its first event and leaves other JSON alone", () => {
  const event = Buffer.from(
    `${JSON.stringify({
      kind: "Event",
      apiVersion: "audit.k8s.io/v1",
      auditID: "0f5e3b1c-0000-4000-8000-000000000001",
      stage: "RequestReceived",
      requestURI: "/api/v1/namespaces/default/pods",
    })}\n`,
  );
  expect(recognize(event)).toMatchObject(
    recognizedFormat("kubernetes-audit-log"),
  );
  expect(
    recognize(
      Buffer.from(
        `${JSON.stringify({ kind: "Pod", stage: "RequestReceived" })}\n`,
      ),
    ),
  ).toBeUndefined();
  expect(
    recognize(
      Buffer.from(`${JSON.stringify({ auditID: "a", stage: "Started" })}\n`),
    ),
  ).toBeUndefined();
});

it("recognizes an audit record after a BOM or blank lines and ignores other padding", () => {
  const record = JSON.stringify({
    auditID: "a",
    stage: "RequestReceived",
  });
  expect(recognize(Buffer.from(`\n\n${record}\n`))).toMatchObject(
    recognizedFormat("kubernetes-audit-log"),
  );
  expect(
    recognize(
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(`${record}\n`),
      ]),
    ),
  ).toMatchObject(recognizedFormat("kubernetes-audit-log"));
  expect(recognize(Buffer.from(`\u00A0${record}\n`))).toBeUndefined();
  expect(recognize(Buffer.from(`\n{"payload":${record}}\n`))).toBeUndefined();
  expect(
    recognizeArtifactFormat({
      prefix: Buffer.from("\n"),
      fileSize: Buffer.byteLength(`\n${record}\n`),
      espFlashLayout: false,
    }),
  ).toMatchObject({
    state: "needs-input",
    format: "kubernetes-audit-log",
  });
  const probe = new KubernetesAuditEventProbe();
  const head = Buffer.from([0xef, 0xbb]);
  const tail = Buffer.concat([
    Buffer.from([0xbf]),
    Buffer.from(`\n${record}\n`),
  ]);
  probe.write(head);
  probe.write(tail);
  expect(probe.finish(head.length + tail.length)).toBe(true);
  const nest = `{"x":${"[".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}1${"]".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}}`;
  expect(() => recognize(Buffer.from(nest))).not.toThrow();
  expect(recognize(Buffer.from(nest))).toBeUndefined();
  const claimed = `{"pad":"${"x".repeat(5000)}","auditID":"a","stage":"RequestReceived","requestObject":${"[".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}1${"]".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}}`;
  const inline = `{"auditID":"a","stage":"RequestReceived","requestObject":${"[".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}1${"]".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}}`;
  expect(recognize(Buffer.from(inline))).toMatchObject(
    recognizedFormat("kubernetes-audit-log"),
  );
  const replaced = `{"auditID":"a","stage":"RequestReceived","pad":"${"y".repeat(5000)}","stage":"Unknown","requestObject":${"[".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}1${"]".repeat(KUBERNETES_AUDIT_JSON_DEPTH + 8)}}`;
  expect(recognize(Buffer.from(replaced))).toBeUndefined();
  expect(recognize(Buffer.from(claimed))).toMatchObject(
    recognizedFormat("kubernetes-audit-log"),
  );
  const padding = Buffer.alloc(MAX_KUBERNETES_AUDIT_LINE_BYTES, 0x0a);
  const padded = Buffer.concat([padding, Buffer.from(`${record}\n`)]);
  const probeAfterPadding = new KubernetesAuditEventProbe();
  probeAfterPadding.write(padding);
  expect(probeAfterPadding.pending).toBe(true);
  probeAfterPadding.write(Buffer.from(`${record}\n`));
  expect(probeAfterPadding.finish(padded.length)).toBe(true);
  expect(recognize(padded)).toMatchObject(
    recognizedFormat("kubernetes-audit-log"),
  );
});

it("does not claim JSON with nested or malformed Kubernetes audit fields", () => {
  for (const line of [
    '{"payload":{"auditID":"a","stage":"RequestReceived"}}',
    '{"auditID":"a","payload":[{"stage":"RequestReceived"}]}',
    '{"stage":"RequestReceived","payload":{"auditID":"a"}}',
    '{"auditID":42,"stage":"RequestReceived"}',
    '{"auditID":"a","stage":"RequestReceived","stage":"Unknown"}',
    '{"auditID":"a","stage":"RequestReceived","invalid":',
  ])
    expect(recognize(Buffer.from(line))).toBeUndefined();
});

it("seeks the remainder after seeing audit fields in a clipped JSON prefix", () => {
  const first = String.raw`{"auditID":"a","st\u0061ge":"RequestReceived","requestObject":{"message":"`;
  const document = Buffer.from(`${first}€"}}\n`);
  const clipped = document.subarray(0, Buffer.byteLength(first) + 1);
  expect(
    recognizeArtifactFormat({
      prefix: clipped,
      fileSize: document.length,
      espFlashLayout: false,
    }),
  ).toMatchObject({
    state: "needs-input",
    format: "kubernetes-audit-log",
  });
});

it("recognizes an Android sparse image by its 0xED26FF3A magic", () => {
  expect(recognize(mixedAndroidSparseImage())).toMatchObject(
    recognizedFormat("android-sparse-image"),
  );
});

it("keeps a sampled Android sparse magic prefix out of the format", () => {
  const prefix = mixedAndroidSparseImage().subarray(0, 3);
  expect(
    recognizeArtifactFormat({ prefix, fileSize: 4, espFlashLayout: false }),
  ).toBeUndefined();
});

it("recognizes Hermes bytecode by its eight-byte magic or a file cut inside it", () => {
  const hermes = hermesBytecodeFixture();
  expect(recognize(hermes)).toMatchObject(recognizedFormat("hermes-bytecode"));
  expect(recognize(hermes.subarray(0, 7))).toMatchObject(
    recognizedFormat("hermes-bytecode"),
  );
  expect(
    recognize(Buffer.concat([hermes.subarray(0, 7), Buffer.from([0])])),
  ).toBeUndefined();
});

it.each([1, 2, 3, 4, 5, 6, 7])(
  "keeps a %i-byte Hermes magic prefix of a larger file out of the format",
  (length) => {
    expect(
      recognizeArtifactFormat({
        prefix: hermesBytecodeFixture().subarray(0, length),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);

it("recognizes Android super geometry in raw images and templates", () => {
  for (const bytes of [
    androidSuperFixture("raw"),
    androidSuperFixture("template"),
  ])
    expect(recognize(bytes)).toMatchObject(
      recognizedFormat("android-super-image"),
    );
});

it("requires more than an isolated Android super magic at a raw geometry offset", () => {
  const bytes = Buffer.alloc(12288);
  bytes.writeUInt32LE(0x616c4467, 4096);
  expect(recognize(bytes)).toBeUndefined();
});

it("leaves an ISO 9660 image with super geometry bytes in its system area alone", () => {
  const { bytes } = buildIso9660Image();
  androidSuperFixture("raw").copy(bytes, 4096, 4096, 4148);
  expect(recognize(bytes)).toMatchObject(recognizedFormat("iso9660"));
});

it("leaves a native DOS MZ executable with interior super geometry alone", () => {
  const bytes = Buffer.alloc(12288);
  bytes.set([0x4d, 0x5a]);
  bytes.writeUInt16LE(24, 4);
  bytes.writeUInt16LE(4, 8);
  androidSuperFixture("raw").copy(bytes, 4096, 4096, 4148);
  expect(recognize(bytes)).toBeUndefined();
});

it("claims an Amiga Hunk header cut after its magic", () => {
  for (const magic of [
    [0x00, 0x00, 0x03, 0xf3],
    [0x00, 0x00, 0x03, 0xe7],
  ])
    expect(recognize(Buffer.from(magic))).toMatchObject(
      recognizedFormat("amiga-hunk"),
    );
  expect(recognize(Buffer.from([0x00, 0x00, 0x03]))).toBeUndefined();
  expect(recognize(Buffer.from([0x00, 0x00, 0x03, 0xf2]))).toBeUndefined();
});

it.each([16, 17, 18])(
  "recognizes FIT from an FDT v%s structure in a bounded prefix",
  (version) => {
    const bytes = devicetreeFixture(
      { name: "", children: [{ name: "images" }] },
      version,
    );
    const structureOffset = bytes.readUInt32BE(8);
    const prefix = bytes.subarray(0, structureOffset + 20);
    expect(
      recognizeArtifactFormat({
        prefix,
        fileSize: bytes.length,
        espFlashLayout: false,
      }),
    ).toMatchObject(recognizedFormat("fit"));
  },
);

it.each([1, 2, 3, 4])(
  "recognizes a whole-file FDT magic cut after %i bytes",
  (length) => {
    const magic = Buffer.from([0xd0, 0x0d, 0xfe, 0xed]);
    expect(recognize(magic.subarray(0, length))).toMatchObject(
      recognizedFormat("devicetree"),
    );
  },
);

it.each([
  [4, 64],
  [5, 5],
])(
  "keeps the FDT header refusal with %i available and %i file bytes",
  (available, fileSize) => {
    const prefix = Buffer.from([0xd0, 0x0d, 0xfe, 0xed, 0]).subarray(
      0,
      available,
    );
    expect(
      recognizeArtifactFormat({ prefix, fileSize, espFlashLayout: false }),
    ).toMatchObject({
      state: "refused",
      format: "devicetree",
      reason: `FDT header is truncated: ${available} bytes, expected 28`,
    });
  },
);

it("does not claim an FDT magic prefix of a longer file", () => {
  const magic = Buffer.from([0xd0, 0x0d, 0xfe, 0xed]);
  expect(
    recognizeArtifactFormat({
      prefix: magic.subarray(0, 3),
      fileSize: 64,
      espFlashLayout: false,
    }),
  ).toBeUndefined();
});

it("keeps FIT recognition within the v16 structure block before the strings block", () => {
  const bytes = devicetreeFixture(
    { name: "", children: [{ name: "images" }] },
    16,
  );
  const strings = bytes.readUInt32BE(8) + 8;
  bytes.writeUInt32BE(strings, 12);
  bytes.writeUInt32BE(bytes.length - strings, 32);
  expect(recognize(bytes)).toMatchObject(recognizedFormat("devicetree"));
});

it.each([16, 17])(
  "refuses an overlapping v%s structure and strings declaration as a devicetree",
  (version) => {
    const bytes = devicetreeFixture(
      { name: "", children: [{ name: "images" }] },
      version,
    );
    const structure = bytes.readUInt32BE(8);
    bytes.writeUInt32BE(structure - 8, 12);
    bytes.writeUInt32BE(16, 32);
    expect(recognize(bytes)).toMatchObject({
      state: "refused",
      format: "devicetree",
      reason: "Overlapping FDT blocks",
    });
  },
);

it.each([8, 12, 19])(
  "does not recognize FIT when the declared structure ends after %s bytes",
  (structureSize) => {
    const bytes = devicetreeFixture({
      name: "",
      children: [{ name: "images" }],
    });
    bytes.writeUInt32BE(structureSize, 36);
    expect(recognize(bytes)).toMatchObject(recognizedFormat("devicetree"));
  },
);

it("recognizes a UBI image by its erase-counter header", () => {
  expect(recognize(twoVolumeUbiImage())).toMatchObject(
    recognizedFormat("ubi-image"),
  );
});

it("recognizes an Image4 IM4P container", () => {
  expect(
    recognize(im4p({ payload: Buffer.from("kernel-bytes") })),
  ).toMatchObject(recognizedFormat("apple-img4"));
});

it("recognizes Classic Mac OS PEF (Joy!peff) containers across architectures", () => {
  expect(recognize(applePefContainer({ architecture: "pwpc" }))).toMatchObject(
    recognizedFormat("apple-pef"),
  );
  expect(recognize(applePefContainer({ architecture: "m68k" }))).toMatchObject(
    recognizedFormat("apple-pef"),
  );
  expect(
    recognize(
      applePefContainer({
        architecture: Buffer.from([0x00, 0x01, 0x02, 0x03]),
      }),
    ),
  ).toMatchObject(recognizedFormat("apple-pef"));
});

it.each(["ex4", "ex5"] as const)(
  "recognizes a MetaTrader %s program",
  (container) => {
    expect(recognize(mqlProgram({ container }))).toMatchObject(
      recognizedFormat("mql-program"),
    );
  },
);

it.each([1, 211, 212, 1024])(
  "keeps a Godot pack containing ustar at byte 257 with %i data bytes",
  (length) => {
    const pack = buildGodotPck(2, [
      { path: "a".repeat(153) + "ustar", data: Buffer.alloc(length) },
    ]);
    expect(pack.subarray(257, 263).toString("latin1")).toBe("ustar\0");
    expect(recognize(pack)).toMatchObject(recognizedFormat("godot-pck"));
    expect(
      recognizeBoundedArtifactFormat({
        prefix: pack,
        fileSize: pack.length,
        xmlPlistSignature: false,
      }),
    ).toBe("godot-pck");
  },
);

it.each([
  { field: "mode", offset: 100 },
  { field: "checksum", offset: 148 },
])(
  "falls back to a short tar marker with an invalid $field only when no other format matches",
  ({ offset }) => {
    const header = tarHeader({ name: "example" }, 0).subarray(0, 300);
    header[offset] = 0x39;
    expect(recognize(header)).toMatchObject(recognizedFormat("tar"));
    const archive = arArchive([{ name: "data.bin", data: Buffer.alloc(256) }]);
    header.copy(archive, 100, 100);
    expect(recognize(archive)).toMatchObject(recognizedFormat("ar"));
  },
);

it.each([
  "PK\u0003\u0004notes",
  "NES\u001a",
  "PS-X EXE",
  "EX-report.txt",
  "EX5notes.txt",
  "GDPC.txt",
  "UnityFS",
  "-rom1fs-",
])(
  "recognizes a tar whose first member name %j spells another format's magic",
  (name) => {
    const block = tarHeader({ name, zeroMetadata: true }, 0);
    expect(recognize(block.subarray(0, 511))).toMatchObject(
      recognizedFormat("tar"),
    );

    expect(recognize(Buffer.concat([block, Buffer.alloc(1024)]))).toMatchObject(
      recognizedFormat("tar"),
    );
  },
);

it.each([
  {
    label: "a Godot signature without a supported pack header",
    prepare: (bytes: Buffer) => {
      bytes.write("GDPC", 0, "ascii");
    },
    fallback: recognizedFormat("godot-pck"),
  },
  {
    label: "a UnityFS signature without a supported bundle header",
    prepare: (bytes: Buffer) => {
      bytes.write("UnityFS\0", 0, "ascii");
    },
    fallback: recognizedFormat("unityfs"),
  },
  {
    label: "a refused cartridge header",
    prepare: (bytes: Buffer) => {
      bytes.set(headerOnlyInes());
      bytes[4] = 255;
    },
    fallback: {
      state: "refused",
      format: "ines",
      reason: expect.stringContaining("iNES"),
    },
  },
  {
    label: "an NRO extending beyond the file",
    prepare: (bytes: Buffer) => {
      buildNro().copy(bytes);
      bytes.writeUInt32LE(bytes.length + 1, 0x18);
    },
    fallback: recognizedFormat("nro"),
  },
  {
    label: "an NSO signature without stored segments",
    prepare: (bytes: Buffer) => {
      bytes.write("NSO0", 0, "ascii");
    },
    fallback: recognizedFormat("nso"),
  },
  {
    label: "an NSO segment extending beyond the file",
    prepare: (bytes: Buffer) => {
      buildNso().copy(bytes);
      bytes.writeUInt32LE(bytes.length, 0x60);
    },
    fallback: recognizedFormat("nso"),
  },
  {
    label: "a Zigbee OTA identifier without a header",
    prepare: (bytes: Buffer) => {
      buildZigbeeOtaFile().copy(bytes, 0, 0, 4);
    },
    fallback: recognizedFormat("zigbee-ota"),
  },
  {
    label: "a Zigbee OTA file extending beyond the file",
    prepare: (bytes: Buffer) => {
      buildZigbeeOtaFile({ totalImageSize: bytes.length + 1 }).copy(bytes);
    },
    fallback: recognizedFormat("zigbee-ota"),
  },
  {
    label: "a Matter OTA identifier without a prefix",
    prepare: (bytes: Buffer) => {
      buildMatterOtaImage().copy(bytes, 0, 0, 4);
    },
    fallback: recognizedFormat("matter-ota"),
  },
  {
    label: "a Matter OTA image extending beyond the file",
    prepare: (bytes: Buffer) => {
      buildMatterOtaImage({ totalSize: bytes.length + 1 }).copy(bytes);
    },
    fallback: recognizedFormat("matter-ota"),
  },
])(
  "keeps $label until a pending ISO descriptor is resolved",
  ({ prepare, fallback }) => {
    const { bytes } = buildIso9660Image();
    prepare(bytes);
    const input = {
      prefix: bytes.subarray(0, 4096),
      fileSize: bytes.length,
      espFlashLayout: false,
    };
    const descriptor = bytes.subarray(
      ISO9660_DESCRIPTOR_OFFSET,
      ISO9660_DESCRIPTOR_OFFSET + 7,
    );
    const pending = recognizeArtifactFormat(input);
    expect(pending).toMatchObject({ state: "needs-input", format: "iso9660" });
    const resume = (descriptor: Uint8Array) =>
      recognizeArtifactFormat(
        {
          ...input,
          iso9660Descriptor: descriptor,
        },
        pending,
      );
    expect(resume(descriptor)).toMatchObject(recognizedFormat("iso9660"));
    expect(resume(Buffer.alloc(7))).toMatchObject(fallback);
    expect(
      recognizeBoundedArtifactFormat({
        prefix: input.prefix,
        fileSize: input.fileSize,
        iso9660Descriptor: descriptor,
        xmlPlistSignature: false,
      }),
    ).toBe("iso9660");
  },
);

it("recognizes the descriptor signature at sector 16 or asks for it", () => {
  const { bytes } = buildIso9660Image();
  expect(recognize(bytes)).toMatchObject(recognizedFormat("iso9660"));
  const prefix = bytes.subarray(0, 4096);
  const pending = recognizeArtifactFormat({
    prefix,
    fileSize: bytes.length,
    espFlashLayout: false,
  });
  expect(pending).toMatchObject({ state: "needs-input", format: "iso9660" });
  expect(
    recognizeArtifactFormat(
      {
        prefix,
        fileSize: bytes.length,
        espFlashLayout: false,
        iso9660Descriptor: bytes.subarray(
          ISO9660_DESCRIPTOR_OFFSET,
          ISO9660_DESCRIPTOR_OFFSET + 7,
        ),
      },
      pending,
    ),
  ).toMatchObject(recognizedFormat("iso9660"));
  expect(recognize(Buffer.alloc(40_000))).toBeUndefined();
});

it("leaves descriptor version support to the ISO 9660 parser", () => {
  const { bytes } = buildIso9660Image();
  bytes[ISO9660_DESCRIPTOR_OFFSET + 6] = 3;
  expect(recognize(bytes)).toMatchObject(recognizedFormat("iso9660"));
});

it("recognizes an image that ends inside its first descriptor sector", () => {
  const { bytes } = buildIso9660Image();
  const truncated = bytes.subarray(0, ISO9660_DESCRIPTOR_OFFSET + 6);
  expect(recognize(truncated)).toMatchObject(recognizedFormat("iso9660"));
  expect(recognize(truncated.subarray(0, -1))).toBeUndefined();
});

it("lets a prefix the table recognizes outrank whole-file firmware probes", () => {
  const volume = buildFv({ files: [] }).buffer;
  const { bytes } = buildIso9660Image({
    files: [{ path: "bios.fd", bytes: volume }],
  });
  expect(bytes.includes("_FVH", 0, "ascii")).toBe(true);
  expect(recognizesArtifactPrefix(bytes, bytes.length)).toBe(true);
  expect(recognizesArtifactPrefix(bytes.subarray(0, 4096), bytes.length)).toBe(
    false,
  );
  expect(recognizesArtifactPrefix(volume, volume.length)).toBe(false);
});

it("recognizes a Debian package ar archive whose first member is debian-binary", () => {
  const deb = arArchive([
    { name: "debian-binary", data: Buffer.from("2.0\n", "ascii") },
  ]);
  expect(recognize(deb)).toMatchObject(recognizedFormat("deb"));
  const bsdDeb = arArchive([
    {
      name: "debian-binary",
      data: Buffer.from("2.0\n", "ascii"),
      bsdName: true,
    },
  ]);
  expect(recognize(bsdDeb)).toMatchObject(recognizedFormat("deb"));
});

it("recognizes Amiga Hunk load and object files from header structure", () => {
  expect(
    recognize(amigaLoadFile({ hunks: [{ type: "code", bytes: AMIGA_CODE }] })),
  ).toMatchObject({ state: "recognized", format: "amiga-hunk" });
  expect(
    recognize(
      amigaObjectFile([
        { name: "obj.o", hunks: [{ type: "code", bytes: AMIGA_CODE }] },
      ]),
    ),
  ).toMatchObject({ state: "recognized", format: "amiga-hunk" });
});

it("does not claim Amiga Hunk words that fail header structure", () => {
  const words = (...values: number[]): Buffer => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
    return bytes;
  };
  expect(recognize(words(0x3f3, 0, 2, 0))).toMatchObject(
    recognizedFormat("amiga-hunk"),
  );
  expect(recognize(words(0x3f3, 0, 0))).toBeUndefined();
  expect(recognize(words(0x3f3, 0, 1, 1))).toBeUndefined();
  expect(recognize(words(0x3f3, 0, 1, 0, 1, 2, 2))).toBeUndefined();
  expect(recognize(words(0x3e7, 1, 0x41424344, 0xdeadbeef))).toBeUndefined();
});

it("recognizes a Mega Drive image and an SMD dump, and yields to ELF", () => {
  const plain = megaDriveRom();
  expect(recognize(plain)).toMatchObject(recognizedFormat("mega-drive-rom"));
  const smd = interleaveMegaDriveSmd(megaDriveRom({ imageBytes: 16 * 1024 }));
  expect(recognize(smd)).toMatchObject(recognizedFormat("mega-drive-rom"));
  expect(
    recognizeArtifactFormat({
      prefix: smd.subarray(0, 4096),
      fileSize: smd.length,
      espFlashLayout: false,
    }),
  ).toMatchObject(recognizedFormat("mega-drive-rom"));
  // 233 and 489 blocks put 0xE9, the ESP image magic, in the copier
  // header's block-count byte. The SMD signature is decided before the ESP
  // image, and before the ESP flash layout needs another read. The prefix
  // reaches the ISO 9660 descriptor at 32 KiB, as inventory routes read it.
  for (const blocks of [233, 489]) {
    const collides = interleaveMegaDriveSmd(
      megaDriveRom({ imageBytes: blocks * 16 * 1024 }),
    );
    expect(collides[0]).toBe(0xe9);
    for (const espFlashLayout of [false, undefined])
      expect(
        recognizeArtifactFormat({
          prefix: collides.subarray(0, 0x9000),
          fileSize: collides.length,
          espFlashLayout,
        }),
      ).toMatchObject(recognizedFormat("mega-drive-rom"));
  }
  const elf = megaDriveRom();
  elf[0] = 0x7f;
  elf[1] = 0x45;
  elf[2] = 0x4c;
  elf[3] = 0x46;
  expect(recognize(elf)?.format).not.toBe("mega-drive-rom");
  const mz = megaDriveRom();
  mz[0] = 0x4d;
  mz[1] = 0x5a;
  expect(recognize(mz)?.format).not.toBe("mega-drive-rom");
});

it.each(["ar", "nro"] as const)(
  "keeps an earlier %s signature over a bare tar marker",
  (format) => {
    const bytes = Buffer.alloc(300);
    if (format === "ar") bytes.write("!<arch>\n");
    else bytes.write("NRO0", 16);
    bytes.write("ustar", 257);
    expect(recognize(bytes)).toMatchObject(recognizedFormat(format));
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        xmlPlistSignature: false,
      }),
    ).toBe(format);
  },
);

it.each(["!<arch>\n", "!<thin>\n"])(
  "keeps a framed %j member whose name contains an NRO signature",
  (magic) => {
    const bytes = arArchive([{ name: "report--NRO0", data: Buffer.alloc(0) }]);
    bytes.write(magic, 0, "ascii");
    expect(bytes.toString("ascii", 16, 20)).toBe("NRO0");
    expect(recognize(bytes)).toMatchObject(recognizedFormat("ar"));
  },
);

it("keeps an NRO when the leading bytes look like ar without a member header", () => {
  const bytes = buildNro();
  expect(recognize(bytes)).toMatchObject(recognizedFormat("nro"));
  bytes.write("!<arch>\n", 0, "ascii");
  expect(recognize(bytes)).toMatchObject(recognizedFormat("nro"));
});

it.each([
  ["a truncated cartridge", Buffer.from([0x4e, 0x45, 0x53, 0x1a, 255])],
  ["a Godot pack", Buffer.from("GDPC")],
  ["a UnityFS bundle", Buffer.from("UnityFS")],
])("keeps an ISO descriptor when its system area resembles %s", (_, marker) => {
  const { bytes } = buildIso9660Image();
  marker.copy(bytes);
  expect(recognize(bytes)).toMatchObject(recognizedFormat("iso9660"));
  expect(
    recognizeBoundedArtifactFormat({
      prefix: bytes.subarray(0, 4096),
      fileSize: bytes.length,
      xmlPlistSignature: false,
      iso9660Descriptor: bytes.subarray(32768, 32775),
    }),
  ).toBe("iso9660");
});

it.each(["readme.txt", "report--NRO0"])(
  "keeps ISO recognition ahead of an ar member named %s in the system area",
  (name) => {
    const { bytes } = buildIso9660Image();
    arArchive([{ name, data: Buffer.from("test") }]).copy(bytes);
    expect(recognize(bytes)).toMatchObject(recognizedFormat("iso9660"));
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        xmlPlistSignature: false,
      }),
    ).toBe("iso9660");
  },
);

it.each([
  ["ext4", () => buildExt4Image([]).bytes],
  ["erofs", () => buildErofsImage([]).bytes],
] as const)(
  "recognizes %s behind an incomplete pack or bundle header",
  (format, build) => {
    const bytes = build();
    const input = {
      prefix: bytes.subarray(0, 4096),
      fileSize: bytes.length,
      iso9660Descriptor: Buffer.alloc(7),
      xmlPlistSignature: false,
      espFlashLayout: false,
    };
    const check = (expected: RecognizedArtifactFormat) => {
      expect(recognizeArtifactFormat(input)).toMatchObject(
        recognizedFormat(expected),
      );
      expect(recognizeBoundedArtifactFormat(input)).toBe(expected);
    };
    check(format);
    bytes.write("GDPC", 0, "ascii");
    check(format);
    bytes.write("UnityFS\0", 0, "ascii");
    bytes.writeUInt32BE(8, 8);
    check(format);
    buildGodotPck(2, []).copy(bytes);
    check("godot-pck");
    buildUnityFs([{ path: "file", data: "sample" }]).copy(bytes);
    check("unityfs");
  },
);

it.each([
  ["header padding", 52n, false],
  ["inline directory", 97n, false],
  ["trailing directory", 97n, true],
  ["data padding", 111n, false],
] as const)(
  "keeps an ISO descriptor when a UnityFS size omits required %s bytes",
  (_, declaredSize, blocksInfoAtEnd) => {
    const bundle = buildUnityFs([], {
      blockCompression: 0,
      blocksInfoCompression: 0,
      blocksInfoAtEnd,
    });
    expect(bundle.readUInt32BE(40)).toBe(34);
    expect(bundle.length).toBe(blocksInfoAtEnd ? 98 : 112);
    const { bytes } = buildIso9660Image();
    bundle.copy(bytes);
    expect(recognize(bytes)).toMatchObject(recognizedFormat("unityfs"));
    bytes.writeBigUInt64BE(declaredSize, 32);
    if (declaredSize === 52n) {
      bytes.writeUInt32BE(0, 40);
      bytes.writeUInt32BE(0, 44);
    }
    expect(recognize(bytes)).toMatchObject(recognizedFormat("iso9660"));
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes.subarray(0, 4096),
        fileSize: bytes.length,
        xmlPlistSignature: false,
        iso9660Descriptor: bytes.subarray(32768, 32775),
      }),
    ).toBe("iso9660");
  },
);

it("applies the UnityFS alignment change to format 6 from Unity 2019.4.15", () => {
  const { bytes } = buildIso9660Image();
  for (const [engineVersion, expected] of [
    ["2019.4.14f1", "unityfs"],
    ["2019.4.15f1", "iso9660"],
  ] as const) {
    buildUnityFs([], {
      formatVersion: 6,
      engineVersion,
      blockCompression: 0,
      blocksInfoCompression: 0,
    }).copy(bytes);
    expect(recognize(bytes)).toMatchObject(recognizedFormat(expected));
  }
});

it.each([
  ["nro", buildNro],
  ["godot-pck", () => buildGodotPck(2, [])],
  ["unityfs", () => buildUnityFs([{ path: "data", data: "sample" }])],
  ["nso", buildNso],
  ["zigbee-ota", buildZigbeeOtaFile],
  ["matter-ota", buildMatterOtaImage],
] as const)(
  "recognizes a complete %s without reading an unrelated ISO descriptor",
  (format, build) => {
    const prefix = build();
    expect(recognizeArtifactFormat({ prefix, fileSize: 65536 })).toMatchObject(
      recognizedFormat(format),
    );
  },
);

it("recognizes ordinary and thin ar without mistaking late Debian markers for packages", () => {
  const plainAr = arArchive([
    { name: "hello.o", data: Buffer.from("object", "ascii") },
  ]);
  const lateDebianBinary = arArchive([
    { name: "hello.o", data: Buffer.from("object", "ascii") },
    { name: "debian-binary", data: Buffer.from("2.0\n", "ascii") },
  ]);
  for (const bytes of [
    plainAr,
    lateDebianBinary,
    Buffer.from("!<arch>\n"),
    Buffer.from("!<thin>\n"),
  ])
    expect(recognize(bytes)).toMatchObject(recognizedFormat("ar"));
});

it("recognizes a .NET resource set by its magic and ResourceManager header", () => {
  const set = dotnetResourcesFile({ title: resourceString("Listary") });
  expect(recognize(set)).toMatchObject(recognizedFormat("dotnet-resources"));
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0xbeefcace, 0);
  expect(recognize(header)).not.toMatchObject(
    recognizedFormat("dotnet-resources"),
  );
});

it("recognizes a standalone ESP-IDF NVS partition and ignores erased or unaligned files", () => {
  const nvs = Buffer.alloc(4096, 0xff);
  nvs.writeUInt32LE(0xffff_fffe, 0);
  nvs.writeUInt32LE(1, 4);
  nvs[8] = 0xfe;
  nvs.writeUInt32LE(espIdfCrc32(nvs.subarray(4, 28)), 28);
  expect(recognize(nvs)).toMatchObject(recognizedFormat("esp-nvs"));
  expect(recognize(Buffer.alloc(4096, 0xff))).toBeUndefined();
  expect(
    recognizeArtifactFormat({
      prefix: nvs,
      fileSize: 4100,
      espFlashLayout: false,
    }),
  ).toBeUndefined();
});

it("recognizes a Linux romfs image from its -rom1fs- prefix", () => {
  const romfs = buildRomfsImage({
    volumeName: "root",
    entries: [{ kind: "file", name: "init", content: "hi" }],
  }).bytes;
  expect(recognize(romfs)).toMatchObject({
    state: "recognized",
    format: "romfs",
  });
  expect(recognizesArtifactPrefix(romfs.subarray(0, 16), romfs.length)).toBe(
    true,
  );
  expect(recognize(romfs.subarray(0, 15))).toMatchObject(
    recognizedFormat("romfs"),
  );
  expect(recognize(romfs.subarray(0, 8))).toMatchObject(
    recognizedFormat("romfs"),
  );
  expect(recognize(romfs.subarray(0, 7))).toMatchObject(
    recognizedFormat("romfs"),
  );
});

it("recognizes EVTX by its signature or a file cut inside it, independently of structural validity", () => {
  for (const bytes of [Buffer.from("ElfFile\0"), Buffer.from("ElfFile")])
    expect(recognize(bytes)).toMatchObject(recognizedFormat("evtx"));
  for (const bytes of [
    Buffer.from("ElfFIle\0"),
    Buffer.from("ElfFileX"),
    Buffer.from("ElfChnk\0"),
  ])
    expect(recognize(bytes)).toBeUndefined();
});

it("recognizes a .NET trace by its versioned header, not by its name in text", () => {
  for (const next of [20, 0])
    expect(
      recognize(Buffer.concat([Buffer.from("Nettrace"), u32(next)])),
    ).toMatchObject(recognizedFormat("nettrace"));
  for (const bytes of [
    Buffer.from("Nettrace"),
    Buffer.from("Nettrace files are recorded by dotnet-trace"),
  ])
    expect(recognize(bytes)?.format).not.toBe("nettrace");
});

it("recognizes an MCUboot 0x96f3b83d image prefix", () => {
  expect(recognize(buildMcubootImage())).toMatchObject(
    recognizedFormat("mcuboot"),
  );
});

it("recognizes Zigbee and Matter OTA files by their file identifiers", () => {
  expect(recognize(buildZigbeeOtaFile())).toMatchObject(
    recognizedFormat("zigbee-ota"),
  );
  expect(recognize(buildMatterOtaImage())).toMatchObject(
    recognizedFormat("matter-ota"),
  );
});

it("recognizes a valid romfs with ustar bytes inside file data", async () => {
  const image = buildRomfsImage({
    entries: [
      { kind: "file", name: "payload", content: Buffer.alloc(600, 65) },
    ],
  });
  const bytes = image.bytes;
  expect(image.headerOffsets.get("payload")).toBe(96);
  bytes.write("ustar\0", 257, "latin1");
  bytes.writeUInt32BE(0, 12);
  let sum = 0;
  for (let at = 0; at < Math.min(512, image.fullSize); at += 4)
    sum = (sum + bytes.readUInt32BE(at)) >>> 0;
  bytes.writeUInt32BE(-sum >>> 0, 12);
  const parsed = await inventoryRomfsImage(bytes.length, {
    read: async (offset, length) =>
      Buffer.from(bytes.subarray(offset, offset + length)),
  });
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.stoppedBy).toBeUndefined();
  expect(parsed.value.metadata.superblock_checksum.valid).toBe(true);
  expect(parsed.value.entries).toHaveLength(1);
  expect(recognize(bytes)).toMatchObject(recognizedFormat("romfs"));
});
