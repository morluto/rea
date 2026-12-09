import { describe, expect, it } from "vitest";
import { objcRecordBudgetMacho } from "../../tests/fixtures/objcRecordBudgetMacho.js";
import { decodeAppleDispatchMetadata } from "./AppleDispatchMetadata.fixture.js";

const base = 0x100000000n;
const provenance = {
  path: "/fixtures/class-coverage.macho",
  sha256: "a".repeat(64),
};

const classWithMetaclass = (options: { duplicateRoot?: boolean } = {}) => {
  const bytes = objcRecordBudgetMacho("class");
  const pointer = (offset: number, target: number) =>
    bytes.writeBigUInt64LE(base + BigInt(target), offset);

  // Link the valid root class to a separate, equally valid metaclass object.
  pointer(0x200, 0xa00);
  pointer(0xa20, 0xa40);
  // RO_ROOT | RO_META: the metaclass's own class_ro_t.
  bytes.writeUInt32LE(3, 0xa40);
  pointer(0xa58, 0xb00);
  bytes.write("FixtureClass\0", 0xb00);

  if (options.duplicateRoot) {
    bytes.writeBigUInt64LE(16n, 144);
    pointer(0x188, 0x200);
  }
  return bytes;
};

/** A protocol chain of `count` declarations, each adopting the next. */
const protocolChain = (count: number) => {
  const bytes = Buffer.alloc(0x1000 + count * 128);
  objcRecordBudgetMacho("protocol").copy(bytes);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 80);
  bytes.writeBigUInt64LE(base + 0x1000n, 0x6c0);
  for (let index = 0; index < count; index++) {
    const at = 0x1000 + index * 128;
    bytes.writeBigUInt64LE(base + 0x980n, at + 8);
    bytes.writeUInt32LE(72, at + 64);
    if (index + 1 < count) {
      bytes.writeBigUInt64LE(base + BigInt(at + 96), at + 16);
      bytes.writeBigUInt64LE(1n, at + 96);
      bytes.writeBigUInt64LE(base + BigInt(at + 128), at + 104);
    }
  }
  return bytes;
};

describe("Objective-C class-object coverage units", () => {
  it("names no larger allowance when a family stops at the largest max_records", () => {
    const result = decodeAppleDispatchMetadata(
      protocolChain(10_001),
      20_000,
      provenance,
    );
    expect(
      result.coverage.find(
        ({ facet }) => facet === "objc_class_method_ivar_metadata",
      ),
    ).toMatchObject({
      status: "partial",
      reason: expect.stringContaining(
        "max_records_reached: this family stopped at max_records 20000; 20000 is the largest max_records, so the rest is not decoded",
      ),
    });
  });

  it("decodes deep protocol adoption in child-first order", () => {
    const count = 5_000;
    const bytes = Buffer.alloc(0x1000 + count * 128);
    objcRecordBudgetMacho("protocol").copy(bytes);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 64);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 80);
    bytes.writeBigUInt64LE(base + 0x1000n, 0x6c0);
    for (let index = 0; index < count; index++) {
      const at = 0x1000 + index * 128;
      bytes.writeBigUInt64LE(base + 0x980n, at + 8);
      bytes.writeUInt32LE(72, at + 64);
      if (index + 1 < count) {
        bytes.writeBigUInt64LE(base + BigInt(at + 96), at + 16);
        bytes.writeBigUInt64LE(1n, at + 96);
        bytes.writeBigUInt64LE(base + BigInt(at + 128), at + 104);
      }
    }
    const result = decodeAppleDispatchMetadata(bytes, count * 3, provenance);
    expect(result.objc_classes).toMatchObject([
      { name: "FixtureClass", decode: { status: "decoded", reason: null } },
    ]);
    expect(
      result.objc_protocol_records.map(({ location }) => location.file_offset),
    ).toEqual(
      Array.from(
        { length: count },
        (_, index) => 0x1000 + (count - index - 1) * 128,
      ),
    );
    expect(result.objc_protocol_records[0]).toMatchObject({
      name: "FixtureProtocol",
      adopted_protocols: [],
      decode: { status: "decoded", reason: null },
    });
    expect(result.objc_protocol_records.at(-1)).toMatchObject({
      name: "FixtureProtocol",
      adopted_protocols: ["FixtureProtocol"],
      decode: { status: "decoded", reason: null },
    });
  });
  it("counts both admitted class and metaclass records", () => {
    const result = decodeAppleDispatchMetadata(
      classWithMetaclass(),
      100,
      provenance,
    );

    expect(result.objc_classes).toMatchObject([
      {
        name: "FixtureClass",
        is_meta_class: false,
        decode: { status: "decoded" },
      },
      {
        name: "FixtureClass",
        is_meta_class: true,
        decode: { status: "decoded" },
      },
    ]);
    expect(
      result.coverage.find(
        ({ facet }) => facet === "objc_class_method_ivar_metadata",
      ),
    ).toMatchObject({ status: "complete", examined: 2, decoded: 2 });
  });

  it("counts a duplicate class-list identity once while retaining the two class objects", () => {
    const result = decodeAppleDispatchMetadata(
      classWithMetaclass({ duplicateRoot: true }),
      100,
      provenance,
    );

    expect(result.objc_classes).toHaveLength(2);
    expect(
      result.coverage.find(
        ({ facet }) => facet === "objc_class_method_ivar_metadata",
      ),
    ).toMatchObject({ status: "complete", examined: 2, decoded: 2 });
  });

  it("keeps an admitted malformed class in examined and preserves its failure", () => {
    const bytes = classWithMetaclass();
    bytes.writeUInt8(0, 0x900);
    const result = decodeAppleDispatchMetadata(bytes, 100, provenance);

    expect(result.objc_classes).toEqual([]);
    expect(
      result.coverage.find(
        ({ facet }) => facet === "objc_class_method_ivar_metadata",
      ),
    ).toMatchObject({
      status: "partial",
      examined: 1,
      decoded: 0,
      reason: expect.stringContaining("empty name"),
    });
  });

  it("preserves unknown-root partial facts for both admitted objects", () => {
    const bytes = classWithMetaclass();
    bytes.writeUInt32LE(0, 0x300);
    bytes.writeUInt32LE(1, 0xa40);
    const result = decodeAppleDispatchMetadata(bytes, 100, provenance);

    expect(result.objc_classes).toMatchObject([
      {
        name: "FixtureClass",
        is_meta_class: false,
        super_class: null,
        decode: { status: "partial", reason: "superclass_binding_unresolved" },
      },
      {
        name: "FixtureClass",
        is_meta_class: true,
        super_class: null,
        decode: { status: "partial", reason: "superclass_binding_unresolved" },
      },
    ]);
    expect(
      result.coverage.find(
        ({ facet }) => facet === "objc_class_method_ivar_metadata",
      ),
    ).toMatchObject({ status: "partial", examined: 2, decoded: 0 });
  });

  it("keeps object counts and truncation separate when the metaclass exceeds the budget", () => {
    const result = decodeAppleDispatchMetadata(
      classWithMetaclass(),
      1,
      provenance,
    );

    expect(result.objc_classes).toMatchObject([
      {
        name: "FixtureClass",
        is_meta_class: false,
        decode: { status: "decoded" },
      },
    ]);
    expect(
      result.coverage.find(
        ({ facet }) => facet === "objc_class_method_ivar_metadata",
      ),
    ).toMatchObject({
      status: "partial",
      examined: 1,
      decoded: 1,
      reason: expect.stringContaining("max_records_reached"),
    });
  });
});

describe("Objective-C class-list discovery coverage", () => {
  const classList = (result: ReturnType<typeof decodeAppleDispatchMetadata>) =>
    result.coverage.find(({ facet }) => facet === "objc_class_list");

  it("is complete when every listed class is found, however fully it decodes", () => {
    const bytes = classWithMetaclass();
    bytes.writeUInt32LE(0, 0x300);
    bytes.writeUInt32LE(1, 0xa40);
    const result = decodeAppleDispatchMetadata(bytes, 100, provenance);

    expect(classList(result)).toEqual({
      facet: "objc_class_list",
      status: "complete",
      reason: null,
      examined: 1,
      decoded: 1,
    });
  });

  it("counts list slots, not class identities", () => {
    const result = decodeAppleDispatchMetadata(
      classWithMetaclass({ duplicateRoot: true }),
      100,
      provenance,
    );

    expect(classList(result)).toMatchObject({
      status: "complete",
      examined: 2,
      decoded: 1,
    });
  });

  it("is partial when a listed class object cannot be read", () => {
    const bytes = classWithMetaclass();
    bytes.writeUInt8(0, 0x900);
    const result = decodeAppleDispatchMetadata(bytes, 100, provenance);

    expect(classList(result)).toEqual({
      facet: "objc_class_list",
      status: "partial",
      reason: "class_objects_unreadable: 1",
      examined: 1,
      decoded: 0,
    });
  });

  it("is complete when the budget refuses only a listed class's metaclass", () => {
    const result = decodeAppleDispatchMetadata(
      classWithMetaclass(),
      1,
      provenance,
    );

    expect(result.objc_classes).toMatchObject([
      { name: "FixtureClass", is_meta_class: false },
    ]);
    expect(classList(result)).toEqual({
      facet: "objc_class_list",
      status: "complete",
      reason: null,
      examined: 1,
      decoded: 1,
    });
  });

  it("is partial when the record budget stops before the list ends", () => {
    const result = decodeAppleDispatchMetadata(
      classWithMetaclass({ duplicateRoot: true }),
      1,
      provenance,
    );

    expect(classList(result)).toEqual({
      facet: "objc_class_list",
      status: "partial",
      reason:
        "max_records_reached: this family stopped at max_records 1; retry with a larger max_records, at most 20000, for the rest",
      examined: 1,
      decoded: 1,
    });
  });
});
