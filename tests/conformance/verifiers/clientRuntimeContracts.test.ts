import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { clientCatalogFixture } from "../../../scripts/verify/clients/catalog.mjs";
import { matchingClientRuntimeContracts } from "../../../scripts/verify/clients/runtime-contracts.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const runtime = async (tag: string, version = "1.0.0", extraTool = "extra") => {
  const root = await createTestTempDirectory("rea-client-runtime-contracts-");
  await mkdir(join(root, "dist/contracts"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "rea-agents", version, type: "module" }),
  );
  await writeFile(
    join(root, "dist/contracts/toolFamilies.js"),
    `export const contractsForToolFamilies = (families) => families === undefined
      ? [{name: "analyze_javascript_application"}, {name: ${JSON.stringify(extraTool)}}]
      : [{name: "analyze_javascript_application"}];`,
  );
  await writeFile(
    join(root, "dist/contracts/toolContracts.js"),
    `export const toolContract = () => ({outputSchema: {parse(value) {
      if (value.runtime !== ${JSON.stringify(tag)}) throw new Error("wrong runtime schema");
      return value;
    }}});`,
  );
  return root;
};

it("uses selected schemas even when versions and tool names match", async () => {
  const checkout = await runtime("checkout");
  const selected = await runtime("selected");
  const contracts = await matchingClientRuntimeContracts(selected, checkout);
  const parse = contracts.toolContract("analyze_javascript_application")
    .outputSchema.parse;
  expect(parse({ runtime: "selected" })).toEqual({ runtime: "selected" });
  expect(() => parse({ runtime: "checkout" })).toThrow("wrong runtime schema");

  const full = clientCatalogFixture("call", contracts.contractsForToolFamilies);
  expect(() =>
    full.assertNames(["extra", "analyze_javascript_application"]),
  ).not.toThrow();
  const scoped = clientCatalogFixture(
    "scoped-chat",
    contracts.contractsForToolFamilies,
  );
  expect(() =>
    scoped.assertNames(["analyze_javascript_application"]),
  ).not.toThrow();
  expect(() => scoped.assertNames(["extra"])).toThrow();
});

it("returns contracts for the same-root fast path", async () => {
  const root = await runtime("same-root");
  const contracts = await matchingClientRuntimeContracts(root, root);
  expect(
    contracts.toolContract("tool").outputSchema.parse({ runtime: "same-root" }),
  ).toEqual({ runtime: "same-root" });
});

it("refuses an incompatible package before importing its code", async () => {
  const checkout = await runtime("checkout");
  const selected = await runtime("selected", "2.0.0");
  await writeFile(
    join(selected, "dist/contracts/toolContracts.js"),
    'throw new Error("must not import incompatible runtime");',
  );
  await expect(
    matchingClientRuntimeContracts(selected, checkout),
  ).rejects.toThrow("package version");
});

it("keeps the existing tool-name compatibility requirement", async () => {
  const checkout = await runtime("checkout");
  const selected = await runtime("selected", "1.0.0", "different");
  await expect(
    matchingClientRuntimeContracts(selected, checkout),
  ).rejects.toThrow("tool names");
});
