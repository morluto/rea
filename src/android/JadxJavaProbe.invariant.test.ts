import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { InternalInvariantError } from "../domain/internalInvariant.js";
import { inspectJadxJava } from "./JadxJavaProbe.js";
import { createInspectionResources } from "../../tests/fixtures/inspectionResources.js";

vi.mock("../process/OwnedCommand.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/OwnedCommand.js")>()),
  prepareOwnedCommand: async () => undefined,
  runOwnedCommand: async () => undefined,
}));

it("reports an unobserved completed Java probe as a REA defect, not a Java refusal", async () => {
  const resources = closedAfterTest(createInspectionResources());
  const rejected: unknown = await inspectJadxJava(
    "/selected/java",
    {},
    { resourceOwner: resources.owner },
  ).catch((cause: unknown) => cause);

  expect(rejected).toMatchObject({ _tag: "ProviderAdapterError" });
  expect((rejected as Error).cause).toBeInstanceOf(InternalInvariantError);
});
