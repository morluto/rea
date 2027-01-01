import { describe, expect, it } from "vitest";

import { formatMetadataDeclaration } from "./artifactFormatMetadata.js";
import {
  luaBytecodeChunk,
  luajitBytecodeChunk,
} from "./luaBytecode.fixture.js";
import {
  hasLuaBytecodeHeader,
  LUA_BYTECODE_DEPTH_LIMIT,
  LUA_BYTECODE_MAX_DEPTH,
  LUA_BYTECODE_MAX_PROTOTYPES,
  LUA_BYTECODE_PROTOTYPE_LIMIT,
  luaBytecodeEntryMetadataSchema,
  luaBytecodeMetadataSchema,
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
    ).toBe(true);
    expect(hasLuaBytecodeHeader(Buffer.from([0x1b, 0x4c, 0x4a]))).toBe(true);
    expect(hasLuaBytecodeHeader(Buffer.from([0x1b, 0x4c]))).toBe(false);
  });
});

describe("Lua chunk loader prefixes", () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const hashLine = Buffer.from("#!/usr/bin/lua\n");
  const prefixed = (prefix: Buffer, version: LuaVersion) =>
    Buffer.concat([prefix, chunk(version)]);

  it.each(["5.2", "5.3", "5.4"] as const)(
    "recognizes a %s chunk after a UTF-8 BOM with absolute offsets",
    (version) => {
      const plain = parseLuaBytecode(chunk(version));
      const bytes = prefixed(bom, version);
      expect(hasLuaBytecodeHeader(bytes)).toBe(true);
      const layout = parseLuaBytecode(bytes);
      expect(layout.metadata.version).toBe(version);
      expect(layout.metadata.header_bytes).toBe(
        plain.metadata.header_bytes + bom.length,
      );
      expect(layout.regions.map((region) => region.offset)).toEqual(
        plain.regions.map((region) => region.offset + bom.length),
      );
      expect(
        layout.regions.map((region) => region.metadata.code.offset),
      ).toEqual(
        plain.regions.map(
          (region) => region.metadata.code.offset + bom.length,
        ),
      );
      expect(layout.complete).toBe(true);
    },
  );

  it.each(versions)(
    "recognizes a %s chunk after a hash first line with absolute offsets",
    (version) => {
      const plain = parseLuaBytecode(chunk(version));
      const bytes = prefixed(hashLine, version);
      expect(hasLuaBytecodeHeader(bytes)).toBe(true);
      const layout = parseLuaBytecode(bytes);
      expect(layout.metadata.header_bytes).toBe(
        plain.metadata.header_bytes + hashLine.length,
      );
      expect(layout.regions.map((region) => region.offset)).toEqual(
        plain.regions.map((region) => region.offset + hashLine.length),
      );
    },
  );

  it.each(["5.2", "5.3", "5.4"] as const)(
    "recognizes a %s chunk after a BOM and a hash first line",
    (version) => {
      const prefix = Buffer.concat([bom, hashLine]);
      const bytes = prefixed(prefix, version);
      expect(hasLuaBytecodeHeader(bytes)).toBe(true);
      const layout = parseLuaBytecode(bytes);
      expect(layout.metadata.version).toBe(version);
      expect(layout.metadata.header_bytes).toBe(
        headerBytes[version] + prefix.length,
      );
    },
  );

  it("does not recognize a Lua 5.1 chunk after a BOM", () => {
    const bytes = prefixed(bom, "5.1");
    expect(hasLuaBytecodeHeader(bytes)).toBe(false);
    expect(refusal(bytes).failure).toMatchObject({
      kind: "unrecognized",
      format: "lua-bytecode",
      field: "signature",
    });
    const withHashLine = Buffer.concat([bom, hashLine, chunk("5.1")]);
    expect(hasLuaBytecodeHeader(withHashLine)).toBe(false);
    expect(refusal(withHashLine).failure).toMatchObject({
      kind: "unrecognized",
    });
  });

  it("does not recognize a LuaJIT chunk after a BOM or a hash line", () => {
    for (const prefix of [bom, hashLine, Buffer.concat([bom, hashLine])]) {
      const bytes = Buffer.concat([
        prefix,
        luajitBytecodeChunk({ version: "2.1", flags: 0x02 }),
      ]);
      expect(hasLuaBytecodeHeader(bytes)).toBe(false);
      expect(refusal(bytes).failure).toMatchObject({
        kind: "unrecognized",
        format: "lua-bytecode",
      });
    }
  });

  it("does not recognize a hash line without a following chunk", () => {
    expect(hasLuaBytecodeHeader(Buffer.from("#!/usr/bin/lua"))).toBe(false);
    expect(hasLuaBytecodeHeader(Buffer.from("# comment\nprint(7)\n"))).toBe(
      false,
    );
    expect(hasLuaBytecodeHeader(bom)).toBe(false);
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

describe("Lua 5.1 OpenWrt separate integer type", () => {
  const printSeven =
    "G0x1YVEAAQQEBAgEAAAAAAAAAAAAAAAAAAACAgQAAAAFAAAAQUAAABxAAAEeAIAAAgAAAAQGAAAAcHJpbnQACQcAAAAAAAAAAAAAAAAAAAAAAAAA";
  it.each([
    [4, printSeven],
    [
      8,
      "G0x1YVEAAQQEBAgIAAAAAAAAAAAAAAAAAAACAgQAAAAFAAAAQUAAABxAAAEeAIAAAgAAAAQGAAAAcHJpbnQACQcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
    ],
  ] as const)(
    "reads a stripped print(7) chunk with %i-byte integer constants",
    (width, encoded) => {
      const bytes = Buffer.from(encoded, "base64");
      const layout = parseLuaBytecode(bytes);
      expect(layout.metadata.version).toBe("5.1");
      expect(layout.metadata.sizes.integer).toBe(width);
      expect(layout.metadata.integral_numbers).toBe(false);
      expect(layout.metadata.prototype_count).toBe(1);
      expect(layout.metadata.trailing_bytes).toBe(0);
    },
  );

  it("reports the actual width byte for every unsupported Lua 5.1 integer representation", () => {
    const bytes = Buffer.from(printSeven, "base64");
    for (let width = 2; width <= 255; width++) {
      if (width === 4 || width === 8) continue;
      bytes[11] = width;
      expect(refusal(bytes).failure).toMatchObject({
        kind: "unsupported",
        field: "sizes.integer",
        offset: 11,
        undecodedContent: true,
      });
    }
  });

  it("does not claim an integer tag without a declared width", () => {
    const bytes = Buffer.from(printSeven, "base64");
    bytes[11] = 0;
    expect(refusal(bytes).failure).toMatchObject({
      kind: "malformed",
      field: "constants",
      offset: 63,
    });
  });

  it("does not interpret the Lua 5.2 number flag as an integer size", () => {
    const bytes = chunk("5.2");
    bytes[11] = 4;
    expect(refusal(bytes).failure).toMatchObject({
      kind: "unsupported",
      field: "integral_numbers",
      offset: 11,
    });
  });

  it("still refuses a Lua 5.1 chunk that declares integral lua_Number values", () => {
    const bytes = chunk("5.1");
    bytes[11] = 1;
    expect(refusal(bytes).failure).toMatchObject({ kind: "unsupported" });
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

  it("keeps saved PUC-Rio Lua metadata valid without the optional luajit field", () => {
    const saved = {
      kind: "lua-bytecode",
      version: "5.4",
      version_byte: 0x54,
      format_byte: 0,
      endianness: "little",
      header_bytes: 31,
      sizes: {
        int: null,
        size_t: null,
        instruction: 4,
        integer: 8,
        number: 8,
      },
      checks: { data: true, integer: true, number: true },
      integral_numbers: null,
      main_upvalues: 1,
      prototype_count: 1,
      max_depth: 0,
      source: "@legacy.lua",
      trailing_bytes: 0,
    };
    const parsed = luaBytecodeMetadataSchema.parse(saved);
    expect(parsed).toEqual(saved);
    expect(parsed).not.toHaveProperty("luajit");

    const savedEntry = {
      kind: "lua-bytecode-entry",
      prototype: 0,
      parent: null,
      depth: 0,
      source: "@legacy.lua",
      linedefined: 0,
      lastlinedefined: 0,
      parameters: 0,
      is_vararg: true,
      max_stack: 2,
      instructions: 1,
      code: { offset: 48, length: 4 },
      constants: 0,
      upvalues: 0,
      children: 0,
      line_info: false,
    };
    const parsedEntry = luaBytecodeEntryMetadataSchema.parse(savedEntry);
    expect(parsedEntry).toEqual(savedEntry);
    expect(parsedEntry).not.toHaveProperty("luajit");
  });
});

describe("parseLuaBytecode LuaJIT 2.0 and 2.1", () => {
  it.each(["2.0", "2.1"] as const)(
    "parses an unstripped LuaJIT %s chunk with bottom-up prototypes",
    (version) => {
      const childInsns = [0x0000_0029, 0x0002_004b];
      const mainInsns = [0x0000_0034, 0x0001_0036, 0x0000_004b];
      const bytes = luajitBytecodeChunk({
        version,
        flags: 0,
        source: "@app.lua",
        prototypes: [
          {
            flags: 0x02,
            parameters: 1,
            framesize: 4,
            upvalues: 1,
            sizekgc: 1,
            sizekn: 1,
            instructions: childInsns,
            kgcBytes: [0x06, 0x61],
            knumBytes: [0x01],
            dbgBytes: [0x01, 0x02],
            firstline: 5,
            numline: 3,
          },
          {
            flags: 0x01,
            parameters: 0,
            framesize: 3,
            upvalues: 0,
            sizekgc: 1,
            sizekn: 0,
            instructions: mainInsns,
            kgcBytes: [0x00],
          },
        ],
      });
      const layout = parseLuaBytecode(bytes);
      expect(layout.complete).toBe(true);
      expect(layout.limitations).toEqual([]);
      expect(layout.metadata).toEqual({
        kind: "lua-bytecode",
        version: `luajit-${version}`,
        version_byte: version === "2.0" ? 1 : 2,
        format_byte: null,
        endianness: "little",
        header_bytes: 14,
        sizes: {
          int: null,
          size_t: null,
          instruction: 4,
          integer: null,
          number: null,
        },
        checks: { data: null, integer: null, number: null },
        integral_numbers: null,
        main_upvalues: null,
        prototype_count: 2,
        max_depth: null,
        source: "@app.lua",
        trailing_bytes: 0,
        luajit: {
          flags: 0,
          big_endian: false,
          stripped: false,
          ffi: false,
          fr2: false,
        },
      });
      expect(layout.regions).toHaveLength(2);
      const first = layout.regions[0]!;
      expect(first.path).toBe("prototypes/0000/code.bin");
      expect(
        bytes
          .subarray(first.offset, first.offset + first.length)
          .equals(
            Buffer.from([0x29, 0x00, 0x00, 0x00, 0x4b, 0x00, 0x02, 0x00]),
          ),
      ).toBe(true);
      expect(first.metadata).toMatchObject({
        kind: "lua-bytecode-entry",
        prototype: 0,
        parent: null,
        depth: null,
        source: "@app.lua",
        linedefined: 5,
        lastlinedefined: 8,
        parameters: 1,
        is_vararg: true,
        max_stack: 4,
        instructions: 2,
        constants: 2,
        upvalues: 1,
        children: null,
        line_info: true,
        luajit: {
          flags: 0x02,
          framesize: 4,
          sizekgc: 1,
          sizekn: 1,
          sizedbg: 2,
          firstline: 5,
          numline: 3,
        },
      });
      const second = layout.regions[1]!;
      expect(second.path).toBe("prototypes/0001/code.bin");
      expect(second.length).toBe(12);
      expect(second.metadata).toMatchObject({
        prototype: 1,
        parent: null,
        depth: null,
        source: "@app.lua",
        linedefined: 0,
        lastlinedefined: 0,
        is_vararg: false,
        instructions: 3,
        constants: 1,
        upvalues: 0,
        line_info: false,
        luajit: {
          flags: 0x01,
          framesize: 3,
          sizekgc: 1,
          sizekn: 0,
          sizedbg: 0,
          firstline: null,
          numline: null,
        },
      });
    },
  );

  it("handles big-endian, stripped, FFI, and FR2 flags in LuaJIT 2.1", () => {
    const insn = 0x1234_5678;
    const bytes = luajitBytecodeChunk({
      version: "2.1",
      flags: 0x01 | 0x02 | 0x04 | 0x08,
      prototypes: [
        {
          flags: 0x04,
          parameters: 2,
          framesize: 5,
          upvalues: 0,
          instructions: [insn],
        },
      ],
    });
    const layout = parseLuaBytecode(bytes);
    expect(layout.metadata).toMatchObject({
      version: "luajit-2.1",
      version_byte: 2,
      endianness: "big",
      header_bytes: 5,
      source: null,
      prototype_count: 1,
      luajit: {
        flags: 0x0f,
        big_endian: true,
        stripped: true,
        ffi: true,
        fr2: true,
      },
    });
    const entry = layout.regions[0]!;
    expect(
      bytes
        .subarray(entry.offset, entry.offset + entry.length)
        .equals(Buffer.from([0x12, 0x34, 0x56, 0x78])),
    ).toBe(true);
    expect(entry.metadata.luajit).toEqual({
      flags: 0x04,
      framesize: 5,
      sizekgc: 0,
      sizekn: 0,
      sizedbg: null,
      firstline: null,
      numline: null,
    });
  });

  it("handles big-endian, stripped, and FFI flags in LuaJIT 2.0", () => {
    const layout = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.0",
        flags: 0x01 | 0x02 | 0x04,
        prototypes: [{ instructions: [0x0102_0304] }],
      }),
    );
    expect(layout.metadata).toMatchObject({
      version: "luajit-2.0",
      endianness: "big",
      luajit: {
        flags: 0x07,
        big_endian: true,
        stripped: true,
        ffi: true,
        fr2: false,
      },
    });
  });

  it("records trailing bytes after the 0x00 sentinel as incomplete", () => {
    const layout = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.1",
        flags: 0x02,
        trailing: [0xde, 0xad, 0xbe],
      }),
    );
    expect(layout.metadata.trailing_bytes).toBe(3);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toHaveLength(1);
  });

  it("preserves an empty unstripped LuaJIT chunk name as empty string", () => {
    const layout = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.1",
        flags: 0,
        source: "",
      }),
    );
    expect(layout.metadata.source).toBe("");
    expect(layout.regions[0]?.metadata.source).toBe("");
    expect(layout.complete).toBe(true);
    expect(layout.limitations).toEqual([]);
  });

  it("includes LuaJIT constant split counts in comparison declarations", () => {
    const left = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.1",
        flags: 0x02,
        prototypes: [
          {
            sizekgc: 2,
            sizekn: 0,
            instructions: [0x0000_004b],
            kgcBytes: [0x00, 0x00],
          },
        ],
      }),
    ).regions[0]!.metadata;
    const right = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.1",
        flags: 0x02,
        prototypes: [
          {
            sizekgc: 1,
            sizekn: 1,
            instructions: [0x0000_004b],
            kgcBytes: [0x00],
            knumBytes: [0x00],
          },
        ],
      }),
    ).regions[0]!.metadata;
    expect(left.constants).toBe(right.constants);
    expect(formatMetadataDeclaration(left)?.facts).toMatchObject({
      luajit: { sizekgc: 2, sizekn: 0 },
    });
    expect(formatMetadataDeclaration(right)?.facts).toMatchObject({
      luajit: { sizekgc: 1, sizekn: 1 },
    });
    expect(formatMetadataDeclaration(left)).not.toEqual(
      formatMetadataDeclaration(right),
    );
    const puc = parseLuaBytecode(
      luaBytecodeChunk({ version: "5.4", main: { instructions: 1 } }),
    ).regions[0]!.metadata;
    expect(formatMetadataDeclaration(puc)?.facts).not.toHaveProperty("luajit");
  });

  it("records an unreadable or overlong chunk name as a limitation", () => {
    const badUtf8 = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.1",
        sourceBytes: [0xff, 0xfe],
      }),
    );
    expect(badUtf8.metadata.source).toBeNull();
    expect(badUtf8.regions[0]?.metadata.source).toBeNull();
    expect(badUtf8.complete).toBe(false);
    expect(badUtf8.limitations).toHaveLength(1);

    const tooLong = parseLuaBytecode(
      luajitBytecodeChunk({
        version: "2.1",
        source: "a".repeat(513),
      }),
    );
    expect(tooLong.metadata.source).toBeNull();
    expect(tooLong.complete).toBe(false);
    expect(tooLong.limitations).toHaveLength(1);
  });

  it("refuses a missing or unsupported LuaJIT version byte", () => {
    expect(refusal(Buffer.from([0x1b, 0x4c, 0x4a])).failure).toMatchObject({
      kind: "truncated",
      format: "lua-bytecode",
      field: "version",
      offset: 3,
      extent: { availableBytes: 3, requiredBytes: 4 },
    });
    expect(
      refusal(Buffer.from([0x1b, 0x4c, 0x4a, 0x03, 0x00])).failure,
    ).toMatchObject({
      kind: "unsupported",
      format: "lua-bytecode",
      field: "version",
      offset: 3,
    });
  });

  it("refuses unknown flag bits in LuaJIT 2.0 and 2.1", () => {
    expect(
      refusal(luajitBytecodeChunk({ version: "2.0", flags: 0x08 })).failure,
    ).toMatchObject({
      kind: "unsupported",
      format: "lua-bytecode",
      field: "luajit.flags",
      offset: 4,
    });
    expect(
      refusal(luajitBytecodeChunk({ version: "2.1", flags: 0x10 })).failure,
    ).toMatchObject({
      kind: "unsupported",
      format: "lua-bytecode",
      field: "luajit.flags",
      offset: 4,
    });
  });

  it("rejects overflowing, overlong, and truncated ULEB128 values", () => {
    expect(
      refusal(Buffer.from([0x1b, 0x4c, 0x4a, 0x02, 0x80])).failure,
    ).toMatchObject({
      kind: "truncated",
      format: "lua-bytecode",
      field: "luajit.flags",
      offset: 5,
    });
    expect(
      refusal(
        Buffer.from([
          0x1b, 0x4c, 0x4a, 0x02, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00,
        ]),
      ).failure,
    ).toMatchObject({
      kind: "malformed",
      format: "lua-bytecode",
      field: "luajit.flags",
      offset: 8,
    });
    expect(
      refusal(
        Buffer.from([0x1b, 0x4c, 0x4a, 0x02, 0x80, 0x80, 0x80, 0x80, 0x10]),
      ).failure,
    ).toMatchObject({
      kind: "malformed",
      format: "lua-bytecode",
      field: "luajit.flags",
      offset: 8,
    });
  });

  it("refuses a truncated LuaJIT prototype, missing sentinel, or empty chunk", () => {
    const valid = luajitBytecodeChunk({
      version: "2.1",
      flags: 0x02,
      prototypes: [{ instructions: [0x0000_004b, 0x0000_004b] }],
    });
    expect(refusal(valid.subarray(0, valid.length - 3)).failure).toMatchObject({
      kind: "truncated",
      format: "lua-bytecode",
      field: "prototype",
    });
    expect(
      refusal(
        luajitBytecodeChunk({
          version: "2.1",
          flags: 0x02,
          omitEndSentinel: true,
        }),
      ).failure,
    ).toMatchObject({
      kind: "truncated",
      format: "lua-bytecode",
      field: "prototype.size",
    });
    expect(
      refusal(
        luajitBytecodeChunk({
          version: "2.1",
          flags: 0x02,
          prototypes: [],
        }),
      ).failure,
    ).toMatchObject({
      kind: "malformed",
      format: "lua-bytecode",
      field: "prototype",
    });
  });

  const returnOnly = [0x0000_004b];
  it.each([
    {
      field: "code",
      bytes: Buffer.from([
        0x1b, 0x4c, 0x4a, 0x02, 0x02, 0x09, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00,
        0x02, 0x00, 0x00, 0x00,
      ]),
    },
    {
      field: "sizedbg",
      prototype: {
        sizedbgOverride: 10,
        dbgBytes: [1],
        firstline: 1,
        numline: 1,
      },
    },
    {
      field: "lastlinedefined",
      prototype: { dbgBytes: [1], firstline: 0xffff_ffff, numline: 1 },
    },
    {
      field: "constants",
      flags: 0x02,
      prototype: { sizekgc: 0xffff_ffff, sizekn: 0xffff_ffff },
    },
    {
      field: "sizedbg",
      prototype: {
        sizekgc: 2,
        sizekn: 1,
        kgcBytes: [0],
        dbgBytes: [1, 2, 3],
        firstline: 1,
        numline: 1,
      },
    },
  ])(
    "refuses a LuaJIT prototype whose length cannot hold its $field %#",
    ({ field, bytes, flags = 0, prototype }) => {
      const input =
        bytes ??
        luajitBytecodeChunk({
          version: "2.1",
          flags,
          ...(flags === 0 ? { source: "@fixture.lua" } : {}),
          prototypes: [{ instructions: returnOnly, ...prototype }],
        });
      expect(refusal(input).failure).toMatchObject({
        kind: "malformed",
        format: "lua-bytecode",
        field,
      });
    },
  );

  it("refuses a LuaJIT chunk past the prototype allowance", () => {
    const overLimit = luajitBytecodeChunk({
      version: "2.1",
      flags: 0x02,
      prototypes: Array.from(
        { length: LUA_BYTECODE_MAX_PROTOTYPES + 1 },
        () => ({
          instructions: [],
        }),
      ),
    });
    expect(refusal(overLimit).failure).toMatchObject({
      kind: "limit",
      format: "lua-bytecode",
      limit: {
        name: LUA_BYTECODE_PROTOTYPE_LIMIT,
        maximum: LUA_BYTECODE_MAX_PROTOTYPES,
        required: LUA_BYTECODE_MAX_PROTOTYPES + 1,
      },
    });
  });
});
