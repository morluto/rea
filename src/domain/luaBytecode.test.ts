import { describe, expect, it } from "vitest";

import { luaBytecodeChunk } from "./luaBytecode.fixture.js";
import {
  hasLuaBytecodeHeader,
  LUA_BYTECODE_MAX_DEPTH,
  LUA_BYTECODE_MAX_PROTOTYPES,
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

/** The refusal the parser raised, or a failure when it accepted the bytes. */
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
    expect(hasLuaBytecodeHeader(Buffer.from([0x1b, 0x4c, 0x75]))).toBe(false);
    // LuaJIT writes \x1bLJ, which is a different chunk format.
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
    const failure = (() => {
      try {
        parseLuaBytecode(Buffer.from("not a chunk"));
      } catch (cause: unknown) {
        return cause as ParseFailureError;
      }
      throw new Error("expected a refusal");
    })();
    expect(failure.failure).toMatchObject({
      kind: "unrecognized",
      format: "lua-bytecode",
    });
  });

  it("refuses a version it does not decode", () => {
    const bytes = chunk("5.4");
    bytes[4] = 0x55;
    expect(() => parseLuaBytecode(bytes)).toThrow(
      /version byte 0x55 is not 5\.1-5\.4/u,
    );
  });

  it("refuses a non-official format byte", () => {
    expect(() =>
      parseLuaBytecode(luaBytecodeChunk({ version: "5.4", formatByte: 1 })),
    ).toThrow(/format 0x01 is not the official format 0x00/u);
  });

  it("refuses a mismatched LUAC_DATA check", () => {
    const bytes = chunk("5.3");
    bytes[6] = 0x00;
    expect(() => parseLuaBytecode(bytes)).toThrow(/LUAC_DATA does not match/u);
  });

  it("refuses an unknown constant tag", () => {
    const bytes = chunk("5.4");
    // The first constant tag follows the main prototype's code array.
    const tagOffset = bytes.indexOf(Buffer.from([0x11]));
    bytes[tagOffset] = 0x33;
    expect(() => parseLuaBytecode(bytes)).toThrow(
      /constant tag 0x33 at offset/u,
    );
  });

  it("refuses a truncated chunk with its extent", () => {
    const bytes = chunk("5.4");
    expect(() => parseLuaBytecode(bytes.subarray(0, 20))).toThrow(
      ParseFailureError,
    );
    try {
      parseLuaBytecode(bytes.subarray(0, 20));
    } catch (cause: unknown) {
      expect((cause as ParseFailureError).failure).toMatchObject({
        kind: "truncated",
        field: "LUAC_INT",
      });
    }
  });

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
    expect(layout.limitations).toEqual([
      "Lua chunk has 2 byte(s) after the main prototype at offset 50; they are not decoded.",
    ]);
  });

  it("refuses nesting past the depth allowance", () => {
    type Prototype = NonNullable<
      NonNullable<Parameters<typeof luaBytecodeChunk>[0]>["main"]
    >;
    let prototype: Prototype = { instructions: 1 };
    for (let level = 0; level < LUA_BYTECODE_MAX_DEPTH + 1; level += 1)
      prototype = { instructions: 1, children: [prototype] };
    expect(() =>
      parseLuaBytecode(luaBytecodeChunk({ version: "5.4", main: prototype })),
    ).toThrow(/deeper than the 64-level allowance/u);
  });

  it("keeps the prototype ceiling a named limit", () => {
    expect(LUA_BYTECODE_MAX_PROTOTYPES).toBe(65_536);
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
    expect(failure.failure.kind).toBe("unsupported");
    expect(failure.message).toMatch(/declares sizeof\(lua_Integer\) 4/u);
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
    expect(layout.limitations[0]).toMatch(/is not valid UTF-8/u);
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
    expect(layout.limitations[16]).toMatch(/not listed after the first 16/u);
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
