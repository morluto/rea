import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";

import { TOOL_CONTRACTS } from "../../contracts/toolContracts.js";
import { analysisErrorRemediationAction } from "../../domain/analysisErrorPresentation.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ok } from "../../domain/result.js";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisOperation,
} from "../../ports/AnalysisProvider.js";
import { buildCapabilityInventory } from "../CapabilityInventory.js";
import { InvestigationRecords } from "../investigation/InvestigationRecords.js";
import { AnalysisProviderRegistry } from "./AnalysisProviderRegistry.js";
import { BinarySession } from "./BinarySession.js";
import { SessionProviderRouter } from "./SessionProviderRouter.js";

const identity = {
  id: "bundle-resource-fixture",
  name: "Fixture",
  version: "1",
};

const resourceClient: AnalysisClient = {
  execute: async (operation) =>
    ok(createAnalysisExecution({ operation, target_sha256: null }, identity)),
  close: async () => ok(null),
};

const createSession = () =>
  new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
    new InvestigationRecords(),
    { createClient: () => ({ client: resourceClient, capabilities: [] }) },
  );

const openResources = async (session: BinarySession): Promise<void> => {
  const root = await createTestTempDirectory("rea-session-admission-");
  await writeFile(join(root, "Info.plist"), "<plist><dict/></plist>");
  const opened = await session.openBundleResources(root);
  if (!opened.ok) throw opened.error;
};

const activeTargetTools = TOOL_CONTRACTS.filter(
  (contract) =>
    "availability" in contract && contract.availability === "active-target",
).map(({ name }) => name);

/**
 * Each active-target tool's call-time refusal carries the remediation that
 * binary_session advertises for it, in every session lane.
 */
describe("session admission parity", () => {
  it.each([
    ["no target", async () => {}],
    ["a resource-only session", openResources],
  ] as const)(
    "refuses each active-target tool with its advertised remediation in %s",
    async (_lane, prepare) => {
      const session = createSession();
      try {
        await prepare(session);
        const inventory = new Map(
          buildCapabilityInventory(await session.status(), {
            processCaptureEnabled: false,
          }).map((tool) => [tool.name, tool]),
        );
        for (const name of activeTargetTools) {
          const advertised = inventory.get(name);
          const called = await session.execute(name as AnalysisOperation, {});
          if (advertised?.available === true) {
            expect(called.ok, name).toBe(true);
            continue;
          }
          if (called.ok) throw new Error(`${name} was admitted`);
          expect(advertised, name).toMatchObject({
            reason: expect.stringMatching(/^target_(required|unsupported)$/u),
          });
          expect(analysisErrorRemediationAction(called.error), name).toBe(
            advertised?.remediation,
          );
        }
      } finally {
        await session.close();
      }
    },
  );

  it("refuses an external mutation beside a resource-only session and names close_binary", async () => {
    const session = createSession();
    try {
      await openResources(session);
      const mutate = vi.fn(async () => ok("mutated"));
      const admitted = await session.withAdmittedExternalMutation(
        undefined,
        undefined,
        mutate,
        (_value, error) => error,
      );
      if (admitted.ok) throw new Error("external mutation was admitted");
      expect(mutate).not.toHaveBeenCalled();
      expect(projectAnalysisError(admitted.error)).toMatchObject({
        code: "capability_unavailable",
        remediation: {
          action: expect.stringContaining("Call close_binary"),
        },
      });
    } finally {
      await session.close();
    }
  });
});
