import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  SUPPORT_REPORT_SCHEMA_VERSION,
  supportReportSchema,
} from "../../../src/domain/supportReport.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const isolatedSupportEnvironment = (
  home: string,
  marker: string,
  extra: Readonly<Record<string, string>> = {},
) => ({
  HOME: home,
  USERPROFILE: home,
  USER: `user_${marker}`,
  LOGNAME: `user_${marker}`,
  USERNAME: `user_${marker}`,
  HOSTNAME: `host-${marker}.local`,
  CODEX_HOME: join(home, ".codex"),
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
  GITHUB_TOKEN: `ghp_${marker.replaceAll("-", "")}1234567890`,
  OPENAI_API_KEY: `sk-proj-${marker.replaceAll("-", "")}abcdef123456`,
  REA_SUPPORT_ARBITRARY_SECRET: `ambient-${marker}`,
  ...extra,
});

cliTest(
  "emits a redacted support report with version metadata and no unrequested checks",
  async ({ cli }) => {
    const marker = `sr-${randomUUID().slice(0, 12)}`;
    const cwd = await createTestTempDirectory(`rea-${marker}-cwd-`);
    const home = join(cwd, `${marker}-home`);
    await mkdir(home);
    const environment = isolatedSupportEnvironment(home, marker);

    const result = await cli.run({
      arguments: ["support-report", "--json"],
      cwd,
      environment,
    });

    expect(result.exitCode, result.stderr).toBe(0);
    const report = supportReportSchema.parse(result.json);
    expect(report.schema_version).toBe(SUPPORT_REPORT_SCHEMA_VERSION);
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
    expect(result.stdout).not.toContain(marker);
    expect(result.stdout).not.toContain(home);
    expect(result.stdout).not.toContain(cwd);
    expect(result.stdout).not.toContain("REA_SUPPORT_ARBITRARY_SECRET");
  },
);

cliTest(
  "runs only explicitly requested host, client, and skill checks without leaking local paths",
  async ({ cli }) => {
    const marker = `sr-${randomUUID().slice(0, 12)}`;
    const cwd = await createTestTempDirectory(`rea-${marker}-cwd-`);
    const home = join(cwd, `${marker}-home`);
    await mkdir(join(home, ".codex"), { recursive: true });
    const environment = isolatedSupportEnvironment(home, marker);

    const result = await cli.run({
      arguments: [
        "support-report",
        "--host",
        "--client",
        "codex",
        "--skill",
        "--json",
      ],
      cwd,
      environment,
    });

    // Generating a support report succeeds even when requested checks report unhealthy.
    expect(result.exitCode, result.stderr).toBe(0);
    const report = supportReportSchema.parse(result.json);
    expect(report.requested_checks).toEqual({
      host: true,
      skill: true,
      clients: ["codex"],
      providers: [],
    });
    expect(report.readiness.providers).toEqual([]);
    expect(report.readiness.clients).toHaveLength(1);
    expect(report.readiness.clients[0]?.client).toBe("codex");
    expect(report.readiness.skill).not.toBeNull();
    expect(report.readiness.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "node",
        "host",
        "registration:codex",
        "skill:identity",
      ]),
    );
    expect(result.stdout).not.toContain(marker);
    expect(result.stdout).not.toContain(home);
    expect(result.stdout).not.toContain(".codex/config.toml");
  },
);

cliTest(
  "requires approval before probing requested providers and allows probing with --yes",
  async ({ cli }) => {
    const marker = `sr-${randomUUID().slice(0, 12)}`;
    const cwd = await createTestTempDirectory(`rea-${marker}-cwd-`);
    const home = join(cwd, `${marker}-home`);
    await mkdir(home);
    const environment = isolatedSupportEnvironment(home, marker);

    const unapproved = await cli.run({
      arguments: ["support-report", "--provider", "ida", "--json"],
      cwd,
      environment,
    });
    expect(unapproved.exitCode).toBe(1);
    expect(unapproved.json).toMatchObject({
      status: "needs_confirmation",
      written: false,
      pending_approvals: ["provider_probe:ida"],
      providers: ["ida"],
    });

    const approved = await cli.run({
      arguments: ["support-report", "--provider", "ida", "--yes", "--json"],
      cwd,
      environment,
    });
    expect(approved.exitCode, approved.stderr).toBe(0);
    const report = supportReportSchema.parse(approved.json);
    expect(report.requested_checks.providers).toEqual(["ida"]);
    expect(report.readiness.providers).toHaveLength(1);
    expect(report.readiness.providers[0]?.id).toBe("ida");
    expect(approved.stdout).not.toContain(marker);
  },
);

cliTest(
  "previews without writing --output until approved with --yes and refuses overwriting",
  async ({ cli }) => {
    const marker = `sr-${randomUUID().slice(0, 12)}`;
    const cwd = await createTestTempDirectory(`rea-${marker}-cwd-`);
    const home = join(cwd, `${marker}-home`);
    await mkdir(home);
    const outputFile = join(cwd, `${marker}-support.json`);
    const environment = isolatedSupportEnvironment(home, marker);

    const preview = await cli.run({
      arguments: ["support-report", "--host", "--output", outputFile, "--json"],
      cwd,
      environment,
    });
    expect(preview.exitCode).toBe(1);
    expect(preview.json).toMatchObject({
      status: "needs_confirmation",
      written: false,
      pending_approvals: ["write_output"],
    });
    const previewReport = supportReportSchema.parse(
      (preview.json as { readonly report: unknown }).report,
    );
    expect(previewReport.schema_version).toBe(SUPPORT_REPORT_SCHEMA_VERSION);
    await expect(access(outputFile)).rejects.toMatchObject({ code: "ENOENT" });

    const written = await cli.run({
      arguments: [
        "support-report",
        "--host",
        "--output",
        outputFile,
        "--yes",
        "--json",
      ],
      cwd,
      environment,
    });
    expect(written.exitCode, written.stderr).toBe(0);
    expect(written.json).toMatchObject({
      status: "written",
      written: true,
      output: { path: outputFile },
    });

    const savedText = await readFile(outputFile, "utf8");
    const savedReport = supportReportSchema.parse(JSON.parse(savedText));
    expect(savedReport.schema_version).toBe(SUPPORT_REPORT_SCHEMA_VERSION);
    expect(savedReport.requested_checks.host).toBe(true);
    // The saved report file itself must not leak the output path, home, user, or secrets.
    expect(savedText).not.toContain(marker);
    expect(savedText).not.toContain(home);
    expect(savedText).not.toContain(outputFile);

    // Rerunning with the same output path must refuse to overwrite.
    const existing = await cli.run({
      arguments: ["support-report", "--output", outputFile, "--yes", "--json"],
      cwd,
      environment,
    });
    expect(existing.exitCode).toBe(1);
    expect(await readFile(outputFile, "utf8")).toBe(savedText);
  },
);

cliTest(
  "exposes support-report help and rejects empty --output paths",
  async ({ cli }) => {
    const help = await cli.run({
      arguments: ["support-report", "--help"],
    });
    expect(help.exitCode, help.stderr).toBe(0);
    expect(help.stdout).toContain("--provider");
    expect(help.stdout).toContain("--output");
    expect(help.stdout).toContain("--yes");

    const cwd = await createTestTempDirectory("rea-support-empty-out-");
    const existing = join(cwd, "keep.json");
    await writeFile(existing, "original\n", "utf8");
    const invalid = await cli.run({
      arguments: ["support-report", "--output", "", "--yes", "--json"],
      cwd,
    });
    expect(invalid.exitCode).toBe(1);
  },
);

cliTest(
  "redacts provider paths with spaces configured in a selected client registration",
  async ({ cli }) => {
    const marker = `sr-${randomUUID().slice(0, 12)}`;
    const cwd = await createTestTempDirectory(`rea-${marker}-cwd-`);
    const home = join(cwd, `${marker}-home`);
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const clientGhidraDir = `/opt/Customer Secret ${marker}/ghidra`;
    await writeFile(
      join(codexDir, "config.toml"),
      [
        "[mcp_servers.rea]",
        'command = "rea"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.rea.env]",
        `GHIDRA_INSTALL_DIR = "${clientGhidraDir}"`,
        "",
      ].join("\n"),
      "utf8",
    );
    const environment = isolatedSupportEnvironment(home, marker);

    const result = await cli.run({
      arguments: [
        "support-report",
        "--client",
        "codex",
        "--provider",
        "ghidra",
        "--yes",
        "--json",
      ],
      cwd,
      environment,
    });

    expect(result.exitCode, result.stderr).toBe(0);
    const report = supportReportSchema.parse(result.json);
    expect(report.requested_checks.clients).toEqual(["codex"]);
    expect(report.requested_checks.providers).toEqual(["ghidra"]);
    expect(result.stdout).not.toContain("Customer");
    expect(result.stdout).not.toContain("Secret");
    expect(result.stdout).not.toContain(marker);
    expect(result.stdout).not.toContain(home);
  },
);
