import { describe, expect, it, onTestFinished } from "vitest";

import {
  availableFixtureProvider,
  noProviderEffects,
  observed,
  supportedFixtureTarget,
} from "../../../tests/fixtures/analysisExecution.js";
import { createBinarySessionTargets } from "../../../tests/fixtures/binarySession.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ok } from "../../domain/result.js";
import type {
  AnalysisProviderCandidate,
  CapabilityDescriptor,
  ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import type { NativeLoadSelection } from "../../domain/rawBinary.js";
import { BinarySession } from "./BinarySession.js";
import { AnalysisProviderRegistry } from "./AnalysisProviderRegistry.js";
import { SessionProviderRouter } from "./SessionProviderRouter.js";

const deepProvider = (
  id: string,
  declared: readonly {
    readonly operation: "search_bytes" | "list_procedures";
    readonly available: boolean;
  }[],
): AnalysisProviderCandidate => {
  const identity = {
    id,
    name: `${id} provider`,
    version: "1",
  } as const satisfies ProviderIdentity;
  const capabilities = (): readonly CapabilityDescriptor[] =>
    declared.map(({ operation, available }) => ({
      provider: identity,
      operation,
      ...(available
        ? ({ available: true, reason: null } as const)
        : ({
            available: false,
            reason: `${operation} is not verified for ${id}`,
          } as const)),
      cachePolicy: "live",
      effects: noProviderEffects(),
      limitations: [],
    }));
  return {
    identity: () => identity,
    capabilities,
    inspectAvailability: availableFixtureProvider,
    inspectTargetSupport: supportedFixtureTarget,
    resolveAnalysisProfile: () =>
      Promise.resolve(
        ok({ profile: createAnalysisProfile(identity, { provider: id }) }),
      ),
    createClient: () => ({
      execute: (operation) => Promise.resolve(observed(operation)),
      close: () => Promise.resolve(ok(null)),
    }),
  };
};

const openWithSibling = async (
  selected: AnalysisProviderCandidate,
  sibling: AnalysisProviderCandidate,
  loadSelection?: NativeLoadSelection,
): Promise<BinarySession> => {
  const session = new BinarySession(
    SessionProviderRouter.selectable(
      new AnalysisProviderRegistry([selected, sibling]),
      [],
    ),
  );
  const [target] = await createBinarySessionTargets();
  onTestFinished(async () => {
    expect(await session.close()).toEqual({ ok: true, value: null });
  });
  const opened = await session.open(target, {
    providerId: selected.identity().id,
    ...(loadSelection === undefined ? {} : { loadSelection }),
  });
  expect(opened.ok).toBe(true);
  return session;
};

const refusal = async (session: BinarySession) => {
  const result = await session.execute("search_bytes", {
    pattern: "48 89 5C 24",
  });
  if (result.ok) throw new Error("search_bytes unexpectedly succeeded");
  return projectAnalysisError(result.error);
};

describe("capability refusal names a configured provider that offers it", () => {
  it.each([false, true])(
    "names the available sibling when the selected operation is omitted: %s",
    async (omitted) => {
      const selected = deepProvider("hopper", [
        ...(omitted
          ? []
          : [{ operation: "search_bytes" as const, available: false }]),
        { operation: "list_procedures", available: true },
      ]);
      const sibling = deepProvider("ghidra", [
        { operation: "search_bytes", available: true },
        { operation: "list_procedures", available: true },
      ]);
      const session = await openWithSibling(selected, sibling);
      const failure = await refusal(session);
      expect(failure).toMatchObject({
        code: "capability_unavailable",
        details: { provider_id: "hopper", operation: "search_bytes" },
      });
      const action = failure.remediation.action;
      const path = JSON.stringify(session.activeTarget()?.path);
      expect(action).toContain(path);
      expect(action.replace(path, "")).not.toMatch(/\bformat\b/u);
      expect(action).toContain('provider_id "ghidra"');
      expect(action).toContain("open_binary");
    },
  );

  it("falls back to details.reason when no configured provider offers it", async () => {
    const selected = deepProvider("hopper", [
      { operation: "search_bytes", available: false },
    ]);
    const sibling = deepProvider("ghidra", [
      { operation: "search_bytes", available: false },
    ]);
    const session = await openWithSibling(selected, sibling);
    const failure = await refusal(session);
    expect(failure.remediation.action).toContain("details.reason");
    expect(failure.remediation.action).not.toContain("ghidra");
  });

  it("preserves undeclared-operation guidance when no sibling offers the operation", async () => {
    const selected = deepProvider("hopper", [
      { operation: "list_procedures", available: true },
    ]);
    const sibling = deepProvider("ghidra", [
      { operation: "search_bytes", available: false },
    ]);
    const failure = await refusal(await openWithSibling(selected, sibling));
    expect(failure.remediation.action).toContain("binary_session");
    expect(failure.remediation.action).not.toContain('provider_id "ghidra"');
  });

  it("carries the caller's selected format so the suggested open reopens the same target", async () => {
    const selected = deepProvider("hopper", [
      { operation: "search_bytes", available: false },
    ]);
    const sibling = deepProvider("ghidra", [
      { operation: "search_bytes", available: true },
    ]);
    const session = await openWithSibling(selected, sibling, {
      format: "dos-com",
    });
    const failure = await refusal(session);
    const action = failure.remediation.action ?? "";
    expect(action).toContain('provider_id "ghidra"');
    expect(action).toContain('format "dos-com"');
  });
});
