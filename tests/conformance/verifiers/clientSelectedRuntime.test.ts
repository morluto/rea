import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { expect, it } from "vitest";

import { clientCatalogFixture } from "../../../scripts/verify/clients/catalog.mjs";
import { assertClientJavaScriptFixtureEvidence } from "../../../scripts/verify/clients/javascript-fixture.mjs";
import { importSelectedRuntime } from "../../../scripts/verify/clients/selected-runtime.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

// Verifiers that launch REA_VERIFY_RUNTIME_ROOT. Each keeps its own admission
// and compatibility checks; only the contracts they compare against move.
const RUNTIME_SELECTING_VERIFIERS = [
  "claude",
  "commandcode",
  "copilot",
  "deepseek",
  "gemini",
  "grok",
  "native-agent",
  "omp",
  "qwen",
] as const;

// The fixture runtime stands in for an installed package's contract modules.
type SelectedRuntime = {
  readonly toolContract: NonNullable<
    Parameters<typeof assertClientJavaScriptFixtureEvidence>[2]
  >;
  readonly contractsForToolFamilies: NonNullable<
    Parameters<typeof clientCatalogFixture>[1]
  >;
};

/** A runtime whose tool names match the checkout but whose schema differs. */
const runtime = async (tag: string) => {
  const root = await createTestTempDirectory("rea-client-selected-runtime-");
  await mkdir(join(root, "dist/contracts"), { recursive: true });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(
    join(root, "dist/contracts/toolContracts.js"),
    `export const toolContract = () => ({ outputSchema: { parse(value) {
      if (value?.runtime !== ${JSON.stringify(tag)})
        throw new Error("refused by the ${tag} runtime schema");
      return value;
    } } });`,
  );
  await writeFile(
    join(root, "dist/contracts/toolFamilies.js"),
    `export const contractsForToolFamilies = () =>
      [{ name: "analyze_javascript_application" }, { name: "binary_session" }];`,
  );
  return root;
};

const load = async (root: string) => {
  const [{ toolContract }, { contractsForToolFamilies }] = await Promise.all([
    importSelectedRuntime<SelectedRuntime>(root, "contracts/toolContracts.js", [
      "toolContract",
    ]),
    importSelectedRuntime<SelectedRuntime>(root, "contracts/toolFamilies.js", [
      "contractsForToolFamilies",
    ]),
  ]);
  return { toolContract, contractsForToolFamilies };
};

it("validates Evidence against the selected runtime's schema when tool names match", async () => {
  const checkout = await load(await runtime("checkout"));
  const selected = await load(await runtime("selected"));
  const target = await createTestTempDirectory("rea-client-selected-target-");

  await expect(
    assertClientJavaScriptFixtureEvidence(
      { runtime: "checkout" },
      target,
      selected.toolContract,
    ),
  ).rejects.toThrow("refused by the selected runtime schema");
  // The selected schema admits its own shape; the fixture checks then run.
  await expect(
    assertClientJavaScriptFixtureEvidence(
      { runtime: "selected", normalized_result: {} },
      target,
      selected.toolContract,
    ),
  ).rejects.toThrow("full application graph");
  await expect(
    assertClientJavaScriptFixtureEvidence(
      { runtime: "selected" },
      target,
      checkout.toolContract,
    ),
  ).rejects.toThrow("refused by the checkout runtime schema");
});

it("expects the catalog the selected runtime declares", async () => {
  const selected = await load(await runtime("selected"));
  const fixture = clientCatalogFixture(
    "call",
    selected.contractsForToolFamilies,
  );
  expect(() =>
    fixture.assertNames(["analyze_javascript_application", "binary_session"]),
  ).not.toThrow();
  expect(() => fixture.assertNames(["analyze_javascript_application"])).toThrow(
    "exactly the configured REA catalog",
  );
});

it("names the runtime and module when a selected runtime lacks a contract export", async () => {
  const root = await runtime("selected");
  await expect(
    importSelectedRuntime(root, "contracts/toolContracts.js", [
      "TOOL_CONTRACTS",
    ]),
  ).rejects.toThrow(
    `Selected REA runtime ${root} has no TOOL_CONTRACTS export in dist/contracts/toolContracts.js`,
  );
});

const children = (node: Node): Node[] =>
  Object.values(node).flatMap((value: unknown) =>
    (Array.isArray(value) ? value : [value]).filter(
      (item): item is Node =>
        item !== null &&
        typeof item === "object" &&
        typeof (item as { type?: unknown }).type === "string",
    ),
  );

const walk = (node: Node, visit: (node: Node) => void): void => {
  visit(node);
  for (const child of children(node)) walk(child, visit);
};

it.each(RUNTIME_SELECTING_VERIFIERS)(
  "%s verifier compares the selected runtime with that runtime's contracts",
  async (client) => {
    const source = await readFile(
      join("scripts", `verify-${client}-client.mjs`),
      "utf8",
    );
    const imports: string[] = [];
    const runtimeRoots: string[] = [];
    const helperArguments = new Map<string, number[]>();
    walk(parse(source, { sourceType: "module" }).program, (node) => {
      if (node.type === "ImportDeclaration") imports.push(node.source.value);
      if (node.type !== "CallExpression" || node.callee.type !== "Identifier")
        return;
      const name = node.callee.name;
      if (name === "importSelectedRuntime") {
        const [root] = node.arguments;
        runtimeRoots.push(root?.type === "Identifier" ? root.name : "");
      }
      helperArguments.set(name, [
        ...(helperArguments.get(name) ?? []),
        node.arguments.length,
      ]);
    });

    expect(
      imports.filter((path) =>
        /(^|\/|#)dist\/(contracts|config)\//u.test(path),
      ),
      "contracts must come from the selected runtime, not this checkout",
    ).toEqual([]);
    expect(runtimeRoots.length).toBeGreaterThan(0);
    expect(new Set(runtimeRoots)).toEqual(new Set(["runtimeRoot"]));
    const evidenceChecks =
      helperArguments.get("assertClientJavaScriptFixtureEvidence") ?? [];
    expect(evidenceChecks.length).toBeGreaterThan(0);
    expect(evidenceChecks.every((count) => count === 3)).toBe(true);
    for (const count of helperArguments.get("clientCatalogFixture") ?? [])
      expect(count).toBe(2);
  },
);
