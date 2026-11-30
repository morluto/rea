import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { CUTTER_TOOL_CONTRACTS } from "../../contracts/cutterToolContracts.js";
import { GDB_TOOL_CONTRACTS } from "../../contracts/gdbToolContracts.js";
import { REVERSE_ENGINEERING_TOOL_CONTRACTS } from "../../contracts/reverseEngineeringToolContracts.js";
import { RIZIN_DEBUG_TOOL_CONTRACTS } from "../../contracts/rizinDebugToolContracts.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../domain/analysisErrorProjectionSchema.js";
import { ok } from "../../domain/result.js";
import {
  bundleResourceExternalMutationConflict,
  bundleResourceLaneConflict,
  ghidraExternalMutationConflict,
} from "../../domain/sessionStateConflict.js";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import {
  createBinarySessionTargets,
  createCacheProvider,
  createTestBinarySession,
} from "../../../tests/fixtures/binarySession.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { buildCapabilityInventory } from "../CapabilityInventory.js";
import { InvestigationRecords } from "../investigation/InvestigationRecords.js";
import { AnalysisProviderRegistry } from "./AnalysisProviderRegistry.js";
import { BinarySession } from "./BinarySession.js";
import { SessionProviderRouter } from "./SessionProviderRouter.js";

const EXTERNAL_MUTATION_TOOLS = [
  "execute_rizin_command",
  "cutter_command",
  "gdb_console",
  "close_gdb_session",
  "start_rizin_debug_session",
  "rizin_debug_command",
  "close_rizin_debug_session",
] as const;

const LANE_TOOLS = [
  "list_architectures",
  "inspect_macho",
  "inspect_signature",
  "demangle_swift",
  "observe_native_calls",
] as const;

const policy = { processCaptureEnabled: false };

const inventoryEntry = async (session: BinarySession, name: string) => {
  const found = buildCapabilityInventory(await session.status(), policy).find(
    (tool) => tool.name === name,
  );
  if (found === undefined) throw new Error(`missing capability ${name}`);
  return found;
};

const openResourceSession = async (): Promise<BinarySession> => {
  const rootPath = await createTestTempDirectory("rea-session-state-");
  await writeFile(
    join(rootPath, "Info.plist"),
    '<?xml version="1.0"?><plist><dict/></plist>',
  );
  const identity: ProviderIdentity = {
    id: "bundle-resource-fixture",
    name: "Bundle resource fixture",
    version: "1",
  };
  const client: AnalysisClient = {
    execute: async (operation) => {
      if (operation === "health")
        return { ok: true, value: createAnalysisExecution(null, identity) };
      return {
        ok: true,
        value: createAnalysisExecution({ operation }, identity),
      };
    },
    close: async () => ({ ok: true, value: null }),
  };
  const session = new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
    new InvestigationRecords(),
    {
      createClient: () => ({ client, capabilities: [] }),
    },
  );
  const opened = await session.openBundleResources(rootPath);
  if (!opened.ok) throw opened.error;
  return session;
};

const refused = async (
  session: BinarySession,
  operation: (typeof LANE_TOOLS)[number],
) => {
  const result = await session.execute(operation, {});
  if (result.ok) throw new Error(`${operation} was admitted`);
  const projected = projectAnalysisError(result.error);
  expect(analysisErrorProjectionSchema.parse(projected)).toEqual(projected);
  return projected;
};

it("refuses an active-target call during a bundle-resource session with the discovery remediation", async () => {
  const session = await openResourceSession();
  const conflict = bundleResourceLaneConflict();
  try {
    for (const operation of LANE_TOOLS) {
      const projected = await refused(session, operation);
      expect(projected).toMatchObject({
        code: "session_state_conflict",
        category: "unavailable",
        retryable: false,
        message: conflict.message,
        remediation: { action: conflict.remediation },
        details: {
          operation,
          lane: "bundle-resources",
          reason: conflict.reason,
          related_operations: [...conflict.operations],
        },
      });
      expect(await inventoryEntry(session, operation)).toMatchObject({
        available: false,
        reason: "target_unsupported",
        remediation: projected.remediation.action,
      });
    }
    expect(await inventoryEntry(session, "inspect_plist")).toMatchObject({
      available: true,
    });
  } finally {
    expect((await session.close()).ok).toBe(true);
  }
});

it("admits external mutation with no session and refuses it while bundle resources are open", async () => {
  const idle = new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
  );
  const ran = await idle.withAdmittedExternalMutation(
    "/tmp/ls",
    undefined,
    async () => ok("admitted"),
    (_value, error) => error,
    "execute_rizin_command",
  );
  expect(ran).toEqual({ ok: true, value: { ok: true, value: "admitted" } });
  expect(await inventoryEntry(idle, "execute_rizin_command")).toMatchObject({
    available: true,
  });

  const session = await openResourceSession();
  const conflict = bundleResourceExternalMutationConflict();
  try {
    const blocked = await session.withAdmittedExternalMutation(
      "/tmp/ls",
      undefined,
      async () => ok("admitted"),
      (_value, error) => error,
      "execute_rizin_command",
    );
    if (blocked.ok) throw new Error("external mutation was admitted");
    const projected = projectAnalysisError(blocked.error);
    expect(projected).toMatchObject({
      code: "session_state_conflict",
      message: conflict.message,
      remediation: { action: conflict.remediation },
      details: {
        lane: "bundle-resources",
        reason: conflict.reason,
        related_operations: [...conflict.operations],
      },
    });
    for (const name of EXTERNAL_MUTATION_TOOLS)
      expect(await inventoryEntry(session, name)).toMatchObject({
        available: false,
        remediation: conflict.remediation,
      });
  } finally {
    expect((await session.close()).ok).toBe(true);
  }
});

it("refuses external mutation of an active Ghidra session with the discovery remediation", async () => {
  const [target] = await createBinarySessionTargets();
  const base = createCacheProvider([]);
  const identity = { id: "ghidra", name: "Ghidra", version: "fixture" };
  const session = createTestBinarySession({
    ...base,
    identity: () => identity,
    resolveAnalysisProfile: async () =>
      ok({
        profile: createAnalysisProfile(identity, { fixture: true }),
      }),
    capabilities: () =>
      base.capabilities().map((capability) => ({
        ...capability,
        provider: identity,
      })),
  });
  expect((await session.open(target)).ok).toBe(true);
  const conflict = ghidraExternalMutationConflict();
  try {
    const blocked = await session.withAdmittedExternalMutation(
      target,
      undefined,
      async () => ok("admitted"),
      (_value, error) => error,
      "gdb_console",
    );
    if (blocked.ok) throw new Error("external mutation was admitted");
    const projected = projectAnalysisError(blocked.error);
    expect(projected).toMatchObject({
      code: "session_state_conflict",
      message: conflict.message,
      remediation: { action: conflict.remediation },
      details: {
        lane: "ghidra",
        reason: conflict.reason,
        related_operations: [...conflict.operations],
      },
    });
    for (const name of EXTERNAL_MUTATION_TOOLS)
      expect(await inventoryEntry(session, name)).toMatchObject({
        available: false,
        remediation: projected.remediation.action,
      });
  } finally {
    expect((await session.close()).ok).toBe(true);
  }
});

it("names close_binary in the debugger and Cutter descriptions", () => {
  const descriptions = [
    ...REVERSE_ENGINEERING_TOOL_CONTRACTS,
    ...CUTTER_TOOL_CONTRACTS,
    ...GDB_TOOL_CONTRACTS,
    ...RIZIN_DEBUG_TOOL_CONTRACTS,
  ]
    .filter(
      (contract) =>
        "externalMutation" in contract && contract.externalMutation === true,
    )
    .map((contract) => contract.description);
  expect(descriptions).toHaveLength(EXTERNAL_MUTATION_TOOLS.length);
  for (const description of descriptions) {
    expect(description).toContain("close_binary");
    expect(description).not.toMatch(/close(?: an)? active Ghidra/iu);
    expect(description).not.toContain("close Ghidra explicitly");
  }
});
