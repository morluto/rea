import { afterEach, expect, it, vi } from "vitest";
import { crc32, gzipSync, zstdCompressSync } from "node:zlib";

import { arArchive, arMemberHeader } from "../domain/arFormat.fixture.js";
import { writeTarChecksum } from "../../tests/fixtures/tar.js";
import {
  debPackageSchema,
  inspectDebPackageInputSchema,
} from "../domain/deb/debPackage.js";
import { projectDebPackageView } from "../domain/analysisView/debPackageView.js";
import {
  DebPackageAllowanceFailure,
  DebPackageCapacityFailure,
  DebPackageFormatFailure,
} from "./DebPackage.errors.js";
import {
  DEFAULT_CONTROL_TEXT,
  debPackageFixture,
  notArBytes,
  paxRecord,
  tarArchive,
  tarMember,
  truncatedAfterDebianBinaryBytes,
  truncatedArMemberBytes,
  xzStub,
  type DebTarEntrySpec,
} from "./DebPackage.fixture.js";
import {
  DEB_PACKAGE_LIMITATIONS,
  parseDebPackage,
  undecodableTarNamesLimitation,
  unreadableRelationshipsDetail,
} from "./DebPackageParser.js";
import {
  compressXz,
  replaceXzBindingForTests,
  XZ_DICTIONARY_MAX_BYTES,
} from "./xzDecoder.js";
import { zstandardWindowFrameFixture } from "../../tests/fixtures/zipZstandard.js";
import {
  collectEntriesWithCoverage,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { ArArtifactReader } from "../artifacts/ArArtifactReader.js";
import { TarArtifactReader } from "../artifacts/tar/TarArtifactReader.js";

const artifact = (bytes: Uint8Array) => ({
  path: "/artifacts/hello.deb",
  sha256: "a".repeat(64),
  bytes: bytes.length,
});

const parse = (bytes: Uint8Array, overrides: Record<string, number> = {}) =>
  parseDebPackage(
    bytes,
    artifact(bytes),
    inspectDebPackageInputSchema.parse({
      path: "/artifacts/hello.deb",
      ...overrides,
    }),
  );

const parseDataEntries = (dataEntries: readonly DebTarEntrySpec[]) =>
  parse(debPackageFixture({ dataEntries }));

const parseDataTar = (dataTar: Buffer) =>
  parse(
    arArchive([
      { name: "debian-binary", data: Buffer.from("2.0\n", "utf8") },
      {
        name: "control.tar.gz",
        data: gzipSync(
          tarArchive([{ name: "./control", content: DEFAULT_CONTROL_TEXT }]),
        ),
      },
      { name: "data.tar.gz", data: gzipSync(dataTar) },
    ]),
  );

afterEach(() => {
  replaceXzBindingForTests(undefined);
});

const paragraphReads = vi.hoisted(() => ({ largest: 0 }));

vi.mock("../domain/desktop/aptRepositories.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../domain/desktop/aptRepositories.js")
    >();
  return {
    ...actual,
    deb822Paragraphs: (
      ...args: Parameters<typeof actual.deb822Paragraphs>
    ): ReturnType<typeof actual.deb822Paragraphs> => {
      const found = actual.deb822Paragraphs(...args);
      paragraphReads.largest = Math.max(paragraphReads.largest, found.length);
      return found;
    },
  };
});

const expectFailure = async <Failure>(
  run: () => Promise<unknown>,
  ErrorType: new (...args: never[]) => Failure,
): Promise<Failure> => {
  try {
    await run();
  } catch (cause: unknown) {
    expect(cause).toBeInstanceOf(ErrorType);
    return cause as Failure;
  }
  throw new Error("Expected Debian package parse failure");
};

it("reads identity, relationships, scripts, inventory, and md5sums cross-check", async () => {
  const report = await parse(debPackageFixture());
  expect(report.ar.magic).toBe("!<arch>\n");
  expect(report.ar.format_version).toBe("2.0");
  expect(report.ar.members.map((member) => member.name)).toEqual([
    "debian-binary",
    "control.tar.gz",
    "data.tar.gz",
  ]);
  expect(report.control).toMatchObject({
    package: "hello",
    version: { raw: "1:2.03-1", epoch: 1, upstream: "2.03", revision: "1" },
    architecture: "all",
    maintainer: "Alice <alice@example.com>",
    installed_size: 12,
    homepage: "https://example.invalid/hello",
    description_summary: "greeting tool",
    essential: false,
    conffiles: { present: true, count: 1 },
    md5sums: { present: true, count: 1 },
  });
  expect(report.control?.relationships.depends).toEqual([
    [
      {
        name: "libc6",
        arch_qualifier: null,
        operator: ">=",
        version: "2.34",
        arch_restriction: null,
      },
    ],
    [
      {
        name: "python3",
        arch_qualifier: "any",
        operator: null,
        version: null,
        arch_restriction: null,
      },
      {
        name: "python3-minimal",
        arch_qualifier: null,
        operator: ">=",
        version: "3.11",
        arch_restriction: null,
      },
    ],
    [
      {
        name: "foo",
        arch_qualifier: null,
        operator: null,
        version: null,
        arch_restriction: {
          negated: false,
          architectures: ["amd64", "i386"],
        },
      },
    ],
    [
      {
        name: "bar",
        arch_qualifier: null,
        operator: ">=",
        version: "1.0",
        arch_restriction: { negated: true, architectures: ["armel"] },
      },
    ],
  ]);
  expect(report.control?.maintainer_scripts).toEqual(
    ["preinst", "postinst", "prerm", "postrm", "config"].map((name) => ({
      name,
      interpreter: "/bin/sh",
      bytes: 17,
    })),
  );
  expect(report.data_entries.map((entry) => [entry.path, entry.type])).toEqual([
    [".", "directory"],
    ["usr", "directory"],
    ["usr/bin", "directory"],
    ["usr/bin/hello", "file"],
    ["usr/bin/hi", "symlink"],
    ["etc", "directory"],
    ["etc/hello.conf", "file"],
  ]);
  expect(
    report.data_entries.find((entry) => entry.path === "usr/bin/hi"),
  ).toMatchObject({
    link_target: "hello",
  });
  expect(report.md5sums_cross_check).toEqual({
    listed: 1,
    present: 1,
    missing_from_inventory: 0,
    missing_from_md5sums: 1,
    conffiles_missing_from_md5sums: 1,
  });
  expect(report.coverage.status).toBe("complete");
  expect(report.limitations).toEqual([
    DEB_PACKAGE_LIMITATIONS.readOnly,
    DEB_PACKAGE_LIMITATIONS.noSignatures,
    DEB_PACKAGE_LIMITATIONS.noScriptText,
    DEB_PACKAGE_LIMITATIONS.md5NoHash,
  ]);
});

it("reports partial coverage when non-zero bytes follow the data tar end marker", async () => {
  const visible = tarMember({ name: "./usr/bin/visible", content: "x" });
  const hidden = tarMember({ name: "./usr/bin/hidden", content: "y" });
  const report = await parseDataTar(
    Buffer.concat([visible, Buffer.alloc(1024), hidden, Buffer.alloc(1024)]),
  );
  expect(report.data_entries.map((entry) => entry.path)).toEqual([
    "usr/bin/visible",
  ]);
  expect(report.coverage.status).toBe("partial");
  const trailing = [...hidden].filter((byte) => byte !== 0).length;
  expect(report.limitations).toContain(
    `${String(trailing)} non-zero byte(s) follow the tar end-of-archive marker in data.tar.gz; they were not inventoried.`,
  );

  const secondBlock = Buffer.alloc(512);
  secondBlock[0] = 1;
  const nonzeroSecond = await parseDataTar(
    Buffer.concat([visible, Buffer.alloc(512), secondBlock]),
  );
  expect(nonzeroSecond.coverage.status).toBe("partial");

  const padded = await parseDataTar(
    Buffer.concat([visible, Buffer.alloc(1024 + 5120)]),
  );
  expect(padded.coverage.status).toBe("complete");
});

const HIDDEN = Buffer.from("hidden payload");
const packedDeb = (
  suffix: "gz" | "zst",
  extra: { readonly control?: Buffer; readonly data?: Buffer },
): Buffer => {
  const pack = suffix === "gz" ? gzipSync : zstdCompressSync;
  const none = Buffer.alloc(0);
  const control = tarArchive([
    { name: "./control", content: DEFAULT_CONTROL_TEXT },
  ]);
  const data = tarArchive([{ name: "./usr/bin/visible", content: "x" }]);
  return arArchive([
    { name: "debian-binary", data: Buffer.from("2.0\n", "utf8") },
    {
      name: `control.tar.${suffix}`,
      data: Buffer.concat([pack(control), extra.control ?? none]),
    },
    {
      name: `data.tar.${suffix}`,
      data: Buffer.concat([
        pack(data.subarray(0, 700)),
        pack(data.subarray(700)),
        extra.data ?? none,
      ]),
    },
  ]);
};
const bytesAfterStream = (count: number, member: string): string =>
  `${String(count)} non-zero byte(s) follow the compressed stream in ${member}; they were not inventoried.`;

it.each([
  { suffix: "gz", place: "directly", gap: 0 },
  { suffix: "gz", place: "after zeros", gap: 8 },
  { suffix: "zst", place: "directly", gap: 0 },
  { suffix: "zst", place: "after zeros", gap: 8 },
] as const)(
  "keeps the inventory and reports bytes that follow a $suffix stream $place",
  async ({ suffix, gap }) => {
    const hidden = Buffer.concat([Buffer.alloc(gap), HIDDEN]);
    for (const member of ["control", "data"] as const) {
      const report = await parse(packedDeb(suffix, { [member]: hidden }));
      expect(report.control?.package).toBe("hello");
      expect(report.data_entries.map(({ path }) => path)).toEqual([
        "usr/bin/visible",
      ]);
      expect(report.coverage).toMatchObject({
        status: "partial",
        examined_control_bytes: 2048,
        examined_data_bytes: 2048,
      });
      expect(
        report.limitations.filter((text) => text.includes("compressed stream")),
      ).toEqual([bytesAfterStream(HIDDEN.length, `${member}.tar.${suffix}`)]);
    }
  },
);

it.each(["gz", "zst"] as const)(
  "keeps coverage complete when only zeros follow a %s stream",
  async (suffix) => {
    const zeros = Buffer.alloc(512);
    const report = await parse(
      packedDeb(suffix, { control: zeros, data: zeros }),
    );
    expect(report.coverage.status).toBe("complete");
    expect(report.limitations.join(" ")).not.toContain("compressed stream");
  },
);

it.each([0x28b52ffd, 0x502a4d18, 0x5f2a4d18])(
  "reports an incomplete trailing Zstandard marker %i after the last frame",
  async (magic) => {
    const marker = Buffer.alloc(4);
    marker.writeUInt32BE(magic);
    for (const length of [1, 2, 3]) {
      const tail = marker.subarray(0, length);
      const report = await parse(
        packedDeb("zst", { control: tail, data: tail }),
      );
      expect(report.coverage.status).toBe("partial");
      expect(
        report.limitations.filter((text) => text.includes("compressed stream")),
      ).toEqual([
        bytesAfterStream(length, "control.tar.zst"),
        bytesAfterStream(length, "data.tar.zst"),
      ]);
      expect(report.data_entries.map(({ path }) => path)).toEqual([
        "usr/bin/visible",
      ]);
    }
  },
);

it("applies max_data_bytes to a gzip stream that other bytes follow", async () => {
  const error = await expectFailure(
    () => parse(packedDeb("gz", { data: HIDDEN }), { max_data_bytes: 1024 }),
    DebPackageCapacityFailure,
  );
  expect(error.resource).toBe("max_data_bytes");
});

it("keeps the bytes after a control stream on a later data failure", async () => {
  const error = await expectFailure(
    () =>
      parse(
        packedDeb("gz", {
          control: HIDDEN,
          data: gzipSync("x").subarray(0, 12),
        }),
      ),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("truncated");
  expect(error.partial?.limitations).toContain(
    bytesAfterStream(HIDDEN.length, "control.tar.gz"),
  );
});

it.each(["gzip", "zstd", "xz", "none"] as const)(
  "decodes %s control and data members",
  async (compression) => {
    const report = await parse(
      debPackageFixture({
        controlCompression: compression,
        dataCompression: compression,
      }),
    );
    expect(report.control?.package).toBe("hello");
    expect(
      report.data_entries.some((entry) => entry.path === "usr/bin/hello"),
    ).toBe(true);
    expect(
      report.ar.members
        .filter((member) => member.role === "control" || member.role === "data")
        .map((member) => member.compression),
    ).toEqual([compression, compression]);
  },
);

it("decodes xz data after reading gzip control", async () => {
  const report = await parse(
    debPackageFixture({
      controlCompression: "gzip",
      dataCompression: "xz",
    }),
  );
  expect(report.control?.package).toBe("hello");
  expect(
    report.data_entries.some((entry) => entry.path === "usr/bin/hello"),
  ).toBe(true);
  expect(report.ar.members.map((member) => member.name)).toEqual([
    "debian-binary",
    "control.tar.gz",
    "data.tar.xz",
  ]);
});

it("refuses a truncated xz control member", async () => {
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlCompression: "xz",
          controlMemberBytes: xzStub(),
        }),
      ),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("truncated");
  expect(error.message).toMatch(/truncated xz/u);
  expect(error.partial?.ar.members.map((member) => member.name)).toEqual([
    "debian-binary",
    "control.tar.xz",
    "data.tar.gz",
  ]);
  expect(error.partial?.control).toBeNull();
});

it.each(["gzip", "zstd"] as const)(
  "refuses a truncated %s control member",
  async (compression) => {
    const tar = tarArchive([
      { name: "./control", content: DEFAULT_CONTROL_TEXT },
    ]);
    const packed =
      compression === "gzip" ? gzipSync(tar) : zstdCompressSync(tar);
    const error = await expectFailure(
      () =>
        parse(
          debPackageFixture({
            controlCompression: compression,
            controlMemberBytes: packed.subarray(0, packed.length - 4),
          }),
        ),
      DebPackageFormatFailure,
    );
    expect(error.kind).toBe("truncated");
    expect(error.message).toMatch(
      new RegExp(
        `truncated ${compression === "zstd" ? "Zstandard" : "gzip"}`,
        "u",
      ),
    );
    expect(error.partial?.ar.members.map((member) => member.name)).toEqual([
      "debian-binary",
      `control.tar.${compression === "zstd" ? "zst" : "gz"}`,
      "data.tar.gz",
    ]);
    expect(error.partial?.control).toBeNull();
  },
);

it("reports a corrupt gzip control member as malformed", async () => {
  const tar = tarArchive([
    { name: "./control", content: DEFAULT_CONTROL_TEXT },
  ]);
  const corrupt = Buffer.from(gzipSync(tar));
  corrupt[0] = 0x00;
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlCompression: "gzip",
          controlMemberBytes: corrupt,
        }),
      ),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toMatch(/not a readable gzip stream/u);
});

it("refuses an xz control member that expands past max_control_bytes", async () => {
  const error = await expectFailure(
    () =>
      parse(debPackageFixture({ controlCompression: "xz" }), {
        max_control_bytes: 1024,
      }),
    DebPackageCapacityFailure,
  );
  expect(error.resource).toBe("max_control_bytes");
  expect(error.message).toMatch(/control\.tar\.xz/u);
  expect(error.partial?.ar.members.map((member) => member.name)).toContain(
    "control.tar.xz",
  );
});

it("refuses xz members when the native decoder cannot load", async () => {
  const bytes = debPackageFixture({ controlCompression: "xz" });
  replaceXzBindingForTests({
    status: "unavailable",
    cause: Object.assign(new Error("dlopen failed"), {
      code: "ERR_DLOPEN_FAILED",
    }),
  });
  const error = await expectFailure(
    () => parse(bytes),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("unsupported");
  expect(error.message).toMatch(/unavailable on this platform/u);
});

it("reports a Zstandard frame above the decoder window as an allowance, not damage", async () => {
  const { compressed } = zstandardWindowFrameFixture(0x90);
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlCompression: "zstd",
          controlMemberBytes: compressed,
        }),
      ),
    DebPackageAllowanceFailure,
  );
  expect(error.failure).toMatchObject({
    kind: "limit",
    limit: { name: "zstd_window_bytes", maximum: 2 ** 27 },
  });
  expect(error.message).toContain("fixed 128 MiB allowance");
  expect(error.partial?.ar.members.map((member) => member.name)).toContain(
    "control.tar.zst",
  );
});

it("reads only the first control paragraph however many follow", async () => {
  paragraphReads.largest = 0;
  const report = await parse(
    debPackageFixture({
      controlText: `Package: hello\nVersion: 1.0\nArchitecture: all\n\n${"a:b\n\n".repeat(100_000)}`,
    }),
  );
  expect(report.control).toMatchObject({
    package: "hello",
    version: { raw: "1.0" },
  });
  expect(paragraphReads.largest).toBe(1);
});

it("reports an unreadable tar mode as null with a malformed issue", async () => {
  const report = await parseDataEntries([
    { name: "./", type: "5", mode: 0o755, content: "" },
    { name: "./usr/bin/hello", content: "", modeField: "07x5\0" },
  ]);
  const entry = report.data_entries.find(({ path }) =>
    path.endsWith("usr/bin/hello"),
  );
  expect(entry?.mode).toBeNull();
  expect(report.issues).toContainEqual(
    expect.objectContaining({ kind: "malformed", field: "mode" }),
  );
  expect(report.coverage.status).toBe("partial");
});

it("does not choose a package identity or dependencies from repeated control fields", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        DEFAULT_CONTROL_TEXT + "pAcKaGe: other\ndepends: libother,\n liblast\n",
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.control).toMatchObject({
    package: null,
    version: { raw: "1:2.03-1" },
    relationships: { depends: null },
  });
  expect(report.control?.relationships.pre_depends).toHaveLength(1);
  expect(report.data_entries.length).toBeGreaterThan(0);
  expect(report.issues).toMatchObject([
    { kind: "malformed", member: "control.tar", field: "control" },
  ]);
  expect(debPackageSchema.parse(report)).toEqual(report);
});

it("bounds repeated field diagnostics and keeps duplicate values out of Evidence", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        DEFAULT_CONTROL_TEXT +
        "Homepage: https://user:discard@example.invalid\n" +
        "X-Note: private\n".repeat(1_000),
    }),
  );
  expect(report.control?.homepage).toBeNull();
  expect(report.issues).toHaveLength(1);
  expect(JSON.stringify(report)).not.toMatch(/discard|private/u);
});

it("flags repeated extension fields without including their names or values", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        DEFAULT_CONTROL_TEXT + "X-My-Field: sample1\nx-my-field: sample2\n",
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.control?.package).toBe("hello");
  expect(report.issues).toHaveLength(1);
  expect(JSON.stringify(report.issues)).not.toMatch(/my-field|sample/iu);
});

it("does not treat continuations or later paragraphs as repeated control fields", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        DEFAULT_CONTROL_TEXT +
        "Description-Extra: text\n Depends: example\n\nPackage: other\nDepends: other\n",
    }),
  );
  expect(report.coverage.status).toBe("complete");
  expect(report.control?.package).toBe("hello");
  expect(report.control?.relationships.depends).toHaveLength(4);
});

it("keeps missing optional control fields null rather than empty", async () => {
  const report = await parse(
    debPackageFixture({
      controlText: "Package: hello\nVersion: 1.0\nArchitecture: all\n",
      conffiles: null,
      md5sums: null,
      scripts: false,
    }),
  );
  expect(report.control).toMatchObject({
    package: "hello",
    version: { raw: "1.0", epoch: null, upstream: "1.0", revision: null },
    homepage: null,
    description_summary: null,
    essential: null,
    source: null,
    multi_arch: null,
    conffiles: { present: false, count: null },
    md5sums: { present: false, count: null },
    maintainer_scripts: [],
    relationships: {
      depends: null,
      pre_depends: null,
      recommends: null,
    },
  });
  expect(report.md5sums_cross_check).toBeNull();
});

it("refuses bytes that are not an ar archive", async () => {
  const error = await expectFailure(
    () => parse(notArBytes()),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toMatch(/ar magic/u);
  expect(error.partial).toBeUndefined();
});

it("reports a Debian ar magic cut before its last byte as truncated", async () => {
  const error = await expectFailure(
    () => parse(Buffer.from("!<arch>", "latin1")),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("truncated");
  expect(error.message).toMatch(/ar magic is truncated/u);
  expect(error.partial).toBeUndefined();
});

it.each(["!", "!<arc", "!<arch>\r"])(
  "keeps %j as a malformed Debian ar magic",
  async (magic) => {
    const error = await expectFailure(
      () => parse(Buffer.from(magic, "latin1")),
      DebPackageFormatFailure,
    );
    expect(error.kind).toBe("malformed");
    expect(error.message).toMatch(/ar magic/u);
  },
);

it("keeps debian-binary when a later ar member is truncated", async () => {
  const error = await expectFailure(
    () => parse(truncatedAfterDebianBinaryBytes()),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("truncated");
  expect(error.partial?.ar.format_version).toBe("2.0");
  expect(error.partial?.ar.members.map((member) => member.name)).toEqual([
    "debian-binary",
  ]);
});

it.each([
  ["an invalid header", Buffer.from("not an ar header".padEnd(60))],
  ["a BSD name past the end", arMemberHeader("#1/40", 40, true)],
])(
  "stops both ar walks at the same member before %s",
  async (_label, trailer) => {
    const bytes = Buffer.concat([debPackageFixture(), trailer]);
    const error = await expectFailure(
      () => parse(bytes),
      DebPackageFormatFailure,
    );
    const debNames = error.partial?.ar.members.map((member) => member.name);
    expect(debNames).toEqual([
      "debian-binary",
      "control.tar.gz",
      "data.tar.gz",
    ]);

    const path = await createTestTempFile("rea-deb-ar-", "hello.deb", bytes);
    const reader = new ArArtifactReader(path);
    try {
      const { entries, coverage } = await collectEntriesWithCoverage(reader);
      expect(entries.map((entry) => entry.path)).toEqual(debNames);
      expect(coverage[0]?.status).toBe("unknown");
    } finally {
      await reader.close();
    }
  },
);

it.each([
  [
    "header",
    Buffer.from("debian"),
    8,
    { availableBytes: 6, requiredBytes: 60 },
  ],
  [
    "inline_name",
    Buffer.concat([arMemberHeader("#1/6", 10, true), Buffer.from("abc")]),
    68,
    { availableBytes: 3, requiredBytes: 6 },
  ],
  [
    "member_data",
    Buffer.concat([arMemberHeader("#1/6", 10, true), Buffer.from("memberxy")]),
    74,
    { availableBytes: 2, requiredBytes: 4 },
  ],
  [
    "name_table",
    Buffer.concat([arMemberHeader("//", 10, true), Buffer.from("abc")]),
    68,
    { availableBytes: 3, requiredBytes: 10 },
  ],
] as const)(
  "measures the available and required bytes of the ar %s",
  async (field, trailer, offset, extent) => {
    const bytes = Buffer.concat([Buffer.from("!<arch>\n"), trailer]);
    const error = await expectFailure(
      () => parse(bytes),
      DebPackageFormatFailure,
    );
    expect(error.failure).toMatchObject({
      kind: "truncated",
      format: "deb",
      field,
      offset,
      extent,
    });
    expect(error.partial?.ar.members).toEqual([]);
  },
);

it("refuses a truncated first member without inventing ar facts", async () => {
  const error = await expectFailure(
    () => parse(truncatedArMemberBytes()),
    DebPackageFormatFailure,
  );
  expect(error.failure).toMatchObject({
    kind: "truncated",
    field: "member_data",
    offset: 68,
    extent: { availableBytes: 4, requiredBytes: 64 },
  });
  expect(error.partial?.ar.members).toEqual([]);
});

const oddFinalMemberFixture = async (bsdNames: boolean): Promise<Buffer> => {
  for (let extra = 0; extra < 64; extra++) {
    const bytes = debPackageFixture({
      bsdNames,
      dataEntries: [
        { name: "./", type: "5", mode: 0o755, content: "" },
        { name: "./usr/share/hello.txt", content: "y".repeat(extra) },
      ],
    });
    const payload = (await parse(bytes)).ar.members.at(-1)?.size ?? 0;
    const stored = payload + (bsdNames ? "data.tar.gz".length : 0);
    if (stored % 2 === 1) return bytes;
  }
  throw new Error("no odd-sized data.tar.gz fixture");
};

it.for([false, true])(
  "refuses an odd final ar member missing its padding byte (BSD names: %s)",
  async (bsdNames) => {
    const bytes = await oddFinalMemberFixture(bsdNames);
    expect((await parse(bytes)).coverage.status).toBe("complete");
    const error = await expectFailure(
      () => parse(bytes.subarray(0, bytes.length - 1)),
      DebPackageFormatFailure,
    );
    expect(error.failure).toMatchObject({
      kind: "truncated",
      offset: bytes.length - 1,
      field: "padding",
      extent: { availableBytes: 0, requiredBytes: 1 },
    });
    expect(error.message).toMatch(/padding byte/u);
  },
);

it("aligns BSD extended-name members by their stored size", async () => {
  const report = await parse(debPackageFixture({ bsdNames: true }));
  expect(report.ar.members.map((member) => member.name)).toEqual([
    "debian-binary",
    "control.tar.gz",
    "data.tar.gz",
  ]);
  expect(report.ar.format_version).toBe("2.0");
  expect(report.coverage.status).toBe("complete");
});

it("keeps the control report and its trailing-byte limitation when the data tar checksum fails", async () => {
  const controlTar = tarArchive([
    { name: "./control", content: DEFAULT_CONTROL_TEXT },
  ]);
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlMemberBytes: gzipSync(
            Buffer.concat([controlTar, Buffer.from([1, 0, 2])]),
          ),
          corruptDataChecksum: true,
        }),
      ),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toMatch(/checksum/u);
  expect(error.partial?.control?.package).toBe("hello");
  expect(error.partial?.data_entries).toEqual([]);
  expect(error.partial?.coverage.status).toBe("partial");
  expect(error.partial?.limitations).toContain(
    "2 non-zero byte(s) follow the tar end-of-archive marker in control.tar.gz; they were not inventoried.",
  );
});

it("keeps inventoried data entries when the selected count is exceeded", async () => {
  const error = await expectFailure(
    () => parse(debPackageFixture(), { max_data_entries: 1 }),
    DebPackageCapacityFailure,
  );
  expect(error.resource).toBe("max_data_entries");
  expect(error.partial?.control?.package).toBe("hello");
  expect(error.partial?.data_entries).toHaveLength(1);
});

it("reports partial coverage when control.tar holds no control file", async () => {
  const report = await parse(debPackageFixture({ controlEntries: [] }));
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain("control.tar held no control file.");
});

it("reports each missing identity field in an empty control file", async () => {
  const report = await parse(debPackageFixture({ controlText: "" }));
  expect(report.coverage.status).toBe("partial");
  expect(report.issues.map((issue) => issue.field)).toEqual([
    "Package",
    "Version",
    "Architecture",
  ]);
  expect(report.limitations).not.toContain("control.tar held no control file.");
});

it("distinguishes an unreadable control file from a missing one", async () => {
  const report = await parse(
    debPackageFixture({
      controlEntries: [
        { name: "./control", content: Buffer.from([0xff]) },
        { name: "./conffiles", content: "/etc/hello.conf\n" },
      ],
    }),
  );
  expect(report.control).toMatchObject({
    package: null,
    conffiles: { present: true, count: 1 },
  });
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toMatchObject([
    { kind: "malformed", field: "control" },
  ]);
  expect(report.limitations).not.toContain("control.tar held no control file.");
});

it("separates declared conffiles from other files missing from md5sums", async () => {
  const dataEntries = ["etc/a.conf", "etc/b.conf", "etc/listed.conf", "opt/x"];
  const inspect = (conffiles: string | null) =>
    parse(
      debPackageFixture({
        conffiles,
        md5sums: `${"0".repeat(32)}  etc/listed.conf\n`,
        dataEntries: dataEntries.map((name) => ({
          name: `./${name}`,
          content: "x",
        })),
      }),
    );
  const declared = await inspect(
    "/etc/a.conf\r\n/etc/a.conf\nremove-on-upgrade /etc/gone.conf\n/etc/listed.conf\n  /etc/b.conf",
  );
  expect(declared.md5sums_cross_check).toEqual({
    listed: 1,
    present: 1,
    missing_from_inventory: 0,
    missing_from_md5sums: 3,
    conffiles_missing_from_md5sums: 2,
  });
  const undeclared = await inspect(null);
  expect(undeclared.md5sums_cross_check).toMatchObject({
    missing_from_md5sums: 3,
    conffiles_missing_from_md5sums: 0,
  });
});

it("flags an unreadable conffiles file instead of reporting complete coverage", async () => {
  const report = await parse(
    debPackageFixture({
      controlEntries: [
        {
          name: "./control",
          content: "Package: hello\nVersion: 1.0\nArchitecture: all\n",
        },
        { name: "./conffiles", content: Buffer.from([0xff, 0xfe, 0x0a]) },
      ],
    }),
  );
  expect(report.control?.conffiles).toEqual({ present: true, count: null });
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      kind: "malformed",
      field: "conffiles",
      detail: "conffiles is not valid UTF-8.",
    }),
  );
});

it("reports partial coverage when debian-binary is empty", async () => {
  const report = await parse(debPackageFixture({ debianBinary: "" }));
  expect(report.ar.format_version).toBeNull();
  expect(report.coverage.status).toBe("partial");
});

it("counts a hardlinked md5sums path as present in the inventory", async () => {
  const sum = "d41d8cd98f00b204e9800998ecf8427e";
  const report = await parse(
    debPackageFixture({
      md5sums: `${sum}  usr/bin/hello\n${sum}  usr/bin/hello-link\n`,
      dataEntries: [
        { name: "./", type: "5", mode: 0o755, content: "" },
        { name: "./usr/", type: "5", mode: 0o755, content: "" },
        { name: "./usr/bin/", type: "5", mode: 0o755, content: "" },
        { name: "./usr/bin/hello", content: "", mode: 0o755 },
        {
          name: "./usr/bin/hello-link",
          type: "1",
          mode: 0o755,
          linkname: "./usr/bin/hello",
        },
      ],
    }),
  );
  expect(report.md5sums_cross_check).toEqual({
    listed: 2,
    present: 2,
    missing_from_inventory: 0,
    missing_from_md5sums: 0,
    conffiles_missing_from_md5sums: 0,
  });
});

it.each(["x", "X"])(
  "reads the zero-padded PAX record after a UTF-8 path in %s headers",
  async (type) => {
    const report = await parseDataEntries([
      { name: "./", type: "5", mode: 0o755, content: "" },
      {
        name: "./PaxHeaders/cafe",
        type,
        content: Buffer.concat([
          paxRecord("path", "./usr/share/café"),
          Buffer.from("00000025 linkpath=target\n"),
        ]),
      },
      { name: "./usr/share/cafe", type: "2", linkname: "ignored" },
    ]);
    const entry = report.data_entries.find(
      (candidate) => candidate.path === "usr/share/café",
    );
    expect(entry?.link_target).toBe("target");
  },
);

it("keeps only the PAX keys it applies, so distinct unknown keys cost no storage", async () => {
  const unknown = Array.from({ length: 10_000 }, (_, index) =>
    paxRecord(`k${String(index)}`, ""),
  );
  const report = await parseDataEntries([
    { name: "./", type: "5", mode: 0o755, content: "" },
    {
      name: "./PaxHeaders/a",
      type: "x",
      content: Buffer.concat([
        ...unknown,
        paxRecord("path", "./usr/share/a"),
        paxRecord("mtime", "1"),
        paxRecord("uname", Buffer.from([0xff])),
      ]),
    },
    { name: "./usr/share/ignored", content: "" },
  ]);
  expect(
    report.data_entries.find((entry) => entry.path === "usr/share/a"),
  ).toMatchObject({
    path: "usr/share/a",
    user: "\uFFFD",
  });
});

it("refuses a GNU PAX sparse entry instead of reporting its stored name and size", async () => {
  const error = await expectFailure(
    () =>
      parseDataEntries([
        { name: "./", type: "5", mode: 0o755, content: "" },
        {
          name: "./PaxHeaders/sparse",
          type: "x",
          content: Buffer.concat([
            paxRecord("GNU.sparse.major", "1"),
            paxRecord("GNU.sparse.minor", "0"),
            paxRecord("GNU.sparse.name", "./usr/lib/big"),
            paxRecord("GNU.sparse.realsize", "1048576"),
          ]),
        },
        { name: "./GNUSparseFile.0/big", content: "1\n0\n4\nabcd" },
      ]),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("unsupported");
  expect(error.message).toMatch(/GNU sparse entry/u);
});

it.each([
  ["SCHILY.realsize", "4097"],
  ["SUN.holesdata", " 2 4"],
] as const)("refuses a sparse PAX payload marked by %s", async (key, value) => {
  const error = await expectFailure(
    () =>
      parseDataEntries([
        {
          name: "./PaxHeaders/image",
          type: "x",
          content: paxRecord(key, value),
        },
        { name: "./usr/share/image", content: "abcd" },
      ]),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("unsupported");
  expect(error.message).toContain(`${key.split(".")[0]} sparse entry`);
});

it.each([
  ["SUN.holesdata", " 2 4"],
  ["SCHILY.realsize", "4097"],
  ["GNU.sparse.map", "0,4"],
] as const)(
  "honors a sparse PAX deletion after setting %s",
  async (key, value) => {
    const report = await parseDataEntries([
      {
        name: "./PaxHeaders/image",
        type: "x",
        content: Buffer.concat([paxRecord(key, value), paxRecord(key, "")]),
      },
      { name: "./usr/share/image", content: "abcd" },
    ]);
    expect(report.data_entries.at(-1)?.path).toBe("usr/share/image");
  },
);

it("accepts a standalone GNU sparse map deletion", async () => {
  const report = await parseDataEntries([
    {
      name: "./PaxHeaders/image",
      type: "x",
      content: paxRecord("GNU.sparse.map", ""),
    },
    { name: "./usr/share/image", content: "abcd" },
  ]);
  expect(report.data_entries.at(-1)?.path).toBe("usr/share/image");
});

it.each([
  ["SCHILY.realsize", "4097", "SUN.holesdata", " 2 4"],
  ["GNU.sparse.map", "0,4", "GNU.sparse.size", "4097"],
] as const)(
  "keeps other sparse PAX markers when clearing %s",
  async (first, value, second, retained) => {
    const error = await expectFailure(
      () =>
        parseDataEntries([
          {
            name: "./PaxHeaders/image",
            type: "x",
            content: Buffer.concat([
              paxRecord(first, value),
              paxRecord(second, retained),
              paxRecord(first, ""),
            ]),
          },
          { name: "./usr/share/image", content: "abcd" },
        ]),
      DebPackageFormatFailure,
    );
    expect(error.kind).toBe("unsupported");
    expect(error.message).toContain(`${second.split(".")[0]} sparse entry`);
  },
);

it.each([
  ["SCHILY.realsize", "4097"],
  ["SUN.holesdata", " 2 4"],
  ["GNU.sparse.map", "0,4"],
] as const)(
  "applies global and local deletions of %s before reading the member",
  async (key, value) => {
    const set = globalPaxHeader(paxRecord(key, value));
    const clear = globalPaxHeader(paxRecord(key, ""));
    const localClear = {
      name: "./PaxHeaders/a",
      type: "x",
      content: paxRecord(key, ""),
    };
    const first = { name: "./usr/share/a", content: "abcd" };
    const second = { name: "./usr/share/b", content: "efgh" };
    const report = await parseDataEntries([
      set,
      clear,
      first,
      set,
      localClear,
      second,
    ]);
    expect(report.data_entries.slice(-2).map(({ path }) => path)).toEqual([
      "usr/share/a",
      "usr/share/b",
    ]);
    const failure = await expectFailure(
      () => parseDataEntries([set, localClear, first, second]),
      DebPackageFormatFailure,
    );
    expect(failure.kind).toBe("unsupported");
    expect(failure.partial?.data_entries.at(-1)?.path).toBe("usr/share/a");
  },
);

it("refuses an old GNU sparse entry", async () => {
  const error = await expectFailure(
    () =>
      parseDataEntries([{ name: "./usr/lib/big", type: "S", content: "abcd" }]),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("unsupported");
  expect(error.message).toMatch(/GNU sparse entry/u);
});

it.each(["", "\0"])(
  "reports non-UTF-8 PAX bytes after %j without discarding the suffix",
  async (separator) => {
    const report = await parseDataEntries([
      { name: "./", type: "5", mode: 0o755, content: "" },
      {
        name: "./PaxHeaders/h",
        type: "x",
        content: paxRecord(
          "path",
          Buffer.concat([
            Buffer.from(`./usr/bin/h${separator}`),
            Buffer.from([0xff]),
          ]),
        ),
      },
      { name: "./usr/bin/h", content: "" },
    ]);
    expect(report.limitations).toContain(undecodableTarNamesLimitation(1));
    expect(report.data_entries.at(-1)?.path).toBe(
      `usr/bin/h${separator}\uFFFD`,
    );
  },
);

it("reads control files from the control.tar root, not nested paths", async () => {
  const report = await parse(
    debPackageFixture({
      controlEntries: [
        {
          name: "./subdir/control",
          content: "Package: nested\nVersion: 9.9\nArchitecture: all\n",
        },
        { name: "./subdir/postinst", content: "#!/bin/sh\nexit 0\n" },
        {
          name: "./control",
          content: "Package: hello\nVersion: 1.0\nArchitecture: all\n",
        },
      ],
    }),
  );
  expect(report.control?.package).toBe("hello");
  expect(report.control?.maintainer_scripts).toEqual([]);
});

it("keeps UTF-8, surrounding spaces, and backslashes in tar names", async () => {
  const sum = "d41d8cd98f00b204e9800998ecf8427e";
  const names = [
    "usr/share/café",
    "usr/share/ padded ",
    "usr/share/back\\slash",
  ];
  const report = await parse(
    debPackageFixture({
      md5sums: names.map((name) => `${sum}  ${name}\n`).join(""),
      dataEntries: [
        { name: "./", type: "5", mode: 0o755, content: "" },
        { name: "./usr/share/", type: "5", mode: 0o755, content: "" },
        ...names.map((name) => ({ name: `./${name}`, content: "" })),
        {
          name: "./usr/share/link",
          type: "2",
          linkname: "café ",
        },
      ],
    }),
  );
  const paths = report.data_entries.map((entry) => entry.path);
  for (const name of names) expect(paths).toContain(name);
  expect(
    report.data_entries.find((entry) => entry.path === "usr/share/link")
      ?.link_target,
  ).toBe("café ");
  expect(report.md5sums_cross_check).toEqual({
    listed: 3,
    present: 3,
    missing_from_inventory: 0,
    missing_from_md5sums: 0,
    conffiles_missing_from_md5sums: 0,
  });
  expect(report.limitations).not.toContain(undecodableTarNamesLimitation(1));
});

it("reports tar names that are not UTF-8 as a limitation", async () => {
  const report = await parseDataEntries([
    { name: "./", type: "5", mode: 0o755, content: "" },
    {
      name: "",
      nameBytes: Buffer.concat([
        Buffer.from("./usr/bin/h", "utf8"),
        Buffer.from([0xff]),
      ]),
      content: "",
    },
  ]);
  expect(report.data_entries.map((entry) => entry.path)).toContain(
    "usr/bin/h\uFFFD",
  );
  expect(report.limitations).toContain(undecodableTarNamesLimitation(1));
});

it("keeps the md5sums cross-check unknown when md5sums is not UTF-8", async () => {
  const report = await parse(
    debPackageFixture({
      controlEntries: [
        {
          name: "./control",
          content: "Package: hello\nVersion: 1.0\nArchitecture: all\n",
        },
        { name: "./md5sums", content: Buffer.from([0xff, 0xfe, 0x0a]) },
      ],
    }),
  );
  expect(report.control?.md5sums).toEqual({ present: true, count: null });
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      kind: "malformed",
      field: "md5sums",
      detail: "md5sums is not valid UTF-8.",
    }),
  );
  expect(report.md5sums_cross_check).toBeNull();
  expect(report.limitations).toContain(
    "md5sums is not readable UTF-8 text; the md5sums cross-check is unknown.",
  );
});

it.each(["1:", "1:-1", "1.0-"])(
  "reports a field issue for the malformed Version %s",
  async (version) => {
    const report = await parse(
      debPackageFixture({
        controlText: `Package: hello\nVersion: ${version}\nArchitecture: all\n`,
      }),
    );
    expect(report.control?.version).toBeNull();
    expect(report.issues).toContainEqual(
      expect.objectContaining({ kind: "malformed", field: "Version" }),
    );
    expect(report.coverage.status).toBe("partial");
  },
);

it("reads an Installed-Size with a long NUL run and continuation in linear time", async () => {
  const value = `1${"\0".repeat(128 * 1024)}\n x`;
  const started = performance.now();
  const report = await parse(
    debPackageFixture({
      controlText: `Package: hello\nVersion: 1.0\nArchitecture: all\nInstalled-Size: ${value}\n`,
    }),
  );
  expect(performance.now() - started).toBeLessThan(2000);
  expect(report.control?.installed_size ?? null).toBeNull();
  expect(report.issues).toContainEqual(
    expect.objectContaining({ kind: "malformed", field: "Installed-Size" }),
  );
});

it("reports a field issue for an Installed-Size past the safe integer range", async () => {
  const report = await parse(
    debPackageFixture({
      controlText: `Package: hello\nVersion: 1.0\nArchitecture: all\nInstalled-Size: ${"9".repeat(400)}\n`,
    }),
  );
  expect(report.control?.installed_size).toBeNull();
  expect(report.issues).toContainEqual(
    expect.objectContaining({ kind: "malformed", field: "Installed-Size" }),
  );
});

it("flags extra ar members without treating them as control or data", async () => {
  const report = await parse(
    debPackageFixture({
      extraMembers: [{ name: "_gpgorigin", data: Buffer.from("sig") }],
    }),
  );
  expect(report.ar.extra_member_names).toEqual(["_gpgorigin"]);
  expect(report.coverage.status).toBe("partial");
});

it("flags a repeated data member as extra and keeps coverage partial", async () => {
  const report = await parse(
    debPackageFixture({
      dataEntries: [],
      extraMembers: [
        {
          name: "data.tar.gz",
          data: gzipSync(
            tarArchive([{ name: "./usr/bin/hidden", content: "x" }]),
          ),
        },
      ],
    }),
  );
  expect(report.ar.extra_member_names).toEqual(["data.tar.gz"]);
  expect(report.data_entries).toEqual([]);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    "ar member data.tar.gz repeats an earlier member's role and was not read.",
  );
});

it("summarizes retained Debian package facts without reopening the archive", async () => {
  const report = await parse(debPackageFixture());
  const projected = projectDebPackageView(
    {
      evidenceId: `ev_${"b".repeat(64)}`,
      operation: "inspect_deb_package",
      predicateType: "rea.deb-package",
      normalizedResult: report,
      limitations: report.limitations,
    },
    { kind: "summary" },
  );
  if (!projected.ok) throw projected.error;
  expect(projected.value.summary).toMatchObject({
    package: "hello",
    version: "1:2.03-1",
    architecture: "all",
    relationship_group_count: 6,
    maintainer_script_count: 5,
    data_entry_count: 7,
    issue_count: 0,
  });
});

it("summarizes a saved report that lists the triggers file as a maintainer script", async () => {
  const report = await parse(debPackageFixture());
  if (report.control === null) throw new Error("Fixture has no control facts");
  const saved = {
    ...report,
    control: {
      ...report.control,
      maintainer_scripts: [
        ...report.control.maintainer_scripts,
        { name: "triggers", interpreter: null, bytes: 26 },
      ],
    },
  };
  const projected = projectDebPackageView(
    {
      evidenceId: `ev_${"c".repeat(64)}`,
      operation: "inspect_deb_package",
      predicateType: "rea.deb-package",
      normalizedResult: saved,
      limitations: saved.limitations,
    },
    { kind: "summary" },
  );
  if (!projected.ok) throw projected.error;
  expect(projected.value.summary).toMatchObject({
    package: "hello",
    maintainer_script_count: 6,
  });
});

it.each([
  ["branch-1", "Upstream version does not start with an ASCII digit."],
  ["1.2_vendor-1", "Upstream version contains an invalid character."],
  ["1.2-1_vendor", "Debian revision contains an invalid character."],
  ["1:2.3-1:beta", "Debian revision contains an invalid character."],
  ["1:2.3é-1", "Upstream version contains an invalid character."],
  ["1:２.3-1", "Upstream version does not start with an ASCII digit."],
] as const)(
  "does not report complete coverage for Version %s",
  async (version, detail) => {
    const report = await parse(
      debPackageFixture({
        controlText: `Package: hello\nVersion: ${version}\nArchitecture: all\n`,
      }),
    );
    expect(report.coverage.status).toBe("partial");
    expect(report.control?.version?.raw).toBe(version);
    expect(report.issues).toContainEqual(
      expect.objectContaining({ kind: "malformed", field: "Version", detail }),
    );
  },
);

it.each(["+1:2.3-1", "-0:2.3-1"])(
  "flags the signed Version epoch in %s",
  async (version) => {
    const report = await parse(
      debPackageFixture({
        controlText: `Package: hello\nVersion: ${version}\nArchitecture: all\n`,
      }),
    );
    expect(report.coverage.status).toBe("partial");
    expect(report.control?.version).toEqual({
      raw: version,
      epoch: null,
      upstream: "2.3",
      revision: "1",
    });
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        kind: "malformed",
        field: "Version",
        detail:
          "Version epoch must be a non-negative decimal integer that fits in a signed 32-bit field.",
      }),
    );
  },
);

it("omits malformed dependency versions without losing valid alternatives", async () => {
  const report = await parse(
    debPackageFixture({
      controlText: [
        "Package: hello",
        "Version: 1:2.3:4~rc1-1+deb13u1",
        "Architecture: all",
        "Depends: old (>= branch) | good (>= 1.2-1+deb13u1) | vendor (>= 1.2-vendor-1+deb13u1), bad (= 1.2-1_vendor)",
      ].join("\n"),
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.control?.version).toEqual({
    raw: "1:2.3:4~rc1-1+deb13u1",
    epoch: 1,
    upstream: "2.3:4~rc1",
    revision: "1+deb13u1",
  });
  expect(report.control?.relationships.depends).toMatchObject([
    [
      { name: "good", operator: ">=", version: "1.2-1+deb13u1" },
      { name: "vendor", operator: ">=", version: "1.2-vendor-1+deb13u1" },
    ],
  ]);
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      field: "Depends",
      detail: unreadableRelationshipsDetail("Depends", 2, "old (>= branch)"),
    }),
  );
});

it("checks relationship versions like Version and keeps valid alternatives", async () => {
  const report = await parse(
    debPackageFixture({
      controlText: [
        "Package: hello",
        "Version: 1:2.0~rc1-3",
        "Architecture: all",
        "Depends: libold (>= 1:) | libnew:any (>= 1:2.0~rc1-3), libbad (= 1.0-), libspace (= 1.2 beta)",
        "Breaks: broken (<< 2147483648:2.0)",
      ].join("\n"),
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.control?.relationships.depends).toMatchObject([
    [
      {
        name: "libnew",
        arch_qualifier: "any",
        operator: ">=",
        version: "1:2.0~rc1-3",
      },
    ],
  ]);
  expect(report.control?.relationships.breaks).toEqual([]);
  expect(report.issues).toMatchObject([
    {
      kind: "malformed",
      field: "Depends",
      detail: unreadableRelationshipsDetail("Depends", 3, "libold (>= 1:)"),
    },
    {
      kind: "malformed",
      field: "Breaks",
      detail: unreadableRelationshipsDetail(
        "Breaks",
        1,
        "broken (<< 2147483648:2.0)",
      ),
    },
  ]);
});

it("reports the declared obsolete operator without lowering coverage", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nBreaks: libold (< 2.0)\n",
    }),
  );
  expect(report.control?.relationships.breaks).toMatchObject([
    [{ name: "libold", operator: "<=", obsolete_operator: "<" }],
  ]);
  expect(report.issues).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("keeps an unreadable dependency alternative as an issue and reports partial coverage", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nDepends: libc6 (>= 2.34), libbar (2.0) | libfoo:kfreebsd-amd64\n",
    }),
  );
  expect(report.control?.relationships.depends).toEqual([
    [
      {
        name: "libc6",
        arch_qualifier: null,
        operator: ">=",
        version: "2.34",
        arch_restriction: null,
      },
    ],
    [
      {
        name: "libfoo",
        arch_qualifier: "kfreebsd-amd64",
        operator: null,
        version: null,
        arch_restriction: null,
      },
    ],
  ]);
  expect(report.issues).toContainEqual({
    kind: "malformed",
    member: "control.tar",
    field: "Depends",
    detail: unreadableRelationshipsDetail("Depends", 1, "libbar (2.0)"),
    offset: null,
  });
  expect(report.coverage.status).toBe("partial");
});

it("reads a maintainer script interpreter when later bytes are not UTF-8", async () => {
  const body = Buffer.concat([
    Buffer.from("#!/bin/sh\n# ", "utf8"),
    Buffer.alloc(300, 0xff),
    Buffer.from("\nexit 0\n", "utf8"),
  ]);
  const report = await parse(
    debPackageFixture({
      controlEntries: [
        {
          name: "./control",
          content: "Package: hello\nVersion: 1.0\nArchitecture: all\n",
        },
        { name: "./postinst", content: body },
      ],
    }),
  );
  expect(report.control?.maintainer_scripts).toEqual([
    { name: "postinst", interpreter: "/bin/sh", bytes: body.length },
  ]);
});

it("records one bounded issue for a field with many unreadable alternatives", async () => {
  const report = await parse(
    debPackageFixture({
      controlText: `Package: hello\nVersion: 1.0\nArchitecture: all\nDepends: libc6${" | (".repeat(5000)}\n`,
    }),
  );
  const depends = report.issues.filter((issue) => issue.field === "Depends");
  expect(depends).toHaveLength(1);
  expect(depends[0]?.detail).toBe(
    unreadableRelationshipsDetail("Depends", 5000, "("),
  );
});

it("refuses a run of PAX headers with no entry before it costs work", async () => {
  const headers = Array.from({ length: 9 }, (_, index) => ({
    name: `./PaxHeaders/${String(index)}`,
    type: "g",
    content: paxRecord(`key${String(index)}`, "value"),
  }));
  const error = await expectFailure(
    () => parseDataEntries([...headers, { name: "./usr/bin/h", content: "" }]),
    DebPackageAllowanceFailure,
  );
  expect(error.failure).toMatchObject({
    kind: "limit",
    limit: { name: "tar_extension_headers", maximum: 8 },
  });
  expect(error.partial?.control?.package).toBe("hello");
});

it("accepts the few PAX and GNU headers a real entry uses", async () => {
  const report = await parseDataEntries([
    { name: "./", type: "5", mode: 0o755, content: "" },
    {
      name: "./PaxHeaders/a",
      type: "x",
      content: Buffer.concat([
        paxRecord("mtime", "1"),
        paxRecord("path", "./usr/share/a"),
      ]),
    },
    { name: "./usr/share/a", content: "" },
  ]);
  expect(report.data_entries.map((entry) => entry.path)).toContain(
    "usr/share/a",
  );
});

it("applies PAX owner records over the fixed header fields", async () => {
  const report = await parseDataEntries([
    { name: "./", type: "5", mode: 0o755, content: "" },
    {
      name: "./PaxHeaders/owned",
      type: "x",
      content: Buffer.concat([
        paxRecord("uid", "3000000"),
        paxRecord("gid", "3000001"),
        paxRecord("uname", "a-very-long-user-name-beyond-32-bytes"),
        paxRecord("gname", "builders"),
      ]),
    },
    { name: "./usr/share/owned", content: "", uname: "trunc", gname: "x" },
  ]);
  expect(
    report.data_entries.find((entry) => entry.path === "usr/share/owned"),
  ).toMatchObject({
    uid: 3000000,
    gid: 3000001,
    user: "a-very-long-user-name-beyond-32-bytes",
    group: "builders",
  });
});

const gnuLongNameReferences = (bytes: Buffer): Buffer => {
  const copy = Buffer.from(bytes);
  for (
    let at = copy.indexOf("/0/ ");
    at !== -1;
    at = copy.indexOf("/0/ ", at + 1)
  )
    copy[at + 2] = 0x20;
  return copy;
};

it("refuses a GNU ar long name above the name limit before repeating it", async () => {
  const longName = "n".repeat(4097);
  const bytes = gnuLongNameReferences(
    debPackageFixture({
      extraMembers: [
        { name: "//", data: Buffer.from(`${longName}/\n`) },
        { name: "/0", data: Buffer.alloc(0) },
        { name: "/0", data: Buffer.alloc(0) },
      ],
    }),
  );
  const error = await expectFailure(
    () => parse(bytes),
    DebPackageAllowanceFailure,
  );
  expect(error.failure).toMatchObject({
    kind: "limit",
    limit: { name: "ar_member_name_bytes", maximum: 4096 },
  });
  expect(error.message).toContain(
    "4097 bytes exceeds the 4096-byte name limit",
  );
  expect(error.partial?.ar.format_version).toBe("2.0");
});

it("keeps the name limit ahead of truncation for a cut BSD ar name", async () => {
  const bytes = Buffer.concat([
    debPackageFixture(),
    arMemberHeader("#1/4097", 4097, true),
    Buffer.from("x"),
  ]);
  const error = await expectFailure(
    () => parse(bytes),
    DebPackageAllowanceFailure,
  );
  expect(error.message).toContain(
    "4097 bytes exceeds the 4096-byte name limit",
  );
  expect(error.partial?.ar.members.map((member) => member.name)).toEqual([
    "debian-binary",
    "control.tar.gz",
    "data.tar.gz",
  ]);
});

it("resolves a GNU ar long name at the name limit", async () => {
  const longName = "n".repeat(4096);
  const report = await parse(
    gnuLongNameReferences(
      debPackageFixture({
        extraMembers: [
          { name: "//", data: Buffer.from(`${longName}/\n`) },
          { name: "/0", data: Buffer.alloc(0) },
        ],
      }),
    ),
  );
  expect(report.ar.extra_member_names).toContain(longName);
});

it.for([
  ["past the end of the string table", "/40", /Invalid GNU ar name reference/u],
  ["at an empty string-table entry", "/17", /Invalid GNU ar name reference/u],
] as const)(
  "refuses a GNU ar long name reference %s with the partial report",
  async ([, reference, message]) => {
    const fixture = debPackageFixture({
      extraMembers: [
        { name: "//", data: Buffer.from("long-member-name/\n") },
        { name: reference, data: Buffer.alloc(0) },
      ],
    });
    const bytes = Buffer.from(fixture);
    bytes[bytes.indexOf(`${reference}/ `) + reference.length] = 0x20;
    const error = await expectFailure(
      () => parse(bytes),
      DebPackageFormatFailure,
    );
    expect(error.kind).toBe("malformed");
    expect(error.message).toMatch(message);
    expect(error.partial?.artifact.sha256).toBe("a".repeat(64));
    expect(error.partial?.ar.format_version).toBe("2.0");
    expect(error.partial?.ar.members.map((member) => member.name)).toContain(
      "//",
    );
  },
);

it("keeps a GNU ar string table as a counted member", async () => {
  const bytes = debPackageFixture({
    extraMembers: [{ name: "//", data: Buffer.from("long-member-name/\n") }],
  });
  const report = await parse(bytes);
  expect(report.ar.members.map((member) => member.name)).toContain("//");
  expect(report.ar.extra_member_names).toContain("//");
  expect(report.coverage.status).toBe("partial");
  const error = await expectFailure(
    () => parse(bytes, { max_ar_members: 3 }),
    DebPackageCapacityFailure,
  );
  expect(error.resource).toBe("max_ar_members");
});

it.for([
  ["a partial next header", 100],
  ["missing member padding", -200],
] as const)("refuses a control tar cut off with %s", async ([, cut]) => {
  const first = tarMember({ name: "./control", content: "Package: hello\n" });
  const second = tarMember({ name: "./md5sums", content: "x".repeat(300) });
  const tar =
    cut > 0
      ? Buffer.concat([first, second.subarray(0, cut)])
      : Buffer.concat([first, second.subarray(0, second.length + cut)]);
  const error = await expectFailure(
    () => parse(debPackageFixture({ controlMemberBytes: gzipSync(tar) })),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("truncated");
});

it.each(["x", "L", "K"])(
  "preserves prior data when a %s header has no following member",
  async (type) => {
    const bytes = tarArchive([
      { name: "prior", content: "ok" },
      {
        name: "extension",
        type,
        content: type === "x" ? paxRecord("comment", "value") : "missing\0",
      },
    ]);
    const error = await expectFailure(
      () => parseDataTar(bytes),
      DebPackageFormatFailure,
    );
    expect(error.kind).toBe("malformed");
    expect(error.partial?.control?.package).toBe("hello");
    expect(error.partial?.data_entries.map(({ path }) => path)).toEqual([
      "prior",
    ]);
  },
);

const repeatedExtensionTar = (type: string, member: boolean) => {
  const extension = (name: string) => ({
    name: "extension",
    type,
    content: type === "x" ? paxRecord("path", name) : `${name}\0`,
  });
  const bytes = tarArchive([
    { name: "prior", content: "ok" },
    extension("first"),
    extension("second"),
    ...(member ? [{ name: "member", content: "body" }] : []),
  ]);
  return member ? bytes : bytes.subarray(0, 2560);
};

it("stops at a repeated header before reading its truncated data", async () => {
  const error = await expectFailure(
    () => parseDataTar(repeatedExtensionTar("x", false)),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toContain("offset 2048 in data.tar.gz");
});

it("stops at a repeated header in the control tar", async () => {
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlMemberBytes: gzipSync(repeatedExtensionTar("x", true)),
        }),
      ),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toContain("offset 2048 in control.tar.gz");
});

it.each(["x", "L", "K"])(
  "stops at a second %s header before its member",
  async (type) => {
    const error = await expectFailure(
      () => parseDataTar(repeatedExtensionTar(type, true)),
      DebPackageFormatFailure,
    );
    expect(error.kind).toBe("malformed");
    expect(error.message).toContain(
      "follows another of the same type before its member",
    );
    expect(error.partial?.data_entries.map(({ path }) => path)).toEqual([
      "prior",
    ]);
  },
);

it("reads a long link, a long name and a PAX path that describe one member", async () => {
  const report = await parseDataTar(
    tarArchive([
      { name: "././@LongLink", type: "K", content: "long-target\0" },
      { name: "././@LongLink", type: "L", content: "gnu-name\0" },
      {
        name: "./PaxHeaders/link",
        type: "x",
        content: paxRecord("path", "pax-name"),
      },
      { name: "link", type: "2", content: "" },
    ]),
  );
  expect(
    report.data_entries.map(({ path, link_target }) => [path, link_target]),
  ).toEqual([["pax-name", "long-target"]]);
});

it("reads an entry whose PAX size record overrides its header size", async () => {
  const control = Buffer.from(DEFAULT_CONTROL_TEXT, "utf8");
  const block = Buffer.alloc(Math.ceil(control.length / 512) * 512);
  block.set(control);
  const tar = Buffer.concat([
    tarMember({
      name: "./PaxHeaders/control",
      type: "x",
      content: paxRecord("size", String(control.length)),
    }),
    tarMember({ name: "./control" }),
    block,
    Buffer.alloc(1024),
  ]);
  const report = await parse(
    debPackageFixture({ controlMemberBytes: gzipSync(tar) }),
  );
  expect(report.control?.package).toBe("hello");
});

it("ignores the prefix region of GNU tar headers", async () => {
  const gnu = (member: Buffer): Buffer => {
    const header = member.subarray(0, 512);
    header.write("ustar  \0", 257, "latin1");
    header.write("15020342231\0", 345, "latin1");
    writeTarChecksum(header);
    return member;
  };
  const tar = Buffer.concat([
    gnu(tarMember({ name: "./control", content: DEFAULT_CONTROL_TEXT })),
    Buffer.alloc(1024),
  ]);
  const report = await parse(
    debPackageFixture({ controlMemberBytes: gzipSync(tar) }),
  );
  expect(report.control?.package).toBe("hello");
});

it("compares md5sums lines whose names GNU md5sum escaped", async () => {
  const report = await parse(
    debPackageFixture({
      md5sums: [
        `\\${"0".repeat(32)}  usr/share/doc/a\\\\b`,
        "not a digest line",
        "",
      ].join("\n"),
      dataEntries: [{ name: "./usr/share/doc/a\\b", content: "x" }],
    }),
  );
  expect(report.md5sums_cross_check).toMatchObject({
    listed: 1,
    present: 1,
    missing_from_md5sums: 0,
    conffiles_missing_from_md5sums: 0,
  });
  expect(report.limitations).toContain(
    "1 md5sums line(s) are not md5sum digest lines and were not compared.",
  );
});

const globalPaxHeader = (content: Buffer) => ({
  name: "./pax_global_header",
  type: "g" as const,
  content,
});

it("matches md5sums paths containing Unicode line separators", async () => {
  const names = ["usr/share/doc/a\u2028b", "usr/share/doc/c\u2029"];
  const report = await parse(
    debPackageFixture({
      conffiles: null,
      scripts: false,
      md5sums: names.map((name) => `${"0".repeat(32)}  ${name}\n`).join(""),
      dataEntries: names.map((name) => ({ name: `./${name}`, content: "x" })),
    }),
  );
  expect(report.data_entries.map((entry) => entry.path)).toEqual(names);
  expect(report.md5sums_cross_check).toEqual({
    listed: 2,
    present: 2,
    missing_from_inventory: 0,
    missing_from_md5sums: 0,
    conffiles_missing_from_md5sums: 0,
  });
});

it("keeps length-delimited PAX text distinct from NUL-terminated header fields", async () => {
  const report = await parse(
    debPackageFixture({
      controlEntries: [
        {
          name: "./control",
          content: "Package: actual\nVersion: 1\nArchitecture: all\n",
        },
        {
          name: "local",
          type: "x",
          content: paxRecord("path", "./control\0suffix"),
        },
        {
          name: "./header",
          content: "Package: spoofed\nVersion: 1\nArchitecture: all\n",
        },
      ],
      dataEntries: [
        {
          name: "global",
          type: "g",
          content: Buffer.concat([
            paxRecord("uname", "alice\0suffix"),
            paxRecord("gname", "staff\0suffix"),
          ]),
        },
        {
          name: "local",
          type: "x",
          content: Buffer.concat([
            paxRecord("path", "./one\0suffix"),
            paxRecord("linkpath", "target\0suffix"),
          ]),
        },
        { name: "./header-link", type: "2", linkname: "header-target" },
        {
          name: "local",
          type: "x",
          content: paxRecord("path", "./one\0other"),
        },
        { name: "./header-file", content: "payload" },
      ],
    }),
  );
  const owners = { user: "alice\0suffix", group: "staff\0suffix" };
  expect(report).toMatchObject({
    control: { package: "actual" },
    data_entries: [
      {
        path: "one\0suffix",
        type: "symlink",
        link_target: "target\0suffix",
        ...owners,
      },
      { path: "one\0other", type: "file", size: 7, ...owners },
    ],
  });
});

it("applies a global PAX record to every later entry", async () => {
  const report = await parseDataEntries([
    globalPaxHeader(paxRecord("uid", "3000000")),
    { name: "./usr/share/doc/one", content: "1" },
    { name: "./usr/share/doc/two", content: "2" },
  ]);
  const uids = report.data_entries
    .filter((entry) => entry.path.startsWith("usr/share/doc/"))
    .map((entry) => entry.uid);
  expect(uids).toEqual([3_000_000, 3_000_000]);
});

it("charges a global PAX value repeated into every row to the data byte budget", async () => {
  const owner = "u".repeat(16 * 1024);
  const bytes = debPackageFixture({
    dataEntries: [
      globalPaxHeader(paxRecord("uname", owner)),
      ...Array.from({ length: 8 }, (_, index) => ({
        name: `./usr/share/doc/${String(index)}`,
      })),
    ],
  });
  const error = await expectFailure(
    () => parse(bytes, { max_data_bytes: 64 * 1024 }),
    DebPackageCapacityFailure,
  );
  expect(error.resource).toBe("max_data_bytes");
  expect(error.message).toMatch(/global PAX text repeated/u);
  expect(error.partial?.data_entries.length).toBeLessThan(8);
  const report = await parse(bytes, { max_data_bytes: 256 * 1024 });
  expect(
    report.data_entries
      .filter((entry) => entry.path.startsWith("usr/share/doc/"))
      .every((entry) => entry.user === owner),
  ).toBe(true);
});

it("parses a long global PAX owner once rather than per entry", async () => {
  const uid = `${"0".repeat(4 * 1024 * 1024)}7`;
  const bytes = debPackageFixture({
    dataEntries: [
      globalPaxHeader(
        Buffer.concat([paxRecord("uid", uid), paxRecord("gid", uid)]),
      ),
      ...Array.from({ length: 2048 }, (_, index) => ({
        name: `./usr/share/doc/${String(index)}`,
      })),
    ],
  });
  const started = performance.now();
  const report = await parse(bytes, { max_data_bytes: 32 * 1024 * 1024 });
  expect(performance.now() - started).toBeLessThan(2000);
  const docs = report.data_entries.filter((entry) =>
    entry.path.startsWith("usr/share/doc/"),
  );
  expect(docs).toHaveLength(2048);
  expect(docs.every((entry) => entry.uid === 7 && entry.gid === 7)).toBe(true);
});

it("agrees with standalone tar on PAX owner IDs beyond the safe integer range", async () => {
  const owners = (uid: string, gid: string) =>
    Buffer.concat([paxRecord("uid", uid), paxRecord("gid", gid)]);
  const large = "9007199254740992";
  const header = { uid: 501, gid: 20 };
  const data = tarArchive([
    globalPaxHeader(owners(large, large)),
    { name: "inherited", ...header },
    {
      name: "pax",
      type: "x",
      content: owners("", String(Number.MAX_SAFE_INTEGER)),
    },
    { name: "overridden", ...header },
    { name: "restored", ...header },
    globalPaxHeader(owners("", "")),
    { name: "pax", type: "x", content: owners(large, large) },
    { name: "local", ...header },
    { name: "cleared", ...header },
  ]);
  const expected = [
    { uid: null, gid: null },
    { uid: 501, gid: Number.MAX_SAFE_INTEGER },
    { uid: null, gid: null },
    { uid: null, gid: null },
    header,
  ];
  const path = await createTestTempFile("rea-deb-tar-", "data.tar", data);
  const { entries } = await readArtifactEntries(new TarArtifactReader(path));
  expect(entries.map((entry) => entry.formatMetadata)).toMatchObject(expected);
  expect((await parseDataTar(data)).data_entries).toMatchObject(expected);
});

it("keeps unreadable PAX owner IDs unknown without dropping the file", async () => {
  const data = tarArchive([
    globalPaxHeader(paxRecord("uid", "bad")),
    { name: "pax", type: "x", content: paxRecord("gid", "-1") },
    { name: "file", uid: 501, gid: 20, content: "x" },
  ]);
  expect((await parseDataTar(data)).data_entries).toMatchObject([
    { path: "file", uid: null, gid: null, size: 1 },
  ]);
});

it("decodes fixed-width tar owners as UTF-8 and still honors PAX overrides", async () => {
  const owner = { uname: "José", gname: "研发", uid: 501, gid: 20 };
  const report = await parseDataEntries([
    { name: "./usr/share/doc/fixed", ...owner },
    globalPaxHeader(paxRecord("uname", "builder")),
    { name: "./usr/share/doc/override", ...owner },
    globalPaxHeader(paxRecord("uname", "")),
    { name: "./usr/share/doc/cleared", ...owner },
    { name: "./usr/share/doc/empty", uname: "", gname: "" },
  ]);
  const docs = report.data_entries.filter((entry) =>
    entry.path.startsWith("usr/share/doc/"),
  );
  expect(docs).toMatchObject([
    { user: "José", group: "研发", uid: 501, gid: 20 },
    { user: "builder", group: "研发" },
    { user: "José", group: "研发" },
    { user: null, group: null },
  ]);
});

it("restores header owners when a later global PAX record clears the override", async () => {
  const report = await parseDataEntries([
    globalPaxHeader(paxRecord("uname", "alice")),
    { name: "./usr/share/doc/one", content: "1", uname: "builder" },
    globalPaxHeader(paxRecord("uname", "")),
    { name: "./usr/share/doc/two", content: "2", uname: "builder" },
  ]);
  const users = report.data_entries
    .filter((entry) => entry.path.startsWith("usr/share/doc/"))
    .map((entry) => entry.user);
  expect(users).toEqual(["alice", "builder"]);
});

it("trims a long slash run in a PAX path in linear time", async () => {
  const name = `${"/".repeat(256 * 1024)}a`;
  const started = performance.now();
  const report = await parseDataEntries([
    {
      name: "./PaxHeaders/file",
      type: "x",
      content: paxRecord("path", name),
    },
    { name: "./usr/share/doc/file", content: "x" },
  ]);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(report.data_entries.some((entry) => entry.path === name)).toBe(true);
});

it("refuses a PAX extended header whose record cannot be read", async () => {
  const error = await expectFailure(
    () =>
      parseDataEntries([
        { name: "./PaxHeaders/file", type: "x", content: "99 path=abc\n" },
        { name: "./usr/share/doc/file", content: "x" },
      ]),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toMatch(/unreadable record/u);
});

const excessiveDependencies = `${"a|".repeat(65_536)}a`;

it("keeps data coverage when a discarded duplicate exceeds the relationship allowance", async () => {
  const report = await parse(
    debPackageFixture({
      controlText: `${DEFAULT_CONTROL_TEXT}dEpEnDs: ${excessiveDependencies}\n`,
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.control).toMatchObject({
    package: "hello",
    relationships: { depends: null },
  });
  expect(report.control?.relationships.pre_depends).toHaveLength(1);
  expect(report.data_entries.some(({ path }) => path === "usr/bin/hello")).toBe(
    true,
  );
  expect(report.issues).toMatchObject([
    { kind: "malformed", member: "control.tar", field: "control" },
  ]);
});

it("refuses relationship fields past the alternatives allowance before building them", async () => {
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlText: DEFAULT_CONTROL_TEXT.replace(
            /^Depends:.*$/mu,
            `Depends: ${excessiveDependencies}`,
          ),
        }),
      ),
    DebPackageAllowanceFailure,
  );
  expect(error.failure).toMatchObject({
    kind: "limit",
    limit: { name: "relationship_alternatives", maximum: 65_536 },
  });
  expect(error.message).toMatch(/more than 65536 alternatives/u);
  expect(error.partial?.ar.format_version).toBe("2.0");
});

const withHeaderField = (
  member: Buffer,
  offset: number,
  bytes: readonly number[],
): Buffer => {
  const copy = Buffer.from(member);
  const header = copy.subarray(0, 512);
  header.set(bytes, offset);
  writeTarChecksum(header);
  return copy;
};

it("reads GNU base-256 uid magnitude and sign bits without dropping the first byte", async () => {
  const unsafeUid = withHeaderField(
    tarMember({ name: "./usr/bin/unsafe-uid", content: "" }),
    108,
    [0x81, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07],
  );
  const negativeUid = withHeaderField(
    tarMember({ name: "./usr/bin/negative-uid", content: "" }),
    108,
    [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  );
  const safeUid = withHeaderField(
    tarMember({ name: "./usr/bin/safe-uid", content: "" }),
    108,
    [0x80, 0x00, 0x00, 0x00, 0x00, 0x2d, 0xc6, 0xc0],
  );
  const dataTar = Buffer.concat([
    unsafeUid,
    negativeUid,
    safeUid,
    Buffer.alloc(1024),
  ]);
  const report = await parseDataTar(dataTar);
  expect(report.data_entries.map(({ path, uid }) => [path, uid])).toEqual([
    ["usr/bin/unsafe-uid", null],
    ["usr/bin/negative-uid", null],
    ["usr/bin/safe-uid", 3_000_000],
  ]);
});

it("refuses a GNU base-256 size whose first byte carries nonzero magnitude bits", async () => {
  const hugeSize = withHeaderField(
    tarMember({ name: "./control", content: "" }),
    124,
    [0x81, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  );
  const tar = Buffer.concat([hugeSize, Buffer.alloc(1024)]);
  const error = await expectFailure(
    () => parse(debPackageFixture({ controlMemberBytes: gzipSync(tar) })),
    DebPackageFormatFailure,
  );
  expect(error.kind).toBe("malformed");
  expect(error.message).toMatch(/tar size field is unreadable/u);
});

it("reports an XZ member above the LZMA2 dictionary allowance as an allowance, not damage", async () => {
  const base = Buffer.from(compressXz(Buffer.from("small payload")));
  const blockStart = 12;
  const headerSize = (base[blockStart]! + 1) * 4;
  base[blockStart + 4] = 32;
  base.writeUInt32LE(
    crc32(base.subarray(blockStart, blockStart + headerSize - 4)) >>> 0,
    blockStart + headerSize - 4,
  );
  const error = await expectFailure(
    () =>
      parse(
        debPackageFixture({
          controlCompression: "xz",
          controlMemberBytes: base,
        }),
      ),
    DebPackageAllowanceFailure,
  );
  expect(error.failure).toMatchObject({
    kind: "limit",
    limit: { name: "xz_dictionary_bytes", maximum: XZ_DICTIONARY_MAX_BYTES },
  });
  expect(error.message).toContain("fixed 128 MiB allowance");
  expect(error.partial?.ar.members.map((member) => member.name)).toContain(
    "control.tar.xz",
  );
});

it("resolves inherited, overridden and locally cleared PAX sizes before member framing", async () => {
  const globalPayload = Buffer.from("global-body!");
  const globalBlock = Buffer.alloc(512);
  globalBlock.set(globalPayload);
  const localPayload = Buffer.from("local-override-body-longer");
  const localBlock = Buffer.alloc(512);
  localBlock.set(localPayload);

  const dataTar = Buffer.concat([
    tarMember(globalPaxHeader(paxRecord("size", String(globalPayload.length)))),
    tarMember({ name: "./usr/share/inherited" }),
    globalBlock,
    tarMember({
      name: "./PaxHeaders/local",
      type: "x",
      content: paxRecord("size", String(localPayload.length)),
    }),
    tarMember({ name: "./usr/share/local-override" }),
    localBlock,
    tarMember({
      name: "./PaxHeaders/local-deletion",
      type: "x",
      content: paxRecord("size", ""),
    }),
    tarMember({ name: "./usr/share/local-deletion", content: "abcde" }),
    tarMember({ name: "./usr/share/inherited-again" }),
    globalBlock,
    tarMember(globalPaxHeader(paxRecord("size", ""))),
    tarMember({ name: "./usr/share/header-sized", content: "abc" }),
    Buffer.alloc(1024),
  ]);

  const report = await parseDataTar(dataTar);
  expect(report.data_entries.map((entry) => [entry.path, entry.size])).toEqual([
    ["usr/share/inherited", globalPayload.length],
    ["usr/share/local-override", localPayload.length],
    ["usr/share/local-deletion", 5],
    ["usr/share/inherited-again", globalPayload.length],
    ["usr/share/header-sized", 3],
  ]);
});

it("redacts transport userinfo from Homepage while preserving non-credential URLs and text", async () => {
  const withCreds = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nHomepage: https://alice:secret@example.invalid/hello?q=1\n",
    }),
  );
  expect(withCreds.control?.homepage).toBe("https://example.invalid/hello?q=1");
  expect(withCreds.limitations).toContain(
    "Transport credentials were redacted from the Homepage URL.",
  );

  const plainUrl = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nHomepage: https://example.invalid/hello\n",
    }),
  );
  expect(plainUrl.control?.homepage).toBe("https://example.invalid/hello");
  expect(plainUrl.limitations).not.toContain(
    "Transport credentials were redacted from the Homepage URL.",
  );

  const nonUrlText = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nHomepage: example.invalid/hello (internal wiki)\n",
    }),
  );
  expect(nonUrlText.control?.homepage).toBe(
    "example.invalid/hello (internal wiki)",
  );
  expect(nonUrlText.limitations).not.toContain(
    "Transport credentials were redacted from the Homepage URL.",
  );

  const ambiguous = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nHomepage: https://user:pa\tss@example.invalid/hello\n",
    }),
  );
  expect(ambiguous.control?.homepage).toBeNull();
  expect(ambiguous.limitations).toContain(
    "Transport credentials were redacted from the Homepage URL.",
  );
});

it.for([
  ["architecture list", `aa [${Array(65_536).fill("a").join(" ")}]`],
  ["build profile list", `aa <${Array(65_536).fill("a").join(" ")}>`],
] as const)(
  "refuses an oversized nested %s under the relationship alternatives allowance before splitting",
  async ([, spec]) => {
    const error = await expectFailure(
      () =>
        parse(
          debPackageFixture({
            controlText: DEFAULT_CONTROL_TEXT.replace(
              /^Depends:.*$/mu,
              `Depends: ${spec}`,
            ),
          }),
        ),
      DebPackageAllowanceFailure,
    );
    expect(error.failure).toMatchObject({
      kind: "limit",
      limit: { name: "relationship_alternatives", maximum: 65_536 },
    });
    expect(error.partial?.ar.format_version).toBe("2.0");
  },
);

it("does not skip following files when a directory or header-only tar entry declares a nonzero size", async () => {
  const dirWithSize = withHeaderField(
    tarMember({ name: "./usr/", type: "5", mode: 0o755, content: "" }),
    124,
    Array.from(Buffer.from("00000002000\0", "ascii")),
  );
  const regularFile = tarMember({
    name: "./usr/bin/after-dir",
    content: "hello-after-dir\n",
    mode: 0o755,
  });
  const symlinkWithSize = withHeaderField(
    tarMember({
      name: "./usr/bin/link-after-dir",
      type: "2",
      linkname: "after-dir",
    }),
    124,
    Array.from(Buffer.from("00000010000\0", "ascii")),
  );
  const dataTar = Buffer.concat([
    dirWithSize,
    regularFile,
    symlinkWithSize,
    Buffer.alloc(1024),
  ]);
  const report = await parseDataTar(dataTar);
  expect(report.coverage.status).toBe("complete");
  expect(
    report.data_entries.map((entry) => [entry.path, entry.type, entry.size]),
  ).toEqual([
    ["usr", "directory", 0],
    ["usr/bin/after-dir", "file", 16],
    ["usr/bin/link-after-dir", "symlink", 0],
  ]);
});

it("counts non-blank conffiles lines and reads blank-padded md5sums", async () => {
  const report = await parse(
    debPackageFixture({
      conffiles: "a\nb\n  \t\r\n\n",
      md5sums: `\n\n${"0".repeat(32)}  usr/share/doc/hello\r\n`,
      dataEntries: [{ name: "./usr/share/doc/hello", content: "hi" }],
    }),
  );
  expect(report.control?.conffiles).toEqual({
    present: true,
    count: 2,
  });
  expect(report.control?.md5sums).toEqual({
    present: true,
    count: 1,
  });
  expect(report.md5sums_cross_check).toEqual({
    listed: 1,
    present: 1,
    missing_from_inventory: 0,
    missing_from_md5sums: 0,
    conffiles_missing_from_md5sums: 0,
  });
});

it("preserves GNU ar filename whitespace and rejects unterminated name tables", async () => {
  const named = (name: string) =>
    gnuLongNameReferences(
      debPackageFixture({
        extraMembers: [
          { name: "//", data: Buffer.from(name) },
          { name: "/0", data: Buffer.alloc(0) },
        ],
      }),
    );
  expect(
    (await parse(named(" leading.o /\n"))).ar.extra_member_names,
  ).toContain(" leading.o ");
  const error = await expectFailure(
    () => parse(named("unterminated.o")),
    DebPackageFormatFailure,
  );
  expect(error.message).toContain("Invalid GNU ar name reference");
});

it("records a malformed Depends issue instead of emitting schema-invalid empty architecture names", async () => {
  const report = await parse(
    debPackageFixture({
      controlText:
        "Package: hello\nVersion: 1.0\nArchitecture: all\nDepends: foo [!], libc6 (>= 2.34)\n",
    }),
  );
  expect(debPackageSchema.safeParse(report).success).toBe(true);
  expect(report.control?.relationships.depends).toEqual([
    [
      {
        name: "libc6",
        arch_qualifier: null,
        operator: ">=",
        version: "2.34",
        arch_restriction: null,
      },
    ],
  ]);
  expect(report.issues).toContainEqual({
    kind: "malformed",
    member: "control.tar",
    field: "Depends",
    detail: unreadableRelationshipsDetail("Depends", 1, "foo [!]"),
    offset: null,
  });
});

it("rejects empty short and BSD inline ar member names instead of emitting schema-invalid output", async () => {
  const emptyShort = Buffer.concat([
    debPackageFixture(),
    arMemberHeader("", 1, true),
    Buffer.from("x\n", "ascii"),
  ]);
  const shortError = await expectFailure(
    () => parse(emptyShort),
    DebPackageFormatFailure,
  );
  expect(shortError.kind).toBe("malformed");

  const emptyBsd = debPackageFixture({
    extraMembers: [{ name: "", data: Buffer.from("x"), bsdName: true }],
  });
  const bsdError = await expectFailure(
    () => parse(emptyBsd),
    DebPackageFormatFailure,
  );
  expect(bsdError.kind).toBe("malformed");

  const nulBsd = debPackageFixture({
    extraMembers: [{ name: "\0\0", data: Buffer.from("x"), bsdName: true }],
  });
  const nulBsdError = await expectFailure(
    () => parse(nulBsd),
    DebPackageFormatFailure,
  );
  expect(nulBsdError.kind).toBe("malformed");
});
