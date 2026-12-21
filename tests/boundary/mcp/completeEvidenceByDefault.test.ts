import { expect, it } from "vitest";

import { toolContractEntry } from "../../../src/contracts/toolContracts.js";
import { AGENT_BUDGET_OPERATIONS } from "../../../src/domain/analysisView/retainedViewOperations.js";
import { completeEvidenceArguments } from "../../support/completeEvidenceByDefault.js";
import { completeEvidenceCliArguments } from "../../support/cli/completeEvidenceCliArguments.js";

it("requests complete Evidence only for budgeted tools that select neither detail nor view", () => {
  for (const name of AGENT_BUDGET_OPERATIONS) {
    expect(
      toolContractEntry(name),
      `completeEvidenceByDefault cannot resolve a tool contract for budgeted operation "${name}".`,
    ).toBeDefined();
    expect(completeEvidenceArguments(name, undefined)).toEqual({
      detail: "complete",
    });
  }
  expect(
    completeEvidenceArguments("inspect_managed_members", { path: "/a" }),
  ).toEqual({
    path: "/a",
    detail: "complete",
  });
  expect(completeEvidenceArguments("inspect_artifact", undefined)).toEqual({
    detail: "complete",
  });
  for (const selected of [
    { path: "/a", detail: "summary" },
    { path: "/a", detail: "complete" },
    { path: "/a", view: { kind: "summary" } },
  ])
    expect(completeEvidenceArguments("inspect_managed_members", selected)).toBe(
      selected,
    );
  const desktop = { path: "/apps/game" };
  expect(
    completeEvidenceArguments("inspect_desktop_application", desktop),
  ).toBe(desktop);
  const forwarded = { x: 1 };
  expect(completeEvidenceArguments("computer_click", forwarded)).toBe(
    forwarded,
  );
});

it("adds --detail complete to budgeted CLI commands under the same rule", async () => {
  expect(
    await completeEvidenceCliArguments([
      "inspect-byte-entropy",
      "/f",
      "--json",
    ]),
  ).toEqual(["inspect-byte-entropy", "--detail", "complete", "/f", "--json"]);
  for (const argv of [
    ["inspect-byte-entropy", "/f", "--detail", "summary", "--json"],
    ["inspect-byte-entropy", "/f", "--detail=summary"],
    ["inspect-rust-binary", "/f", "--view", "{}"],
    ["inspect-binary-layout", "/f", "--json"],
    ["doctor"],
  ])
    expect(await completeEvidenceCliArguments(argv)).toBe(argv);
});
