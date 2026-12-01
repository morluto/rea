import type { FileHandle } from "node:fs/promises";
import { lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { DEFAULT_CATALOG_IDENTITY } from "../contracts/catalog/catalogIdentity.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  SUPPORT_REPORT_SCHEMA_VERSION,
  supportReportSchema,
} from "../domain/supportReport.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import type { DesktopBuildFacts } from "../ports/DesktopBuildHost.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactResourceScope,
} from "../resources/index.js";
import type { DoctorHost } from "./Doctor.js";
import {
  createSupportReportHostFromDoctorHost,
  generateSupportReport,
  type SupportReportHost,
} from "./SupportReport.js";
import {
  serializeSupportReport,
  writeSupportReportFile,
} from "./SupportReportFile.js";

const createSupportHostFixture = (
  overrides: Partial<SupportReportHost> = {},
): SupportReportHost => ({
  platform: "darwin",
  architecture: "arm64",
  runtime: { id: "node", version: "24.22.1" },
  homeDirectory: "/Users/alice_private",
  currentWorkingDirectory: "/Users/alice_private/secret-workspace",
  temporaryDirectory: "/var/folders/private/tmp",
  username: "alice_private",
  hostname: "alice-macbook.local",
  now: () => new Date("2026-11-30T15:00:00.000Z"),
  macosVersion: () => Promise.resolve("15.1"),
  linuxDistribution: () => Promise.resolve(undefined),
  inspectHostReadiness: vi.fn(async () => [
    {
      name: "node",
      ok: true,
      classification: "healthy" as const,
      detail: "24.22.1",
      details: { runtime: "node", version: "24.22.1" },
    },
    {
      name: "host",
      ok: true,
      classification: "healthy" as const,
      detail: "15.1",
    },
  ]),
  inspectClientRegistrations: vi.fn(async () => []),
  inspectSkillIdentity: vi.fn(async () => ({
    version: PRODUCT_IDENTITY.skillVersion,
    toolCount: DEFAULT_CATALOG_IDENTITY.counts.mcp_tools,
    canonical: true,
  })),
  inspectProviders: vi.fn(async () => ({ checks: [] })),
  close: vi.fn(async () => undefined),
  ...overrides,
});

describe("generateSupportReport", () => {
  it("records REA, runtime, and platform metadata without running unrequested readiness checks", async () => {
    const host = createSupportHostFixture();
    const result = await generateSupportReport({}, host);

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const report = supportReportSchema.parse(result.report);
    expect(report.schema_version).toBe(SUPPORT_REPORT_SCHEMA_VERSION);
    expect(report.generated_at).toBe("2026-11-30T15:00:00.000Z");
    expect(report.rea.name).toBe(PRODUCT_IDENTITY.packageName);
    expect(report.rea.version).toBe(PRODUCT_IDENTITY.packageVersion);
    expect(report.runtime).toEqual({ id: "node", version: "24.22.1" });
    expect(report.platform).toEqual({
      os: "darwin",
      architecture: "arm64",
      os_version: "15.1",
    });
    expect(report.requested_checks).toEqual({
      host: false,
      skill: false,
      clients: [],
      providers: [],
    });
    expect(report.readiness).toEqual({
      healthy: null,
      checks: [],
      providers: [],
      clients: [],
      skill: null,
    });
    expect(host.inspectHostReadiness).not.toHaveBeenCalled();
    expect(host.inspectClientRegistrations).not.toHaveBeenCalled();
    expect(host.inspectSkillIdentity).not.toHaveBeenCalled();
    expect(host.inspectProviders).not.toHaveBeenCalled();
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("refuses to run provider probes until explicitly approved", async () => {
    const host = createSupportHostFixture();
    const result = await generateSupportReport(
      { providers: ["ghidra", "hopper"] },
      host,
    );

    expect(result).toMatchObject({
      status: "needs_confirmation",
      pending_approvals: ["provider_probe:ghidra", "provider_probe:hopper"],
      providers: ["ghidra", "hopper"],
    });
    expect(host.inspectProviders).not.toHaveBeenCalled();
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("runs only explicitly requested checks and strips secrets, paths, usernames, hostnames, and ambient env", async () => {
    const githubToken = "ghp_secret1234567890abcdef123456";
    const apiKey = "sk-proj-supersecretkey1234567890";
    const ambientMarker = "UNRELATED_AMBIENT_SECRET_9999";
    const targetPath = "/Users/alice_private/targets/customer-fw.bin";
    const configPath = "/Users/alice_private/.codex/config.toml";

    const host = createSupportHostFixture({
      environment: {
        HOME: "/Users/alice_private",
        USER: "alice_private",
        GITHUB_TOKEN: githubToken,
        OPENAI_API_KEY: apiKey,
        ARBITRARY_USER_VAR: ambientMarker,
        GHIDRA_INSTALL_DIR: "/Users/alice_private/tools/ghidra_11.2",
      },
      inspectClientRegistrations: vi.fn(async () => [
        {
          client: "codex",
          state: "stale" as const,
          scope: "user" as const,
          command: ["/Users/alice_private/bin/rea", "mcp"] as const,
          config_path: configPath,
          command_identity: "foreign" as const,
          remediation: `Check ${configPath} for alice_private on alice-macbook.local with Bearer ${githubToken}`,
        },
      ]),
      inspectSkillIdentity: vi.fn(async () => ({
        version: "0.0.1",
        toolCount: 1,
        canonical: false,
        issues: [
          {
            kind: "stale" as const,
            path: "/Users/alice_private/.agents/skills/rea/SKILL.md",
            detail: "Stale copy in /Users/alice_private/.agents/skills/rea",
            client: "codex",
          },
        ],
      })),
      inspectProviders: vi.fn(async () => ({
        checks: [
          {
            name: "ghidra",
            ok: false,
            classification: "config_drift" as const,
            detail: `Ghidra probe failed for ${targetPath} using token=${apiKey} at /Users/alice_private/tools/ghidra_11.2`,
            details: {
              jar_path: "/Users/alice_private/tools/ghidra.jar",
              token: githubToken,
              setting: "GHIDRA_INSTALL_DIR",
              reason: `Unreadable ${targetPath}`,
            },
            remediation: `Inspect /Users/alice_private/tools/ghidra_11.2 for alice_private`,
          },
        ],
        providerInspections: [
          {
            id: "ghidra",
            configured: true,
            available: false,
            providerVersion: "11.2.1",
            registrationEnvironment: {
              GHIDRA_INSTALL_DIR: "/Users/alice_private/tools/ghidra_11.2",
              JAVA_HOME: "/Users/alice_private/jdks/21",
            },
            providerSettings: {
              GHIDRA_INSTALL_DIR: {
                value: "/Users/alice_private/tools/ghidra_11.2",
                source: "env" as const,
              },
            },
            checks: [],
          },
        ],
      })),
    });

    const result = await generateSupportReport(
      {
        host: true,
        clients: ["codex"],
        skill: true,
        providers: ["ghidra"],
        approveProviderProbes: true,
      },
      host,
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const serialized = serializeSupportReport(result.report);
    const parsed = supportReportSchema.parse(JSON.parse(serialized));

    expect(parsed.readiness.healthy).toBe(false);
    expect(parsed.readiness.clients).toEqual([
      expect.objectContaining({
        client: "codex",
        state: "stale",
        scope: "user",
      }),
    ]);
    expect(parsed.readiness.skill).toMatchObject({
      state: "stale",
      installed_version: "0.0.1",
      issue_kinds: ["stale"],
    });
    expect(parsed.readiness.providers).toEqual([
      expect.objectContaining({
        id: "ghidra",
        configured: true,
        available: false,
        version: "11.2.1",
      }),
    ]);

    for (const forbidden of [
      githubToken,
      apiKey,
      ambientMarker,
      "ARBITRARY_USER_VAR",
      "alice_private",
      "alice-macbook.local",
      "customer-fw.bin",
      "secret-workspace",
      ".codex/config.toml",
      "ghidra_11.2",
      "ghidra.jar",
      "jdks/21",
      "SKILL.md",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(host.inspectHostReadiness).toHaveBeenCalledTimes(1);
    expect(host.inspectClientRegistrations).toHaveBeenCalledWith(["codex"]);
    expect(host.inspectSkillIdentity).toHaveBeenCalledWith(["codex"]);
    expect(host.inspectProviders).toHaveBeenCalledWith(["ghidra"], ["codex"]);
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("redacts selected client provider paths containing spaces even when absent from terminal env", async () => {
    const clientGhidraDir = "/opt/Customer Secret/ghidra";
    const host = createSupportHostFixture({
      environment: {
        HOME: "/Users/alice_private",
        USER: "alice_private",
      },
      inspectProviders: vi.fn(async () => ({
        providerEnvironment: {
          GHIDRA_INSTALL_DIR: clientGhidraDir,
        },
        checks: [
          {
            name: "ghidra",
            ok: false,
            classification: "config_drift" as const,
            detail: `Ghidra install directory ${clientGhidraDir}/support/analyzeHeadless was not found.`,
            remediation: `Check ${clientGhidraDir} in the selected client registration.`,
          },
        ],
        providerInspections: [
          {
            id: "ghidra",
            configured: true,
            available: false,
            providerVersion: null,
            registrationEnvironment: {},
            providerSettings: {
              GHIDRA_INSTALL_DIR: {
                value: clientGhidraDir,
                source: "env" as const,
              },
            },
            checks: [],
          },
        ],
      })),
    });

    const result = await generateSupportReport(
      {
        clients: ["codex"],
        providers: ["ghidra"],
        approveProviderProbes: true,
      },
      host,
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const serialized = serializeSupportReport(result.report);
    for (const forbidden of [
      "Customer",
      "Secret",
      "Secret/ghidra",
      "analyzeHeadless",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).toContain("[REDACTED_PATH]");
  });

  it("redacts locally read installed skill version strings before emitting the report", async () => {
    const host = createSupportHostFixture({
      inspectSkillIdentity: vi.fn(async () => ({
        version: "1.2.3-alice_private",
        toolCount: DEFAULT_CATALOG_IDENTITY.counts.mcp_tools,
        canonical: false,
      })),
    });

    const result = await generateSupportReport({ skill: true }, host);

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.report.readiness.skill?.installed_version).toBe(
      "1.2.3-[REDACTED_USER]",
    );
    expect(serializeSupportReport(result.report)).not.toContain(
      "alice_private",
    );
  });

  it("preserves unknown provider readiness as null instead of converting it to false", async () => {
    const host = createSupportHostFixture({
      inspectProviders: vi.fn(async () => ({
        checks: [
          {
            name: "ghidra",
            ok: false,
            classification: "unknown" as const,
            detail:
              "The selected client's registration has unresolved settings: GHIDRA_INSTALL_DIR.",
          },
          {
            name: "hopper",
            ok: false,
            classification: "unknown" as const,
            detail:
              "The selected client's registration has an unresolved HOPPER_LAUNCHER_PATH.",
          },
        ],
        providerInspections: [
          {
            id: "ghidra",
            configured: null,
            available: null,
            providerVersion: null,
            registrationEnvironment: {},
            checks: [],
          },
        ],
      })),
    });

    const result = await generateSupportReport(
      {
        clients: ["codex"],
        providers: ["ghidra", "hopper"],
        approveProviderProbes: true,
      },
      host,
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const ghidra = result.report.readiness.providers.find(
      ({ id }) => id === "ghidra",
    );
    const hopper = result.report.readiness.providers.find(
      ({ id }) => id === "hopper",
    );
    expect(ghidra).toMatchObject({
      id: "ghidra",
      configured: null,
      available: null,
    });
    expect(hopper).toMatchObject({
      id: "hopper",
      configured: null,
      available: null,
    });
  });

  it("retains the typed cleanup owner, retry leases, and completed report when host.close() fails", async () => {
    let attempts = 0;
    const lease = new AnalysisCleanupLease(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("descriptor still busy");
    }, ["doctor-registration-handle"]);
    const cleanupError = new ProviderCleanupError(
      "rea",
      ["doctor-registration-handle"],
      { reason: "descriptor still busy" },
      { operation: "doctor" },
    );
    new AnalysisCleanupLeaseGroup(cleanupError, [lease]);

    const host = createSupportHostFixture({
      close: vi.fn(async () => {
        try {
          await lease.release();
        } catch {
          throw cleanupError;
        }
        return undefined;
      }),
    });

    let caught: unknown;
    try {
      await generateSupportReport({ host: true }, host);
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBe(cleanupError);
    expect(caught).toBeInstanceOf(ProviderCleanupError);
    if (!(caught instanceof ProviderCleanupError)) return;
    expect(caught.cleanupIncomplete).toBe(true);
    expect(caught.cleanupResources).toEqual(["doctor-registration-handle"]);
    expect(caught.partialObservation).toBeDefined();
    const partial = supportReportSchema.parse(caught.partialObservation);
    expect(partial.requested_checks.host).toBe(true);

    const projected = projectAnalysisError(caught);
    expect(projected.code).toBe("cleanup_incomplete");
    expect(projected.details?.partial_observation).toBeDefined();

    // Retrying the retained lease clears cleanupIncomplete on the originating error.
    await lease.release();
    expect(caught.cleanupIncomplete).toBe(false);
    expect(caught.cleanupResources).toEqual([]);
  });

  it("retains the completed redacted report as a partial observation when cancellation arrives during close", async () => {
    const controller = new AbortController();
    const host = createSupportHostFixture({
      signal: controller.signal,
      close: vi.fn(async () => {
        controller.abort(new Error("user pressed ctrl-c during close"));
        return undefined;
      }),
    });

    let caught: unknown;
    try {
      await generateSupportReport({ host: true }, host);
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AnalysisCancelledError);
    if (!(caught instanceof AnalysisCancelledError)) return;
    expect(caught.partialObservation).toBeDefined();
    const partial = supportReportSchema.parse(caught.partialObservation);
    expect(partial.requested_checks.host).toBe(true);
    expect(partial.readiness.healthy).toBe(true);
  });

  it("redacts desktop build archive and Docker data paths containing spaces", async () => {
    const archivePath = "/opt/Customer Confidential/build.tar.gz";
    const dockerRoot = "/var/lib/Customer Docker Data/root";
    const desktopFacts: DesktopBuildFacts = {
      ps: { found: true, detail: "/usr/bin/ps" },
      docker: {
        status: "found",
        path: "/opt/Customer Tools/bin/docker",
        source: "environment",
      },
      daemon: { status: "reachable", rootDirectory: dockerRoot },
      disk: { path: dockerRoot, freeBytes: 50 * 1000 ** 3 },
      agentEnv: {
        status: "found",
        path: "/opt/Customer Tools/bin/agent-env",
        source: "environment",
        version: "0.0.1",
      },
      archive: {
        path: archivePath,
        source: "environment",
        status: "missing",
      },
      registrations: [],
      environmentSettings: ["REA_BUILD_COMPUTER_REA_ARCHIVE"],
      solveEndpoint: "/opt/Customer Confidential/.agentenv/config.toml",
      leftoverContainers: [],
    };
    const doctorHost: DoctorHost = {
      platform: "linux",
      architecture: "x64",
      runtime: { id: "node", version: "24.22.1" },
      homeDirectory: "/home/alice_private",
      macosVersion: async () => undefined,
      linuxDistribution: async () => ({
        id: "ubuntu",
        versionId: "24.04",
        idLike: ["debian"],
        packageFamily: "deb" as const,
        hopperSetupSupported: true as const,
      }),
      inspectTarget: async () => ({
        name: "target",
        ok: true,
        classification: "healthy",
      }),
      executable: async () => false,
      inspectLinuxHopper: async () => {
        throw new Error("not used");
      },
      linuxDemoRuntimeCheck: async () => ({
        name: "hopper-demo",
        ok: true,
        classification: "healthy",
      }),
      brewHopperPath: async () => undefined,
      manualHopperPaths: async () => [],
      desktopBuildFacts: vi.fn(async () => desktopFacts),
      installedSkillIdentity: vi.fn(async () => ({
        version: PRODUCT_IDENTITY.skillVersion,
        toolCount: DEFAULT_CATALOG_IDENTITY.counts.mcp_tools,
        canonical: true,
      })),
      close: vi.fn(async () => undefined),
    };
    const host = createSupportReportHostFromDoctorHost(doctorHost, {
      environment: {
        HOME: "/home/alice_private",
        REA_BUILD_COMPUTER_REA_ARCHIVE: archivePath,
      },
      username: "alice_private",
      hostname: "alice-linux.local",
      now: () => new Date("2026-11-30T15:00:00.000Z"),
    });

    const result = await generateSupportReport(
      { providers: ["desktop_build"], approveProviderProbes: true },
      host,
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const serialized = serializeSupportReport(result.report);
    for (const forbidden of [
      "Customer",
      "Confidential",
      "build.tar.gz",
      "Docker Data",
      "Customer Tools",
      ".agentenv/config.toml",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).toContain("[REDACTED_PATH]");
  });

  it("retains completed host and client checks as a redacted partial report when a concurrent provider probe cancels", async () => {
    const controller = new AbortController();
    const host = createSupportHostFixture({
      signal: controller.signal,
      inspectClientRegistrations: vi.fn(async () => [
        {
          client: "codex",
          state: "aligned" as const,
          scope: "user" as const,
          command: ["/Users/alice_private/bin/rea", "mcp"] as const,
          config_path: "/Users/alice_private/.codex/config.toml",
          command_identity: "owned" as const,
          remediation: null,
        },
      ]),
      inspectProviders: vi.fn(async () => {
        controller.abort(new Error("cancelled during IDA registration read"));
        throw cancelledBy("support_report", controller.signal);
      }),
    });

    let caught: unknown;
    try {
      await generateSupportReport(
        {
          host: true,
          clients: ["codex"],
          providers: ["ida"],
          approveProviderProbes: true,
        },
        host,
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AnalysisCancelledError);
    if (!(caught instanceof AnalysisCancelledError)) return;
    expect(caught.partialObservation).toBeDefined();
    const partial = supportReportSchema.parse(caught.partialObservation);
    expect(partial.readiness.healthy).toBeNull();
    expect(partial.readiness.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["node", "host", "registration:codex"]),
    );
    expect(partial.readiness.clients).toEqual([
      expect.objectContaining({ client: "codex", state: "aligned" }),
    ]);
    expect(partial.readiness.providers).toEqual([]);
    expect(serializeSupportReport(partial)).not.toContain("alice_private");
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("closes host resources even when an inspection throws", async () => {
    const close = vi.fn(async () => undefined);
    const host = createSupportHostFixture({
      inspectHostReadiness: vi.fn(async () => {
        throw new Error("boom");
      }),
      close,
    });

    await expect(generateSupportReport({ host: true }, host)).rejects.toThrow(
      "boom",
    );
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("writeSupportReportFile", () => {
  it("writes a new JSON file and refuses to overwrite existing files or symlinks", async () => {
    const dir = await createTestTempDirectory("rea-support-report-file-");
    const resources = new ArtifactResourceScope();
    const host = createSupportHostFixture();
    const generated = await generateSupportReport({}, host);
    expect(generated.status).toBe("ready");
    if (generated.status !== "ready") return;

    const serialized = serializeSupportReport(generated.report);
    const destination = join(dir, "report.json");
    const written = await writeSupportReportFile(destination, serialized, {
      cwd: dir,
      resources,
    });

    expect(written.path).toBe(destination);
    expect(written.bytes).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(await readFile(destination, "utf8")).toBe(serialized);
    expect(resources.hasPending).toBe(false);

    // Refuses to overwrite an existing file and preserves its bytes.
    await expect(
      writeSupportReportFile(destination, '{"mutated":true}\n', {
        cwd: dir,
        resources,
      }),
    ).rejects.toThrow("already exists");
    expect(await readFile(destination, "utf8")).toBe(serialized);

    // Refuses a destination symlink.
    const linkTarget = join(dir, "target.json");
    await writeFile(linkTarget, "keep\n", "utf8");
    const linkPath = join(dir, "link.json");
    await symlink(linkTarget, linkPath);
    await expect(
      writeSupportReportFile(linkPath, serialized, { cwd: dir, resources }),
    ).rejects.toThrow(/already exists|symbolic link/u);
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(linkTarget, "utf8")).toBe("keep\n");
  });

  it("retains the open handle in the cleanup owner and preserves both failures when write and close both fail", async () => {
    const dir = await createTestTempDirectory("rea-support-report-cleanup-");
    const destination = join(dir, "failed-write.json");
    const resources = new ArtifactResourceScope();
    let closeAttempts = 0;
    const fakeHandle = {
      fd: 42,
      writeFile: vi.fn(async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }),
      sync: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        closeAttempts += 1;
        if (closeAttempts === 1) throw new Error("close EIO");
      }),
    } as unknown as FileHandle;

    let caught: unknown;
    try {
      await writeSupportReportFile(destination, "{}\n", {
        cwd: dir,
        resources,
        openFile: vi.fn(async () => fakeHandle),
      });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AnalysisError);
    if (!(caught instanceof AnalysisError)) return;
    expect(caught.cleanupIncomplete).toBe(true);
    expect(caught.cleanupResources).toEqual([destination]);
    expect(caught.cleanupPrimary?.message).toContain("disk full");
    expect(resources.hasPending).toBe(true);
    expect(resources.cleanupResources).toEqual([destination]);

    // Retrying cleanup on the retained scope closes the same handle and resolves the error.
    await resources.close();
    expect(closeAttempts).toBe(2);
    expect(resources.hasPending).toBe(false);
    expect(caught.cleanupIncomplete).toBe(false);
  });

  it("retains the open handle in the cleanup owner when close fails after a successful write and sync", async () => {
    const dir = await createTestTempDirectory(
      "rea-support-report-close-retry-",
    );
    const destination = join(dir, "failed-close.json");
    const resources = new ArtifactResourceScope();
    let closeAttempts = 0;
    const fakeHandle = {
      fd: 43,
      writeFile: vi.fn(async () => undefined),
      sync: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        closeAttempts += 1;
        if (closeAttempts === 1) throw new Error("close interrupted");
      }),
    } as unknown as FileHandle;

    let caught: unknown;
    try {
      await writeSupportReportFile(destination, "{}\n", {
        cwd: dir,
        resources,
        openFile: vi.fn(async () => fakeHandle),
      });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderCleanupError);
    if (!(caught instanceof ProviderCleanupError)) return;
    expect(caught.cleanupIncomplete).toBe(true);
    expect(caught.cleanupResources).toEqual([destination]);
    expect(caught.diagnostics).toMatchObject({
      written_path: destination,
      written_bytes: 3,
    });
    expect(resources.hasPending).toBe(true);

    await resources.close();
    expect(closeAttempts).toBe(2);
    expect(resources.hasPending).toBe(false);
    expect(caught.cleanupIncomplete).toBe(false);
  });
});
