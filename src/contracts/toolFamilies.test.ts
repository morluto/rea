import { describe, expect, expectTypeOf, it } from "vitest";

import {
  MCP_TOOL_PACKS,
  toolPackForFamilies,
  toolPackFamilies,
} from "./mcpToolPacks.js";
import { TOOL_FAMILY_DEFINITIONS, toolFamilyId } from "./toolFamilies.js";
import {
  registerToolFamilies,
  TOOL_FAMILY_IDS,
  type ToolFamilyId,
} from "./toolFamilyIds.js";
import { TOOL_CONTRACTS, toolContract } from "./toolContracts.js";
import type {
  officialOutputSchemas,
  enhancedOutputSchemas,
  nativeOutputSchemas,
  artifactOutputSchemas,
} from "./toolOutputSchemaGroups.js";
import type { managedOutputSchemas } from "./managed/managedToolContracts.js";
import type { managedWorkflowOutputSchemas } from "./managed/managedWorkflowToolContracts.js";

expectTypeOf(
  toolContract("inspect_native_instruction").outputSchema,
).toEqualTypeOf<typeof officialOutputSchemas.inspect_native_instruction>();
expectTypeOf(toolContract("analyze_function").outputSchema).toEqualTypeOf<
  typeof enhancedOutputSchemas.analyze_function
>();
expectTypeOf(toolContract("inspect_macho").outputSchema).toEqualTypeOf<
  typeof nativeOutputSchemas.inspect_macho
>();
expectTypeOf(toolContract("inspect_artifact").outputSchema).toEqualTypeOf<
  typeof artifactOutputSchemas.inspect_artifact
>();
expectTypeOf(
  toolContract("inspect_managed_artifact").outputSchema,
).toEqualTypeOf<typeof managedOutputSchemas.inspect_managed_artifact>();
expectTypeOf(
  toolContract("compare_managed_members").outputSchema,
).toEqualTypeOf<typeof managedWorkflowOutputSchemas.compare_managed_members>();

describe("tool families", () => {
  it("keeps complete session workflows and an accurate recovery pack for every family", () => {
    expect(toolPackFamilies("all")).toBe(TOOL_FAMILY_IDS.join(","));
    expect(new Set(MCP_TOOL_PACKS.map(({ id }) => id)).size).toBe(
      MCP_TOOL_PACKS.length,
    );
    for (const { families } of MCP_TOOL_PACKS) {
      expect(families).toContain("session");
      expect(new Set(families).size).toBe(families.length);
    }
    expect(toolPackForFamilies(["session"])).toBeUndefined();
    expect(toolPackForFamilies(["browser", "session"])).toBe("web");
    for (const family of TOOL_FAMILY_IDS) {
      for (const selected of TOOL_FAMILY_IDS) {
        if (selected === family) continue;
        const pack = toolPackForFamilies([selected, family]);
        if (pack === undefined) continue;
        expect(pack).not.toBe("all");
        expect(toolPackFamilies(pack).split(",")).toEqual(
          expect.arrayContaining([selected, family]),
        );
      }
    }
  });

  it.each(MCP_TOOL_PACKS.filter(({ id }) => id !== "all"))(
    "recovers the $id pack with each member first or last",
    ({ id, families }) => {
      for (const family of families) {
        const rest = families.filter((member) => member !== family);
        expect(toolPackForFamilies([family, ...rest])).toBe(id);
        expect(toolPackForFamilies([...rest, family])).toBe(id);
      }
    },
  );

  it("declares exactly one definition per published id", () => {
    expect(TOOL_FAMILY_DEFINITIONS.map(({ id }) => id)).toEqual([
      ...TOOL_FAMILY_IDS,
    ]);
  });

  it("runs registrars in published id order", () => {
    const seen: string[] = [];
    const registrars = Object.fromEntries(
      TOOL_FAMILY_IDS.toReversed().map((id) => [
        id,
        (): void => {
          seen.push(id);
        },
      ]),
    ) as unknown as { readonly [Id in ToolFamilyId]: () => void };
    registerToolFamilies(registrars);
    expect(seen).toEqual([...TOOL_FAMILY_IDS]);
  });

  it("covers every contract exactly once", () => {
    const names: string[] = [];
    for (const { id, contracts } of TOOL_FAMILY_DEFINITIONS)
      for (const { name } of contracts) {
        expect(toolFamilyId(name), name).toBe(id);
        names.push(name);
      }
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual(TOOL_CONTRACTS.map(({ name }) => name).sort());
    for (const name of ["inspect_tizen_package", "inspect_webos_package"])
      expect(toolFamilyId(name)).toBe("artifact");
    for (const name of [
      "export_web_scripts",
      "trace_web_module_imports",
      "trace_web_source_location",
    ] as const)
      expect(toolFamilyId(name)).toBe("application");
    expect(toolFamilyId("not_a_tool")).toBeUndefined();
  });
});
