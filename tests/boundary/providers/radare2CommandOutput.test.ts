import { describe, expect, it } from "vitest";

import { projectRadare2JsonOutput } from "../../../src/radare2/radare2CommandOutput.js";

describe("projectRadare2JsonOutput", () => {
  it("projects valid JSON objects", () => {
    expect(projectRadare2JsonOutput('{"functions":[{"name":"main"}]}')).toEqual(
      { parsed: { functions: [{ name: "main" }] } },
    );
  });

  it("projects arrays and bare scalars", () => {
    expect(projectRadare2JsonOutput("[1,2,3]")).toEqual({
      parsed: [1, 2, 3],
    });
    expect(projectRadare2JsonOutput("42\n")).toEqual({ parsed: 42 });
  });

  it("returns undefined for invalid JSON, prose, and empty output", () => {
    expect(projectRadare2JsonOutput("not json")).toBeUndefined();
    expect(projectRadare2JsonOutput("{unterminated")).toBeUndefined();
    expect(projectRadare2JsonOutput("")).toBeUndefined();
    expect(projectRadare2JsonOutput("   \n  ")).toBeUndefined();
  });
});

describe("projectRadare2Summary", () => {
  it("reduces aflj entries to name, addr, and size", async () => {
    const { projectRadare2Summary } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    const parsed = [
      {
        name: "main",
        addr: 4294984340,
        size: 16,
        signature: "int main(int argc, char **argv)",
        nbbs: 12,
      },
    ];
    expect(projectRadare2Summary("aflj", parsed)).toEqual([
      { name: "main", addr: 4294984340, size: 16 },
    ]);
  });

  it("reduces producer-shaped izzj entries to string, vaddr, paddr, and length", async () => {
    const { projectRadare2Summary } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    expect(
      projectRadare2Summary("izzj", [
        {
          vaddr: 4294984340,
          paddr: 12288,
          string: "/lib/ld.so",
          length: 10,
          section: ".rodata",
          type: "ascii",
          ordinal: 1,
          size: 11,
        },
      ]),
    ).toEqual([
      { string: "/lib/ld.so", vaddr: 4294984340, paddr: 12288, length: 10 },
    ]);
  });

  it("returns undefined for other commands and non-array output", async () => {
    const { projectRadare2Summary } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    expect(projectRadare2Summary("pdg @ main", { code: 1 })).toBeUndefined();
    expect(projectRadare2Summary("aflj", { not: "array" })).toBeUndefined();
  });

  it.each([
    [
      "iij",
      { name: "printf", ordinal: 1, bind: "GLOBAL", type: "FUNC", plt: 0x1000 },
      { name: "printf", ordinal: 1, bind: "GLOBAL", type: "FUNC" },
    ],
    [
      "iEj",
      {
        name: "main",
        vaddr: 0x2000,
        bind: "GLOBAL",
        type: "FUNC",
        paddr: 0x100,
      },
      { name: "main", vaddr: 0x2000, bind: "GLOBAL", type: "FUNC" },
    ],
    [
      "iSj",
      {
        name: ".text",
        size: 4096,
        vsize: 4096,
        vaddr: 0x1000,
        paddr: 0x100,
        perm: "-r-x",
        flags: 0,
      },
      { name: ".text", size: 4096, vaddr: 0x1000, paddr: 0x100, perm: "-r-x" },
    ],
    [
      "iSSj",
      {
        name: "LOAD0",
        size: 8192,
        vaddr: 0x1000,
        paddr: 0x0,
        perm: "-r--",
        flags: 0,
      },
      { name: "LOAD0", size: 8192, vaddr: 0x1000, paddr: 0x0, perm: "-r--" },
    ],
    [
      "irj",
      {
        type: "SET_64",
        ntype: 0,
        vaddr: 0x3000,
        paddr: 0x200,
        is_ifunc: false,
      },
      { type: "SET_64", vaddr: 0x3000, paddr: 0x200 },
    ],
    [
      "isj",
      {
        name: "sym.main",
        vaddr: 0x2000,
        paddr: 0x100,
        size: 64,
        bind: "GLOBAL",
        type: "FUNC",
        ordinal: 2,
      },
      {
        name: "sym.main",
        vaddr: 0x2000,
        paddr: 0x100,
        size: 64,
        bind: "GLOBAL",
        type: "FUNC",
      },
    ],
    [
      "axtj",
      {
        from: 0x2100,
        type: "CALL",
        opcode: "bl sym.main",
        fcn_name: "entry0",
        extra: true,
      },
      { from: 0x2100, type: "CALL", opcode: "bl sym.main", fcn_name: "entry0" },
    ],
    [
      "afij",
      {
        name: "main",
        addr: 0x2000,
        size: 64,
        nbbs: 4,
        ninstrs: 16,
        signature: "int main(void)",
      },
      {
        name: "main",
        addr: 0x2000,
        size: 64,
        nbbs: 4,
        ninstrs: 16,
        signature: "int main(void)",
      },
    ],
  ])(
    "reduces %s entries to its summary fields",
    async (command, entry, expected) => {
      const { projectRadare2Summary } =
        await import("../../../src/radare2/radare2CommandOutput.js");
      expect(projectRadare2Summary(command, [entry])).toEqual([expected]);
    },
  );

  it("reduces rows to their summary fields and drops the rest", async () => {
    const { projectRadare2Summary } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    expect(
      projectRadare2Summary("aflj", [
        { name: "main", addr: 0x1000, size: 64, extra: 1 },
      ]),
    ).toEqual([{ name: "main", addr: 0x1000, size: 64 }]);
    expect(
      projectRadare2Summary("afij", [{ name: "main", addr: 0x1000, size: 64 }]),
    ).toEqual([{ name: "main", addr: 0x1000, size: 64 }]);
    expect(
      projectRadare2Summary("axffj", [
        {
          type: "CALL",
          at: 0x8e4,
          ref: 0x858,
          name: "add_points",
          extra: 1,
        },
      ]),
    ).toEqual([{ type: "CALL", at: 0x8e4, ref: 0x858, name: "add_points" }]);
  });

  it("summarizes afvj's grouped output, keeping each variable's frame offset", async () => {
    const { projectRadare2DeliveryViews, projectRadare2Summary } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    const grouped = {
      reg: [{ name: "seed", kind: "reg", type: "int", ref: "x0" }],
      sp: [
        {
          name: "var_10h",
          kind: "var",
          type: "int64_t",
          ref: { base: "sp", offset: 16 },
        },
      ],
      bp: [
        {
          name: "var_4h",
          kind: "var",
          type: "int32_t",
          ref: { base: "x29", offset: -4 },
        },
      ],
    };
    expect(projectRadare2Summary("afvj", grouped)).toEqual([
      { name: "seed", kind: "reg", type: "int", ref: "x0" },
      {
        name: "var_10h",
        kind: "var",
        type: "int64_t",
        ref: { base: "sp", offset: 16 },
      },
      {
        name: "var_4h",
        kind: "var",
        type: "int32_t",
        ref: { base: "x29", offset: -4 },
      },
    ]);
    expect(
      projectRadare2Summary("afvj", { reg: [], sp: [{ name: "a" }] }),
    ).toEqual([{ name: "a" }]);
    const views = projectRadare2DeliveryViews(
      "afvj",
      JSON.stringify({ reg: [], sp: grouped.sp, bp: [] }),
    );
    expect(views.summary).toEqual([
      {
        name: "var_10h",
        kind: "var",
        type: "int64_t",
        ref: { base: "sp", offset: 16 },
      },
    ]);
  });
});

describe("projectRadare2DeliveryViews", () => {
  it("degrades to raw output when parsed JSON holds non-finite numbers", async () => {
    const { projectRadare2DeliveryViews } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    expect(projectRadare2DeliveryViews("aflj", "1e400")).toEqual({});
    expect(
      projectRadare2DeliveryViews("aflj", '[{"name":"main","addr":1e400}]'),
    ).toEqual({});
    expect(
      projectRadare2DeliveryViews(
        "aflj",
        '[{"name":"main","addr":9007199254740993}]',
      ),
    ).toEqual({});
    expect(
      projectRadare2DeliveryViews(
        "aflj",
        '[{"name":"main","addr":9.007199254740993e15}]',
      ),
    ).toEqual({});
    expect(
      projectRadare2DeliveryViews("aflj", '[{"name":"main","size":1.0}]'),
    ).toEqual({
      parsed: [{ name: "main", size: 1 }],
      summary: [{ name: "main", size: 1 }],
    });
    expect(
      projectRadare2DeliveryViews("aflj", '[{"name":"main","addr":1e3}]'),
    ).toEqual({
      parsed: [{ name: "main", addr: 1000 }],
      summary: [{ name: "main", addr: 1000 }],
    });
  });

  it("degrades to raw output at the Evidence depth limit", async () => {
    const { projectRadare2DeliveryViews } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    const nest = (levels: number): unknown => {
      let value: unknown = 1;
      for (let index = 0; index < levels; index += 1) value = [value];
      return value;
    };
    expect(
      Object.hasOwn(
        projectRadare2DeliveryViews("ij", JSON.stringify(nest(999))),
        "parsed",
      ),
    ).toBe(true);
    expect(
      projectRadare2DeliveryViews("ij", JSON.stringify(nest(1000))),
    ).toEqual({});
  });

  it("keeps views for finite JSON values", async () => {
    const { projectRadare2DeliveryViews } =
      await import("../../../src/radare2/radare2CommandOutput.js");
    expect(projectRadare2DeliveryViews("aflj", '[{"name":"main"}]')).toEqual({
      parsed: [{ name: "main" }],
      summary: [{ name: "main" }],
    });
  });
});
