import { describe, expect, it, vi } from "vitest";

import {
  createDoctorHostFixture,
  ubuntu2404Distribution,
} from "../application/Doctor.fixture.js";
import {
  runDoctor,
  type DoctorHost,
  type DoctorScope,
} from "../application/Doctor.js";
import type { ClientRegistrationStatus } from "../application/ClientRegistrationStatus.js";
import type { DoctorProviderInspection } from "../ports/DoctorProviderInspection.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import { doctorSummary } from "./doctorSummary.js";

vi.mock(
  import("../contracts/catalog/defaultCatalogIdentity.js"),
  () => import("../contracts/catalog/defaultCatalogIdentity.fixture.js"),
);

const codex: ClientRegistrationStatus = {
  client: "codex",
  config_path: "/fixture/home/.codex/config.toml",
  command: ["rea", "mcp"],
  command_identity: "owned",
  state: "aligned",
  remediation: null,
};

const ghidra = (configured: boolean): DoctorProviderInspection => ({
  id: "ghidra",
  configured,
  available: false,
  providerVersion: null,
  registrationEnvironment: {},
  checks: [
    {
      name: "configuration",
      ok: false,
      code: "not_configured",
      classification: "missing_analysis_engine",
      detail: "GHIDRA_INSTALL_DIR is not set",
      remediation: toolSetupRemediation("ghidra", "Install a JDK."),
    },
  ],
});

const summary = async (
  overrides: Partial<DoctorHost>,
  scope?: DoctorScope,
  target?: string,
): Promise<string> =>
  doctorSummary(
    await runDoctor(
      target,
      createDoctorHostFixture({
        platform: "linux",
        executable: async () => false,
        linuxDistribution: ubuntu2404Distribution,
        ...overrides,
      }),
      scope,
    ),
    {
      invocation: "npx rea-agents",
      tools: { platform: "linux", offerHopper: false },
    },
  );

describe("doctor summary for a person", () => {
  it("says how to connect an agent on a new computer", async () => {
    const text = await summary({
      providerInspections: async () => [ghidra(false)],
    });

    expect(text).toContain("No AI agent can use REA yet.");
    expect(text).toContain("Optional: To look inside compiled programs");
    expect(text).toContain("Next: run `npx rea-agents setup` to connect");
    expect(text).toContain("`npx rea-agents doctor --json`");
    expect(text).not.toContain("GHIDRA_INSTALL_DIR");
  });

  it("suggests a first request when everything works", async () => {
    const text = await summary({ clientRegistrations: async () => [codex] });

    expect(text).toContain("Agents that can use REA: Codex.");
    expect(text).toContain("Next: ask your agent something like");
  });

  it.each([
    {
      registration: {
        ...codex,
        command: [],
        state: "invalid",
        remediation: "Line 3 is broken.",
      },
      problem: "Codex can't use REA yet. Line 3 is broken.",
    },
    {
      registration: {
        ...codex,
        state: "stale",
        remediation: "Quit Codex fully, then run npx rea-agents setup.",
      },
      problem:
        "Codex can't use REA yet. Quit Codex fully, then run npx rea-agents setup.",
    },
  ] as const)(
    "keeps the repair steps for a $registration.state registration",
    async ({ registration, problem }) => {
      const text = await summary({
        clientRegistrations: async () => [registration],
      });

      expect(text).toContain(problem);
      expect(text).toContain("Next: follow the steps above.");
      expect(text).not.toContain("Agents that can use REA");
    },
  );

  it.each([
    [undefined, "Run rea setup --skill-client shared --skill"],
    ["npx", "Run npx rea-agents setup --skill-client shared --skill"],
  ] as const)(
    "names a setup command that exists when REA runs through %s",
    async (packageRunner, command) => {
      const text = await summary(
        {
          installedSkillIdentity: async () => undefined,
          ...(packageRunner === undefined ? {} : { packageRunner }),
        },
        { skill: true },
      );

      expect(text).toContain(command);
    },
  );

  it("explains a configured analysis tool that does not work", async () => {
    const text = await summary({
      clientRegistrations: async () => [codex],
      providerInspections: async () => [ghidra(true)],
    });

    expect(text).toContain(
      "Ghidra isn't ready: GHIDRA_INSTALL_DIR is not set.",
    );
    expect(text).toContain("Install a JDK.");
    expect(text).not.toContain("Explain this to the person");
    expect(text).not.toContain("Optional:");
    expect(text).toContain("Next: ask your agent to fix this");
  });

  it.each([
    {
      id: "ghidra",
      display: "Ghidra",
      checkName: "java",
      detail:
        "Host process ownership observation failed (baseline_unavailable, EPERM) before probing /opt/homebrew/opt/openjdk@25/bin/java; Java was not executed.",
      remediation:
        "Host process ownership observation failed (baseline_unavailable, EPERM) before probing Java, so the selected JDK was not executed or verified. Verify host process table inspection can execute ps (EPERM) before launching captured children, then retry.",
    },
    {
      id: "jadx",
      display: "JADX",
      checkName: "configuration",
      detail:
        "Host process ownership observation failed (baseline_unavailable, EPERM) before probing /opt/homebrew/opt/openjdk@25/bin/java; Java was not executed.",
      remediation:
        "Host process ownership observation failed (baseline_unavailable, EPERM) before probing Java, so the selected JDK was not executed or verified. Verify host process table inspection can execute ps (EPERM) before launching captured children, then retry.",
    },
  ] as const)(
    "translates $id process-observation failures into plain language for human doctor output",
    async ({ id, display, checkName, detail, remediation }) => {
      const text = await summary({
        clientRegistrations: async () => [codex],
        providerInspections: async () => [
          {
            id,
            configured: true,
            available: false,
            providerVersion: null,
            registrationEnvironment: {},
            checks: [
              {
                name: checkName,
                ok: false,
                code: "runtime_unavailable",
                detail,
                remediation,
                classification: "runtime_failure",
                details: {
                  process_error_code: "baseline_unavailable",
                  process_observation_failure: {
                    boundary: "process-ownership",
                    admission_code: "baseline_unavailable",
                    system_code: "EPERM",
                  },
                },
              },
            ],
          },
        ],
      });

      expect(text).toContain(
        `${display} isn't ready: This computer blocked REA from checking running programs, so Java couldn't be tested.`,
      );
      expect(text).not.toMatch(
        /baseline_unavailable|EPERM|ownership|\bps\b|JAVA_HOME|java --list-modules/u,
      );
      expect(text).toContain("Next: ask your agent to fix this");
    },
  );

  it("reports an unsupported host instead of calling this computer ready", async () => {
    const text = await summary({
      platform: "freebsd",
      executable: async () => false,
      clientRegistrations: async () => [codex],
    });

    expect(text).not.toContain("REA runs on this computer.");
    expect(text).toContain("This computer isn't supported.");
    expect(text).toContain("run `npx rea-agents doctor`.");
    expect(text).not.toContain("package family");
    expect(text).not.toContain("P0");
    expect(text).not.toContain("Agents that can use REA");
    expect(text).not.toContain("Optional:");
    expect(text).not.toContain("ask your agent something");
    expect(text).toContain("Next: follow the steps above.");
    expect(text).toContain("You can ask your agent to help.");
  });

  it("preserves the requested provider in the check on another computer", async () => {
    const text = await summary(
      { platform: "freebsd" },
      { providers: ["hopper"] },
    );
    expect(text).toContain("This computer isn't supported.");
    expect(text).not.toContain("REA runs on this computer.");
    expect(text).toContain("run `npx rea-agents doctor --provider hopper`.");
    expect(text).toContain("`npx rea-agents doctor --provider hopper --json`");
  });

  it("distinguishes an unknown system version from an unsupported computer", async () => {
    const text = await summary({
      platform: "darwin",
      macosVersion: async () => undefined,
      clientRegistrations: async () => [codex],
    });
    expect(text).toContain(
      "REA couldn't check whether this computer is supported.",
    );
    expect(text).not.toContain("This computer isn't supported.");
    expect(text).not.toContain("REA runs on this computer.");
    expect(text).not.toContain("sw_vers");
    expect(text).toContain("Next: ask your agent to fix this");
  });

  it("keeps host failures outside a guide-only check", async () => {
    const text = await summary({ platform: "freebsd" }, { skill: true });
    expect(text).not.toContain("This computer isn't supported.");
    expect(text).not.toContain("REA runs on this computer.");
    expect(text).toContain("Everything you asked about is ready.");
  });
});

describe("repeating doctor checks", () => {
  it("keeps an explicit skill exclusion in the command for the details", async () => {
    const text = await summary({}, { skill: false });

    expect(text).toContain(
      "All details: `npx rea-agents doctor --skill=false --json`",
    );
  });

  it.each([
    [undefined, ""],
    [{ skill: false }, "--skill=false "],
  ] as const)(
    "keeps the scope with a target and selection %j",
    async (scope, selection) => {
      const text = await summary(
        {
          inspectTarget: async (path) => ({
            name: "target",
            ok: true,
            classification: "healthy",
            detail: path,
          }),
        },
        scope,
        "/fixture/My App",
      );
      expect(text).toContain(
        `All details: \`npx rea-agents doctor ${selection}'--target=/fixture/My App' --json\``,
      );
    },
  );

  it("keeps the requested checks in the command for the details", async () => {
    const text = await summary(
      { providerInspections: async () => [ghidra(false)] },
      { clients: ["codex"], providers: ["ghidra"] },
    );

    expect(text).toContain(
      "All details: `npx rea-agents doctor --client codex --provider ghidra --json`",
    );
  });

  it("reports only what was asked about", async () => {
    const text = await summary(
      { providerInspections: async () => [ghidra(false)] },
      { skill: true },
    );

    expect(text).toContain("REA's guide for AI agents is up to date.");
    expect(text).toContain("Everything you asked about is ready.");
    expect(text).not.toContain("No AI agent can use REA");
    expect(text).toContain("`npx rea-agents doctor --skill --json`");
  });
});
