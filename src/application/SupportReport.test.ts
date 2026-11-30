import { lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { DEFAULT_CATALOG_IDENTITY } from "../contracts/catalog/catalogIdentity.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import {
  SUPPORT_REPORT_SCHEMA_VERSION,
  supportReportSchema,
} from "../domain/supportReport.js";
import {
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
    const host = createSupportHostFixture();
    const generated = await generateSupportReport({}, host);
    expect(generated.status).toBe("ready");
    if (generated.status !== "ready") return;

    const serialized = serializeSupportReport(generated.report);
    const destination = join(dir, "report.json");
    const written = await writeSupportReportFile(destination, serialized, dir);

    expect(written.path).toBe(destination);
    expect(written.bytes).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(await readFile(destination, "utf8")).toBe(serialized);

    // Refuses to overwrite an existing file and preserves its bytes.
    await expect(
      writeSupportReportFile(destination, '{"mutated":true}\n', dir),
    ).rejects.toThrow("already exists");
    expect(await readFile(destination, "utf8")).toBe(serialized);

    // Refuses a destination symlink.
    const linkTarget = join(dir, "target.json");
    await writeFile(linkTarget, "keep\n", "utf8");
    const linkPath = join(dir, "link.json");
    await symlink(linkTarget, linkPath);
    await expect(
      writeSupportReportFile(linkPath, serialized, dir),
    ).rejects.toThrow(/already exists|symbolic link/u);
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(linkTarget, "utf8")).toBe("keep\n");
  });
});
