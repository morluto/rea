import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";
import { inspectNativeAnalysisConfiguration } from "../config/parseConfig.js";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

import { DEFAULT_CATALOG_IDENTITY } from "../contracts/catalog/catalogIdentity.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import type { DoctorProviderInspection } from "../ports/DoctorProviderInspection.js";
import type { ClientRegistrationStatus } from "./ClientRegistrationStatus.js";
import {
  createDoctorHostFixture as host,
  ubuntu2404Distribution,
} from "./Doctor.fixture.js";
import {
  runDoctor,
  runDoctorOwned,
  systemDoctorHost,
  type DoctorHost,
} from "./Doctor.js";

const registration = (
  client: string,
  state: "aligned" | "stale" | "missing",
): ClientRegistrationStatus => {
  const base = {
    client,
    config_path: `/home/user/.${client}/config`,
  } as const;
  return state === "missing"
    ? {
        ...base,
        command_identity: "unknown",
        command: [],
        state,
        remediation: "Run rea setup to refresh this registration.",
      }
    : state === "stale"
      ? {
          ...base,
          command_identity: "owned",
          command: ["/old/rea", "mcp"],
          state,
          remediation: "Run rea setup to refresh this registration.",
        }
      : {
          ...base,
          command_identity: "owned",
          command: ["/current/rea", "mcp"],
          state,
          remediation: null,
        };
};
const unconfigured = (
  id:
    | "binary-ninja"
    | "binary-ninja-headless"
    | "ghidra"
    | "ida"
    | "jadx"
    | "kuna",
): DoctorProviderInspection => ({
  id,
  configured: false,
  available: false,
  providerVersion: null,
  registrationEnvironment: {},
  checks: [
    {
      name: "configuration",
      ok: false,
      code: "not_configured",
      detail: `${id} is not configured.`,
      remediation: `Configure ${id}.`,
      classification: "missing_analysis_engine",
    },
  ],
});
const ghidra = (available: boolean): DoctorProviderInspection => ({
  id: "ghidra",
  configured: true,
  available,
  providerVersion: available ? "12.1.4" : null,
  registrationEnvironment: { GHIDRA_INSTALL_DIR: "/tools/ghidra" },
  checks: available
    ? []
    : [
        {
          name: "java",
          ok: false,
          code: "runtime_unavailable",
          detail: "JAVA_HOME is not a JDK.",
          remediation: "Set JAVA_HOME to a JDK 21 installation.",
          classification: "missing_analysis_engine",
        },
      ],
});
const alignedSkill = {
  version: PRODUCT_IDENTITY.skillVersion,
  toolCount: DEFAULT_CATALOG_IDENTITY.counts.mcp_tools,
  canonical: true,
};
const workstation = (
  ghidraAvailable: boolean,
  registrations: readonly ClientRegistrationStatus[] = [
    registration("cursor", "aligned"),
    registration("codex", "missing"),
    registration("vscode", "missing"),
  ],
): DoctorHost =>
  host({
    clientRegistrations: () => Promise.resolve(registrations),
    providerInspections: () =>
      Promise.resolve([
        ghidra(ghidraAvailable),
        unconfigured("ida"),
        unconfigured("jadx"),
        unconfigured("kuna"),
        unconfigured("binary-ninja"),
        unconfigured("binary-ninja-headless"),
      ]),
    inspectTarget: (path) =>
      Promise.resolve({
        name: "target",
        ok: true,
        classification: "healthy",
        detail: path,
      }),
  });
const suggestedScope = {
  clients: ["cursor"],
  providers: ["ghidra", "hopper"],
  skill: true,
};

describe("doctor configured scope", () => {
  it("keeps explicit, configured and audit checks with the inspected provider", async () => {
    const gui: DoctorProviderInspection = {
      id: "binary-ninja",
      configured: true,
      available: true,
      providerVersion: null,
      registrationEnvironment: {},
      checks: [
        {
          name: "registration",
          ok: true,
          code: null,
          detail: "Valid registration.",
          remediation: null,
          classification: "healthy",
        },
      ],
    };
    const headless = unconfigured("binary-ninja-headless");
    const system = host({
      executable: async () => false,
      providerInspections: async () => [
        gui,
        {
          ...headless,
          checks: headless.checks.map((check) => ({
            ...check,
            name: "installation",
          })),
        },
      ],
    });
    const audit = await runDoctor(undefined, system);
    expect(audit).toMatchObject({
      healthy: true,
      environment_healthy: true,
      configured_scope: {
        healthy: true,
        providers: [gui.id],
        failing_checks: [],
      },
    });
    const installation = "binary-ninja-headless-installation";
    const registration = "binary-ninja-registration";
    for (const { providers, expected, healthy } of [
      { providers: [gui.id], expected: [registration], healthy: true },
      { providers: [headless.id], expected: [installation], healthy: false },
      {
        providers: [gui.id, headless.id],
        expected: [registration, installation],
        healthy: false,
      },
    ]) {
      const report = await runDoctor(undefined, system, { providers });
      expect(report.healthy).toBe(healthy);
      expect(report.scope_checks?.map(({ name }) => name)).toEqual([
        "node",
        ...expected,
      ]);
      expect(
        report.informational_checks
          .map(({ name }) => name)
          .includes(installation),
      ).toBe(!providers.includes(headless.id));
    }
  });

  it.each([
    [{ REA_IDA_MCP_CONFIG: "relative.json" }, ["ghidra"]],
    [{ REA_GHIDRA_PROGRAM_NAME: "unpaired" }, ["ida"]],
    [{ REA_GHIDRA_STARTUP_TIMEOUT_MS: "invalid" }, ["ida"]],
    [{ REA_GHIDRA_CANCEL_GRACE_MS: "99" }, ["ida"]],
    [{ REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS: "49" }, ["ghidra", "ida"]],
    [
      {
        REA_GHIDRA_CHECKPOINT_DIR: "/checkpoints",
        REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS: "49",
      },
      ["ida"],
    ],
    [
      {
        REA_GHIDRA_CHECKPOINT_DIR: "/checkpoints",
        REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS: "50",
        REA_GHIDRA_CANCEL_GRACE_MS: "100",
        REA_IDA_MCP_CONFIG: "relative.json",
      },
      ["ghidra"],
    ],
    [{ REA_HOPPER_STARTUP_TIMEOUT_MS: "invalid" }, ["ghidra", "ida"]],
    [{ REA_REGEX_MATCHING_DEADLINE_MS: "bad" }, ["ghidra", "ida"]],
    [
      {
        REA_IDA_MCP_CONFIG: "relative.json",
        REA_GHIDRA_PROGRAM_NAME: "unpaired",
      },
      [],
    ],
  ] as const)(
    "keeps unaffected providers visible after a configuration refusal in %o",
    async (environment, expected) => {
      const system = host({
        executable: async () => false,
        nativeConfiguration: inspectNativeAnalysisConfiguration(environment),
        providerInspections: async () => [
          ghidra(true),
          {
            ...unconfigured("ida"),
            configured: true,
            available: true,
            checks: [],
          },
          unconfigured("kuna"),
          unconfigured("binary-ninja"),
          unconfigured("binary-ninja-headless"),
        ],
      });
      const result = await runDoctor(undefined, system, {
        providers: ["ghidra"],
      });
      expect(result.native_analysis).toMatchObject({
        status: expected.length ? "available" : "unavailable",
        available_providers: expected,
        blocking_checks: [],
      });
      expect(
        result.checks.some(
          (check) =>
            !check.ok &&
            (check.name.startsWith("runtime-configuration:") ||
              check.name === "hopper-startup-timeout"),
        ),
      ).toBe(true);
    },
  );

  it("distinguishes a healthy Windows Android setup from native analysis", async () => {
    const android = {
      ...unconfigured("jadx"),
      configured: true,
      available: true,
      checks: [],
    };
    const report = await runDoctor(
      undefined,
      host({
        platform: "win32",
        architecture: "x64",
        executable: async () => false,
        providerInspections: async () => [
          android,
          unconfigured("ghidra"),
          unconfigured("ida"),
          unconfigured("kuna"),
          unconfigured("binary-ninja"),
          unconfigured("binary-ninja-headless"),
        ],
      }),
    );
    expect(report).toMatchObject({
      healthy: true,
      environment_healthy: true,
      availableProviders: ["jadx"],
      native_analysis: {
        status: "unavailable",
        available_providers: [],
        unknown_providers: [],
        target_support: "not_checked",
      },
    });
  });

  it("preserves missing or inconclusive checks without promoting a failed native provider", async () => {
    const report = await runDoctor(
      undefined,
      host({
        executable: async () => false,
        providerInspections: async () => [
          { ...ghidra(false), available: true },
          {
            ...unconfigured("ida"),
            available: null,
            configured: null,
            checks: [],
          },
        ],
      }),
      { providers: ["ghidra"] },
    );
    expect(report).toMatchObject({
      healthy: false,
      availableProviders: [],
      native_analysis: {
        status: "unknown",
        available_providers: [],
        unknown_providers: [
          "ida",
          "binary-ninja",
          "kuna",
          "binary-ninja-headless",
        ],
        target_support: "not_checked",
      },
    });
  });
  it("reports the configured workflow and its command beside an unhealthy audit", async () => {
    const audit = await runDoctor(undefined, workstation(true));
    expect(audit).toMatchObject({
      native_analysis: {
        status: "available",
        available_providers: ["hopper", "ghidra"],
        blocking_checks: [],
        unknown_providers: [],
        target_support: "not_checked",
      },
    });
    expect(audit.healthy).toBe(false);
    expect(audit.environment_healthy).toBe(false);
    expect(audit.configured_scope).toEqual({
      clients: ["cursor"],
      providers: ["ghidra", "hopper"],
      skill: true,
      healthy: true,
      argv: [
        "rea",
        "doctor",
        "--client",
        "cursor",
        "--provider",
        "ghidra",
        "--provider",
        "hopper",
        "--skill",
      ],
      command:
        "rea doctor --client cursor --provider ghidra --provider hopper --skill",
      failing_checks: [],
    });

    const scoped = await runDoctor(
      undefined,
      workstation(true),
      suggestedScope,
    );
    expect(scoped.healthy).toBe(true);
    expect(scoped).not.toHaveProperty("configured_scope");
  });

  it("names a configured provider's failing check", async () => {
    const audit = await runDoctor(undefined, workstation(false));
    expect(audit.configured_scope).toMatchObject({
      providers: ["ghidra", "hopper"],
      healthy: false,
    });
    expect(audit.configured_scope?.failing_checks).toEqual([
      expect.objectContaining({
        name: "ghidra-java",
        ok: false,
        remediation: "Set JAVA_HOME to a JDK 21 installation.",
      }),
    ]);
  });

  it("keeps a stale registration in the configured workflow", async () => {
    const audit = await runDoctor(
      undefined,
      workstation(true, [
        registration("cursor", "aligned"),
        registration("codex", "stale"),
      ]),
    );
    expect(audit.configured_scope).toMatchObject({
      clients: ["codex", "cursor"],
      healthy: false,
    });
  });
});

describe("doctor configured scope facts", () => {
  it("judges providers from the selected client's facts, as its command does", async () => {
    const selected: (readonly string[])[] = [];
    const clientHost = (): DoctorHost =>
      host({
        clientRegistrations: () =>
          Promise.resolve([registration("cursor", "aligned")]),
        providerInspections: (clients) => {
          selected.push(clients);
          return Promise.resolve([
            clients.length === 1 ? ghidra(true) : unconfigured("ghidra"),
          ]);
        },
      });
    const audit = await runDoctor(undefined, clientHost());
    expect(audit.providerInspections).toEqual([unconfigured("ghidra")]);
    expect(audit.configured_scope).toMatchObject({
      clients: ["cursor"],
      providers: ["ghidra", "hopper"],
      healthy: true,
    });
    expect(selected).toEqual([[], ["cursor"]]);
    const suggested = await runDoctor(undefined, clientHost(), suggestedScope);
    expect(suggested.healthy).toBe(true);
  });

  it("judges the skill from the configured clients' copies, as its command does", async () => {
    const selected: (readonly string[] | undefined)[] = [];
    const skillHost = (cursorCopy: "aligned" | "stale"): DoctorHost => ({
      ...workstation(true),
      installedSkillIdentity: (clients) => {
        selected.push(clients);
        const stale = { version: "stale", toolCount: 0, canonical: false };
        if (clients === undefined) return Promise.resolve(stale);
        return Promise.resolve(cursorCopy === "stale" ? stale : alignedSkill);
      },
    });

    const audit = await runDoctor(undefined, skillHost("aligned"));
    expect(audit.checks).toContainEqual(
      expect.objectContaining({ name: "skill:identity", ok: false }),
    );
    expect(audit.configured_scope).toMatchObject({
      clients: ["cursor"],
      skill: true,
      healthy: true,
      failing_checks: [],
    });
    expect(selected).toContainEqual(["cursor"]);
    const suggested = await runDoctor(
      undefined,
      skillHost("aligned"),
      suggestedScope,
    );
    expect(suggested.healthy).toBe(true);

    const staleCopy = await runDoctor(undefined, skillHost("stale"));
    expect(staleCopy.configured_scope).toMatchObject({
      skill: true,
      healthy: false,
    });
    expect(
      staleCopy.configured_scope?.failing_checks.map(({ name }) => name),
    ).toEqual(["skill:identity"]);
  });

  it("keeps a partially installed skill in the configured workflow", async () => {
    const audit = await runDoctor(undefined, {
      ...workstation(true, [
        registration("cursor", "aligned"),
        registration("codex", "aligned"),
      ]),
      installedSkillIdentity: (clients) =>
        Promise.resolve(
          clients === undefined
            ? undefined
            : {
                ...alignedSkill,
                canonical: false,
                issues: [
                  {
                    path: "/home/user/.codex/skills/reverse-engineer-anything",
                    kind: "missing",
                    client: "codex",
                    detail: "Selected skill copy is missing.",
                  },
                ],
              },
        ),
    });
    expect(audit.configured_scope).toMatchObject({
      clients: ["codex", "cursor"],
      skill: true,
      healthy: false,
    });
    expect(audit.configured_scope?.argv).toContain("--skill");
  });

  it("omits the configured workflow when nothing is set up", async () => {
    const audit = await runDoctor(
      undefined,
      host({
        executable: () => Promise.resolve(false),
        clientRegistrations: () =>
          Promise.resolve([registration("codex", "missing")]),
        providerInspections: () =>
          Promise.resolve([unconfigured("ida"), unconfigured("jadx")]),
      }),
    );
    expect(audit).not.toHaveProperty("configured_scope");
  });
});

describe("doctor configured scope edge cases", () => {
  it("uses the selected client's linker environment and preserves cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("caller stops the linker probe");
    const system = systemDoctorHost({
      platform: "linux",
      signal: controller.signal,
      environment: { HOME: "/fixture/home", LD_LIBRARY_PATH: "/terminal" },
      selectProviderConfiguration: async (_resources, _signal, clients) => {
        expect(clients).toEqual(["cursor"]);
        return {
          environment: { HOME: "/fixture/home", LD_LIBRARY_PATH: "/selected" },
        };
      },
      execFileOutput: async (command, args, options) => {
        expect(command).toBe("ldd");
        expect(args).toEqual(["/fixture/Hopper"]);
        expect(options?.env?.LD_LIBRARY_PATH).toBe("/selected");
        controller.abort(reason);
        return { stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0 };
      },
    });
    try {
      const selected = await system.forProviderDiagnostics?.(["cursor"]);
      if (selected?.host.linuxHopperLinkerCheck === undefined)
        throw new Error("Expected the selected provider's linker check");
      await expect(
        selected.host.linuxHopperLinkerCheck("/fixture/Hopper"),
      ).rejects.toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
      });
    } finally {
      expect(await system.close?.()).toBeUndefined();
    }
  });

  it("retains a broken first Linux launcher instead of choosing a healthy later one", async () => {
    const first = "/opt/hopper/bin/Hopper";
    const later = "/fixture/home/.local/share/rea/hopper/bin/Hopper";
    const checked: string[] = [];
    const audit = await runDoctor(undefined, {
      ...workstation(true),
      platform: "linux",
      homeDirectory: "/fixture/home",
      linuxDistribution: ubuntu2404Distribution,
      executable: (path) => Promise.resolve(path === first || path === later),
      linuxHopperLinkerCheck: (path) => {
        checked.push(path);
        return Promise.resolve({
          name: "hopper-shared-libraries",
          ok: path !== first,
          classification: path === first ? "missing_dependency" : "healthy",
          detail: path,
        });
      },
      inspectLinuxHopper: async () => {
        throw new Error(
          "A failed linker check must stop later publisher probes",
        );
      },
      linuxDemoRuntimeCheck: async () => {
        throw new Error("A failed linker check must stop later runtime probes");
      },
    });
    expect(audit.hopperPath).toBe(first);
    expect(audit.configured_scope).toMatchObject({
      providers: ["ghidra", "hopper"],
      healthy: false,
      failing_checks: [
        expect.objectContaining({ name: "hopper-shared-libraries", ok: false }),
      ],
    });
    expect(checked.length).toBeGreaterThan(0);
    expect(checked.every((path) => path === first)).toBe(true);
  });

  it.each(["healthy", "missing-libraries", "missing"] as const)(
    "keeps Linux launcher presence separate from %s readiness",
    async (state) => {
      const home = await createTestTempDirectory("rea-doctor-linker-");
      const launcher = join(home, ".local/share/rea/hopper/bin/Hopper");
      if (state !== "missing") {
        await mkdir(dirname(launcher), { recursive: true });
        await writeFile(launcher, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
        await chmod(launcher, 0o700);
      }
      const probes: string[] = [];
      const { forProviderDiagnostics: _clientRouting, ...system } =
        systemDoctorHost({
          platform: "linux",
          environment: { HOME: home },
          execFileOutput: async (command, args) => {
            expect(command).toBe("ldd");
            expect(args).toEqual([launcher]);
            probes.push(launcher);
            const stdout =
              state === "missing-libraries"
                ? "libmissing.so => not found\n"
                : "libc.so.6 => /fixture/libc.so.6 (0x1)\n";
            return {
              stdout,
              stderr: "",
              stdoutBytes: Buffer.byteLength(stdout),
              stderrBytes: 0,
            };
          },
        });
      try {
        const audit = await runDoctor(undefined, {
          ...system,
          ...workstation(true),
          platform: "linux",
          homeDirectory: home,
          linuxDistribution: ubuntu2404Distribution,
          executable: (path) =>
            path === launcher
              ? system.executable(path)
              : Promise.resolve(false),
        });
        expect(audit.configured_scope).toMatchObject({
          providers: state === "missing" ? ["ghidra"] : ["ghidra", "hopper"],
          healthy: state !== "missing-libraries",
        });
        expect(audit.hopperPath).toBe(
          state === "missing" ? undefined : launcher,
        );
        expect(probes.length > 0).toBe(state !== "missing");
        if (state === "missing-libraries")
          expect(audit.configured_scope?.failing_checks).toContainEqual(
            expect.objectContaining({
              ok: false,
              name: expect.stringMatching(/^hopper/u),
            }),
          );
      } finally {
        expect(await system.close?.()).toBeUndefined();
      }
    },
  );

  it("marks the configured workflow unhealthy after a cleanup failure", async () => {
    const failingClose = (): DoctorHost => ({
      ...workstation(true),
      close: () => Promise.resolve("doctor cleanup remains incomplete"),
    });
    const audit = await runDoctorOwned(undefined, failingClose());
    expect(audit.healthy).toBe(false);
    expect(audit.configured_scope).toMatchObject({ healthy: false });
    expect(
      audit.configured_scope?.failing_checks.map(({ name }) => name),
    ).toEqual(["doctor-resource-cleanup"]);
    const suggested = await runDoctorOwned(
      undefined,
      failingClose(),
      suggestedScope,
    );
    expect(suggested.healthy).toBe(false);
  });

  it("keeps a discovered Hopper whose later check fails", async () => {
    const audit = await runDoctor(undefined, {
      ...workstation(true),
      platform: "linux",
      linuxDemoRuntimeCheck: () =>
        Promise.resolve({
          name: "hopper-demo-runtime",
          ok: false,
          classification: "missing_analysis_engine",
          detail: "Hopper demo runtime dependencies are missing.",
          remediation: "Install the Hopper demo runtime dependencies.",
        }),
    });
    expect(audit.hopperPath).toBeDefined();
    expect(audit.configured_scope).toMatchObject({
      providers: expect.arrayContaining(["hopper"]),
      healthy: false,
    });
  });

  it("keeps the pinned package-runner launcher in the suggested command", async () => {
    const audit = await runDoctor(undefined, {
      ...workstation(true),
      packageRunner: "npx",
    });
    expect(audit.configured_scope?.argv.slice(0, 4)).toEqual([
      "npx",
      "-y",
      PRODUCT_IDENTITY.registrationPackageSpecifier,
      "doctor",
    ]);
    expect(audit.configured_scope?.command).toMatch(
      /^npx -y rea-agents@\S+ doctor --client cursor /u,
    );
    expect(
      systemDoctorHost({
        environment: {
          npm_command: "exec",
          npm_config_user_agent: "bun/1.3.0",
        },
      }).packageRunner,
    ).toBe("bunx");
    expect(systemDoctorHost({ environment: {} }).packageRunner).toBeUndefined();
  });

  it.each([
    [
      "darwin",
      "/Applications/My App's.app",
      "'--target=/Applications/My App'\\''s.app'",
    ],
    [
      "win32",
      "C:\\Program Files\\My App's.exe",
      "'--target=C:\\Program Files\\My App''s.exe'",
    ],
    ["win32", "a,b.exe", "'--target=a,b.exe'"],
    ["win32", "@sample.exe", "--target=@sample.exe"],
    ["linux", "@sample.exe", "--target=@sample.exe"],
    ["darwin", "--json", "--target=--json"],
    ["win32", "--%", "--target=--%"],
  ] as const)(
    "attaches and quotes the target for %s (%s)",
    async (platform, target, quoted) => {
      const audit = await runDoctor(target, {
        ...workstation(true),
        platform,
      });
      expect(audit.configured_scope?.argv.at(-1)).toBe(`--target=${target}`);
      expect(audit.configured_scope?.argv).not.toContain(target);
      expect(audit.configured_scope?.command.endsWith(` ${quoted}`)).toBe(true);
    },
  );
});
