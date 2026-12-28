import { describe, expect, it, vi } from "vitest";
import { releaseOwnedCleanup } from "../../tests/support/cleanupRelease.js";
import { createDoctorHostFixture } from "./Doctor.fixture.js";
import {
  collectSupportReport,
  collectSupportReportOwned,
} from "./SupportReport.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { CallerAbort } from "../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";

const empty = { clients: [], providers: [], skill: false } as const;
const secret =
  "C:\\Users\\alice\\secret-project\\app.exe Bearer eyJhbGciOi token=supersecret";

const fixture = () => {
  const clientRegistrations = vi.fn(
    async () =>
      [
        {
          client: "codex",
          state: "stale",
          config_path: secret,
          command: [secret],
          command_identity: "owned",
          remediation: secret,
        },
      ] as const,
  );
  const providerInspections = vi.fn(
    async () =>
      [
        {
          id: "ghidra",
          configured: true,
          available: false,
          providerVersion: secret,
          registrationEnvironment: { ARBITRARY_VALUE: "some-private-value" },
          checks: [
            {
              name: "java",
              ok: false,
              classification: "missing_dependency",
              code: secret,
              detail: secret,
              remediation: secret,
            },
          ],
        },
        {
          id: "ida",
          configured: true,
          available: true,
          providerVersion: "9.2",
          registrationEnvironment: {},
          checks: [],
        },
      ] as const,
  );
  const installedSkillIdentity = vi.fn(async () => undefined);
  const inspectTarget = vi.fn(createDoctorHostFixture().inspectTarget);
  const executable = vi.fn(async () => false);
  const ilspyCmdVersion = vi.fn(async () => "9.0");
  const desktopBuildFacts = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected desktop probe");
  });
  const probe = createDoctorHostFixture({
    homeDirectory: "/home/alice",
    clientRegistrations,
    providerInspections,
    installedSkillIdentity,
    inspectTarget,
    executable,
    desktopBuildFacts,
    configuredIlspyCmdPath: secret,
    ilspyCmdVersion,
  });
  const forProviderDiagnostics = vi.fn(async () => ({
    host: probe,
    configuration: { environment: { OTHER: secret } },
  }));
  const host = { ...probe, forProviderDiagnostics };
  return {
    host,
    clientRegistrations,
    providerInspections,
    installedSkillIdentity,
    forProviderDiagnostics,
    unrelated: [inspectTarget, executable, ilspyCmdVersion, desktopBuildFacts],
  };
};

describe("support report collection", () => {
  it("keeps private probe and cleanup failures out of the public error", async () => {
    const close = vi.fn(async () => {
      throw new ProviderCleanupError("rea", [secret], { reason: secret });
    });
    const host = createDoctorHostFixture({
      close,
      providerInspections: async () => {
        throw new ProviderCleanupError("ghidra", [secret], { reason: secret });
      },
    });
    const failure: unknown = await collectSupportReportOwned(
      host,
      { ...empty, providers: ["ghidra"] },
      {},
    ).catch((cause: unknown) => cause);
    expect(close).toHaveBeenCalledTimes(1);
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected a diagnostic failure");
    expect(failure.cleanupIncomplete).toBe(true);
    expect(JSON.stringify(projectAnalysisError(failure))).not.toMatch(
      /alice|secret-project|supersecret/u,
    );
  });

  it("retains the redacted cleanup owner when a caller interrupts collection", async () => {
    const controller = new AbortController();
    const interrupt = CallerAbort.forProcessSignal("SIGINT");
    const cleanup = new ProviderCleanupError("rea", [secret], {
      reason: secret,
    });
    const host = createDoctorHostFixture({
      signal: controller.signal,
      clientRegistrations: async () => {
        controller.abort(interrupt);
        return [];
      },
      close: async () => {
        throw cleanup;
      },
    });
    const failure: unknown = await collectSupportReportOwned(
      host,
      { ...empty, clients: ["codex"] },
      {},
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected a diagnostic failure");
    expect(failure.cause).toBeInstanceOf(AggregateError);
    expect(failure.cause).toHaveProperty("errors", [interrupt, cleanup]);
    expect(failure.cleanupIncomplete).toBe(true);
    expect(failure.cleanupResources).toEqual(["support-report"]);
    const projection = projectAnalysisError(failure);
    expect(projection.details?.cleanup).toBe("incomplete");
    expect(JSON.stringify(projection)).not.toMatch(
      /alice|secret-project|supersecret/u,
    );
    releaseOwnedCleanup(cleanup);
    expect(failure.cleanupIncomplete).toBe(false);
    expect(failure.cleanupResources).toEqual([]);
  });

  it("does not publish after cancellation during host cleanup", async () => {
    const controller = new AbortController();
    const host = createDoctorHostFixture({
      signal: controller.signal,
      close: async () => {
        controller.abort();
        return undefined;
      },
    });
    await expect(
      collectSupportReportOwned(host, empty, {}),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it.each([
    { scope: empty, counts: [0, 0, 0] },
    { scope: { ...empty, clients: ["codex"] }, counts: [1, 0, 0] },
    { scope: { ...empty, providers: ["ghidra"] }, counts: [0, 1, 0] },
    { scope: { ...empty, skill: true }, counts: [0, 0, 1] },
    {
      scope: {
        clients: ["codex", "codex"],
        providers: ["ghidra", "ghidra"],
        skill: true,
      },
      counts: [1, 1, 1],
    },
  ] as const)("limits calls to $scope", async ({ scope, counts }) => {
    const {
      host,
      clientRegistrations,
      providerInspections,
      installedSkillIdentity,
      forProviderDiagnostics,
      unrelated,
    } = fixture();
    const report = await collectSupportReport(host, scope, {
      environment: { OTHER: secret },
      username: "alice",
    });
    const [clients, providers, skill] = counts;
    expect(clientRegistrations).toHaveBeenCalledTimes(clients);
    expect(providerInspections).toHaveBeenCalledTimes(providers);
    expect(forProviderDiagnostics).toHaveBeenCalledTimes(providers);
    expect(installedSkillIdentity).toHaveBeenCalledTimes(skill);
    for (const probe of unrelated) expect(probe).not.toHaveBeenCalled();
    const selected = clients ? ["codex"] : [];
    if (clients)
      expect(clientRegistrations).toHaveBeenCalledWith({ only: selected });
    if (providers) {
      expect(forProviderDiagnostics).toHaveBeenCalledWith(selected);
      expect(providerInspections).toHaveBeenCalledWith(selected, ["ghidra"]);
    }
    if (skill)
      expect(installedSkillIdentity).toHaveBeenCalledWith(
        clients ? selected : undefined,
      );
    expect(report.checks).toEqual({
      ...(clients ? { clients: [{ client: "codex", state: "stale" }] } : {}),
      ...(providers
        ? {
            providers: [
              {
                id: "ghidra",
                available: false,
                version: "[redacted]",
                checks: [
                  {
                    name: "java",
                    ok: false,
                    classification: "missing_dependency",
                  },
                ],
              },
            ],
          }
        : {}),
      ...(skill ? { skill: { state: "missing" } } : {}),
    });
    expect(JSON.stringify(report)).not.toMatch(
      /alice|secret-project|supersecret|Bearer|ARBITRARY_VALUE|some-private-value|OTHER/u,
    );
  });

  it.each([
    ["runtime_failure", false],
    ["unknown", null],
  ] as const)(
    "accounts for a Kuna cache check classified as %s",
    async (classification, available) => {
      const host = createDoctorHostFixture({
        providerInspections: async () => [
          {
            id: "kuna",
            configured: true,
            available: true,
            providerVersion: null,
            registrationEnvironment: {},
            checks: [
              {
                name: "cache",
                ok: false,
                classification,
                code: null,
                detail: secret,
                remediation: null,
              },
            ],
          },
        ],
      });
      const report = await collectSupportReport(host, {
        ...empty,
        providers: ["kuna"],
      });
      expect(report.checks.providers).toEqual([
        {
          id: "kuna",
          available,
          checks: [{ name: "cache", ok: false, classification }],
        },
      ]);
    },
  );

  it("reports rejected settings once per provider without private details", async () => {
    const providers = ["ghidra", "ida", "hopper"] as const;
    const host = createDoctorHostFixture({
      nativeConfiguration: {
        unavailableProviders: new Set(providers),
        issues: [{ setting: secret, constraint: secret }],
      },
      providerInspections: async () => [
        {
          id: "ghidra",
          configured: true,
          available: true,
          providerVersion: null,
          registrationEnvironment: {},
          checks: [
            {
              name: "installation",
              ok: true,
              classification: "healthy",
              code: null,
              detail: secret,
              remediation: null,
            },
          ],
        },
        {
          id: "ida",
          configured: true,
          available: null,
          providerVersion: null,
          registrationEnvironment: {},
          checks: [
            {
              name: "configuration",
              ok: false,
              classification: "unknown",
              code: secret,
              detail: secret,
              remediation: secret,
            },
          ],
        },
      ],
    });
    const report = await collectSupportReport(host, { ...empty, providers });
    const rejected = {
      name: "configuration",
      ok: false,
      classification: "config_drift",
    };
    expect(report.checks.providers).toEqual([
      {
        id: "ghidra",
        available: false,
        checks: [
          { name: "installation", ok: true, classification: "healthy" },
          rejected,
        ],
      },
      {
        id: "ida",
        available: false,
        checks: [
          { name: "configuration", ok: false, classification: "unknown" },
          rejected,
        ],
      },
      {
        id: "hopper",
        available: false,
        checks: [
          { name: "hopper", ok: true, classification: "healthy" },
          rejected,
        ],
      },
    ]);
    expect(JSON.stringify(report)).not.toContain("supersecret");
  });

  it.each([
    ["unknown", undefined, null],
    ["unknown", secret, null],
    ["unsupported_host", "11.0", false],
  ] as const)(
    "reports Hopper platform failure %s without host details (case %#)",
    async (classification, version, available) => {
      const host = createDoctorHostFixture({
        macosVersion: async () => version,
      });
      const report = await collectSupportReport(host, {
        ...empty,
        providers: ["hopper"],
      });
      expect(report.checks.providers).toEqual([
        {
          id: "hopper",
          available,
          checks: [
            { name: "hopper", ok: true, classification: "healthy" },
            { name: "platform", ok: false, classification },
          ],
        },
      ]);
      expect(JSON.stringify(report)).not.toContain("supersecret");
    },
  );

  it("supports a direct inspection host and preserves unknown availability", async () => {
    const providerInspections = vi.fn(async () => []);
    const report = await collectSupportReport(
      createDoctorHostFixture({ providerInspections }),
      { ...empty, providers: ["ida"] },
    );
    expect(providerInspections).toHaveBeenCalledWith([], ["ida"]);
    expect(report.checks.providers).toEqual([
      { id: "ida", available: null, checks: [] },
    ]);
  });

  it("checks Hopper without inspecting the other providers", async () => {
    const { host, providerInspections } = fixture();
    const report = await collectSupportReport(host, {
      ...empty,
      providers: ["hopper"],
    });
    expect(report.checks.providers).toEqual([
      {
        id: "hopper",
        available: false,
        checks: [
          {
            name: "hopper",
            ok: false,
            classification: "missing_analysis_engine",
          },
        ],
      },
    ]);
    expect(providerInspections).not.toHaveBeenCalled();
    expect(host.inspectTarget).not.toHaveBeenCalled();
    expect(host.ilspyCmdVersion).not.toHaveBeenCalled();
  });
});
