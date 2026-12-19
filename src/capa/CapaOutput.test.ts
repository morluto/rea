import { describe, expect, it } from "vitest";

import { parseCapaResult } from "./CapaOutput.js";

const document = (rules: Record<string, unknown>, meta?: unknown) =>
  JSON.stringify({
    meta: meta ?? { version: "7.4.0", flavor: "static" },
    rules,
  });

const rule = (
  name: string,
  matches: number,
  extra: Record<string, unknown> = {},
) => ({
  meta: { name, namespace: "host-interaction/process", ...extra },
  matches: Array.from({ length: matches }, (_, index) => [
    { type: "absolute", value: 0x1000 + index },
    {},
  ]),
});

describe("parseCapaResult", () => {
  it("lists matched rules with mappings and bounds addresses per rule", () => {
    const parsed = parseCapaResult(
      document({
        create: rule("create process", 5, {
          scopes: { static: "function", dynamic: "call" },
          attack: [
            { id: "T1106", tactic: "Execution", technique: "Native API" },
          ],
          mbc: [
            { id: "C0017", objective: "Process", behavior: "Create Process" },
          ],
        }),
      }),
      2,
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.rules).toEqual([
      {
        name: "create process",
        namespace: "host-interaction/process",
        scopes: { static: "function", dynamic: "call" },
        attack: [
          {
            id: "T1106",
            tactic: "Execution",
            technique: "Native API",
            subtechnique: null,
          },
        ],
        mbc: [
          {
            id: "C0017",
            objective: "Process",
            behavior: "Create Process",
            method: null,
          },
        ],
        match_count: 5,
        match_addresses: [
          { type: "absolute", value: 0x1000 },
          { type: "absolute", value: 0x1001 },
        ],
      },
    ]);
    expect(parsed.value.matchAddresses).toBe(5);
    expect(parsed.value.listedMatchAddresses).toBe(2);
  });

  it("counts library and subscope rules without listing them", () => {
    const parsed = parseCapaResult(
      document({
        loop: rule("contain loop", 1, { lib: true }),
        sub: rule("sub", 1, { is_subscope_rule: true }),
        kept: rule("kept", 1),
      }),
      16,
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.rules.map((entry) => entry.name)).toEqual(["kept"]);
    expect(parsed.value.libraryRules).toBe(2);
  });

  it("returns capa's file-limitation rules separately from capabilities", () => {
    const parsed = parseCapaResult(
      document({
        packer: rule("(internal) packer file limitation", 1, {
          namespace: "internal/limitation/static",
          description: "\nThis sample appears to be packed.\n\nMore detail.\n",
        }),
        dotnet: rule("(internal) .NET file limitation", 1, {
          namespace: "internal/limitation/dynamic",
        }),
        kept: rule("kept", 2),
      }),
      16,
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.rules.map((entry) => entry.name)).toEqual(["kept"]);
    expect(parsed.value.matchAddresses).toBe(2);
    expect(parsed.value.fileLimitations).toEqual([
      {
        rule: "(internal) packer file limitation",
        reason: "This sample appears to be packed.",
      },
      { rule: "(internal) .NET file limitation", reason: null },
    ]);
  });

  it("keeps a capa 6 single scope and tuple addresses, and nulls other shapes", () => {
    const parsed = parseCapaResult(
      document({
        old: {
          meta: { name: "old", scope: "basic block" },
          matches: [
            [{ type: "dn token offset", value: [0x6000001, 4] }, {}],
            [{ type: "no address" }, {}],
          ],
        },
      }),
      16,
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.rules[0]).toMatchObject({
      namespace: null,
      scopes: { static: "basic block", dynamic: null },
      match_addresses: [
        { type: "dn token offset", value: [0x6000001, 4] },
        { type: "no address", value: null },
      ],
    });
  });

  it("reports capa's own run facts", () => {
    const parsed = parseCapaResult(
      document(
        {},
        {
          version: "7.4.0",
          flavor: "static",
          analysis: {
            format: "elf",
            arch: "aarch64",
            os: "linux",
            base_address: { type: "absolute", value: 0 },
          },
        },
      ),
      16,
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.run).toEqual({
      version: "7.4.0",
      flavor: "static",
      format: "elf",
      arch: "aarch64",
      os: "linux",
      base_address: { type: "absolute", value: 0 },
    });
  });

  it("refuses text that is not a capa result document", () => {
    expect(parseCapaResult("not json", 16)).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a JSON document"),
    });
    expect(parseCapaResult(JSON.stringify({ rules: {} }), 16)).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a capa result document"),
    });
  });
});
