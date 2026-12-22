import { describe, expect, it } from "vitest";

import { luaBytecodeChunk } from "./luaBytecode.fixture.js";
import {
  hasLuaBytecodeHeader,
  LUA_BYTECODE_DEPTH_LIMIT,
  LUA_BYTECODE_MAX_DEPTH,
  LUA_BYTECODE_MAX_PROTOTYPES,
  LUA_BYTECODE_PROTOTYPE_LIMIT,
  parseLuaBytecode,
  type LuaVersion,
} from "./luaBytecode.js";
import { ParseFailureError } from "./parseFailure.js";

const versions: readonly LuaVersion[] = ["5.1", "5.2", "5.3", "5.4"];
const headerBytes: Record<LuaVersion, number> = {
  "5.1": 12,
  "5.2": 18,
  "5.3": 33,
  "5.4": 31,
};

const chunk = (version: LuaVersion) =>
  luaBytecodeChunk({
    version,
    main: {
      source: "@fixture.lua",
      linedefined: 0,
      lastlinedefined: 4,
      parameters: 0,
      isVararg: true,
      maxStack: 3,
      instructions: 3,
      constants: [
        { kind: "nil" },
        { kind: "boolean", value: true },
        { kind: "number", value: 1.5 },
        { kind: "string", value: "alpha" },
      ],
      upvalues: 1,
      lineInfo: true,
      children: [
        {
          source: "@fixture.lua",
          linedefined: 1,
          lastlinedefined: 2,
          parameters: 2,
          isVararg: false,
          maxStack: 2,
          instructions: 2,
          constants: [{ kind: "integer", value: 7 }],
        },
      ],
    },
  });

const refusal = (bytes: Uint8Array): ParseFailureError => {
  try {
    parseLuaBytecode(bytes);
  } catch (cause: unknown) {
    return cause as ParseFailureError;
  }
  throw new Error("expected a refusal");
};

describe("hasLuaBytecodeHeader", () => {
  it("claims the Lua signature and nothing shorter", () => {
    expect(hasLuaBytecodeHeader(chunk("5.4"))).toBe(true);
    expect(hasLuaBytecodeHeader(Buffer.from([0x1b, 0x4c, 0x75, 0x61]))).toBe(
      true,
    );
    expect(hasLuaBytecodeHeader(Buffer.from([0x1b, 0x4c, 0x75]))).toBe(false);
    expect(
      hasLuaBytecodeHeader(Buffer.from([0x1b, 0x4c, 0x4a, 0x02, 0x0a])),
    ).toBe(false);
  });
});

describe.each(versions)("parseLuaBytecode %s", (version) => {
  it("reports the header facts and the prototype tree", () => {
    const layout = parseLuaBytecode(chunk(version));
    expect(layout.metadata).toMatchObject({
      kind: "lua-bytecode",
      version,
      format_byte: 0,
      endianness: "little",
      header_bytes: headerBytes[version],
      prototype_count: 2,
      max_depth: 1,
      source: "@fixture.lua",
      trailing_bytes: 0,
    });
    expect(layout.metadata.sizes.instruction).toBe(4);
    expect(layout.metadata.sizes.number).toBe(8);
    expect(layout.metadata.checks.data).toBe(version === "5.1" ? null : true);
    expect(layout.metadata.checks.integer).toBe(
      version === "5.3" || version === "5.4" ? true : null,
    );
    expect(layout.complete).toBe(true);
    expect(layout.limitations).toEqual([]);
    expect(
      layout.regions.map((region) => [
        region.path,
        region.length,
        region.metadata.prototype,
        region.metadata.parent,
        region.metadata.depth,
        region.metadata.instructions,
        region.metadata.constants,
        region.metadata.upvalues,
        region.metadata.children,
        region.metadata.line_info,
        region.metadata.parameters,
        region.metadata.is_vararg,
      ]),
    ).toEqual([
      ["prototypes/0000/code.bin", 12, 0, null, 0, 3, 4, 1, 1, true, 0, true],
      ["prototypes/0001/code.bin", 8, 1, 0, 1, 2, 1, 0, 0, false, 2, false],
    ]);
    expect(layout.regions[0]?.metadata.linedefined).toBe(0);
    expect(layout.regions[0]?.metadata.lastlinedefined).toBe(4);
    expect(layout.regions[1]?.metadata.source).toBe("@fixture.lua");
  });

  it("names the declared conversion checks", () => {
    const layout = parseLuaBytecode(chunk(version));
    if (version === "5.3" || version === "5.4") {
      expect(layout.metadata.checks.integer).toBe(true);
      expect(layout.metadata.checks.number).toBe(true);
    } else {
      expect(layout.metadata.checks.integer).toBeNull();
      expect(layout.metadata.checks.number).toBeNull();
    }
    expect(layout.metadata.integral_numbers).toBe(
      version === "5.1" || version === "5.2" ? false : null,
    );
  });
});

describe("parseLuaBytecode refusals", () => {
  it("refuses bytes without the signature", () => {
    expect(refusal(Buffer.from("not a chunk")).failure).toMatchObject({
      kind: "unrecognized",
      format: "lua-bytecode",
    });
  });

  it("refuses a version it does not decode", () => {
    const bytes = chunk("5.4");
    bytes[4] = 0x55;
    expect(refusal(bytes).failure).toMatchObject({
      kind: "unsupported",
      format: "lua-bytecode",
      field: "version",
      offset: 4,
    });
  });

  it("refuses a non-official format byte", () => {
    expect(
      refusal(luaBytecodeChunk({ version: "5.4", formatByte: 1 })).failure,
    ).toMatchObject({
      kind: "malformed",
      format: "lua-bytecode",
      field: "format",
      offset: 5,
    });
  });

  it("refuses a mismatched LUAC_DATA check", () => {
    const bytes = chunk("5.3");
    bytes[6] = 0x00;
    expect(refusal(bytes).failure).toMatchObject({
      kind: "malformed",
      format: "lua-bytecode",
      field: "LUAC_DATA",
      offset: 6,
    });
  });

  it("refuses an unknown constant tag", () => {
    const bytes = chunk("5.4");
    const tagOffset = bytes.indexOf(Buffer.from([0x11]));
    bytes[tagOffset] = 0x33;
    expect(refusal(bytes).failure).toMatchObject({
      kind: "malformed",
      format: "lua-bytecode",
      field: "constants",
      offset: tagOffset,
    });
  });

  it.each([
    { version: "5.3", linedefined: -1, field: "linedefined" },
    { version: "5.1", lastlinedefined: -5, field: "lastlinedefined" },
    { version: "5.4", linedefined: 2 ** 32, field: "linedefined" },
  ] as const)(
    "refuses an out-of-range line number in $version $field",
    ({ version, field, ...lines }) => {
      expect(
        refusal(
          luaBytecodeChunk({ version, main: { instructions: 1, ...lines } }),
        ).failure,
      ).toMatchObject({ kind: "malformed", format: "lua-bytecode", field });
    },
  );

  it("accepts the largest unsigned 32-bit line number in Lua 5.4", () => {
    const layout = parseLuaBytecode(
      luaBytecodeChunk({
        version: "5.4",
        main: { instructions: 1, linedefined: 2 ** 32 - 1 },
      }),
    );
    expect(layout.regions[0]?.metadata.linedefined).toBe(2 ** 32 - 1);
  });

  it("refuses a truncated chunk with its extent", () => {
    const bytes = chunk("5.4");
    expect(refusal(bytes.subarray(0, 20)).failure).toMatchObject({
      kind: "truncated",
      field: "LUAC_INT",
    });
  });

  it("refuses a chunk truncated after the Lua signature as truncated", () => {
    expect(refusal(chunk("5.4").subarray(0, 4)).failure).toMatchObject({
      kind: "truncated",
      format: "lua-bytecode",
      field: "version",
      offset: 4,
      extent: { availableBytes: 4, requiredBytes: 5 },
    });
  });

  it.each(["5.1", "5.2"] as const)(
    "refuses a %s chunk truncated before its endianness byte as truncated",
    (version) => {
      expect(refusal(chunk(version).subarray(0, 6)).failure).toMatchObject({
        kind: "truncated",
        format: "lua-bytecode",
        field: "endianness",
        offset: 6,
        extent: { availableBytes: 6, requiredBytes: 7 },
      });
    },
  );

  it.each(["5.1", "5.2"] as const)(
    "refuses a %s chunk whose endianness byte is neither 0 nor 1 as malformed",
    (version) => {
      const bytes = chunk(version);
      bytes[6] = 2;
      expect(refusal(bytes).failure).toMatchObject({
        kind: "malformed",
        format: "lua-bytecode",
        field: "endianness",
        offset: 6,
      });
    },
  );

  it("records trailing bytes as a limitation", () => {
    const layout = parseLuaBytecode(
      luaBytecodeChunk({
        version: "5.4",
        main: { instructions: 1 },
        trailing: [0xaa, 0xbb],
      }),
    );
    expect(layout.metadata.trailing_bytes).toBe(2);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toHaveLength(1);
  });

  it("refuses nesting past the depth allowance", () => {
    type Prototype = NonNullable<
      NonNullable<Parameters<typeof luaBytecodeChunk>[0]>["main"]
    >;
    const nested = (levels: number): Prototype => {
      let prototype: Prototype = { instructions: 1 };
      for (let level = 0; level < levels; level += 1)
        prototype = { instructions: 1, children: [prototype] };
      return prototype;
    };
    expect(
      parseLuaBytecode(
        luaBytecodeChunk({
          version: "5.4",
          main: nested(LUA_BYTECODE_MAX_DEPTH),
        }),
      ).metadata.max_depth,
    ).toBe(LUA_BYTECODE_MAX_DEPTH);
    expect(
      refusal(
        luaBytecodeChunk({
          version: "5.4",
          main: nested(LUA_BYTECODE_MAX_DEPTH + 1),
        }),
      ).failure,
    ).toMatchObject({
      kind: "limit",
      format: "lua-bytecode",
      limit: {
        name: LUA_BYTECODE_DEPTH_LIMIT,
        maximum: LUA_BYTECODE_MAX_DEPTH,
        required: LUA_BYTECODE_MAX_DEPTH + 1,
      },
    });
  });

  it("refuses a prototype tree past the prototype allowance", () => {
    const withPrototypes = (count: number) =>
      luaBytecodeChunk({
        version: "5.4",
        main: {
          instructions: 0,
          children: Array.from({ length: count - 1 }, () => ({
            instructions: 0,
          })),
        },
      });
    expect(
      parseLuaBytecode(withPrototypes(LUA_BYTECODE_MAX_PROTOTYPES)).metadata
        .prototype_count,
    ).toBe(LUA_BYTECODE_MAX_PROTOTYPES);
    expect(
      refusal(withPrototypes(LUA_BYTECODE_MAX_PROTOTYPES + 1)).failure,
    ).toMatchObject({
      kind: "limit",
      format: "lua-bytecode",
      limit: {
        name: LUA_BYTECODE_PROTOTYPE_LIMIT,
        maximum: LUA_BYTECODE_MAX_PROTOTYPES,
        required: LUA_BYTECODE_MAX_PROTOTYPES + 1,
      },
    });
  });

  it("names the header byte of a width it does not decode", () => {
    const cases = [
      ["5.3", { int: 8 }, "sizes.int", 12],
      ["5.3", { number: 4 }, "sizes.number", 16],
      ["5.4", { integer: 4 }, "sizes.integer", 13],
      ["5.4", { number: 4 }, "sizes.number", 14],
    ] as const;
    for (const [version, sizes, field, offset] of cases)
      expect(
        refusal(luaBytecodeChunk({ version, sizes, main: { instructions: 1 } }))
          .failure,
      ).toMatchObject({
        kind: "unsupported",
        format: "lua-bytecode",
        field,
        offset,
      });
  });

  it("reports a 32-bit lua_Integer as an unsupported width", () => {
    const failure = refusal(
      luaBytecodeChunk({
        version: "5.4",
        sizes: { integer: 4 },
        main: { instructions: 1 },
      }),
    );
    expect(failure.failure).toMatchObject({
      kind: "unsupported",
      field: "sizes.integer",
    });
  });
});

describe("parseLuaBytecode strings", () => {
  it("skips constant strings without decoding them", () => {
    const layout = parseLuaBytecode(
      luaBytecodeChunk({
        version: "5.4",
        main: {
          instructions: 1,
          constants: [
            { kind: "raw-string", bytes: [0x82, 0xff] },
            { kind: "raw-string", bytes: [0x82, 0xff] },
            { kind: "integer", value: 3 },
          ],
        },
      }),
    );
    expect(layout.regions[0]?.metadata.constants).toBe(3);
    expect(layout.limitations).toEqual([]);
    expect(layout.complete).toBe(true);
  });

  it("keeps a declared but unreadable source unknown instead of inheriting the parent name", () => {
    const layout = parseLuaBytecode(
      luaBytecodeChunk({
        version: "5.4",
        main: {
          source: "@parent.lua",
          instructions: 1,
          children: [
            { instructions: 1, sourceBytes: [0x82, 0xff] },
            { instructions: 1 },
          ],
        },
      }),
    );
    expect(layout.regions.map((region) => region.metadata.source)).toEqual([
      "@parent.lua",
      null,
      "@parent.lua",
    ]);
    expect(layout.limitations).toHaveLength(1);
    expect(layout.complete).toBe(false);
  });

  it("bounds the limitations a crafted chunk retains", () => {
    const layout = parseLuaBytecode(
      luaBytecodeChunk({
        version: "5.4",
        main: {
          instructions: 1,
          children: Array.from({ length: 40 }, () => ({
            instructions: 1,
            sourceBytes: [0x82, 0xff],
          })),
        },
      }),
    );
    expect(layout.regions).toHaveLength(41);
    expect(layout.limitations).toHaveLength(17);
    expect(layout.complete).toBe(false);
  });

  it("adds no limitation for a long list of undecodable constants", () => {
    const layout = parseLuaBytecode(
      luaBytecodeChunk({
        version: "5.4",
        main: {
          instructions: 1,
          constants: Array.from({ length: 5000 }, () => ({
            kind: "raw-string" as const,
            bytes: [0x82, 0xff],
          })),
        },
      }),
    );
    expect(layout.regions[0]?.metadata.constants).toBe(5000);
    expect(layout.limitations).toEqual([]);
    expect(layout.complete).toBe(true);
  });
});
