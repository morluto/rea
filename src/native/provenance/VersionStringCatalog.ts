import type { NativeBuildProvenanceFinding } from "../../domain/native/nativeBuildProvenance.js";

/**
 * One well-known version-text format. Patterns are anchored on text the
 * project itself compiles into its code (a version macro, banner, or
 * copyright string), never on a bare version number.
 */
export interface VersionStringPattern {
  readonly id: string;
  readonly kind: Extract<
    NativeBuildProvenanceFinding["kind"],
    "compiler" | "library"
  >;
  /** Global, latin1-safe expression. Must not match an empty string. */
  readonly pattern: RegExp;
  /** Name for a match; may depend on a capture (FFmpeg component). */
  readonly name: (match: RegExpExecArray) => string;
  /** Version capture, or null when the format carries no version. */
  readonly version: (match: RegExpExecArray) => string | null;
  readonly basis: string;
}

const group = (index: number) => (match: RegExpExecArray) =>
  match[index] ?? null;
const fixed = (name: string) => () => name;
const none = () => null;

const FFMPEG_COMPONENTS: Readonly<Record<string, string>> = {
  c: "FFmpeg libavcodec",
  f: "FFmpeg libavformat",
  u: "FFmpeg libavutil",
};

export const VERSION_STRING_CATALOG: readonly VersionStringPattern[] = [
  {
    id: "gcc-ident",
    kind: "compiler",
    pattern:
      /GCC: \(([^)\0\n]{0,96})\) (\d+(?:\.\d+){0,2})\b(?:-[0-9A-Za-z.+~]{1,32})?(?: \d{8})?(?: \([^()\0\n]{1,64}\))?/g,
    name: fixed("GCC"),
    version: group(2),
    basis:
      "GCC identification string (`GCC: (<vendor>) <version>` with any build suffix, snapshot date, and parenthesized tag)",
  },
  {
    id: "clang-ident",
    kind: "compiler",
    pattern:
      /\bclang version (\d+\.\d+\.\d+[a-z]{0,8}(?:-[0-9A-Za-z.+~]{1,48})?)(?: \([^()\0\n]{1,160}\))?/g,
    name: fixed("Clang"),
    version: group(1),
    basis:
      "Clang identification string (`clang version <version>` with any vendor suffix and parenthesized build id)",
  },
  {
    id: "rustc-ident",
    kind: "compiler",
    pattern:
      /\brustc version (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,32})?)(?: \([0-9a-f]{7,40} \d{4}-\d\d-\d\d\))?/g,
    name: fixed("rustc"),
    version: group(1),
    basis:
      "rustc identification string (`rustc version <version>[-<channel>] (<commit> <date>)`)",
  },
  {
    id: "zlib",
    kind: "library",
    pattern: /\b(?:de|in)flate (\d+\.\d+(?:\.\d+){0,2}) Copyright 1995-\d{4}/g,
    name: fixed("zlib"),
    version: group(1),
    basis: "zlib deflate/inflate copyright string",
  },
  {
    id: "openssl",
    kind: "library",
    pattern:
      /\bOpenSSL (\d+\.\d+\.\d+[a-z]{0,2}(?:-[0-9A-Za-z.+-]{1,32})?) {1,2}\d{1,2} [A-Z][a-z]{2} \d{4}/g,
    name: fixed("OpenSSL"),
    version: group(1),
    basis: "OpenSSL OPENSSL_VERSION_TEXT string",
  },
  {
    id: "libressl",
    kind: "library",
    pattern: /\bLibreSSL (\d+\.\d+\.\d+)\b/g,
    name: fixed("LibreSSL"),
    version: group(1),
    basis: "LibreSSL version string",
  },
  {
    id: "mbedtls",
    kind: "library",
    pattern: /\b[Mm]bed TLS (\d+\.\d+\.\d+)\b/g,
    name: fixed("Mbed TLS"),
    version: group(1),
    basis: "Mbed TLS MBEDTLS_VERSION_STRING_FULL string",
  },
  {
    id: "qt-build",
    kind: "library",
    pattern:
      /\bQt (\d+\.\d+\.\d+) \(((?:[^()\0\n]|\([^()\0\n]{0,40}\)){1,200}?build(?:[^()\0\n]|\([^()\0\n]{0,40}\)){0,120}?)\)/g,
    name: fixed("Qt"),
    version: group(1),
    basis:
      "Qt build description (`Qt <version> (<arch> ... build; by <compiler>)`)",
  },
  {
    id: "qt-embedded-linux",
    kind: "library",
    pattern: /\bQt for Embedded Linux (\d+\.\d+\.\d+)\b/g,
    name: fixed("Qt"),
    version: group(1),
    basis: "Qt for Embedded Linux (QWS) message text",
  },
  {
    id: "qt-prefix-path",
    kind: "library",
    pattern: /qt_prfxpath=[^\0\n]{0,200}/g,
    name: fixed("Qt"),
    version: none,
    basis: "Qt qconfig install prefix (`qt_prfxpath=`)",
  },
  {
    id: "libpng",
    kind: "library",
    pattern: /\blibpng version (\d+\.\d+\.\d+)/g,
    name: fixed("libpng"),
    version: group(1),
    basis: "libpng PNG_HEADER_VERSION_STRING",
  },
  {
    id: "ijg-libjpeg",
    kind: "library",
    pattern: /Copyright \(C\) \d{4}, Thomas G\. Lane, Guido Vollbeding/g,
    name: fixed("IJG libjpeg"),
    version: none,
    basis: "IJG libjpeg JCOPYRIGHT string",
  },
  {
    id: "libcurl",
    kind: "library",
    pattern: /\blibcurl\/(\d+\.\d+\.\d+)/g,
    name: fixed("libcurl"),
    version: group(1),
    basis: "libcurl version string (`libcurl/<version>`)",
  },
  {
    id: "sqlite-source-id",
    kind: "library",
    pattern:
      /\bSQLITE_SOURCE_ID(?:[ \t]+|[ \t]*=[ \t]*)"?\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (?:[0-9a-f]{64}|[0-9a-f]{40})\b"?/g,
    name: fixed("SQLite"),
    version: none,
    basis:
      "Explicit SQLite SQLITE_SOURCE_ID label, check-in date and source hash",
  },
  {
    id: "lua",
    kind: "library",
    pattern:
      /\bLua (\d+\.\d+(?:\.\d+)?) {1,2}Copyright \(C\) 1994-\d{4} Lua\.org/g,
    name: fixed("Lua"),
    version: group(1),
    basis: "Lua LUA_COPYRIGHT string",
  },
  {
    id: "expat",
    kind: "library",
    pattern: /\bexpat_(\d+\.\d+\.\d+)\b/g,
    name: fixed("Expat"),
    version: group(1),
    basis: "Expat XML_ExpatVersion string (`expat_<version>`)",
  },
  {
    id: "ffmpeg",
    kind: "library",
    pattern: /\bLav([cfu])(\d+\.\d+\.\d+)\b/g,
    name: (match) => FFMPEG_COMPONENTS[match[1] ?? ""] ?? "FFmpeg",
    version: group(2),
    basis: "FFmpeg LIBAV*_IDENT string (`Lavc`/`Lavf`/`Lavu<version>`)",
  },
  {
    id: "glibc",
    kind: "library",
    pattern:
      /GNU C Library \([^)\0\n]{0,80}\) (?:stable )?release version (\d+\.\d+(?:\.\d+)?)/g,
    name: fixed("GNU C Library"),
    version: group(1),
    basis: "glibc banner string",
  },
];
