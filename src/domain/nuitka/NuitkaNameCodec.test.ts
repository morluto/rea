/** Domain tests for the Nuitka member name codec. */
import { describe, expect, it } from "vitest";

import { ParseFailureError } from "../parseFailure.js";
import {
  NUITKA_NAME_LIMIT,
  type NuitkaNameDialect,
} from "./NuitkaWireFormat.js";
import {
  decodeNuitkaName,
  encodeNuitkaName,
  safeNuitkaLogicalPath,
  splitNuitkaPath,
} from "./NuitkaNameCodec.js";

const withNul = (bytes: Buffer, dialect: NuitkaNameDialect): Buffer =>
  Buffer.concat([
    bytes,
    dialect === "windows" ? Buffer.from([0, 0]) : Buffer.from([0]),
  ]);

const failureOf = (run: () => unknown): ParseFailureError => {
  try {
    run();
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError) return cause;
    throw cause;
  }
  throw new Error("expected a parse failure");
};

describe("nuitka name codec", () => {
  it("decodes POSIX narrow-byte names as UTF-8 and preserves exact bytes", async () => {
    const decoded = decodeNuitkaName(
      withNul(Buffer.from("data/数据.txt", "utf8"), "posix"),
      "posix",
    );

    expect(decoded.name).toBe("data/数据.txt");
    expect(decoded.escaped).toBe(false);
    expect(decoded.hex).toBe(
      withNul(Buffer.from("data/数据.txt", "utf8"), "posix").toString("hex"),
    );
  });

  it("escapes invalid UTF-8 reversibly instead of rejecting the container (6.2.1)", async () => {
    const source = Buffer.concat([
      Buffer.from("bad/", "utf8"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from("/name", "utf8"),
      Buffer.from([0]),
    ]);

    const decoded = decodeNuitkaName(source, "posix");

    expect(decoded.escaped).toBe(true);
    expect(decoded.name).toContain("\\xff");
    expect(decoded.name).toContain("\\xfe");
    expect(decoded.name).not.toMatch(/[\ufffd]/);
    expect(decoded.hex).toBe(source.toString("hex"));
  });

  it("decodes Windows UTF-16LE names including non-ASCII text", async () => {
    const decoded = decodeNuitkaName(
      withNul(Buffer.from("data\\数据-demo.txt", "utf16le"), "windows"),
      "windows",
    );

    expect(decoded.name).toBe("data\\数据-demo.txt");
    expect(decoded.escaped).toBe(false);
  });

  it("requires NUL termination in both dialects", async () => {
    for (const dialect of ["posix", "windows"] as const) {
      expect(
        failureOf(() =>
          decodeNuitkaName(
            Buffer.from(
              "no-terminator",
              dialect === "windows" ? "utf16le" : "utf8",
            ),
            dialect,
          ),
        ),
      ).toMatchObject({
        failure: { kind: "truncated", format: "nuitka", field: "member name" },
      });
    }
  });

  it("enforces the fixed 4096-character format limit", async () => {
    expect(NUITKA_NAME_LIMIT).toBe(4096);

    const atLimit = "a".repeat(4096);
    const posixBytes = withNul(Buffer.from(atLimit, "utf8"), "posix");
    expect(decodeNuitkaName(posixBytes, "posix").name).toBe(atLimit);
    expect(encodeNuitkaName(atLimit, "posix")).toEqual(posixBytes);

    const overLimit = `${atLimit}b`;
    const beyondLimit = {
      failure: { kind: "malformed", format: "nuitka", field: "member name" },
    };
    expect(
      failureOf(() =>
        decodeNuitkaName(
          withNul(Buffer.from(overLimit, "utf8"), "posix"),
          "posix",
        ),
      ),
    ).toMatchObject(beyondLimit);

    const windowsOver = Buffer.from(
      withNul(Buffer.from(`${"a".repeat(4097)}`, "utf16le"), "windows"),
    );
    expect(
      failureOf(() => decodeNuitkaName(windowsOver, "windows")),
    ).toMatchObject(beyondLimit);
  });

  it("refuses a name that cannot fit the limit before decoding it", () => {
    // Both encodings spend at most four bytes per character, so this many
    // bytes exceed the limit whatever the characters turn out to be. The
    // length is even so the UTF-16LE dialect reaches the length decision.
    const oversized = Buffer.alloc(NUITKA_NAME_LIMIT * 4 + 2, 0x6e);
    for (const dialect of ["posix", "windows"] as const) {
      const failure = failureOf(() =>
        decodeNuitkaName(withNul(oversized, dialect), dialect),
      );
      const reported = JSON.stringify(failure);
      expect(reported).toMatch(/4096-character limit/u);
      // The byte length decided, not a decoded character count.
      expect(reported).toContain(`${oversized.length} bytes`);
    }
  });

  it("escapes surrogate code points instead of decoding lone surrogates", async () => {
    // A 3-byte sequence in the surrogate range (here the CESU-8 spelling of
    // U+D83D) is not scalar UTF-8 and must not surface as a lone surrogate.
    const cesu = withNul(
      Buffer.from([0x62, 0x69, 0x6e, 0xed, 0xa0, 0xbd]),
      "posix",
    );
    const posix = decodeNuitkaName(cesu, "posix");
    expect(posix.escaped).toBe(true);
    expect(posix.name).toBe("bin\\xed\\xa0\\xbd");

    const lone = (unit: number): Buffer =>
      withNul(
        Buffer.concat([
          Buffer.from("bin\\", "utf16le"),
          Buffer.from([unit & 0xff, unit >> 8]),
        ]),
        "windows",
      );
    const high = decodeNuitkaName(lone(0xd83d), "windows");
    expect(high.escaped).toBe(true);
    // Both bytes of the code unit survive, so the escape stays reversible.
    expect(high.name).toBe("bin\\\\xd8\\x3d");
    expect(decodeNuitkaName(lone(0xdde6), "windows").name).toBe(
      "bin\\\\xdd\\xe6",
    );
  });

  it("keeps the character that follows an unpaired high surrogate", () => {
    // U+D800 is unpaired because U+0041 is not a low surrogate: the high
    // surrogate is escaped and `A` still decodes.
    const bytes = withNul(Buffer.from("00d84100", "hex"), "windows");
    const decoded = decodeNuitkaName(bytes, "windows");
    expect(decoded.escaped).toBe(true);
    expect(decoded.name).toBe("\\xd8\\x00A");
  });

  it("splits Windows paths on both separators and POSIX paths only on slash (6.2)", async () => {
    expect(splitNuitkaPath("data\\数据-demo.txt", "windows")).toEqual([
      "data",
      "数据-demo.txt",
    ]);
    expect(splitNuitkaPath("data/mixed\\name.txt", "windows")).toEqual([
      "data",
      "mixed",
      "name.txt",
    ]);
    expect(splitNuitkaPath("lib/zlib.so", "posix")).toEqual(["lib", "zlib.so"]);
    expect(splitNuitkaPath("lib\\literal.so", "posix")).toEqual([
      "lib\\literal.so",
    ]);
  });

  it("keeps the source spelling with its leading separator (6.2.3)", async () => {
    const leading = safeNuitkaLogicalPath("\\rooted.txt", "windows", 0);
    expect(leading.path).toBe("rooted.txt");
    expect(leading.path.startsWith("/")).toBe(false);
    expect(leading.safe).toBe(true);

    const posixLeading = safeNuitkaLogicalPath("/rooted.txt", "posix", 1);
    expect(posixLeading.path).toBe("rooted.txt");
    expect(posixLeading.safe).toBe(true);
    // The raw name is preserved for the caller; only the logical path drops it.
    expect(
      safeNuitkaLogicalPath("\\rooted.txt", "windows", 0).reason,
    ).toBeNull();
  });

  it("maps unsafe names to the indexed safe path with the raw name retained (20)", async () => {
    const parent = safeNuitkaLogicalPath("..\\escape.txt", "windows", 7);
    expect(parent.safe).toBe(true);
    expect(parent.reason).not.toBeNull();
    expect(parent.path).toMatch(/^__nuitka_unsafe__\/7-[0-9a-f]+$/);
    expect(parent.path).not.toContain("..");

    const drive = safeNuitkaLogicalPath("C:\\absolute.txt", "windows", 9);
    expect(drive.safe).toBe(true);
    expect(drive.path).toMatch(/^__nuitka_unsafe__\/9-/);
    expect(drive.path.startsWith("C:")).toBe(false);

    const posixAbsolute = safeNuitkaLogicalPath("/etc/passwd", "posix", 3);
    expect(posixAbsolute.path).toMatch(/^__nuitka_unsafe__\/3-/);
    expect(posixAbsolute.reason).not.toBeNull();
  });
});
