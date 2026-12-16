import { describe, expect, it } from "vitest";
import {
  nativeBuildProvenanceSchema,
  type NativeBuildProvenance,
} from "../../domain/native/nativeBuildProvenance.js";
import { elfProvenanceFixture } from "./NativeBuildProvenance.fixture.js";
import { readNativeBuildProvenance } from "./NativeBuildProvenanceReaders.js";
import { VERSION_STRING_CATALOG } from "./VersionStringCatalog.js";

/** Read `text` as the only string of an ELF .rodata section. */
const scan = (
  text: string,
): { bytes: Buffer; report: NativeBuildProvenance } => {
  const bytes = elfProvenanceFixture([
    {
      name: ".rodata",
      type: 1,
      flags: 0x2,
      data: Buffer.from(`${text}\0`, "latin1"),
    },
  ]);
  const report = nativeBuildProvenanceSchema.parse(
    readNativeBuildProvenance(bytes, {
      path: "/artifacts/image",
      sha256: "0".repeat(64),
      bytes: bytes.length,
    }),
  );
  return { bytes, report };
};

const catalogRows = (report: NativeBuildProvenance) =>
  report.findings.filter((row) => row.source === "version_strings");

const SQLITE_HASH =
  "873d4e274b4988d260ba8354a9718324a1c26187a4ab4c1cc0227c03d0f10e70";

/** One recognised text per catalog entry, and what it must report. */
const MATCHES: readonly {
  readonly id: string;
  readonly text: string;
  readonly name: string;
  readonly version: string | null;
  readonly value: string;
}[] = [
  {
    id: "gcc-ident",
    text: "GCC: (GNU) 10.2.1 20210110",
    name: "GCC",
    version: "10.2.1",
    value: "GCC: (GNU) 10.2.1 20210110",
  },
  {
    id: "clang-ident",
    text: "Apple clang version 15.0.0 (clang-1500.1.0.2.5)",
    name: "Clang",
    version: "15.0.0",
    value: "clang version 15.0.0 (clang-1500.1.0.2.5)",
  },
  {
    id: "rustc-ident",
    text: "rustc version 1.75.0 (82e1608df 2023-12-21)",
    name: "rustc",
    version: "1.75.0",
    value: "rustc version 1.75.0 (82e1608df 2023-12-21)",
  },
  {
    id: "rustc-ident",
    text: "rustc version 1.81.0-nightly (24d2ac8a0 2024-06-08)",
    name: "rustc",
    version: "1.81.0-nightly",
    value: "rustc version 1.81.0-nightly (24d2ac8a0 2024-06-08)",
  },
  {
    id: "clang-ident",
    text: "Ubuntu clang version 14.0.0-1ubuntu1.1",
    name: "Clang",
    version: "14.0.0-1ubuntu1.1",
    value: "clang version 14.0.0-1ubuntu1.1",
  },
  {
    id: "gcc-ident",
    text: "GCC: (GNU) 10-win32 20210110",
    name: "GCC",
    version: "10",
    value: "GCC: (GNU) 10-win32 20210110",
  },
  {
    id: "zlib",
    text: "deflate 1.3.1 Copyright 1995-2024 Jean-loup Gailly and Mark Adler",
    name: "zlib",
    version: "1.3.1",
    value: "deflate 1.3.1 Copyright 1995-2024",
  },
  {
    id: "openssl",
    text: "OpenSSL 3.5.0 8 Apr 2025",
    name: "OpenSSL",
    version: "3.5.0",
    value: "OpenSSL 3.5.0 8 Apr 2025",
  },
  {
    id: "openssl",
    text: "OpenSSL 3.0.0-beta1 17 Jun 2021",
    name: "OpenSSL",
    version: "3.0.0-beta1",
    value: "OpenSSL 3.0.0-beta1 17 Jun 2021",
  },
  {
    id: "libressl",
    text: "LibreSSL 3.8.2",
    name: "LibreSSL",
    version: "3.8.2",
    value: "LibreSSL 3.8.2",
  },
  {
    id: "mbedtls",
    text: "Mbed TLS 3.5.1",
    name: "Mbed TLS",
    version: "3.5.1",
    value: "Mbed TLS 3.5.1",
  },
  {
    id: "qt-build",
    text: "Qt 6.10.2 (x86_64-little_endian-llp64 shared (dynamic) release build; by MSVC 2022)",
    name: "Qt",
    version: "6.10.2",
    value:
      "Qt 6.10.2 (x86_64-little_endian-llp64 shared (dynamic) release build; by MSVC 2022)",
  },
  {
    id: "qt-embedded-linux",
    text: "Qt for Embedded Linux 4.8.5 does not support tool windows",
    name: "Qt",
    version: "4.8.5",
    value: "Qt for Embedded Linux 4.8.5",
  },
  {
    id: "qt-prefix-path",
    text: "qt_prfxpath=/opt/qt-4.8.5",
    name: "Qt",
    version: null,
    value: "qt_prfxpath=/opt/qt-4.8.5",
  },
  {
    id: "libpng",
    text: "libpng version 1.6.55",
    name: "libpng",
    version: "1.6.55",
    value: "libpng version 1.6.55",
  },
  {
    id: "ijg-libjpeg",
    text: "Copyright (C) 2018, Thomas G. Lane, Guido Vollbeding",
    name: "IJG libjpeg",
    version: null,
    value: "Copyright (C) 2018, Thomas G. Lane, Guido Vollbeding",
  },
  {
    id: "libcurl",
    text: "libcurl/8.12.1 Schannel zlib/1.3.1",
    name: "libcurl",
    version: "8.12.1",
    value: "libcurl/8.12.1",
  },
  {
    id: "sqlite-source-id",
    text: `SQLITE_SOURCE_ID 2025-02-18 13:38:58 ${SQLITE_HASH}`,
    name: "SQLite",
    version: null,
    value: `SQLITE_SOURCE_ID 2025-02-18 13:38:58 ${SQLITE_HASH}`,
  },
  {
    id: "lua",
    text: "Lua 5.4.6  Copyright (C) 1994-2023 Lua.org, PUC-Rio",
    name: "Lua",
    version: "5.4.6",
    value: "Lua 5.4.6  Copyright (C) 1994-2023 Lua.org",
  },
  {
    id: "expat",
    text: "expat_2.7.1",
    name: "Expat",
    version: "2.7.1",
    value: "expat_2.7.1",
  },
  {
    id: "ffmpeg",
    text: "Lavc61.19.100",
    name: "FFmpeg libavcodec",
    version: "61.19.100",
    value: "Lavc61.19.100",
  },
  {
    id: "glibc",
    text: "GNU C Library (Ubuntu GLIBC 2.35-0ubuntu3.8) stable release version 2.35.",
    name: "GNU C Library",
    version: "2.35",
    value:
      "GNU C Library (Ubuntu GLIBC 2.35-0ubuntu3.8) stable release version 2.35",
  },
];

/** Texts close to a catalog format that must not be reported. */
const NEAR_MISSES: readonly string[] = [
  "GCC: GNU 10.2.1",
  "clang version 15",
  "rustc 1.75.0",
  "deflate 1.3.1",
  "OpenSSL 3.5.0",
  "LibreSSL",
  "Mbed TLS",
  "Qt 6.10.2",
  "Qt for Embedded Linux",
  "libpng 1.6.55",
  "Copyright (C) 2018, Thomas G. Lane",
  "libcurl/ 8.12.1",
  "2025-02-18 13:38:58 873d4e27",
  "2025-02-18 13:38:58 " + SQLITE_HASH,
  "SQLITE_SOURCE_ID 2025-02-18 13:38:58 " + "a".repeat(41),
  "Lua 5.4.6",
  "expat 2.7.1",
  "Lavx61.19.100",
  "GNU C Library",
  "x264 - core 164",
  "1.2.11",
];

describe("version-string catalog", () => {
  it("has a recognised example for every catalog entry", () => {
    expect(new Set(MATCHES.map((entry) => entry.id))).toEqual(
      new Set(VERSION_STRING_CATALOG.map((entry) => entry.id)),
    );
  });

  it.each(MATCHES)(
    "reports $id with its version and the file range of its text",
    ({ text, name, version, value }) => {
      const { bytes, report } = scan(text);
      const rows = catalogRows(report);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name, version, value });
      const location = rows[0]?.location;
      if (location === null || location === undefined)
        throw new Error("Expected a file range");
      expect(
        bytes.toString(
          "latin1",
          location.offset,
          location.offset + location.bytes,
        ),
      ).toBe(value);
    },
  );

  it.each(NEAR_MISSES)("does not report %j", (text) => {
    expect(catalogRows(scan(text).report)).toEqual([]);
  });

  it("names each FFmpeg component", () => {
    const { report } = scan("Lavf61.7.100");
    expect(catalogRows(report)[0]).toMatchObject({
      name: "FFmpeg libavformat",
      version: "61.7.100",
    });
    expect(catalogRows(scan("Lavu59.39.100").report)[0]).toMatchObject({
      name: "FFmpeg libavutil",
    });
  });
});

it.each([40, 64])(
  "requires an explicit SQLite source-id label for a %i-digit source hash",
  (length) => {
    const raw = "2025-02-18 13:38:58 " + "a".repeat(length);
    expect(catalogRows(scan(raw).report)).toEqual([]);
    expect(catalogRows(scan('SQLITE_SOURCE_ID="' + raw + '"').report)).toEqual([
      expect.objectContaining({
        name: "SQLite",
        value: 'SQLITE_SOURCE_ID="' + raw + '"',
      }),
    ]);
  },
);
