import { describe, expect, it, vi } from "vitest";

import type { PointerResolution } from "../domain/apple/appleMachoFixups.js";
import { objcSwiftMetadataSchema } from "../domain/native/objcSwiftMetadata.js";
import { createObjcProtocolReader } from "./AppleObjcProtocols.js";

const bound = (symbol: string): PointerResolution => ({
  kind: "bind",
  symbol,
  binding_source: "bind",
  library_ordinal: -2,
  library: null,
  weak: false,
  addend: 0n,
});

const reader = (
  resolvePointer: (field: bigint) => PointerResolution,
  count = 0,
) => {
  const unexpected = () => {
    throw new Error("nonlocal pointer must not be read as a local record");
  };
  const pointer = vi.fn(() => 0n);
  return {
    pointer,
    ...createObjcProtocolReader({
      readers: {
        resolvePointer,
        pointer,
        u64: () => BigInt(count),
        admit: () => true,
        admitRepresentation: () => true,
        u32: unexpected,
        i32: unexpected,
        string: unexpected,
        location: unexpected,
        evidence: unexpected,
      },
      result: objcSwiftMetadataSchema.parse({ db_save_result: null }),
      failures: [],
    }),
  };
};

describe("Objective-C protocol pointer diagnostics", () => {
  it("reports a bound list field without treating it as a null list", () => {
    const read = reader(() => bound("_OBJC_PROTOCOL_$_External"));
    const result = read.readList(0x80n);
    expect(result).toMatchObject({
      ok: false,
      error: { names: [], _tag: "ProtocolListUnreadable" },
    });
    if (result.ok) throw new Error("expected a partial list");
    expect(result.error.reason).toContain("0x80");
    expect(result.error.reason).toContain("_OBJC_PROTOCOL_$_External");
    expect(read.pointer).not.toHaveBeenCalled();
  });

  it("groups repeated bindings once while retaining each affected slot", () => {
    const read = reader(
      (field) =>
        field === 0x80n
          ? { kind: "raw", target: 0x1000n }
          : bound("_OBJC_PROTOCOL_$_External"),
      3,
    );
    const result = read.readList(0x80n);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a partial list");
    expect(result.error.names).toEqual([]);
    expect(result.error.reason.split("_OBJC_PROTOCOL_$_External")).toHaveLength(
      2,
    );
    for (const slot of ["0x1008", "0x1010", "0x1018"])
      expect(result.error.reason).toContain(slot);
    expect(read.pointer).not.toHaveBeenCalled();
  });

  it("groups long bindings by the full symbol when their excerpts match", () => {
    const prefix = "p".repeat(256);
    const read = reader(
      (field) =>
        field === 0x80n
          ? { kind: "raw", target: 0x1000n }
          : bound(prefix + (field === 0x1010n ? "B" : "A")),
      3,
    );
    const result = read.readList(0x80n);
    if (result.ok) throw new Error("expected a partial list");
    expect(result.error.reason).toContain("at 0x1008, 0x1018;");
    expect(result.error.reason).toMatch(/at 0x1010$/u);
  });

  it("bounds diagnostic presentation and reports omitted text", () => {
    // Small source-reader values exercise the display budget without an
    // oversized file or runtime memory exhaustion.
    const readSymbol = vi.fn(
      (field: bigint) => `Protocol_${field.toString(16)}_${"x".repeat(300)}`,
    );
    const resolvePointer = vi.fn((field: bigint): PointerResolution => {
      if (field === 0x80n) return { kind: "raw", target: 0x1000n };
      return {
        ...bound(""),
        get symbol() {
          return readSymbol(field);
        },
      };
    });
    const read = reader(resolvePointer, 40);
    const result = read.readList(0x80n);
    expect(resolvePointer).toHaveBeenCalledTimes(41);
    expect(readSymbol.mock.calls.length).toBeLessThan(40);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a partial list");
    expect(result.error.reason.length).toBeLessThanOrEqual(8192);
    expect(result.error.reason).toContain("UTF-16 code units");
    expect(result.error.reason).toContain("diagnostics omitted");
  });

  it("retains an unsupported fixup reason without reading its raw word", () => {
    const read = reader(() => ({
      kind: "unsupported",
      reason: "unsupported fixture fixup",
    }));
    const result = read.readList(0x80n);
    expect(result).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("unsupported fixture fixup") },
    });
    expect(read.pointer).not.toHaveBeenCalled();
  });

  it("keeps the existing raw-word fallback for unknown fixups", () => {
    const read = reader(() => ({
      kind: "unknown",
      raw: 0n,
      reason: "fixture uncertainty",
    }));
    expect(read.readList(0x80n)).toEqual({ ok: true, value: [] });
  });

  it("propagates unexpected reader errors", () => {
    const cause = new Error("reader failure");
    const read = reader(() => {
      throw cause;
    });
    expect(() => read.readList(0x80n)).toThrow(cause);
  });
});
