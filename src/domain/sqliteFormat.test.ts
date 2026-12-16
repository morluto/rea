import { describe, expect, it } from "vitest";

import {
  foreignHeaderPrefix,
  hasSqliteHeader,
  SQLITE_HEADER,
} from "./sqliteFormat.js";

describe("foreignHeaderPrefix", () => {
  it("keeps a short file foreign only when its bytes diverge from the header", () => {
    const divergent = Buffer.from("MZ\x90\x00\xff", "latin1");
    expect(foreignHeaderPrefix(divergent)).toBe(true);
    expect(foreignHeaderPrefix(Buffer.from("SQLi", "latin1"))).toBe(false);
    expect(foreignHeaderPrefix(new Uint8Array(0))).toBe(false);
  });

  it("recognizes a complete header in a byte view with trailing data", () => {
    const bytes = Buffer.from("!" + SQLITE_HEADER + "data", "latin1");
    const view = bytes.subarray(1);
    expect(foreignHeaderPrefix(view)).toBe(false);
    expect(hasSqliteHeader(view)).toBe(true);
    expect(hasSqliteHeader(view.subarray(0, 4))).toBe(false);
  });

  it("reads a full foreign header as foreign and a full header as local", () => {
    expect(foreignHeaderPrefix(Buffer.from(SQLITE_HEADER, "latin1"))).toBe(
      false,
    );
    const corruptedSignature = Buffer.from(SQLITE_HEADER, "latin1");
    corruptedSignature[0] = 0x58; // "XQLite format 3\0"
    expect(foreignHeaderPrefix(corruptedSignature)).toBe(true);
  });
});
